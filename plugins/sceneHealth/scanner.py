"""Read-only video checks. No Stash dependencies."""

import json
import math
import os
import re
import struct
import subprocess
import tempfile
import time

LEVELS = ("quick", "smart", "deep")
# Derived from SceneCompare's decoder error classifier.
DAMAGE = re.compile(
    r"invalid nal|error splitting .*nal|corrupt input packet|"
    r"decode_slice_header error|invalid bitstream|crc mismatch|"
    r"error while decoding|channel element.*(duplicate|not allocated)|"
    r"moov atom not found|partial file|invalid data found when processing input",
    re.IGNORECASE,
)


# A null muxer can complain about reordered output timestamps even when the
# decoder delivered every frame. Do not suppress input or decoder errors.
NULL_DTS = re.compile(
    r"^\[null @ [^]]+\] Application provided invalid, non monotonically increasing dts "
    r"to muxer in stream \d+: -?\d+ >= -?\d+$",
    re.IGNORECASE,
)


def read_errors(stream, code):
    """Discard only null-muxer timestamp noise from a successful decode."""
    if code:
        return stream.read(4096).decode(errors="replace")
    warnings = False
    while raw := stream.readline(4096):
        line = raw.decode(errors="replace")
        if NULL_DTS.fullmatch(line.strip()):
            warnings = True
            continue
        return line + stream.read(4096).decode(errors="replace")
    return OUTPUT_WARNING if warnings else ""


OUTPUT_WARNING = "Output timestamp warning only"


class Stopped(Exception):
    pass


def run(cmd, timeout, stop):
    # Avoid pipe deadlocks and unbounded memory on long scans.
    with (
        tempfile.TemporaryFile() as out,
        tempfile.TemporaryFile() as err,
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=out, stderr=err) as proc,
    ):
        deadline = time.monotonic() + timeout
        try:
            while proc.poll() is None:
                if stop():
                    raise Stopped()
                if time.monotonic() > deadline:
                    raise TimeoutError("Decoder timed out")
                try:
                    proc.wait(timeout=0.25)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if proc.poll() is None:
                proc.kill()
        out.seek(max(0, out.tell() - 65536))
        err.seek(0)
        return (
            proc.returncode,
            out.read().decode(errors="replace"),
            read_errors(err, proc.returncode),
        )


def container_issue(path, size, smart):
    if not size:
        return "Empty file"
    with open(path, "rb") as f:
        if smart and size >= 1048576:
            f.seek(-1048576, 2)
            if not any(f.read(1048576)):
                return "Final MiB is entirely zero-filled"
        f.seek(0)
        for i in range(10000):
            start = f.tell()
            header = f.read(8)
            if len(header) < 8:
                break
            length, kind = struct.unpack(">I4s", header)
            if i == 0 and kind != b"ftyp":
                break
            if length == 0:
                break
            if length == 1:
                ext = f.read(8)
                if len(ext) != 8:
                    break
                length = struct.unpack(">Q", ext)[0]
            if length < f.tell() - start:
                break
            if start + length > size:
                # Opaque trailers (including tags and padding) can resemble an
                # enormous box. Only diagnose overruns of recognized boxes.
                if kind not in (b"ftyp", b"moov", b"mdat", b"moof"):
                    break
                return f"Truncated MP4 box {kind.decode('ascii', 'replace')} · missing {start + length - size:,} bytes"
            f.seek(start + length)


def check(path, level, threads=2, stop=lambda: False, gpu=False):
    result = {
        "status": "unchecked",
        "level": level,
        "detail": "",
        "duration": None,
        "at": None,
    }

    def finish(status, detail, at=None):
        return dict(result, status=status, detail=detail[:500], at=at)

    try:
        size = os.stat(path).st_size
        issue = container_issue(path, size, level != "quick")
        truncated = issue and issue.startswith(("Truncated", "Empty"))
        code, data, err = run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration:stream=codec_type,codec_name",
                "-of",
                "json",
                path,
            ],
            45,
            stop,
        )
        if code or err:
            return finish(
                "corrupted" if truncated or DAMAGE.search(err) else "suspicious",
                issue or err.strip() or "Probe failed",
            )
        info = json.loads(data)
        if not any(s.get("codec_type") == "video" for s in info.get("streams", [])):
            return finish("suspicious", "No video stream")
        duration = float(info.get("format", {}).get("duration", 0) or 0)
        if not math.isfinite(duration) or duration <= 0:
            return finish("suspicious", issue or "Unknown duration")
        result["duration"] = duration
        if level == "quick":
            return (
                finish("corrupted", issue)
                if issue
                else finish("healthy", "Headers only")
            )

        deep = level == "deep"
        windows = (
            [0]
            if deep or duration <= 20
            else [0, duration * 0.25, duration * 0.5, duration * 0.75, duration - 5]
        )
        timestamp_warning = False
        for start in windows:
            if stop():
                raise Stopped()
            cmd = [
                "ffmpeg",
                "-nostdin",
                "-v",
                "repeat+error",
                "-xerror",
                "-threads",
                str(threads),
            ]
            if gpu:
                cmd += ["-hwaccel", "auto"]
            if start:
                cmd += ["-ss", str(start)]
            cmd += ["-i", path, "-map", "0:V", "-map", "0:a?"]
            if len(windows) > 1:
                cmd += ["-t", "5"]
            cmd += ["-progress", "pipe:1", "-nostats", "-f", "null", "-"]
            code, progress, err = run(cmd, max(300, duration * 3) if deep else 90, stop)
            if not code and err == OUTPUT_WARNING:
                timestamp_warning = True
                err = ""
            if gpu and (code or err):
                return check(path, level, threads, stop, False)
            times = re.findall(r"out_time_us=(\d+)", progress)
            elapsed = int(times[-1]) / 1e6 if times else 0
            at = min(duration, start + elapsed)
            if code or err:
                damaged = truncated or DAMAGE.search(err)
                return finish(
                    "corrupted" if damaged else "suspicious",
                    " · ".join(filter(None, [issue, err.strip() or "Decode failed"])),
                    at,
                )
            if (
                not re.search(r"frame=\s*[1-9]", progress)
                or elapsed < min(5, duration - start) - 1
            ):
                return finish(
                    "corrupted" if truncated else "suspicious",
                    issue or "Missing frames or short sample",
                    at,
                )
            if len(windows) == 1 and duration - elapsed > 2:
                return finish(
                    "corrupted" if truncated else "suspicious",
                    issue or "Decode ended early",
                    at,
                )
        if issue:
            return finish("corrupted" if truncated else "suspicious", issue)
        detail = "Full decode" if deep else "Sampled decode"
        if timestamp_warning:
            detail += " · output timestamp warning only"
        return finish("healthy", detail)
    except (OSError, ValueError) as exc:
        return finish("unchecked", str(exc))
