#!/usr/bin/env python3
"""Unit tests for the SceneCompare raw backend adapter (mocked GraphQL)."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PLUGIN_DIR = os.path.join(REPO_ROOT, "plugins", "sceneCompare")
if PLUGIN_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_DIR)

import analyzer  # noqa: E402
import backend  # noqa: E402


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg/ffprobe required")
class TestBackendAdapter(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.mkdtemp(prefix="sc_backend_test_")
        cls.cache_dir = os.path.join(cls.tmpdir, "private_cache")
        cls.streams_dir = os.path.join(cls.tmpdir, "streams")

        # Filename with spaces and markup characters
        cls.vid_a = os.path.join(cls.tmpdir, "Clip <tag> One.mp4")
        cls.vid_b = os.path.join(cls.tmpdir, "Clip Two.mp4")
        for p in (cls.vid_a, cls.vid_b):
            subprocess.run(
                [
                    "ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y",
                    "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24:duration=2",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", "-b:a", "96k", p,
                ],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def _mock_gql(self, server_conn, query, variables=None):
        sid = str((variables or {}).get("id"))
        if sid == "42":
            return {
                "findScene": {
                    "id": "42",
                    "files": [
                        {"id": "11", "path": self.vid_a, "basename": os.path.basename(self.vid_a)},
                        {"id": "12", "path": self.vid_b, "basename": os.path.basename(self.vid_b)},
                        {"id": "13", "path": os.path.join(self.tmpdir, "offline.mp4"), "basename": "offline.mp4"},
                    ],
                }
            }
        return {"findScene": None}

    def test_swapped_pair_reuses_visual_evidence_and_corrects_audio_offset(self):
        cache = analyzer.AnalysisCache(self.cache_dir)
        def analyze(ids, check, offset=0):
            return backend.analyze_scene({}, {
                "scene_id": "42", "file_ids": ids, "check": check, "offset_sec": offset,
                "num_windows": 1, "window_sec": 1,
            }, gql_fn=self._mock_gql, cache=cache)["pairs"]["11:12"]

        visual = analyze(["12", "11"], "align")
        self.assertIn("picture_samples", visual)
        self.assertIn("recommendation", visual)
        self.assertNotIn("13", visual["recommendation"].get("damaged_file_ids", []))
        first = analyze(["11", "12"], "audio", 0.1)
        self.assertEqual(first["audio"]["offset_sec"], 0.1)
        second = analyze(["12", "11"], "audio", 0.25)
        self.assertEqual(second["audio"]["offset_sec"], -0.25)
        self.assertEqual(second["picture_samples"], visual["picture_samples"])

    def test_prepare_and_cleanup_with_missing_file(self):
        cache = analyzer.AnalysisCache(self.cache_dir)
        out = backend.handle_request(
            {"args": {"mode": "prepare", "scene_id": "42"}},
            gql_fn=self._mock_gql,
            cache=cache,
            streams_dir=self.streams_dir,
        )
        self.assertIn("11", out["streams"])
        self.assertIn("12", out["streams"])
        self.assertEqual(out["missing"], ["13"])
        self.assertIn("bit_rate", out["audio_info"]["11"])

        cleaned = backend.handle_request(
            {"args": {"mode": "cleanup", "scene_id": "42"}},
            gql_fn=self._mock_gql,
            cache=cache,
            streams_dir=self.streams_dir,
        )
        self.assertEqual(cleaned["cleaned"], 2)

    def test_rejects_file_ids_outside_scene_and_client_paths(self):
        cache = analyzer.AnalysisCache(self.cache_dir)
        with self.assertRaises(ValueError):
            backend.handle_request(
                {"args": {"mode": "analyze", "scene_id": "42", "file_ids": ["999"], "check": "quick"}},
                gql_fn=self._mock_gql,
                cache=cache,
            )

        with self.assertRaises(ValueError):
            backend.handle_request(
                {"args": {"mode": "analyze", "scene_id": "42", "path": "/etc/passwd", "check": "quick"}},
                gql_fn=self._mock_gql,
                cache=cache,
            )

    def test_analyze_quick_preserves_partial_success_with_offline_file(self):
        cache = analyzer.AnalysisCache(self.cache_dir)
        rep = backend.handle_request(
            {"args": {"mode": "analyze", "scene_id": "42", "check": "quick", "refresh": True}},
            gql_fn=self._mock_gql,
            cache=cache,
        )
        self.assertEqual(rep["scene_id"], "42")
        self.assertEqual(rep["missing"], ["13"])
        self.assertEqual(rep["files"]["11"]["quick"]["finding"], "no_issue_detected")
        self.assertEqual(rep["files"]["12"]["quick"]["finding"], "no_issue_detected")
        self.assertEqual(rep["recommendation"]["decision"], "review_manually")

        # Verify cache is in private_cache, NOT in streams_dir
        self.assertTrue(os.path.isdir(self.cache_dir))
        self.assertGreater(len(os.listdir(self.cache_dir)), 0)

    def test_fingerprints_and_cancel_modes(self):
        cache = analyzer.AnalysisCache(self.cache_dir)
        fp_res = backend.handle_request(
            {"args": {"mode": "fingerprints", "scene_id": "42"}},
            gql_fn=self._mock_gql,
            cache=cache,
        )
        self.assertIn("11", fp_res["fingerprints"])
        self.assertIn("mtime_ns", fp_res["fingerprints"]["11"])
        self.assertEqual(fp_res["missing"], ["13"])

        cancel_res = backend.handle_request(
            {"args": {"mode": "cancel", "job_id": "test_job_1"}},
            gql_fn=self._mock_gql,
            cache=cache,
        )
        self.assertEqual(cancel_res["cancelled_job_id"], "test_job_1")
        flag = os.path.join(self.cache_dir, "cancel_test_job_1.flag")
        self.assertTrue(os.path.isfile(flag))
        os.unlink(flag)


class TestQueueAndState(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="sc_state_test_")
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.conn = {"Dir": self.dir}
        self.cache = analyzer.AnalysisCache(os.path.join(self.dir, "cache"))

    def _file(self, fid, content):
        path = os.path.join(self.dir, f"{fid}.mp4")
        with open(path, "wb") as f:
            f.write(content)
        return {"id": fid, "path": path, "basename": f"{fid}.mp4", "size": len(content)}

    def test_accepted_list_updates_are_merged_and_validated(self):
        def call(**args):
            return backend.handle_request({"server_connection": self.conn, "args": {"mode": "accepted", **args}},
                                          cache=self.cache)
        self.assertEqual(call(), {})
        call(changes={"1": {"acceptedAt": 1, "junk": 2}})
        call(changes={"1": {"acceptedAt": 9}, "2": {"acceptedAt": 5}}, only_missing=True)
        self.assertEqual(call(), {"1": {"acceptedAt": 1}, "2": {"acceptedAt": 5}})
        self.assertEqual(call(changes={"1": None}), {"2": {"acceptedAt": 5}})
        with open(backend.accepted_path(self.conn), "w") as f:
            f.write("{broken")
        with self.assertRaises(ValueError):
            call(changes={"3": {}})
        with open(backend.accepted_path(self.conn)) as f:
            self.assertEqual(f.read(), "{broken")

    def test_identical_files_get_a_verdict_from_hashes_alone(self):
        data = os.urandom(300_000)
        # Same size as the others, but one byte differs outside the sampled parts.
        near = bytearray(data)
        near[80_000] ^= 1
        files = [self._file("1", data), self._file("2", data), self._file("3", bytes(near))]
        def gql(*_):
            return {"findScene": {"id": "7", "files": files[:count]}}
        count = 2
        rep = backend.analyze_scene(self.conn, {"scene_id": "7", "check": "hash"}, gql, self.cache)
        self.assertEqual(rep["recommendation"]["decision"], "identical")
        self.assertEqual(backend.plan_steps(rep, ["1", "2"], True), [])
        count = 3
        rep = backend.analyze_scene(self.conn, {"scene_id": "7", "check": "hash"}, gql, self.cache)
        self.assertEqual(rep["duplicates"], {"2": "1"})
        self.assertNotEqual(rep["recommendation"]["decision"], "identical")
        self.assertEqual([s[1] for s in backend.plan_steps(rep, ["1", "2", "3"], False)],
                         [["1"], ["3"], ["1", "3"], ["1", "3"]])

    def test_links_to_one_file_are_reported_as_shared(self):
        real = self._file("1", b"x" * 5000)
        soft, hard = os.path.join(self.dir, "soft.mp4"), os.path.join(self.dir, "hard.mp4")
        os.symlink(real["path"], soft)
        self.assertEqual(backend.shared_files([real, {"id": "2", "path": soft}]), {"1": "2", "2": "1"})
        os.link(real["path"], hard)
        self.assertEqual(backend.shared_files([real, {"id": "3", "path": hard}]), {})

    def test_window_settings_are_read_and_separate_cached_results(self):
        def gql(conf):
            return lambda *_: {"configuration": {"plugins": {"sceneCompare": conf}}}
        self.assertEqual(backend.load_window_settings({}, gql({})), (5, 4.0))
        self.assertEqual(backend.load_window_settings({}, gql({"sampleWindows": 8, "sampleWindowSeconds": 99})), (8, 10.0))
        self.assertEqual(backend._window_check("align", (5, 4.0)), "align")
        self.assertNotEqual(backend._window_check("align", (8, 4.0)), "align")

    def test_queue_reads_every_page_and_skips_accepted_scenes(self):
        data = os.urandom(1000)
        files = [self._file("1", data), self._file("2", data)]
        scenes = [{"id": str(n), "files": files} for n in range(5)]
        def gql(_conn, query, variables=None):
            if "findScenes" not in query:
                return {}
            start = (variables["page"] - 1) * variables["per_page"]
            return {"findScenes": {"count": 5, "scenes": scenes[start:start + variables["per_page"]]}}
        self.assertEqual(len(backend.fetch_queue({}, gql, per_page=2)), 5)
        backend.update_accepted(self.conn, {"0": {"fileFingerprint": "1:1000|2:1000"}, "1": {"fileFingerprint": "old"}})
        out = backend.analyze_queue(self.conn, gql_fn=gql, cache=self.cache)
        self.assertEqual(out, {"scenes": 4, "failed": 0})
        status = backend.queue_status(self.conn, gql, self.cache)
        self.assertEqual(status["3"], {"ready": True, "decision": "identical", "keep": "1"})


if __name__ == "__main__":
    unittest.main()
