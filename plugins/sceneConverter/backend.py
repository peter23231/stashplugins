"""Stash raw plugin. Converts one file per task, so Stash can import it in between.

Stash runs queued jobs one after another. A task therefore cannot wait for a scan it
started. Each run converts one file, queues a scan of the result and queues itself again
to merge the imported file and continue."""

import contextlib
import fcntl
import json
import os
import re
import shutil
import sqlite3
import ssl
import sys
import time
import unicodedata
import urllib.request
from pathlib import Path

import convert
from convert import Failed, Stopped

PLUGIN = "sceneConverter"
TASK = "Scene Converter"
DATA = Path(
    os.environ.get("SCENE_CONVERTER_DATA")
    or Path(__file__).resolve().parents[1] / ".sceneConverter-data"
)
MAX_SCANS = 3
FILE = """id path size duration format video_codec audio_codec
 zip_file_id fingerprints{type value}"""
SCENES = f"""query($page:Int!){{findScenes(filter:{{page:$page,per_page:500,sort:"id",direction:ASC}}){{
 count scenes{{id title files{{{FILE}}}}}}}}}"""
SCENE = f"query($id:ID!){{findScene(id:$id){{id title files{{{FILE}}}}}}}"
CONFIG = """{configuration{plugins(include:["sceneConverter"])
 general{generatedPath videoFileNamingAlgorithm}} systemStatus{ffmpegPath ffprobePath}}"""


class Client:
    def __init__(self, conn):
        host = conn.get("Host") or "127.0.0.1"
        if host in ("0.0.0.0", "::", "[::]"):
            host = "127.0.0.1"
        scheme = conn.get("Scheme") or "http"
        self.url = f"{scheme}://{host}:{conn.get('Port') or 9999}/graphql"
        self.context = None
        if scheme == "https" and host in ("127.0.0.1", "localhost"):
            # A certificate for the public name never matches the loopback address.
            self.context = ssl._create_unverified_context()
        self.cookie = conn.get("SessionCookie") or {}
        self.used = 0

    def __call__(self, query, **variables):
        headers = {"Content-Type": "application/json"}
        if self.cookie.get("Value"):
            headers["Cookie"] = f"{self.cookie['Name']}={self.cookie['Value']}"
        elif os.getenv("STASH_API_KEY"):
            headers["ApiKey"] = os.environ["STASH_API_KEY"]
        body = json.dumps({"query": query, "variables": variables}).encode()
        request = urllib.request.Request(self.url, body, headers)
        with urllib.request.urlopen(
            request, timeout=120, context=self.context
        ) as response:
            for value in response.headers.get_all("Set-Cookie") or []:
                name, _, rest = value.partition("=")
                if name == self.cookie.get("Name") and rest.split(";")[0]:
                    self.cookie["Value"] = rest.split(";")[0]
            result = json.load(response)
        self.used = time.monotonic()
        if result.get("errors"):
            raise RuntimeError(result["errors"][0]["message"])
        return result["data"]

    def stay_signed_in(self):
        """The session ends after an hour by default, conversions can take longer."""
        if time.monotonic() - self.used > 60:
            self.used = time.monotonic()
            with contextlib.suppress(OSError, ValueError, RuntimeError):
                self("{version{version}}")


def connect():
    DATA.mkdir(mode=0o700, exist_ok=True, parents=True)
    db = sqlite3.connect(DATA / "queue.sqlite", timeout=20)
    db.row_factory = sqlite3.Row
    db.execute(
        """CREATE TABLE IF NOT EXISTS jobs(
             scene TEXT PRIMARY KEY, title TEXT, path TEXT, temp TEXT, output TEXT,
             state TEXT NOT NULL DEFAULT 'queued', note TEXT, progress REAL,
             scans INTEGER NOT NULL DEFAULT 0, size INTEGER, new_size INTEGER, changed REAL,
             copy_only INTEGER NOT NULL DEFAULT 0)"""
    )
    if not any(r["name"] == "copy_only" for r in db.execute("PRAGMA table_info(jobs)")):
        with contextlib.suppress(
            sqlite3.OperationalError
        ):  # another process was faster
            db.execute(
                "ALTER TABLE jobs ADD COLUMN copy_only INTEGER NOT NULL DEFAULT 0"
            )
    return db


