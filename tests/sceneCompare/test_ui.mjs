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

console.log("All SceneCompare UI logic tests passed!");
