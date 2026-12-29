# Scene Parts 0.1.1

Links the parts of multi-part scenes and takes you from one part to the next on the scene page.

## Use

- **Next and previous**: a linked scene shows **Previous**, **Part 2 of 3** and **Next** above its tabs. The parts also become the Stash queue, so the skip buttons in the player and **Continue** work with them. This replaces the queue you came from.
- **Parts tab**: change the order, add a scene by searching, or unlink one. If other scenes have a matching name, they are suggested here.
- **All suggestions**: open **Settings → Tools → Scene Parts**, or visit `/plugins/scene-parts`. Untick what doesn't belong, change the name if needed and press **Link**. **Ignore** hides a suggestion until its scenes change. Nothing is linked without your click.
- The tabs **All**, **Near certain**, **Likely** and **Possible** each have a **Link all** button for everything in that tab, also what is not on screen yet. A filter limits it. Your ticks and names are respected. A suggestion that shares a scene with one already linked is left for you. **Stop** ends after the current suggestion. **Undo** is there until you leave the page.

## How links are stored

Linked scenes are an ordinary Stash group, and the order is the scene number in that group. Links therefore stay when you remove the plugin. Groups you already have get the buttons too, in the order of their scene numbers.

Groups made by this plugin get their look from the parts: the cover and date of the first part, the tags and studio that all parts share, and the total duration. This follows when you add, remove or reorder parts, except for fields you changed yourself. For groups from before version 0.1.1, press **Fill in group details** on the suggestions page. It fills empty fields only. Groups you made yourself are never changed.

**Unlink all** deletes the group, and only appears for groups made by this plugin. Unlinking one of the last two parts does the same after asking. Scenes and files are never deleted.

## What is suggested

Titles and filenames are compared without resolution, codec and dates.

- **Near certain**: every name has its own number after a clear label, such as S01E02, Episode 2, Part 2, Pt. 2, CD2 or 2 of 3. What follows the label may differ. If all scenes have performers and nobody appears twice, it is only likely, because it may be a numbered series.
- **Likely**: less clear labels (Vol. 2, Scene 2, Act 2), a first part without a label, two scenes with the same label, or only a number and a shared performer. If two scenes have the same number, the second one is not ticked.
- **Possible**: only a plain number differs, as in Name and Name 2.

A scene without a number counts as the first part if the others start at 2. Scenes from different studios are not combined. Plain numbers are ignored for more than 12 scenes, because those are usually series and not parts.

## Tests

`node --test tests/sceneParts/core.cjs` checks the name matching. `STASH_BIN=/path/to/stash-linux node tests/sceneParts/browser.cjs` runs the plugin in temporary Stashes with generated videos. It needs ffmpeg, and playwright in NODE_PATH.
