#!/usr/bin/env python3
"""Backend for the Stash Track Selector plugin.

Probes embedded audio and subtitle streams via ffprobe and extracts/caches
requested tracks on-the-fly under <pluginDir>/assets/cache/ so Stash can
serve them natively to the browser without modifying media folders.
"""

import json
import os
import re
import subprocess
import sys
import time
import urllib.request

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(PLUGIN_DIR, "assets", "cache")
MAX_CACHE_AGE_SECONDS = 24 * 60 * 60  # 24 hours

BITMAP_SUBTITLE_CODECS = {
    "hdmv_pgs_subtitle",
    "dvd_subtitle",
    "dvb_subtitle",
    "xsub",
    "dvb_teletext",
}

LANG_3_TO_2 = {
    "ara": "ar", "bul": "bg", "cat": "ca", "ces": "cs", "cze": "cs",
    "chi": "zh", "zho": "zh", "dan": "da", "deu": "de", "ger": "de",
    "dut": "nl", "nld": "nl", "ell": "el", "gre": "el", "eng": "en",
    "est": "et", "fas": "fa", "per": "fa", "fin": "fi", "fra": "fr",
    "fre": "fr", "heb": "he", "hin": "hi", "hrv": "hr", "hun": "hu",
    "ind": "id", "ita": "it", "jpn": "ja", "kor": "ko", "lav": "lv",
    "lit": "lt", "msa": "ms", "may": "ms", "nor": "no", "nob": "nb",
    "nno": "nn", "pol": "pl", "por": "pt", "ron": "ro", "rum": "ro",
    "rus": "ru", "slk": "sk", "slo": "sk", "slv": "sl", "spa": "es",
    "srp": "sr", "swe": "sv", "tha": "th", "tur": "tr", "ukr": "uk",
    "vie": "vi",
}


def log(level, msg):
    prefixes = {"debug": "\x01d\x02", "info": "\x01i\x02", "warning": "\x01w\x02", "error": "\x01e\x02"}
    sys.stderr.write(f"{prefixes.get(level, '')}{msg}\n")
    sys.stderr.flush()


def gql_query(server_conn, query, variables=None):
    scheme = server_conn.get("Scheme") or "http"
    host = server_conn.get("Host") or "127.0.0.1"
    if host in ("0.0.0.0", "::", "[::]"):
        host = "127.0.0.1"
    port = server_conn.get("Port") or 9999
    url = f"{scheme}://{host}:{port}/graphql"

    headers = {"Content-Type": "application/json"}
    cookie = server_conn.get("SessionCookie")
    if isinstance(cookie, dict) and cookie.get("Name") and cookie.get("Value"):
        headers["Cookie"] = f"{cookie['Name']}={cookie['Value']}"
    else:
        cfg_path = os.path.expanduser("~/.stash/config.yml")
        if os.path.exists(cfg_path):
            try:
                with open(cfg_path, "r", encoding="utf-8") as f:
                    m = re.search(r"^api_key:\s*(\S+)", f.read(), re.M)
                    if m:
                        headers["ApiKey"] = m.group(1)
            except OSError:
                pass

    payload = json.dumps({"query": query, "variables": variables or {}}).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers=headers)
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        if data.get("errors"):
            raise RuntimeError(str(data["errors"]))
        return data.get("data", {})


def get_primary_file(server_conn, scene_id):
    if not scene_id:
        raise ValueError("scene_id is required")
    data = gql_query(
        server_conn,
        """
        query FindScenePrimaryFile($id: ID!) {
          findScene(id: $id) {
            id
            files {
              id
              path
              basename
            }
          }
        }
        """,
        {"id": str(scene_id)},
    )
    scene = data.get("findScene")
    if not scene or not scene.get("files"):
        raise ValueError(f"Scene {scene_id} has no files")
    f = scene["files"][0]
    fpath = f.get("path") or ""
    if not fpath or not os.path.isfile(fpath):
        raise ValueError(f"File not found on disk: {fpath}")
    return f


def normalize_lang(raw):
    if not raw:
        return ""
    code = raw.strip().lower()
    if code in ("und", "unk", "unknown", "none"):
        return ""
    if len(code) == 2 and code.isalpha():
        return code
    if code in LANG_3_TO_2:
        return LANG_3_TO_2[code]
    return code


def cleanup_cache(only_stale=False):
    if not os.path.isdir(CACHE_DIR):
        return 0
    now = time.time()
    removed = 0
    for name in os.listdir(CACHE_DIR):
        if not (name.endswith(".vtt") or name.endswith(".m4a")):
            continue
        full = os.path.join(CACHE_DIR, name)
        if not os.path.isfile(full):
            continue
        if only_stale:
            try:
                if now - os.path.getmtime(full) < MAX_CACHE_AGE_SECONDS:
                    continue
            except OSError:
                pass
        try:
            os.unlink(full)
            removed += 1
        except OSError:
            pass
    return removed


