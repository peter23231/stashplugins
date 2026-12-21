#!/usr/bin/env python3
"""Stash plugin: Subtitle Extractor.

Extracts embedded text-based subtitle streams from video files using
ffprobe + ffmpeg and saves them alongside the video using Stash's
<basename>.<lang>.srt naming convention.
"""

import json
import os
import re
import subprocess
import sys
import urllib.request

# ISO 639-2 (3-letter) -> ISO 639-1 (2-letter) codes recognized by Stash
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

BITMAP_SUBTITLE_CODECS = {
    "hdmv_pgs_subtitle",
    "dvd_subtitle",
    "dvb_subtitle",
    "xsub",
    "dvb_teletext",
}


def log(level, msg):
    """Emit Stash raw-interface log line to stderr."""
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
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        if data.get("errors"):
            raise RuntimeError(str(data["errors"]))
        return data.get("data", {})


def normalize_lang(raw_lang):
    if not raw_lang:
        return None
    code = raw_lang.strip().lower()
    if code in ("und", "unk", "unknown", "none", ""):
        return None
    if len(code) == 2 and code.isalpha():
        return code
    if code in LANG_3_TO_2:
        return LANG_3_TO_2[code]
    if "-" in code:
        first = code.split("-", 1)[0]
        if len(first) == 2 and first.isalpha():
            return first
    return None


def probe_subtitle_streams(video_path):
    cmd = [
        "ffprobe",
        "-v", "quiet",
        "-print_format", "json",
        "-show_streams",
        "-select_streams", "s",
        video_path,
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {proc.stderr.strip()}")
    info = json.loads(proc.stdout or "{}")
    return info.get("streams") or []


def has_sidecar_subtitles(video_path):
    parent = os.path.dirname(video_path)
    base = os.path.splitext(os.path.basename(video_path))[0]
    try:
        for name in os.listdir(parent):
            lower = name.lower()
            if (lower.endswith(".srt") or lower.endswith(".vtt")) and name.startswith(base):
                return True
    except OSError:
        pass
    return False


def extract_for_file(video_path, overwrite=True):
    extracted = []
    skipped = []
    errors = []

    if not video_path or not os.path.isfile(video_path):
        errors.append(f"File not found: {video_path}")
        return extracted, skipped, errors

    streams = probe_subtitle_streams(video_path)
    if not streams:
        return extracted, skipped, errors

    out_dir = os.path.dirname(video_path)
    base = os.path.splitext(os.path.basename(video_path))[0]
    used_names = {}

    for stream in streams:
        idx = stream.get("index")
        codec = (stream.get("codec_name") or "").lower()
        tags = stream.get("tags") or {}
        raw_lang = tags.get("language") or tags.get("LANGUAGE")
        lang = normalize_lang(raw_lang)

        if codec in BITMAP_SUBTITLE_CODECS:
            skipped.append(f"Stream #{idx} ({codec}): image-based subtitle cannot be converted to SRT")
            continue

        key = lang or ""
        count = used_names.get(key, 0) + 1
        used_names[key] = count

        if lang:
            out_name = f"{base}.{lang}.srt" if count == 1 else f"{base}.{lang}.{count}.srt"
        else:
            out_name = f"{base}.srt" if count == 1 else f"{base}.{count}.srt"

        out_path = os.path.join(out_dir, out_name)
        if not overwrite and os.path.exists(out_path):
            skipped.append(f"{out_name} (already exists)")
            continue

        cmd = [
            "ffmpeg",
            "-nostdin",
            "-v", "error",
            "-y",
            "-i", video_path,
            "-map", f"0:{idx}",
            "-c:s", "srt",
            out_path,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=120)
        if proc.returncode != 0:
            errors.append(f"Stream #{idx} ({codec}): {proc.stderr.strip() or 'ffmpeg failed'}")
            if os.path.exists(out_path) and os.path.getsize(out_path) == 0:
                try:
                    os.unlink(out_path)
                except OSError:
                    pass
        else:
            extracted.append(out_name)

    return extracted, skipped, errors


def extract_scene(server_conn, scene_id):
    if not scene_id:
        raise ValueError("scene_id is required")

    data = gql_query(
        server_conn,
        """
        query FindSceneForSubtitles($id: ID!) {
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
    if not scene:
        raise ValueError(f"Scene {scene_id} not found")

    all_extracted = []
    all_skipped = []
    all_errors = []

    for f in scene.get("files") or []:
        ext, skp, err = extract_for_file(f.get("path"), overwrite=True)
        all_extracted.extend(ext)
        all_skipped.extend(skp)
        all_errors.extend(err)

    if all_extracted:
        msg = f"Extracted {len(all_extracted)} subtitle(s): {', '.join(all_extracted)}"
    elif all_skipped:
        msg = f"Skipped {len(all_skipped)} stream(s): {all_skipped[0]}"
    elif all_errors:
        msg = f"Failed: {all_errors[0]}"
    else:
        msg = "No embedded subtitle streams found."

    log("info", f"[SubtitleExtractor] Scene #{scene_id}: {msg}")
    return {
        "extracted": all_extracted,
        "skipped": all_skipped,
        "errors": all_errors,
        "message": msg,
    }


def extract_retroactive(server_conn):
    page = 1
    per_page = 100
    total_extracted = 0
    total_checked = 0

    while True:
        data = gql_query(
            server_conn,
            """
            query FindAllScenesForSubtitles($page: Int!, $per_page: Int!) {
              findScenes(filter: { page: $page, per_page: $per_page }) {
                count
                scenes {
                  id
                  files {
                    path
                  }
                }
              }
            }
            """,
            {"page": page, "per_page": per_page},
        )
        fs = data.get("findScenes") or {}
        scenes = fs.get("scenes") or []
        if not scenes:
            break

        for scene in scenes:
            for f in scene.get("files") or []:
                fpath = f.get("path")
                if not fpath or not os.path.isfile(fpath):
                    continue
                total_checked += 1
                if has_sidecar_subtitles(fpath):
                    continue
                ext, _, err = extract_for_file(fpath, overwrite=False)
                total_extracted += len(ext)
                if ext:
                    log("info", f"[SubtitleExtractor] Scene #{scene['id']}: extracted {', '.join(ext)}")
                for e in err:
                    log("warning", f"[SubtitleExtractor] Scene #{scene['id']}: {e}")

        if page * per_page >= (fs.get("count") or 0):
            break
        page += 1

    msg = f"Checked {total_checked} file(s), extracted {total_extracted} subtitle(s)."
    log("info", f"[SubtitleExtractor] {msg}")
    return {"checked": total_checked, "extracted": total_extracted, "message": msg}


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        server_conn = payload.get("server_connection") or {}
        args = payload.get("args") or {}
        mode = args.get("mode")

        if mode == "extractScene":
            result = extract_scene(server_conn, args.get("scene_id"))
        elif mode == "extractRetroactive":
            result = extract_retroactive(server_conn)
        else:
            raise ValueError(f"Unknown mode: {mode}")

        sys.stdout.write(json.dumps({"output": result}))
    except Exception as exc:
        log("error", f"[SubtitleExtractor] {exc}")
        sys.stdout.write(json.dumps({"error": str(exc)}))


if __name__ == "__main__":
    main()
