# Scene Health 0.0.8

Extract the sceneHealth directory into the Stash plugins directory, reload plugins and refresh your browser. Open **Settings → Tools → Scene Health** or visit `/plugins/scene-health`. Requires Linux, Python 3.10+ with SQLite JSON functions, ffmpeg and ffprobe in PATH. The plugin needs write access to a private sibling directory named `.sceneHealth-data`. Set SCENE_HEALTH_DATA to change it. Use local persistent storage with working SQLite and file locks. Stash supplies its session cookie for GraphQL. STASH_API_KEY is an optional environment fallback.

## Scanning

Press **Scan**. It checks new and changed files, continues where a stopped scan left off, and runs as a Stash job, so you can leave the page.

Every file gets one verdict:

- **Broken**: the file does not play, or a lot of it is lost. That means 30 seconds or more, or over 5% of a video shorter than ten minutes (at least 2 seconds).
- **Glitchy**: damage was found, but less than that.
- **Fine**: the check found no damage.
- **Not checked**: new, changed or unreadable files, timeouts and formats that the installed ffmpeg cannot decode. Disk and network errors land here too, because they say nothing about the video.

Damage is shown as an amount and a position, such as "About 90 s damaged, from 5:28". Both are estimates, usually within a few seconds. Details lists each damaged part and the ffmpeg messages. The amount counts every second with an error or without footage, even if some of the picture survived.

### Advanced

Pick which files to check, and how thoroughly:

- **Quick** reads the headers and compares the size stated in MP4, AVI and WMV files with the real size. A damaged or zero-padded file can pass.
- **Smart** is what the Scan button uses. It reads the whole file, decodes all of the main audio track and every video keyframe. Anything suspicious only counts if footage is missing or a normal decode of that place fails too, because healthy files can log errors when only keyframes are decoded. It can miss damage of a few kilobytes between keyframes.
- **Deep** decodes every frame of every video and audio stream. It takes much longer. Use it on Broken and Glitchy files for exact positions, or on Fine files to find small picture errors.

An equal or deeper result is reused until the file changes, unless you choose a verdict or **Everything again**. A file that fails to be checked three times is skipped until you check **Not checked only**. There is no limit on how long a file may take, but a check that makes no progress for five minutes is abandoned.

### Limits

- MPEG-TS and MPEG-PS files do not state their length, so a missing end cannot be detected.
- Smart knows how much is lost in an AVI, but often not where. Deep does.
- Damage that still decodes without an ffmpeg error stays undetected in every mode.
- A joined recording can be reported as a brief glitch where the parts meet.
- A warning only in the first or last second is ignored, since recordings often start or stop in the middle of a frame.

## Acting on results

- **Reviewed, ignore** hides a file from the results and from **Broken and glitchy files** scans. It comes back if the file changes, or if a later check finds it Broken when it was not before. **Show ignored** lists these files.
- Tick files, use **Select page** or **Select all**, then tag or ignore them together. **Tag Corrupted** adds the tag to the whole scene and creates it if needed. Tags are never removed automatically.
- If another file of the same scene passed a Smart or Deep check, the row says so.

## Upgrading from 0.0.7

0.0.7 marked many healthy HEVC and some H.264 files as Broken or Glitchy. Those Smart findings go back to **Not checked**, so press Scan to check them again. Files that were Fine and Deep results are kept.

## Upgrading from 0.0.6

Results from Smart scans and all earlier findings go back to **Not checked**, because the old scanner could get them wrong. The earlier finding stays visible in the text until the next scan. Passed Deep and Quick checks are kept. The old database is saved as `health-before-0.0.7.sqlite` in the data directory. Desktop workers must be updated and restarted, older ones are refused.

## Library and actions

Every file attached to a Stash scene is included. Enable **Include unimported videos** in plugin settings to walk the configured video roots as well. This can be slow on a NAS. Discovery uses Stash video extensions and exclude regexes interpreted by Python. It skips symlinks and video-disabled roots. Check exclusion compatibility before enabling. Previously discovered files disappear from the report after a new inventory with discovery off. Enable **Smart scan on scene creation** for new imports. Hooks during another scan may be skipped, so schedule a periodic catch-up.

