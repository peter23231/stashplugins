"""Read-only video checks. No Stash dependencies."""

import collections
import json
import math
import os
import re
import select
import struct
import subprocess
import tempfile
import time

# Bump when verdicts change. Stored results from older versions are rechecked,
# and desktop workers with another version are refused.
VERSION = 3
LEVELS = ("quick", "smart", "deep")
VERDICTS = ("broken", "glitchy", "fine", "unchecked")
DAMAGE = re.compile(
    r"invalid nal|error splitting .*nal|corrupt input packet|"
    r"decode_slice_header error|invalid bitstream|crc mismatch|"
    r"error while decoding|channel element.*(duplicate|not allocated)|"
    r"moov atom not found|partial file|invalid data found when processing input|"
    r"ebml header parsing failed|end of file",
    re.IGNORECASE,
)
# The disk or network failed, which says nothing about the video itself.
UNREADABLE = re.compile(
    r"input/output error|permission denied|no such file|stale file handle|"
    r"connection (timed out|reset)|transport endpoint|host is down",
    re.IGNORECASE,
)
UNSUPPORTED = re.compile(
    r"no decoder found|decoder .*not found|decoder \(codec .*\) not found|"
    r"unknown decoder|unrecognized option|option .*not found|"
    r"error parsing options|error splitting the argument list",
    re.IGNORECASE,
)
# Reference bookkeeping after an open GOP and reordered output timestamps.
# Neither loses a frame on its own.
HARMLESS = re.compile(
    r"co located POCs unavailable|mmco: unref short failure|"
    r"non[- ]monoton\w+ (increasing )?dts",
    re.IGNORECASE,
)
# Decoding only keyframes breaks the references between frames, so healthy
# HEVC and H.264 can log these in Smart.
KEYFRAMES_ONLY = re.compile(
    r"duplicate POC|illegal short term buffer|could not find ref|"
    r"reference (picture|frame)|first field|missing field",
    re.IGNORECASE,
)
MESSAGE = re.compile(r"\[(warning|error|fatal|panic)\] (.*)")
CORRUPT = re.compile(
    r"packet corrupt|corrupt (input packet|decoded frame)", re.IGNORECASE
)
PACKET = re.compile(
    r"(\d+), +(-?\d+), +(-?\d+), +\d+, +\d+, +0x[0-9a-f]{8}(?:, +[FS]=[^\[]*)?"
)
TIMEBASE = re.compile(r"#tb (\d+): (\d+)/(\d+)")
# ffmpeg closes gaps in these by shifting what follows, so lost time only
# shows up as a shorter total.
SHIFTING = {"mpegts", "mpeg", "avi"}
ASF_HEADER = bytes.fromhex("3026b2758e66cf11a6d900aa0062ce6c")
ASF_PROPERTIES = bytes.fromhex("a1dcab8c47a9cf118ee400c00c205365")
# One line per packet or frame, written immediately to keep the order.
TIMELINE = ["-max_interleave_delta", "200000", "-flush_packets", "1"]
TIMELINE += ["-f", "framecrc", "pipe:1"]
# Cropping is free and keeps the checksums from costing decode time.
CROP = "crop=min(iw\\,16):min(ih\\,16):0:0"
# Garbage can decode as audio with an impossible channel layout. Converting that
# makes ffmpeg give up on the rest of the file, picking one channel does not.
MONO = "pan=mono|c0=c0"
MAX_SPANS = 20
MAX_CONFIRMED = 8


class Stopped(Exception):
    pass


def run(cmd, timeout, stop):
    # Avoid pipe deadlocks and unbounded memory.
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
                    raise TimeoutError("Reading the file headers timed out")
                try:
                    proc.wait(timeout=0.25)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if proc.poll() is None:
                proc.kill()
        out.seek(0)
        err.seek(0)
        return (
            proc.returncode,
            out.read(1_048_576).decode(errors="replace"),
            err.read(4096).decode(errors="replace"),
        )


def lines(cmd, stop, stall):
    """Yield merged output lines. Only silence times out, so slow files finish."""
    with subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    ) as proc:
        try:
            pending = b""
            heard = polled = time.monotonic()
            while True:
                ready = select.select([proc.stdout], [], [], 0.25)[0]
                now = time.monotonic()
                if not ready or now - polled > 0.25:
                    polled = now
                    if stop():
                        raise Stopped()
                if not ready:
                    if now - heard > stall:
                        raise TimeoutError(f"No progress for {stall} seconds")
                    continue
                heard = now
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                *done, pending = (pending + chunk).split(b"\n")
                pending = pending[-65536:]
                for raw in done:
                    yield raw.decode(errors="replace")
            if pending:
                yield pending.decode(errors="replace")
            yield proc.wait()
        finally:
            if proc.poll() is None:
                proc.kill()


