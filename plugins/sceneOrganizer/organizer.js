(() => {
  "use strict";
  const fields = `id title code details date organized urls stash_ids{endpoint stash_id} paths{stream}
files{id basename path mod_time duration fingerprints{type value}}
performers{id name alias_list image_path stash_ids{endpoint stash_id}} tags{id name aliases}
studio{id name} scene_markers{id title seconds end_seconds updated_at primary_tag{id name}}`;
  const scraped = `title code details date urls duration remote_site_id
fingerprints{algorithm hash duration submissions}
studio{stored_id name image remote_site_id parent{stored_id}} tags{stored_id name}
performers{stored_id name disambiguation gender urls birthdate death_date ethnicity country eye_color hair_color
height weight measurements fake_tits tattoos piercings aliases images details remote_site_id}`;
  const queries = {
    boxes: "{configuration{general{stashBoxes{endpoint name}}}}",
    lookup: `query($source:ScraperSourceInput!,$input:ScrapeSingleSceneInput!){scrapeSingleScene(source:$source,input:$input){${scraped}}}`,
    scene: `query($id:ID!){findScene(id:$id){${fields}}}`,
    net: 'mutation($args:Map){runPluginOperation(plugin_id:"stashnet",args:$args)}',
    neighbors:
      'query($ids:[ID!]){findScenes(ids:$ids,filter:{per_page:-1}){scenes{id files{fingerprint(type:"oshash")} tags{id name scene_count}}}}',
    filters:
      "{findSavedFilters(mode:SCENES){id name object_filter find_filter{q sort direction}}}",
    list: "query($where:SceneFilterType,$filter:FindFilterType){findScenes(scene_filter:$where,filter:$filter){count scenes{id}}}",
    total: "{findScenes(filter:{per_page:1}){count}}",
    tags: "{findTags(filter:{per_page:-1}){tags{id name aliases}}}",
    performers:
      "query($ids:[ID!],$filter:FindFilterType){findPerformers(ids:$ids,filter:$filter){performers{id name alias_list image_path stash_ids{endpoint stash_id}}}}",
    studios:
      "query($filter:FindFilterType){findStudios(filter:$filter){studios{id name aliases}}}",
    links:
      "mutation($input:BulkSceneUpdateInput!){bulkSceneUpdate(input:$input){id}}",
    edit: "mutation($input:SceneUpdateInput!){sceneUpdate(input:$input){id}}",
    tag: "mutation($input:TagCreateInput!){tagCreate(input:$input){id}}",
    person:
      "mutation($input:PerformerCreateInput!){performerCreate(input:$input){id}}",
    studio:
      "mutation($input:StudioCreateInput!){studioCreate(input:$input){id}}",
    marker:
      "mutation($input:SceneMarkerCreateInput!){sceneMarkerCreate(input:$input){id}}",
    removeMarker: "mutation($id:ID!){sceneMarkerDestroy(id:$id)}",
  };
  async function request(key, variables = {}) {
    const res = await fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: queries[key], variables }),
    });
    if (!res.ok) throw Error("Stash HTTP " + res.status);
    const { errors, data } = await res.json();
    if (errors?.length) throw Error(errors[0].message);
    const value = Object.values(data)[0];
    if (value == null || value === false)
      throw Error("No response for " + key + ". Check Stash and StashNet.");
    return value;
  }
  const norm = (x) => String(x || "").trim().normalize("NFKC").toLowerCase();
  const same = (items, name) =>
    items.filter((x) =>
      [x.name, ...(x.alias_list || x.aliases || [])].some(
        (n) => norm(n) === norm(name),
      ),
    );
  function pathMentions(scene, candidate) {
    const raw = (scene?.files?.[0]?.path || scene?.files?.[0]?.basename || "");
    if (!raw || !candidate) return false;
    const hay = norm(raw).replace(/[._\-/\\]+/g, " ");
    const names = [candidate.name, ...(candidate.alias_list || candidate.aliases || [])]
      .map((n) => norm(n).replace(/[._\-]+/g, " "))
      .filter((n) => n.length >= 3);
    return names.some((n) => {
      const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(hay);
    });
  }
  /** Tags whose name or alias is in the title or file name. */
  function namedTags(scene, tags, excluded = "") {
    const ignore = excluded.split(",").map(norm);
    const text = { files: [{ path: (scene.title || "") + " / " + (scene.files?.[0]?.basename || "") }] };
    return tags.filter((t) => !ignore.includes(norm(t.name)) && pathMentions(text, t));
  }
  /**
   * Tags that similar scenes carry clearly more often than the whole library.
   * A tag on most of the library says nothing about this scene.
   */
  function distinctTags(tags, total) {
    return tags
      .map((t) => {
        const share = t.sources.length / t.voters;
        return { ...t, share, lift: total ? (share * total) / Math.max(1, t.scene_count) : null };
      })
      .filter((t) => t.sources.length >= 3 && t.share >= 0.25 && (t.lift == null || t.lift >= 2))
      .sort((a, b) => b.share * Math.log(1 + (b.lift ?? 1)) - a.share * Math.log(1 + (a.lift ?? 1)));
  }
  function dedupeFaces(faces) {
    const best = new Map();
    const out = [];
    for (const [fi, matches] of (faces || []).entries()) {
      for (const m of matches || []) {
        const key = m.local === false ? "ext:" + norm(m.name) : "loc:" + String(m.id);
        const prev = best.get(key);
        const score = Number(m.score) || 0;
        if (!prev || score > prev.score) {
          best.set(key, { ...m, score, faceIndex: fi });
        }
      }
    }
    for (const item of best.values()) out.push(item);
    return out.sort((a, b) => (b.score || 0) - (a.score || 0));
  }
  function formatScore(score) {
    const n = Number(score);
    if (!Number.isFinite(n)) return "";
    if (n > 0 && n <= 1) return Math.round(n * 100) + "%";
    return n.toFixed(2);
  }
  function looksLikeFilename(title, basename) {
    const t = String(title || "").trim();
    if (!t) return true;
    if (basename && norm(t) === norm(basename)) return true;
    if (/\.(mp4|mkv|webm|mov|avi|wmv|flv|m4v)$/i.test(t)) return true;
    if (/(?:^|[._\-\s])(1080p|2160p|720p|480p|4k|x264|x265|h264|hevc)(?:$|[._\-\s])/i.test(t)) return true;
    return false;
  }
  function missingSummary(scene) {
    const missing = [];
    if (!scene?.performers?.length) missing.push("No performers");
    if (!scene?.studio?.id) missing.push("No studio");
    if (!scene?.tags?.length) missing.push("No tags");
    if (looksLikeFilename(scene?.title, scene?.files?.[0]?.basename)) {
      missing.push(scene?.title ? "Filename title" : "No title");
    }
    if (!scene?.organized) missing.push("Unorganized");
    return missing;
  }
  // StashDB first, then FansDB, then any other database. ThePornDB is only
  // asked when every database before it answered and had no match.
  const lastResort = (box) => /porndb/i.test(box.name + " " + box.endpoint);
  function orderBoxes(boxes) {
    const rank = (box) => {
      if (lastResort(box)) return 3;
      const text = box.name + " " + box.endpoint;
      return /stashdb/i.test(text) ? 0 : /fansdb/i.test(text) ? 1 : 2;
    };
    return [...boxes].sort((a, b) => rank(a) - rank(b));
  }
  // exact: same file hash. likely: visual match with the same length.
  // check: visual match only, which can be a different cut or a wrong scene.
  function gradeMatches(scene, matches) {
    const own = new Set(
      (scene.files || []).flatMap((f) =>
        (f.fingerprints || [])
          .filter((x) => /^(md5|oshash)$/i.test(x.type))
          .map((x) => norm(x.type + ":" + x.value)),
      ),
    );
    const lengths = (scene.files || []).map((f) => f.duration).filter((x) => x > 0);
    const levels = ["exact", "likely", "check"];
    return matches
      .map((m) => {
        const prints = m.fingerprints || [];
        const exact = prints.some((x) => own.has(norm(x.algorithm + ":" + x.hash)));
        const off = Math.min(
          ...[m.duration, ...prints.map((x) => x.duration)]
            .filter((x) => x > 0)
            .flatMap((x) => lengths.map((y) => Math.abs(x - y))),
        );
        return {
          ...m,
          level: exact ? "exact" : off <= 5 ? "likely" : "check",
          off,
          submissions: prints.reduce((sum, x) => sum + (x.submissions || 0), 0),
        };
      })
      .sort(
        (a, b) =>
          levels.indexOf(a.level) - levels.indexOf(b.level) ||
          b.submissions - a.submissions,
      );
  }
  // Only trust the first match by itself when no other match is equally good.
  const isSure = (matches) =>
    !!matches?.length &&
    matches[0].level !== "check" &&
    matches[0].level !== matches[1]?.level;

  const GENDERS = ["MALE", "FEMALE", "TRANSGENDER_MALE", "TRANSGENDER_FEMALE", "INTERSEX", "NON_BINARY"];
  function performerInput(p, endpoint) {
    const gender = String(p.gender || "").toUpperCase().replace(/[\s-]+/g, "_");
    const input = {
      name: p.name,
      disambiguation: p.disambiguation,
      gender: GENDERS.includes(gender) ? gender : null,
      urls: p.urls,
      birthdate: p.birthdate,
      death_date: p.death_date,
      ethnicity: p.ethnicity,
      country: p.country,
      eye_color: p.eye_color,
      hair_color: p.hair_color,
      height_cm: parseInt(p.height, 10) || null,
      weight: parseInt(p.weight, 10) || null,
      measurements: p.measurements,
      fake_tits: p.fake_tits,
      tattoos: p.tattoos,
      piercings: p.piercings,
      alias_list: [
        ...new Map(
          String(p.aliases || "")
            .split(",")
            .map((x) => x.trim())
            .filter((x) => x && norm(x) !== norm(p.name))
            .map((x) => [norm(x), x]),
        ).values(),
      ],
      details: p.details,
      image: p.images?.[0],
      stash_ids: p.remote_site_id ? [{ endpoint, stash_id: p.remote_site_id }] : null,
    };
    return Object.fromEntries(
      Object.entries(input).filter(([, v]) => v != null && v !== "" && !(Array.isArray(v) && !v.length)),
    );
  }

  /**
   * One list of everything that could be saved to a scene. `on` is the default
   * tick. StashNet guesses are only ticked for fields the database left empty,
   * and nothing that would overwrite existing metadata is ticked, except a
   * title that is just the filename.
   */
  function proposals(scene, { box, match, sure, results = {}, drafts = {}, threshold = 0.85, title = "" } = {}) {
    const items = [];
    const add = (item) => {
      if (!items.some((x) => x.key === item.key)) items.push(item);
    };
    const source = box?.name || "Database";
    const text = (key, label, value, on, from) => {
      if (!value || value === scene[key]) return;
      add({ key, field: key, label, value, on, source: from, replaces: scene[key] || "" });
    };
    for (const [key, label] of [["title", "Title"], ["details", "Description"]])
      if (drafts[key]?.value.trim()) text(key, label, drafts[key].value, true, "Your edit");
    const link = (kind, label, x, on, from, note = "") => {
      const list = kind === "studio" ? [scene.studio].filter(Boolean) : scene[kind];
      if (x.id ? list.some((y) => String(y.id) === String(x.id)) : same(list, x.name).length) return;
      add({
        key: kind + ":" + (x.id || norm(x.name)),
        field: kind,
        label,
        value: x.name,
        id: x.id ? String(x.id) : null,
        create: x.id ? null : x.create,
        on,
        source: from,
        note,
        replaces: kind === "studio" ? scene.studio?.name || "" : "",
      });
    };
    if (match) {
      const badTitle = looksLikeFilename(scene.title, scene.files?.[0]?.basename);
      text("title", "Title", match.title, sure && badTitle, source);
      text("date", "Date", match.date, sure && !scene.date, source);
      text("code", "Studio code", match.code, sure && !scene.code, source);
      const st = match.studio;
      if (st)
        link(
          "studio",
          "Studio",
          {
            id: st.stored_id,
            name: st.name,
            create: {
              name: st.name,
              ...(st.image ? { image: st.image } : {}),
              ...(st.parent?.stored_id ? { parent_id: st.parent.stored_id } : {}),
              ...(st.remote_site_id
                ? { stash_ids: [{ endpoint: box.endpoint, stash_id: st.remote_site_id }] }
                : {}),
            },
          },
          sure && !scene.studio,
          source,
        );
      for (const p of match.performers || [])
        if (p.name)
          link(
            "performers",
            "Performer",
            { id: p.stored_id, name: p.name, create: performerInput(p, box.endpoint) },
            sure,
            source,
            p.disambiguation || "",
          );
      // Databases use many tags. Never add new ones to the library by default.
      for (const t of match.tags || [])
        link("tags", "Tag", { id: t.stored_id, name: t.name, create: { name: t.name } }, sure && !!t.stored_id, source);
      text("details", "Description", match.details, sure && !scene.details, source);
      const urls = (match.urls || []).filter((u) => !(scene.urls || []).includes(u));
      if (urls.length)
        add({ key: "urls", field: "urls", label: "Links", value: urls.join(", "), urls, on: sure, source });
      if (
        match.remote_site_id &&
        !(scene.stash_ids || []).some((x) => x.endpoint === box.endpoint && x.stash_id === match.remote_site_id)
      )
        add({
          key: "stash_ids",
          field: "stash_ids",
          label: "Database ID",
          value: match.remote_site_id,
          stash_id: { endpoint: box.endpoint, stash_id: match.remote_site_id },
          on: sure,
          source,
        });
    }
    const has = (kind) => items.some((x) => x.field === kind && x.on);
    const fill = {
      performers: !has("performers"),
      studio: !scene.studio && !has("studio"),
      tags: !has("tags"),
    };
    for (const p of dedupeFaces(results.identify?.data)) {
      if (p.local === false || !p.id) continue;
      const sureFace = Number(p.score) >= threshold;
      if (sureFace || pathMentions(scene, p))
        link("performers", "Performer", p, fill.performers && sureFace, "StashNet", formatScore(p.score) + " face match");
    }
    const { guess, watermark = [] } = results.studio?.data || {};
    for (const x of [guess, ...watermark])
      if (x?.id)
        link(
          "studio",
          "Studio",
          x,
          fill.studio && !has("studio") && (Number(x.score) >= threshold || pathMentions(scene, x)),
          "StashNet",
          x.score == null ? "no score" : formatScore(x.score),
        );
    for (const t of (results.similar?.data || []).slice(0, 16))
      link(
        "tags",
        "Tag",
        t,
        fill.tags && !!t.sure,
        t.named ? "File name" : "StashNet",
        t.named ? "" : t.why,
      );
    text("title", "Title", title, false, "Template");
    return items;
  }
  /** Turn ticked proposals into one save. */
  function batchFrom(scene, items, set = {}) {
    const a = { kind: "batch", set: { ...set }, expected: {}, add: {} };
    for (const x of items) {
      if (x.field === "studio") {
        if (x.id) a.set.studio_id = x.id;
        else a.createStudio = x.create;
      } else if (x.field === "performers" || x.field === "tags")
        (a.add[x.field] ||= []).push(x.id || { create: x.create });
      else if (x.field === "urls") a.add.urls = x.urls;
      else if (x.field === "stash_ids") a.add.stash_ids = [x.stash_id];
      else a.set[x.field] = x.value;
    }
    for (const k of [...Object.keys(a.set), ...(a.createStudio ? ["studio_id"] : [])])
      a.expected[k] = k === "studio_id" ? (scene.studio?.id ?? null) : scene[k];
    return a;
  }
  function votes(id, scenes, excluded = "") {
    const seen = new Set([String(id)]),
      hashes = new Set(),
      tags = new Map(),
      ignore = excluded.split(",").map(norm);
    for (const s of scenes) {
      if (
        seen.has(s.id) ||
        s.files.some((f) => f.fingerprint && hashes.has(f.fingerprint))
      )
        continue;
      seen.add(s.id);
      s.files.forEach((f) => f.fingerprint && hashes.add(f.fingerprint));
      for (const t of s.tags) {
        if (ignore.includes(norm(t.name))) continue;
        if (!tags.has(t.id)) tags.set(t.id, { ...t, sources: new Set() });
        tags.get(t.id).sources.add(s.id);
      }
    }
    const voters = seen.size - 1;
    const weight = (t) => t.sources.size / Math.log(3 + t.scene_count);
    return [...tags.values()]
      .sort((a, b) => weight(b) - weight(a))
      .map((t) => ({ ...t, sources: [...t.sources], voters }));
  }
  function draft(scene, pattern) {
    const names = (items) => items.map((x) => x.name).join(", ");
    const values = {
      performers: names(scene.performers),
      studio: scene.studio?.name,
      date: scene.date,
      tags: names(scene.tags),
      markers: scene.scene_markers
        .map((m) => m.primary_tag.name + " @ " + Math.floor(m.seconds) + "s")
        .join(", "),
    };
    return pattern
      .split("|")
      .filter(
        (part) =>
          /\{\w+\}/.test(part) &&
          [...part.matchAll(/\{(\w+)\}/g)].every((m) => values[m[1]]),
      )
      .map((part) => part.trim().replace(/\{(\w+)\}/g, (_, k) => values[k]))
      .join(" · ");
  }
  const problems = {
    gallery_empty: "Run Update performer gallery.",
    index_empty: "Run Update search index.",
    not_indexed: "Update the search index for this scene.",
    nothing_read: "Run Read text.",
    not_read: "Run Read text for this scene.",
    no_markers: "More tagged markers are needed.",
    has_markers: "Scene already has markers.",
    no_face: "No face detected.",
    unreachable: "Check the ML server.",
  };
  function client(call = request) {
    const scene = (id) => call("scene", { id });
    const pending = new Map(),
      cache = new Map(),
      writes = new Map(),
      created = new Map();
    let boxList;
    const boxes = () =>
      (boxList ||= call("boxes")
        .then((c) => orderBoxes(c.general.stashBoxes))
        .catch((e) => {
          boxList = null;
          throw e;
        }));
    async function lookup(s) {
      const list = await boxes();
      const out = { box: null, matches: [], errors: [], tried: [], skipped: [], none: !list.length };
      for (const box of list) {
        // A failed database may still have the scene, so don't fall back yet.
        if (lastResort(box) && out.errors.length) {
          out.skipped.push(box.name);
          continue;
        }
        try {
          const found = await call("lookup", {
            source: { stash_box_endpoint: box.endpoint },
            input: { scene_id: s.id },
          });
          out.tried.push(box.name);
          if (found.length) return { ...out, box, matches: gradeMatches(s, found) };
        } catch (e) {
          out.errors.push({ name: box.name, message: e.message });
        }
      }
      return out;
    }
    // The library's tags and size change slowly. Don't reload them per scene.
    const slow = new Map();
    function recent(key, load) {
      const old = slow.get(key);
      if (old?.until > Date.now()) return old.value;
      const value = load();
      slow.set(key, { value, until: Date.now() + 1800000 });
      value.catch(() => slow.delete(key));
      return value;
    }
    /**
     * StashNet learns from the pictures what each common tag looks like here.
     * Returns the scenes that fit a tag, best first, or null if it isn't learned.
     * One answer covers the whole library, so it is reused for later scenes.
     */
    const lookalikes = (tag) =>
      recent("look." + tag.id, async () => {
        const limit = Math.min(5000, tag.scene_count);
        const r = await call("net", {
          args: { mode: "search", text: tag.name, types: ["scene"], limit },
        });
        if (r.problem) throw Error(r.problem);
        return r.tag ? new Map(r.results.map((x, i) => [String(x.id), i])) : null;
      });
    async function suggestTags(s, net, excluded) {
      const named = recent("tags", () => call("tags"))
        .then(({ tags }) => namedTags(s, tags, excluded).map((t) => ({ ...t, sources: [], named: true, sure: true })))
        .catch(() => []);
      const seen = async () => {
        // average: compare whole scenes, not the single most similar frame.
        const { results } = await net("similar", { types: ["scene"], limit: 30, average: true });
        const ids = results.map((x) => String(x.id)).filter((id) => id !== s.id);
        if (!ids.length) return [];
        const { scenes } = await call("neighbors", { ids: [s.id, ...ids] });
        const own =
          scenes.find((x) => x.id === s.id)?.files.map((x) => x.fingerprint).filter(Boolean) || [];
        const total = await recent("total", () => call("total")).then((x) => x.count, () => null);
        const carried = new Set((s.tags || []).map((t) => String(t.id)));
        const list = distinctTags(
          votes(s.id, scenes.filter((x) => !x.files.some((f) => own.includes(f.fingerprint))), excluded),
          total,
        )
          .filter((t) => !carried.has(String(t.id)))
          .slice(0, 8);
        const checked = [];
        const todo = list.entries();
        // Each check starts a StashNet process, so run only a few at a time.
        await Promise.all(
          [1, 2, 3].map(async () => {
            for (const [i, t] of todo) {
              const about = t.sources.length + " of " + t.voters + " similar scenes";
              // StashNet learns tags from 30 items on.
              const fit = t.scene_count >= 30 ? await lookalikes(t).catch(() => null) : null;
              const limit = Math.min(5000, t.scene_count);
              const place = fit?.get(String(s.id));
              if (!fit) {
                if (t.share >= 0.5) checked[i] = { ...t, sure: false, why: "not checked, " + about };
              } else if (place != null)
                checked[i] = {
                  ...t,
                  sure: place < limit / 2,
                  why: (place < limit / 2 ? "fits the picture, " : "may fit the picture, ") + about,
                };
            }
          }),
        );
        return checked.filter(Boolean).sort((a, b) => b.sure - a.sure);
      };
      const [fromName, fromPicture] = await Promise.all([
        named,
        seen().catch((e) => e),
      ]);
      if (fromPicture instanceof Error) {
        if (!fromName.length) throw fromPicture;
        return fromName;
      }
      return [...fromName, ...fromPicture.filter((t) => !fromName.some((x) => x.id === t.id))];
    }
    async function analyze(s, mode, opts = {}, refresh = false) {
      const item = { type: "scene", id: s.id };
      const key = JSON.stringify([
        s.id,
        s.files.map((f) => [f.id, f.mod_time]),
        mode === "similar" && s.title,
        mode,
        opts.excluded,
        opts.version,
      ]);
      const frame = opts.at != null;
      if (!frame) {
        if (pending.has(key)) return pending.get(key);
        const old = cache.get(key);
        if (!refresh && old?.until > Date.now()) return old.data;
      }
      const run = async () => {
        if (mode === "lookup") return lookup(s);
        const net = async (mode, args = {}) => {
          const r = await call("net", { args: { mode, item, ...args } });
          if (mode === "suggest_markers" && r.problem === "has_markers")
            return { markers: [] };
          if (mode === "identify" && r.problem === "no_face")
            return { faces: [] };
          if (r.problem)
            throw Error(
              r.problem +
                " • " +
                (problems[r.problem] || "Check StashNet settings and indexes."),
            );
          return r;
        };
        if (mode === "identify") {
          if (frame) item.at = opts.at;
          const { faces } = await net(mode, {
            limit: 5,
            ...(opts.image ? { image: opts.image } : {}),
          });
          const ids = [
            ...new Set(
              faces.flatMap((f) =>
                f.matches
                  .filter((m) => m.local !== false)
                  .map((m) => String(m.id)),
              ),
            ),
          ];
          const people = ids.length
            ? (await call("performers", { ids, filter: { per_page: -1 } }))
                .performers
            : [];
          return faces.map((f) =>
            f.matches.map((m) => ({
              ...m,
              ...people.find((p) => p.id === String(m.id)),
            })),
          );
        }
        if (mode === "similar") return suggestTags(s, net, opts.excluded || "");
        if (mode === "studio") return (await net(mode)).items[0] || {};
        return (await net(mode)).markers;
      };
      if (frame) return run();
      const promise = run()
        .then((data) => {
          if (data.errors?.length) return data;
          if (cache.size >= 400) cache.delete(cache.keys().next().value);
          cache.set(key, { data, until: Date.now() + 1800000 });
          return data;
        })
        .finally(() => pending.delete(key));
      pending.set(key, promise);
      return promise;
    }
    function save(id, action) {
      const job = (writes.get(id) || Promise.resolve())
        .catch(() => {})
        .then(() => apply(id, action));
      writes.set(id, job);
      return job.finally(() => {
        if (writes.get(id) === job) writes.delete(id);
      });
    }
    async function ensure(kind, create) {
      const name = create.name.trim();
      if (!name) throw Error("Enter a name.");
      const isTag = kind === "tags",
        isStudio = kind === "studio_id",
        key = JSON.stringify([kind, norm(name), create.stash_ids]);
      if (!created.has(key)) {
        const resolve = async () => {
          const items = isTag
            ? (await call("tags")).tags
            : isStudio
              ? (await call("studios", { filter: { per_page: -1 } })).studios
              : (await call("performers", { filter: { per_page: -1 } }))
                  .performers;
          const matches = same(items, name);
          if (!isTag && !isStudio) {
            const ids = items.filter((p) =>
              p.stash_ids.some((x) =>
                create.stash_ids?.some(
                  (y) =>
                    y.endpoint === x.endpoint && y.stash_id === x.stash_id,
                ),
              ),
            );
            if (ids.length === 1) return ids[0].id;
            if (ids.length || matches.length)
              throw Error(
                "Possible existing performer: " + name + ". Search and link the correct profile.",
              );
          }
          if (matches.length > 1)
            throw Error(
              isStudio
                ? "Ambiguous name. Choose an existing studio."
                : "Ambiguous name. Choose an existing tag.",
            );
          const mut = isTag ? "tag" : isStudio ? "studio" : "person";
          if (matches[0]) return matches[0].id;
          const { image, ...input } = { ...create, name };
          if (!image) return (await call(mut, { input })).id;
          // Stash downloads the image itself. Don't lose the record over it.
          return (
            await call(mut, { input: { ...input, image } }).catch(() => call(mut, { input }))
          ).id;
        };
        created.set(
          key,
          resolve().catch((e) => {
            created.delete(key);
            throw e;
          }),
        );
      }
      return created.get(key);
    }
    async function applyBatch(id, a, current) {
      const readField = (s, k) => (k === "studio_id" ? s.studio?.id : s[k]) ?? null;
      const eq = (x, y) => String(x ?? "").trim() === String(y ?? "").trim();
      const idOf = {
        performers: (x) => String(x.id ?? x),
        tags: (x) => String(x.id ?? x),
        urls: (x) => x,
        stash_ids: (x) => x.endpoint + "#" + x.stash_id,
      };
      const inputs = { performers: "performer_ids", tags: "tag_ids", urls: "urls", stash_ids: "stash_ids" };
      for (const [k, v] of Object.entries(a.expected))
        if (!eq(readField(current, k), v)) throw Error("Changed elsewhere. Reload before replacing.");
      const set = { ...a.set };
      if (a.createStudio) set.studio_id = await ensure("studio_id", a.createStudio);
      const input = { id }, undo = { kind: "batch", set: {}, expected: {}, add: {}, remove: {} };
      for (const [k, v] of Object.entries(set)) {
        if (eq(readField(current, k), v)) continue;
        input[k] = v;
        undo.set[k] = readField(current, k);
        undo.expected[k] = v;
      }
      const wanted = {};
      for (const [kind, key] of Object.entries(idOf)) {
        const add = [];
        for (const x of a.add?.[kind] || []) add.push(x.create ? await ensure(kind, x.create) : x);
        const old = (current[kind] || []).map((x) =>
          kind === "stash_ids" ? { endpoint: x.endpoint, stash_id: x.stash_id } : kind === "urls" ? x : String(x.id),
        );
        const drop = new Set((a.remove?.[kind] || []).map(key));
        // A scene has one ID per database.
        if (kind === "stash_ids")
          for (const x of old)
            if (add.some((y) => y.endpoint === x.endpoint && y.stash_id !== x.stash_id)) drop.add(key(x));
        const next = new Map(old.filter((x) => !drop.has(key(x))).map((x) => [key(x), x]));
        const before = new Set(old.map(key));
        for (const x of add) next.set(key(x), x);
        const added = [...next.values()].filter((x) => !before.has(key(x)));
        const removed = old.filter((x) => !next.has(key(x)));
        if (!added.length && !removed.length) continue;
        input[inputs[kind]] = [...next.values()];
        wanted[kind] = { added, removed };
        undo.add[kind] = removed;
        undo.remove[kind] = added;
      }
      const changed = Object.keys(input).length > 1;
      if (changed) await call("edit", { input });
      return {
        undo: changed ? undo : undefined,
        check: (s) =>
          Object.entries(set).every(([k, v]) => eq(readField(s, k), v)) &&
          Object.entries(wanted).every(([kind, { added, removed }]) => {
            const now = new Set((s[kind] || []).map(idOf[kind]));
            return (
              added.every((x) => now.has(idOf[kind](x))) && !removed.some((x) => now.has(idOf[kind](x)))
            );
          }),
      };
    }
    async function apply(id, a) {
      const current = await scene(id);
      let undo, check;
      if (a.create) {
        const isStudio = a.kind === "studio_id";
        const resolvedId = await ensure(a.kind, a.create);
        a = isStudio
          ? { kind: "studio_id", value: resolvedId, expected: a.expected }
          : { kind: a.kind, value: resolvedId };
      }
      if (a.kind === "batch") {
        ({ undo, check } = await applyBatch(id, a, current));
      } else if (["tags", "performers"].includes(a.kind)) {
        const has = (s) => s[a.kind].some((x) => x.id === a.value);
        if (has(current) === !!a.remove) {
          await call("links", {
            input: {
              ids: [id],
              [a.kind === "tags" ? "tag_ids" : "performer_ids"]: {
                ids: [a.value],
                mode: a.remove ? "REMOVE" : "ADD",
              },
            },
          });
          undo = { ...a, remove: !a.remove };
        }
        check = (s) => has(s) !== !!a.remove;
      } else if (a.kind === "marker") {
        const m = a.value;
        const dur = current.files?.[0]?.duration;
        if (
          !Number.isFinite(m.seconds) ||
          m.seconds < 0 ||
          (Number.isFinite(dur) && dur > 0 && m.seconds > dur) ||
          (m.end_seconds != null &&
            (!(m.end_seconds > m.seconds) ||
              (Number.isFinite(dur) && dur > 0 && m.end_seconds > dur)))
        )
          throw Error("Check marker times.");
        if (
          current.scene_markers.some(
            (x) =>
              x.primary_tag.id === m.primary_tag_id &&
              Math.abs(x.seconds - m.seconds) < 0.01,
          )
        )
          throw Error("Marker already exists.");
        const saved = await call("marker", { input: { ...m, scene_id: id } });
        check = (s) => s.scene_markers.some((x) => x.id === saved.id);
        undo = { kind: "removeMarker", value: saved.id };
      } else if (a.kind === "removeMarker") {
        if (
          !current.scene_markers.some(
            (m) => m.id === a.value && m.updated_at === a.expected,
          )
        )
          throw Error("Marker changed. Review it first.");
        await call("removeMarker", { id: a.value });
        check = (s) => !s.scene_markers.some((x) => x.id === a.value);
      } else {
        const read = (s) =>
          a.kind === "studio_id" ? (s.studio?.id ?? null) : s[a.kind];
        if (read(current) !== a.expected)
          throw Error("Changed elsewhere. Reload before replacing.");
        await call("edit", { input: { id, [a.kind]: a.value } });
        check = (s) => read(s) === a.value;
        undo = { kind: a.kind, expected: a.value, value: a.expected };
      }
      const fresh = await scene(id);
      if (!check(fresh))
        throw Error("Could not verify save. Reload and check.");
      if (undo?.kind === "removeMarker")
        undo.expected = fresh.scene_markers.find(
          (m) => m.id === undo.value,
        ).updated_at;
      return { fresh, undo };
    }
    return { analyze, save, scene, call };
  }
  const core = {
    queries,
    client,
    votes,
    namedTags,
    distinctTags,
    draft,
    norm,
    same,
    pathMentions,
    dedupeFaces,
    formatScore,
    looksLikeFilename,
    missingSummary,
    orderBoxes,
    gradeMatches,
    isSure,
    performerInput,
    proposals,
    batchFrom,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = core;
  else window.SceneOrganizerCore = core;
})();
