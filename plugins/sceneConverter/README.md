# Scene Converter 0.1.0

Makes a playable MP4 next to videos that browsers cannot play, such as WMV, AVI or FLV. The new file is added to the same scene and becomes its primary file. The original is never changed or deleted. Once you have checked the result, delete the original yourself, for example with Scene Compare.

Requires Linux, Python 3.10+, ffmpeg with libx264, and write access to the video folders. The queue is kept in a sibling directory named `.sceneConverter-data`. Set SCENE_CONVERTER_DATA to change it.

## Use

- **One scene**: open its **File Info** tab and press **Make playable copy**. The button only appears if the scene has no playable file.
- **Many scenes**: open **Settings → Tools → Scene Converter**, or visit `/plugins/scene-converter`. Videos are grouped by format. Tick groups, or open **Show scenes** to pick single ones.
- **Tasks**: under **Settings → Tasks → Plugin Tasks**, **Find incompatible videos** writes the list to the Stash log and changes nothing. **Convert all incompatible videos** queues everything on that list, except videos that failed before. Use **Retry** on the page for those. **Convert only videos that need no re-encoding** does the same for videos whose picture can be copied, which is fast and keeps the quality. The page has a button for this too. If such a video turns out to need re-encoding, for example because it is 10-bit H.264, it is skipped and marked **Failed**. **Retry** then re-encodes it.

Conversions run in the Stash task queue, one file at a time. After each file, Stash scans only that file, then the plugin merges it. Other tasks can run in between. **Stop** keeps the queue, **Resume** continues it. If Stash restarts, press **Resume** or run the **Resume conversions** task. An unfinished file is started again.

## What counts as playable

The rules follow what Stash offers as a direct stream: H.264 or HEVC in MP4 or MKV, VP8 in WebM or MKV, VP9 or AV1 in MP4, WebM or MKV, with audio the browser supports. MKV files with AC3 or DTS audio, for example, are listed. HEVC playback depends on the browser and hardware. If yours cannot play it, turn on **Treat HEVC as unplayable** in the plugin settings.

A scene is skipped if any of its files is playable, even if that is not the primary file.

## How files are converted

- If only the container or the audio is the problem, the picture is copied without quality loss. This is common for MPEG-TS and for AC3 or DTS audio.
- Otherwise the picture is encoded as H.264 at CRF 20 with the medium preset. Both can be changed in the plugin settings.
- AAC, MP3 and Opus audio is copied, other audio becomes AAC. All audio tracks are kept.
- Text subtitles are kept, without ASS styling. Image subtitles do not fit into MP4, and the result says so.
- Resolution is kept and interlaced video is deinterlaced. HDR video that would need encoding is skipped, because its colours would be wrong.

`video.wmv` becomes `video.mp4`, or `video.playable.mp4` if that name is taken. Existing files are never overwritten. The new file gets the modification time of the original.

Before a file is added, its length and audio tracks are compared with the original. If a part is missing, the scene is marked **Failed** and stays as it was. If ffmpeg reported errors in the original, or the original does not state its length, the result says so. Check those before you delete anything.

## What happens to the scene

Title, tags, performers, rating, markers, play history and cover stay. Stash links previews, sprites and marker previews to the primary file, so the plugin asks Stash to generate the kinds that the scene had before.

## Why not Stash's own transcodes

**Tasks → Generate → Transcodes** stores its files in the generated folder under a hash. It uses a fast, lower quality preset, can reduce the resolution and drops audio it does not know. Moving those files into the library would mean working around Stash, and the result would be a poor replacement for the original.

## Tests

`STASH_BIN=/path/to/stash-linux python3 tests/sceneConverter/test_stash.py` starts a temporary Stash and converts generated videos. Set NODE_PATH to a folder with playwright to include the page.