def container_issue(path, size, tail):
    """Return a description and the number of bytes missing from the end."""
    if not size:
        return "Empty file", 0
    with open(path, "rb") as f:
        if tail and size >= 1048576:
            f.seek(-1048576, 2)
            if not any(f.read(1048576)):
                return "Final MiB is entirely zero-filled", 0
        f.seek(0)
        # AVI and ASF state their size, but ffmpeg hides a missing end.
        head = f.read(8192)
        declared = 0
        if head[:4] == b"RIFF" and len(head) >= 8:
            declared = struct.unpack_from("<I", head, 4)[0] + 8
        elif head[:16] == ASF_HEADER:
            at = head.find(ASF_PROPERTIES)
            if 0 < at <= len(head) - 92 and not head[at + 88] & 1:  # not a broadcast
                declared = struct.unpack_from("<Q", head, at + 40)[0]
        if size < declared:
            return f"Cut off · missing {declared - size:,} bytes", declared - size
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
                missing = start + length - size
                return (
                    f"Truncated MP4 box {kind.decode('ascii')} · missing {missing:,} bytes",
                    missing,
                )
            f.seek(start + length)
    return None, 0


def probe(path, stop):
    entries = (
        "format=duration,format_name:stream=codec_type,codec_name,duration"
        ":stream_tags=DURATION:stream_disposition=attached_pic"
    )
    return run(
        ["ffprobe", "-v", "error", "-show_entries", entries, "-of", "json", str(path)],
        120,
        stop,
    )


def seconds(value):
    """Parse ffprobe durations, either seconds or a Matroska HH:MM:SS tag."""
    try:
        total = 0.0
        for part in str(value).split(":"):
            total = total * 60 + float(part)
    except ValueError:
        return 0
    return total if math.isfinite(total) and total > 0 else 0


def expected_length(info, video, audio):
    # The container can be longer than the footage because of a subtitle track.
    primary = [
        seconds(s.get("duration"))
        or seconds((s.get("tags") or {}).get("DURATION") or "")
        for s in video[:1] + audio[:1]
    ]
    whole = seconds(info.get("format", {}).get("duration"))
    return max(primary) if primary and all(primary) else whole


def command(path, level, threads, gpu, audio):
    cmd = ["ffmpeg", "-nostdin", "-nostats", "-hide_banner"]
    cmd += ["-v", "repeat+level+warning", "-max_error_rate", "1"]
    cmd += ["-threads", str(threads)]
    if level == "smart":
        # Read every packet, decode all audio and only the video keyframes.
        cmd += ["-skip_frame:v", "nokey", "-i", str(path), "-map", "0:V:0"]
        if audio:
            cmd += ["-map", "0:a:0", "-af", MONO]
        cmd += ["-c:v", "copy", *TIMELINE]
        # A separate output, so sparse keyframes cannot delay the timeline.
        return cmd + ["-map", "0:V:0", "-noautoscale", "-f", "null", "-"]
    if gpu:
        cmd += ["-hwaccel", "auto"]
    cmd += ["-i", str(path), "-map", "0:V"]
    if audio:
        cmd += ["-map", "0:a", "-af", MONO]
    return cmd + ["-vf", CROP, "-fps_mode", "passthrough", *TIMELINE]


