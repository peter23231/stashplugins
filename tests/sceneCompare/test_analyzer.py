#!/usr/bin/env python3
"""Unit and synthetic FFmpeg fixture tests for SceneCompare analyzer.py."""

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


def _run_ffmpeg(args):
    cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", "-y"] + args
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {proc.stderr}")


class TestRecommendationEngine(unittest.TestCase):
    """Phase 4: Deterministic, order-independent recommendation rules."""

    def _entry(self, fid, w=1920, h=1080, size=1000, finding="no_issue_detected", full=True, repeat=0.0):
        e = {
            "probe": {
                "state": "done",
                "size": size,
                "video_streams": [{"width": w, "height": h}],
                "audio_streams": [{"language": "en", "channels": 2}],
            },
            "motion": {"state": "done", "near_repeat_ratio": repeat, "repeat_evidence_sec": [10.0]},
        }
        if finding is not None:
            key = "full" if full else "quick"
            e[key] = {
                "state": "done",
                "coverage": "continuous" if full else "sampled",
                "finding": finding,
                "video_last_pts": 100.0 if finding == "no_issue_detected" else 80.0,
                "expected_video_duration": 100.0,
            }
        return e

    def test_unchecked_abstains_review_manually(self):
        files = {
            "1": self._entry("1", finding=None),
            "2": self._entry("2", finding="no_issue_detected"),
        }
        rec = analyzer.recommend(files)
        self.assertEqual(rec["decision"], "review_manually")
        self.assertIn("missing_integrity_data", rec["reason_codes"])
        self.assertTrue(rec["provisional"])

    def test_damaged_prefers_healthy_order_independent(self):
        files_ab = {
            "10": self._entry("10", w=800, h=600, finding="damaged"),
            "20": self._entry("20", w=800, h=600, finding="no_issue_detected"),
        }
        files_ba = {
            "20": files_ab["20"],
            "10": files_ab["10"],
        }
        pairs = {"10:20": self._compared_pair()}
        r1 = analyzer.recommend(files_ab, pairs)
        r2 = analyzer.recommend(files_ba, pairs)
        self.assertEqual(r1["decision"], "prefer_file")
        self.assertEqual(r1["preferred_file_id"], "20")
        self.assertEqual(r1["preferred_file_id"], r2["preferred_file_id"])
        self.assertEqual(r1["decision"], r2["decision"])
        self.assertIn("confirmed_damage_avoided", r1["reason_codes"])

    def test_damage_requires_real_visual_comparison(self):
        files = {"1": self._entry("1", finding="damaged"), "2": self._entry("2")}
        for pair in ({}, {"audio": {"state": "done"}}, {"align": {"state": "done", "confidence": "high"}}):
            rec = analyzer.recommend(files, {"1:2": pair})
            self.assertEqual(rec["decision"], "review_manually")
            self.assertIn(["1", "2"], rec["untested_pairs"])
            self.assertIsNone(rec["preferred_file_id"])
        pair = self._compared_pair()
        pair["picture_samples"]["letterbox_differs"] = True
        self.assertEqual(analyzer.recommend(files, {"1:2": pair})["decision"], "review_manually")

    def test_no_healthy_survivor(self):
        for finding in ("damaged", "suspect", "inconclusive"):
            files = {"1": self._entry("1", finding="damaged"), "2": self._entry("2", finding=finding)}
            rec = analyzer.recommend(files, {"1:2": self._compared_pair()})
            self.assertEqual(rec["decision"], "review_manually")

    def test_three_file_damage_requires_all_pairs_and_no_metadata_tiebreak(self):
        files = {
            "1": self._entry("1", w=640, h=480, finding="no_issue_detected"),
            "2": self._entry("2", w=800, h=600, finding="damaged"),
            "3": self._entry("3", w=800, h=600, finding="no_issue_detected"),
        }
        rec = analyzer.recommend(files, pairs_by_key={"1:3": {"align": {"state": "done", "confidence": "high"}}})
        self.assertEqual(rec["decision"], "review_manually")
        self.assertIsNone(rec["preferred_file_id"])
        pairs = {k: self._compared_pair() for k in ("1:2", "1:3", "2:3")}
        self.assertIsNone(analyzer.recommend(files, pairs)["preferred_file_id"])
        self.assertIn(["1", "2"], rec["untested_pairs"])
        self.assertIn(["2", "3"], rec["untested_pairs"])

    def _compared_pair(self, edge_a=12.0, edge_b=12.0, blk_a=1.0, blk_b=1.0, rms=1.5, **extra):
        pair = {
            "align": {"state": "done", "confidence": "high", "drift_or_cut_detected": False},
            "picture_samples": {
                "state": "done",
                "luma_rms_diff": rms,
                "metrics_a": {"edge_energy": edge_a, "high_freq_energy": 10.0, "blockiness_ratio": blk_a},
                "metrics_b": {"edge_energy": edge_b, "high_freq_energy": 10.0, "blockiness_ratio": blk_b},
                "aspect_ratio_differs": False,
                "letterbox_differs": False,
            },
        }
        pair["audio"] = {"state": "done", "track_diff": False}
        pair.update(extra)
        return pair

    def test_no_premature_recommendation_without_footage_comparison(self):
        # Equal resolutions, both fully verified, NO alignment/picture comparison -> MUST abstain
        eq_files = {
            "1": self._entry("1", w=1920, h=1080, size=2_000_000, finding="no_issue_detected"),
            "2": self._entry("2", w=1920, h=1080, size=1_200_000, finding="no_issue_detected"),
        }
        r_eq = analyzer.recommend(eq_files)
        self.assertEqual(r_eq["decision"], "review_manually")
        self.assertTrue(r_eq["provisional"])
        self.assertIn("footage_not_compared", r_eq["reason_codes"])

        # Different resolutions, both fully verified, NO alignment/picture comparison -> MUST abstain
        diff_files = {
            "1": self._entry("1", w=1920, h=1080, finding="no_issue_detected"),
            "2": self._entry("2", w=1280, h=720, finding="no_issue_detected"),
        }
        r_diff = analyzer.recommend(diff_files)
        self.assertEqual(r_diff["decision"], "review_manually")
        self.assertTrue(r_diff["provisional"])
        self.assertIn("footage_not_compared", r_diff["reason_codes"])

    def test_upscaled_blocky_file_does_not_beat_clean_original(self):
        files = {
            "1": self._entry("1", w=1920, h=1080, finding="no_issue_detected"),
            "2": self._entry("2", w=1280, h=720, finding="no_issue_detected"),
        }
        # File 1 is higher res but blockier and no sharper than File 2
        pairs = {"1:2": self._compared_pair(edge_a=10.0, edge_b=11.0, blk_a=1.35, blk_b=1.02, rms=4.5)}
        rec = analyzer.recommend(files, pairs)
        self.assertEqual(rec["decision"], "prefer_file")
        self.assertEqual(rec["preferred_file_id"], "2")
        self.assertIn("cleaner_picture_less_blocking", rec["reason_codes"])

    def test_unique_content_or_tracks_overrides_damaged_preference(self):
        files = {
            "1": self._entry("1", w=800, h=600, finding="damaged"),
            "2": self._entry("2", w=800, h=600, finding="no_issue_detected"),
        }
        pairs = {
            "1:2": {
                "align": {"state": "done", "confidence": "high", "extra_start_a_sec": 12.0},
                "audio": {"state": "done", "track_diff": True, "track_count_a": 2, "track_count_b": 1},
            }
        }
        rec = analyzer.recommend(files, pairs)
        self.assertEqual(rec["decision"], "review_manually")
        self.assertIn("unique_footage_detected", rec["reason_codes"])
        self.assertIn("unique_tracks_detected", rec["reason_codes"])
        self.assertEqual(rec["damaged_file_ids"], ["1"])

    def test_conflicting_audio_video_winners_abstains(self):
        files = {
            "1": self._entry("1", w=1920, h=1080, finding="no_issue_detected"),
            "2": self._entry("2", w=1280, h=720, finding="no_issue_detected"),
        }
        pairs = {
            "1:2": self._compared_pair(
                edge_a=18.0, edge_b=12.0, blk_a=1.0, blk_b=1.0, rms=5.0,
                audio={
                    "state": "done",
                    "track_diff": False,
                    "measured_a": {"approx_bandwidth_hz": 4000},
                    "measured_b": {"approx_bandwidth_hz": 16000},
                },
            )
        }
        rec = analyzer.recommend(files, pairs)
        self.assertEqual(rec["decision"], "review_manually")
        self.assertIn("conflicting_audio_video_winners", rec["reason_codes"])

    def test_similar_in_samples_reports_space_saved(self):
        files = {
            "1": self._entry("1", w=1920, h=1080, size=2_000_000, finding="no_issue_detected"),
            "2": self._entry("2", w=1920, h=1080, size=1_200_000, finding="no_issue_detected"),
        }
        pairs = {"1:2": self._compared_pair(edge_a=12.0, edge_b=12.1, blk_a=1.0, blk_b=1.01, rms=0.8)}
        rec = analyzer.recommend(files, pairs)
        self.assertEqual(rec["decision"], "similar_in_samples")
        self.assertEqual(rec["smaller_file_id"], "2")
        self.assertEqual(rec["space_saved_bytes"], 800_000)
        self.assertFalse(rec["provisional"])

    def test_byte_identical_only_with_sha256(self):
        files = {
            "1": self._entry("1", finding="no_issue_detected"),
            "2": self._entry("2", finding="no_issue_detected"),
        }
        files["1"]["sha256"] = "abc123"
        files["2"]["sha256"] = "abc123"
        rec = analyzer.recommend(files)
        self.assertEqual(rec["decision"], "identical")


    def test_identical_copies_are_judged_once(self):
        files = {fid: self._entry(fid) for fid in ("1", "2", "3")}
        for fid in ("1", "2"):
            files[fid]["sha256"] = "abc"
        rec = analyzer.recommend(files, {"1:3": self._compared_pair(edge_a=18.0)})
        self.assertEqual((rec["decision"], rec["preferred_file_id"]), ("prefer_file", "1"))
        self.assertEqual(rec["identical_copies"], {"2": "1"})

    def test_same_physical_file_is_never_offered_for_deletion(self):
        files = {fid: self._entry(fid) for fid in ("1", "2")}
        files["1"].update(sha256="abc", same_file_as="2")
        files["2"].update(sha256="abc", same_file_as="1")
        rec = analyzer.recommend(files)
        self.assertEqual(rec["decision"], "review_manually")
        self.assertEqual(rec["reason_codes"], ["same_physical_file"])

    def test_three_files_pick_undefeated_copy(self):
        files = {fid: self._entry(fid, size=int(fid) * 100) for fid in ("1", "2", "3")}
        pairs = {"1:2": self._compared_pair(edge_a=18.0), "1:3": self._compared_pair(edge_a=18.0),
                 "2:3": self._compared_pair()}
        rec = analyzer.recommend(files, pairs)
        self.assertEqual((rec["decision"], rec["preferred_file_id"]), ("prefer_file", "1"))
        # Two equally good copies that both beat the third
        pairs["1:2"] = self._compared_pair()
        pairs["2:3"] = self._compared_pair(edge_a=18.0)
        rec = analyzer.recommend(files, pairs)
        self.assertEqual((rec["decision"], rec["smaller_file_id"]), ("similar_in_samples", "1"))
        self.assertEqual(rec["candidate_file_ids"], ["1", "2"])
        # An uncompared rival blocks the verdict
        del pairs["1:3"], pairs["2:3"]
        self.assertEqual(analyzer.recommend(files, pairs)["decision"], "review_manually")

    def test_sharper_but_blockier_copy_needs_review(self):
        files = {fid: self._entry(fid) for fid in ("1", "2")}
        rec = analyzer.recommend(files, {"1:2": self._compared_pair(edge_a=18.0, blk_a=1.4)})
        self.assertEqual(rec["reason_codes"], ["detail_blocking_tradeoff"])