def save(db, scene, **values):
    values["changed"] = time.time()
    names = ",".join(f"{k}=?" for k in values)
    with db:
        db.execute(f"UPDATE jobs SET {names} WHERE scene=?", (*values.values(), scene))


def rows(db, state):
    return db.execute(
        "SELECT * FROM jobs WHERE state=? ORDER BY rowid", (state,)
    ).fetchall()


def log(level, message):
    print(f"\x01{level}\x02{message}", file=sys.stderr, flush=True)


def settings_of(config):
    raw = (config["configuration"]["plugins"] or {}).get(PLUGIN) or {}
    crf = raw.get("crf")
    preset = str(raw.get("preset") or "").strip().lower()
    return {
        "hevc": bool(raw.get("hevc")),
        "crf": max(14, min(28, int(crf))) if crf else 20,
        "preset": preset if preset in convert.PRESETS else "medium",
    }


def same_path(a, b):
    return unicodedata.normalize("NFC", a) == unicodedata.normalize("NFC", b)


def candidate(scene, hevc):
    """The primary file, if nothing in this scene plays in a browser."""
    files = scene["files"]
    if not files or any(convert.playable(f, hevc) for f in files):
        return None
    return None if files[0]["zip_file_id"] else files[0]


def title(scene):
    return scene["title"] or os.path.basename(scene["files"][0]["path"])


def candidates(query, hevc):
    page = 1
    while True:
        result = query(SCENES, page=page)["findScenes"]
        for scene in result["scenes"]:
            file = candidate(scene, hevc)
            if file:
                yield scene, file
        if page * 500 >= result["count"] or not result["scenes"]:
            return
        page += 1


def kind(file):
    return "|".join(file[k].lower() for k in ("format", "video_codec", "audio_codec"))


def overview(db, query):
    """Unplayable videos grouped by format, without those already handled here."""
    hevc = settings_of(query(CONFIG))["hevc"]
    busy = {
        r[0]
        for r in db.execute(
            "SELECT scene FROM jobs WHERE state IN ('queued','converting','converted')"
        )
    }
    groups = {}
    for scene, file in candidates(query, hevc):
        if str(scene["id"]) in busy:
            continue
        group = groups.setdefault(
            kind(file),
            {
                "key": kind(file),
                "format": file["format"],
                "video": file["video_codec"],
                "audio": file["audio_codec"],
                "lossless": convert.lossless(file, hevc),
                "size": 0,
                "duration": 0,
                "scenes": [],
            },
        )
        group["size"] += file["size"]
        group["duration"] += file["duration"]
        group["scenes"].append(
            {"id": str(scene["id"]), "title": title(scene), "size": file["size"]}
        )
    return {"groups": sorted(groups.values(), key=lambda g: -len(g["scenes"]))}


def add(db, query, args):
    """Queue scenes by ID. What gets converted is always looked up in Stash."""
    hevc = settings_of(query(CONFIG))["hevc"]
    wanted = [str(i) for i in args.get("scenes") or []]
    if len(wanted) == 1:
        scene = query(SCENE, id=wanted[0])["findScene"]
        file = scene and candidate(scene, hevc)
        found = [(scene, file)] if file else []
    else:
        chosen = set(wanted)
        found = [x for x in candidates(query, hevc) if str(x[0]["id"]) in chosen]
    copy_only = bool(args.get("copy_only"))
    count = enqueue(db, found, ("done", "failed"), copy_only)
    if count:
        start(query)
    return {"added": count}


def enqueue(db, found, again, copy_only):
    """Queue new scenes, and known ones if their last state is listed in again.

    With copy_only, a video that turns out to need re-encoding is skipped."""
    count = 0
    marks = ",".join("?" * len(again))
    with db:
        for scene, file in found:
            count += db.execute(
                f"""INSERT INTO jobs(scene,title,path,size,changed,copy_only) VALUES(?,?,?,?,?,?)
                   ON CONFLICT(scene) DO UPDATE SET title=excluded.title,path=excluded.path,
                     size=excluded.size,changed=excluded.changed,state='queued',note=NULL,
                     temp=NULL,output=NULL,progress=NULL,scans=0,new_size=NULL,
                     copy_only=excluded.copy_only
                   WHERE state IN ({marks})
                     OR copy_only AND NOT excluded.copy_only AND state IN ('queued','failed')""",
                (
                    str(scene["id"]),
                    title(scene),
                    file["path"],
                    file["size"],
                    time.time(),
                    int(copy_only),
                    *again,
                ),
            ).rowcount
    return count


