const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  client,
  votes,
  namedTags,
  distinctTags,
  draft,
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
} = require("../../plugins/sceneOrganizer/organizer.js");
const base = () => ({
  id: "1",
  studio: { id: "2", name: "Blue" },
  files: [{ id: "5", duration: 100 }],
  tags: [],
  performers: [],
  scene_markers: [],
  title: "Original",
  details: "Keep",
});
function fixture() {
  const s = base(),
    events = [];
  let fail = false;
  const db = client(async (k, { input, id } = {}) => {
    events.push(k);
    if (k === "scene") return structuredClone(s);
    if (k === "links") {
      if (fail) {
        fail = false;
        throw Error("offline");
      }
      const kind = input.tag_ids ? "tags" : "performers",
        link = input.tag_ids || input.performer_ids;
      if (link.mode === "ADD") s[kind].push({ id: link.ids[0] });
      else s[kind] = s[kind].filter((x) => x.id !== link.ids[0]);
    }
    if (k === "tags")
      return { tags: [{ name: "Blue", aliases: ["Azure"], id: "4" }] };
    if (k === "performers") return { performers: [] };
    if (k === "studios")
      return { studios: [{ name: "Existing Studio", aliases: ["ExStud"], id: "9" }] };
    if (k === "tag" || k === "person" || k === "studio") return { id: "8" };
    if (k === "edit") {
      if ("studio_id" in input) s.studio = input.studio_id ? { id: input.studio_id, name: "Updated" } : null;
      else Object.assign(s, input);
    }
    if (k === "marker") {
      s.scene_markers.push({
        id: "88",
        updated_at: "a",
        primary_tag: { id: input.primary_tag_id },
        seconds: input.seconds,
      });
      return { id: "88" };
    }
    if (k === "removeMarker")
      s.scene_markers = s.scene_markers.filter((x) => x.id !== id);
  });
  return { s, events, save: (a) => db.save("1", a), fail: () => (fail = true) };
}
test("additive rapid edits, duplicate click and isolated undo", async () => {
  const { save, s, events } = fixture();
  const [a] = await Promise.all(
    ["1", "2", "2"].map((value) => save({ kind: "tags", value })),
  );
  await save({ kind: "performers", value: "7" });
  await save(a.undo);
  assert.deepEqual(s.tags, [{ id: "2" }]);
  assert.equal(s.performers[0].id, "7");
  assert.equal(s.studio.id, "2");
  assert.equal(events.filter((k) => k === "links").length, 4);
});
for (const [kind, key] of [
  ["tags", "tag"],
  ["performers", "person"],
])
  test("retry " + kind + " creation after link failure", async () => {
    const { save, s, events, fail } = fixture(),
      a = { kind, create: { name: "Violet" } };
    fail();
    await assert.rejects(save(a), /offline/);
    await save(a);
    assert.equal(events.filter((x) => x === key).length, 1);
    assert.equal(s[kind][0].id, "8");
  });
