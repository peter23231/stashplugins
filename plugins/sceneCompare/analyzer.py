#!/usr/bin/env python3
"""Modular media analysis engine for Stash SceneCompare.

Uses only the Python 3 standard library plus ffmpeg/ffprobe.
All functions are decoupled from Stash's stdin/stdout adapter so they can be
tested directly on synthetic fixtures without a running Stash instance.
"""

import base64
import ctypes
import fcntl
import hashlib
import json
import math
import os
import sys
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import time

ANALYZER_VERSION = "1.3.0"

# Low-resolution grayscale fingerprint dimensions (fast, deterministic, stdlib-only)
FP_W = 32
FP_H = 18
FP_BYTES = FP_W * FP_H

# Decoder error patterns that indicate real media/stream damage (not benign muxer warnings)
DECODER_ERROR_RE = re.compile(
    r"(invalid nal|error splitting the nal|corrupt|damaged|invalid data found|"
    r"concealing \d+ dc|missing reference picture|decode_slice_header error|"
    r"no frame!|truncated|invalid bitstream|crc mismatch|channel element.*not allocated|"
    r"reserved bit set|prediction is not allowed|invalid band type|error while decoding)",
    re.IGNORECASE,
)

# Benign muxer / VFR timestamp messages that must NOT be treated as file corruption
BENIGN_WARNING_RE = re.compile(
    r"(non-monotonic dts in output stream|past duration .* too large|"
    r"deprecated pixel format|discarding \d+ .* frames)",
    re.IGNORECASE,
)

PTS_TIME_RE = re.compile(r"pts_time:\s*(-?\d+(?:\.\d+)?)")
SHOWINFO_N_RE = re.compile(r"\bn:\s*(\d+)")

MAX_ERROR_EXAMPLES = 15
# Entries are keyed by file size and mtime, so age only limits how long orphans stay on disk.
CACHE_TTL_SECONDS = 180 * 24 * 60 * 60

# Full-size crop used to measure sharpness and compression blocks
DETAIL_W = 960
DETAIL_H = 540
# Detail ratios below this are treated as equal
DETAIL_WIN_RATIO = 1.15


# ---------------------------------------------------------------------------
# Helpers & Binary Checks
# ---------------------------------------------------------------------------
def check_binaries():
    """Return availability of ffmpeg and ffprobe."""
    return {
        "ffmpeg": shutil.which("ffmpeg"),
        "ffprobe": shutil.which("ffprobe"),
    }


def _safe_float(val):
    if val is None or val == "" or val == "N/A":
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (ValueError, TypeError):
        return None


def _safe_int(val):
    if val is None or val == "" or val == "N/A":
        return None
    try:
        return int(val)
    except (ValueError, TypeError):
        return None


def _parse_rate(rate_str):
    """Parse rational frame rate like '30000/1001' into float or None."""
    if not rate_str or rate_str in ("0/0", "N/A"):
        return None
    if "/" in str(rate_str):
        parts = str(rate_str).split("/", 1)
        num = _safe_float(parts[0])
        den = _safe_float(parts[1])
        if num is not None and den and den > 0:
            val = num / den
            return val if val > 0 else None
        return None
    val = _safe_float(rate_str)
    return val if (val is not None and val > 0) else None


def file_fingerprint(file_id, path):
    """Compute a fast filesystem fingerprint (size + mtime_ns) for cache keying."""
    st = os.stat(path)
    return {
        "file_id": str(file_id),
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
    }


def fingerprint_key(fp, extra=""):
    raw = f"{ANALYZER_VERSION}|{fp.get('file_id')}|{fp.get('size')}|{fp.get('mtime_ns')}|{extra}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def pair_fingerprint_key(fp_a, fp_b, extra=""):
    raw = (
        f"{ANALYZER_VERSION}|"
        f"{fp_a.get('file_id')}:{fp_a.get('size')}:{fp_a.get('mtime_ns')}|"
        f"{fp_b.get('file_id')}:{fp_b.get('size')}:{fp_b.get('mtime_ns')}|{extra}"
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def sha256_file(path, chunk_size=1024 * 1024, cancel_check=None):
    """Hash a whole file. Returns None when cancelled."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            if cancel_check and cancel_check():
                return None
            buf = f.read(chunk_size)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def sample_digest(path, size, chunk=65536):
    """Digest of the start, middle and end. Different digests prove the files differ."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for pos in (0, max(0, size // 2 - chunk // 2), max(0, size - chunk)):
            f.seek(pos)
            h.update(f.read(chunk))
    return h.hexdigest()


def same_physical_file(path_a, path_b):
    """True when two paths lead to the same data, so deleting one would lose both.

    Hard links are excluded: each link can be removed without affecting the other.
    """
    try:
        if os.path.realpath(path_a) == os.path.realpath(path_b):
            return True
        a, b = os.stat(path_a), os.stat(path_b)
    except OSError:
        return False
    return (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino) and a.st_nlink == 1


# ---------------------------------------------------------------------------
# Private Atomic Disk Cache (outside served assets/)
# ---------------------------------------------------------------------------
class AnalysisCache:
    """Private per-file and per-pair JSON cache with file locking and atomic writes."""

    def __init__(self, cache_dir):
        self.cache_dir = cache_dir

    def _entry_path(self, key):
        safe = re.sub(r"[^a-zA-Z0-9_-]", "", str(key))
        return os.path.join(self.cache_dir, f"{safe}.json")

    def _lock_path(self, key):
        safe = re.sub(r"[^a-zA-Z0-9_-]", "", str(key))
        return os.path.join(self.cache_dir, f"{safe}.lock")

    def get(self, key, ttl=CACHE_TTL_SECONDS):
        path = self._entry_path(key)
        if not os.path.isfile(path):
            return None
        try:
            if ttl and (time.time() - os.path.getmtime(path)) > ttl:
                os.unlink(path)
                return None
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if data.get("_analyzer_version") != ANALYZER_VERSION:
                return None
            return data.get("payload")
        except (OSError, ValueError, TypeError):
            return None

    def set(self, key, payload):
        """Atomically persist a completed result. Never caches partial/failed states."""
        if isinstance(payload, dict) and payload.get("state") in ("failed", "cancelled", "running", "queued"):
            return False
        os.makedirs(self.cache_dir, exist_ok=True)
        path = self._entry_path(key)
        lock_path = self._lock_path(key)
        blob = {
            "_analyzer_version": ANALYZER_VERSION,
            "_cached_at": time.time(),
            "payload": payload,
        }
        try:
            with open(lock_path, "w", encoding="utf-8") as lf:
                fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
                fd, tmp_path = tempfile.mkstemp(dir=self.cache_dir, prefix=".tmp_", suffix=".json")
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as tf:
                        json.dump(blob, tf)
                    os.replace(tmp_path, path)
                except Exception:
                    if os.path.exists(tmp_path):
                        try:
                            os.unlink(tmp_path)
                        except OSError:
                            pass
                    raise
                finally:
                    fcntl.flock(lf.fileno(), fcntl.LOCK_UN)
            return True
        except OSError:
            return False

    def prune(self, ttl=CACHE_TTL_SECONDS):
        """Drop expired entries and lock files left by older versions."""
        if not os.path.isdir(self.cache_dir):
            return 0
        removed = 0
        for name in os.listdir(self.cache_dir):
            full = os.path.join(self.cache_dir, name)
            try:
                if name.endswith((".json", ".lock")) and time.time() - os.path.getmtime(full) > ttl:
                    os.unlink(full)
                    removed += 1
            except OSError:
                pass
        return removed

    def clear(self):
        if not os.path.isdir(self.cache_dir):
            return 0
        removed = 0
        for name in os.listdir(self.cache_dir):
            full = os.path.join(self.cache_dir, name)
            if os.path.isfile(full) and (name.endswith(".json") or name.endswith(".lock")):
                try:
                    os.unlink(full)
                    removed += 1
                except OSError:
                    pass
        return removed


# ---------------------------------------------------------------------------
# Phase 1: Rich Probe & Completeness Verification
# ---------------------------------------------------------------------------
def file_dates(path, st, metadata):
    """Filesystem birth, modification and media timestamps have different meanings."""
    born = getattr(st, "st_birthtime", None)
    if born is None and sys.platform.startswith("linux"):
        # GNU stat uses statx where available. NFS and BusyBox may report no birth time.
        try:
            result = subprocess.run(["stat", "-L", "-c", "%W", "--", path],
                                    capture_output=True, text=True, timeout=3, check=True)
            born = int(result.stdout.strip())
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    media = next((item.get("tags", {}).get("creation_time") for item in metadata
                  if (item.get("tags") or {}).get("creation_time")), None)
    return {"birth_time": born if born and born > 0 else None,
            "modified_time": st.st_mtime, "media_created": media}


def probe_file(path, timeout=20):
    """Run ffprobe and return full container + stream metadata. Unknown fields stay None."""
    if not path or not os.path.exists(path):
        return {
            "state": "failed",
            "reason": "file_missing",
            "error": "File not found on storage",
        }
    if not os.access(path, os.R_OK):
        return {
            "state": "failed",
            "reason": "unreadable_storage",
            "error": "File is not readable",
        }

    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return {
            "state": "failed",
            "reason": "missing_binary",
            "error": "ffprobe binary not found",
        }

    cmd = [
        ffprobe,
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        path,
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"state": "failed", "reason": "timeout", "error": "ffprobe timed out"}
    except OSError as exc:
        return {"state": "failed", "reason": "exec_error", "error": str(exc)}

    if proc.returncode != 0:
        return {
            "state": "failed",
            "reason": "unsupported_or_corrupt",
            "error": (proc.stderr or "ffprobe failed").strip()[:400],
        }

    try:
        raw = json.loads(proc.stdout or "{}")
    except ValueError as exc:
        return {"state": "failed", "reason": "parse_error", "error": str(exc)}

    fmt = raw.get("format") or {}
    st = os.stat(path)
    video_streams = []
    audio_streams = []
    subtitle_streams = []

    for s in raw.get("streams") or []:
        ctype = s.get("codec_type")
        tags = s.get("tags") or {}
        disp = s.get("disposition") or {}
        base = {
            "index": _safe_int(s.get("index")),
            "codec": s.get("codec_name") or None,
            "start_time": _safe_float(s.get("start_time")),
            "duration": _safe_float(s.get("duration")),
            "time_base": s.get("time_base") or None,
            "bit_rate": _safe_int(s.get("bit_rate")),
            "language": (tags.get("language") or tags.get("LANGUAGE") or None),
            "title": (tags.get("title") or tags.get("TITLE") or None),
            "is_default": bool(disp.get("default")),
        }
        if ctype == "video":
            # Skip attached cover art pictures
            if disp.get("attached_pic"):
                continue
            base.update({
                "width": _safe_int(s.get("width")),
                "height": _safe_int(s.get("height")),
                "rotation": next((_safe_int(d.get("rotation")) for d in s.get("side_data_list") or []
                                  if d.get("rotation") is not None), None),
                "pix_fmt": s.get("pix_fmt") or None,
                "avg_frame_rate": _parse_rate(s.get("avg_frame_rate")),
                "r_frame_rate": _parse_rate(s.get("r_frame_rate")),
                "avg_frame_rate_raw": s.get("avg_frame_rate") or None,
                "r_frame_rate_raw": s.get("r_frame_rate") or None,
                "nb_frames": _safe_int(s.get("nb_frames")),
                "sar": s.get("sample_aspect_ratio") or None,
                "dar": s.get("display_aspect_ratio") or None,
            })
            video_streams.append(base)
        elif ctype == "audio":
            base.update({
                "channels": _safe_int(s.get("channels")),
                "channel_layout": s.get("channel_layout") or None,
                "sample_rate": _safe_int(s.get("sample_rate")),
            })
            audio_streams.append(base)
        elif ctype == "subtitle":
            base.update({
                "is_forced": bool(disp.get("forced")),
            })
            subtitle_streams.append(base)

    return {
        "state": "done",
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "dates": file_dates(path, st, [fmt, *(raw.get("streams") or [])]),
        "format_name": fmt.get("format_name") or None,
        "duration": _safe_float(fmt.get("duration")),
        "bit_rate": _safe_int(fmt.get("bit_rate")),
        "start_time": _safe_float(fmt.get("start_time")),
        "video_streams": video_streams,
        "audio_streams": audio_streams,
        "subtitle_streams": subtitle_streams,
    }


try:
    _LIBC = ctypes.CDLL(None) if sys.platform.startswith("linux") else None
except OSError:
    _LIBC = None


def _stop_with_parent():
    """Stash kills a stopped task outright, which would leave a long FFmpeg decode running."""
    _LIBC.prctl(1, signal.SIGTERM)  # PR_SET_PDEATHSIG


def _decode_stream_pts(path, stream_spec, start_sec=None, duration_sec=None, timeout=120, cancel_check=None):
    """Decode a single stream (v:0 or a:0) with passthrough timestamps, streaming stderr in O(1) RAM.

    If cancel_check is supplied, polls it at least every 200ms and terminates ffmpeg immediately if True.
    """
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return {"ok": False, "reason": "missing_binary", "error": "ffmpeg binary not found"}

    is_video = stream_spec.startswith("v")
    flt = "showinfo" if is_video else "ashowinfo"

    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-v", "info"]
    if start_sec is not None and start_sec > 0:
        cmd += ["-ss", f"{start_sec:.3f}"]
    cmd += ["-err_detect", "+crccheck+bitstream+buffer", "-i", path]
    if duration_sec is not None and duration_sec > 0:
        cmd += ["-t", f"{duration_sec:.3f}"]
    cmd += ["-map", f"0:{stream_spec}"]
    if is_video:
        cmd += ["-an", "-sn", "-fps_mode", "passthrough", "-vf", flt]
    else:
        cmd += ["-vn", "-sn", "-af", flt]
    cmd += ["-f", "null", "-"]

    frame_count = 0
    first_pts = None
    last_pts = None
    prev_pts = None
    max_gap = 0.0
    max_gap_at = None
    errors = []
    timed_out = False
    cancelled = False

    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                preexec_fn=_stop_with_parent if _LIBC else None)
        deadline = time.monotonic() + timeout
        buf = b""
        fd = proc.stderr.fileno()
        try:
            while True:
                if cancel_check and cancel_check():
                    cancelled = True
                    proc.terminate()
                    break
                if time.monotonic() > deadline:
                    timed_out = True
                    proc.kill()
                    break
                ready, _, _ = select.select([fd], [], [], 0.2)
                if not ready:
                    if proc.poll() is not None:
                        break
                    continue
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    raw_line, buf = buf.split(b"\n", 1)
                    line = raw_line.decode("utf-8", errors="replace")
                    if "Parsed_showinfo" in line or "Parsed_ashowinfo" in line:
                        m = PTS_TIME_RE.search(line)
                        if m:
                            pts = float(m.group(1))
                            if start_sec is not None and start_sec > 0 and first_pts is None and pts < start_sec * 0.5:
                                pts_offset = start_sec
                            elif start_sec is not None and start_sec > 0 and first_pts is not None:
                                pts_offset = start_sec if first_pts >= start_sec - 1.0 and pts < start_sec * 0.5 else 0.0
                            else:
                                pts_offset = 0.0
                            adj_pts = pts + pts_offset
                            frame_count += 1
                            if first_pts is None:
                                first_pts = adj_pts
                            if prev_pts is not None:
                                gap = adj_pts - prev_pts
                                if gap > max_gap:
                                    max_gap = gap
                                    max_gap_at = prev_pts
                            prev_pts = adj_pts
                            last_pts = adj_pts
                    elif DECODER_ERROR_RE.search(line) and not BENIGN_WARNING_RE.search(line):
                        if len(errors) < MAX_ERROR_EXAMPLES:
                            errors.append(line.strip()[:240])
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if proc.stderr:
                proc.stderr.close()
    except OSError as exc:
        return {"ok": False, "reason": "exec_error", "error": str(exc)}

    if cancelled:
        return {
            "ok": False,
            "reason": "cancelled",
            "frame_count": frame_count,
            "first_pts": first_pts,
            "last_pts": last_pts,
            "errors": errors,
        }

    if timed_out:
        return {
            "ok": False,
            "reason": "timeout",
            "frame_count": frame_count,
            "first_pts": first_pts,
            "last_pts": last_pts,
            "errors": errors,
        }

    return {
        "ok": True,
        "returncode": proc.returncode,
        "frame_count": frame_count,
        "first_pts": first_pts,
        "last_pts": last_pts,
        "max_gap": round(max_gap, 4),
        "max_gap_at": round(max_gap_at, 3) if max_gap_at is not None else None,
        "errors": errors,
    }


