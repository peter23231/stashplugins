# Scene Health 0.0.1

Extract the sceneHealth directory into the Stash plugins directory, reload plugins and refresh your browser. Open **Settings → Tools → Scene Health** or visit `/plugins/scene-health`. Requires Linux, Python 3.10+ with SQLite, ffmpeg and ffprobe in PATH. The plugin needs write access to a private sibling directory named `.sceneHealth-data`. Set SCENE_HEALTH_DATA to change it. Use local persistent storage with working SQLite and file locks. Stash supplies its session cookie for GraphQL. STASH_API_KEY is an optional environment fallback.

## Start with Smart

- **Quick** probes headers and checks declared MP4 box boundaries against file size. A padded file can pass.
- **Smart** also checks for a zero-filled final MiB and decodes five windows, including the end. A failed sample locates a bad section. The first error may occur earlier.
- **Deep** decodes all ordinary video and audio streams until the first error or EOF. This is the most expensive check. The last FFmpeg progress timestamp approximates failure position. It cannot measure how much footage is recoverable after a failure.

Healthy means the selected check passed. Suspicious means an inconclusive anomaly. Unchecked includes unavailable files and timeouts. Review the evidence before replacing media. A seek error alone may be decoder-specific.

Scans run as Stash jobs. Leaving the page is fine. Use Stop on the dashboard, then start the same mode to resume. Results persist by path, inode, size and modification time. Unchecked files retry. An equal or deeper result is reused unless you choose Recheck cached files, which can replace a Deep finding with a Quick result. Filters apply to displayed results only. Each manual scan inventories the entire configured library. One scan runs at a time. Start with one worker and two decoder threads.

## Library and actions

Every file attached to a Stash scene is included. Enable **Include unimported videos** in plugin settings to walk the configured video roots as well. This can be slow on a NAS. Discovery uses Stash video extensions and exclude regexes interpreted by Python. It skips symlinks and video-disabled roots. Check exclusion compatibility before enabling. Previously discovered files disappear from the report after a new inventory with discovery off. Enable **Smart scan on scene creation** for new imports. Hooks during another scan may be skipped, so schedule a periodic catch-up.

Play opens the default scene file ten seconds before the estimated issue where available. For multi-file scenes check the listed filename in SceneCompare. Find copies requires StashNet with an indexed scene and its duplicates API. Results are candidates only. Tag Corrupted asks for confirmation and adds the tag to the whole scene, creating the tag if needed. No tag is removed automatically. The scanner never edits or deletes videos.

## Scheduling and desktop use

To schedule a Stash task, supply STASH_URL and, if required, STASH_API_KEY in a protected environment. Run the following command with a timer or cron. The server performs the scan.

```sh
python3 desktop.py --submit --mode smart
```

To use a Linux desktop with a mounted folder, run directly from the extracted plugin directory. Use a private location for the JSON Lines report, which contains full paths.

```sh
python3 desktop.py --folder /mnt/videos --mode deep --workers 1 --gpu > health.jsonl
```

GPU mode asks FFmpeg for automatic hardware decoding and retries errors on CPU. Actual acceleration depends on drivers and codecs. Desktop results stay in the user's local cache under sceneHealth, separate from Stash. Omit --gpu for CPU only. Desktop scans include common video extensions recursively and have no Stash exclusions. Use Ctrl+C to stop. Rerunning the command reuses completed checks.
