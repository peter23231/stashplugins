"""Conversion cases that need no Stash, only ffmpeg."""

import array
import contextlib
import itertools
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

Path = pathlib.Path
sys.path.insert(
    0, str(Path(__file__).resolve().parents[2] / "plugins" / "sceneConverter")
)
import backend
import convert

TOOLS = ("ffmpeg", "ffprobe")
SETTINGS = {"hevc": False, "crf": 23, "preset": "ultrafast"}
X264 = ("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p")


class ConvertTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def source(self, name, *options, inputs=(), rate=25):
        path = self.root / name
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-y"]
            + ["-f", "lavfi", "-i", f"testsrc2=size=320x180:rate={rate}"]
            + ["-f", "lavfi", "-i", "sine", *inputs, "-t", "4", *options, path],
            check=True,
        )
        return str(path)

    def convert(self, source, **settings):
        target = str(self.root / ".scene-1.converting")
        notes = convert.make(
            TOOLS, source, target, {**SETTINGS, **settings}, lambda _: None
        )
        info = convert.probe("ffprobe", target)
        self.assertAlmostEqual(convert.length(info), 4, delta=0.3)
        return info, " · ".join(notes)

    def picture(self, info):
        return convert.streams(info, "video")[0]

    def test_wmv(self):
        info, notes = self.convert(
            self.source("a.wmv", "-c:v", "wmv2", "-c:a", "wmav2")
        )
        video = self.picture(info)
        self.assertEqual((video["codec_name"], video["pix_fmt"]), ("h264", "yuv420p"))
        self.assertAlmostEqual(convert.ratio(video["avg_frame_rate"]), 25, delta=0.5)
        self.assertEqual(int(video["nb_frames"]), 100)
        self.assertEqual(convert.streams(info, "audio")[0]["codec_name"], "aac")
        self.assertNotIn("errors", notes)

    def test_reordered_avi(self):
        """H.264 with B-frames in AVI has no usable display times to copy."""
        medium = ("-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "libmp3lame")
        info, notes = self.convert(self.source("b.avi", *medium, "-bf", "3"))
        self.assertIn("converted", notes)
        info, notes = self.convert(self.source("n.avi", *medium, "-bf", "0"))
        self.assertIn("without quality loss", notes)
        self.assertEqual(int(self.picture(info)["nb_frames"]), 100)

    def test_ten_bit(self):
        ten = ("-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-c:a", "aac")
        info, _ = self.convert(self.source("ten.mkv", *ten))
        self.assertEqual(self.picture(info)["pix_fmt"], "yuv420p")
        hdr = self.source("hdr.mkv", *ten, "-vf", "setparams=color_trc=smpte2084")
        with self.assertRaisesRegex(convert.Failed, "HDR"):
            self.convert(hdr)

    def test_hevc(self):
        source = self.source(
            "h.mkv", "-c:v", "libx265", "-x265-params", "log-level=none", "-c:a", "aac"
        )
        info, _ = self.convert(source)
        self.assertEqual(self.picture(info)["codec_tag_string"], "hvc1")
        info, _ = self.convert(source, hevc=True)
        self.assertEqual(self.picture(info)["codec_name"], "h264")

    def test_interlaced(self):
        source = self.source(
            "i.mpg",
            "-c:v",
            "mpeg2video",
            "-flags",
            "+ildct+ilme",
            "-vf",
            "setfield=tff",
            "-c:a",
            "mp2",
        )
        _, notes = self.convert(source)
        self.assertIn("Deinterlaced", notes)

    def test_tracks(self):
        subtitles = self.root / "s.srt"
        subtitles.write_text("1\n00:00:01,000 --> 00:00:02,000\nHello\n")
        source = self.source(
            "t.mkv",
            *X264,
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "1:a",
            "-map",
            "2:s",
            "-c:a:0",
            "ac3",
            "-c:a:1",
            "aac",
            "-c:s",
            "srt",
            "-metadata:s:a:1",
            "language=ger",
            inputs=("-i", subtitles),
        )
        info, notes = self.convert(source)
        audio = convert.streams(info, "audio")
        self.assertEqual([a["codec_name"] for a in audio], ["aac", "aac"])
        self.assertEqual(audio[1]["tags"]["language"], "ger")
        self.assertEqual(convert.streams(info, "subtitle")[0]["codec_name"], "mov_text")
        self.assertIn("without quality loss", notes)

    def test_picture_ends_first(self):
        """Old files often have more sound than picture. That is no conversion error."""
        info = {
            "format": {"duration": "60"},
            "streams": [{"codec_type": "video"}, {"codec_type": "audio"}],
        }
        result = {
            "format": {"duration": "60"},
            "streams": [
                {"codec_type": "video", "duration": "48"},
                {"codec_type": "audio", "duration": "60"},
            ],
        }
        self.assertIn("0:12 before the sound", convert.verify(info, result)[0])

    def test_no_channel_layout(self):
        """MKV and FLV do not store a layout for these, which AAC needs."""

        def layouts(path):
            return [
                (s["channels"], s.get("channel_layout", "unknown"))
                for s in convert.streams(convert.probe("ffprobe", path), "audio")
            ]

        speex = ("-c:a", "libspeex", "-ar", "16000", "-ac", "1")
        source = self.source("speex.flv", *X264, *speex)
        self.assertEqual(layouts(source), [(1, "unknown")])
        info, notes = self.convert(source)
        self.assertIn("without quality loss", notes)
        self.assertEqual(convert.streams(info, "audio")[0]["channels"], 1)

        # Six channels with different tones, then a track with a layout.
        tones = "|".join(f"sin({300 * n}*2*PI*t)/4" for n in range(1, 7))
        source = self.source(
            "six.mkv",
            *("-map", "0:v", "-map", "2:a", "-map", "3:a", *X264),
            *("-c:a:0", "pcm_s16le", "-c:a:1", "ac3"),
            inputs=("-f", "lavfi", "-i", f"aevalsrc={tones}:c=5.1")
            + ("-f", "lavfi", "-i", "sine,aformat=channel_layouts=5.1(side)"),
        )
        self.assertEqual(layouts(source), [(6, "unknown"), (6, "5.1(side)")])
        args, _ = convert.arguments(
            convert.probe("ffprobe", source), source, "x", True, SETTINGS, True
        )
        self.assertIn("-ac:a:0", args)
        self.assertNotIn("-ac:a:1", args)
        info, _ = self.convert(source)
        self.assertEqual([s["channels"] for s in convert.streams(info, "audio")], [6, 6])
        raw = subprocess.run(
            ["ffmpeg", "-v", "error", "-ss", "1", "-i", self.root / ".scene-1.converting"]
            + ["-t", "1", "-map", "0:a:0", "-ar", "48000", "-f", "s16le", "-"],
            capture_output=True,
            check=True,
        ).stdout
        samples = array.array("h", raw)
        # Zero crossings give the tone. The fourth channel is the bass, cut off by AAC.
        for channel in (0, 1, 2, 4, 5):
            part = samples[channel::6]
            crossings = sum((a < 0) != (b < 0) for a, b in itertools.pairwise(part))
            self.assertAlmostEqual(crossings / 2, 300 * (channel + 1), delta=30)

    def test_copy_only(self):
        ten = ("-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-c:a", "ac3")
        with self.assertRaisesRegex(convert.Failed, "needs re-encoding"):
            self.convert(self.source("ten.mkv", *ten), copy_only=1)
        _, notes = self.convert(
            self.source("ok.mkv", *X264, "-c:a", "ac3"), copy_only=1
        )
        self.assertIn("without quality loss", notes)

    def test_old_queue(self):
        with patch.object(backend, "DATA", self.root):
            with contextlib.closing(sqlite3.connect(self.root / "queue.sqlite")) as db:
                db.execute(
                    """CREATE TABLE jobs(scene TEXT PRIMARY KEY, title TEXT, path TEXT,
                         temp TEXT, output TEXT, state TEXT NOT NULL DEFAULT 'queued',
                         note TEXT, progress REAL, scans INTEGER NOT NULL DEFAULT 0,
                         size INTEGER, new_size INTEGER, changed REAL)"""
                )
                db.execute("INSERT INTO jobs(scene) VALUES('7')")
                db.commit()
            for _ in range(2):
                with contextlib.closing(backend.connect()) as db:
                    self.assertEqual(backend.rows(db, "queued")[0]["copy_only"], 0)

    def test_failures(self):
        source = self.source("cut.mkv", "-c:v", "mpeg4", "-q:v", "2", "-c:a", "aac")
        raw = Path(source).read_bytes()
        Path(source).write_bytes(raw[: len(raw) // 2])
        with self.assertRaisesRegex(convert.Failed, "damaged"):
            self.convert(source)
        Path(source).write_bytes(b"nothing")
        with self.assertRaisesRegex(convert.Failed, "cannot read"):
            self.convert(source)
        source = self.source("ok.wmv", "-c:v", "wmv2", "-c:a", "wmav2")
        with patch.object(convert.shutil, "disk_usage") as usage:
            usage.return_value.free = 1000
            with self.assertRaisesRegex(convert.Failed, "disk space"):
                self.convert(source)

    def test_rules(self):
        def file(container, video, audio):
            return {"format": container, "video_codec": video, "audio_codec": audio}

        for good in (
            ("mp4", "h264", "aac"),
            ("mp4", "h264", ""),
            ("webm", "vp9", "opus"),
            ("mp4", "hevc", "aac"),
            ("mp4", "av1", "opus"),
            ("matroska", "h264", "aac"),
            ("matroska", "hevc", "vorbis"),
        ):
            self.assertTrue(convert.playable(file(*good)), good)
        for bad in (
            ("wmv", "wmv3", "wmav2"),
            ("matroska", "mpeg4", "aac"),
            ("matroska", "hevc", "ac3"),
            ("matroska", "hevc", "flac"),
            ("mp4", "h264", "ac3"),
            ("mp4", "mpeg4", "aac"),
            ("avi", "h264", "mp3"),
        ):
            self.assertFalse(convert.playable(file(*bad)), bad)
        for container in ("mp4", "matroska"):
            self.assertFalse(
                convert.playable(file(container, "hevc", "aac"), hevc=True)
            )

    def test_free_name(self):
        source = self.root / "a.b.wmv"
        self.assertTrue(backend.free_name(source).endswith("/a.b.mp4"))
        (self.root / "a.b.mp4").touch()
        self.assertTrue(backend.free_name(source).endswith("/a.b.playable.mp4"))
        (self.root / "a.b.playable.mp4").symlink_to("missing")
        self.assertTrue(backend.free_name(source).endswith("/a.b.playable 2.mp4"))


if __name__ == "__main__":
    unittest.main()
