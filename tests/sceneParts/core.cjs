const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  detailChanges,
  suggest,
  ordered,
  numberNew,
  move,
} = require("../../plugins/sceneParts/parts.js");
let next = 0;
const scene = (title, more = {}) => ({
  id: String(++next),
  title,
  files: [{ basename: "x.mp4" }],
  studio: null,
  performers: [],
  groups: [],
  ...more,
});
const file = (basename, more) => scene("", { files: [{ basename }], ...more });
const names = (list) =>
  suggest(list).map((s) => [s.name, s.parts.map((p) => p.n), s.level]);

for (const [label, titles, name, numbers, level] of [
  [
    "marked",
    ["Lake House Part 2", "Lake House Part 1"],
    "Lake House",
    [1, 2],
    2,
  ],
  [
    "short marker",
    ["Lake House pt.1", "Lake House Pt 2"],
    "Lake House",
    [1, 2],
    2,
  ],
  [
    "other subtitles",
    ["Lake House - Part 1 - Rain", "Lake House - Part 2 - Sun"],
    "Lake House",
    [1, 2],
    2,
  ],
  [
    "marker first",
    ["Part 1 - Lake House", "Part 2 - Lake House"],
    "Lake House",
    [1, 2],
    2,
  ],
  [
    "words and romans",
    ["Lake House Part One", "Lake House Part II"],
    "Lake House",
    [1, 2],
    2,
  ],
  ["of", ["Lake House (1/2)", "Lake House (2 of 2)"], "Lake House", [1, 2], 2],
  ["episodes", ["Lake S01E01 Rain", "Lake S01E02 Sun"], "Lake S01", [1, 2], 2],
  [
    "no number on the first",
    ["Lake House", "Lake House 2", "Lake House 3"],
    "Lake House",
    [1, 2, 3],
    0,
  ],
  [
    "first unmarked",
    ["Lake House", "Lake House Part 2"],
    "Lake House",
    [1, 2],
    1,
  ],
  ["number inside", ["Lake 1 House", "Lake 2 House"], "Lake", [1, 2], 0],
  [
    "weak subtitles",
    ["Lake House 1 - Rain", "Lake House 2 - Sun"],
    "Lake House",
    [1, 2],
    0,
  ],
  [
    "missing part",
    ["Lake House Part 1", "Lake House Part 4"],
    "Lake House",
    [1, 4],
    2,
  ],
])
  test(label, () =>
    assert.deepEqual(names(titles.map((t) => scene(t))), [
      [name, numbers, level],
    ]),
  );