test("reuse alias and reject stale edits", async () => {
  const { save, s, events } = fixture();
  await save({ kind: "tags", create: { name: " azure " } });
  assert.equal(s.tags[0].id, "4");
  assert(!events.includes("tag"));
  await assert.rejects(
    save({ kind: "studio_id", expected: null, value: "5" }),
    /Changed/,
  );
  await save({ kind: "title", value: "New", expected: "Original" });
  assert.equal(s.details, "Keep");
});
test("marker undo refuses a changed marker", async () => {
  const { save, s } = fixture();
  const { undo } = await save({
    kind: "marker",
    value: { seconds: 5, primary_tag_id: "2" },
  });
  s.scene_markers[0].updated_at = "b";
  await assert.rejects(save(undo), /changed/);
});
test("template omits empty sections and votes exclude repeated scenes and files", () => {
  assert.equal(draft(base(), "{performers} | {studio} | Date {date}"), "Blue");
  const scene = (id) => ({
    id,
    files: [{ fingerprint: "abc" }],
    tags: [{ name: "Blue", id: "8", scene_count: 3 }],
  });
  assert.deepEqual(votes("1", ["1", "2", "2", "3"].map(scene))[0].sources, [
    "2",
  ]);
});
test("deduplicate simultaneous and cached analysis, bypass for frames, retry errors", async () => {
  let calls = 0;
  const db = client(async () => {
    calls++;
    return calls === 1 ? { problem: "gallery_empty" } : { faces: [] };
  });
  const load = (opts) => db.analyze(base(), "identify", opts);
  await assert.rejects(load(), /gallery/);
  await Promise.all([load(), load()]);
  await load();
  assert.equal(calls, 2);
  await load({ at: 0 });
  await load({ at: 0 });
  assert.equal(calls, 4);
});
test("pathMentions, dedupeFaces, and formatScore helpers", () => {
  const scene = { files: [{ path: "/media/Studios/Acme_Corp/Jane.Doe-2026.mp4" }] };
  assert.equal(pathMentions(scene, { name: "Jane Doe" }), true);
  assert.equal(pathMentions(scene, { name: "Other", aliases: ["Acme Corp"] }), true);
  assert.equal(pathMentions(scene, { name: "Jan" }), false);
  assert.equal(pathMentions(scene, { name: "Al" }), false);

  const deduped = dedupeFaces([
    [{ id: "1", name: "Alice", score: 0.6 }, { id: "2", name: "Bob", score: 0.7 }],
    [{ id: "1", name: "Alice", score: 0.92 }],
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].id, "1");
  assert.equal(deduped[0].score, 0.92);

  assert.equal(formatScore(0.846), "85%");
  assert.equal(formatScore(1.5), "1.50");
});
test("studio create reuses alias or creates new studio and fileless marker save does not throw", async () => {
  const { save, s, events } = fixture();
  // Reuse existing studio by alias
  await save({ kind: "studio_id", expected: "2", create: { name: "ExStud" } });
  assert.equal(s.studio.id, "9");
  assert.ok(!events.includes("studio"));

  // Create brand-new studio
  await save({ kind: "studio_id", expected: "9", create: { name: "Fresh Brand" } });
  assert.equal(s.studio.id, "8");
  assert.ok(events.includes("studio"));

  // Fileless scene marker creation does not crash on missing duration
  s.files = [];
  const { undo } = await save({ kind: "marker", value: { seconds: 12, primary_tag_id: "4" } });
  assert.equal(undo.kind, "removeMarker");
});
test("looksLikeFilename and missingSummary", () => {
  assert.equal(looksLikeFilename("", "clip.mp4"), true);
  assert.equal(looksLikeFilename("clip_1080p.mp4", "clip_1080p.mp4"), true);
  assert.equal(looksLikeFilename("Summer Poolside", "clip_1080p.mp4"), false);

  const incomplete = {
    title: "raw_1080p.mp4",
    files: [{ basename: "raw_1080p.mp4" }],
    performers: [],
    studio: null,
    tags: [],
    organized: false,
  };
  assert.deepEqual(missingSummary(incomplete), [
    "No performers",
    "No studio",
    "No tags",
    "Filename title",
    "Unorganized",
  ]);
});