def _decode_window_copyts(path, stream_spec, start_sec, duration_sec, timeout=45):
    """Decode a seeked window preserving original presentation timestamps (-copyts)."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return {"ok": False, "reason": "missing_binary", "error": "ffmpeg binary not found"}

    is_video = stream_spec.startswith("v")
    flt = "showinfo" if is_video else "ashowinfo"

    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-v", "info"]
    if start_sec is not None and start_sec > 0:
        cmd += ["-ss", f"{start_sec:.3f}"]
    cmd += ["-copyts", "-err_detect", "+crccheck+bitstream+buffer", "-i", path]
    if duration_sec is not None and duration_sec > 0:
        end_ts = (start_sec or 0.0) + duration_sec
        cmd += ["-to", f"{end_ts:.3f}"]
    cmd += ["-map", f"0:{stream_spec}"]
    if is_video:
        cmd += ["-an", "-sn", "-fps_mode", "passthrough", "-vf", flt]
    else:
        cmd += ["-vn", "-sn", "-af", flt]
    cmd += ["-f", "null", "-"]

    frame_count = 0
    first_pts = None
    last_pts = None
    errors = []
    timed_out = False

    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, errors="replace")
        deadline = time.monotonic() + timeout
        try:
            for line in proc.stderr:
                if time.monotonic() > deadline:
                    timed_out = True
                    proc.kill()
                    break
                if "Parsed_showinfo" in line or "Parsed_ashowinfo" in line:
                    m = PTS_TIME_RE.search(line)
                    if m:
                        pts = float(m.group(1))
                        frame_count += 1
                        if first_pts is None:
                            first_pts = pts
                        last_pts = pts
                elif DECODER_ERROR_RE.search(line) and not BENIGN_WARNING_RE.search(line):
                    if len(errors) < MAX_ERROR_EXAMPLES:
                        errors.append(line.strip()[:240])
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            if proc.stderr:
                proc.stderr.close()
    except OSError as exc:
        return {"ok": False, "reason": "exec_error", "error": str(exc)}

    if timed_out:
        return {"ok": False, "reason": "timeout", "frame_count": frame_count, "first_pts": first_pts, "last_pts": last_pts, "errors": errors}

    return {
        "ok": True,
        "returncode": proc.returncode,
        "frame_count": frame_count,
        "first_pts": first_pts,
        "last_pts": last_pts,
        "errors": errors,
    }


def quick_check(path, probe_data=None, timeout_per_window=30):
    """Phase 1: Decode short windows at start, middle, and end (with earlier retry on end failure)."""
    t0 = time.monotonic()
    if probe_data is None:
        probe_data = probe_file(path)
    if probe_data.get("state") != "done":
        return {
            "state": "failed",
            "coverage": "none",
            "finding": "inconclusive",
            "reasons": [probe_data.get("reason") or "probe_failed"],
            "error": probe_data.get("error"),
            "algorithm_version": ANALYZER_VERSION,
        }

    v_stream = (probe_data.get("video_streams") or [None])[0]
    a_stream = (probe_data.get("audio_streams") or [None])[0]
    expected_v_dur = (v_stream.get("duration") if v_stream else None) or probe_data.get("duration")
    expected_a_dur = (a_stream.get("duration") if a_stream else None) or probe_data.get("duration")
    dur = expected_v_dur or expected_a_dur or 0.0

    # Define start, middle, and end windows
    win_len = min(2.5, max(0.8, dur * 0.15)) if dur > 0 else 2.0
    if dur <= 6.0:
        targets = [("start", 0.0, dur if dur > 0 else 2.5)]
    else:
        targets = [
            ("start", 0.0, win_len),
            ("middle", max(0.0, dur * 0.5 - win_len * 0.5), win_len),
            ("end", max(0.0, dur - max(win_len + 0.5, 3.0)), win_len + 1.5),
        ]

    windows = []
    v_last_pts = None
    a_last_pts = None
    all_errors = []
    reasons = []
    end_seek_failed = False

    for label, start_s, len_s in targets:
        w_info = {"label": label, "start_sec": round(start_s, 3), "duration_sec": round(len_s, 3)}
        if v_stream:
            res = _decode_window_copyts(path, "v:0", start_s, len_s, timeout=timeout_per_window)
            # Retry failed end seek from earlier
            if label == "end" and (not res.get("ok") or res.get("frame_count", 0) == 0):
                end_seek_failed = True
                for back in (12.0, 30.0, max(60.0, dur * 0.15)):
                    if dur - back <= 0:
                        continue
                    retry_start = max(0.0, dur - back)
                    retry_res = _decode_window_copyts(path, "v:0", retry_start, back + 2.0, timeout=timeout_per_window)
                    if retry_res.get("ok") and retry_res.get("frame_count", 0) > 0:
                        res = retry_res
                        w_info["retried_from_sec"] = round(retry_start, 3)
                        break
            w_info["video"] = {
                "frames": res.get("frame_count", 0),
                "first_pts": round(res["first_pts"], 3) if res.get("first_pts") is not None else None,
                "last_pts": round(res["last_pts"], 3) if res.get("last_pts") is not None else None,
                "errors": res.get("errors", [])[:5],
            }
            if res.get("last_pts") is not None:
                v_last_pts = max(v_last_pts, res["last_pts"]) if v_last_pts is not None else res["last_pts"]
            all_errors.extend(res.get("errors", []))

        if a_stream:
            ares = _decode_window_copyts(path, "a:0", start_s, len_s, timeout=timeout_per_window)
            w_info["audio"] = {
                "frames": ares.get("frame_count", 0),
                "first_pts": round(ares["first_pts"], 3) if ares.get("first_pts") is not None else None,
                "last_pts": round(ares["last_pts"], 3) if ares.get("last_pts") is not None else None,
                "errors": ares.get("errors", [])[:5],
            }
            if ares.get("last_pts") is not None:
                a_last_pts = max(a_last_pts, ares["last_pts"]) if a_last_pts is not None else ares["last_pts"]
            all_errors.extend(ares.get("errors", []))

        windows.append(w_info)

    # Evaluate completeness & findings
    finding = "no_issue_detected"
    missing_v_tail = None
    missing_a_tail = None

    if expected_v_dur and v_last_pts is not None:
        missing_v_tail = round(max(0.0, expected_v_dur - v_last_pts), 3)
        tol = max(1.5, expected_v_dur * 0.01)
        if missing_v_tail > tol:
            reasons.append("video_early_stop")
            finding = "damaged" if all_errors else "suspect"
    elif v_stream and v_last_pts is None:
        reasons.append("video_decode_empty")
        finding = "damaged" if all_errors else "inconclusive"

    if expected_a_dur and a_last_pts is not None:
        missing_a_tail = round(max(0.0, expected_a_dur - a_last_pts), 3)
        tol_a = max(1.5, expected_a_dur * 0.01)
        if missing_a_tail > tol_a:
            reasons.append("audio_early_stop")
            if finding == "no_issue_detected":
                finding = "damaged" if all_errors else "suspect"

    if all_errors:
        reasons.append("decoder_errors")
        if finding == "no_issue_detected":
            finding = "suspect"
    elif end_seek_failed and finding == "no_issue_detected":
        reasons.append("end_seek_inconclusive")
        finding = "inconclusive"

    # Check audio continuing past video end (not necessarily corrupt, but worth noting)
    if v_last_pts is not None and a_last_pts is not None and (a_last_pts - v_last_pts) > 2.0:
        reasons.append("audio_longer_than_video")

    return {
        "state": "done",
        "coverage": "sampled",
        "finding": finding,
        "reasons": reasons,
        "expected_video_duration": round(expected_v_dur, 3) if expected_v_dur is not None else None,
        "expected_audio_duration": round(expected_a_dur, 3) if expected_a_dur is not None else None,
        "video_last_pts": round(v_last_pts, 3) if v_last_pts is not None else None,
        "audio_last_pts": round(a_last_pts, 3) if a_last_pts is not None else None,
        "missing_video_tail_sec": missing_v_tail,
        "missing_audio_tail_sec": missing_a_tail,
        "windows": windows,
        "error_count": len(all_errors),
        "error_examples": all_errors[:MAX_ERROR_EXAMPLES],
        "elapsed_sec": round(time.monotonic() - t0, 3),
        "algorithm_version": ANALYZER_VERSION,
    }


def verify_full(path, probe_data=None, timeout=None, cancel_check=None):
    """Phase 1: Continuous decode of video and audio streams to EOF with PTS tracking."""
    t0 = time.monotonic()
    if probe_data is None:
        probe_data = probe_file(path)
    if probe_data.get("state") != "done":
        return {
            "state": "failed",
            "coverage": "none",
            "finding": "inconclusive",
            "reasons": [probe_data.get("reason") or "probe_failed"],
            "error": probe_data.get("error"),
            "algorithm_version": ANALYZER_VERSION,
        }

    v_stream = (probe_data.get("video_streams") or [None])[0]
    a_stream = (probe_data.get("audio_streams") or [None])[0]
    expected_v_dur = (v_stream.get("duration") if v_stream else None) or probe_data.get("duration")
    expected_a_dur = (a_stream.get("duration") if a_stream else None) or probe_data.get("duration")

    if timeout is None:
        # Long or high-resolution files can decode slower than real time on a small server.
        timeout = max(600, min(4 * 3600, (expected_v_dur or expected_a_dur or 0) * 2))

    v_res = _decode_stream_pts(path, "v:0", timeout=timeout, cancel_check=cancel_check) if v_stream else None
    if v_res and v_res.get("reason") == "cancelled":
        return {
            "state": "cancelled",
            "coverage": "none",
            "finding": "inconclusive",
            "reasons": ["cancelled"],
            "elapsed_sec": round(time.monotonic() - t0, 3),
            "algorithm_version": ANALYZER_VERSION,
        }
    a_res = _decode_stream_pts(path, "a:0", timeout=timeout, cancel_check=cancel_check) if a_stream else None
    if a_res and a_res.get("reason") == "cancelled":
        return {
            "state": "cancelled",
            "coverage": "none",
            "finding": "inconclusive",
            "reasons": ["cancelled"],
            "elapsed_sec": round(time.monotonic() - t0, 3),
            "algorithm_version": ANALYZER_VERSION,
        }

    if (v_res and not v_res.get("ok")) or (a_res and not a_res.get("ok")):
        err_reason = (v_res or {}).get("reason") or (a_res or {}).get("reason") or "decode_failed"
        return {
            "state": "failed",
            "coverage": "none",
            "finding": "inconclusive",
            "reasons": [err_reason],
            "elapsed_sec": round(time.monotonic() - t0, 3),
            "algorithm_version": ANALYZER_VERSION,
        }

    v_last = v_res.get("last_pts") if v_res else None
    a_last = a_res.get("last_pts") if a_res else None
    v_errors = (v_res or {}).get("errors") or []
    a_errors = (a_res or {}).get("errors") or []
    all_errors = v_errors + a_errors
    reasons = []
    finding = "no_issue_detected"

    missing_v_tail = None
    missing_a_tail = None

    if expected_v_dur and v_last is not None:
        missing_v_tail = round(max(0.0, expected_v_dur - v_last), 3)
        tol = max(1.5, expected_v_dur * 0.005)
        if missing_v_tail > tol:
            reasons.append("video_early_stop")
            finding = "damaged"
    elif v_stream and v_last is None:
        reasons.append("video_decode_empty")
        finding = "damaged"

    if expected_a_dur and a_last is not None:
        missing_a_tail = round(max(0.0, expected_a_dur - a_last), 3)
        tol_a = max(1.5, expected_a_dur * 0.005)
        if missing_a_tail > tol_a:
            reasons.append("audio_early_stop")
            if finding == "no_issue_detected":
                finding = "damaged" if a_errors else "suspect"

    if v_res and v_res.get("returncode", 0) != 0:
        reasons.append("video_ffmpeg_nonzero")
        finding = "damaged"
    if a_res and a_res.get("returncode", 0) != 0:
        reasons.append("audio_ffmpeg_nonzero")
        if finding == "no_issue_detected":
            finding = "damaged"

    if all_errors:
        reasons.append("decoder_errors")
        if finding == "no_issue_detected":
            finding = "damaged" if len(all_errors) >= 3 else "suspect"

    if v_last is not None and a_last is not None and (a_last - v_last) > 2.0:
        reasons.append("audio_longer_than_video")

    return {
        "state": "done",
        "coverage": "continuous",
        "finding": finding,
        "reasons": reasons,
        "expected_video_duration": round(expected_v_dur, 3) if expected_v_dur is not None else None,
        "expected_audio_duration": round(expected_a_dur, 3) if expected_a_dur is not None else None,
        "video_frames_decoded": v_res.get("frame_count") if v_res else None,
        "audio_frames_decoded": a_res.get("frame_count") if a_res else None,
        "video_last_pts": round(v_last, 3) if v_last is not None else None,
        "audio_last_pts": round(a_last, 3) if a_last is not None else None,
        "missing_video_tail_sec": missing_v_tail,
        "missing_audio_tail_sec": missing_a_tail,
        "video_max_gap_sec": v_res.get("max_gap") if v_res else None,
        "video_max_gap_at": v_res.get("max_gap_at") if v_res else None,
        "error_count": len(all_errors),
        "error_examples": all_errors[:MAX_ERROR_EXAMPLES],
        "elapsed_sec": round(time.monotonic() - t0, 3),
        "algorithm_version": ANALYZER_VERSION,
    }


# ---------------------------------------------------------------------------
# Phase 2: Motion Sampling, Alignment & Intermediate Frame Analysis
# ---------------------------------------------------------------------------
def _decode_gray_window(path, start_sec, duration_sec, timeout=30):
    """Decode low-res grayscale frames + original PTS via ffmpeg passthrough."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return []

    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-v", "info"]
    if start_sec > 0:
        cmd += ["-ss", f"{start_sec:.3f}"]
    cmd += [
        "-copyts",
        "-i", path,
        "-to", f"{(start_sec + duration_sec):.3f}",
        "-map", "0:v:0",
        "-an", "-sn",
        "-fps_mode", "passthrough",
        "-vf", f"scale={FP_W}:{FP_H}:flags=area,showinfo",
        "-pix_fmt", "gray",
        "-f", "rawvideo",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError):
        return []

    stderr_text = proc.stderr.decode("utf-8", errors="replace")
    pts_list = []
    for line in stderr_text.splitlines():
        if "Parsed_showinfo" in line:
            m = PTS_TIME_RE.search(line)
            if m:
                pts_list.append(float(m.group(1)))

    raw = proc.stdout or b""
    n_frames = min(len(pts_list), len(raw) // FP_BYTES)
    frames = []
    for i in range(n_frames):
        buf = raw[i * FP_BYTES : (i + 1) * FP_BYTES]
        mean = sum(buf) / FP_BYTES
        var = sum((b - mean) ** 2 for b in buf) / FP_BYTES
        std = math.sqrt(var)
        frames.append({
            "pts": pts_list[i],
            "mean": mean,
            "std": std,
            "is_black": mean < 14.0 and std < 7.0,
            "buf": buf,
        })
    return frames


def _mad_bytes(a, b):
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def _mad_blend(mid, prev_b, next_b):
    return sum(abs(m - ((p + n) * 0.5)) for m, p, n in zip(mid, prev_b, next_b)) / len(mid)


def _percentile(sorted_vals, pct):
    if not sorted_vals:
        return None
    idx = (len(sorted_vals) - 1) * pct
    lo = int(math.floor(idx))
    hi = int(math.ceil(idx))
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (idx - lo)


def sample_motion(path, probe_data=None, num_windows=5, window_sec=4.0, keep_buffers=False):
    """Phase 2: Sample grayscale windows to measure observed timing, VFR, and near-repeats."""
    t0 = time.monotonic()
    if probe_data is None:
        probe_data = probe_file(path)
    if probe_data.get("state") != "done":
        return {"state": "failed", "coverage": "none", "error": probe_data.get("error")}

    v_stream = (probe_data.get("video_streams") or [None])[0]
    dur = (v_stream.get("duration") if v_stream else None) or probe_data.get("duration") or 0.0
    if dur <= 0:
        return {"state": "failed", "coverage": "none", "error": "Unknown duration"}

    # Spread sample windows evenly inside [5%, 92%] of duration
    if dur <= window_sec * 1.5:
        starts = [0.0]
        eff_win = dur
    else:
        eff_win = min(window_sec, max(1.5, dur / (num_windows + 1)))
        usable_start = dur * 0.05
        usable_end = max(usable_start, dur * 0.92 - eff_win)
        if num_windows <= 1 or usable_end <= usable_start:
            starts = [usable_start]
        else:
            step = (usable_end - usable_start) / (num_windows - 1)
            starts = [usable_start + i * step for i in range(num_windows)]

    all_intervals_ms = []
    window_summaries = []
    window_frames = []
    moving_transitions = 0
    near_repeat_transitions = 0
    static_transitions = 0
    repeat_evidence = []
    total_sampled_sec = 0.0

    for w_idx, s_time in enumerate(starts):
        frames = _decode_gray_window(path, s_time, eff_win)
        if len(frames) >= 2:
            span = max(0.0, frames[-1]["pts"] - frames[0]["pts"])
            total_sampled_sec += span
        w_diffs = []
        w_intervals = []
        for i in range(1, len(frames)):
            dt = frames[i]["pts"] - frames[i - 1]["pts"]
            if dt > 0.0005 and dt < 2.0:
                w_intervals.append(dt * 1000.0)
                all_intervals_ms.append(dt * 1000.0)
            diff = _mad_bytes(frames[i]["buf"], frames[i - 1]["buf"])
            w_diffs.append((frames[i]["pts"], diff, frames[i]["is_black"] or frames[i - 1]["is_black"]))

        # Determine if this window contains actual motion (not a static hold)
        non_black_diffs = [d for _, d, blk in w_diffs if not blk]
        sorted_d = sorted(non_black_diffs)
        p75_diff = _percentile(sorted_d, 0.75) if sorted_d else 0.0
        window_has_motion = p75_diff >= 0.75

        w_moving = 0
        w_repeats = 0
        for pts, diff, blk in w_diffs:
            if blk:
                continue
            if not window_has_motion:
                static_transitions += 1
                continue
            moving_transitions += 1
            w_moving += 1
            # Noise-tolerant near-repeat threshold relative to window motion
            repeat_thresh = min(0.85, max(0.35, p75_diff * 0.16))
            if diff <= repeat_thresh:
                near_repeat_transitions += 1
                w_repeats += 1
                if len(repeat_evidence) < 10:
                    repeat_evidence.append(round(pts, 3))

        window_summaries.append({
            "window_index": w_idx,
            "start_sec": round(s_time, 3),
            "duration_sec": round(eff_win, 3),
            "frame_count": len(frames),
            "has_motion": window_has_motion,
            "moving_transitions": w_moving,
            "near_repeats": w_repeats,
            "p75_luma_diff": round(p75_diff, 3),
        })
        if keep_buffers:
            window_frames.append({"start_sec": s_time, "frames": frames})

    all_intervals_ms.sort()
    median_ms = _percentile(all_intervals_ms, 0.5)
    p05_ms = _percentile(all_intervals_ms, 0.05)
    p95_ms = _percentile(all_intervals_ms, 0.95)
    observed_fps = round(1000.0 / median_ms, 3) if median_ms and median_ms > 0 else None

    # Detect VFR from observed PTS interval spread (not advertised metadata)
    is_vfr = False
    if median_ms and p05_ms is not None and p95_ms is not None:
        spread = (p95_ms - p05_ms) / median_ms
        if spread > 0.18:
            is_vfr = True

    near_repeat_ratio = (
        round(near_repeat_transitions / moving_transitions, 4)
        if moving_transitions >= 5
        else None
    )

    out = {
        "state": "done",
        "coverage": "sampled",
        "observed_fps": observed_fps,
        "advertised_avg_fps": round(v_stream["avg_frame_rate"], 3) if v_stream and v_stream.get("avg_frame_rate") else None,
        "advertised_r_fps": round(v_stream["r_frame_rate"], 3) if v_stream and v_stream.get("r_frame_rate") else None,
        "is_vfr": is_vfr,
        "pts_interval_ms": {
            "min": round(all_intervals_ms[0], 2) if all_intervals_ms else None,
            "p05": round(p05_ms, 2) if p05_ms is not None else None,
            "median": round(median_ms, 2) if median_ms is not None else None,
            "p95": round(p95_ms, 2) if p95_ms is not None else None,
            "max": round(all_intervals_ms[-1], 2) if all_intervals_ms else None,
        },
        "moving_transitions": moving_transitions,
        "static_transitions": static_transitions,
        "near_repeat_transitions": near_repeat_transitions,
        "near_repeat_ratio": near_repeat_ratio,
        "repeat_evidence_sec": repeat_evidence,
        "sample_coverage_sec": round(total_sampled_sec, 2),
        "windows": window_summaries,
        "elapsed_sec": round(time.monotonic() - t0, 3),
        "algorithm_version": ANALYZER_VERSION,
    }
    if keep_buffers:
        out["_window_frames"] = window_frames
    return out


def align_pair(path_a, path_b, probe_a=None, probe_b=None, max_offset_sec=12.0, num_windows=5, window_sec=4.0):
    """Phase 2: Align B to A (B_time = A_time + offset_sec) using low-res luminance fingerprints."""
    t0 = time.monotonic()
    if probe_a is None:
        probe_a = probe_file(path_a)
    if probe_b is None:
        probe_b = probe_file(path_b)

    dur_a = (probe_a.get("video_streams") or [{}])[0].get("duration") or probe_a.get("duration") or 0.0
    dur_b = (probe_b.get("video_streams") or [{}])[0].get("duration") or probe_b.get("duration") or 0.0
    common_dur = min(dur_a, dur_b)
    if common_dur <= 0:
        return {"state": "failed", "confidence": "none", "error": "Cannot determine common duration"}

    # Sample A at spread windows; sample B wider around each window to search offsets
    if common_dur <= 6.0:
        starts = [0.0]
        win_a = min(3.0, common_dur)
    else:
        win_a = min(window_sec, max(1.5, common_dur / (num_windows + 2)))
        u_start = max(0.0, common_dur * 0.08)
        u_end = max(u_start, common_dur * 0.88 - win_a)
        if num_windows <= 1 or u_end <= u_start:
            starts = [u_start]
        else:
            step = (u_end - u_start) / (num_windows - 1)
            starts = [u_start + i * step for i in range(num_windows)]

    search_pad = min(max_offset_sec, max(2.0, common_dur * 0.35))
    per_window = []
    all_window_offsets = []
    evidence_timestamps = []

    for s_a in starts:
        frames_a = _decode_gray_window(path_a, s_a, win_a)
        b_start = max(0.0, s_a - search_pad)
        b_len = min(dur_b - b_start, win_a + search_pad * 2.0)
        if b_len <= 0.2:
            continue
        frames_b = _decode_gray_window(path_b, b_start, b_len)
        if len(frames_a) < 3 or len(frames_b) < 3:
            continue

        # Select non-black, moving query frames from A (up to 12 evenly spaced)
        moving_a = []
        for i in range(1, len(frames_a)):
            if frames_a[i]["is_black"]:
                continue
            d = _mad_bytes(frames_a[i]["buf"], frames_a[i - 1]["buf"])
            if d >= 1.2:
                moving_a.append(frames_a[i])
        if len(moving_a) < 3:
            # Fallback to non-black frames if scene is slow-moving
            moving_a = [f for f in frames_a if not f["is_black"]]
        if len(moving_a) < 2:
            per_window.append({"start_sec": round(s_a, 3), "status": "excluded_static_or_black"})
            continue

        stride = max(1, len(moving_a) // 10)
        queries = moving_a[::stride][:10]

        # Build candidate offsets from best-matching B frame for each query A frame
        candidate_votes = {}
        for qa in queries:
            best_mad = 999.0
            best_fb = None
            for fb in frames_b:
                if fb["is_black"]:
                    continue
                mad = _mad_bytes(qa["buf"], fb["buf"])
                if mad < best_mad:
                    best_mad = mad
                    best_fb = fb
            if best_fb is not None and best_mad < 25.0:
                off = best_fb["pts"] - qa["pts"]
                bucket = round(off * 10.0) / 10.0  # 100ms buckets for voting
                candidate_votes.setdefault(bucket, []).append((off, best_mad))

        if not candidate_votes:
            per_window.append({"start_sec": round(s_a, 3), "status": "no_match"})
            continue

        # Score candidate offsets by evaluating all queries against B at that offset
        def eval_offset(offset_val):
            mads = []
            refined_diffs = []
            for qa in queries:
                target_b = qa["pts"] + offset_val
                # Find closest B frame within 0.15s
                closest = None
                closest_dt = 0.15
                for fb in frames_b:
                    dt = abs(fb["pts"] - target_b)
                    if dt < closest_dt:
                        closest_dt = dt
                        closest = fb
                if closest is not None:
                    mads.append(_mad_bytes(qa["buf"], closest["buf"]))
                    refined_diffs.append(closest["pts"] - qa["pts"])
            if not mads:
                return 999.0, offset_val
            return sum(mads) / len(mads), sum(refined_diffs) / len(refined_diffs)

        ranked = []
        for bucket, votes in candidate_votes.items():
            mean_off = sum(v[0] for v in votes) / len(votes)
            score, refined = eval_offset(mean_off)
            ranked.append((score, refined, len(votes)))
        ranked.sort(key=lambda x: x[0])

        best_score, best_off, best_votes = ranked[0]
        # Find second-best distinct peak (at least 0.5s away)
        second_score = None
        for sc, off, _ in ranked[1:]:
            if abs(off - best_off) >= 0.5:
                second_score = sc
                break

        ratio = (second_score / best_score) if (second_score and best_score > 0.05) else None
        matched = best_score < 16.0
        per_window.append({
            "start_sec": round(s_a, 3),
            "status": "matched" if matched else "weak_match",
            "offset_sec": round(best_off, 3),
            "mean_mad": round(best_score, 3),
            "second_peak_mad": round(second_score, 3) if second_score is not None else None,
            "peak_ratio": round(ratio, 2) if ratio is not None else None,
            "votes": best_votes,
        })
        if matched:
            all_window_offsets.append(best_off)
            evidence_timestamps.append(round(s_a + win_a * 0.5, 3))

    if not all_window_offsets:
        return {
            "state": "done",
            "coverage": "sampled",
            "confidence": "none",
            "offset_sec": None,
            "matched_windows": 0,
            "total_windows": len(starts),
            "drift_or_cut_detected": False,
            "per_window": per_window,
            "evidence_timestamps": [],
            "elapsed_sec": round(time.monotonic() - t0, 3),
            "algorithm_version": ANALYZER_VERSION,
        }

    all_window_offsets.sort()
    median_off = _percentile(all_window_offsets, 0.5)
    max_dev = max(abs(o - median_off) for o in all_window_offsets)
    drift_or_cut = max_dev > 0.35

    matched_mads = [w["mean_mad"] for w in per_window if w.get("status") == "matched"]
    avg_mad = sum(matched_mads) / len(matched_mads)

    if len(all_window_offsets) >= max(2, len(starts) // 2 + 1) and not drift_or_cut and avg_mad < 9.0:
        confidence = "high"
    elif len(all_window_offsets) >= 1 and avg_mad < 14.0 and not drift_or_cut:
        confidence = "medium"
    else:
        confidence = "low"

    # Estimate extra footage at start/end given B_time = A_time + offset
    extra_start_a = round(max(0.0, -median_off), 2) if median_off < -1.0 else 0.0
    extra_start_b = round(max(0.0, median_off), 2) if median_off > 1.0 else 0.0
    end_b_in_a = dur_b - median_off
    extra_end_a = round(max(0.0, dur_a - end_b_in_a), 2) if (dur_a - end_b_in_a) > 1.5 else 0.0
    extra_end_b = round(max(0.0, end_b_in_a - dur_a), 2) if (end_b_in_a - dur_a) > 1.5 else 0.0

    return {
        "state": "done",
        "coverage": "sampled",
        "confidence": confidence,
        "offset_sec": round(median_off, 3),
        "max_offset_deviation_sec": round(max_dev, 3),
        "drift_or_cut_detected": drift_or_cut,
        "matched_windows": len(all_window_offsets),
        "total_windows": len(starts),
        "avg_luma_mad": round(avg_mad, 3),
        "extra_start_a_sec": extra_start_a,
        "extra_start_b_sec": extra_start_b,
        "extra_end_a_sec": extra_end_a,
        "extra_end_b_sec": extra_end_b,
        "per_window": per_window,
        "evidence_timestamps": evidence_timestamps,
        "elapsed_sec": round(time.monotonic() - t0, 3),
        "algorithm_version": ANALYZER_VERSION,
    }


def analyze_motion_pair(path_a, path_b, motion_a, motion_b, alignment):
    """Phase 2: Compare intermediate frames when one file has significantly higher observed FPS."""
    fps_a = (motion_a or {}).get("observed_fps")
    fps_b = (motion_b or {}).get("observed_fps")
    if not fps_a or not fps_b:
        return {"applicable": False, "classification": "unknown", "reason": "missing_fps"}

    hi_fps = max(fps_a, fps_b)
    lo_fps = min(fps_a, fps_b)
    if hi_fps / lo_fps < 1.55:
        return {"applicable": False, "classification": "comparable_rate", "ratio": round(hi_fps / lo_fps, 2)}

    hi_side = "a" if fps_a > fps_b else "b"
    hi_path = path_a if hi_side == "a" else path_b
    ev_times = (alignment or {}).get("evidence_timestamps") or []
    offset = (alignment or {}).get("offset_sec") or 0.0

    if not ev_times:
        # Fallback to windows from motion_a/b
        src_m = motion_a if hi_side == "a" else motion_b
        ev_times = [w["start_sec"] for w in (src_m.get("windows") or []) if w.get("has_motion")][:3]

    repeat_count = 0
    blend_count = 0
    distinct_count = 0
    ambiguous_count = 0
    total_triplets = 0

    for t in ev_times[:3]:
        t_hi = max(0.0, t + (offset if hi_side == "b" else 0.0))
        frames = _decode_gray_window(hi_path, t_hi, 2.5)
        for i in range(1, len(frames) - 1):
            if frames[i - 1]["is_black"] or frames[i]["is_black"] or frames[i + 1]["is_black"]:
                continue
            d_span = _mad_bytes(frames[i - 1]["buf"], frames[i + 1]["buf"])
            if d_span < 1.2:
                continue  # static section, exclude from denominator
            d_prev = _mad_bytes(frames[i]["buf"], frames[i - 1]["buf"])
            d_next = _mad_bytes(frames[i]["buf"], frames[i + 1]["buf"])
            d_blend = _mad_blend(frames[i]["buf"], frames[i - 1]["buf"], frames[i + 1]["buf"])
            total_triplets += 1

            min_neighbor = min(d_prev, d_next)
            if min_neighbor <= d_span * 0.22:
                repeat_count += 1
            elif d_blend <= min_neighbor * 0.38 and d_blend <= d_span * 0.18:
                blend_count += 1
            elif d_prev >= d_span * 0.30 and d_next >= d_span * 0.30:
                distinct_count += 1
            else:
                ambiguous_count += 1

    if total_triplets < 6:
        return {
            "applicable": True,
            "higher_rate_side": hi_side,
            "classification": "unknown",
            "reason": "insufficient_moving_triplets",
            "total_triplets": total_triplets,
        }

    rep_r = repeat_count / total_triplets
    bld_r = blend_count / total_triplets
    dis_r = distinct_count / total_triplets

    if rep_r >= 0.40:
        classification = "repeats_observed"
    elif bld_r >= 0.40:
        classification = "blends_observed"
    elif dis_r >= 0.55:
        classification = "distinct_intermediate_motion"
    else:
        classification = "unknown"

    return {
        "applicable": True,
        "higher_rate_side": hi_side,
        "higher_fps": hi_fps,
        "lower_fps": lo_fps,
        "classification": classification,
        "total_triplets": total_triplets,
        "repeat_ratio": round(rep_r, 3),
        "blend_ratio": round(bld_r, 3),
        "distinct_ratio": round(dis_r, 3),
        "ambiguous_ratio": round(ambiguous_count / total_triplets, 3),
        "algorithm_version": ANALYZER_VERSION,
    }


# ---------------------------------------------------------------------------
# Phase 3: Close Calls — Picture & Audio Inspection + Exact Still Extraction
# ---------------------------------------------------------------------------
def extract_frame_still(path, timestamp_sec, max_width=1280, timeout=15):
    """Extract a single frame at timestamp_sec as a transient base64 PNG data URI."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not os.path.isfile(path):
        return {"state": "failed", "error": "ffmpeg or file unavailable"}

    t = max(0.0, float(timestamp_sec))
    vf = f"scale='min({int(max_width)},iw)':-2" if max_width else "null"
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-ss", f"{t:.3f}",
        "-i", path,
        "-frames:v", "1",
        "-vf", vf,
        "-f", "image2pipe",
        "-vcodec", "png",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError) as exc:
        return {"state": "failed", "error": str(exc)}

    if proc.returncode != 0 or not proc.stdout:
        return {"state": "failed", "error": (proc.stderr.decode("utf-8", errors="replace").strip() or "No frame")}

    b64 = base64.b64encode(proc.stdout).decode("ascii")
    return {
        "state": "done",
        "timestamp_sec": round(t, 3),
        "data_uri": f"data:image/png;base64,{b64}",
    }


def _decode_gray_frame_exact(path, timestamp_sec, width, height, timeout=15):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-ss", f"{max(0.0, timestamp_sec):.3f}",
        "-i", path,
        "-frames:v", "1",
        "-vf", f"scale={width}:{height}:flags=bicubic",
        "-pix_fmt", "gray",
        "-f", "rawvideo",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError):
        return None
    if proc.returncode != 0 or len(proc.stdout) < width * height:
        return None
    return proc.stdout[: width * height]


def _detect_letterbox(buf, w, h, thresh=18):
    """Detect uniform dark bars on top/bottom/left/right as fractions of frame size."""
    top = 0
    for y in range(h // 3):
        row = buf[y * w : (y + 1) * w]
        if max(row) <= thresh:
            top += 1
        else:
            break
    bottom = 0
    for y in range(h - 1, h - h // 3 - 1, -1):
        row = buf[y * w : (y + 1) * w]
        if max(row) <= thresh:
            bottom += 1
        else:
            break
    left = 0
    for x in range(w // 3):
        if max(buf[y * w + x] for y in range(h)) <= thresh:
            left += 1
        else:
            break
    right = 0
    for x in range(w - 1, w - w // 3 - 1, -1):
        if max(buf[y * w + x] for y in range(h)) <= thresh:
            right += 1
        else:
            break
    return {
        "top_pct": round(100.0 * top / h, 1),
        "bottom_pct": round(100.0 * bottom / h, 1),
        "left_pct": round(100.0 * left / w, 1),
        "right_pct": round(100.0 * right / w, 1),
        "has_bars": (top + bottom) / h > 0.06 or (left + right) / w > 0.06,
    }


def _picture_metrics(buf, w, h):
    """Compute neutral edge/texture energy, 8x8 blockiness ratio, and high-freq ringing proxy."""
    grad_sum = 0.0
    grad_count = 0
    b8_sum = 0.0
    b8_cnt = 0
    non_b8_sum = 0.0
    non_b8_cnt = 0
    lap_sum = 0.0

    for y in range(1, h - 1):
        row = y * w
        for x in range(1, w - 1):
            c = buf[row + x]
            dx = abs(c - buf[row + x - 1])
            dy = abs(c - buf[row - w + x])
            grad_sum += dx + dy
            grad_count += 1
            lap_sum += abs(4 * c - buf[row + x - 1] - buf[row + x + 1] - buf[row - w + x] - buf[row + w + x])
            if x % 8 == 0:
                b8_sum += dx
                b8_cnt += 1
            else:
                non_b8_sum += dx
                non_b8_cnt += 1

    edge_energy = grad_sum / max(1, grad_count)
    high_freq_energy = lap_sum / max(1, grad_count)
    b8_avg = b8_sum / max(1, b8_cnt)
    non_b8_avg = non_b8_sum / max(1, non_b8_cnt)
    blockiness_ratio = b8_avg / max(0.5, non_b8_avg)

    return {
        "edge_energy": round(edge_energy, 3),
        "high_freq_energy": round(high_freq_energy, 3),
        "blockiness_ratio": round(blockiness_ratio, 3),
    }


def _display_size(stream):
    w, h = stream.get("width") or 320, stream.get("height") or 180
    return (h, w) if abs(stream.get("rotation") or 0) % 180 == 90 else (w, h)


def _decode_detail_crop(path, timestamp_sec, size, canvas=None, timeout=30):
    """Decode the centre of one frame at full size, optionally after scaling it to a shared canvas."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    w, h = canvas or size
    cw, ch = min(DETAIL_W, w) // 8 * 8, min(DETAIL_H, h) // 8 * 8
    # Keep the crop on the 8x8 codec grid so block edges stay on multiples of 8.
    x, y = (w - cw) // 2 // 8 * 8, (h - ch) // 2 // 8 * 8
    scale = f"scale={w}:{h}:flags=bicubic," if (w, h) != tuple(size) else ""
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-v", "error",
        "-ss", f"{max(0.0, timestamp_sec):.3f}", "-i", path, "-map", "0:v:0",
        "-frames:v", "1", "-vf", f"{scale}format=gray,crop={cw}:{ch}:{x}:{y}",
        "-f", "rawvideo", "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError):
        return None
    if proc.returncode != 0 or len(proc.stdout) < cw * ch:
        return None
    return proc.stdout[: cw * ch], cw, ch


def _detail_metrics(path, timestamp_sec, size, canvas):
    """Sharpness on the shared canvas, blocking on the file's own pixel grid."""
    crop = _decode_detail_crop(path, timestamp_sec, size, canvas)
    if crop is None:
        return None
    metrics = _picture_metrics(*crop)
    if tuple(size) != tuple(canvas):
        native = _decode_detail_crop(path, timestamp_sec, size)
        if native is None:
            return None
        metrics["blockiness_ratio"] = _picture_metrics(*native)["blockiness_ratio"]
    return metrics


def compare_picture_at(path_a, path_b, time_a, time_b, probe_a=None, probe_b=None, include_stills=True):
    """Phase 3: Compare aligned frames at equal display size with letterbox/crop warnings and neutral metrics."""
    if probe_a is None:
        probe_a = probe_file(path_a)
    if probe_b is None:
        probe_b = probe_file(path_b)

    va = (probe_a.get("video_streams") or [{}])[0]
    vb = (probe_b.get("video_streams") or [{}])[0]
    wa, ha = _display_size(va)
    wb, hb = _display_size(vb)

    ar_a = wa / ha if ha else 1.0
    ar_b = wb / hb if hb else 1.0
    aspect_diff = abs(ar_a - ar_b) / max(ar_a, ar_b)

    # A small common grid is enough for framing and overall difference. Sharpness and
    # blocking are measured on full-size crops because downscaling removes both.
    cw = min(320, max(160, min(wa, wb)))
    ch = max(90, int(round(cw / ar_a)) // 2 * 2)

    buf_a = _decode_gray_frame_exact(path_a, time_a, cw, ch)
    buf_b = _decode_gray_frame_exact(path_b, time_b, cw, ch)
    if buf_a is None or buf_b is None:
        return {"state": "failed", "error": "Could not decode aligned frames"}

    lb_a = _detect_letterbox(buf_a, cw, ch)
    lb_b = _detect_letterbox(buf_b, cw, ch)
    canvas = (wa, ha) if wa * ha >= wb * hb else (wb, hb)
    m_a = _detail_metrics(path_a, time_a, (wa, ha), canvas)
    m_b = _detail_metrics(path_b, time_b, (wb, hb), canvas)
    if m_a is None or m_b is None:
        return {"state": "failed", "error": "Could not decode full-size frames"}

    sq_err = sum((x - y) ** 2 for x, y in zip(buf_a, buf_b)) / len(buf_a)
    luma_rms = round(math.sqrt(sq_err), 3)

    warnings = []
    if aspect_diff > 0.04:
        warnings.append("aspect_ratio_differs")
    if lb_a["has_bars"] != lb_b["has_bars"]:
        warnings.append("letterbox_differs")
    if m_a["blockiness_ratio"] > 1.25:
        warnings.append("blockiness_a")
    if m_b["blockiness_ratio"] > 1.25:
        warnings.append("blockiness_b")

    res = {
        "state": "done",
        "time_a": round(time_a, 3),
        "time_b": round(time_b, 3),
        "luma_rms_diff": luma_rms,
        "metrics_a": m_a,
        "metrics_b": m_b,
        "letterbox_a": lb_a,
        "letterbox_b": lb_b,
        "warnings": warnings,
        "caveat": "Noise and sharpening can raise edge/high-frequency scores; inspect visually.",
        "algorithm_version": ANALYZER_VERSION,
    }
    if include_stills:
        still_a = extract_frame_still(path_a, time_a, max_width=1280)
        still_b = extract_frame_still(path_b, time_b, max_width=1280)
        res["still_a"] = still_a.get("data_uri")
        res["still_b"] = still_b.get("data_uri")
    return res


def compare_picture_samples(path_a, path_b, probe_a=None, probe_b=None, alignment=None):
    """Phase 3: Sample picture quality metrics across up to 3 aligned timestamps (no PNG stills)."""
    if probe_a is None:
        probe_a = probe_file(path_a)
    if probe_b is None:
        probe_b = probe_file(path_b)

    offset = (alignment or {}).get("offset_sec") or 0.0
    times = list((alignment or {}).get("evidence_timestamps") or [])[:3]
    if not times:
        dur_a = (probe_a.get("video_streams") or [{}])[0].get("duration") or probe_a.get("duration") or 0.0
        if dur_a > 2.0:
            times = [dur_a * 0.25, dur_a * 0.5, dur_a * 0.75]
        else:
            times = [0.0]

    samples = []
    for t_a in times:
        t_b = max(0.0, t_a + offset)
        s = compare_picture_at(path_a, path_b, t_a, t_b, probe_a, probe_b, include_stills=False)
        if s.get("state") == "done":
            samples.append(s)

    if not samples:
        return {"state": "failed", "coverage": "none", "error": "Could not decode picture samples"}

    avg = lambda vals: round(sum(vals) / len(vals), 3)
    all_warnings = sorted({w for s in samples for w in (s.get("warnings") or [])})
    return {
        "state": "done",
        "coverage": "sampled",
        "sample_count": len(samples),
        "sample_timestamps": [s["time_a"] for s in samples],
        "luma_rms_diff": avg([s["luma_rms_diff"] for s in samples]),
        "metrics_a": {
            "edge_energy": avg([s["metrics_a"]["edge_energy"] for s in samples]),
            "high_freq_energy": avg([s["metrics_a"]["high_freq_energy"] for s in samples]),
            "blockiness_ratio": avg([s["metrics_a"]["blockiness_ratio"] for s in samples]),
        },
        "metrics_b": {
            "edge_energy": avg([s["metrics_b"]["edge_energy"] for s in samples]),
            "high_freq_energy": avg([s["metrics_b"]["high_freq_energy"] for s in samples]),
            "blockiness_ratio": avg([s["metrics_b"]["blockiness_ratio"] for s in samples]),
        },
        "aspect_ratio_differs": "aspect_ratio_differs" in all_warnings,
        "letterbox_differs": "letterbox_differs" in all_warnings,
        "warnings": all_warnings,
        "caveat": "Noise and sharpening can raise edge/high-frequency scores; inspect visually.",
        "algorithm_version": ANALYZER_VERSION,
    }


def _goertzel_power(samples, sample_rate, freq_hz):
    """Compute relative spectral power at freq_hz using Goertzel's algorithm (pure stdlib)."""
    n = len(samples)
    if n == 0 or freq_hz >= sample_rate * 0.5:
        return 0.0
    k = int(0.5 + (n * freq_hz) / sample_rate)
    omega = (2.0 * math.pi * k) / n
    coeff = 2.0 * math.cos(omega)
    s0 = s1 = s2 = 0.0
    for x in samples:
        s0 = x + coeff * s1 - s2
        s2 = s1
        s1 = s0
    power = s1 * s1 + s2 * s2 - coeff * s1 * s2
    return max(0.0, power) / (n * n)


def _decode_audio_pcm(path, start_sec, duration_sec, sample_rate=44100, timeout=20):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return []
    cmd = [ffmpeg, "-nostdin", "-hide_banner", "-v", "error"]
    if start_sec > 0:
        cmd += ["-ss", f"{start_sec:.3f}"]
    cmd += [
        "-i", path,
        "-t", f"{duration_sec:.3f}",
        "-map", "0:a:0",
        "-vn", "-sn",
        "-ac", "1",
        "-ar", str(sample_rate),
        "-f", "s16le",
        "pipe:1",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError):
        return []
    raw = proc.stdout or b""
    n = len(raw) // 2
    if n == 0:
        return []
    return list(struct.unpack(f"<{n}h", raw[: n * 2]))


def _analyze_audio_samples(path, starts, win_sec=2.5, sample_rate=44100):
    rms_vals = []
    clipped_samples = 0
    total_samples = 0
    silent_windows = 0
    band_energies = {4000: 0.0, 8000: 0.0, 12000: 0.0, 16000: 0.0}
    active_windows = 0

    for s in starts:
        pcm = _decode_audio_pcm(path, s, win_sec, sample_rate=sample_rate)
        if not pcm:
            continue
        total_samples += len(pcm)
        clipped_samples += sum(1 for x in pcm if abs(x) >= 32760)
        sq = sum((x / 32768.0) ** 2 for x in pcm) / len(pcm)
        rms = math.sqrt(sq)
        rms_db = 20.0 * math.log10(rms) if rms > 1e-7 else -120.0
        if rms_db < -50.0:
            silent_windows += 1
            continue
        active_windows += 1
        rms_vals.append(rms_db)

        # Evaluate spectral bands on a 2048-sample active slice
        mid = len(pcm) // 2
        chunk = [x / 32768.0 for x in pcm[max(0, mid - 1024) : mid + 1024]]
        for freq in band_energies:
            band_energies[freq] += _goertzel_power(chunk, sample_rate, freq)

    mean_rms_db = round(sum(rms_vals) / len(rms_vals), 2) if rms_vals else None
    approx_bw_hz = None
    if active_windows > 0:
        avg_bands = {f: v / active_windows for f, v in band_energies.items()}
        # Estimate highest band with meaningful energy (> 1e-7)
        approx_bw_hz = 4000
        for freq in (8000, 12000, 16000):
            if avg_bands[freq] > 1e-7:
                approx_bw_hz = freq

    return {
        "active_windows": active_windows,
        "silent_windows": silent_windows,
        "mean_rms_db": mean_rms_db,
        "clipped_samples": clipped_samples,
        "clipped_ratio": round(clipped_samples / total_samples, 6) if total_samples else None,
        "approx_bandwidth_hz": approx_bw_hz,
    }


def compare_audio(path_a, path_b, probe_a=None, probe_b=None, offset_sec=0.0):
    """Phase 3: Compare audio tracks, languages, loudness (for temp gain match), clipping, and bandwidth."""
    if probe_a is None:
        probe_a = probe_file(path_a)
    if probe_b is None:
        probe_b = probe_file(path_b)

    tracks_a = probe_a.get("audio_streams") or []
    tracks_b = probe_b.get("audio_streams") or []

    langs_a = sorted({(t.get("language") or "und").lower() for t in tracks_a})
    langs_b = sorted({(t.get("language") or "und").lower() for t in tracks_b})
    unique_langs_a = [l for l in langs_a if l not in langs_b and l != "und"]
    unique_langs_b = [l for l in langs_b if l not in langs_a and l != "und"]

    dur_a = probe_a.get("duration") or 0.0
    dur_b = probe_b.get("duration") or 0.0
    common = min(dur_a, dur_b)
    if common <= 4.0:
        starts_a = [0.0]
    else:
        starts_a = [common * 0.2, common * 0.5, common * 0.8]
    starts_b = [max(0.0, s + (offset_sec or 0.0)) for s in starts_a]

    meas_a = _analyze_audio_samples(path_a, starts_a) if tracks_a else None
    meas_b = _analyze_audio_samples(path_b, starts_b) if tracks_b else None

    loudness_match_db_b = None
    if meas_a and meas_b and meas_a.get("mean_rms_db") is not None and meas_b.get("mean_rms_db") is not None:
        # Gain to apply to B to match A's loudness (clamped to ±18 dB)
        diff = meas_a["mean_rms_db"] - meas_b["mean_rms_db"]
        loudness_match_db_b = round(max(-18.0, min(18.0, diff)), 2)

    return {
        "state": "done",
        "coverage": "sampled",
        "track_count_a": len(tracks_a),
        "track_count_b": len(tracks_b),
        "unique_languages_a": unique_langs_a,
        "unique_languages_b": unique_langs_b,
        "track_diff": len(tracks_a) != len(tracks_b) or bool(unique_langs_a or unique_langs_b),
        "primary_a": tracks_a[0] if tracks_a else None,
        "primary_b": tracks_b[0] if tracks_b else None,
        "measured_a": meas_a,
        "measured_b": meas_b,
        "loudness_match_db_b": loudness_match_db_b,
        "caveat": "Silence or sparse high frequencies alone cannot establish poor encoding.",
        "algorithm_version": ANALYZER_VERSION,
    }


# ---------------------------------------------------------------------------
# Phase 4: Explainable, Order-Independent Recommendation Engine
# ---------------------------------------------------------------------------
def _pair_of(pairs_by_key, a, b):
    if f"{a}:{b}" in pairs_by_key:
        return {f"{a}:{b}": pairs_by_key[f"{a}:{b}"]}
    if f"{b}:{a}" in pairs_by_key:
        return {f"{b}:{a}": pairs_by_key[f"{b}:{a}"]}
    return {}


def find_duplicates(files_by_id):
    """Map each redundant byte-identical file to the copy that represents it."""
    first, duplicates = {}, {}
    for fid in sorted(str(f) for f in files_by_id):
        digest = files_by_id[fid].get("sha256")
        if digest and digest in first:
            duplicates[fid] = first[digest]
        elif digest:
            first[digest] = fid
    return duplicates


def recommend(files_by_id, pairs_by_key=None):
    """Recommend a copy, judging byte-identical files once and larger scenes pair by pair."""
    pairs_by_key = pairs_by_key or {}
    files_by_id = {str(k): v for k, v in files_by_id.items()}

    # Deleting either entry of a shared file would remove the only data.
    shared = sorted(fid for fid, f in files_by_id.items() if f.get("same_file_as"))
    if shared:
        return {
            "decision": "review_manually", "provisional": True, "preferred_file_id": None,
            "reason_codes": ["same_physical_file"],
            "warnings": [{"code": "same_physical_file", "file_id": fid} for fid in shared],
            "untested_pairs": [], "evidence_links": [],
        }

    duplicates = find_duplicates(files_by_id)
    unique = {fid: f for fid, f in files_by_id.items() if fid not in duplicates}
    if duplicates and len(unique) == 1:
        return {
            "decision": "identical", "provisional": False,
            "preferred_file_id": next(iter(unique)),
            "reason_codes": ["verified_byte_identical"],
            "warnings": [], "untested_pairs": [], "evidence_links": [],
        }
    pairs = {k: v for k, v in pairs_by_key.items() if all(p in unique for p in k.split(":"))}
    result = _recommend_unique(unique, pairs)
    if len(unique) > 2:
        result = _recommend_from_pairs(unique, pairs, result)
    if duplicates:
        result["identical_copies"] = duplicates
    return result


def _recommend_from_pairs(files_by_id, pairs_by_key, overall):
    """Pick the copy that no pair verdict speaks against. Every pair keeps its own safety rules."""
    ids = sorted(files_by_id)
    verdicts = {}
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            verdict = _recommend_unique({a: files_by_id[a], b: files_by_id[b]}, _pair_of(pairs_by_key, a, b))
            verdicts[a, b] = verdicts[b, a] = verdict

    def stands(fid):
        return all(
            verdicts[fid, other]["decision"] == "similar_in_samples"
            or verdicts[fid, other].get("preferred_file_id") == fid
            for other in ids if other != fid
        )

    best = [fid for fid in ids if stands(fid)]
    if not best:
        return overall
    out = dict(overall)
    out["provisional"] = any(verdicts[f, o]["provisional"] for f in best for o in ids if o != f)
    if len(best) == 1:
        codes = []
        for other in ids:
            if other != best[0]:
                codes += [c for c in verdicts[best[0], other]["reason_codes"] if c not in codes]
        out.update(decision="prefer_file", preferred_file_id=best[0], reason_codes=codes)
        return out
    sizes = {f: (files_by_id[f].get("probe") or {}).get("size") or 0 for f in best}
    smaller = min(best, key=lambda f: (sizes[f], f))
    out.update(
        decision="similar_in_samples", preferred_file_id=None, candidate_file_ids=best,
        smaller_file_id=smaller, space_saved_bytes=max(sizes.values()) - sizes[smaller],
        reason_codes=["comparable_in_samples"] if len(best) == len(ids) else ["best_copies_similar"],
    )
    return out


def _recommend_unique(files_by_id, pairs_by_key=None):
    """Deterministic recommendation engine following the 4 ordered rules.

    Rule 1 (unique content, unique tracks, uncertain/missing alignment, missing integrity)
    ALWAYS takes precedence over Rule 2 (damage) and Rules 3-4 (picture/motion/similar).
    Never declares a winner from metadata/resolution alone without comparing footage.
    Result is independent of A/B ordering. Never preselects a deletion.
    """
    pairs_by_key = pairs_by_key or {}
    file_ids = sorted(str(fid) for fid in files_by_id.keys())
    if len(file_ids) < 2:
        return {
            "decision": "review_manually",
            "provisional": True,
            "preferred_file_id": None,
            "reason_codes": ["insufficient_files"],
            "warnings": [],
            "untested_pairs": [],
            "evidence_links": [],
        }

    # A cached audio result alone says nothing about whether the footage matches.
    def visually_compared(pair):
        align = pair.get("align") or {}
        return (align.get("state") == "done"
                and align.get("confidence") in ("high", "medium")
                and (pair.get("picture_samples") or {}).get("state") == "done")

    incomplete_audio = False
    crop_difference = False
    untested_pairs = []
    tested_pairs = []
    for i in range(len(file_ids)):
        for j in range(i + 1, len(file_ids)):
            a, b = file_ids[i], file_ids[j]
            key_ab = f"{a}:{b}"
            key_ba = f"{b}:{a}"
            pair = pairs_by_key.get(key_ab) or pairs_by_key.get(key_ba)
            if pair:
                tested_pairs.append((a, b, pair, key_ab in pairs_by_key))
                picture = pair.get("picture_samples") or {}
                if picture.get("aspect_ratio_differs") or picture.get("letterbox_differs"):
                    crop_difference = True
            if not pair or not visually_compared(pair):
                untested_pairs.append([a, b])
            if ((pair or {}).get("audio") or {}).get("state") != "done":
                incomplete_audio = True

    # Assess completeness/health of each file
    health = {}
    any_unverified_full = False
    warnings = []
    evidence_links = []

    for fid in file_ids:
        entry = files_by_id[fid]
        probe = entry.get("probe") or {}
        full = entry.get("full")
        quick = entry.get("quick")
        integrity = full or quick

        if probe.get("state") != "done":
            health[fid] = "missing_or_unreadable"
            any_unverified_full = True
            warnings.append({"code": "file_unavailable", "file_id": fid})
            continue

        if not full or full.get("state") != "done":
            any_unverified_full = True

        if integrity and integrity.get("state") == "done":
            finding = integrity.get("finding")
            health[fid] = finding
            if finding in ("damaged", "suspect"):
                v_last = integrity.get("video_last_pts")
                if v_last is not None:
                    evidence_links.append({
                        "code": "compare_last_playable",
                        "file_id": fid,
                        "timestamp_sec": max(0.0, v_last - 2.0),
                    })
                warnings.append({
                    "code": "integrity_" + finding,
                    "file_id": fid,
                    "video_last_pts": v_last,
                    "expected_duration": integrity.get("expected_video_duration"),
                })
        else:
            health[fid] = "unchecked"
            any_unverified_full = True

    damaged_ids = [fid for fid in file_ids if health[fid] == "damaged"]
    healthy_ids = [fid for fid in file_ids if health[fid] == "no_issue_detected"]
    unchecked_ids = [fid for fid in file_ids if health[fid] not in ("damaged", "no_issue_detected")]

    # Inspect pair alignment, unique content, and unique tracks
    uncertain_alignment = False
    unique_content_warnings = []
    unique_track_warnings = []
    for a, b, pair, is_ab in tested_pairs:
        align = pair.get("align") or {}
        if align.get("state") == "done":
            if align.get("confidence") in ("none", "low") or align.get("drift_or_cut_detected"):
                uncertain_alignment = True
                warnings.append({
                    "code": "uncertain_alignment" if not align.get("drift_or_cut_detected") else "possible_cut_or_drift",
                    "pair": [a, b],
                })
                if align.get("evidence_timestamps"):
                    evidence_links.append({
                        "code": "inspect_alignment",
                        "pair": [a, b],
                        "timestamp_sec": align["evidence_timestamps"][0],
                    })
            for side_key, fid in (("extra_start_a_sec", a if is_ab else b), ("extra_end_a_sec", a if is_ab else b),
                                  ("extra_start_b_sec", b if is_ab else a), ("extra_end_b_sec", b if is_ab else a)):
                if (align.get(side_key) or 0) > 2.5:
                    unique_content_warnings.append({"code": "unique_footage", "file_id": fid, "seconds": align[side_key]})

        aud = pair.get("audio") or {}
        if aud.get("state") == "done" and aud.get("track_diff"):
            unique_track_warnings.append({
                "code": "unique_audio_tracks",
                "pair": [a, b],
                "track_count_a": aud.get("track_count_a"),
                "track_count_b": aud.get("track_count_b"),
                "unique_languages_a": aud.get("unique_languages_a"),
                "unique_languages_b": aud.get("unique_languages_b"),
            })

    warnings.extend(unique_content_warnings)
    warnings.extend(unique_track_warnings)

    # Rule 1 (HIGHEST PRIORITY): Unique footage, unique tracks, or uncertain alignment ALWAYS
    # require manual review — even if another file is damaged!
    if (uncertain_alignment or unique_content_warnings or unique_track_warnings
            or unchecked_ids or crop_difference or (damaged_ids and (untested_pairs or not healthy_ids))):
        codes = []
        if unchecked_ids:
            codes.append("missing_integrity_data")
        if crop_difference:
            codes.append("crop_or_aspect_differs")
        if damaged_ids and untested_pairs:
            codes.append("footage_not_compared")
        if damaged_ids and not healthy_ids:
            codes.append("no_complete_copy")
        if damaged_ids:
            codes.append("confirmed_damage_present")
        if uncertain_alignment:
            codes.append("uncertain_alignment")
        if unique_content_warnings:
            codes.append("unique_footage_detected")
        if unique_track_warnings:
            codes.append("unique_tracks_detected")
        return {
            "decision": "review_manually",
            "provisional": True,
            "preferred_file_id": None,
            "damaged_file_ids": damaged_ids,
            "reason_codes": codes,
            "warnings": warnings,
            "untested_pairs": untested_pairs,
            "evidence_links": evidence_links,
        }

    # An integrity scan proves decodability, not equivalence. Never break a
    # tie between multiple survivors by pixel count or arbitrary file ID.
    if incomplete_audio:
        any_unverified_full = True
        warnings.append({"code": "audio_unchecked"})
    if damaged_ids:
        single = len(healthy_ids) == 1
        return {
            "decision": "prefer_file" if single else "review_manually",
            "provisional": any_unverified_full or not single,
            "preferred_file_id": healthy_ids[0] if single else None,
            "damaged_file_ids": damaged_ids,
            "reason_codes": ["confirmed_damage_avoided" if single else "multiple_healthy_candidates"],
            "warnings": warnings,
            "untested_pairs": untested_pairs,
            "evidence_links": evidence_links,
        }

    # Collect motion repeat evidence links
    for fid in file_ids:
        m = files_by_id[fid].get("motion") or {}
        if (m.get("near_repeat_ratio") or 0) > 0.08 and m.get("repeat_evidence_sec"):
            evidence_links.append({
                "code": "inspect_repeated_frames",
                "file_id": fid,
                "timestamp_sec": m["repeat_evidence_sec"][0],
            })

    if len(file_ids) == 2:
        a, b = file_ids[0], file_ids[1]
        is_ab = f"{a}:{b}" in pairs_by_key
        pair = pairs_by_key.get(f"{a}:{b}") or pairs_by_key.get(f"{b}:{a}") or {}
        align = pair.get("align") or {}
        pic = pair.get("picture_samples") or {}

        # Require actual footage comparison (alignment + picture sampling) before ANY decision!
        missing_comp = []
        if align.get("state") != "done" or align.get("confidence") not in ("high", "medium"):
            missing_comp.append("alignment_not_run")
        if pic.get("state") != "done":
            missing_comp.append("picture_not_compared")
        if missing_comp:
            return {
                "decision": "review_manually",
                "provisional": True,
                "preferred_file_id": None,
                "reason_codes": ["footage_not_compared"] + missing_comp,
                "warnings": warnings,
                "untested_pairs": untested_pairs,
                "evidence_links": evidence_links,
            }

        ea, eb = files_by_id[a], files_by_id[b]
        va = ((ea.get("probe") or {}).get("video_streams") or [{}])[0]
        vb = ((eb.get("probe") or {}).get("video_streams") or [{}])[0]
        px_a = (va.get("width") or 0) * (va.get("height") or 0)
        px_b = (vb.get("width") or 0) * (vb.get("height") or 0)
        ma, mb = ea.get("motion") or {}, eb.get("motion") or {}
        rep_a, rep_b = ma.get("near_repeat_ratio"), mb.get("near_repeat_ratio")

        # Orient picture metrics to (a, b) regardless of cached pair order
        pm_a = pic.get("metrics_a") if is_ab else pic.get("metrics_b")
        pm_b = pic.get("metrics_b") if is_ab else pic.get("metrics_a")
        pm_a = pm_a or {}
        pm_b = pm_b or {}

        edge_a, edge_b = pm_a.get("edge_energy") or 0.0, pm_b.get("edge_energy") or 0.0
        blk_a, blk_b = pm_a.get("blockiness_ratio") or 1.0, pm_b.get("blockiness_ratio") or 1.0
        # Motion winner (only when clearly different)
        motion_winner = None
        if rep_a is not None and rep_b is not None:
            if rep_a <= 0.02 and rep_b >= 0.08:
                motion_winner = a
            elif rep_b <= 0.02 and rep_a >= 0.08:
                motion_winner = b

        # Picture quality winner. Detail is measured at full size on a shared canvas, so an
        # upscale scores like its source and resolution alone never decides.
        def sharper(x, y):
            return x >= y * DETAIL_WIN_RATIO and x - y >= 0.3

        picture_winner = None
        picture_reason = None
        picture_tradeoff = False
        for fid, edge, other_edge, blk, other_blk, px, other_px in (
            (a, edge_a, edge_b, blk_a, blk_b, px_a, px_b),
            (b, edge_b, edge_a, blk_b, blk_a, px_b, px_a),
        ):
            if other_blk - blk >= 0.15:
                if edge >= other_edge * 0.92:
                    picture_winner, picture_reason = fid, "cleaner_picture_less_blocking"
                else:
                    picture_tradeoff = True
            elif sharper(edge, other_edge):
                if blk <= other_blk + 0.10:
                    picture_winner = fid
                    picture_reason = ("higher_resolution_with_measured_detail" if px > other_px * 1.25
                                      else "more_measured_detail")
                else:
                    picture_tradeoff = True
        for fid, px, other_px in ((a, px_a, px_b), (b, px_b, px_a)):
            if px > other_px * 1.25 and picture_winner != fid and not picture_tradeoff:
                warnings.append({"code": "possible_upscale_no_detail_gain", "file_id": fid})

        # Audio bandwidth trade-off
        aud = pair.get("audio") or {}
        bw_a = (aud.get("measured_a") or {}).get("approx_bandwidth_hz") if is_ab else (aud.get("measured_b") or {}).get("approx_bandwidth_hz")
        bw_b = (aud.get("measured_b") or {}).get("approx_bandwidth_hz") if is_ab else (aud.get("measured_a") or {}).get("approx_bandwidth_hz")
        audio_winner = None
        if bw_a and bw_b and bw_a >= bw_b * 1.5:
            audio_winner = a
        elif bw_a and bw_b and bw_b >= bw_a * 1.5:
            audio_winner = b

        video_winner = motion_winner or picture_winner
        if picture_tradeoff:
            return {
                "decision": "review_manually",
                "provisional": any_unverified_full,
                "preferred_file_id": None,
                "reason_codes": ["detail_blocking_tradeoff"],
                "warnings": warnings,
                "untested_pairs": untested_pairs,
                "evidence_links": evidence_links,
            }

        if motion_winner and picture_winner and motion_winner != picture_winner:
            return {
                "decision": "review_manually",
                "provisional": any_unverified_full,
                "preferred_file_id": None,
                "reason_codes": ["conflicting_video_tradeoff"],
                "warnings": warnings,
                "untested_pairs": untested_pairs,
                "evidence_links": evidence_links,
            }

        if audio_winner and video_winner != audio_winner:
            warnings.append({"code": "audio_video_tradeoff", "video_winner": video_winner, "audio_winner": audio_winner})
            return {
                "decision": "review_manually",
                "provisional": any_unverified_full,
                "preferred_file_id": None,
                "reason_codes": ["conflicting_audio_video_winners" if video_winner else "audio_difference"],
                "warnings": warnings,
                "untested_pairs": untested_pairs,
                "evidence_links": evidence_links,
            }

        if video_winner:
            codes = []
            if motion_winner:
                codes.append("cleaner_motion_fewer_repeats")
            if picture_winner and picture_reason:
                codes.append(picture_reason)
            return {
                "decision": "prefer_file",
                "provisional": any_unverified_full,
                "preferred_file_id": video_winner,
                "reason_codes": codes,
                "warnings": warnings,
                "untested_pairs": untested_pairs,
                "evidence_links": evidence_links,
            }

        # Rule 4: Comparable across checked dimensions (alignment + picture samples confirmed!)
        size_a = (ea.get("probe") or {}).get("size") or 0
        size_b = (eb.get("probe") or {}).get("size") or 0
        smaller_id = a if size_a <= size_b else b
        space_saved = abs(size_a - size_b)
        return {
            "decision": "similar_in_samples",
            "provisional": any_unverified_full,
            "preferred_file_id": None,
            "smaller_file_id": smaller_id,
            "space_saved_bytes": space_saved,
            "reason_codes": ["comparable_in_samples"],
            "warnings": warnings,
            "untested_pairs": untested_pairs,
            "evidence_links": evidence_links,
        }

    # 3+ healthy files with no confirmed damage
    return {
        "decision": "review_manually",
        "provisional": any_unverified_full,
        "preferred_file_id": None,
        "reason_codes": ["multiple_healthy_candidates"],
        "warnings": warnings,
        "untested_pairs": untested_pairs,
        "evidence_links": evidence_links,
    }
