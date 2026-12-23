"""Stash raw plugin. Only scan paths supplied by Stash, never paths from UI arguments."""

import concurrent.futures
import contextlib
import fcntl
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path

import dispatch
from scanner import LEVELS, Stopped, check

DATA = Path(
    os.environ.get("SCENE_HEALTH_DATA")
    or Path(__file__).resolve().parents[1] / ".sceneHealth-data"
)
CONFIG = """{ configuration { plugins(include:["sceneHealth"])
 general { stashes {path excludeVideo} videoExtensions excludes } } }"""
SCENES = """query($page:Int!){findScenes(filter:{page:$page,per_page:200,sort:"id",direction:ASC}){
 count scenes{id files{id path}}}}"""


def client(conn):
    host = conn.get("Host") or "127.0.0.1"
    if host in ("0.0.0.0", "::", "[::]"):
        host = "127.0.0.1"
    url = f"{conn.get('Scheme') or 'http'}://{host}:{conn.get('Port') or 9999}/graphql"
    headers = {"Content-Type": "application/json"}
    cookie = conn.get("SessionCookie") or {}
    if cookie.get("Value"):
        headers["Cookie"] = f"{cookie['Name']}={cookie['Value']}"
    elif os.getenv("STASH_API_KEY"):
        headers["ApiKey"] = os.environ["STASH_API_KEY"]

    def query(q, **variables):
        body = json.dumps({"query": q, "variables": variables}).encode()
        with urllib.request.urlopen(
            urllib.request.Request(url, body, headers), timeout=60
        ) as response:
            result = json.load(response)
        if result.get("errors"):
            raise RuntimeError(result["errors"][0]["message"])
        return result["data"]

    return query


def connect():
    DATA.mkdir(mode=0o700, exist_ok=True, parents=True)
    db = sqlite3.connect(DATA / "health.sqlite", timeout=20)
    db.row_factory = sqlite3.Row
    db.executescript("""
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, scene TEXT, fid TEXT, stamp TEXT,
        status TEXT DEFAULT 'unchecked', level TEXT, detail TEXT, at REAL, duration REAL, checked INTEGER);
      CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT);
    """)
    if not any(r["name"] == "playback" for r in db.execute("PRAGMA table_info(files)")):
        with db:
            db.execute("BEGIN IMMEDIATE")
            if not any(
                r["name"] == "playback" for r in db.execute("PRAGMA table_info(files)")
            ):
                db.execute("ALTER TABLE files ADD COLUMN playback TEXT")
    db.executescript(dispatch.SCHEMA)
    return db


def state(db, **values):
    with db:
        dispatch.update(db, **values)


def locked(handle):
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True


def inventory(query, general, discover, scene, stop):
    files = {}
    page = 1
    while True:
        if stop():
            raise Stopped()
        if scene:
            item = query(
                "query($id:ID!){findScene(id:$id){id files{id path}}}", id=scene
            )["findScene"]
            scenes = [item] if item else []
        else:
            result = query(SCENES, page=page)["findScenes"]
            scenes = result["scenes"]
        for item in scenes:
            for file in item["files"]:
                files[file["path"]] = (str(item["id"]), str(file["id"]))
        if scene or page * 200 >= result["count"]:
            break
        if not scenes:
            raise RuntimeError("Stash returned an incomplete inventory")
        page += 1
    if discover and not scene:
        extensions = {"." + e.lower().lstrip(".") for e in general["videoExtensions"]}
        excludes = [re.compile(e) for e in general["excludes"] if e]

        def fail(error):
            raise error

        for root in general["stashes"]:
            if root["excludeVideo"]:
                continue
            for folder, dirs, names in os.walk(root["path"], onerror=fail):
                if stop():
                    raise Stopped()

                def allowed(name, folder=folder):
                    path = os.path.join(folder, name)
                    return not os.path.islink(path) and not any(
                        x.search(path) for x in excludes
                    )

                dirs[:] = [d for d in dirs if allowed(d)]
                for name in names:
                    if os.path.splitext(name)[1].lower() in extensions and allowed(
                        name
                    ):
                        path = os.path.join(folder, name)
                        if os.path.isfile(path):
                            files.setdefault(path, (None, None))
    return files


def fingerprint(path):
    try:
        s = os.stat(path)
        return f"{s.st_size}:{s.st_mtime_ns}:{s.st_ino}"
    except OSError:
        return None


