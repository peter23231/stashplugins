#!/usr/bin/env python3
"""Stash raw-interface backend adapter for Scene Compare.

Preserves fast prepare/cleanup symlink handling and adds bounded, cached
multi-phase analysis operations backed by analyzer.py.
"""

import fcntl
from itertools import combinations
import json
import os
import re
import sys
import tempfile
import time
import urllib.request

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if PLUGIN_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_DIR)

import analyzer  # noqa: E402

STREAMS_DIR = os.path.join(PLUGIN_DIR, "assets", "streams")
PRIVATE_CACHE_DIR = os.environ.get("SC_CACHE_DIR") or os.path.join(PLUGIN_DIR, ".cache")
MAX_LINK_AGE_SECONDS = 2 * 60 * 60  # 2 hours
ACCEPTED_FILENAME = "sceneCompare_accepted.json"
DEFAULT_WINDOWS = (5, 4.0)


def log_err(msg):
    sys.stderr.write(f"[sceneCompare] {msg}\n")
    sys.stderr.flush()


def log_task(level, msg):
    """Write to Stash's task log (i, w, e) or progress bar (p)."""
    text = str(msg).replace("\n", " ")
    sys.stderr.write(f"\x01{level}\x02{text}\n")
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


def _windows(num, seconds):
    try:
        num = max(1, min(12, int(float(num or DEFAULT_WINDOWS[0]))))
        seconds = max(1.0, min(10.0, float(seconds or DEFAULT_WINDOWS[1])))
    except (TypeError, ValueError):
        return DEFAULT_WINDOWS
    return num, seconds


def load_window_settings(server_conn, gql_fn=gql_query):
    """Read the sample window settings, which Stash does not pass to raw plugins."""
    try:
        data = gql_fn(server_conn, "query SceneCompareSettings { configuration { plugins } }")
        plugins = ((data.get("configuration") or {}).get("plugins")) or {}
        conf = plugins.get("sceneCompare") or {}
    except Exception as exc:
        log_err(f"Using default sample windows: {exc}")
        return DEFAULT_WINDOWS
    return _windows(conf.get("sampleWindows"), conf.get("sampleWindowSeconds"))


def _window_check(name, windows):
    """Cache name for a check whose result depends on the sample windows."""
    return name if windows == DEFAULT_WINDOWS else f"{name}|{windows[0]}x{windows[1]}"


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


def _load_cached_scene_report(scene_files, cache, windows=DEFAULT_WINDOWS):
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
            key = _window_check(check_name, windows) if check_name == "motion" else check_name
            val = cache.get(analyzer.fingerprint_key(fp, key))
            if val is not None:
                entry[check_name] = val
        digest = cache.get(analyzer.fingerprint_key(fp, "sha256"))
        if digest:
            entry["sha256"] = digest
        files_report[fid] = entry
    for fid, other in shared_files(scene_files).items():
        files_report[fid]["same_file_as"] = other

    pairs_report = {}
    id_list = sorted(str(f["id"]) for f in scene_files)
    for a, b in combinations(id_list, 2):
        fp_a = fingerprints.get(a)
        fp_b = fingerprints.get(b)
        if not fp_a or not fp_b:
            continue
        p_entry = {}
        for pname in ("align", "motion_pair", "picture_samples", "audio"):
            key = pname if pname == "audio" else _window_check(pname, windows)
            val = cache.get(analyzer.pair_fingerprint_key(fp_a, fp_b, key))
            if val is not None:
                p_entry[pname] = val
        if p_entry:
            pairs_report[f"{a}:{b}"] = p_entry

    return files_report, pairs_report, fingerprints, missing


def shared_files(scene_files):
    """Map file IDs to another ID in the scene that leads to the same data on disk."""
    shared = {}
    present = [(str(f["id"]), f.get("path") or "") for f in scene_files]
    present = [(fid, path) for fid, path in present if path and os.path.exists(path)]
    for (a, path_a), (b, path_b) in combinations(present, 2):
        if analyzer.same_physical_file(path_a, path_b):
            shared.setdefault(a, b)
            shared.setdefault(b, a)
    return shared


