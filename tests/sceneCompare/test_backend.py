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


if __name__ == "__main__":
    unittest.main()