IMPACTS = ("severe", "degraded", "minor")
IMPACT_SQL = "json_extract(playback,'$.impact')"


def public_row(row):
    data = dict(row)
    if data["playback"]:
        data["playback"] = json.loads(data["playback"])
    return data


def scan(db, query, args, stop, gpu=False):
    mode = args["mode"]
    category = ""
    if mode == "category":
        category = args.get("category")
        mode = args.get("level")
        if (
            category
            not in (*IMPACTS, "corrupted", "suspicious", "healthy", "unchecked")
            or mode not in LEVELS
        ):
            raise ValueError("Invalid scan category or level")
    config = query(CONFIG)["configuration"]
    settings = (config["plugins"] or {}).get("sceneHealth") or {}
    scene = None
    if mode == "import":
        if not settings.get("onImport"):
            return
        scene = str(args["hookContext"]["id"])
        mode = "smart"
    workers = max(1, min(4, int(settings.get("workers") or 1)))
    threads = max(1, min(16, int(settings.get("threads") or 2)))
    state(
        db,
        message="Building inventory",
        category=category,
        done=0,
        total=0,
        cached=0,
        outside=0,
    )
    files = inventory(query, config["general"], settings.get("discover"), scene, stop)
    old = {
        r["path"]: r
        for r in db.execute(
            f"SELECT path,stamp,status,level,{IMPACT_SQL} AS impact FROM files"
        )
    }
    # Snapshot the status before any results change. Never prune unrelated
    # inventory rows when a scan is restricted to a category.
    if category:
        files = {
            p: ids
            for p, ids in files.items()
            if p in old and category in (old[p]["status"], old[p]["impact"])
        }
    jobs = []
    rows = []
    for path, (sid, fid) in files.items():
        if stop():
            raise Stopped()
        stamp = fingerprint(path)
        prev = old.get(path)
        same = prev and stamp and stamp == prev["stamp"]
        cached = (
            same
            and prev["status"] != "unchecked"
            and LEVELS.index(prev["level"]) >= LEVELS.index(mode)
        )
        if category:
            jobs.append((path, stamp))
        elif args.get("flagged"):
            # Retry findings without downgrading deeper checks or scanning
            # the healthy library when a deeper level is selected.
            if (
                same
                and prev["status"] in ("corrupted", "suspicious")
                and LEVELS.index(prev["level"]) <= LEVELS.index(mode)
            ):
                jobs.append((path, stamp))
        elif not cached or args.get("force"):
            jobs.append((path, stamp))
        rows.append((path, sid, fid, stamp))
    with db:
        if not scene and not category:
            db.executemany(
                "DELETE FROM files WHERE path=?",
                [(p,) for p in old.keys() - files.keys()],
            )
        db.executemany(
            """INSERT INTO files(path,scene,fid,stamp) VALUES(?,?,?,?)
          ON CONFLICT(path) DO UPDATE SET scene=excluded.scene,fid=excluded.fid""",
            rows,
        )
        db.executemany(
            """UPDATE files SET stamp=?,status='unchecked',level=NULL,detail=NULL,
                        at=NULL,duration=NULL,checked=NULL,playback=NULL WHERE path=?""",
            [
                (stamp, p)
                for p, _, _, stamp in rows
                if not stamp or not old.get(p) or stamp != old[p]["stamp"]
            ],
        )
    state(
        db, message=f"Scanning · {mode}", total=len(jobs), cached=len(files) - len(jobs)
    )

    if args.get("desktop") and not scene:
        return dispatch.enqueue(db, args["desktop"], mode, jobs, stop)

    def work(job):
        path, stamp = job
        if stop():
            raise Stopped()
        try:
            result = check(path, mode, threads, stop, gpu=gpu)
            if stamp != fingerprint(path):
                return {"status": "unchecked", "detail": "Changed during scan"}
            return result
        except Stopped:
            raise
        except Exception as exc:  # noqa: BLE001 - keep other files running
            return {"status": "unchecked", "detail": str(exc)}

    done = 0
    with concurrent.futures.ThreadPoolExecutor(workers) as pool:
        for i in range(0, len(jobs), workers):
            if stop():
                raise Stopped()
            batch = jobs[i : i + workers]
            for (path, stamp), r in zip(batch, pool.map(work, batch)):
                with db:
                    db.execute(
                        """UPDATE files SET status=?, level=?, detail=?, at=?, duration=?, checked=?, playback=?
                               WHERE path=? AND stamp IS ?""",
                        (
                            r["status"],
                            mode,
                            r["detail"],
                            r.get("at"),
                            r.get("duration"),
                            int(time.time()),
                            dispatch.playback_json(r),
                            path,
                            stamp,
                        ),
                    )
                done += 1
                state(db, done=done)
    state(db, message=f"Finished · {mode}")
    return f"Checked {done} files, reused {len(files) - done}"