def hash_scene(scene_files, cache, refresh=False, cancel_check=None):
    """Hash only files that could be identical: same size and same start, middle and end.

    Returns False when cancelled.
    """
    groups = {}
    for f in scene_files:
        path = f.get("path") or ""
        try:
            fp = analyzer.file_fingerprint(f["id"], path)
            if fp["size"]:
                groups.setdefault(fp["size"], []).append((path, fp))
        except OSError:
            continue
    for size, same_size in groups.items():
        if len(same_size) < 2:
            continue
        candidates = {}
        for path, fp in same_size:
            try:
                candidates.setdefault(analyzer.sample_digest(path, size), []).append((path, fp))
            except OSError as exc:
                log_err(f"Could not read {path}: {exc}")
        for group in candidates.values():
            if len(group) < 2:
                continue
            for path, fp in group:
                key = analyzer.fingerprint_key(fp, "sha256")
                if not refresh and cache.get(key):
                    continue
                digest = analyzer.sha256_file(path, cancel_check=cancel_check)
                if digest is None:
                    return False
                now = analyzer.file_fingerprint(fp["file_id"], path)
                if now == fp:
                    cache.set(key, digest)
    return True


def _cancel_flag(args, cache):
    """Return the flag file that cancels this job and a function that checks for it."""
    job_id = re.sub(r"[^a-zA-Z0-9_-]", "", str(args.get("job_id") or ""))[:64]
    if not job_id:
        return None, None
    path = os.path.join(cache.cache_dir, f"cancel_{job_id}.flag")
    _remove_flag(path)
    return path, lambda: os.path.exists(path)


def _remove_flag(path):
    if path and os.path.exists(path):
        try:
            os.unlink(path)
        except OSError:
            pass


def _cancelled_report(scene_id, check):
    return {
        "version": analyzer.ANALYZER_VERSION, "scene_id": str(scene_id), "check": check,
        "cancelled": True, "files": {}, "pairs": {},
    }


def analyze_scene(server_conn, args, gql_fn=gql_query, cache=None, windows=None):
    """Bounded, versioned analysis endpoint for Phases 1-4."""
    scene_id = args.get("scene_id")
    check = str(args.get("check") or "quick").lower()
    refresh = bool(args.get("refresh", False))
    if windows is None:
        if args.get("num_windows") or args.get("window_sec"):
            windows = _windows(args.get("num_windows"), args.get("window_sec"))
        else:
            windows = load_window_settings(server_conn, gql_fn)
    num_windows, window_sec = windows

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

    if check == "hash":
        flag_path, cancel_fn = _cancel_flag(args, cache)
        try:
            finished = hash_scene(scene_files, cache, refresh, cancel_fn)
        finally:
            _remove_flag(flag_path)
        if not finished:
            return _cancelled_report(scene_id, check)

    elif check in ("probe", "quick", "full", "motion"):
        for fid in target_ids:
            fpath = by_id[fid].get("path") or ""
            if not fpath or not os.path.exists(fpath):
                continue
            fp = analyzer.file_fingerprint(fid, fpath)
            probe = ensure_probe(fid, fpath, fp)
            if check == "probe":
                continue

            ckey = analyzer.fingerprint_key(fp, _window_check(check, windows) if check == "motion" else check)
            if check == "quick":
                _get_cached_or_run(
                    cache, ckey, refresh,
                    lambda p=fpath, pr=probe: analyzer.quick_check(p, pr),
                    lambda fi=fid, p=fpath, o=fp: fp_unchanged(fi, p, o),
                )
            elif check == "full":
                flag_path, cancel_fn = _cancel_flag(args, cache)
                try:
                    full_res, _ = _get_cached_or_run(
                        cache, ckey, refresh,
                        lambda p=fpath, pr=probe, cc=cancel_fn: analyzer.verify_full(p, pr, cancel_check=cc),
                        lambda fi=fid, p=fpath, o=fp: fp_unchanged(fi, p, o),
                    )
                finally:
                    _remove_flag(flag_path)
                if isinstance(full_res, dict) and full_res.get("state") == "cancelled":
                    return _cancelled_report(scene_id, check)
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
            akey = analyzer.pair_fingerprint_key(fp_a, fp_b, _window_check("align", windows))
            align_res, _ = _get_cached_or_run(
                cache, akey, refresh,
                lambda: analyzer.align_pair(
                    path_a, path_b, probe_a, probe_b, num_windows=num_windows, window_sec=window_sec
                ),
            )
            refresh_motion = args.get("refresh_motion_ids", [id_a, id_b])
            m_a, _ = _get_cached_or_run(
                cache, analyzer.fingerprint_key(fp_a, _window_check("motion", windows)), refresh and id_a in refresh_motion,
                lambda: analyzer.sample_motion(path_a, probe_a, num_windows=num_windows, window_sec=window_sec),
            )
            m_b, _ = _get_cached_or_run(
                cache, analyzer.fingerprint_key(fp_b, _window_check("motion", windows)), refresh and id_b in refresh_motion,
                lambda: analyzer.sample_motion(path_b, probe_b, num_windows=num_windows, window_sec=window_sec),
            )
            mp_key = analyzer.pair_fingerprint_key(fp_a, fp_b, _window_check("motion_pair", windows))
            _get_cached_or_run(
                cache, mp_key, refresh,
                lambda: analyzer.analyze_motion_pair(path_a, path_b, m_a, m_b, align_res),
            )
            ps_key = analyzer.pair_fingerprint_key(fp_a, fp_b, _window_check("picture_samples", windows))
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
        scene_files, cache, windows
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
        "duplicates": analyzer.find_duplicates(all_files_report),
    }
    if picture_result is not None:
        out["picture"] = picture_result
    return out