const BOXES = [
  { name: "ThePornDB", endpoint: "https://theporndb.net/graphql" },
  { name: "FansDB", endpoint: "https://fansdb.cc/graphql" },
  { name: "StashDB", endpoint: "https://stashdb.org/graphql" },
];
const file = {
  id: "5",
  basename: "raw_1080p.mp4",
  path: "/m/raw_1080p.mp4",
  duration: 100,
  fingerprints: [
    { type: "oshash", value: "AA" },
    { type: "phash", value: "pp" },
  ],
};
const blank = (extra) => ({
  id: "1", title: "", details: "", date: null, code: "", urls: [], stash_ids: [],
  studio: null, performers: [], tags: [], scene_markers: [], organized: false, files: [file], ...extra,
});
const hit = (extra) => ({
  title: "Found", date: "2024-01-02", details: "Text", urls: ["https://a"], remote_site_id: "r1", duration: 100,
  fingerprints: [{ algorithm: "OSHASH", hash: "aa", duration: 100, submissions: 3 }],
  studio: { stored_id: "20", name: "Acme" },
  performers: [{ stored_id: "10", name: "Alice" }, { stored_id: null, name: "Zoe", gender: "Transgender Female", height: "170", aliases: "Zoe, Z", images: ["https://img"], remote_site_id: "p1" }],
  tags: [{ stored_id: "30", name: "Pool" }, { stored_id: null, name: "Unknown tag" }],
  ...extra,
});
const boxRun = async (answers) => {
  const asked = [];
  const db = client(async (k, v) => {
    if (k === "boxes") return { general: { stashBoxes: BOXES } };
    const name = BOXES.find((b) => b.endpoint === v.source.stash_box_endpoint).name;
    asked.push(name);
    const x = answers[name];
    if (x instanceof Error) throw x;
    return x || [];
  });
  return { asked, db, out: await db.analyze(blank(), "lookup") };
};
test("databases are asked in order and ThePornDB only when the others have nothing", async () => {
  assert.deepEqual(orderBoxes(BOXES).map((b) => b.name), ["StashDB", "FansDB", "ThePornDB"]);
  assert.deepEqual((await boxRun({ StashDB: [hit()], FansDB: [hit()] })).asked, ["StashDB"]);
  assert.deepEqual((await boxRun({ FansDB: [hit()] })).asked, ["StashDB", "FansDB"]);
  const last = await boxRun({ ThePornDB: [hit()] });
  assert.deepEqual(last.asked, ["StashDB", "FansDB", "ThePornDB"]);
  assert.equal(last.out.box.name, "ThePornDB");
  // An outage is not "nothing", and is not cached.
  const down = await boxRun({ StashDB: Error("offline"), ThePornDB: [hit()] });
  assert.deepEqual(down.asked, ["StashDB", "FansDB"]);
  assert.deepEqual(down.out.skipped, ["ThePornDB"]);
  await down.db.analyze(blank(), "lookup");
  assert.equal(down.asked.length, 4);
});
test("match grading separates same file, same length and doubtful matches", () => {
  const visual = (duration, submissions = 1) =>
    hit({ duration, fingerprints: [{ algorithm: "PHASH", hash: "pp", duration, submissions }] });
  const graded = gradeMatches(blank(), [visual(300, 90), visual(102), hit()]);
  assert.deepEqual(graded.map((m) => m.level), ["exact", "likely", "check"]);
  assert.equal(isSure(graded), true);
  assert.equal(isSure(gradeMatches(blank(), [visual(300)])), false);
  assert.equal(isSure(gradeMatches(blank(), [visual(101), visual(102)])), false);
  assert.equal(isSure([]), false);
});
const box = BOXES[2];
const ticked = (items) => items.filter((x) => x.on).map((x) => x.label + ":" + x.value);
test("proposals tick safe values and never overwrite existing metadata", () => {
  const all = proposals(blank(), { box, match: hit(), sure: true });
  assert.deepEqual(ticked(all), [
    "Title:Found", "Date:2024-01-02", "Studio:Acme", "Performer:Alice", "Performer:Zoe",
    "Tag:Pool", "Description:Text", "Links:https://a", "Database ID:r1",
  ]);
  assert.deepEqual(ticked(proposals(blank(), { box, match: hit(), sure: false })), []);
  const kept = proposals(
    blank({ title: "Mine", date: "2020-01-01", details: "Mine", studio: { id: "9", name: "Other" } }),
    { box, match: hit(), sure: true },
  );
  for (const label of ["Title", "Date", "Studio", "Description"]) {
    const x = kept.find((x) => x.label === label);
    assert.equal(x.on, false);
    assert.ok(x.replaces);
  }
});
test("StashNet fills gaps only and unscored studios stay unticked", () => {
  const results = {
    identify: { data: [[{ id: "11", name: "Bea", score: 0.95 }, { id: "12", name: "Low", score: 0.5 }]] },
    studio: { data: { guess: { id: "21", name: "Guess" } } },
    similar: { data: [{ id: "31", name: "Beach", sources: ["1"], sure: true, why: "" }, { id: "32", name: "Rare", sources: ["1"], sure: false, why: "" }] },
  };
  const alone = proposals(blank(), { results });
  assert.deepEqual(ticked(alone), ["Performer:Bea", "Tag:Beach"]);
  assert.equal(alone.find((x) => x.value === "Guess").on, false);
  const both = ticked(proposals(blank(), { box, match: hit(), sure: true, results }));
  assert(!both.includes("Performer:Bea") && !both.includes("Tag:Beach"));
});
test("new performer input is valid for Stash", () => {
  assert.deepEqual(performerInput(hit().performers[1], box.endpoint), {
    name: "Zoe", gender: "TRANSGENDER_FEMALE", height_cm: 170, alias_list: ["Z"], image: "https://img",
    stash_ids: [{ endpoint: box.endpoint, stash_id: "p1" }],
  });
});
test("batch saves everything in one edit and undo restores the scene", async () => {
  const s = blank({ tags: [{ id: "1" }], urls: ["https://old"], stash_ids: [{ endpoint: box.endpoint, stash_id: "old" }] });
  const start = structuredClone(s), calls = [];
  let badImage = true;
  const db = client(async (k, { input } = {}) => {
    calls.push(k);
    if (k === "scene") return structuredClone(s);
    if (k === "performers") return { performers: [] };
    if (k === "person") {
      if (input.image && badImage) throw Error("image download failed");
      return { id: "77" };
    }
    const { id, performer_ids, tag_ids, studio_id, ...rest } = input;
    Object.assign(s, rest);
    if (performer_ids) s.performers = performer_ids.map((id) => ({ id }));
    if (tag_ids) s.tags = tag_ids.map((id) => ({ id }));
    if (studio_id !== undefined) s.studio = studio_id && { id: studio_id };
    return { id };
  });
  const items = proposals(s, { box, match: hit(), sure: true }).filter((x) => x.on);
  const action = batchFrom(s, items, { organized: true });
  const { undo } = await db.save("1", action);
  assert.equal(calls.filter((k) => k === "edit").length, 1);
  assert.deepEqual(s.performers, [{ id: "10" }, { id: "77" }]);
  assert.deepEqual(s.tags, [{ id: "1" }, { id: "30" }]);
  assert.deepEqual(s.stash_ids, [{ endpoint: box.endpoint, stash_id: "r1" }]);
  assert.equal(s.organized, true);
  await db.save("1", undo);
  assert.deepEqual({ ...s, title: s.title ?? "", details: s.details ?? "" }, start);
  s.title = "Edited elsewhere";
  await assert.rejects(db.save("1", action), /Changed elsewhere/);
});