def ffprobe_streams(video_path):
    cmd = [
        "ffprobe",
        "-v", "quiet",
        "-print_format", "json",
        "-show_streams",
        video_path,
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {proc.stderr.strip()}")
    return (json.loads(proc.stdout or "{}")).get("streams") or []


def probe_scene(server_conn, scene_id):
    f = get_primary_file(server_conn, scene_id)
    streams = ffprobe_streams(f["path"])

    audio = []
    subtitles = []

    for s in streams:
        ctype = s.get("codec_type")
        codec = (s.get("codec_name") or "").lower()
        tags = s.get("tags") or {}
        disp = s.get("disposition") or {}
        raw_lang = tags.get("language") or tags.get("LANGUAGE") or ""
        title = tags.get("title") or tags.get("TITLE") or ""

        if ctype == "audio":
            audio.append({
                "index": s.get("index"),
                "pos": len(audio),
                "codec": codec,
                "channels": s.get("channels"),
                "channel_layout": s.get("channel_layout") or "",
                "language": normalize_lang(raw_lang),
                "raw_language": raw_lang,
                "title": title,
                "is_default": bool(disp.get("default")),
            })
        elif ctype == "subtitle":
            subtitles.append({
                "index": s.get("index"),
                "pos": len(subtitles),
                "codec": codec,
                "language": normalize_lang(raw_lang),
                "raw_language": raw_lang,
                "title": title,
                "is_default": bool(disp.get("default")),
                "is_forced": bool(disp.get("forced")),
                "supported": codec not in BITMAP_SUBTITLE_CODECS,
            })

    return {
        "file_id": str(f["id"]),
        "audio": audio,
        "subtitles": subtitles,
    }


def extract_subtitle(server_conn, scene_id, stream_index):
    if stream_index is None:
        raise ValueError("stream_index is required")
    idx = int(stream_index)
    f = get_primary_file(server_conn, scene_id)

    os.makedirs(CACHE_DIR, exist_ok=True)
    cleanup_cache(only_stale=True)

    out_name = f"sub_f{f['id']}_s{idx}.vtt"
    out_path = os.path.join(CACHE_DIR, out_name)

    if not (os.path.isfile(out_path) and os.path.getsize(out_path) > 0):
        tmp_path = out_path + ".tmp.vtt"
        cmd = [
            "ffmpeg",
            "-nostdin",
            "-v", "error",
            "-y",
            "-i", f["path"],
            "-map", f"0:{idx}",
            "-c:s", "webvtt",
            tmp_path,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=120)
        if proc.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            raise RuntimeError(proc.stderr.strip() or "Failed to extract subtitle stream")
        os.replace(tmp_path, out_path)
    else:
        os.utime(out_path, None)

    ts = int(time.time())
    return {"url": f"/plugin/trackSelector/assets/cache/{out_name}?t={ts}"}


def extract_audio(server_conn, scene_id, stream_index):
    if stream_index is None:
        raise ValueError("stream_index is required")
    idx = int(stream_index)
    f = get_primary_file(server_conn, scene_id)

    os.makedirs(CACHE_DIR, exist_ok=True)
    cleanup_cache(only_stale=True)

    out_name = f"aud_f{f['id']}_s{idx}.m4a"
    out_path = os.path.join(CACHE_DIR, out_name)

    if not (os.path.isfile(out_path) and os.path.getsize(out_path) > 0):
        streams = ffprobe_streams(f["path"])
        target = next((s for s in streams if s.get("index") == idx and s.get("codec_type") == "audio"), None)
        if not target:
            raise ValueError(f"Audio stream #{idx} not found")

        codec = (target.get("codec_name") or "").lower()
        channels = target.get("channels") or 2
        tmp_path = out_path + ".tmp.m4a"

        # Copy directly if stereo/mono AAC; otherwise transcode to stereo AAC for universal browser playback
        if codec == "aac" and channels <= 2:
            audio_args = ["-c:a", "copy"]
        else:
            audio_args = ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]

        cmd = [
            "ffmpeg",
            "-nostdin",
            "-v", "error",
            "-y",
            "-i", f["path"],
            "-vn",
            "-sn",
            "-map", f"0:{idx}",
            *audio_args,
            "-movflags", "+faststart",
            tmp_path,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=300)
        if proc.returncode != 0 or not os.path.isfile(tmp_path) or os.path.getsize(tmp_path) == 0:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            raise RuntimeError(proc.stderr.strip() or "Failed to extract audio stream")
        os.replace(tmp_path, out_path)
    else:
        os.utime(out_path, None)

    ts = int(time.time())
    return {"url": f"/plugin/trackSelector/assets/cache/{out_name}?t={ts}"}


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        server_conn = payload.get("server_connection") or {}
        args = payload.get("args") or {}
        mode = args.get("mode", "cleanup")

        if mode == "probe":
            result = probe_scene(server_conn, args.get("scene_id"))
        elif mode == "subtitle":
            result = extract_subtitle(server_conn, args.get("scene_id"), args.get("stream_index"))
        elif mode == "audio":
            result = extract_audio(server_conn, args.get("scene_id"), args.get("stream_index"))
        elif mode == "cleanup":
            removed = cleanup_cache(only_stale=False)
            result = {"cleaned": removed}
        else:
            raise ValueError(f"Unknown mode: {mode}")

        sys.stdout.write(json.dumps({"output": result}))
    except Exception as exc:
        log("error", f"[TrackSelector] {exc}")
        sys.stdout.write(json.dumps({"error": str(exc)}))


if __name__ == "__main__":
    main()