def find(query):
    """List every unplayable video in the Stash log. Changes nothing."""
    hevc = settings_of(query(CONFIG))["hevc"]
    found = list(candidates(query, hevc))
    kinds = {}
    for scene, file in sorted(found, key=lambda x: (kind(x[1]), x[1]["path"])):
        name = kind(file).rstrip("|").replace("|", " / ")
        kinds.setdefault(name, []).append(file["size"])
        log("i", f"Scene {scene['id']} · {name} · {file['path']}")
    for name, sizes in sorted(kinds.items(), key=lambda x: -len(x[1])):
        log("i", f"{name}: {len(sizes)} scenes, {sum(sizes) / 1e9:.1f} GB")
    total = sum(file["size"] for _, file in found)
    text = f"Found {len(found)} incompatible videos, {total / 1e9:.1f} GB"
    log("i", text + ". Nothing was changed.")
    return text


def convert_all(db, query, copy_only):
    """Queue everything unplayable. Failed videos wait for Retry on the page."""
    hevc = settings_of(query(CONFIG))["hevc"]
    found = candidates(query, hevc)
    if copy_only:
        found = (x for x in found if convert.lossless(x[1], hevc))
    count = enqueue(db, found, ("done",), copy_only)
    log("i", f"Queued {count} incompatible videos")


def start(query):
    (DATA / "stop").unlink(missing_ok=True)
    chain(query)


def chain(query):
    query(
        """mutation($id:ID!,$name:String,$args:Map){
             runPluginTask(plugin_id:$id,description:$name,args_map:$args)}""",
        id=PLUGIN,
        name=TASK,
        args={"mode": "next"},
    )


def retry(db, query, scene):
    row = db.execute(
        "SELECT * FROM jobs WHERE scene=? AND state='failed'", (scene,)
    ).fetchone()
    if row:
        ready = row["output"] and os.path.isfile(row["output"])
        save(
            db,
            scene,
            state="converted" if ready else "queued",
            output=row["output"] if ready else None,
            note=None,
            scans=0,
            copy_only=0,
        )
        start(query)
    return {"ok": bool(row)}


def report(db, query, args):
    with (DATA / "lock").open("a") as handle:
        running = locked(handle)
    if not running:
        jobs = query("{jobQueue{description status}}")["jobQueue"] or []
        running = any(
            j["description"].endswith(TASK) and j["status"] in ("READY", "RUNNING")
            for j in jobs
        )
    if args.get("scene"):
        where, values = "WHERE scene=?", (str(args["scene"]),)
    else:
        where, values = "", ()
    recent = db.execute(
        f"""SELECT scene,title,path,output,state,note,progress,size,new_size FROM jobs {where}
            ORDER BY CASE state WHEN 'converting' THEN 0 WHEN 'converted' THEN 1
              WHEN 'failed' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END, changed DESC LIMIT 100""",
        values,
    )
    return {
        "running": running,
        "stopping": running and (DATA / "stop").exists(),
        "jobs": [dict(r) for r in recent],
        "counts": dict(db.execute("SELECT state,count(*) FROM jobs GROUP BY state")),
    }


def locked(handle):
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True


def free_name(source):
    """Same name as the original, so Stash keeps matching funscripts and captions."""
    source = Path(source)
    names = [f"{source.stem}.mp4", f"{source.stem}.playable.mp4"]
    names += [f"{source.stem}.playable {n}.mp4" for n in range(2, 100)]
    for name in names:
        if not os.path.lexists(source.with_name(name)):
            return str(source.with_name(name))
    raise Failed("No free file name next to the original.")


def recover(db):
    """Clean up after a run that was killed. Only ever touches this plugin's temp file."""
    for row in rows(db, "converting"):
        if row["temp"] and os.path.lexists(row["temp"]):
            os.unlink(row["temp"])
        elif row["output"] and os.path.isfile(row["output"]):
            save(db, row["scene"], state="converted", progress=None)
            continue
        save(db, row["scene"], state="queued", temp=None, output=None, progress=None)


