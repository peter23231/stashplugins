"""Decide what a browser can play, and make a playable MP4 with ffmpeg."""

import contextlib
import ctypes
import json
import os
import select
import shutil
import signal
import subprocess
import tempfile
from pathlib import Path

PRESETS = (
    "ultrafast",
    "superfast",
    "veryfast",
    "faster",
    "fast",
    "medium",
    "slow",
    "slower",
    "veryslow",
)
HEVC = ("hevc", "h265")
# The audio matches what Stash offers as a direct stream. Stash never counts MKV as
# playable when it makes transcodes, but its player streams MKV directly and that works.
CONTAINERS = {
    "h264": ("mp4", "matroska"),
    "hevc": ("mp4", "matroska"),
    "h265": ("mp4", "matroska"),
    "vp8": ("webm", "matroska"),
    "vp9": ("webm", "mp4", "matroska"),
    "av1": ("webm", "mp4", "matroska"),
}
AUDIO = {
    "mp4": ("aac", "mp3", "opus"),
    "webm": ("vorbis", "opus"),
    "matroska": ("aac", "mp3", "vorbis", "opus"),
}
TEXT_SUBTITLES = ("subrip", "ass", "ssa", "webvtt", "mov_text", "text")
HDR = ("smpte2084", "arib-std-b67")


class Stopped(Exception):
    pass


class Failed(Exception):
    """A problem with a message meant for the user."""


def playable(file, hevc=False):
    """Judge a Stash file entry. With hevc set, HEVC counts as unplayable."""
    video = file["video_codec"].lower()
    container = file["format"].lower()
    audio = file["audio_codec"].lower()
    if hevc and video in HEVC:
        return False
    return container in CONTAINERS.get(video, ()) and (
        not audio or audio in AUDIO[container]
    )


def lossless(file, hevc=False):
    """Whether the picture can probably be kept as is. The real check needs ffprobe."""
    video = file["video_codec"].lower()
    if video in HEVC:
        return not hevc
    return video in ("h264", "vp9", "av1") and file["format"].lower() != "avi"


def probe(ffprobe, path):
    result = subprocess.run(
        [ffprobe, "-v", "error", "-show_format", "-show_streams", "-of", "json", path],
        capture_output=True,
        check=False,
    )
    try:
        data = json.loads(result.stdout)
    except ValueError:
        data = {}
    if result.returncode or not data.get("streams"):
        raise Failed("ffmpeg cannot read this file. " + tail(result.stderr))
    return data


def streams(info, kind):
    return [
        s
        for s in info["streams"]
        if s.get("codec_type") == kind
        and not (s.get("disposition") or {}).get("attached_pic")
    ]


def seconds(value):
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        return 0.0


def length(info):
    return seconds(info["format"].get("duration"))


def ratio(value):
    top, _, bottom = str(value or "").partition("/")
    return seconds(top) / (seconds(bottom or 1) or 1)


def clock(value):
    minutes, rest = divmod(round(value), 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02}:{rest:02}" if hours else f"{minutes}:{rest:02}"


def tail(raw):
    lines = [x.strip() for x in raw.decode(errors="replace").splitlines() if x.strip()]
    return " · ".join(lines[-2:])[-400:]


def keeps_picture(info, hevc):
    video = streams(info, "video")[0]
    codec, pixels = video.get("codec_name"), video.get("pix_fmt")
    if codec == "h264":
        # AVI has no display times, so reordered frames would play out of order.
        reordered = info["format"]["format_name"] == "avi" and video.get("has_b_frames")
        return pixels in ("yuv420p", "yuvj420p") and not reordered
    if codec == "hevc":
        return not hevc and pixels in ("yuv420p", "yuvj420p", "yuv420p10le")
    return codec in ("vp9", "av1")


def arguments(info, source, target, keep, settings, modern):
    """Build the ffmpeg arguments and collect what the user should know."""
    video = streams(info, "video")[0]
    notes = []
    args = ["-fflags", "+genpts", "-i", source, "-map", f"0:{video['index']}"]
    if keep:
        args += ["-c:v", "copy"]
        if video["codec_name"] == "hevc":
            args += ["-tag:v", "hvc1"]
        notes.append("Picture copied without quality loss")
    else:
        if video.get("color_transfer") in HDR:
            raise Failed(
                "This is an HDR video. Converting it would give wrong colours, so it was skipped."
            )
        filters = []
        if video.get("field_order") in ("tt", "bb", "tb", "bt"):
            filters.append("yadif=deint=interlaced")
            notes.append("Deinterlaced")
        if video.get("width", 0) % 2 or video.get("height", 0) % 2:
            filters.append("pad=ceil(iw/2)*2:ceil(ih/2)*2")
        if filters:
            args += ["-vf", ",".join(filters)]
        average = ratio(video.get("avg_frame_rate"))
        if ratio(video.get("r_frame_rate")) > 120 and 1 <= average <= 120:
            # Some WMV files claim 1000 fps, which players would take literally.
            args += ["-r", video["avg_frame_rate"]]
        else:
            args += ["-fps_mode" if modern else "-vsync", "vfr"]
        args += ["-c:v", "libx264", "-preset", settings["preset"]]
        args += ["-crf", str(settings["crf"]), "-pix_fmt", "yuv420p"]
        notes.append("Picture converted to H.264")
    for n, audio in enumerate(streams(info, "audio")):
        codec = audio.get("codec_name")
        if codec in (None, "none", "unknown"):
            raise Failed("ffmpeg cannot read the audio of this file.")
        args += ["-map", f"0:{audio['index']}"]
        if codec in AUDIO["mp4"]:
            args += [f"-c:a:{n}", "copy"]
        else:
            rate = "192k" if (audio.get("channels") or 2) <= 2 else "384k"
            args += [f"-c:a:{n}", "aac", f"-b:a:{n}", rate]
            layout = audio.get("channel_layout") or "unknown"
            if layout == "unknown" and audio.get("channels"):
                # Speex, for example. The encoder refuses sound without a layout, and
                # this sets the usual one for the same number of channels.
                args += [f"-ac:a:{n}", str(audio["channels"])]
    dropped = False
    for subtitle in streams(info, "subtitle"):
        if subtitle.get("codec_name") in TEXT_SUBTITLES:
            args += ["-map", f"0:{subtitle['index']}"]
        else:
            dropped = True
    if dropped:
        notes.append("Image subtitles are only in the original, MP4 cannot hold them")
    args += ["-c:s", "mov_text", "-map_metadata", "0", "-map_chapters", "0"]
    args += ["-max_muxing_queue_size", "4096", "-movflags", "+faststart"]
    return [*args, "-f", "mp4", target], notes


