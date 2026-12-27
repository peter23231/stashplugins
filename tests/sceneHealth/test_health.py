import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

Path = pathlib.Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins" / "sceneHealth"))
import backend
import scanner


def encode(path, *options, seconds=26):
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y"]
        + ["-f", "lavfi", "-i", "testsrc2=size=480x270:rate=24"]
        + ["-f", "lavfi", "-i", "sine=frequency=880", "-t", str(seconds)]
        + ["-c:v", "libx264", "-preset", "ultrafast", "-g", "24", *options]
        + ["-c:a", "libmp3lame" if path.suffix == ".avi" else "aac", path],
        check=True,
    )


class MediaTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        cls.source = cls.root / "valid.mp4"
        subprocess.run(
            [
                "ffmpeg",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=480x270:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880",
                "-t",
                "26",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-g",
                "24",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
                cls.source,
            ],
            check=True,
        )
        raw = cls.source.read_bytes()
        end = len(raw) * 85 // 100
        cls.cut = cls.root / "short.mp4"
        cls.cut.write_bytes(raw[:end])
        cls.zeros = cls.root / "padded.mp4"
        cls.zeros.write_bytes(raw[:end] + bytes(len(raw) - end))
        cls.middle = cls.root / "middle.mp4"
        mid = int(len(raw) * 0.21)
        cls.middle.write_bytes(raw[:mid] + bytes(50000) + raw[mid + 50000 :])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_clean(self):
        for mode in scanner.LEVELS:
            r = scanner.check(self.source, mode)
            self.assertEqual(r["status"], "fine", r)
            self.assertNotIn("damage", r)

    def test_open_gop(self):
        for suffix in ("mp4", "mkv", "ts"):
            file = self.root / f"open.{suffix}"
            encode(file, "-x264-params", "open-gop=1:keyint=100:bframes=3")
            for mode in ("smart", "deep"):
                r = scanner.check(file, mode)
                self.assertEqual(r["status"], "fine", (suffix, mode, r))

    def test_keyframe_messages(self):
        """Healthy files log errors when only their keyframes are decoded."""
        import re

        bluray = self.root / "bluray.mkv"
        encode(
            bluray,
            "-vf",
            "noise=alls=12:allf=t",
            "-preset",
            "veryfast",
            "-x264-params",
            "bluray-compat=1:open-gop=1:keyint=24:slices=4:b-pyramid=strict:bframes=3",
        )
        hevc = self.root / "hevc.mkv"
        encode(
            hevc,
            *("-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-x265-params"),
            "log-level=none:open-gop=1:keyint=64:log2-max-poc-lsb=5",
        )
        for file in (bluray, hevc):
            self.assertEqual(scanner.check(file, "smart")["status"], "fine")
        # Messages nobody listed yet must not count either.
        with (
            patch.object(scanner, "KEYFRAMES_ONLY", re.compile("(?!)")),
            patch.object(
                scanner, "fails_to_decode", wraps=scanner.fails_to_decode
            ) as decode,
        ):
            self.assertEqual(scanner.check(bluray, "smart")["status"], "fine")
            self.assertTrue(decode.called)

    def test_confirm(self):
        def confirm(spans, bad):
            line = scanner.Timeline(1)
            line.code = 0
            line.video = line.audio = set(range(600))
            line.last = {0: 600, 1: 600}
            with patch.object(
                scanner, "fails_to_decode", side_effect=lambda p, a, b, *_: a in bad
            ) as decode:
                kept = scanner.confirm("x", spans, line, 600, True, "mp4", 1, None)
            return kept, decode.call_count

        many = [[n, n + 1] for n in range(0, 500, 10)]
        self.assertEqual(confirm(many, set()), ([], 8))
        self.assertEqual(confirm(many, set(range(500))), (many, 8))
        self.assertEqual(confirm(many, {490}), ([[490, 491]], 8))
        self.assertEqual(confirm([[5, 6], [90, 91]], {90}), ([[90, 91]], 2))

    def test_opaque_trailer(self):
        file = self.root / "trailer.mp4"
        file.write_bytes(self.source.read_bytes() + b"TAG junk" * 12)
        self.assertEqual(scanner.check(file, "smart")["status"], "fine")

    def test_locates_damage(self):
        """Smart and Deep find 15% destroyed between the old sample windows."""
        import random

        for suffix in ("mp4", "mkv", "ts", "avi"):
            clean = self.root / f"clean.{suffix}"
            encode(clean, seconds=60)
            raw = clean.read_bytes()
            start, size = len(raw) * 55 // 100, len(raw) * 15 // 100
            for kind, junk in (
                ("random", random.Random(1).randbytes(size)),
                ("zeros", bytes(size)),
            ):
                file = self.root / f"{kind}.{suffix}"
                file.write_bytes(raw[:start] + junk + raw[start + size :])
                for mode in ("smart", "deep"):
                    with self.subTest(suffix=suffix, kind=kind, mode=mode):
                        r = scanner.check(file, mode)
                        self.assertEqual(r["status"], "broken", r)
                        self.assertAlmostEqual(r["damage"]["lost"], 9, delta=4)
                        # AVI has no timestamps, so without a decoding error
                        # only the amount is known.
                        if (suffix, mode) != ("avi", "smart"):
                            self.assertAlmostEqual(r["at"], 33, delta=3)

    def test_timeline_parsing(self):
        def read(*lines):
            return scanner.Timeline(1).read([*lines, 0])

        packet = "0,  {0},  {0},  1,  9, 0x0000abcd"
        clean = read(
            "#tb 0: 1/1",
            packet.format(4),
            "[h264 @ 0x1] [error] co located POCs unavailable",
            "[h264 @ 0x1] [error] mmco: unref short failure",
            "[null @ 0x1] [error] Application provided invalid, non monotonically increasing dts to muxer in stream 0: 10 >= 10",
            "[mpegts @ 0x1] [warning] changing packet size to 204",
        )
        self.assertFalse(clean.errors)
        self.assertEqual(clean.video, {4})
        # A packet can land in the middle of a message.
        mixed = read(
            "#tb 0: 1/1",
            packet.format(7),
            "[h264 @ 0x1] [error] bad slice" + packet.format(8) + ", F=0x10",
        )
        self.assertEqual(mixed.errors, {8: 1})
        self.assertEqual(mixed.text(), "bad slice")

    def test_silent_gaps(self):
        """Slideshows and late audio are not damage unless an error borders them."""
        line = scanner.Timeline(1)
        line.code = 0
        line.video = {0, 10, 20, 29}
        line.audio = set(range(30))
        line.last = {0: 29.9, 1: 30}
        self.assertEqual(scanner.damage(line, 30, True, "mp4"), [])
        line.errors[11] = 1
        self.assertEqual(scanner.damage(line, 30, True, "mp4"), [[1, 20]])
        line.errors.clear()
        line.audio -= set(range(12, 18))
        self.assertEqual(scanner.damage(line, 30, True, "mp4"), [[12, 18]])
        self.assertEqual(scanner.damage(line, 90, True, "mp4")[-1], [30, 90])

    def test_unreadable_is_not_broken(self):
        for text in ("Input/output error", "Unrecognized option 'autoscale'."):
            with patch.object(
                scanner, "lines", return_value=[f"[in @ 0x1] [error] {text}", 1]
            ):
                r = scanner.check(self.source, "smart")
                self.assertEqual(r["status"], "unchecked", r)
        with patch.object(scanner, "lines", side_effect=TimeoutError("No progress")):
            self.assertEqual(scanner.check(self.source, "deep")["status"], "unchecked")

    def test_only_silence_times_out(self):
        script = "import time\nfor i in range(6): print(i, flush=True); time.sleep(.3)"
        cmd = [sys.executable, "-c", script]
        self.assertEqual(len(list(scanner.lines(cmd, lambda: False, 1))), 7)
        with self.assertRaises(TimeoutError):
            list(
                scanner.lines(
                    [sys.executable, "-c", "input = __import__('time').sleep(9)"],
                    lambda: False,
                    0.5,
                )
            )

    def test_isolation(self):
        import worker

        job = {
            "path": "/media/valid.mp4",
            "stamp": backend.fingerprint(self.source),
            "level": "smart",
        }
        result = worker.isolated_check(
            job, self.root, "/media", 1, False, lambda: False, stall=0
        )
        self.assertEqual(result["status"], "unchecked")
        self.assertIn("stalled", result["detail"])
        job["level"] = "quick"
        self.assertEqual(
            worker.isolated_check(job, self.root, "/media", 1, False, lambda: False)[
                "status"
            ],
            "fine",
        )

    def test_bad_tail(self):
        self.assertEqual(scanner.check(self.cut, "quick")["status"], "broken")
        missing = self.source.stat().st_size - self.cut.stat().st_size
        self.assertIn(f"{missing:,} bytes", scanner.check(self.cut, "quick")["detail"])
        self.assertEqual(scanner.check(self.zeros, "quick")["status"], "fine")
        for path in [self.cut, self.zeros]:
            for mode in ["smart", "deep"]:
                r = scanner.check(path, mode)
                self.assertEqual(r["status"], "broken", r)
                self.assertGreater(r["at"], 15, r)
                self.assertGreater(r["damage"]["spans"][-1][1], 25, r)

    def test_cut_avi(self):
        clean = self.root / "whole.avi"
        encode(clean)
        self.assertEqual(scanner.check(clean, "smart")["status"], "fine")
        raw = clean.read_bytes()
        file = self.root / "cut.avi"
        file.write_bytes(raw[: len(raw) * 7 // 10])
        for mode in scanner.LEVELS:
            self.assertEqual(scanner.check(file, mode)["status"], "broken")

    def test_middle(self):
        for mode in ("smart", "deep"):
            r = scanner.check(self.middle, mode)
            self.assertIn(r["status"], ("glitchy", "broken"), r)
            self.assertLess(r["damage"]["spans"][-1][1], 15, r)

    def test_stop(self):
        with self.assertRaises(scanner.Stopped):
            scanner.check(self.source, "smart", stop=lambda: True)

    def test_missing(self):
        self.assertEqual(
            scanner.check(self.root / "absent", "quick")["status"], "unchecked"
        )


class BackendTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        p = patch.object(backend, "DATA", root / "data")
        p.start()
        self.addCleanup(p.stop)
        self.path = root / "a.mp4"
        for name in ["a.mp4", "b.mp4", "excluded.mp4", "x.txt"]:
            (root / name).write_bytes(b"synthetic")
        self.cfg = {
            "general": {
                "videoExtensions": ["mp4"],
                "excludes": ["excluded"],
                "stashes": [{"path": str(root), "excludeVideo": False}],
            },
            "plugins": {"sceneHealth": {"discover": True}},
        }
        self.scene = {"id": "22", "files": [{"path": str(self.path), "id": "31"}]}
        p = patch.object(backend, "client", return_value=self.query)
        p.start()
        self.addCleanup(p.stop)

    def query(self, q, **kw):
        if q == backend.CONFIG:
            return {"configuration": self.cfg}
        if "id" in kw:
            return {"findScene": self.scene}
        return {"findScenes": {"count": 1, "scenes": [self.scene]}}

    def call(self, mode="report", **kw):
        if mode in ("claim", "renew", "finish"):
            kw.setdefault("version", scanner.VERSION)
        return backend.handle({"server_connection": {}, "args": {"mode": mode, **kw}})

    @patch.object(backend, "check", return_value={"status": "fine", "detail": "ok"})
    def test_cache_and_discovery(self, check):
        self.call("deep")
        self.call("smart")
        self.assertEqual(check.call_count, 2)
        self.assertEqual(self.call()["counts"], {"fine": 2})
        self.assertEqual(self.call(search="a.mp4")["rows"][0]["scene"], "22")
        self.path.write_bytes(b"changed")
        self.call("smart")
        self.assertEqual(check.call_count, 3)
        self.call("quick", force=True)
        self.assertEqual(check.call_count, 5)
        self.assertEqual(self.call(search="' OR 1")["total"], 0)
        self.cfg["plugins"]["sceneHealth"]["discover"] = False
        self.call("smart")
        self.assertEqual(self.call()["total"], 1)

    @patch.object(
        backend,
        "check",
        side_effect=[RuntimeError("bad"), {"status": "fine", "detail": "ok"}],
    )
    def test_errors_continue(self, check):
        self.call("smart")
        self.assertEqual(self.call()["counts"], {"unchecked": 1, "fine": 1})

    @patch.object(backend, "check", return_value={"status": "fine", "detail": "ok"})
    def test_hook(self, check):
        self.call("import", hookContext={"id": "22"})
        self.assertFalse(check.called)
        self.cfg["plugins"]["sceneHealth"]["onImport"] = True
        self.call("import", hookContext={"id": "22"})
        self.assertEqual(self.call()["total"], 1)

    def test_cancel(self):
        with patch.object(backend, "check", side_effect=scanner.Stopped):
            self.call("deep")
        self.assertFalse(self.call()["info"]["running"])
        self.assertEqual(self.call()["counts"], {"unchecked": 2})

    def test_remote_damage(self):
        root = str(self.path.parent)
        self.call("claim", root=root)
        self.call("deep", desktop=root)
        damage = {"lost": 90.0, "count": 1, "spans": [[328.0, 418.0]]}
        job = self.call("claim", root=root)
        finding = {"status": "broken", "level": "deep", "detail": "fault"}
        for bad in (
            {"lost": -1, "count": 1, "spans": [[1, 2]]},
            {"lost": 1, "count": 1, "spans": [["<b>", 2]]},
            {"lost": 1, "count": 99, "spans": [[1, 2]] * 99},
        ):
            with self.assertRaises(ValueError):
                self.call(
                    "finish",
                    root=root,
                    token=job["token"],
                    result=finding | {"damage": bad},
                )
        self.call(
            "finish", root=root, token=job["token"], result=finding | {"damage": damage}
        )
        self.assertEqual(self.call(status="broken")["rows"][0]["damage"], damage)

    def test_old_worker_is_refused(self):
        with self.assertRaisesRegex(ValueError, "restart worker.py"):
            self.call("claim", root=str(self.path.parent), version=None)
        info = self.call()["info"]
        self.assertTrue(info["outdated"])
        self.assertEqual(info["desktops"], [])

    def test_ignore(self):
        glitch = {"status": "glitchy", "level": "smart", "detail": "x"}
        with patch.object(backend, "check", return_value=glitch):
            self.call("smart")
        path = str(self.path)
        self.call("ignore", paths=[path], value=True)
        report = self.call()
        self.assertEqual(report["counts"], {"glitchy": 1, "ignored": 1})
        self.assertNotIn(path, [r["path"] for r in report["rows"]])
        self.assertEqual(self.call(status="ignored")["rows"][0]["path"], path)
        self.assertEqual(len(self.call("select", status="glitchy")["files"]), 1)
        with patch.object(backend, "check", return_value=glitch) as check:
            self.call("deep", flagged=True)
            check.assert_called_once()
            self.call("deep")
        self.assertEqual(self.call()["counts"]["ignored"], 1)
        # Worse news and new content both bring a file back.
        with patch.object(backend, "check", return_value=glitch | {"status": "broken"}):
            self.call("category", category="ignored", level="deep")
        self.assertEqual(self.call()["counts"], {"glitchy": 1, "broken": 1})
        self.call("ignore", paths=[path], value=True)
        self.path.write_bytes(b"replaced")
        with patch.object(backend, "check", return_value=glitch):
            self.call("smart")
        self.assertEqual(self.call()["counts"], {"glitchy": 2})

    def test_good_copy(self):
        other = str(self.path.with_name("b.mp4"))
        self.scene["files"].append({"path": other, "id": "32"})

        def verdict(path, level, *args, **kwargs):
            status = "broken" if path == str(self.path) else "fine"
            return {"status": status, "level": level, "detail": ""}

        with patch.object(backend, "check", side_effect=verdict):
            self.call("quick")
            self.assertIsNone(self.call(status="broken")["rows"][0]["good"])
            self.call("smart")
        self.assertEqual(self.call(status="broken")["rows"][0]["good"], other)
        self.assertIsNone(self.call(status="fine")["rows"][0]["good"])

    def test_gives_up_after_three_tries(self):
        failed = {"status": "unchecked", "level": "deep", "detail": "stuck"}
        with patch.object(backend, "check", return_value=failed) as check:
            for _ in range(5):
                self.call("deep")
            self.assertEqual(check.call_count, 6)
            self.assertTrue(self.call()["rows"][0]["stuck"])
            self.call("category", category="unchecked", level="deep")
            self.assertEqual(check.call_count, 8)

    def test_slow_file_holds_up_no_others(self):
        import threading

        self.cfg["plugins"]["sceneHealth"]["workers"] = 2
        for name in "cde":
            self.path.with_name(name + ".mp4").write_bytes(b"synthetic")
        others = threading.Semaphore(0)

        def slow(path, *args, **kwargs):
            if path == str(self.path):
                for _ in range(4):
                    if not others.acquire(timeout=5):
                        return {"status": "unchecked", "detail": "blocked"}
            else:
                others.release()
            return {"status": "fine", "detail": ""}

        with patch.object(backend, "check", side_effect=slow):
            self.call("smart")
        self.assertEqual(self.call()["counts"], {"fine": 5})

    def test_legacy_migration(self):
        import sqlite3

        backend.DATA.mkdir()
        db = sqlite3.connect(backend.DATA / "health.sqlite")
        db.execute(
            "CREATE TABLE files(path TEXT PRIMARY KEY,scene TEXT,fid TEXT,stamp TEXT,status TEXT,level TEXT,detail TEXT,at REAL,duration REAL,checked INTEGER)"
        )
        db.executemany(
            "INSERT INTO files(path,status,level,detail) VALUES(?,?,?,?)",
            [
                ("/a.mp4", "suspicious", "deep", "seek"),
                ("/b.mp4", "healthy", "deep", "ok"),
                ("/c.mp4", "healthy", "smart", "ok"),
                ("/d.mp4", "unchecked", None, None),
            ],
        )
        db.commit()
        db.close()
        for _ in range(2):
            self.assertEqual(self.call()["counts"], {"fine": 1, "unchecked": 3})
        self.assertIn(
            "suspicious · seek", self.call(search="a.mp4")["rows"][0]["detail"]
        )
        db = sqlite3.connect(backend.DATA / "health-before-0.0.7.sqlite")
        self.assertEqual(
            db.execute("SELECT count(*) FROM files WHERE status='healthy'").fetchone(),
            (2,),
        )
        db.close()

    def test_rechecks_false_alarms(self):
        import sqlite3

        def verdict(path, level, *args, **kwargs):
            status = "broken" if path == str(self.path) else "fine"
            return {"status": status, "level": level, "detail": "", "at": 1}

        with patch.object(backend, "check", side_effect=verdict):
            self.call("smart")
        db = sqlite3.connect(backend.DATA / "health.sqlite")
        db.execute("PRAGMA user_version=2")
        db.close()
        for _ in range(2):
            self.assertEqual(self.call()["counts"], {"fine": 1, "unchecked": 1})
        with patch.object(backend, "check", side_effect=verdict) as check:
            self.call("smart")
            check.assert_called_once()

    def test_category_scan(self):
        def initial(path, *args, **kwargs):
            return {
                "status": "broken" if path == str(self.path) else "glitchy",
                "detail": "first",
            }

        with patch.object(backend, "check", side_effect=initial):
            self.call("deep")
        original = self.call(status="glitchy")["rows"]
        self.assertEqual(self.call(search="not-found")["levels"]["broken"], {"deep": 1})
        with patch.object(
            backend, "check", return_value={"status": "fine", "detail": "ok"}
        ) as check:
            self.call("category", level="deep", category="broken")
            self.assertEqual(check.call_count, 1)
            self.assertEqual(check.call_args.args[:2], (str(self.path), "deep"))
            self.assertEqual(self.call(status="glitchy")["rows"], original)
            self.assertEqual(self.call()["counts"], {"fine": 1, "glitchy": 1})
            self.call("category", level="deep", category="broken")
            self.assertEqual(self.call()["info"]["total"], 0)
            with self.assertRaises(ValueError):
                self.call("category", level="deep", category="")
            self.assertEqual(check.call_count, 1)

    def test_category_desktop(self):
        root = str(self.path.parent)
        with patch.object(
            backend,
            "check",
            side_effect=[
                {"status": "unchecked", "detail": "failed"},
                {"status": "fine", "detail": "good"},
            ],
        ):
            self.call("smart")
        self.call("claim", root=root)
        expected = self.call(status="unchecked")["rows"][0]["path"]
        self.call("category", category="unchecked", level="deep", desktop=root)
        job = self.call("claim", root=root)
        self.assertEqual(job["path"], expected)
        self.assertEqual(job["level"], "deep")
        self.assertTrue(self.call("claim", root=root)["idle"])
        self.assertEqual(self.call()["info"]["category"], "unchecked")

    def test_flagged_filter(self):
        with patch.object(
            backend,
            "check",
            side_effect=[
                {"status": "glitchy", "detail": "warning"},
                {"status": "fine", "detail": "ok"},
            ],
        ):
            self.call("smart")
        with patch.object(
            backend, "check", return_value={"status": "fine", "detail": "ok"}
        ) as check:
            self.call("quick", flagged=True)
            self.assertFalse(check.called)
            self.call("deep", flagged=True)
            check.assert_called_once()
            self.assertEqual(self.call()["counts"], {"fine": 2})

    def test_lease_and_stop(self):
        import dispatch

        root = str(self.path.parent)
        self.assertTrue(self.call("claim", root=root)["idle"])
        self.call("deep", desktop=root)
        first = self.call("claim", root=root)
        second = self.call("claim", root=root)
        self.assertNotEqual(first["path"], second["path"])
        self.assertTrue(self.call("claim", root=root)["idle"])
        self.assertTrue(self.call("renew", root=root, token=first["token"])["accepted"])
        self.assertEqual(self.call()["info"]["active"], 2)
        self.assertEqual(self.call("smart"), "Scan already active")
        with patch.object(dispatch.time, "time", return_value=9999999999):
            reclaimed = self.call("claim", root=root)
            self.assertNotIn(reclaimed["token"], [first["token"], second["token"]])
        for job in [first, second]:
            if job["path"] == reclaimed["path"]:
                self.assertFalse(
                    self.call("finish", root=root, token=job["token"], result={})[
                        "accepted"
                    ]
                )
        self.call("stop")
        self.assertFalse(
            self.call("renew", root=root, token=reclaimed["token"])["accepted"]
        )
        self.assertFalse(self.call()["info"]["running"])

    def test_outdated_file(self):
        root = str(self.path.parent)
        self.call("claim", root=root)
        self.call("smart", desktop=root)
        job = self.call("claim", root=root)
        Path(job["path"]).write_bytes(b"replacement")
        self.call(
            "finish",
            root=root,
            token=job["token"],
            result={"status": "fine", "detail": "ok"},
        )
        report = self.call()
        self.assertEqual(report["counts"], {"unchecked": 2})
        self.assertEqual(report["info"]["done"], 1)

    def test_mapping(self):
        import worker

        root = self.path.parent
        self.assertEqual(worker.local_path(root, "/media", "/media/a.mp4"), self.path)
        (root / "link").symlink_to(__file__)
        for name in ["/media/../test", "/media/link", "/media2/a.mp4"]:
            with self.assertRaises(ValueError):
                worker.local_path(root, "/media", name)

    def test_worker_round_trip(self):
        import json
        import threading
        from http.server import BaseHTTPRequestHandler, HTTPServer

        import worker

        root = self.path.parent
        self.cfg["plugins"]["sceneHealth"]["discover"] = False
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=128x128",
                "-t",
                "2",
                "-y",
                self.path,
            ],
            check=True,
        )
        call = self.call
        mapping = str(root)
        finished = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                args = body["variables"]["a"]
                result = call(**args)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(
                    json.dumps({"data": {"runPluginOperation": result}}).encode()
                )
                if args["mode"] == "finish":
                    finished.set()

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                client = worker.Client(
                    f"http://127.0.0.1:{server.server_port}", None, mapping, False
                )
                self.assertTrue(client("claim")["idle"])
                self.call("deep", desktop=mapping)
                slot = threading.Thread(
                    target=worker.slot, args=(client, root, 2, finished), daemon=True
                )
                slot.start()
                self.assertTrue(finished.wait(8))
                slot.join(2)
                report = self.call()
                self.assertEqual(report["counts"], {"fine": 1}, report)
                self.assertFalse(report["info"]["running"])
                self.assertEqual(report["info"]["done"], 1)
                self.call("smart", desktop=mapping)
                self.assertTrue(client("claim")["idle"])
            finally:
                finished.set()
                server.shutdown()
                thread.join()

    def test_heartbeat_stops_active_decode(self):
        import threading

        import worker

        root = str(self.path.parent)
        self.call("claim", root=root)
        self.call("deep", desktop=root)
        job = self.call("claim", root=root)

        def remote(mode, **args):
            return self.call(mode, root=root, **args)

        with patch.object(worker.time, "monotonic", side_effect=[0, 11, 11, 22]):
            cancelled = worker.heartbeat(remote, job["token"], threading.Event())
            self.assertFalse(cancelled())
            self.call("stop")
            with self.assertRaises(scanner.Stopped):
                cancelled()

    def test_scoped_worker(self):
        import worker

        folder = self.path.parent / "nested"
        folder.mkdir()
        file = folder / "a.mp4"
        file.write_bytes(b"")
        root = str(folder)
        self.call("claim", root=root)
        self.call("smart", desktop=root)
        job = self.call("claim", root=root)
        self.assertEqual(self.call()["info"]["outside"], 2)
        desktop = self.path.parent / "desktop"
        desktop.mkdir()
        (desktop / "a.mp4").hardlink_to(file)
        result = worker.run_job(job, desktop, root, 1, False, lambda: False)
        self.assertEqual(result["status"], "broken")
        self.call("finish", root=root, token=job["token"], result=result)
        self.assertEqual(self.call()["counts"], {"broken": 1, "unchecked": 2})

    def test_worker_smb_mapping(self):
        import worker

        folder = self.path.parent
        self.assertEqual(worker.resolve_folder(str(folder)), folder)
        with (
            patch.object(worker.shutil, "which", return_value="qdbus6"),
            patch.object(worker.subprocess, "run") as run,
        ):
            run.return_value.stdout = str(folder) + "\n"
            url = "smb://example.org/videos/Some%20Files/"
            self.assertEqual(worker.resolve_folder(url), folder)
            self.assertEqual(run.call_args.args[0][-1], url)
            for bad in [
                "smb://user@example.org/videos",
                "smb://example.org/",
                "ftp://example.org/media",
            ]:
                with self.assertRaises(ValueError):
                    worker.resolve_folder(bad)
            self.assertEqual(run.call_count, 1)