Play opens the default scene file ten seconds before the damage. For multi-file scenes check the listed filename in SceneCompare. Find copies requires StashNet with an indexed scene and its duplicates API. Results are candidates only. The scanner never edits or deletes videos. Checks on the server use up to four parallel files, set in the plugin settings. Start with one worker and two decoder threads. One scan runs at a time.

## Remote desktop worker

The desktop copy must have the same version as the plugin. After an update, copy the folder again and restart the worker. Scene Health shows a note when an outdated worker tries to connect. No inbound desktop port or additional service is required. Use only a trusted Stash instance. Anyone with access to plugin operations can participate in its queue.

1. Mount the same media share on the desktop, preferably read-only. Verify a file under Stash’s `/media` has the same relative path under the desktop mount. On KDE Plasma with KIOFuse and qdbus6, you can pass `--folder smb://server/share/` directly. Sign in through Dolphin first if required. Run the worker in your desktop session. Other environments require a mounted directory.
2. Create `~/.config/sceneHealth/config.ini` (or use the same relative path under XDG_CONFIG_HOME) with permissions 0600. Use the final HTTPS URL. Leave api_key blank for an unauthenticated instance.

```ini
[stash]
url = https://stash.example.org
api_key = replace-with-your-key
```

The worker and scheduled submissions share this file. The file takes precedence. STASH_URL and STASH_API_KEY are used only when the file is absent.

3. Start the worker from the extracted sceneHealth folder. Adjust both paths to match your library.

```bash
python3 worker.py --root /media --folder /mnt/nas/media --gpu --workers 1
```

4. Open Scene Health. Select **Run on → Desktop**, which appears once a worker is connected, and press Scan. The default remains Stash server. GPU applies to Deep only. It requests hardware acceleration and can fall back to CPU. Multiple workers serving the same server root share the queue. Use one to four concurrent slots per PC.
5. The Stash task finishes after inventory and queue creation. Watch the Scene Health dashboard for actual completion. Completed results use the same cache as server scans. The worker reads the mounted files and sends findings, not media, to Stash. Desktop mapping checks size and modification time with 1 ms tolerance. For SMB URLs where KDE reports whole seconds, the worker compares the exact second after truncation. The server still verifies its original full-precision fingerprint. Mismatches appear as unchecked. Scan roots outside the chosen desktop mapping are excluded from desktop work.
6. Ctrl+C disconnects the desktop. Restart it with the same mapping to resume. In-flight checks become available again after a 90-second lease expires. **Stop** in Scene Health clears pending jobs, keeps completed results and cancels active decodes at their next heartbeat. Only one scan can run at once. A disconnected queue waits for reconnection or Stop. Use the dashboard to start desktop work. Scheduled submissions and import hooks still run on the server.

## Scheduling and independent desktop use

Scheduled tasks use the same private config file. Run the following command with a timer or cron. The server performs the scan.

```sh
python3 desktop.py --submit --mode smart
```

To use a Linux desktop with a mounted folder, run directly from the extracted plugin directory. Use a private location for the JSON Lines report, which contains full paths.

```sh
python3 desktop.py --folder /mnt/videos --mode deep --workers 1 --gpu > health.jsonl
```

Desktop checks run in child processes, so a stalled network share cannot block the worker. A file whose check stops responding for 90 seconds is reported as not checked.

GPU mode asks FFmpeg for automatic hardware decoding in Deep scans and retries errors on CPU. Actual acceleration depends on drivers and codecs. Desktop results stay in the user's local cache under sceneHealth, separate from Stash. Omit --gpu for CPU only. Desktop scans include common video extensions recursively and have no Stash exclusions. Use Ctrl+C to stop. Rerunning the command reuses completed checks.
