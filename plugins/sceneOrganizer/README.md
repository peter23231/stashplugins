# Scene Organizer

A browser plugin for Stash. It fills in scenes from the stash-box databases set up in Stash, and uses StashNet for what they don't know. StashNet is optional.

## Review a scene

Select the **Organizer** tab on a scene, or open the queue. **Analyze scene** checks the databases and refreshes the StashNet suggestions. Everything found appears in one list under **Save to this scene**. Untick what you don't want and save the rest in one step. The Undo button in the notification reverts the whole save, but keeps any performer, studio or tag it created in your library.

### Databases

Databases come from Settings → Metadata Providers in Stash. They are asked in this order and the first one with a match is used:

1. StashDB
2. FansDB
3. Any other database
4. ThePornDB, only if every database before it answered and had no match

If an earlier database fails, ThePornDB is not asked, because the scene may still be in the earlier one. Use **Retry databases**. Stash sends file fingerprints, never the video.

### What is ticked

- **Same file** (same file hash) and **Visual match, same length** (within 5 seconds) are ticked. If the visual match has another length, or several matches are equally good, nothing from the database is ticked until you choose one.
- Existing metadata is never replaced by default. A title that is only a filename counts as empty.
- Performers and studios marked **New** are created in Stash when you save. New tags are listed but not ticked.
- StashNet suggestions are ticked only for performers, studio or tags the database left empty. Faces and studios need the high-confidence score from Settings & Templates, and a studio without a score is ticked only if its name is in the file path.

### Tag suggestions

When the database has no tags, suggestions come from two places:

- **File name**: the tag or one of its aliases is in the title or file name. Ticked.
- **StashNet**: similar scenes only propose candidates. A tag must be on at least 3 and a quarter of them, and at least twice as common there as in your library. Each candidate is then compared with what StashNet learned that tag looks like in your library. Tags that fit are ticked, weaker fits are listed, and the rest are dropped. StashNet learns tags with 30 or more items. Rarer tags can't be checked, so they are listed unticked, and only if half of the similar scenes have them.

Use **Ignore tags** in Settings & Templates for tags you never want suggested.

The panels below the list still offer single edits, search, markers and frame identification. **Identify this frame** uses a JPEG from the player when possible and falls back to the player timestamp. Frame images are never stored by Scene Organizer. Scores are raw model outputs.

## Queue

Use the scene list controls or open `/plugins/scene-organizer`. Choose a preset, scene IDs, a folder path or a saved scene filter. All matching scenes are loaded when you start, so organizing scenes does not make the queue skip any. The next two scenes are analyzed in advance.

| Key | Action |
| --- | --- |
| Enter | Save ticked items, mark organized and go to the next scene |
| O | Mark organized without saving, next |
| S | Skip |
| [ and ] | Back and next |
| A | Analyze |
| F | Identify frame |

Unsaved title and description text is kept per scene. The queue, position, unsaved text and playheads live in tab session storage and are lost when the tab closes. Results are cached in memory for 30 minutes. Settings and templates persist in this browser profile.

## Preview limitations

- After a save, the scene's own Stash tabs are updated too. This resets unsaved changes in the Edit tab. Simultaneous edits from other clients cannot be made atomic.
- The dedicated player uses the Stash stream URL. Playback depends on browser codec support.
- Cover images are not taken from the databases. A performer created from a StashNet match only gets a name and external IDs.
- Only matching file hashes are excluded as duplicate votes. Different encodes can still influence results.
- The plugin has been tested against a simulated browser UI. Test a small selection before larger batches.

## Developer checks

From the repository root run `node --test tests/sceneOrganizer/core.cjs` and `node validate.js --ci`. The optional browser test uses playwright-core, esbuild, React 17, react-dom 17, react-bootstrap 1 and a Chromium executable. Run `CHROME=/path/to/chromium node tests/sceneOrganizer/browser.cjs`. It intercepts all requests and uses synthetic records.