test("tag suggestions need the picture or the file name, not just similar scenes", async () => {
  const tag = (id, name, scene_count) => ({ id, name, scene_count });
  const common = tag("1", "Everywhere", 900), fits = tag("2", "Beach", 100), weak = tag("3", "Sofa", 100),
    wrong = tag("4", "Snow", 100), rare = tag("5", "Yacht", 10), rareFew = tag("6", "Tent", 10);
  const near = Array.from({ length: 10 }, (_, i) => ({
    id: String(100 + i),
    files: [],
    tags: [common, ...(i < 6 ? [fits, weak, wrong, rare] : []), ...(i < 4 ? [rareFew] : [])],
  }));
  const place = { Beach: 10, Sofa: 80 }, asked = [];
  const db = client(async (k, v) => {
    if (k === "tags") return { tags: [{ id: "9", name: "Pool", aliases: [] }, { id: "8", name: "Raw", aliases: [] }] };
    if (k === "total") return { count: 1000 };
    if (k === "neighbors") return { scenes: near };
    if (v.args.mode === "similar") {
      assert.equal(v.args.average, true);
      return { results: near.map(({ id }) => ({ id })) };
    }
    asked.push(v.args.text);
    const results = Array.from({ length: 100 }, (_, i) => ({ id: "x" + i }));
    if (v.args.text in place) results[place[v.args.text]] = { id: "1" };
    return { tag: v.args.text, results };
  });
  const scene = blank({ title: "Pool day" });
  const got = await db.analyze(scene, "similar", { excluded: "raw" });
  assert.deepEqual(got.map((t) => [t.name, t.sure]), [["Pool", true], ["Beach", true], ["Yacht", false], ["Sofa", false]]);
  // The learned tags are reused for the next scene.
  assert.deepEqual([...asked].sort(), ["Beach", "Snow", "Sofa"]);
  await db.analyze({ ...scene, id: "77", title: "" }, "similar", {});
  assert.equal(asked.length, 3);
  assert.deepEqual(namedTags(scene, [{ name: "Poo" }, { name: "x", aliases: ["pool"] }]).length, 1);
  assert.equal(distinctTags([{ ...common, sources: ["1", "2", "3"], voters: 3 }], 1000).length, 0);
});
test("file name tags survive a StashNet failure", async () => {
  const db = client(async (k) => {
    if (k === "tags") return { tags: [{ id: "9", name: "Pool" }] };
    throw Error("offline");
  });
  assert.equal((await db.analyze(blank({ title: "Pool" }), "similar", {}))[0].name, "Pool");
  await assert.rejects(db.analyze(blank(), "similar", {}), /offline/);
});
