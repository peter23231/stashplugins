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