def child_setup():
    # Stash stops a task by killing Python only. This takes ffmpeg down with it.
    with contextlib.suppress(OSError, AttributeError):
        ctypes.CDLL(None).prctl(1, signal.SIGKILL)
    os.nice(10)


def run(ffmpeg, args, tick):
    """Run ffmpeg. tick gets the position in seconds and may raise Stopped."""
    command = [ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-nostats", "-y"]
    with tempfile.TemporaryFile() as log:
        process = subprocess.Popen(
            [*command, "-progress", "pipe:1", *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=log,
            preexec_fn=child_setup,  # noqa: PLW1509 - this process has no threads
        )
        position = 0.0
        try:
            pending = b""
            while True:
                if select.select([process.stdout], [], [], 2)[0]:
                    chunk = os.read(process.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    *lines, pending = (pending + chunk).split(b"\n")
                    for line in lines:
                        # Despite the name, out_time_ms is in microseconds too.
                        if line.startswith(b"out_time_ms="):
                            position = seconds(line[12:]) / 1e6 or position
                tick(position)
            code = process.wait()
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            process.stdout.close()
        log.seek(0)
        return code, log.read()


def verify(info, result):
    """The user may delete the original later, so the copy has to be complete."""
    if len(streams(result, "audio")) != len(streams(info, "audio")):
        raise Failed("The converted file is missing an audio track.")
    videos = streams(result, "video")
    if not videos:
        raise Failed("The converted file has no picture.")
    expected, got = length(info), length(result)
    picture = seconds(videos[0].get("duration")) or got
    allowed = min(5, max(1, expected * 0.01))
    if expected and got < expected - allowed:
        raise Failed(
            f"The original should be {clock(expected)} long, but only {clock(got)} "
            "could be converted. It may be damaged."
        )
    if expected and got > expected + max(5, expected * 0.05):
        raise Failed(
            f"The converted file is {clock(got)} long instead of {clock(expected)}."
        )
    notes = []
    if not expected:
        notes.append("The original does not state its length, so it may be cut off")
    if got - picture > max(5, allowed):
        notes.append(
            f"Picture ends {clock(got - picture)} before the sound, compare both files"
        )
    for audio in streams(result, "audio"):
        short = picture - (seconds(audio.get("duration")) or picture)
        if short > max(5, picture * 0.01):
            notes.append(f"Audio ends {clock(short)} before the picture")
            break
    return notes


def shows_picture(ffmpeg, path, at, tick):
    code, _ = run(
        ffmpeg,
        ["-ss", str(at), "-i", path, "-map", "0:v:0", "-frames:v", "5"]
        + ["-f", "framemd5", os.devnull],
        lambda _: tick(None),
    )
    return code == 0


def make(tools, source, target, settings, tick):
    """Write a verified copy of source to target and return notes about it."""
    ffmpeg, ffprobe = tools
    info = probe(ffprobe, source)
    if not streams(info, "video"):
        raise Failed("This file has no picture.")
    keep = keeps_picture(info, settings["hevc"])
    copy_only = settings.get("copy_only")
    if copy_only and not keep:
        raise Failed("Skipped, this video needs re-encoding. Retry re-encodes it.")
    size = os.path.getsize(source)
    need = size * (1.1 if keep else 1.5) + 200e6
    free = shutil.disk_usage(Path(target).parent).free
    if free < need:
        raise Failed(
            f"Not enough disk space: {free / 1e9:.1f} GB free, "
            f"about {need / 1e9:.1f} GB needed."
        )
    options = subprocess.run(
        [ffmpeg, "-hide_banner", "-h", "long"], capture_output=True, check=False
    ).stdout
    modern = b"-fps_mode" in options
    for copy in (True, False) if keep else (False,):
        args, notes = arguments(info, source, target, copy, settings, modern)
        code, log = run(ffmpeg, args, tick)
        try:
            if code:
                raise Failed("ffmpeg failed. " + tail(log))
            result = probe(ffprobe, target)
            notes += verify(info, result)
            if copy and not shows_picture(ffmpeg, target, length(result) / 2, tick):
                raise Failed("The copied picture does not decode.")
        except Failed:
            if copy and not copy_only:
                continue
            raise
        if log.strip():
            notes.append("ffmpeg reported errors in the original, compare both files")
        return notes
    raise AssertionError("unreachable")