def produce(db, query, row, config, stop):
    scene, source = row["scene"], row["path"]
    if not os.path.isfile(source):
        raise Failed("The original file was not found: " + source)
    status = config["systemStatus"]
    tools = [
        status.get(f"{name}Path") or shutil.which(name)
        for name in ("ffmpeg", "ffprobe")
    ]
    if not all(tools):
        raise Failed("ffmpeg or ffprobe was not found.")
    before = os.stat(source)
    # Not a video extension, so a library scan ignores the unfinished file.
    temp = str(Path(source).with_name(f".scene-{scene}.converting"))
    save(db, scene, state="converting", temp=temp, output=None, note=None, progress=0)
    settings = {**settings_of(config), "copy_only": row["copy_only"]}
    duration = convert.length(convert.probe(tools[1], source))
    saved = 0

    def tick(position):
        nonlocal saved
        if stop():
            raise Stopped()
        query.stay_signed_in()
        if position and duration and time.monotonic() - saved > 2:
            saved = time.monotonic()
            done = min(1, position / duration)
            save(db, scene, progress=done)
            log("p", f"{done:.4f}")

    try:
        notes = convert.make(tools, source, temp, settings, tick)
        after = os.stat(source)
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise Failed("The original changed during the conversion.")
        with contextlib.suppress(OSError):
            shutil.copystat(source, temp)
        with contextlib.suppress(OSError):
            os.chown(temp, before.st_uid, before.st_gid)
        size = os.path.getsize(temp)
        output = free_name(source)
        save(db, scene, output=output, new_size=size, note=" · ".join(notes))
        os.rename(temp, output)
    except OSError as exc:
        raise Failed(f"File error: {exc}") from exc
    finally:
        with contextlib.suppress(OSError):
            os.unlink(temp)
    save(db, scene, state="converted", scans=0, progress=None, temp=None)


def generated(scene, config):
    """Which previews the scene has now. They belong to the file, not the scene."""
    general = config["configuration"]["general"]
    root = Path(general["generatedPath"])
    prints = {p["type"]: p["value"] for p in scene["files"][0]["fingerprints"]}
    name = prints.get(
        "md5" if general["videoFileNamingAlgorithm"] == "MD5" else "oshash"
    )
    kinds = {"phashes": "phash" in prints}
    if name and re.fullmatch(r"[0-9a-fA-F]+", name):
        kinds["previews"] = (root / "screenshots" / f"{name}.mp4").exists()
        kinds["imagePreviews"] = (root / "screenshots" / f"{name}.webp").exists()
        kinds["sprites"] = (root / "vtt" / f"{name}_sprite.jpg").exists()
        markers = root / "markers" / name
        for key, suffix in (
            ("markers", "mp4"),
            ("markerImagePreviews", "webp"),
            ("markerScreenshots", "jpg"),
        ):
            kinds[key] = any(markers.glob("*." + suffix))
        kinds["interactiveHeatmapsSpeeds"] = (
            root / "interactive_heatmaps" / f"{name}.png"
        ).exists()
    if kinds.get("imagePreviews"):
        kinds["previews"] = True
    return {k: True for k, v in kinds.items() if v}