class Timeline:
    """What came out of ffmpeg, second by second."""

    def __init__(self, audio_index, keyframes_only=False):
        self.keyframes_only = keyframes_only
        self.audio_index = audio_index
        self.errors = collections.Counter()
        self.messages = {}
        self.video = set()
        self.audio = set()
        self.last = {}
        self.code = None

    def read(self, output):
        scale = {}
        now = 0
        for line in output:
            if isinstance(line, int):
                self.code = line
                break
            packet = PACKET.search(line)
            if packet:
                index = int(packet[1])
                stamp = int(packet[3])
                if abs(stamp) > 1 << 60:  # no presentation time
                    stamp = int(packet[2])
                at = max(0, stamp * scale.get(index, 0))
                self.last[index] = max(self.last.get(index, 0), at)
                if index == 0:
                    now = at
                    self.video.add(int(at))
                elif index == self.audio_index:
                    self.audio.add(int(at))
                    now = max(now, at)
            elif line.startswith("#"):
                base = TIMEBASE.match(line)
                if base and int(base[3]):
                    scale[int(base[1])] = int(base[2]) / int(base[3])
                continue
            # Messages and packets share a pipe to keep their order, so either
            # can appear in the middle of a line.
            message = MESSAGE.search(PACKET.sub("", line))
            if not message or HARMLESS.search(message[2]):
                continue
            if self.keyframes_only and KEYFRAMES_ONLY.search(message[2]):
                continue
            if message[1] == "warning" and not CORRUPT.search(message[2]):
                continue
            self.errors[int(now)] += 1
            if message[2] and len(self.messages) < 4:
                self.messages.setdefault(re.sub(r"\d+", "", message[2]), message[2])
        return self

    @property
    def end(self):
        return max(
            (self.last[i] for i in (0, self.audio_index) if i in self.last), default=0
        )

    def text(self):
        return " · ".join(self.messages.values())


def runs(items, gap=1):
    out = []
    for n in sorted(items):
        if out and n - out[-1][1] <= gap:
            out[-1][1] = n
        else:
            out.append([n, n])
    return out


def damage(line, expected, has_audio, container):
    """Turn a timeline into [start, end] spans of damaged seconds."""
    bad = set(line.errors)
    ends = [line.last.get(0, 0)]
    if has_audio and line.audio:
        ends.append(line.last.get(line.audio_index, 0))
    whole = set(range(int(min(ends))))
    no_video = whole - line.video
    no_audio = whole - line.audio if len(ends) == 2 else set()
    if len(ends) == 2:
        bad |= no_video & no_audio
    # A single silent stream can be intentional (slideshows, sparse audio)
    # unless it borders on an error.
    for missing in (no_video, no_audio):
        for first, last in runs(missing):
            if any(first - 2 <= n <= last + 2 for n in line.errors):
                bad.update(range(first, last + 1))
    spans = [[a, b + 1] for a, b in runs(bad, 3)]

    missing = expected - line.end
    if missing > 2:
        near_end = line.errors and max(line.errors) >= int(line.end) - 2
        if container in SHIFTING and line.errors and not near_end:
            worst = max(line.errors, key=line.errors.get)
            # Joined recordings have unrelated clocks and a meaningless length.
            if container == "avi" or missing < line.end:
                spans.append([worst, worst + missing])
        elif container not in ("mpegts", "mpeg"):
            spans.append([line.end, expected])
    merged = []
    for a, b in sorted(spans):
        b = min(b, max(expected, line.end))
        a = min(a, b)
        if merged and a - merged[-1][1] <= 2:
            merged[-1][1] = max(b, merged[-1][1])
        else:
            merged.append([a, b])
    return [[round(a, 1), round(b, 1)] for a, b in merged]


def fails_to_decode(path, start, end, audio, threads, stop):
    """Decode one place the way a player would, starting well before it."""
    begin = max(0, start - 10)
    cmd = ["ffmpeg", "-nostdin", "-nostats", "-hide_banner"]
    cmd += ["-v", "repeat+level+warning", "-max_error_rate", "1"]
    cmd += ["-threads", str(threads), "-ss", str(begin), "-i", str(path)]
    cmd += ["-t", "18", "-map", "0:V:0"]
    if audio:
        cmd += ["-map", "0:a:0", "-af", MONO]
    cmd += ["-vf", CROP, "-fps_mode", "passthrough", *TIMELINE]
    line = Timeline(1 if audio else None).read(lines(cmd, stop, 300))
    if not line.video:
        return True
    # Errors right after the seek only show that it landed between keyframes.
    first = start - begin - 2
    last = min(end, start + 5) - begin + 2
    return any(first <= second <= last for second in line.errors)