class TestCacheBehavior(unittest.TestCase):
    def test_cache_invalidation_and_never_caches_failed(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = analyzer.AnalysisCache(tmp)
            self.assertFalse(cache.set("bad", {"state": "failed", "error": "boom"}))
            self.assertIsNone(cache.get("bad"))

            self.assertTrue(cache.set("good", {"state": "done", "val": 42}))
            self.assertEqual(cache.get("good")["val"], 42)
            self.assertGreaterEqual(cache.clear(), 1)
            self.assertIsNone(cache.get("good"))


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg/ffprobe required")
class TestSyntheticFixtures(unittest.TestCase):
    """End-to-end synthetic FFmpeg fixture tests covering Phases 1, 2, and 3."""

    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.mkdtemp(prefix="sc_test_")

        # 1. Clean 8s fast-start moving 30fps MP4 with 440Hz tone (path includes space)
        cls.clean_30 = os.path.join(cls.tmpdir, "clean 30fps.mp4")
        _run_ffmpeg([
            "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=8",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=8",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
            cls.clean_30,
        ])

        # 2. Zero-filled final media bytes (copy of clean_30 with last 45% zeroed while preserving moov at start)
        cls.zero_tail = os.path.join(cls.tmpdir, "zero_tail.mp4")
        shutil.copyfile(cls.clean_30, cls.zero_tail)
        sz = os.path.getsize(cls.zero_tail)
        zero_start = int(sz * 0.55)
        with open(cls.zero_tail, "r+b") as f:
            f.seek(zero_start)
            f.write(b"\x00" * (sz - zero_start))

        # 3. True 60fps moving video (4s)
        cls.true_60 = os.path.join(cls.tmpdir, "true_60.mp4")
        _run_ffmpeg([
            "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=60:duration=4",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            cls.true_60,
        ])

        # 4. Doubled 30fps -> 60fps (each 30fps frame duplicated)
        cls.doubled_60 = os.path.join(cls.tmpdir, "doubled_60.mp4")
        _run_ffmpeg([
            "-i", cls.clean_30, "-t", "4",
            "-vf", "fps=60",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-an",
            cls.doubled_60,
        ])

        # 5. Static footage (4s solid moving-free color)
        cls.static_mp4 = os.path.join(cls.tmpdir, "static.mp4")
        _run_ffmpeg([
            "-f", "lavfi", "-i", "color=c=gray:size=320x180:rate=30:duration=4",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            cls.static_mp4,
        ])

        # 6. Offset pair: trim first 2.0s from clean_30 (so B_time = A_time - 2.0s)
        cls.trimmed_intro = os.path.join(cls.tmpdir, "trimmed_intro.mp4")
        _run_ffmpeg([
            "-ss", "2.0", "-i", cls.clean_30,
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k",
            cls.trimmed_intro,
        ])

        # 7. Audio longer than video (video 4s, audio 7s)
        cls.audio_longer = os.path.join(cls.tmpdir, "audio_longer.mp4")
        _run_ffmpeg([
            "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=4",
            "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=44100:duration=7",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k",
            cls.audio_longer,
        ])

        # 8. Valid VFR file (selectively drop frames preserving source timestamps)
        cls.vfr_mp4 = os.path.join(cls.tmpdir, "valid_vfr.mp4")
        _run_ffmpeg([
            "-i", cls.clean_30, "-t", "5",
            "-vf", "select='not(eq(mod(n\\,5)\\,0))'",
            "-fps_mode", "passthrough",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-an",
            cls.vfr_mp4,
        ])

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmpdir, ignore_errors=True)

    def test_probe_clean_and_missing(self):
        p = analyzer.probe_file(self.clean_30)
        self.assertEqual(p["state"], "done")
        self.assertEqual(p["video_streams"][0]["width"], 320)
        self.assertEqual(p["audio_streams"][0]["sample_rate"], 44100)

        m = analyzer.probe_file(os.path.join(self.tmpdir, "does_not_exist.mp4"))
        self.assertEqual(m["state"], "failed")
        self.assertEqual(m["reason"], "file_missing")

    def test_date_sources_are_distinct(self):
        from types import SimpleNamespace
        st = SimpleNamespace(st_birthtime=123, st_mtime=456, st_ctime=789)
        dates = analyzer.file_dates("unused", st, [{"tags": {"creation_time": "2020-01-01T00:00:00Z"}}])
        self.assertEqual(dates["birth_time"], 123)
        self.assertEqual(dates["modified_time"], 456)
        self.assertEqual(dates["media_created"], "2020-01-01T00:00:00Z")
        st.st_birthtime = 0
        self.assertIsNone(analyzer.file_dates("unused", st, [])["birth_time"])
        self.assertIn("dates", analyzer.probe_file(self.clean_30))

    def test_zero_filled_tail_detected_as_damaged(self):
        res_full = analyzer.verify_full(self.zero_tail)
        self.assertEqual(res_full["state"], "done")
        self.assertEqual(res_full["coverage"], "continuous")
        self.assertEqual(res_full["finding"], "damaged")
        self.assertIn("video_early_stop", res_full["reasons"])
        self.assertLess(res_full["video_last_pts"], 6.5)

        res_quick = analyzer.quick_check(self.zero_tail)
        self.assertEqual(res_quick["state"], "done")
        self.assertIn(res_quick["finding"], ("damaged", "suspect"))

    def test_valid_vfr_passes_full_verify_and_detects_vfr(self):
        full = analyzer.verify_full(self.vfr_mp4)
        self.assertEqual(full["state"], "done")
        self.assertEqual(full["finding"], "no_issue_detected")

        motion = analyzer.sample_motion(self.vfr_mp4, num_windows=2, window_sec=2.5)
        self.assertEqual(motion["state"], "done")
        self.assertTrue(motion["is_vfr"])

    def test_audio_longer_than_video_flagged_without_false_corruption(self):
        full = analyzer.verify_full(self.audio_longer)
        self.assertEqual(full["state"], "done")
        self.assertIn("audio_longer_than_video", full["reasons"])

    def test_static_footage_excluded_from_repeat_denominator(self):
        motion = analyzer.sample_motion(self.static_mp4, num_windows=2, window_sec=2.0)
        self.assertEqual(motion["state"], "done")
        self.assertEqual(motion["moving_transitions"], 0)
        self.assertIsNone(motion["near_repeat_ratio"])

    def test_true_60_vs_doubled_60_motion_pair(self):
        m30 = analyzer.sample_motion(self.clean_30, num_windows=2, window_sec=2.0)
        m_dup = analyzer.sample_motion(self.doubled_60, num_windows=2, window_sec=2.0)
        m_true = analyzer.sample_motion(self.true_60, num_windows=2, window_sec=2.0)

        mp_dup = analyzer.analyze_motion_pair(self.clean_30, self.doubled_60, m30, m_dup, {"offset_sec": 0.0})
        self.assertTrue(mp_dup["applicable"])
        self.assertEqual(mp_dup["classification"], "repeats_observed")

        mp_true = analyzer.analyze_motion_pair(self.clean_30, self.true_60, m30, m_true, {"offset_sec": 0.0})
        self.assertTrue(mp_true["applicable"])
        self.assertEqual(mp_true["classification"], "distinct_intermediate_motion")

    def test_alignment_offset_and_swap_sign(self):
        # clean_30 vs trimmed_intro (trimmed_intro starts at 2.0s of clean_30 => B_time = A_time - 2.0)
        ab = analyzer.align_pair(self.clean_30, self.trimmed_intro, max_offset_sec=5.0, num_windows=2, window_sec=2.0)
        self.assertIn(ab["confidence"], ("high", "medium"))
        self.assertAlmostEqual(ab["offset_sec"], -2.0, delta=0.25)

        ba = analyzer.align_pair(self.trimmed_intro, self.clean_30, max_offset_sec=5.0, num_windows=2, window_sec=2.0)
        self.assertIn(ba["confidence"], ("high", "medium"))
        self.assertAlmostEqual(ba["offset_sec"], 2.0, delta=0.25)

    def test_verify_full_immediate_cancellation(self):
        res = analyzer.verify_full(self.clean_30, cancel_check=lambda: True)
        self.assertEqual(res["state"], "cancelled")
        self.assertIn("cancelled", res["reasons"])

    def test_full_size_detail_separates_original_from_upscale(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = {n: os.path.join(tmp, n + ".mp4") for n in ("hd", "sd", "up", "blocky")}
            enc = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
            _run_ffmpeg(["-f", "lavfi", "-i", "mandelbrot=size=1920x1080:rate=5:end_pts=60", "-t", "2",
                         *enc, "-crf", "14", paths["hd"]])
            _run_ffmpeg(["-i", paths["hd"], "-vf", "scale=854:480", *enc, "-crf", "16", paths["sd"]])
            _run_ffmpeg(["-i", paths["sd"], "-vf", "scale=1920:1080", *enc, "-crf", "16", paths["up"]])
            _run_ffmpeg(["-i", paths["hd"], *enc, "-crf", "45", paths["blocky"]])

            def verdict(a, b):
                pic = analyzer.compare_picture_samples(paths[a], paths[b], alignment={
                    "offset_sec": 0.0, "evidence_timestamps": [0.5, 1.0]})
                files = {}
                for fid, name in (("1", a), ("2", b)):
                    files[fid] = {"probe": analyzer.probe_file(paths[name]),
                                  "full": {"state": "done", "finding": "no_issue_detected"}}
                return analyzer.recommend(files, {"1:2": {
                    "align": {"state": "done", "confidence": "high"}, "picture_samples": pic,
                    "audio": {"state": "done"}}})

            for rival in ("sd", "up", "blocky"):
                self.assertEqual(verdict("hd", rival)["preferred_file_id"], "1", rival)
                self.assertEqual(verdict(rival, "hd")["preferred_file_id"], "2", rival)
            upscale = verdict("up", "sd")
            self.assertEqual(upscale["decision"], "similar_in_samples")
            self.assertIn("possible_upscale_no_detail_gain", [w["code"] for w in upscale["warnings"]])

    def test_picture_and_audio_comparison(self):
        pic = analyzer.compare_picture_at(self.clean_30, self.trimmed_intro, 3.0, 1.0, include_stills=True)
        self.assertEqual(pic["state"], "done")
        self.assertLess(pic["luma_rms_diff"], 15.0)
        self.assertTrue(pic["still_a"].startswith("data:image/png;base64,"))

        aud = analyzer.compare_audio(self.clean_30, self.trimmed_intro, offset_sec=-2.0)
        self.assertEqual(aud["state"], "done")
        self.assertIsNotNone(aud["loudness_match_db_b"])
        self.assertAlmostEqual(aud["loudness_match_db_b"], 0.0, delta=2.0)


if __name__ == "__main__":
    unittest.main()
