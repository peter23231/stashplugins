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
        out.seek(max(0, out.tell() - (4_194_304 if "framecrc" in cmd else 65536)))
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


def sample_coverage(output, length, audio):
    """Mark half-second bins containing real output from both primary streams."""
    scales = {}
    bins = [set(), set()]
    for line in output.splitlines():
        if line.startswith("#tb "):
            match = re.match(r"#tb (\d+): (\d+)/(\d+)", line)
            if match:
                index, num, den = map(int, match.groups())
                if den:
                    scales[index] = num / den
        elif line and not line.startswith("#"):
            fields = line.split(",")
            if len(fields) < 5:
                continue
            try:
                index, pts = int(fields[0]), int(fields[2])
            except ValueError:
                continue
            if index in scales and index in (0, 1):
                bins[index].add(math.floor(2 * pts * scales[index] + 1e-6))
    covered = bins[0] & bins[1] if audio else bins[0]
    return [i in covered for i in range(max(1, math.floor(length * 2)))]


def playback_window(path, start, length, audio, threads, stop):
    """Tolerate errors like a player. Do not synthesize frames to cover gaps."""
    if stop():
        raise Stopped()
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-threads",
        str(threads),
        "-ss",
        str(start),
        "-i",
        str(path),
        "-t",
        str(length),
        "-map",
        "0:V:0",
    ]
    if audio:
        cmd += ["-map", "0:a:0"]
    cmd += [
        "-vf",
        "scale=16:16",
        "-threads:v",
        "1",
        "-fps_mode",
        "passthrough",
        "-f",
        "framecrc",
        "-",
    ]
    code, output, err = run(cmd, 90, stop)
    if not output and code and not DAMAGE.search(err):
        raise ValueError("Could not measure decoded streams")
    coverage = sample_coverage(output, length, audio)
    return coverage, bool(code or (err and err != OUTPUT_WARNING))


def assess_playback(path, at, duration, audio, threads, stop, level):
    """Test across a fault, then independently seek into the remaining timeline."""
    start = max(0, at - 5)
    length = min(25, duration - start)
    coverage, warning = playback_window(path, start, length, audio, threads, stop)
    first = max(0, math.ceil((at - start) * 2))
    after = coverage[first:]
    # Require two seconds of consecutive output. Report sample times, not an
    # estimate of how many bytes or seconds could be salvaged.
    recovered = next((i for i in range(len(after) - 3) if all(after[i : i + 4])), None)
    continuous = (
        round(start + (first + recovered) / 2, 2) if recovered is not None else None
    )
    remaining = duration - at
    later = []
    if remaining > 6:
        starts = [at + 20, duration - 5]
        if level == "deep":
            starts.extend(at + remaining * f for f in (0.25, 0.5, 0.75))
        for t in sorted(starts):
            if t < at + 1 or t > duration - 5 or (later and t - later[-1]["at"] < 5):
                continue
            bins, errors = playback_window(path, t, 5, audio, threads, stop)
            later.append({"at": round(t, 2), "ok": sum(bins) >= 9, "errors": errors})
    failed = sum(not s["ok"] for s in later)
    good = next((s["at"] for s in later if s["ok"]), None)
    if remaining <= 1 and sum(coverage) >= max(1, len(coverage) - 3):
        outcome = "end"
        impact = "minor"
    elif continuous is None and good is None and remaining < min(30, duration * 0.01):
        outcome = "short"
        impact = "degraded"
    elif failed >= 2 or (continuous is None and good is None and remaining >= 5):
        outcome = "recurring" if good is not None or continuous is not None else "none"
        impact = "severe"
    elif continuous is None:
        outcome = "seek" if good is not None else "short"
        impact = "degraded"
    elif failed or sum(s["errors"] for s in later) >= 2:
        outcome = "recurring"
        impact = "degraded"
    elif all(after) and all(not s["errors"] for s in later) and all(coverage):
        outcome = "continuous"
        impact = "minor"
    else:
        outcome = "resumed"
        impact = "degraded"
    return {
        "impact": impact,
        "outcome": outcome,
        "continuous": continuous,
        "seek": good,
        "samples": later,
        "warning": warning,
    }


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

    def fault(status, detail, at):
        finding = finish(status, detail, at)
        if (
            re.fullmatch(
                r"\[h264 @ [^]]+\] missing picture in access unit with size 5", detail
            )
            and duration - at < 0.1
        ):
            finding["playback"] = {"impact": "minor", "outcome": "end"}
            return finding
        try:
            finding["playback"] = assess_playback(
                path, at, duration, audio, threads, stop, level
            )
        except (ValueError, OSError):
            finding["playback"] = {"impact": "unknown", "outcome": "inconclusive"}
        return finding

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
        if code or (err and level == "quick"):
            return finish(
                "corrupted" if truncated or DAMAGE.search(err) else "suspicious",
                issue or err.strip() or "Probe failed",
            )
        probe_warning = err.strip()
        info = json.loads(data)
        audio = any(s.get("codec_type") == "audio" for s in info.get("streams", []))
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
                return fault(
                    "corrupted" if damaged else "suspicious",
                    " · ".join(filter(None, [issue, err.strip() or "Decode failed"])),
                    at,
                )
            if (
                not re.search(r"frame=\s*[1-9]", progress)
                or elapsed < min(5, duration - start) - 1
            ):
                return fault(
                    "corrupted" if truncated else "suspicious",
                    issue or "Missing frames or short sample",
                    at,
                )
            if len(windows) == 1 and duration - elapsed > 2:
                return fault(
                    "corrupted" if truncated else "suspicious",
                    issue or "Decode ended early",
                    at,
                )
        if issue or probe_warning:
            finding = finish(
                "corrupted" if truncated else "suspicious", issue or probe_warning
            )
            if deep and not truncated:
                finding["playback"] = {"impact": "minor", "outcome": "complete"}
            return finding
        detail = "Full decode" if deep else "Sampled decode"
        if timestamp_warning:
            detail += " · output timestamp warning only"
        return finish("healthy", detail)
    except (OSError, ValueError) as exc:
        return finish("unchecked", str(exc))
