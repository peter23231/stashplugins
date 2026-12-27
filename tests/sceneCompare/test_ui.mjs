#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const pluginPath = path.resolve("plugins/sceneCompare/sceneCompare.js");
const src = fs.readFileSync(pluginPath, "utf8");

// Execute sceneCompare.js in a minimal sandbox without window.PluginApi so it exports __SceneCompareTestAPI
const sandbox = { globalThis: {}, console };
sandbox.globalThis = sandbox;
vm.runInNewContext(src, sandbox);

const api = sandbox.__SceneCompareTestAPI;
assert.ok(api, "Expected __SceneCompareTestAPI to be exported");

// 1. Swapping A/B negates offsetB with millisecond precision
assert.equal(api.computeOffsetOnSwap(1.235), -1.235);
assert.equal(api.computeOffsetOnSwap(-0.412), 0.412);
assert.equal(api.computeOffsetOnSwap(0), 0);
assert.equal(api.fmtOffset(1.235), "+1.235s");
assert.equal(api.fmtOffset(-2.5), "-2.5s");

// 2. 3-file primary deletion chooses healthiest survivor, NOT damaged files[1]
const threeFiles = [
  { id: "1", basename: "primary.mp4", width: 640, height: 480, size: 100 },
  { id: "2", basename: "damaged_second.mp4", width: 800, height: 600, size: 200 },
  { id: "3", basename: "healthy_third.mp4", width: 800, height: 600, size: 150 },
];
const analysisFiles = {
  "1": { full: { state: "done", finding: "no_issue_detected" } },
  "2": { full: { state: "done", finding: "damaged" } },
  "3": { full: { state: "done", finding: "no_issue_detected" } },
};
const succ = api.chooseDefaultSuccessor(threeFiles, "1", analysisFiles);
assert.equal(succ.id, "3", "Should promote healthy #3 instead of damaged #2");

// 3. Accepted duplicate migration & reopen on file fingerprint change
const legacyEntry = { acceptedAt: 1700000000000 };
assert.equal(api.isAcceptedEntryValid(legacyEntry, threeFiles), true, "Legacy accepted entry must not be dropped");

const fp = api.computeSceneFilesFingerprint(threeFiles);
const newEntry = { acceptedAt: Date.now(), fileFingerprint: fp };
assert.equal(api.isAcceptedEntryValid(newEntry, threeFiles), true);
const modifiedFiles = [threeFiles[0], { ...threeFiles[1], size: 999 }, threeFiles[2]];
assert.equal(api.isAcceptedEntryValid(newEntry, modifiedFiles), false, "Modified file size must reopen accepted scene");