test("levels", () => {
  const by = (id) => ({ performers: [{ id }] });
  const level = (...list) => names(list)[0][2];
  // Only a number: never near certain, also with the same performer.
  const crush = ["Cherry Crush - JOI.mp4", "Cherry Crush - JOI 2.mp4"];
  assert.equal(level(...crush.map((n) => file(n))), 0);
  assert.equal(level(...crush.map((n) => file(n, by("1")))), 1);
  assert.equal(level(file("Cage - S01E01.mp4"), file("Cage - S01E02.mp4")), 2);
  assert.equal(level(scene("Lake Vol. 1"), scene("Lake Vol. 2")), 1);
  assert.equal(level(scene("Lake Scene 1"), scene("Lake Scene 2")), 1);
  // A series with new people every time.
  const [a, b] = ["Lake Episode 1", "Lake Episode 2"];
  assert.equal(level(scene(a, by("1")), scene(b, by("1"))), 2);
  assert.equal(level(scene(a, by("1")), scene(b, by("2"))), 1);
  // The clearest label counts.
  assert.deepEqual(
    names([scene("Lake Vol. 2 Part 1"), scene("Lake Vol. 2 Part 2")]),
    [["Lake Vol 2", [1, 2], 2]],
  );
});
test("filenames", () => {
  assert.deepEqual(
    names([
      file("lake_house.cd1.1080p.mp4"),
      file("lake.house.CD2.720p.x264.wmv"),
    ]),
    [["lake house", [1, 2], 2]],
  );
  assert.deepEqual(names([file("lakehouse1.mp4"), file("lakehouse2.avi")]), [
    ["lakehouse", [1, 2], 0],
  ]);
  // The title is used too, but both lead to one suggestion.
  assert.equal(
    names([
      scene("Lake Part 1", { files: [{ basename: "lake-1.mp4" }] }),
      scene("Lake Part 2", { files: [{ basename: "lake-2.mp4" }] }),
    ]).length,
    1,
  );
  // Titles without a number, files with one.
  assert.equal(
    names([
      scene("Lake House", { files: [{ basename: "lhouse part 1.mp4" }] }),
      scene("Lake House", { files: [{ basename: "lhouse part 2.mp4" }] }),
    ]).length,
    1,
  );
});
test("seasons stay apart", () => {
  const list = [
    "Cage - S01E01",
    "Cage - S01E02",
    "Cage - S02E01",
    "Cage - S02E02",
  ];
  assert.deepEqual(names(list.map((t) => scene(t))), [
    ["Cage - S01", [1, 2], 2],
    ["Cage - S02", [1, 2], 2],
  ]);
});
test("no false friends", () => {
  for (const titles of [
    ["Lake House 1080p", "Lake House 720p"],
    ["Lake 2021-03-04", "Lake 2021-03-05"],
    ["Lake 21.03.04", "Lake 21.03.05"],
    ["Lake 2019", "Lake 2020"],
    ["video 1", "video 2"],
    ["Part 1", "Part 2"],
    ["1", "2"],
    ["IMG_0001", "IMG_0002"],
    ["Lake House 24/7", "Lake House"],
    ["Lake House 3", "Lake House 40"],
    ["Lake House", "Lake House"],
    Array.from({ length: 30 }, (_, i) => "Lake House " + (i + 1)),
  ])
    assert.deepEqual(names(titles.map((t) => scene(t))), [], titles[0]);
});
test("studios, performers and repeated numbers", () => {
  const a = { studio: { id: "1" } },
    b = { studio: { id: "2" } },
    who = { performers: [{ id: "9" }] };
  assert.deepEqual(names([scene("Lake 1", a), scene("Lake 2", b)]), []);
  assert.equal(
    names([
      scene("Lake 1", a),
      scene("Lake 2", a),
      scene("Lake 1", b),
      scene("Lake 2", b),
    ]).length,
    2,
  );
  assert.equal(names([scene("Lake 1", who), scene("Lake 2", who)])[0][2], 1);
  const [s] = suggest([
    scene("Lake Part 1"),
    scene("Lake Part 1"),
    scene("Lake Part 2"),
  ]);
  assert.deepEqual(
    s.parts.map((p) => p.repeated),
    [false, true, false],
  );
  assert.equal(s.level, 1);
});
test("already linked", () => {
  const g = (i, name = "Lake") => ({
    groups: [{ group: { id: "5", name }, scene_index: i }],
  });
  assert.deepEqual(
    names([scene("Lake Part 1", g(1)), scene("Lake Part 2", g(2))]),
    [],
  );
  const [s] = suggest([
    scene("Lake Part 1", g(1)),
    scene("Lake Part 2", g(2)),
    scene("Lake Part 3"),
  ]);
  assert.equal(s.group.id, "5");
  assert.deepEqual(
    s.parts.map((p) => p.linked),
    [true, true, false],
  );
  // One scene in an unrelated group does not pull the others in.
  assert.equal(
    suggest([scene("Lake Part 1", g(1, "Best of")), scene("Lake Part 2")])[0]
      .group,
    null,
  );
});
test("order and numbers", () => {
  const at = (id, i) => ({
    id,
    title: "Lake " + id,
    groups: [{ group: { id: "5" }, scene_index: i }],
  });
  const list = ordered(
    [at("10", null), at("3", 4), at("2", null), at("7", 1)],
    "5",
  );
  assert.deepEqual(
    list.map((x) => x.scene.id),
    ["7", "3", "2", "10"],
  );
  // Unclear numbers are written again from 1.
  assert.deepEqual(move(list, 3, 2), [
    { id: "3", index: 2 },
    { id: "10", index: 3 },
    { id: "2", index: 4 },
  ]);
  const gap = ordered([at("1", 1), at("2", 3)], "5");
  assert.deepEqual(move(gap, 1, 0), [
    { id: "2", index: 1 },
    { id: "1", index: 3 },
  ]);
  const part = (id, n) => ({ scene: { id }, n });
  assert.deepEqual(numberNew(gap, [part("1", 1), part("8", 2)]), [
    { id: "8", index: 2 },
  ]);
  assert.deepEqual(numberNew(gap, [part("8", 3)]), [{ id: "8", index: 4 }]);
  assert.deepEqual(numberNew([], [part("8", 1), part("9", 1)]), [
    { id: "8", index: 1 },
    { id: "9", index: 2 },
  ]);
});
test("group details", () => {
  const part = (tags, more = {}) => ({
    scene: {
      studio: { id: "1" },
      date: "2020-01-02",
      files: [{ duration: 60.4 }],
      tags: tags.map((id) => ({ id })),
      ...more,
    },
  });
  const empty = { studio: null, date: null, duration: null, tags: [] };
  const two = [part(["1", "2"]), part(["2", "1", "3"], { date: "2021-01-01" })];
  const all = {
    studio_id: "1",
    date: "2020-01-02",
    duration: 121,
    tag_ids: ["1", "2"],
  };
  assert.deepEqual(detailChanges(empty, [], two), all);
  const filled = {
    studio: { id: "1" },
    date: "2020-01-02",
    duration: 121,
    tags: [{ id: "2" }, { id: "1" }],
  };
  assert.deepEqual(detailChanges(filled, two, two), {});
  // A new part changes what came from the parts, not what was typed in.
  const three = [...two, part(["2"], { studio: { id: "9" } })];
  assert.deepEqual(detailChanges(filled, two, three), {
    studio_id: null,
    duration: 181,
    tag_ids: ["2"],
  });
  const typed = {
    studio: { id: "5" },
    date: "1999-01-01",
    duration: 7,
    tags: [{ id: "8" }],
  };
  assert.deepEqual(detailChanges(typed, two, three), {});
  assert.deepEqual(detailChanges(typed, three, three), {});
  assert.deepEqual(
    detailChanges(empty, two, [
      part([], { studio: null, date: null, files: [] }),
    ]),
    {},
  );
});
test("large library", () => {
  const list = [];
  for (let i = 0; i < 20000; i++)
    list.push(scene(`Name${i % 7000} thing Part ${(i % 3) + 1}`));
  const began = Date.now();
  suggest(list);
  assert.ok(Date.now() - began < 5000);
});
