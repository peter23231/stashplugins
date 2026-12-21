#!/usr/bin/env python3
"""Backend helper for the Stash Scene Compare plugin.

Creates temporary symlinks inside <pluginDir>/assets/streams/ for a scene's
files so Stash's built-in plugin asset server can stream both primary and
non-primary files with HTTP Range support.
"""

import json
import os
import re
import subprocess
import sys
import time
import urllib.request

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
STREAMS_DIR = os.path.join(PLUGIN_DIR, "assets", "streams")
MAX_LINK_AGE_SECONDS = 2 * 60 * 60  # 2 hours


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
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        if data.get("errors"):
            raise RuntimeError(str(data["errors"]))
        return data.get("data", {})


def cleanup_links(scene_id=None, only_stale=False):
    if not os.path.isdir(STREAMS_DIR):
        return 0
    now = time.time()
    prefix = f"scene_{scene_id}_" if scene_id is not None else None
    removed = 0
    for name in os.listdir(STREAMS_DIR):
        full = os.path.join(STREAMS_DIR, name)
        if not os.path.islink(full):
            continue
        if prefix and not name.startswith(prefix):
            continue
        if only_stale:
            try:
                st = os.lstat(full)
                if now - st.st_mtime < MAX_LINK_AGE_SECONDS:
                    continue
            except OSError:
                pass
        try:
            os.unlink(full)
            removed += 1
        except OSError:
            pass
    return removed


def probe_audio_info(fpath):
    """Return primary audio stream bit_rate (int bps or None) and channels via ffprobe."""
    try:
        cmd = [
            "ffprobe",
            "-v", "quiet",
            "-select_streams", "a:0",
            "-show_entries", "stream=bit_rate,channels,sample_rate",
            "-of", "json",
            fpath,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=10)
        if proc.returncode != 0:
            return {}
        streams = (json.loads(proc.stdout or "{}")).get("streams") or []
        if not streams:
            return {}
        s = streams[0]
        br = s.get("bit_rate")
        return {
            "bit_rate": int(br) if br and str(br).isdigit() else None,
            "channels": s.get("channels"),
            "sample_rate": int(s["sample_rate"]) if s.get("sample_rate") and str(s["sample_rate"]).isdigit() else None,
        }
    except Exception:
        return {}


def prepare_scene(server_conn, scene_id):
    if not scene_id:
        raise ValueError("scene_id is required")

    os.makedirs(STREAMS_DIR, exist_ok=True)
    cleanup_links(only_stale=True)

    data = gql_query(
        server_conn,
        """
        query FindSceneForCompare($id: ID!) {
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

    streams = {}
    audio_info = {}
    missing = []
    ts = int(time.time())

    for f in scene.get("files") or []:
        fid = str(f["id"])
        fpath = f.get("path") or ""
        if not fpath or not os.path.exists(fpath):
            missing.append(fid)
            continue
        _, ext = os.path.splitext(fpath)
        ext = re.sub(r"[^a-zA-Z0-9.]", "", ext)[:10] or ".mp4"
        link_name = f"scene_{scene_id}_file_{fid}{ext}"
        link_path = os.path.join(STREAMS_DIR, link_name)
        if os.path.islink(link_path) or os.path.exists(link_path):
            try:
                os.unlink(link_path)
            except OSError:
                pass
        os.symlink(fpath, link_path)
        streams[fid] = f"/plugin/sceneCompare/assets/streams/{link_name}?t={ts}"
        audio_info[fid] = probe_audio_info(fpath)

    return {"streams": streams, "audio_info": audio_info, "missing": missing}


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        server_conn = payload.get("server_connection") or {}
        args = payload.get("args") or {}
        mode = args.get("mode", "cleanup")

        if mode == "prepare":
            result = prepare_scene(server_conn, args.get("scene_id"))
        elif mode == "cleanup":
            removed = cleanup_links(scene_id=args.get("scene_id"), only_stale=False)
            result = {"cleaned": removed}
        else:
            raise ValueError(f"Unknown mode: {mode}")

        sys.stdout.write(json.dumps({"output": result}))
    except Exception as exc:
        sys.stdout.write(json.dumps({"error": str(exc)}))


if __name__ == "__main__":
    main()
