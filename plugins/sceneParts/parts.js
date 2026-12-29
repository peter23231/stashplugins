// Finds scenes that look like parts of one whole. No browser or Stash needed.
(() => {
  "use strict";
  const markers = "part|pt|parte|teil|deel|cd|dvd|disc|disk|ep|episode|chapter";
  // These also number things that are complete by themselves.
  const softMarkers = "vol|volume|scene|act";
  const romans = ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"];
  const words = "one two three four five six seven eight nine ten".split(" ");
  const number =
    "\\d{1,3}|" +
    [...romans, ...words].sort((a, b) => b.length - a.length).join("|");
  const marked = (list) =>
    new RegExp(`(?<![a-z])(?:${list}) ?[-#:]? ?(${number})(?![a-z0-9])`, "i");
  const strong = [
    // Season and episode. The season stays in the name.
    /(?<=\bs\d{1,2}) ?e(\d{1,3})\b/i,
    marked(markers),
    /(?<!\d)(\d{1,2}) ?(?:of|\/) ?(\d{1,2})(?!\d)/i,
    marked(softMarkers),
  ];
  const noise =
    /(?<![a-z0-9])(?:\d{3,4}[pi]|[2-8]k|uhd|fhd|hd|sd|\d{2,3} ?fps|[xh] ?26[45]|hevc|av1|xxx|web-?(?:dl|rip)|\d{3,4}x\d{3,4})(?![a-z0-9])/gi;
  const dates =
    /(?<!\d)(?:(?:19|20)\d\d[- ]\d\d[- ]\d\d|\d\d[- ]\d\d[- ](?:19|20)?\d\d)(?!\d)/g;
  // Names that say nothing about what belongs together.
  const generic = new Set(
    "video videos vid clip clips movie movies scene scenes img image file untitled new camera cam dsc mov part full the and".split(
      " ",
    ),
  );
  const collator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: "base",
  });

  const trim = (s) =>
    s.replace(/^[\s\-–—:,;|#&+~]+|[\s\-–—:,;|#(\[&+~]+$/g, "");
  const clean = (s) =>
    trim(
      s
        .normalize("NFKC")
        .replace(/[._]+/g, " ")
        .replace(/\s+/g, " ")
        .replace(dates, " ")
        .replace(noise, " ")
        .replace(/\(\s*\)|\[\s*\]/g, " ")
        .replace(/\s+/g, " "),
    );
  const keyOf = (s) => trim(s.toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, " "));
  const useful = (key) => {
    const all = key.match(/\p{L}{2,}/gu) || [];
    return all.some((w) => !generic.has(w)) && all.join("").length >= 3;
  };
  const toNumber = (s) => {
    const x = s.toLowerCase();
    if (/^\d+$/.test(x)) return Number(x);
    return Math.max(romans.indexOf(x), words.indexOf(x)) + 1;
  };
  // The scene page of Stash knows the path only, not the basename.
  const fileName = ({ files: [file] = [] }) =>
    (file?.basename || file?.path?.split(/[\\/]/).pop() || "").replace(
      /\.[a-z0-9]{2,4}$/i,
      "",
    );
  const nameOf = (scene) =>
    scene.title?.trim() || fileName(scene) || "Scene " + scene.id;

  /** Every way a name can be read as "part n of something". */
  function readings(raw) {
    const name = clean(raw);
    const out = [];
    const add = (base, n, sure, key = keyOf(base), soft = false) => {
      if (useful(key)) out.push({ base: trim(base), key, n, sure, soft });
    };
    for (const pattern of strong) {
      const m = name.match(pattern);
      if (!m || (m[2] && Number(m[1]) > Number(m[2]))) continue;
      const before = name.slice(0, m.index);
      const after = name.slice(m.index + m[0].length);
      const base = useful(keyOf(before)) ? before : after;
      add(base, toNumber(m[1]), true, keyOf(base), pattern === strong.at(-1));
      return out;
    }
    for (const m of name.matchAll(
      /(?<=^|[^\p{L}\p{N}]|\p{L}{3})\d{1,2}(?![\p{L}\p{N}])/gu,
    )) {
      const before = name.slice(0, m.index);
      const after = name.slice(m.index + m[0].length);
      const n = Number(m[0]);
      if (!/[\p{L}\p{N}]/u.test(after)) add(before, n, false);
      else {
        add(before, n, false, keyOf(before + " # " + after));
        // "Name 1 - First title" and "Name 2 - Second title"
        if (/^\s*[-–—:(\[]/.test(after) && keyOf(before).split(" ").length > 1)
          add(before, n, false);
      }
    }
    const roman = name.match(/ (ii|iii|iv|vi|vii|viii|ix)$/i);
    if (roman) add(name.slice(0, roman.index), toNumber(roman[1]), false);
    // The first part often has no number at all.
    add(name, null, false);
    return out;
  }

  function byStudio(items) {
    const groups = new Map();
    for (const x of items) {
      const id = x.scene.studio?.id;
      if (id) groups.set(id, [...(groups.get(id) || []), x]);
    }
    if (groups.size < 2) return [items];
    const lists = [...groups.values()].sort((a, b) => b.length - a.length);
    lists[0].push(...items.filter((x) => !x.scene.studio?.id));
    return lists;
  }

  function runs(items) {
    const out = [];
    let last = null;
    for (const x of items) {
      if (last === null || (x.n - last > 2 && !x.sure)) out.push([]);
      out.at(-1).push(x);
      last = x.n;
    }
    return out;
  }

  /** The group to extend, if some of these scenes are already linked. */
  function targetGroup(items, key) {
    const seen = new Map();
    for (const { scene } of items)
      for (const { group } of scene.groups || []) {
        const old = seen.get(group.id) || { ...group, count: 0 };
        old.count++;
        seen.set(group.id, old);
      }
    return (
      [...seen.values()]
        .sort((a, b) => b.count - a.count)
        .find((g) => g.count > 1 || keyOf(clean(g.name)) === key) || null
    );
  }

  function suggest(scenes) {
    const found = [];
    for (const read of [nameOf, fileName]) {
      const buckets = new Map();
      for (const scene of scenes)
        for (const r of readings(read(scene))) {
          if (!buckets.has(r.key)) buckets.set(r.key, []);
          buckets.get(r.key).push({ ...r, scene });
        }
      for (const [key, all] of buckets)
        for (const list of byStudio(all)) {
          const numbered = list.filter((x) => x.n !== null);
          if (!numbered.length) continue;
          const bare = list.filter((x) => x.n === null);
          const lowest = Math.min(...numbered.map((x) => x.n));
          const items = [
            ...(lowest === 2
              ? bare.map((x) => ({ ...x, n: 1, bare: true }))
              : []),
            ...numbered,
          ].sort(
            (a, b) => a.n - b.n || Number(a.scene.id) - Number(b.scene.id),
          );
          for (const run of runs(items)) {
            const numbers = new Set(run.map((x) => x.n));
            const labelled =
              run.every((x) => x.sure || x.bare) && run.some((x) => x.sure);
            if (numbers.size < 2 || numbers.size > (labelled ? 60 : 12))
              continue;
            const group = targetGroup(run, key);
            const people = run.map((x) =>
              (x.scene.performers || []).map((p) => p.id),
            );
            const shared = people[0].some((id) =>
              people.every((p) => p.includes(id)),
            );
            // A numbered series of a site has the same labels, but other people.
            const strangers =
              !shared &&
              people.every((p) => p.length) &&
              new Set(people.flat()).size === people.flat().length;
            const explicit =
              run.every((x) => x.sure && !x.soft) &&
              numbers.size === run.length &&
              !strangers;
            const used = new Set();
            const parts = run.map((x) => {
              const repeated = used.has(x.n);
              used.add(x.n);
              return {
                scene: x.scene,
                n: x.n,
                repeated,
                linked:
                  !!group &&
                  x.scene.groups.some((g) => g.group.id === group.id),
              };
            });
            if (parts.every((p) => p.linked || p.repeated)) continue;
            const ids = parts.map((p) => p.scene.id);
            found.push({
              key: [...ids].sort((a, b) => a - b).join(","),
              name: run[0].base,
              group,
              parts,
              // 2 near certain, 1 likely, 0 possible
              level: explicit
                ? 2
                : labelled || (shared && numbers.size === run.length)
                  ? 1
                  : 0,
            });
          }
        }
    }
    // Title and filename often lead to the same scenes. Keep the largest set.
    found.sort((a, b) => b.parts.length - a.parts.length || b.level - a.level);
    const kept = [],
      where = new Map();
    for (const s of found) {
      const ids = s.parts.map((p) => p.scene.id);
      if ((where.get(ids[0]) || []).some((k) => ids.every((id) => k.has(id))))
        continue;
      const set = new Set(ids);
      kept.push(s);
      for (const id of ids) where.set(id, [...(where.get(id) || []), set]);
    }
    return kept.sort(
      (a, b) => b.level - a.level || collator.compare(a.name, b.name),
    );
  }

  const indexIn = (scene, groupId) =>
    scene.groups.find((g) => g.group.id === groupId)?.scene_index ?? null;
  /** Scenes of a group in playing order. Scenes without a number come last. */
  function ordered(scenes, groupId) {
    return scenes
      .map((scene) => ({ scene, index: indexIn(scene, groupId) }))
      .sort(
        (a, b) =>
          (a.index ?? Infinity) - (b.index ?? Infinity) ||
          collator.compare(nameOf(a.scene), nameOf(b.scene)) ||
          Number(a.scene.id) - Number(b.scene.id),
      );
  }
  /** Numbers for new scenes. Numbers already in the group stay as they are. */
  function numberNew(current, parts) {
    const taken = new Set(
      current.map((x) => x.index).filter((x) => x !== null),
    );
    const known = new Set(current.map((x) => x.scene.id));
    const fresh = parts.filter((p) => !known.has(p.scene.id));
    const usable =
      fresh.every((p) => p.n > 0 && !taken.has(p.n)) &&
      new Set(fresh.map((p) => p.n)).size === fresh.length;
    let next = Math.max(0, ...taken);
    return fresh.map((p) => ({ id: p.scene.id, index: usable ? p.n : ++next }));
  }
  /** Moves one scene and returns only the numbers that change. */
  function move(list, from, to) {
    const clear =
      list.every((x) => x.index !== null) &&
      new Set(list.map((x) => x.index)).size === list.length;
    const numbers = clear
      ? list.map((x) => x.index)
      : list.map((_, i) => i + 1);
    const next = [...list];
    next.splice(to, 0, ...next.splice(from, 1));
    return next
      .map((x, i) => ({ id: x.scene.id, index: numbers[i], old: x.index }))
      .filter((x) => x.index !== x.old)
      .map(({ id, index }) => ({ id, index }));
  }

  /** What a group can take over from its parts. */
  function detailsOf(parts) {
    const scenes = parts.map((p) => p.scene);
    if (!scenes.length)
      return { studio_id: null, date: null, duration: null, tag_ids: [] };
    const [first] = scenes;
    const studio = first.studio?.id;
    const lengths = scenes.map((s) => s.files[0]?.duration);
    return {
      studio_id:
        studio && scenes.every((s) => s.studio?.id === studio) ? studio : null,
      date: first.date || null,
      duration: lengths.every(Boolean)
        ? Math.round(lengths.reduce((a, b) => a + b))
        : null,
      tag_ids: first.tags
        .map((t) => t.id)
        .filter((id) => scenes.every((s) => s.tags.some((t) => t.id === id))),
    };
  }
  /** Changes empty fields, and fields that still hold what the old parts gave. */
  function detailChanges(group, before, after) {
    const now = {
      studio_id: group.studio?.id || null,
      date: group.date || null,
      duration: group.duration || null,
      tag_ids: group.tags.map((t) => t.id),
    };
    const text = (x) =>
      Array.isArray(x) ? [...x].sort().join() : String(x ?? "");
    const old = detailsOf(before),
      next = detailsOf(after);
    return Object.fromEntries(
      Object.keys(now)
        .filter((k) => !text(now[k]) || text(now[k]) === text(old[k]))
        .filter((k) => text(now[k]) !== text(next[k]))
        .map((k) => [k, next[k]]),
    );
  }

  const core = {
    detailChanges,
    suggest,
    readings,
    ordered,
    numberNew,
    move,
    nameOf,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = core;
  else window.ScenePartsCore = core;
})();
