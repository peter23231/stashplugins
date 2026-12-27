"""Durable desktop queue. Jobs reference inventory rows, never worker-provided file paths."""

import json
import math
import secrets
import time
from pathlib import PurePosixPath

from scanner import MAX_SPANS, VERDICTS, VERSION, Stopped

LEASE = 90
ONLINE = 45
SCHEMA = """
CREATE TABLE IF NOT EXISTS desktops(root TEXT PRIMARY KEY, seen INTEGER, gpu INTEGER);
CREATE TABLE IF NOT EXISTS pending(path TEXT PRIMARY KEY, root TEXT, level TEXT,
                                   token TEXT UNIQUE, expires INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS available ON pending(root,expires);
"""


def current(db):
    return db.execute("SELECT root,level FROM pending LIMIT 1").fetchone()


def enqueue(db, root, mode, jobs, stop):
    if not db.execute("SELECT 1 FROM desktops WHERE root=?", (root,)).fetchone():
        raise ValueError("Unknown desktop mount")
    paths = [p for p, _ in jobs if PurePosixPath(p).is_relative_to(root)]
    with db:
        db.execute("BEGIN IMMEDIATE")
        if stop():
            raise Stopped()
        db.executemany(
            "INSERT INTO pending(path,root,level) VALUES(?,?,?)",
            ((p, root, mode) for p in paths),
        )
        update(
            db,
            total=len(paths),
            done=0,
            outside=len(jobs) - len(paths),
            message=f"Desktop · {mode}"
            if paths
            else "No new checks under this desktop mount",
        )
    return f"Queued {len(paths)} desktop checks"


def update(db, **values):
    db.executemany(
        "REPLACE INTO state VALUES(?,?)",
        [(k, json.dumps(v)) for k, v in values.items()],
    )


def describe(db, info):
    now = int(time.time())
    info["desktops"] = [
        dict(r)
        for r in db.execute(
            "SELECT root,gpu FROM desktops WHERE seen>=? ORDER BY root", (now - ONLINE,)
        )
    ]
    info["outdated"] = now - info.get("outdated", 0) < ONLINE
    job = current(db)
    if job:
        info["running"] = True
        info["desktop"] = job["root"]
        if not any(r["root"] == job["root"] for r in info["desktops"]):
            info["message"] = "Waiting for desktop to reconnect"
        info["active"] = db.execute(
            "SELECT count(*) FROM pending WHERE expires>?", (now,)
        ).fetchone()[0]


def stop_queue(db):
    with db:
        db.execute("BEGIN IMMEDIATE")
        if current(db):
            db.execute("DELETE FROM pending")
            update(db, message="Desktop stopped · run again to resume")


def number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def damage_json(result):
    damage = result.get("damage")
    if not damage or result["status"] not in ("broken", "glitchy"):
        return None
    if not isinstance(damage, dict):
        raise TypeError("Invalid damage report")
    spans = damage.get("spans")
    if (
        not number(damage.get("lost"))
        or type(damage.get("count")) is not int
        or not isinstance(spans, list)
        or not 0 < len(spans) <= MAX_SPANS
        or not all(
            isinstance(s, list) and len(s) == 2 and all(map(number, s)) for s in spans
        )
    ):
        raise ValueError("Invalid damage report")
    return json.dumps({k: damage[k] for k in ("lost", "count", "spans")})


def validate(result):
    status = result["status"]
    if status not in VERDICTS:
        raise ValueError("Invalid status")
    for key in ("at", "duration"):
        n = result.get(key)
        if n is not None and not number(n):
            raise ValueError("Invalid time")
    return status, str(result["detail"])[:500], result.get("at"), result.get("duration")


def store(db, path, level, result):
    status, detail, at, duration = validate(result)
    # Count only failures of the check itself, not of the desktop connection.
    failed = int(status == "unchecked" and bool(result.get("level")))
    db.execute(
        """UPDATE files SET
             ignored=CASE WHEN ?='broken' AND status<>'broken' THEN 0 ELSE ignored END,
             tries=CASE WHEN ?='unchecked' THEN tries+? ELSE 0 END,
             status=?,level=?,detail=?,at=?,duration=?,checked=?,damage=? WHERE path=?""",
        (
            status,
            status,
            failed,
            status,
            level,
            detail,
            at,
            duration,
            int(time.time()),
            damage_json(result),
            path,
        ),
    )


def operation(db, args, fingerprint):
    """Serialize claims, renewals and completion against cancellation and reassignment."""
    root = str(args["root"])
    if (
        not root.startswith("/")
        or ".." in PurePosixPath(root).parts
        or len(root) > 4096
    ):
        raise ValueError("Invalid desktop root")
    mode = args["mode"]
    now = int(time.time())
    if args.get("version") != VERSION:
        with db:
            update(db, outdated=now)
        raise ValueError(
            "Desktop worker and Stash plugin versions differ. Copy the current "
            "sceneHealth folder to the desktop and restart worker.py."
        )
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM desktops WHERE seen<?", (now - 86400,))
        db.execute(
            "REPLACE INTO desktops VALUES(?,?,?)",
            (root, now, int(bool(args.get("gpu")))),
        )
        select = "SELECT p.path,p.level,f.stamp FROM pending p JOIN files f ON p.path=f.path WHERE p.root=?"
        if mode == "claim":
            row = db.execute(
                select + " AND expires<=? ORDER BY expires LIMIT 1", (root, now)
            ).fetchone()
            if not row:
                return {"idle": True}
            token = secrets.token_hex(24)
            db.execute(
                "UPDATE pending SET token=?,expires=? WHERE path=?",
                (token, now + LEASE, row["path"]),
            )
            return {"token": token, **dict(row)}
        row = db.execute(
            select + " AND token=? AND expires>?", (root, args["token"], now)
        ).fetchone()
        if not row:
            return {"accepted": False}
        path = row["path"]
        if mode == "renew":
            db.execute("UPDATE pending SET expires=? WHERE path=?", (now + LEASE, path))
        elif mode == "finish":
            result = args["result"]
            if not row["stamp"] or fingerprint(path) != row["stamp"]:
                result = {
                    "status": "unchecked",
                    "detail": "File missing or changed on server",
                }
            store(db, path, row["level"], result)
            db.execute("DELETE FROM pending WHERE path=?", (path,))
            db.execute(
                "UPDATE state SET value=CAST(value AS INTEGER)+1 WHERE key='done'"
            )
            if not current(db):
                update(db, message=f"Desktop finished · {row['level']}")
        return {"accepted": True}