class DesktopConfigTest(unittest.TestCase):
    def test_config_precedes_environment(self):
        import os

        import stash_config

        with (
            tempfile.TemporaryDirectory() as temp,
            patch.dict(os.environ, {"XDG_CONFIG_HOME": temp}, clear=True),
        ):
            cfg = Path(temp) / "sceneHealth" / "config.ini"
            cfg.parent.mkdir()
            with self.assertRaises(ValueError):
                stash_config.load()
            cfg.write_text(
                "[stash]\nurl=https://stash.example.org/\napi_key=synthetic%test\n"
            )
            self.assertEqual(
                stash_config.load(), ("https://stash.example.org", "synthetic%test")
            )
            os.environ["STASH_URL"] = "https://other.example.org"
            for key in ("", "stale"):
                os.environ["STASH_API_KEY"] = key
                self.assertEqual(
                    stash_config.load(), ("https://stash.example.org", "synthetic%test")
                )
            cfg.unlink()
            self.assertEqual(
                stash_config.load(), ("https://other.example.org", "stale")
            )

    def test_auth_failure(self):
        import urllib.error

        import worker

        client = worker.Client("https://stash.example.org", "synthetic", "/media", True)
        with (
            patch.object(
                client.opener,
                "open",
                side_effect=urllib.error.HTTPError("", 401, "denied", {}, None),
            ),
            self.assertRaises(worker.AuthenticationError),
        ):
            client("claim")


class SMBTimeTest(unittest.TestCase):
    def test_smb_truncation(self):
        import os

        import worker

        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            file = folder / "clip.mp4"
            file.write_bytes(b"test")
            sec = 1700000000000000000
            os.utime(file, ns=(sec, sec))

            def verify(mtime, size=4, smb=True):
                job = {
                    "level": "smart",
                    "path": "/media/clip.mp4",
                    "stamp": f"{size}:{mtime}:123",
                }
                return worker.run_job(
                    job, folder, "/media", 2, False, lambda: False, smb=smb
                )["status"]

            with patch.object(
                worker, "check", return_value={"status": "fine"}
            ) as decode:
                self.assertEqual(verify(sec + 999999999), "fine")
                self.assertEqual(verify(sec + 999999999, smb=False), "unchecked")
                self.assertEqual(verify(sec - 1), "unchecked")
                self.assertEqual(verify(sec + 1000000000), "unchecked")
                self.assertEqual(verify(sec, size=3), "unchecked")
                os.utime(file, ns=(sec, sec + 10000000))
                self.assertEqual(verify(sec + 80000000), "unchecked")
                decode.assert_called_once()