def attach(db, query, row, config):
    """Merge the imported file. Returns False while Stash does not know it yet."""
    output = row["output"]
    if not os.path.isfile(output):
        raise Failed("The converted file is gone: " + output)
    scene = query(SCENE, id=row["scene"])["findScene"]
    if not scene:
        raise Failed(
            "The scene no longer exists. The converted file was kept: " + output
        )
    found = query(
        """query($path:String!){findScenes(filter:{per_page:-1},
             scene_filter:{path:{value:$path,modifier:EQUALS}}){scenes{id files{id path}}}}""",
        path=unicodedata.normalize("NFC", output),
    )["findScenes"]["scenes"]
    # Stash treats _ and % in the path as wildcards, so compare it again.
    owners = {
        str(s["id"]): s
        for s in found
        if any(same_path(f["path"], output) for f in s["files"])
    }
    if not owners:
        return False
    kinds = generated(scene, config) if scene["files"] else {}
    originals = {str(f["id"]) for f in scene["files"]}
    if row["scene"] not in owners:
        other = next(iter(owners.values()))
        if len(owners) > 1 or len(other["files"]) != 1:
            raise Failed(
                f"Stash added the converted file to scene {other['id']}, which has other "
                "files too. Nothing was merged."
            )
        query(
            "mutation($input:SceneMergeInput!){sceneMerge(input:$input){id}}",
            input={"source": [other["id"]], "destination": row["scene"]},
        )
    files = query(SCENE, id=row["scene"])["findScene"]["files"]
    new = next((f for f in files if same_path(f["path"], output)), None)
    if not new or not originals <= {str(f["id"]) for f in files}:
        raise Failed("Stash did not merge the files as expected. Check this scene.")
    query(
        "mutation($input:SceneUpdateInput!){sceneUpdate(input:$input){id}}",
        input={"id": row["scene"], "primary_file_id": new["id"]},
    )
    files = query(SCENE, id=row["scene"])["findScene"]["files"]
    if files[0]["id"] != new["id"]:
        raise Failed("Stash did not make the converted file the primary file.")
    save(db, row["scene"], state="done")
    log("i", f"Scene {row['scene']} now plays {output}")
    if kinds:
        query(
            "mutation($input:GenerateMetadataInput!){metadataGenerate(input:$input)}",
            input={"sceneIDs": [row["scene"]], **kinds},
        )
    return True


def fail(db, row, exc):
    note = str(exc) or type(exc).__name__
    save(db, row["scene"], state="failed", note=note, progress=None, temp=None)
    log("w", f"Scene {row['scene']}: {note}")


def work(db, query, stop):
    config = query(CONFIG)
    recover(db)
    for row in rows(db, "converted"):
        try:
            waits = not attach(db, query, row, config)
            if waits and row["scans"] >= MAX_SCANS:
                raise Failed(
                    "Stash did not import the converted file, maybe because of an "
                    "exclude pattern. It was kept: " + row["output"]
                )
        except (Failed, RuntimeError) as exc:
            fail(db, row, exc)
    for row in rows(db, "queued"):
        if stop():
            break
        try:
            produce(db, query, row, config, stop)
            break
        except Stopped:
            save(
                db, row["scene"], state="queued", progress=None, temp=None, output=None
            )
            break
        except Failed as exc:
            fail(db, row, exc)
    waiting = rows(db, "converted")
    if waiting:
        with db:
            db.execute("UPDATE jobs SET scans=scans+1 WHERE state='converted'")
        query(
            "mutation($input:ScanMetadataInput!){metadataScan(input:$input)}",
            input={"paths": [r["output"] for r in waiting]},
        )
        chain(query)
    if stop():
        return "Stopped"
    return "Converted, waiting for import" if waiting else "Finished"


def handle(payload):
    args = payload["args"]
    mode = args["mode"]
    query = Client(payload["server_connection"])
    flag = DATA / "stop"
    with contextlib.closing(connect()) as db:
        if mode == "overview":
            return overview(db, query)
        if mode == "report":
            return report(db, query, args)
        if mode == "check":
            hevc = settings_of(query(CONFIG))["hevc"]
            scene = query(SCENE, id=args["scene"])["findScene"]
            unplayable = bool(scene and candidate(scene, hevc))
            return {**report(db, query, args), "unplayable": unplayable}
        if mode == "add":
            return add(db, query, args)
        if mode == "retry":
            return retry(db, query, str(args["scene"]))
        if mode == "start":
            start(query)
            return {"ok": True}
        if mode == "stop":
            flag.touch()
            return {"ok": True}
        if mode == "clear":
            if args["state"] not in ("queued", "done", "failed"):
                raise ValueError("Unknown state")
            with db:
                db.execute("DELETE FROM jobs WHERE state=?", (str(args["state"]),))
            return {"ok": True}
        if mode == "find":
            return find(query)
        if mode not in ("next", "resume", "all", "copy"):
            raise ValueError("Unknown action")
        if mode in ("all", "copy"):
            convert_all(db, query, mode == "copy")
        with (DATA / "lock").open("a") as handle:
            if locked(handle):
                return "Already running"
            if mode != "next":
                flag.unlink(missing_ok=True)
            return work(db, query, flag.exists)


if __name__ == "__main__":
    try:
        print(json.dumps({"output": handle(json.load(sys.stdin))}))
    except Exception as exc:  # noqa: BLE001 - raw plugin error boundary
        print(json.dumps({"error": str(exc)}))
