#!/usr/bin/env python3
"""Stash raw-interface backend adapter for Scene Compare.

Preserves fast prepare/cleanup symlink handling and adds bounded, cached
multi-phase analysis operations backed by analyzer.py.
"""

from itertools import combinations
import json
import os
import re
import sys
import time
import urllib.request

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if PLUGIN_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_DIR)

import analyzer  # noqa: E402

STREAMS_DIR = os.path.join(PLUGIN_DIR, "assets", "streams")
PRIVATE_CACHE_DIR = os.environ.get("SC_CACHE_DIR") or os.path.join(PLUGIN_DIR, ".cache")
MAX_LINK_AGE_SECONDS = 2 * 60 * 60  # 2 hours


def log_err(msg):
    sys.stderr.write(f"[sceneCompare] {msg}\n")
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


def resolve_scene_files(server_conn, scene_id, gql_fn=gql_query):
    """Fetch scene files from Stash GraphQL and return ordered list + dict by string ID."""
    if not scene_id:
        raise ValueError("scene_id is required")
    data = gql_fn(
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
    files = scene.get("files") or []
    by_id = {str(f["id"]): f for f in files}
    return files, by_id


def validate_requested_ids(requested_ids, scene_files, by_id):
    """Ensure every requested file_id belongs to the current scene."""
    if not requested_ids:
        return [str(f["id"]) for f in scene_files]
    ids = [str(x) for x in requested_ids]
    outside = [fid for fid in ids if fid not in by_id]
    if outside:
        raise ValueError(f"File ID(s) not in scene: {', '.join(outside)}")
    return ids


def cleanup_links(scene_id=None, only_stale=False, streams_dir=STREAMS_DIR):
    if not os.path.isdir(streams_dir):
        return 0
    now = time.time()
    prefix = f"scene_{scene_id}_" if scene_id is not None else None
    removed = 0
    for name in os.listdir(streams_dir):
        full = os.path.join(streams_dir, name)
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


def _get_cached_or_run(cache, key, refresh, fn, fp_check_fn=None):
    if not refresh:
        hit = cache.get(key)
        if hit is not None:
            return hit, True
    result = fn()
    # Recheck fingerprint before committing to cache (guards against mid-run file replacement)
    if fp_check_fn is None or fp_check_fn():
        cache.set(key, result)
    return result, False


def prepare_scene(server_conn, scene_id, gql_fn=gql_query, cache=None, streams_dir=STREAMS_DIR):
    """Fast prepare: create playback symlinks and return streams, audio_info, missing, and cached probes."""
    scene_files, _ = resolve_scene_files(server_conn, scene_id, gql_fn=gql_fn)
    os.makedirs(streams_dir, exist_ok=True)
    cleanup_links(only_stale=True, streams_dir=streams_dir)

    if cache is None:
        cache = AnalysisCache_for(PRIVATE_CACHE_DIR)

    streams = {}
    audio_info = {}
    probes = {}
    fingerprints = {}
    missing = []
    ts = int(time.time())

    for f in scene_files:
        fid = str(f["id"])
        fpath = f.get("path") or ""
        if not fpath or not os.path.exists(fpath):
            missing.append(fid)
            continue
        _, ext = os.path.splitext(fpath)
        ext = re.sub(r"[^a-zA-Z0-9.]", "", ext)[:10] or ".mp4"
        link_name = f"scene_{scene_id}_file_{fid}{ext}"
        link_path = os.path.join(streams_dir, link_name)
        if os.path.islink(link_path) or os.path.exists(link_path):
            try:
                os.unlink(link_path)
            except OSError:
                pass
        os.symlink(fpath, link_path)
        streams[fid] = f"/plugin/sceneCompare/assets/streams/{link_name}?t={ts}"

        fp = analyzer.file_fingerprint(fid, fpath)
        fingerprints[fid] = fp
        pkey = analyzer.fingerprint_key(fp, "probe")
        probe, _ = _get_cached_or_run(cache, pkey, False, lambda p=fpath: analyzer.probe_file(p))
        probes[fid] = probe

        a_streams = probe.get("audio_streams") or []
        if a_streams:
            a0 = a_streams[0]
            audio_info[fid] = {
                "bit_rate": a0.get("bit_rate"),
                "channels": a0.get("channels"),
                "sample_rate": a0.get("sample_rate"),
                "language": a0.get("language"),
            }
        else:
            audio_info[fid] = {}

    return {
        "streams": streams,
        "audio_info": audio_info,
        "probes": probes,
        "fingerprints": fingerprints,
        "missing": missing,
        "binaries": {k: bool(v) for k, v in analyzer.check_binaries().items()},
    }


def AnalysisCache_for(cache_dir):
    return analyzer.AnalysisCache(cache_dir)


def _load_cached_scene_report(scene_files, cache):
    """Assemble whatever cached results exist for this scene's current file fingerprints."""
    files_report = {}
    fingerprints = {}
    missing = []

    for f in scene_files:
        fid = str(f["id"])
        fpath = f.get("path") or ""
        if not fpath or not os.path.exists(fpath):
            missing.append(fid)
            files_report[fid] = {"probe": {"state": "failed", "reason": "file_missing"}}
            continue
        fp = analyzer.file_fingerprint(fid, fpath)
        fingerprints[fid] = fp
        entry = {"fingerprint": fp}
        for check_name in ("probe", "quick", "full", "motion"):
            val = cache.get(analyzer.fingerprint_key(fp, check_name))
            if val is not None:
                entry[check_name] = val
        files_report[fid] = entry

    pairs_report = {}
    id_list = sorted(str(f["id"]) for f in scene_files)
    for a, b in combinations(id_list, 2):
        fp_a = fingerprints.get(a)
        fp_b = fingerprints.get(b)
        if not fp_a or not fp_b:
            continue
        p_entry = {}
        for pname in ("align", "motion_pair", "picture_samples", "audio"):
            val = cache.get(analyzer.pair_fingerprint_key(fp_a, fp_b, pname))
            if val is not None:
                p_entry[pname] = val
        if p_entry:
            pairs_report[f"{a}:{b}"] = p_entry

    return files_report, pairs_report, fingerprints, missing


def analyze_scene(server_conn, args, gql_fn=gql_query, cache=None):
    """Bounded, versioned analysis endpoint for Phases 1-4."""
    scene_id = args.get("scene_id")
    check = str(args.get("check") or "quick").lower()
    refresh = bool(args.get("refresh", False))
    num_windows = max(1, min(12, int(args.get("num_windows") or 5)))
    window_sec = max(1.0, min(10.0, float(args.get("window_sec") or 4.0)))

    # Reject any client-supplied filesystem paths
    if "path" in args or "paths" in args:
        raise ValueError("Client-supplied file paths are not allowed")

    scene_files, by_id = resolve_scene_files(server_conn, scene_id, gql_fn=gql_fn)
    target_ids = validate_requested_ids(args.get("file_ids"), scene_files, by_id)

    if cache is None:
        cache = AnalysisCache_for(PRIVATE_CACHE_DIR)

    def ensure_probe(fid, fpath, fp):
        pkey = analyzer.fingerprint_key(fp, "probe")
        res, _ = _get_cached_or_run(cache, pkey, refresh, lambda: analyzer.probe_file(fpath))
        return res

    def fp_unchanged(fid, fpath, orig_fp):
        try:
            cur = analyzer.file_fingerprint(fid, fpath)
            return cur["size"] == orig_fp["size"] and cur["mtime_ns"] == orig_fp["mtime_ns"]
        except OSError:
            return False

    picture_result = None

    if check in ("probe", "quick", "full", "motion"):
        for fid in target_ids:
            fpath = by_id[fid].get("path") or ""
            if not fpath or not os.path.exists(fpath):
                continue
            fp = analyzer.file_fingerprint(fid, fpath)
            probe = ensure_probe(fid, fpath, fp)
            if check == "probe":
                continue

            ckey = analyzer.fingerprint_key(fp, check)
            if check == "quick":
                _get_cached_or_run(
                    cache, ckey, refresh,
                    lambda p=fpath, pr=probe: analyzer.quick_check(p, pr),
                    lambda fi=fid, p=fpath, o=fp: fp_unchanged(fi, p, o),
                )
            elif check == "full":
                job_id = re.sub(r"[^a-zA-Z0-9_-]", "", str(args.get("job_id") or ""))[:64]
                flag_path = os.path.join(cache.cache_dir, f"cancel_{job_id}.flag") if job_id else None
                if flag_path and os.path.exists(flag_path):
                    try:
                        os.unlink(flag_path)
                    except OSError:
                        pass
                cancel_fn = (lambda fp_p=flag_path: os.path.exists(fp_p)) if flag_path else None
                try:
                    full_res, _ = _get_cached_or_run(
                        cache, ckey, refresh,
                        lambda p=fpath, pr=probe, cc=cancel_fn: analyzer.verify_full(p, pr, cancel_check=cc),
                        lambda fi=fid, p=fpath, o=fp: fp_unchanged(fi, p, o),
                    )
                finally:
                    if flag_path and os.path.exists(flag_path):
                        try:
                            os.unlink(flag_path)
                        except OSError:
                            pass
                if isinstance(full_res, dict) and full_res.get("state") == "cancelled":
                    return {
                        "version": analyzer.ANALYZER_VERSION,
                        "scene_id": str(scene_id),
                        "check": check,
                        "cancelled": True,
                        "files": {},
                        "pairs": {},
                    }
            elif check == "motion":
                _get_cached_or_run(
                    cache, ckey, refresh,
                    lambda p=fpath, pr=probe: analyzer.sample_motion(
                        p, pr, num_windows=num_windows, window_sec=window_sec
                    ),
                    lambda fi=fid, p=fpath, o=fp: fp_unchanged(fi, p, o),
                )

    elif check in ("align", "audio", "picture"):
        if len(target_ids) < 2:
            raise ValueError(f"check='{check}' requires two file_ids")
        id_a, id_b = target_ids[0], target_ids[1]
        # Store pair evidence in one orientation across swaps and primary changes.
        reverse = check != "picture" and id_a > id_b
        if reverse:
            id_a, id_b = id_b, id_a
        path_a = by_id[id_a].get("path") or ""
        path_b = by_id[id_b].get("path") or ""
        if not os.path.exists(path_a) or not os.path.exists(path_b):
            raise ValueError("One or both files are unavailable on storage")

        fp_a = analyzer.file_fingerprint(id_a, path_a)
        fp_b = analyzer.file_fingerprint(id_b, path_b)
        probe_a = ensure_probe(id_a, path_a, fp_a)
        probe_b = ensure_probe(id_b, path_b, fp_b)

        if check == "align":
            akey = analyzer.pair_fingerprint_key(fp_a, fp_b, "align")
            align_res, _ = _get_cached_or_run(
                cache, akey, refresh,
                lambda: analyzer.align_pair(
                    path_a, path_b, probe_a, probe_b, num_windows=num_windows, window_sec=window_sec
                ),
            )
            refresh_motion = args.get("refresh_motion_ids", [id_a, id_b])
            m_a, _ = _get_cached_or_run(
                cache, analyzer.fingerprint_key(fp_a, "motion"), refresh and id_a in refresh_motion,
                lambda: analyzer.sample_motion(path_a, probe_a, num_windows=num_windows, window_sec=window_sec),
            )
            m_b, _ = _get_cached_or_run(
                cache, analyzer.fingerprint_key(fp_b, "motion"), refresh and id_b in refresh_motion,
                lambda: analyzer.sample_motion(path_b, probe_b, num_windows=num_windows, window_sec=window_sec),
            )
            mp_key = analyzer.pair_fingerprint_key(fp_a, fp_b, "motion_pair")
            _get_cached_or_run(
                cache, mp_key, refresh,
                lambda: analyzer.analyze_motion_pair(path_a, path_b, m_a, m_b, align_res),
            )
            ps_key = analyzer.pair_fingerprint_key(fp_a, fp_b, "picture_samples")
            _get_cached_or_run(
                cache, ps_key, refresh,
                lambda: analyzer.compare_picture_samples(path_a, path_b, probe_a, probe_b, align_res),
            )

        elif check == "audio":
            offset_sec = float(args.get("offset_sec") or 0.0)
            if reverse:
                offset_sec = -offset_sec
            au_key = analyzer.pair_fingerprint_key(fp_a, fp_b, "audio")
            _get_cached_or_run(
                cache, au_key, refresh or (cache.get(au_key) or {}).get("offset_sec") != offset_sec,
                lambda: dict(analyzer.compare_audio(path_a, path_b, probe_a, probe_b, offset_sec=offset_sec),
                             offset_sec=offset_sec),
            )

        elif check == "picture":
            time_a = float(args.get("time_a") or 0.0)
            time_b = float(args.get("time_b") or time_a)
            picture_result = analyzer.compare_picture_at(
                path_a, path_b, time_a, time_b, probe_a, probe_b, include_stills=True
            )

    elif check == "recommend":
        pass
    else:
        raise ValueError(f"Unknown analysis check: {check}")

    # Build full versioned report from cache + compute deterministic recommendation
    all_files_report, all_pairs_report, fingerprints, missing = _load_cached_scene_report(
        scene_files, cache
    )
    rec = analyzer.recommend(all_files_report, all_pairs_report)
    # In larger scenes keep a pair verdict separate from the scene-wide decision.
    if len(all_files_report) > 2:
        for key, pair in all_pairs_report.items():
            a, b = key.split(":")
            pair["recommendation"] = analyzer.recommend(
                {a: all_files_report[a], b: all_files_report[b]}, {key: pair}
            )

    out = {
        "version": analyzer.ANALYZER_VERSION,
        "scene_id": str(scene_id),
        "check": check,
        "fingerprints": fingerprints,
        "missing": missing,
        "files": all_files_report,
        "pairs": all_pairs_report,
        "recommendation": rec,
    }
    if picture_result is not None:
        out["picture"] = picture_result
    return out


def handle_request(payload, gql_fn=gql_query, cache=None, streams_dir=STREAMS_DIR):
    """Pure request dispatcher (separated from stdin/stdout for unit testing)."""
    server_conn = payload.get("server_connection") or {}
    args = payload.get("args") or {}
    mode = args.get("mode", "cleanup")

    if cache is None:
        cache = AnalysisCache_for(PRIVATE_CACHE_DIR)

    if mode == "prepare":
        return prepare_scene(server_conn, args.get("scene_id"), gql_fn=gql_fn, cache=cache, streams_dir=streams_dir)
    if mode == "cleanup":
        removed = cleanup_links(scene_id=args.get("scene_id"), only_stale=False, streams_dir=streams_dir)
        return {"cleaned": removed}
    if mode == "cache_clear":
        removed = cache.clear()
        return {"cleared": removed}
    if mode == "cancel":
        job_id = re.sub(r"[^a-zA-Z0-9_-]", "", str(args.get("job_id") or ""))[:64]
        if not job_id:
            raise ValueError("job_id is required for cancel")
        os.makedirs(cache.cache_dir, exist_ok=True)
        flag_path = os.path.join(cache.cache_dir, f"cancel_{job_id}.flag")
        with open(flag_path, "w", encoding="utf-8") as f:
            f.write(str(time.time()))
        return {"cancelled_job_id": job_id}
    if mode == "fingerprints":
        scene_files, _ = resolve_scene_files(server_conn, args.get("scene_id"), gql_fn=gql_fn)
        fps = {}
        missing = []
        for f in scene_files:
            fid = str(f["id"])
            fpath = f.get("path") or ""
            if not fpath or not os.path.exists(fpath):
                missing.append(fid)
            else:
                fps[fid] = analyzer.file_fingerprint(fid, fpath)
        return {"scene_id": str(args.get("scene_id")), "fingerprints": fps, "missing": missing}
    if mode == "analyze":
        return analyze_scene(server_conn, args, gql_fn=gql_fn, cache=cache)
    if mode == "frame_still":
        scene_id = args.get("scene_id")
        file_id = str(args.get("file_id") or "")
        ts = float(args.get("timestamp_sec") or 0.0)
        scene_files, by_id = resolve_scene_files(server_conn, scene_id, gql_fn=gql_fn)
        validate_requested_ids([file_id], scene_files, by_id)
        return analyzer.extract_frame_still(by_id[file_id]["path"], ts)

    raise ValueError(f"Unknown mode: {mode}")


def main():
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        result = handle_request(payload)
        sys.stdout.write(json.dumps({"output": result}))
    except Exception as exc:
        log_err(str(exc))
        sys.stdout.write(json.dumps({"error": str(exc)}))


if __name__ == "__main__":
    main()