def confirm(path, spans, line, expected, audio, container, threads, stop):
    """Drop Smart findings that a normal decode does not reproduce."""
    errors, line.errors = line.errors, collections.Counter()
    missing = damage(line, expected, audio, container)
    line.errors = errors
    kept = [s for s in spans if any(a < s[1] and s[0] < b for a, b in missing)]
    doubtful = [s for s in spans if s not in kept]
    if len(doubtful) > MAX_CONFIRMED:
        step = (len(doubtful) - 1) / (MAX_CONFIRMED - 1)
        picks = [doubtful[round(i * step)] for i in range(MAX_CONFIRMED)]
    else:
        picks = doubtful
    real = [s for s in picks if fails_to_decode(path, *s, audio, threads, stop)]
    kept += doubtful if len(real) == len(picks) else real
    return sorted(kept) or missing


def at_edge(spans, line, length):
    """Recordings often start or stop in the middle of a frame."""
    return length > 10 and all(
        (b <= 1 or a >= int(line.end) - 1) and b - a <= 2 for a, b in spans
    )


def check(path, level, threads=2, stop=lambda: False, gpu=False):
    duration = None

    def finish(status, detail, spans=None):
        result = {
            "status": status,
            "level": level,
            "detail": detail[:500],
            "duration": duration,
            "at": spans[0][0] if spans else None,
        }
        if spans:
            result["damage"] = {
                "lost": round(sum(b - a for a, b in spans), 1),
                "count": len(spans),
                "spans": spans[:MAX_SPANS],
            }
        return result

    try:
        size = os.stat(path).st_size
        issue, missing = container_issue(path, size, level != "quick")
        if not size:
            return finish("broken", issue)
        code, data, err = probe(path, stop)
        if code:
            reason = err.strip() or "ffprobe failed"
            if code < 0 or UNREADABLE.search(err) or not DAMAGE.search(err):
                return finish("unchecked", reason)
            return finish("broken", " · ".join(filter(None, [issue, reason])))
        info = json.loads(data)
        streams = info.get("streams", [])
        video = [
            s
            for s in streams
            if s.get("codec_type") == "video"
            and not (s.get("disposition") or {}).get("attached_pic")
        ]
        audio = [s for s in streams if s.get("codec_type") == "audio"]
        if not video:
            return finish("broken", "No video stream")
        duration = expected_length(info, video, audio) or None
        if level == "quick":
            if missing:
                return finish("broken" if missing > size * 0.05 else "glitchy", issue)
            if err and UNREADABLE.search(err):
                return finish("unchecked", err.strip())
            return finish(
                *(("glitchy", err.strip()) if err else ("fine", "Headers only"))
            )

        deep = level == "deep"
        audio_index = (len(video) if deep else 1) if audio else None
        cmd = command(path, level, threads, gpu and deep, bool(audio))
        line = Timeline(audio_index, not deep).read(lines(cmd, stop, 300))
        if gpu and deep and (line.code or line.errors):
            return check(path, level, threads, stop)
        text = line.text()
        # A decoder can crash on garbage. SIGKILL is more likely low memory.
        crashed = line.code < 0 and (line.code == -9 or not line.errors)
        if crashed or UNREADABLE.search(text):
            return finish("unchecked", text or f"ffmpeg stopped ({line.code})")
        if UNSUPPORTED.search(text):
            return finish("unchecked", "This ffmpeg cannot decode the file · " + text)
        if not line.video:
            if line.code and not DAMAGE.search(text):
                return finish("unchecked", text or "ffmpeg failed")
            return finish(
                "broken", " · ".join(filter(None, [issue, text])) or "No frames"
            )
        length = max(duration or 0, line.end)
        container = info.get("format", {}).get("format_name", "")
        expected = duration or 0
        if missing and container in ("avi", "asf") and expected - line.end <= 2:
            expected = length = line.end * (1 + missing / size)
        spans = damage(line, expected, bool(audio), container)
        if spans and not deep and not at_edge(spans, line, length):
            spans = confirm(
                path, spans, line, expected, bool(audio), container, threads, stop
            )
        duration = round(length, 2)
        if spans and not at_edge(spans, line, length):
            lost = sum(b - a for a, b in spans)
            # Half a minute is a lost scene in anything, less matters in a clip.
            broken = lost >= min(30, max(2, length * 0.05))
            detail = " · ".join(filter(None, [issue, text])) or "Footage is missing"
            return finish("broken" if broken else "glitchy", detail, spans)
        notes = ["Every frame decoded" if deep else "Whole file read"]
        if issue:
            notes.append("all footage is there despite: " + issue)
        if spans:
            notes.append("ignored a warning at the very start or end")
        return finish("fine", " · ".join(notes))
    except (OSError, ValueError) as exc:
        return finish("unchecked", str(exc))
