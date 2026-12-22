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
            self.assertEqual(r["status"], "healthy", r)

    def test_bad_tail(self):
        self.assertEqual(scanner.check(self.cut, "quick")["status"], "corrupted")
        missing = self.source.stat().st_size - self.cut.stat().st_size
        self.assertIn(f"{missing:,} bytes", scanner.check(self.cut, "quick")["detail"])
        self.assertEqual(scanner.check(self.zeros, "quick")["status"], "healthy")
        for path in [self.cut, self.zeros]:
            for mode in ["smart", "deep"]:
                r = scanner.check(path, mode)
                self.assertEqual(r["status"], "corrupted", r)
                self.assertIsNotNone(r["at"], r)
                self.assertGreater(r["at"], 15, r)

    def test_middle(self):
        self.assertEqual(scanner.check(self.middle, "deep")["status"], "corrupted")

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
        return backend.handle({"server_connection": {}, "args": {"mode": mode, **kw}})

    @patch.object(backend, "check", return_value={"status": "healthy", "detail": "ok"})
    def test_cache_and_discovery(self, check):
        self.call("deep")
        self.call("smart")
        self.assertEqual(check.call_count, 2)
        self.assertEqual(self.call()["counts"], {"healthy": 2})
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
        side_effect=[RuntimeError("bad"), {"status": "healthy", "detail": "ok"}],
    )
    def test_errors_continue(self, check):
        self.call("smart")
        self.assertEqual(self.call()["counts"], {"unchecked": 1, "healthy": 1})

    @patch.object(backend, "check", return_value={"status": "healthy", "detail": "ok"})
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
            result={"status": "healthy", "detail": "ok"},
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
                self.assertEqual(report["counts"], {"healthy": 1}, report)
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
        self.assertEqual(result["status"], "corrupted")
        self.call("finish", root=root, token=job["token"], result=result)
        self.assertEqual(self.call()["counts"], {"corrupted": 1, "unchecked": 2})