# ---------------------------------------------------------------------------
# Accepted scenes (kept beside Stash's config so plugin updates don't remove them)
# ---------------------------------------------------------------------------
def accepted_path(server_conn):
    folder = os.environ.get("SC_STATE_DIR") or server_conn.get("Dir") or ""
    if not os.path.isdir(folder):
        folder = PLUGIN_DIR
    return os.path.join(folder, ACCEPTED_FILENAME)


def load_accepted(server_conn):
    """A damaged file raises instead of being treated as empty and overwritten."""
    try:
        with open(accepted_path(server_conn), "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise ValueError(f"{accepted_path(server_conn)} is not a valid accepted list")
    return data


def update_accepted(server_conn, changes, only_missing=False):
    """Apply {scene_id: entry or None} under a lock, so open tabs don't undo each other."""
    path = accepted_path(server_conn)
    with open(path + ".lock", "w", encoding="utf-8") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        accepted = load_accepted(server_conn)
        for scene_id, entry in (changes or {}).items():
            scene_id = str(scene_id)
            if entry is None:
                accepted.pop(scene_id, None)
            elif not isinstance(entry, dict):
                raise ValueError("Accepted entries must be objects")
            elif not (only_missing and scene_id in accepted):
                accepted[scene_id] = {k: entry[k] for k in ("acceptedAt", "fileFingerprint") if k in entry}
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".sceneCompare_", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(accepted, f)
            os.replace(tmp, path)
        except BaseException:
            _remove_flag(tmp)
            raise
    return accepted


def is_accepted(accepted, scene):
    """Mirrors isAcceptedEntryValid in sceneCompare.js: changed files reopen the scene."""
    entry = accepted.get(str(scene["id"]))
    if not entry:
        return False
    saved = entry.get("fileFingerprint")
    current = "|".join(sorted(
        f"{f['id']}:{'' if f.get('size') is None else f['size']}" for f in scene.get("files") or []
    ))
    return not saved or not current or saved == current


# ---------------------------------------------------------------------------
# Whole queue
# ---------------------------------------------------------------------------
def fetch_queue(server_conn, gql_fn=gql_query, per_page=250):
    scenes, page = [], 1
    while True:
        found = gql_fn(
            server_conn,
            """
            query SceneCompareQueue($page: Int!, $per_page: Int!) {
              findScenes(
                scene_filter: { file_count: { value: 1, modifier: GREATER_THAN } }
                filter: { page: $page, per_page: $per_page, sort: "id", direction: DESC }
              ) {
                count
                scenes { id files { id path basename size } }
              }
            }
            """,
            {"page": page, "per_page": per_page},
        )["findScenes"]
        scenes.extend(found["scenes"])
        if not found["scenes"] or len(scenes) >= found["count"]:
            return list({str(s["id"]): s for s in scenes}.values())
        page += 1


def plan_steps(report, file_ids, full):
    """Checks left after hashing. Byte-identical copies are judged once."""
    ids = sorted(f for f in file_ids if f not in report["duplicates"] and f not in report["missing"])
    if len(ids) < 2 or any(f.get("same_file_as") for f in report["files"].values()):
        return []
    steps = [("quick", [fid]) for fid in ids]
    for pair in combinations(ids, 2):
        steps += [("align", list(pair)), ("audio", list(pair))]
    if full:
        steps += [("full", [fid]) for fid in ids]
    return steps


def analyze_queue(server_conn, full=False, gql_fn=gql_query, cache=None):
    """Stash task: analyze every scene still to review so verdicts are ready when it is opened."""
    try:
        os.nice(10)
    except OSError:
        pass
    cache = cache or AnalysisCache_for(PRIVATE_CACHE_DIR)
    cache.prune()
    windows = load_window_settings(server_conn, gql_fn)
    accepted = load_accepted(server_conn)
    # Everything is fetched up front because the session can expire during a long run.
    scenes = [s for s in fetch_queue(server_conn, gql_fn) if not is_accepted(accepted, s)]
    log_task("i", f"Analyzing {len(scenes)} scenes with multiple files")
    failed = 0
    for i, scene in enumerate(scenes):
        def run(check, files=None, offset=0.0, scene=scene):
            args = {"scene_id": scene["id"], "check": check, "file_ids": files, "offset_sec": offset}
            return analyze_scene(server_conn, args, gql_fn=lambda *_: {"findScene": scene},
                                 cache=cache, windows=windows)
        try:
            report = run("hash")
            steps = plan_steps(report, [str(f["id"]) for f in scene["files"]], full)
            for n, (check, files) in enumerate(steps):
                log_task("p", (i + n / len(steps)) / len(scenes))
                offset = 0.0
                if check == "audio":
                    align = (report["pairs"].get(":".join(files)) or {}).get("align") or {}
                    if align.get("confidence") in ("high", "medium") and not align.get("drift_or_cut_detected"):
                        offset = align.get("offset_sec") or 0.0
                report = run(check, files, offset)
        except Exception as exc:
            failed += 1
            log_task("w", f"Scene {scene['id']} skipped: {exc}")
        log_task("p", (i + 1) / len(scenes))
    log_task("i", f"Finished {len(scenes) - failed} of {len(scenes)} scenes")
    return {"scenes": len(scenes), "failed": failed}


def queue_status(server_conn, gql_fn=gql_query, cache=None):
    """Cached verdict per scene. Runs no media checks."""
    cache = cache or AnalysisCache_for(PRIVATE_CACHE_DIR)
    windows = load_window_settings(server_conn, gql_fn)
    out = {}
    for scene in fetch_queue(server_conn, gql_fn):
        try:
            files, pairs, _, _ = _load_cached_scene_report(scene["files"], cache, windows)
            rec = analyzer.recommend(files, pairs)
        except OSError:
            continue
        unique = [fid for fid in files if fid not in (rec.get("identical_copies") or {})]
        checked = rec["decision"] == "identical" or all(
            files[f].get("quick") or files[f].get("full") for f in unique
        ) and all(
            (pairs.get(f"{a}:{b}") or {}).get("audio") for a, b in combinations(sorted(unique), 2)
        )
        out[str(scene["id"])] = {
            "ready": bool(checked),
            "decision": rec["decision"],
            "keep": rec.get("preferred_file_id") or rec.get("smaller_file_id"),
        }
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
    if mode == "accepted":
        changes = args.get("changes")
        if changes:
            return update_accepted(server_conn, changes, bool(args.get("only_missing")))
        return load_accepted(server_conn)
    if mode == "analyze_queue":
        return analyze_queue(server_conn, str(args.get("full")).lower() == "true", gql_fn, cache)
    if mode == "queue_status":
        return queue_status(server_conn, gql_fn, cache)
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
        return {"scene_id": str(args.get("scene_id")), "fingerprints": fps, "missing": missing,
                "shared": shared_files(scene_files)}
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