def report(db, args):
    info = {r[0]: json.loads(r[1]) for r in db.execute("SELECT * FROM state")}
    with (DATA / "scan.lock").open("a") as handle:
        info["running"] = locked(handle)
    dispatch.describe(db, info)
    counts = dict(db.execute("SELECT status,count(*) FROM files GROUP BY status"))
    # Scope counts cover all pages, regardless of the text search.
    root = str(args.get("desktop") or "").rstrip("/") + "/"
    levels = {}
    for status, level, count in db.execute(
        "SELECT status,level,count(*) FROM files WHERE substr(path,1,length(?))=? GROUP BY status,level",
        (root, root),
    ):
        levels.setdefault(status, {})[level or "none"] = count
    impacts = {}
    for impact, level, count in db.execute(
        f"SELECT {IMPACT_SQL},level,count(*) FROM files WHERE playback IS NOT NULL GROUP BY 1,2"
    ):
        if impact in IMPACTS:
            impacts[impact] = impacts.get(impact, 0) + count
    for impact, level, count in db.execute(
        f"SELECT {IMPACT_SQL},level,count(*) FROM files WHERE playback IS NOT NULL AND substr(path,1,length(?))=? GROUP BY 1,2",
        (root, root),
    ):
        if impact in IMPACTS:
            levels.setdefault(impact, {})[level] = count
    where = " WHERE instr(lower(path), lower(?))"
    params = [str(args.get("search") or "")]
    if args.get("status"):
        where += (
            f" AND {IMPACT_SQL}=?" if args["status"] in IMPACTS else " AND status=?"
        )
        params.append(args["status"])
    total = db.execute("SELECT count(*) FROM files" + where, params).fetchone()[0]
    rows = db.execute(
        "SELECT * FROM files"
        + where
        + f""" ORDER BY CASE {IMPACT_SQL} WHEN 'severe' THEN 0 WHEN 'degraded' THEN 1
        WHEN 'minor' THEN 3 ELSE 2 END, CASE status WHEN 'corrupted' THEN 0
        WHEN 'suspicious' THEN 1 WHEN 'unchecked' THEN 2 ELSE 3 END, path LIMIT 50 OFFSET ?""",
        params + [max(0, int(args.get("offset", 0)))],
    )
    return {
        "info": info,
        "counts": counts,
        "levels": levels,
        "impacts": impacts,
        "total": total,
        "rows": [public_row(r) for r in rows],
    }


def handle(payload, *, query=None, gpu=False):
    args = payload["args"]
    mode = args["mode"]
    cancel = DATA / "stop"
    with contextlib.closing(connect()) as db:
        if mode == "report":
            return report(db, args)
        if mode in ("claim", "renew", "finish"):
            return dispatch.operation(db, args, fingerprint)
        if mode == "stop":
            cancel.touch()
            dispatch.stop_queue(db)
            return "Stopping"
        if mode not in (*LEVELS, "import", "category"):
            raise ValueError("Unknown action")
        with (DATA / "scan.lock").open("a") as handle:
            if locked(handle) or dispatch.current(db):
                return "Scan already active"
            cancel.unlink(missing_ok=True)
            try:
                return (
                    scan(
                        db,
                        query or client(payload["server_connection"]),
                        args,
                        cancel.exists,
                        gpu,
                    )
                    or "Skipped"
                )
            except Stopped:
                state(db, message="Stopped · run again to resume")
                return "Stopped"
            except Exception as exc:
                state(db, message=f"Failed · {exc}")
                raise


if __name__ == "__main__":
    try:
        print(json.dumps({"output": handle(json.load(sys.stdin))}))
    except Exception as exc:  # noqa: BLE001 - raw plugin error boundary
        print(json.dumps({"error": str(exc)}))
