"""Durable desktop queue. Jobs reference inventory rows, never worker-provided file paths."""

import json
import math
import secrets
import time
from pathlib import PurePosixPath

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
            from scanner import Stopped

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


def playback_json(result):
    evidence = result.get("playback")
    if not evidence or result["status"] not in ("corrupted", "suspicious"):
        return None
    if not isinstance(evidence, dict) or evidence.get("impact") not in (
        "minor",
        "degraded",
        "severe",
        "unknown",
    ):
        raise ValueError("Invalid playback rating")
    samples = evidence.get("samples", [])
    if not isinstance(samples, list) or len(samples) > 5:
        raise ValueError("Invalid recovery samples")
    for sample in samples:
        if (
            not isinstance(sample, dict)
            or type(sample.get("ok")) is not bool
            or type(sample.get("at")) not in (int, float)
        ):
            raise ValueError("Invalid recovery sample")
    times = [evidence.get("continuous"), evidence.get("seek")] + [
        s["at"] for s in samples
    ]
    if any(
        t is not None and (type(t) not in (int, float) or not math.isfinite(t) or t < 0)
        for t in times
    ):
        raise ValueError("Invalid playback time")
    encoded = json.dumps(evidence, allow_nan=False)
    if len(encoded) > 2048:
        raise ValueError("Playback evidence too large")
    return encoded


def validate(result):
    status = result["status"]
    if status not in ("corrupted", "suspicious", "healthy", "unchecked"):
        raise ValueError("Invalid status")
    for key in ("at", "duration"):
        n = result.get(key)
        if n is not None and (
            type(n) not in (int, float) or not math.isfinite(n) or n < 0
        ):
            raise ValueError("Invalid time")
    return status, str(result["detail"])[:500], result.get("at"), result.get("duration")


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
            status, detail, at, duration = validate(args["result"])
            if not row["stamp"] or fingerprint(path) != row["stamp"]:
                status, detail, at, duration = (
                    "unchecked",
                    "File missing or changed on server",
                    None,
                    None,
                )
            db.execute(
                """UPDATE files SET status=?,level=?,detail=?,at=?,duration=?,checked=?,playback=?
                       WHERE path=?""",
                (
                    status,
                    row["level"],
                    detail,
                    at,
                    duration,
                    now,
                    playback_json(args["result"]) if status != "unchecked" else None,
                    path,
                ),
            )
            db.execute("DELETE FROM pending WHERE path=?", (path,))
            db.execute(
                "UPDATE state SET value=CAST(value AS INTEGER)+1 WHERE key='done'"
            )
            if not current(db):
                update(db, message=f"Desktop finished · {row['level']}")
        return {"accepted": True}
