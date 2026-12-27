"""Stash raw plugin. Only scan paths supplied by Stash, never paths from UI arguments."""

import concurrent.futures
import contextlib
import fcntl
import itertools
import json
import os
import re
import sqlite3
import sys
import urllib.request
from pathlib import Path

import dispatch
from scanner import LEVELS, VERDICTS, VERSION, Stopped, check

MAX_TRIES = 3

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
    if db.execute("PRAGMA user_version").fetchone()[0] < VERSION:
        migrate(db)
    db.executescript(dispatch.SCHEMA)
    return db


def migrate(db):
    """Keep passed Deep and Quick checks. Everything else needs the new scanner."""
    with db:
        db.execute("BEGIN IMMEDIATE")
        before = db.execute("PRAGMA user_version").fetchone()[0]
        if before == 2:
            # 0.0.7 flagged healthy HEVC and H.264 files in Smart scans.
            db.execute(
                """UPDATE files SET status='unchecked',level=NULL,at=NULL,damage=NULL,
                     detail='Needs a new check. 0.0.7 could flag healthy files.'
                   WHERE status IN ('broken','glitchy') AND level='smart'"""
            )
            db.execute(f"PRAGMA user_version={VERSION}")
        if before >= 2:
            return
        if db.execute("SELECT 1 FROM files LIMIT 1").fetchone():
            with (
                contextlib.closing(sqlite3.connect(DATA / "health.sqlite")) as source,
                contextlib.closing(
                    sqlite3.connect(DATA / "health-before-0.0.7.sqlite")
                ) as backup,
            ):
                source.backup(backup)
        have = {r["name"] for r in db.execute("PRAGMA table_info(files)")}
        for name, kind in (
            ("damage", "TEXT"),
            ("ignored", "INTEGER NOT NULL DEFAULT 0"),
            ("tries", "INTEGER NOT NULL DEFAULT 0"),
        ):
            if name not in have:
                db.execute(f"ALTER TABLE files ADD COLUMN {name} {kind}")
        db.execute("CREATE INDEX IF NOT EXISTS scenes ON files(scene)")
        db.execute(
            "UPDATE files SET status='fine' WHERE status='healthy' AND level IN ('quick','deep')"
        )
        db.execute(
            """UPDATE files SET detail='Needs a new check. Before 0.0.7 this was '
                 || CASE status WHEN 'healthy' THEN 'healthy.' ELSE status || ' · '
                 || coalesce(detail,'') END,
                 status='unchecked',level=NULL,at=NULL
               WHERE status IN ('healthy','corrupted','suspicious')"""
        )
        db.execute(f"PRAGMA user_version={VERSION}")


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


def matching(args):
    """Rows for the chosen verdict and search text. Ignored files stay apart."""
    status = args.get("status")
    where = " WHERE instr(lower(path), lower(?)) AND ignored=?"
    params = [str(args.get("search") or ""), int(status == "ignored")]
    if status and status != "ignored":
        where += " AND status=?"
        params.append(status)
    return where, params


def public_row(row):
    data = dict(row)
    data.pop("playback", None)
    if data["damage"]:
        data["damage"] = json.loads(data["damage"])
    return data


def scan(db, query, args, stop, gpu=False):
    mode = args["mode"]
    category = ""
    if mode == "category":
        category = args.get("category")
        mode = args.get("level")
        if category not in (*VERDICTS, "ignored") or mode not in LEVELS:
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
        for r in db.execute("SELECT path,stamp,status,level,ignored,tries FROM files")
    }
    # Snapshot the status before any results change. Never prune unrelated
    # inventory rows when a scan is restricted to a category.
    if category:
        files = {
            p: ids
            for p, ids in files.items()
            if p in old
            and category == ("ignored" if old[p]["ignored"] else old[p]["status"])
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
            and prev["level"]
            and (prev["status"] != "unchecked" or prev["tries"] >= MAX_TRIES)
            and LEVELS.index(prev["level"]) >= LEVELS.index(mode)
        )
        if category:
            jobs.append((path, stamp))
        elif args.get("flagged"):
            # Retry findings without downgrading deeper checks or scanning
            # the healthy library when a deeper level is selected.
            if (
                same
                and prev["status"] in ("broken", "glitchy")
                and not prev["ignored"]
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
                        at=NULL,duration=NULL,checked=NULL,damage=NULL,ignored=0,tries=0 WHERE path=?""",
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
        # Refill each slot as it frees up, so one slow file holds up no others.
        waiting = iter(jobs)
        active = {}
        while True:
            if stop():
                raise Stopped()
            for job in itertools.islice(waiting, workers - len(active)):
                active[pool.submit(work, job)] = job
            if not active:
                break
            for future in concurrent.futures.wait(
                active, return_when=concurrent.futures.FIRST_COMPLETED
            ).done:
                path, _ = active.pop(future)
                with db:
                    dispatch.store(db, path, mode, future.result())
                done += 1
                state(db, done=done)
    state(db, message=f"Finished · {mode}")
    return f"Checked {done} files, reused {len(files) - done}"


def report(db, args):
    info = {r[0]: json.loads(r[1]) for r in db.execute("SELECT * FROM state")}
    with (DATA / "scan.lock").open("a") as handle:
        info["running"] = locked(handle)
    dispatch.describe(db, info)
    verdict = "CASE WHEN ignored THEN 'ignored' ELSE status END"
    counts = dict(db.execute(f"SELECT {verdict},count(*) FROM files GROUP BY 1"))
    # Scope counts cover all pages, regardless of the text search.
    root = str(args.get("desktop") or "").rstrip("/") + "/"
    levels = {}
    for status, level, count in db.execute(
        f"SELECT {verdict},level,count(*) FROM files WHERE substr(path,1,length(?))=? GROUP BY 1,2",
        (root, root),
    ):
        levels.setdefault(status, {})[level or "none"] = count
    where, params = matching(args)
    total = db.execute("SELECT count(*) FROM files" + where, params).fetchone()[0]
    # Files that do not open at all come first, then the most damaged.
    rows = db.execute(
        """SELECT *,(SELECT o.path FROM files o WHERE o.scene=files.scene
             AND o.path<>files.path AND o.status='fine' AND o.level<>'quick' LIMIT 1) AS good
           FROM files"""
        + where
        + """ ORDER BY CASE status WHEN 'broken' THEN 0 WHEN 'glitchy' THEN 1
             WHEN 'unchecked' THEN 2 ELSE 3 END,
             coalesce(json_extract(damage,'$.lost'),1e9) DESC, path LIMIT 50 OFFSET ?""",
        params + [max(0, int(args.get("offset", 0)))],
    )
    return {
        "info": info,
        "counts": counts,
        "levels": levels,
        "total": total,
        "rows": [dict(public_row(r), stuck=r["tries"] >= MAX_TRIES) for r in rows],
    }


def select(db, args):
    """Every matching file, for bulk actions beyond the visible page."""
    where, params = matching(args)
    rows = db.execute("SELECT path,scene FROM files" + where, params)
    return {"files": [dict(r) for r in rows]}


def ignore(db, args):
    value = int(bool(args.get("value", True)))
    with db:
        db.executemany(
            "UPDATE files SET ignored=? WHERE path=?",
            [(value, str(p)) for p in args["paths"]],
        )
    return {"ok": True}


def handle(payload, *, query=None, gpu=False):
    args = payload["args"]
    mode = args["mode"]
    cancel = DATA / "stop"
    with contextlib.closing(connect()) as db:
        if mode == "report":
            return report(db, args)
        if mode == "select":
            return select(db, args)
        if mode == "ignore":
            return ignore(db, args)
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
