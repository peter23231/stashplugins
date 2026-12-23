# Scene Health 0.0.6

Extract the sceneHealth directory into the Stash plugins directory, reload plugins and refresh your browser. Open **Settings → Tools → Scene Health** or visit `/plugins/scene-health`. Requires Linux, Python 3.10+ with SQLite JSON functions, ffmpeg and ffprobe in PATH. The plugin needs write access to a private sibling directory named `.sceneHealth-data`. Set SCENE_HEALTH_DATA to change it. Use local persistent storage with working SQLite and file locks. Stash supplies its session cookie for GraphQL. STASH_API_KEY is an optional environment fallback.

## Start with Smart

- **Quick** probes headers and checks declared MP4 box boundaries against file size. A padded file can pass.
- **Smart** also checks for a zero-filled final MiB and decodes five windows, including the end. A failed sample locates a bad section. The first error may occur earlier.
- **Deep** decodes all ordinary video and audio streams until the first error or EOF. This is the most expensive check. The last FFmpeg progress timestamp approximates failure position. After a timed fault, recovery probes test later playback.

Healthy means the selected check passed. Suspicious means an inconclusive anomaly. Unchecked includes unavailable files and timeouts. Review the evidence before replacing media. A seek error alone may be decoder-specific.

Scans run as Stash jobs. Leaving the page is fine. Use Stop on the dashboard, then start the same mode to resume. Results persist by path, inode, size and modification time. Unchecked files retry. An equal or deeper result is reused unless you choose Recheck all files, which can replace a Deep finding with a Quick result. Select a status card to recheck just that category, including cached results on every page. The scan buttons show the category and count within the selected mount. The queue uses the category membership when the job starts. Search only filters the results list. Each manual scan inventories the entire configured library. One scan runs at a time. Start with one worker and two decoder threads.

## Reviewing previous findings

After upgrading, use **All files → Recheck flagged only → Deep scan**. This refreshes cached Corrupted and Suspicious files without rechecking healthy files. Existing findings stay unrated until rescanned. Quick scans do not test playback. A file without usable video or timing information can remain unrated.

### Playback impact

Integrity and playback are separate. A damaged file can still play. Select **Severe**, **Degraded** or **Minor** to review or rescan that subset. The numbers overlap the integrity categories. Click the times to open the scene’s default file and expand the later samples for the individual results.

- **Severe** means repeated failed samples or substantial remaining footage with no observed recovery.
- **Degraded** indicates a gap followed by recovery, playback available after seeking, a short missing ending or intermittent failures.
- **Minor** indicates continued output, a warning after a complete decode or a problem right at the end.

For timed faults the worker uses CPU decoding with error tolerance from up to five seconds before the estimated issue through up to twenty seconds after it. It checks for primary video and, if present, primary audio in half-second intervals. Four consecutive intervals indicate two seconds of sustained output. It also seeks independently to up to two later locations for Smart or five for Deep. A five-second sample needs output in at least nine intervals. Warnings are displayed separately.

Successful seeks do not prove uninterrupted playback. The probes estimate recovery and can miss visual artifacts, audio glitches, alternate-track damage and problems between samples. They do not measure the percentage of playable footage. Times are approximate and a player may behave differently.

An unknown trailer after MP4 data no longer establishes truncation. Successful decodes with only null-output DTS warnings retain a note. Decoder errors, short samples and failed processes still require review. A successful Smart scan cannot guarantee smooth playback of unsampled sections.

Desktop checks run in child processes. The worker renews its lease independently. If a child stops responding for 90 seconds, the worker reports the file as unchecked and moves on. A process stuck inside the kernel may remain until the mount recovers. Retry unchecked files on the server using Resume.

## Library and actions

Every file attached to a Stash scene is included. Enable **Include unimported videos** in plugin settings to walk the configured video roots as well. This can be slow on a NAS. Discovery uses Stash video extensions and exclude regexes interpreted by Python. It skips symlinks and video-disabled roots. Check exclusion compatibility before enabling. Previously discovered files disappear from the report after a new inventory with discovery off. Enable **Smart scan on scene creation** for new imports. Hooks during another scan may be skipped, so schedule a periodic catch-up.

Play opens the default scene file ten seconds before the estimated issue where available. For multi-file scenes check the listed filename in SceneCompare. Find copies requires StashNet with an indexed scene and its duplicates API. Results are candidates only. Tag Corrupted asks for confirmation and adds the tag to the whole scene, creating the tag if needed. No tag is removed automatically. The scanner never edits or deletes videos.

## Remote desktop worker

Upgrade the plugin and desktop copy to 0.0.6 and restart the worker. Older workers can finish scans but return no playback assessment. Keep the existing private data directory for cached checks. No inbound desktop port or additional service is required. Use only a trusted Stash instance. Anyone with access to plugin operations can participate in its queue.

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

4. Open Scene Health. Select **Run on → Desktop** and choose Quick, Smart or Deep. The default remains Stash server. GPU auto requests hardware acceleration and can fall back to CPU. Multiple workers serving the same server root share the queue. Use one to four concurrent slots per PC.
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

GPU mode asks FFmpeg for automatic hardware decoding and retries errors on CPU. Actual acceleration depends on drivers and codecs. Desktop results stay in the user's local cache under sceneHealth, separate from Stash. Omit --gpu for CPU only. Desktop scans include common video extensions recursively and have no Stash exclusions. Use Ctrl+C to stop. Rerunning the command reuses completed checks.