// 4. Safe deletion: aborts on stale scene membership, aborts on promotion failure, reports failure after promotion
{
  const mutations = [];
  const staleRes = await api.executeSafeDelete({
    sceneId: "42",
    targetId: "1",
    successorId: "3",
    expectedFiles: threeFiles,
    gqlFn: async (q) => mutations.push(q),
    cleanupFn: async () => {},
    fetchSceneFn: async () => ({ id: "42", files: [threeFiles[0], threeFiles[2]] }),
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.stage, "stale_state");
  assert.equal(mutations.length, 0, "Stale scene must not run any GraphQL mutations");
}

{
  const mutations = [];
  const promoFail = await api.executeSafeDelete({
    sceneId: "42",
    targetId: "1",
    successorId: "3",
    expectedFiles: threeFiles,
    gqlFn: async (q) => {
      mutations.push(q);
      if (q.includes("sceneUpdate")) throw new Error("DB locked");
    },
    cleanupFn: async () => {},
    fetchSceneFn: async () => ({ id: "42", files: threeFiles }),
  });
  assert.equal(promoFail.ok, false);
  assert.equal(promoFail.stage, "promote_failed");
  assert.equal(mutations.length, 1, "Must abort before calling deleteFiles when promotion fails");
}

{
  const mutations = [];
  const delFailAfterPromo = await api.executeSafeDelete({
    sceneId: "42",
    targetId: "1",
    successorId: "3",
    expectedFiles: threeFiles,
    gqlFn: async (q) => {
      mutations.push(q);
      if (q.includes("deleteFiles")) throw new Error("Permission denied");
    },
    cleanupFn: async () => {},
    fetchSceneFn: async () => ({ id: "42", files: threeFiles }),
  });
  assert.equal(delFailAfterPromo.ok, false);
  assert.equal(delFailAfterPromo.stage, "delete_failed_after_promote");
  assert.equal(delFailAfterPromo.promoted, true);
  assert.equal(mutations.length, 2);
}

{
  const mutations = [];
  const okRes = await api.executeSafeDelete({
    sceneId: "42",
    targetId: "1",
    successorId: "3",
    expectedFiles: threeFiles,
    gqlFn: async (q, vars) => mutations.push({ q, vars }),
    cleanupFn: async () => {},
    fetchSceneFn: async () => ({ id: "42", files: threeFiles }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.promoted, true);
  assert.equal(mutations[0].vars.primary, "3");
  assert.deepEqual(Array.from(mutations[1].vars.ids), ["1"]);
}

{
  const mutations = [];
  const fpChanged = await api.executeSafeDelete({
    sceneId: "42",
    targetId: "1",
    successorId: "3",
    expectedFiles: threeFiles,
    expectedFingerprints: {
      "1": { size: 100, mtime_ns: 1111 },
      "2": { size: 200, mtime_ns: 2222 },
      "3": { size: 150, mtime_ns: 3333 },
    },
    gqlFn: async (q) => mutations.push(q),
    cleanupFn: async () => {},
    fetchSceneFn: async () => ({ id: "42", files: threeFiles }),
    fetchFingerprintsFn: async () => ({
      fingerprints: {
        "1": { size: 100, mtime_ns: 1111 },
        "2": { size: 200, mtime_ns: 2222 },
        "3": { size: 150, mtime_ns: 9999 }, // replaced on disk under same ID!
      },
    }),
  });
  assert.equal(fpChanged.ok, false);
  assert.equal(fpChanged.stage, "fingerprint_changed");
  assert.equal(mutations.length, 0, "Replaced file on disk must abort before any GraphQL mutation");
}

const cached = { "1:2": {
  picture_samples: { metrics_a: {edge_energy: 4}, metrics_b: {edge_energy: 8} },
  audio: { loudness_match_db_b: 5, track_count_a: 1, track_count_b: 2 },
}};
const swapped = api.activePair(cached, "2", "1");
assert.equal(swapped.audio.loudness_match_db_b, -5);
assert.equal(swapped.audio.track_count_a, 2);
assert.equal(swapped.picture_samples.metrics_a.edge_energy, 8);
assert.equal(api.activePair(cached, "1", "2").audio.loudness_match_db_b, 5);
const manual = api.formatRecommendationSummary({
  decision: "review_manually", reason_codes: ["confirmed_damage_present", "footage_not_compared"],
  damaged_file_ids: ["1"],
}, {});
assert.equal(manual.tone, "damaged");
assert.match(manual.detail, /visual comparisons/);
assert.doesNotMatch(manual.detail, /footage_not_compared/);

// Run the real controller with GraphQL intercepted before any Stash mutations.
const calls = [];
const controller = {
  window: { PluginApi: {}, addEventListener() {} },
  document: { addEventListener() {} },
  fetch: async (_url, options) => {
    const { variables: { args } } = JSON.parse(options.body);
    calls.push(args);
    return { ok: true, json: async () => ({ data: { runPluginOperation: {
      pairs: { "1:2": { align: { confidence: "high", offset_sec: 0.25 } } },
    } } }) };
  },
};
vm.runInNewContext(src.slice(0, src.indexOf("  function SceneComparePage()")) +
  "  globalThis.View = CompareView; })();", controller);
controller.View.prototype.init = () => {};
const view = new controller.View({ querySelector: () => null });
Object.assign(view, { sceneId: "42", leftId: "2", rightId: "1", scene: { files: threeFiles } });
await view._runComparison(false);
assert.deepEqual(calls.filter(c => c.check === "full").map(c => c.file_ids[0]), ["1","2","3"]);
assert.deepEqual(calls.filter(c => c.check === "align").map(c => c.file_ids.join(":")), ["1:2","1:3","2:3"]);
assert.equal(calls.filter(c => c.check === "audio").length, 3);
assert.ok(calls.every(c => c.mode === "analyze"));
assert.equal(calls.find(c => c.check === "audio").offset_sec, 0.25);
assert.equal(view.analysisBusy, false);
assert.match(view._analysisPanelInnerHtml(), /Analyze all/);
// Copies can have identical basenames. Position must always follow the ID.
const same = { "1": { basename: "clip.mp4" }, "2": { basename: "clip.mp4" } };
const pick = { decision: "prefer_file", preferred_file_id: "1" };
assert.match(api.formatRecommendationSummary(pick, same, "1", "2").headline, /A · Left/);
assert.match(api.formatRecommendationSummary(pick, same, "2", "1").headline, /B · Right/);
assert.match(api.formatRecommendationSummary(pick, same, "2", "3").headline, /File #1/);
const similar = { decision: "similar_in_samples", smaller_file_id: "2", space_saved_bytes: 500 };
assert.match(api.formatRecommendationSummary(similar, same, "1", "2").detail, /B · Right/);
assert.equal(view.analysisExpanded, false, "Details start collapsed");
const panel = { hidden: true };
let toggle;
const button = { addEventListener: (_, cb) => { toggle = cb; }, setAttribute: (_, val) => { button.expanded = val; } };
view.el.querySelector = sel => ({ "#sc-toggle-analysis": button, "#sc-analysis-panel": panel })[sel];
view.el.querySelectorAll = () => [];
view._bindHeaderEvents();
toggle({ currentTarget: button });
assert.equal(panel.hidden, false);
assert.equal(button.expanded, "true");
view._render = () => {};
view._assignPane("left", "1");
assert.equal(view.leftId, "1");
assert.equal(view.rightId, "2");
assert.equal(view.analysisExpanded, true);
toggle({ currentTarget: button });
assert.equal(panel.hidden, true);
assert.equal(button.expanded, "false");
view.analysis = { recommendation: pick };
assert.match(view._preferenceBadge("1"), /Preferred/);
assert.equal(view._preferenceBadge("2"), "");
view.analysis = { recommendation: similar };
assert.equal(view._preferenceBadge("2"), "");
calls.length = 0;
view._updateAnalysisPanelInPlace = () => { if (calls.length === 0) view.analysisCancelled = true; };
await view._runComparison(true);
assert.deepEqual(calls.map(c => c.check), ["hash"]);
assert.equal(calls[0].refresh, true);

// The analysis queue includes hidden files and survives a failed request.
calls.length = 0;
view._updateAnalysisPanelInPlace = () => {};
view.scene.files = ["1","2","3","4","5"].map(id => ({id, basename: "same.mp4"}));
view.playerIds = ["1","2","3","4"];
view.analysis = null;
const request = controller.fetch;
controller.fetch = async (...args) => {
  const resp = await request(...args);
  if (calls.length === 2) throw new Error("Simulated disconnect");
  return resp;
};
await view._runComparison(false);
assert.equal(calls.filter(c => c.check === "align").length, 10);
assert.equal(calls.filter(c => c.check === "audio").length, 10);
assert.equal(calls.filter(c => c.check === "full").length, 5);
assert.equal(calls.at(-1).file_ids[0], "5");
assert.match(view.analysisStatus, /Incomplete/);
view._assignPane("fourth","2");
assert.equal(view.rightId, "4");
assert.equal(view.playerIds[3], "2");
assert.match(api.formatRecommendationSummary(pick, same, "3","4","2","1").headline, /Player D/);
view.probes = {"1": {dates: {birth_time: 1672617600, modified_time: 1704153600}}};
assert.match(view._analysisPanelInnerHtml(), /Created · [^<]*2023/);
assert.match(view._analysisPanelInnerHtml(), /Modified · [^<]*2024/);
assert.match(view._analysisPanelInnerHtml(), /Created · Unavailable/);

view.scene.files = view.scene.files.slice(0, 4);
assert.equal(view._analysisPanelInnerHtml().match(/data-pair-a=/g).length, 6);

// Keep-one: suggested copy, warnings and space
const pairFiles = [{ id: "1", basename: "a", size: 100 }, { id: "2", basename: "b", size: 300 }];
assert.equal(api.suggestedKeeper({ decision: "identical", preferred_file_id: "1" }, [pairFiles[1], pairFiles[0]]), "2");
assert.equal(api.suggestedKeeper({ decision: "similar_in_samples", smaller_file_id: "1" }, pairFiles), "1");
assert.equal(api.suggestedKeeper({ decision: "review_manually" }, pairFiles), null);
assert.equal(api.suggestedKeeper(
  { decision: "prefer_file", preferred_file_id: "2", identical_copies: { "3": "2" } }, [{ id: "3" }, ...pairFiles]), "3");
assert.equal(api.reclaimableBytes(pairFiles, "1"), 300);
assert.equal(api.reclaimableBytes(pairFiles, null), 100);

const ok = { full: { state: "done", finding: "no_issue_detected" } };
const verdict = { decision: "prefer_file", preferred_file_id: "2", reason_codes: [] };
const checked = { files: { "1": ok, "2": ok }, pairs: { "1:2": { align: {} } }, recommendation: verdict };
assert.equal(api.keepWarnings("2", pairFiles, checked).length, 0);
assert.match(api.keepWarnings("1", pairFiles, checked).join(), /rated better/);
assert.match(api.keepWarnings("1", pairFiles, null).join(), /not been checked.*not been compared/);
assert.match(api.keepWarnings("1", pairFiles, checked, ["1"]).join(), /unavailable/);
assert.equal(api.keepWarnings("1", pairFiles, { recommendation: { decision: "identical" }, duplicates: { "2": "1" } }).length, 0);

const scenes = [{ id: "1", files: pairFiles }, { id: "2", files: [{ id: "8", size: 900 }, { id: "9", size: 900 }] }];
const order = (mode, status) => Array.from(api.sortQueue(scenes, mode, status), s => s.id).join();
assert.equal(order("newest"), "1,2");
assert.equal(order("space"), "2,1");
assert.equal(order("ready", { "1": { ready: true, decision: "prefer_file", keep: "2" } }), "1,2");
assert.equal(api.clampPan({ x: 90, y: -90 }, 2).x, 50);
assert.equal(Math.abs(api.clampPan({ x: 90, y: -90 }, 1).y), 0);

// Deleting several copies: one call, keeper promoted first, and refusals before any mutation
{
  const run = async (extra) => {
    const mutations = [];
    const res = await api.executeSafeDelete({
      sceneId: "42", targetIds: ["1", "2"], successorId: "3", expectedFiles: threeFiles,
      expectedFingerprints: {}, gqlFn: async (q, vars) => mutations.push(vars), cleanupFn: async () => {},
      fetchSceneFn: async () => ({ id: "42", files: threeFiles }),
      fetchFingerprintsFn: async () => ({ fingerprints: { "1": {}, "2": {}, "3": {} } }), ...extra,
    });
    return { res, mutations };
  };
  const good = await run({});
  assert.equal(good.res.ok, true);
  assert.equal(good.mutations[0].primary, "3");
  assert.deepEqual(Array.from(good.mutations[1].ids), ["1", "2"]);
  const gone = await run({ fetchFingerprintsFn: async () => ({ fingerprints: { "1": {}, "2": {} } }) });
  assert.equal(gone.res.stage, "no_survivor");
  assert.equal(gone.mutations.length, 0);
  const shared = await run({ fetchFingerprintsFn: async () => ({
    fingerprints: { "1": {}, "2": {}, "3": {} }, shared: { "1": "3", "3": "1" } }) });
  assert.equal(shared.res.stage, "same_file");
  assert.equal(shared.mutations.length, 0);
  assert.equal((await run({ successorId: "2" })).res.stage, "invalid_successor");
}

// Identical copies skip every slower check
calls.length = 0;
controller.fetch = async (_url, options) => {
  calls.push(JSON.parse(options.body).variables.args);
  return { ok: true, json: async () => ({ data: { runPluginOperation: {
    pairs: {}, files: {}, duplicates: { "2": "1" }, recommendation: { decision: "identical", preferred_file_id: "1" },
  } } }) };
};
view.analysis = null;
await view._runComparison(false);
assert.deepEqual(calls.map(c => c.check), ["hash"]);
assert.equal(view.queueStatus["42"].ready, true);

console.log("All SceneCompare UI logic tests passed!");
