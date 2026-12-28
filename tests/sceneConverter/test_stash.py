"""Runs the plugin inside a real Stash. Set STASH_BIN to a stash-linux binary."""

import hashlib
import json
import os
import pathlib
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

Path = pathlib.Path
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "plugins" / "sceneConverter"))
PLUGIN = "sceneConverter"


def encode(path, *options, seconds=8, size="320x180", audio=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y"]
        + [
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size={size}:rate=25,hue=h={len(path.name) * 9}",
        ]
        + (["-f", "lavfi", "-i", "sine=frequency=880"] if audio else [])
        + ["-t", str(seconds), *options, path],
        check=True,
    )


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest(), path.stat().st_mtime_ns


@unittest.skipUnless(os.getenv("STASH_BIN"), "STASH_BIN is not set")
class StashTest(unittest.TestCase):
    session_age = 3600

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        if os.getenv("KEEP_LOG"):
            self.addCleanup(
                lambda: shutil.copy(self.root / "log", os.environ["KEEP_LOG"])
            )
        self.media = self.root / "media"
        self.media.mkdir()
        plugins = self.root / "plugins"
        shutil.copytree(ROOT / "plugins" / PLUGIN, plugins / PLUGIN)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        config = {
            "host": "0.0.0.0",
            "port": self.port,
            "stash": [{"path": str(self.media)}],
            "database": str(self.root / "stash.sqlite"),
            "generated": str(self.root / "generated"),
            "cache": str(self.root / "cache"),
            "blobs_path": str(self.root / "blobs"),
            "blobs_storage": "FILESYSTEM",
            "plugins_path": str(plugins),
            "max_session_age": self.session_age,
            # Stash does not scan .ts by default.
            "video_extensions": ["mp4", "wmv", "avi", "mkv", "flv", "ts"],
            "jwt_secret_key": "a" * 32,
            "session_store_key": "b" * 32,
        }
        for name in ("generated", "cache", "blobs"):
            (self.root / name).mkdir()
        # JSON is valid YAML.
        (self.root / "config.yml").write_text(json.dumps(config))
        self.cookie = None
        self.boot()
        self.addCleanup(lambda: self.server.kill())

    def boot(self):
        self.output = (self.root / "log").open("a")
        self.addCleanup(self.output.close)
        self.server = subprocess.Popen(
            [os.environ["STASH_BIN"], "--nobrowser", "-c", self.root / "config.yml"],
            stdout=self.output,
            stderr=self.output,
            cwd=self.root,
        )
        for _ in range(100):
            try:
                if self.gql("{systemStatus{status}}")["systemStatus"]["status"] == "OK":
                    return
                self.gql('mutation{migrate(input:{backupPath:""})}')
            except (OSError, RuntimeError):
                pass
            time.sleep(0.2)
        self.fail((self.root / "log").read_text()[-3000:])

    def gql(self, query, **variables):
        headers = {"Content-Type": "application/json"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        body = json.dumps({"query": query, "variables": variables}).encode()
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/graphql", body, headers
        )
        with urllib.request.urlopen(request) as response:
            data = json.load(response)
        if data.get("errors"):
            raise RuntimeError(data["errors"])
        return data["data"]

    def op(self, **args):
        return self.gql(
            'mutation($a:Map){runPluginOperation(plugin_id:"sceneConverter",args:$a)}',
            a=args,
        )["runPluginOperation"]

    def idle(self, limit=180):
        end = time.time() + limit
        while time.time() < end:
            if not self.gql("{jobQueue{id}}")["jobQueue"]:
                return
            time.sleep(0.2)
        self.fail("Jobs did not finish: " + (self.root / "log").read_text()[-3000:])

    def scan(self, **options):
        self.gql(
            "mutation($i:ScanMetadataInput!){metadataScan(input:$i)}", i=options or {}
        )
        self.idle()

    def scenes(self):
        found = self.gql("""{findScenes(filter:{per_page:-1}){scenes{id title details rating100
          play_count o_counter organized created_at tags{name} scene_markers{title seconds}
          paths{screenshot} files{id path format video_codec audio_codec duration
          fingerprints{type value}}}}}""")["findScenes"]["scenes"]
        return found

    def scene(self, name):
        return next(
            s
            for s in self.scenes()
            if any(Path(f["path"]).name == name for f in s["files"])
        )

    def jobs(self):
        return {Path(j["path"]).name: j for j in self.op(mode="report")["jobs"]}

    def test_formats(self):
        m = self.media
        x264 = ("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p")
        encode(m / "wmv 100%_ünï [x].wmv", "-c:v", "wmv2", "-c:a", "wmav2")
        encode(
            m / "sub/movie.avi", "-c:v", "mpeg4", "-c:a", "libmp3lame", size="321x181"
        )
        encode(m / "clip.ts", *x264, "-c:a", "aac")
        encode(m / "fine.mkv", *x264, "-c:a", "aac")
        encode(m / "sound.mkv", *x264, "-c:a", "flac")
        encode(m / "ac3.mp4", *x264, "-c:a", "ac3")
        encode(m / "taken.flv", "-c:v", "flv", "-an", audio=False)
        encode(m / "taken.mp4", *x264, "-c:a", "aac", seconds=5)
        encode(m / "good.mp4", *x264, "-c:a", "aac")
        encode(m / "hevc.mp4", "-c:v", "libx265", "-x265-params", "log-level=none")
        encode(m / "cut.mkv", "-c:v", "mpeg4", "-q:v", "2", "-c:a", "aac")
        raw = (m / "cut.mkv").read_bytes()
        (m / "cut.mkv").write_bytes(raw[: len(raw) // 2])
        before = {p: digest(p) for p in m.rglob("*") if p.is_file()}
        self.scan()
        wmv = self.scene("wmv 100%_ünï [x].wmv")
        self.gql(
            "mutation($i:GenerateMetadataInput!){metadataGenerate(input:$i)}",
            i={
                "sceneIDs": [wmv["id"]],
                "covers": True,
                "previews": True,
                "sprites": True,
                "phashes": True,
            },
        )
        self.idle()
        tag = self.gql('mutation{tagCreate(input:{name:"Keep"}){id}}')["tagCreate"][
            "id"
        ]
        self.gql(
            "mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}",
            i={
                "id": wmv["id"],
                "title": "My title",
                "details": "D",
                "rating100": 80,
                "organized": True,
                "tag_ids": [tag],
            },
        )
        self.gql(
            "mutation($i:ID!){sceneAddPlay(id:$i){count} sceneAddO(id:$i){count}}",
            i=wmv["id"],
        )
        self.gql(
            "mutation($i:SceneMarkerCreateInput!){sceneMarkerCreate(input:$i){id}}",
            i={
                "scene_id": wmv["id"],
                "title": "M",
                "seconds": 3,
                "primary_tag_id": tag,
            },
        )
        wmv = self.scene("wmv 100%_ünï [x].wmv")

        groups = self.op(mode="overview")["groups"]
        listed = {s["title"] for g in groups for s in g["scenes"]}
        self.assertEqual(
            listed,
            {"My title", "movie.avi", "clip.ts", "ac3.mp4", "taken.flv", "cut.mkv"}
            | {"sound.mkv"},
        )
        ids = [s["id"] for g in groups for s in g["scenes"]]
        self.assertEqual(self.op(mode="add", scenes=ids)["added"], 7)
        self.idle()
        jobs = self.jobs()
        failed = jobs.pop("cut.mkv")
        self.assertEqual(failed["state"], "failed", failed)
        self.assertIn("damaged", failed["note"])
        self.assertEqual({j["state"] for j in jobs.values()}, {"done"}, jobs)
        self.assertIn("without quality loss", jobs["clip.ts"]["note"])
        self.assertIn("without quality loss", jobs["ac3.mp4"]["note"])
        self.assertIn("without quality loss", jobs["sound.mkv"]["note"])

        for path, value in before.items():
            self.assertEqual(digest(path), value, path)
        made = {
            str(p.relative_to(m))
            for p in m.rglob("*")
            if p.is_file() and p not in before
        }
        self.assertEqual(
            made,
            {
                "wmv 100%_ünï [x].mp4",
                "sub/movie.mp4",
                "clip.mp4",
                "sound.mp4",
                "ac3.playable.mp4",
                "taken.playable.mp4",
            },
        )
        self.assertEqual(len(self.scenes()), 11)
        for name in made:
            s = self.scene(Path(name).name)
            self.assertEqual(len(s["files"]), 2)
            self.assertEqual(s["files"][0]["path"], str(m / name))
            self.assertEqual(s["files"][0]["format"], "mp4")
            self.assertEqual(s["files"][0]["video_codec"], "h264")
            self.assertAlmostEqual(s["files"][0]["duration"], 8, delta=0.3)
        after = self.scene("wmv 100%_ünï [x].wmv")
        for key in wmv.keys() - {"files", "paths"}:
            self.assertEqual(after[key], wmv[key], key)
        self.assertEqual(
            (m / "clip.mp4").stat().st_mtime_ns, (m / "clip.ts").stat().st_mtime_ns
        )
        # The previews of the scene follow its new primary file.
        prints = {p["type"]: p["value"] for p in after["files"][0]["fingerprints"]}
        self.assertIn("phash", prints)
        generated = self.root / "generated"
        self.assertTrue(
            (generated / "screenshots" / f"{prints['oshash']}.mp4").exists()
        )
        self.assertTrue((generated / "vtt" / f"{prints['oshash']}_sprite.jpg").exists())
        groups = self.op(mode="overview")["groups"]
        self.assertEqual([s["title"] for g in groups for s in g["scenes"]], ["cut.mkv"])

    def test_tasks(self):
        encode(self.media / "a.wmv", "-c:v", "wmv2", "-c:a", "wmav2", seconds=3)
        encode(self.media / "b.avi", "-c:v", "mpeg4", "-c:a", "libmp3lame", seconds=3)
        (self.media / "bad.wmv").write_bytes((self.media / "a.wmv").read_bytes() + b"x")
        encode(
            self.media / "good.mp4",
            *("-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"),
            seconds=3,
        )
        self.scan()
        (self.media / "bad.wmv").write_bytes(b"broken after the scan")

        def task(name):
            self.gql(
                """mutation($n:String){runPluginTask(plugin_id:"sceneConverter",
                     task_name:$n)}""",
                n=name,
            )
            self.idle()

        before = {p.name for p in self.media.iterdir()}
        task("Find incompatible videos")
        text = (self.root / "log").read_text()
        self.assertIn("Found 3 incompatible videos", text)
        self.assertIn(str(self.media / "a.wmv"), text)
        self.assertEqual({p.name for p in self.media.iterdir()}, before)
        self.assertEqual(self.jobs(), {})

        task("Convert all incompatible videos")
        states = {n: j["state"] for n, j in self.jobs().items()}
        self.assertEqual(
            states, {"a.wmv": "done", "b.avi": "done", "bad.wmv": "failed"}
        )
        self.assertEqual(
            {p.name for p in self.media.iterdir()} - before, {"a.mp4", "b.mp4"}
        )
        failed = self.jobs()["bad.wmv"]
        task("Convert all incompatible videos")
        self.assertEqual(self.jobs()["bad.wmv"], failed)

    def test_copy_only(self):
        sound = ("-c:v", "libx264", "-c:a", "ac3", "-pix_fmt")
        encode(self.media / "a.wmv", "-c:v", "wmv2", "-c:a", "wmav2", seconds=3)
        encode(self.media / "ok.mkv", *sound, "yuv420p", seconds=3)
        encode(self.media / "ten.mkv", *sound, "yuv420p10le", seconds=3)
        self.scan()

        def states(task):
            self.gql(
                """mutation($n:String){runPluginTask(plugin_id:"sceneConverter",
                     task_name:$n)}""",
                n=task,
            )
            self.idle()
            return {n: j["state"] for n, j in self.jobs().items()}

        copy = "Convert only videos that need no re-encoding"
        self.assertEqual(states(copy), {"ok.mkv": "done", "ten.mkv": "failed"})
        self.assertIn("needs re-encoding", self.jobs()["ten.mkv"]["note"])
        self.assertFalse((self.media / "ten.mp4").exists())
        self.assertFalse((self.media / "a.mp4").exists())
        self.assertEqual(
            set(states("Convert all incompatible videos").values()), {"done"}
        )
        self.assertEqual(len(self.jobs()), 3)

    def test_stop_and_kill(self):
        long = self.media / "long.wmv"
        encode(
            long,
            "-c:v",
            "wmv2",
            "-c:a",
            "wmav2",
            "-q:v",
            "3",
            seconds=40,
            size="1280x720",
        )
        self.scan()
        sid = self.scenes()[0]["id"]
        self.gql(
            'mutation{configurePlugin(plugin_id:"sceneConverter",input:{preset:"veryslow"})}'
        )

        def wait_for_ffmpeg():
            for _ in range(100):
                if (
                    list(self.media.glob(".scene-*"))
                    and self.jobs()["long.wmv"]["progress"]
                ):
                    return
                time.sleep(0.2)
            self.fail(self.jobs())

        def children():
            found = subprocess.run(
                ["pgrep", "-f", f"{self.media}/.scene-"],
                capture_output=True,
                check=False,
            )
            return found.stdout.split()

        self.op(mode="add", scenes=[sid])
        wait_for_ffmpeg()
        self.op(mode="stop")
        self.idle(30)
        self.assertEqual([p.name for p in self.media.iterdir()], ["long.wmv"])
        self.assertEqual(self.jobs()["long.wmv"]["state"], "queued")

        # Cancelling in Stash's own task list kills Python without warning.
        self.op(mode="start")
        wait_for_ffmpeg()
        self.assertTrue(children())
        self.gql("mutation{stopAllJobs}")
        self.idle(30)
        time.sleep(1)
        self.assertEqual(children(), [])
        self.assertEqual(self.jobs()["long.wmv"]["state"], "converting")

        # A restart of Stash during the conversion loses nothing either.
        self.op(mode="start")
        wait_for_ffmpeg()
        self.server.send_signal(signal.SIGKILL)
        self.server.wait()
        subprocess.run(["pkill", "-f", str(self.root / "plugins")], check=False)
        time.sleep(1)
        self.boot()
        self.gql(
            'mutation{configurePlugin(plugin_id:"sceneConverter",input:{preset:"ultrafast"})}'
        )
        self.gql(
            'mutation{runPluginTask(plugin_id:"sceneConverter",task_name:"Resume conversions")}'
        )
        self.idle()
        self.assertEqual(self.jobs()["long.wmv"]["state"], "done")
        self.assertEqual(
            sorted(p.name for p in self.media.iterdir()), ["long.mp4", "long.wmv"]
        )
        self.assertEqual(len(self.scenes()[0]["files"]), 2)

    @unittest.skipUnless(os.getenv("NODE_PATH"), "NODE_PATH needs playwright")
    def test_page(self):
        encode(self.media / "old.wmv", "-c:v", "wmv2", "-c:a", "wmav2")
        encode(self.media / "other.avi", "-c:v", "mpeg4", "-c:a", "libmp3lame")
        encode(
            self.media / "sound.mkv",
            *("-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "ac3"),
        )
        encode(
            self.media / "good.mp4",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
        )
        self.scan()
        subprocess.run(
            ["node", Path(__file__).with_name("browser.cjs")],
            env=dict(
                os.environ,
                STASH_URL=f"http://127.0.0.1:{self.port}",
                OLD=self.scene("old.wmv")["id"],
                OTHER=self.scene("other.avi")["id"],
                GOOD=self.scene("good.mp4")["id"],
            ),
            check=True,
        )
        for name in ("old.wmv", "other.avi", "sound.mkv"):
            self.assertEqual(len(self.scene(name)["files"]), 2)


class SignedInTest(StashTest):
    """With a login, the session must outlive its maximum age during a conversion."""

    session_age = 62
    test_formats = None
    test_stop_and_kill = None
    test_page = None
    test_tasks = None
    test_copy_only = None

    def test_long_conversion(self):
        source = self.media / "long.wmv"
        encode(
            source,
            "-c:v",
            "wmv2",
            "-c:a",
            "wmav2",
            seconds=float(os.getenv("LONG", "45")),
            size="1920x1080",
        )
        self.scan()
        sid = self.scenes()[0]["id"]
        self.gql(
            'mutation{configurePlugin(plugin_id:"sceneConverter",input:{preset:"veryslow"})}'
        )
        self.gql(
            'mutation{configureGeneral(input:{username:"u",password:"p"}){username}}'
        )
        login = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/login",
            urllib.parse.urlencode({"username": "u", "password": "p"}).encode(),
        )

        class Stay(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *_):
                return None

        try:
            response = urllib.request.build_opener(Stay()).open(login)
        except urllib.error.HTTPError as redirect:
            response = redirect
        first = response.headers["Set-Cookie"].split(";")[0]
        self.cookie = first
        began = time.time()
        self.op(mode="add", scenes=[sid])
        while True:
            time.sleep(5)
            if time.time() - began > 60:
                # Sign in again, the test itself has no refreshed cookie.
                try:
                    r = urllib.request.build_opener(Stay()).open(login)
                except urllib.error.HTTPError as redirect:
                    r = redirect
                self.cookie = r.headers["Set-Cookie"].split(";")[0]
            if not self.gql("{jobQueue{id}}")["jobQueue"]:
                break
        self.assertGreater(time.time() - began, self.session_age + 5, "Raise LONG")
        self.assertEqual(self.jobs()["long.wmv"]["state"], "done", self.jobs())


if __name__ == "__main__":
    unittest.main()
