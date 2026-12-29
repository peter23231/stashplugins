(function () {
  "use strict";

  const PLUGIN_ID = "sceneCompare";
  const ROUTE_PATH = "/plugins/scene-compare";
  const BUTTON_ID = "sc-compare-trigger-btn";
  const ACCEPTED_STORAGE_KEY = "stash_scene_compare_accepted_v1";
  const VOLUME_STORAGE_KEY = "stash_scene_compare_volume_v1";
  const ACCEPTED_MIGRATED_KEY = "stash_scene_compare_accepted_on_server_v1";
  const DETAILS_STORAGE_KEY = "stash_scene_compare_details_v1";
  const SORT_STORAGE_KEY = "stash_scene_compare_sort_v1";

  // ---------------------------------------------------------------------------
  // Pure State / Logic Helpers (exported for automated Node tests as well)
  // ---------------------------------------------------------------------------
  function computeSceneFilesFingerprint(files) {
    if (!Array.isArray(files) || !files.length) return "";
    return files
      .map((f) => `${String(f.id)}:${f.size ?? ""}`)
      .sort()
      .join("|");
  }

  function isAcceptedEntryValid(entry, sceneFiles) {
    if (!entry) return false;
    // Legacy entries without fileFingerprint remain valid until scene files change on re-accept
    if (!entry.fileFingerprint) return true;
    const cur = computeSceneFilesFingerprint(sceneFiles);
    if (!cur) return true;
    return entry.fileFingerprint === cur;
  }

  function computeOffsetOnSwap(offsetB) {
    if (!Number.isFinite(offsetB) || offsetB === 0) return 0;
    return Math.round(-offsetB * 1000) / 1000;
  }

  function chooseDefaultSuccessor(files, deletingId, analysisFiles) {
    const survivors = (files || []).filter((f) => String(f.id) !== String(deletingId));
    if (!survivors.length) return null;
    if (!analysisFiles) return survivors[0];

    const score = (f) => {
      const rep = analysisFiles[String(f.id)] || {};
      const integrity = rep.full || rep.quick;
      const finding = integrity?.finding;
      let healthRank = 1; // unchecked
      if (finding === "no_issue_detected") healthRank = rep.full ? 3 : 2;
      else if (finding === "suspect" || finding === "inconclusive") healthRank = 0;
      else if (finding === "damaged") healthRank = -2;
      const px = (f.width || 0) * (f.height || 0);
      return [healthRank, px];
    };

    return survivors.slice().sort((a, b) => {
      const sa = score(a);
      const sb = score(b);
      if (sb[0] !== sa[0]) return sb[0] - sa[0];
      return sb[1] - sa[1];
    })[0];
  }

  // Space freed by keeping one copy. Without a verdict, assume the largest is kept.
  function reclaimableBytes(files, keepId) {
    const sizes = (files || []).map((f) => f.size || 0);
    const kept = (files || []).find((f) => String(f.id) === String(keepId));
    return sizes.reduce((sum, size) => sum + size, 0) - (kept ? kept.size || 0 : Math.max(0, ...sizes));
  }

  function sortQueue(scenes, mode, status = {}) {
    const bytes = (s) => reclaimableBytes(s.files, status[s.id]?.ready ? status[s.id].keep : null);
    if (mode === "space") return scenes.slice().sort((a, b) => bytes(b) - bytes(a));
    if (mode === "ready") {
      const rank = (s) => {
        const st = status[s.id];
        if (!st?.ready) return 2;
        return st.decision === "review_manually" ? 1 : 0;
      };
      return scenes.slice().sort((a, b) => rank(a) - rank(b) || bytes(b) - bytes(a));
    }
    return scenes;
  }

  // The copy the verdict suggests keeping. Identical copies keep the current primary file.
  function suggestedKeeper(rec, files) {
    if (!rec || !files?.length) return null;
    if (rec.decision === "identical") return String(files[0].id);
    if (rec.decision === "prefer_file") {
      const id = String(rec.preferred_file_id);
      const copies = rec.identical_copies || {};
      const primary = String(files[0].id);
      return copies[primary] === id ? primary : id;
    }
    if (rec.decision === "similar_in_samples" && rec.smaller_file_id) return String(rec.smaller_file_id);
    return null;
  }

  // Everything that would be lost or is unproven if only keepId survives.
  function keepWarnings(keepId, files, analysis, missingIds = []) {
    const out = [];
    const id = String(keepId);
    const rep = analysis?.files?.[id];
    const integrity = rep?.full || rep?.quick;
    const rec = analysis?.recommendation;
    const identical = rec?.decision === "identical";
    if (missingIds.includes(id)) out.push("The file you are keeping is unavailable on storage.");
    if (!identical) {
      if (!integrity) out.push("The file you are keeping has not been checked.");
      else if (integrity.finding === "damaged") out.push("The file you are keeping is DAMAGED.");
      else if (integrity.finding !== "no_issue_detected") out.push("The check of the file you are keeping was not conclusive.");
    }
    const same = (a, b) => (analysis?.duplicates?.[a] || a) === (analysis?.duplicates?.[b] || b);
    const root = (fid) => analysis?.duplicates?.[fid] || fid;
    for (const f of files) {
      const fid = String(f.id);
      if (fid === id || same(fid, id)) continue;
      const name = `"${f.basename}"`;
      const verdict = activePair(analysis?.pairs, root(id), root(fid));
      const pairRec = verdict?.recommendation || (files.length === 2 ? rec : null);
      if (!verdict?.align) { out.push(`${name} has not been compared with it.`); continue; }
      if (pairRec?.decision === "prefer_file" && String(pairRec.preferred_file_id) !== root(id)) {
        out.push(`${name} was rated better.`);
      }
      const codes = pairRec?.reason_codes || [];
      if (codes.includes("unique_footage_detected")) out.push(`Footage may differ from ${name}.`);
      if (codes.includes("unique_tracks_detected")) out.push(`Audio tracks differ from ${name}.`);
      if (codes.includes("uncertain_alignment")) out.push(`${name} could not be matched reliably and may be a different edit.`);
    }
    return out;
  }

  function activePair(pairs, left, right) {
    const direct = pairs?.[`${left}:${right}`];
    if (direct) return direct;
    const rev = pairs?.[`${right}:${left}`];
    if (!rev) return null;
    const audio = rev.audio;
    const pic = rev.picture_samples;
    return {
      ...rev,
      audio: audio && {
        ...audio,
        track_count_a: audio.track_count_b, track_count_b: audio.track_count_a,
        measured_a: audio.measured_b, measured_b: audio.measured_a,
        loudness_match_db_b: audio.loudness_match_db_b == null ? null : -audio.loudness_match_db_b,
      },
      picture_samples: pic && { ...pic, metrics_a: pic.metrics_b, metrics_b: pic.metrics_a },
    };
  }

  const reasons = {
    confirmed_damage_present: "At least one copy has decoding errors.",
    confirmed_damage_avoided: "The other copy has decoding errors. Check the ending before removing it.",
    no_complete_copy: "No complete alternative was found.",
    unique_footage_detected: "One copy may include extra footage.",
    unique_tracks_detected: "Audio tracks or languages differ.",
    uncertain_alignment: "The footage could not be matched reliably. Check for different edits.",
    missing_integrity_data: "A file is unavailable, unchecked or has an inconclusive integrity result.",
    footage_not_compared: "Some visual comparisons are pending or inconclusive.",
    crop_or_aspect_differs: "Framing differs. Check the image edges.",
    multiple_healthy_candidates: "Several copies passed integrity checks. Compare their details below.",
    conflicting_video_tradeoff: "The clearer picture and smoother motion are in different files.",
    conflicting_audio_video_winners: "The stronger video and wider audio bandwidth are in different files.",
    audio_difference: "Measured audio bandwidth differs. Listen to both copies.",
    cleaner_motion_fewer_repeats: "Fewer repeated frames in the samples.",
    cleaner_picture_less_blocking: "Lower measured blocking in matched frames.",
    higher_resolution_with_measured_detail: "Higher resolution, and the extra detail is real.",
    more_measured_detail: "Sharper picture in matched frames.",
    detail_blocking_tradeoff: "One copy is sharper but shows more compression blocks. Compare them by eye.",
    best_copies_similar: "These copies beat the others and look the same as each other.",
    same_physical_file: "Two entries lead to the same file on disk. Deleting one would delete both.",
  };

  const sides = ["left", "right", "third", "fourth"];
  const letter = side => "ABCD"[sides.indexOf(side)];

  function fileDates(dates) {
    const format = value => {
      if (!value) return "Unavailable";
      const date = new Date(typeof value === "number" ? value * 1000 : value);
      return Number.isNaN(date.getTime()) ? "Unavailable" : date.toLocaleDateString(undefined, {
        year: "numeric", month: "short", day: "numeric",
      });
    };
    const lines = ["Created · " + format(dates?.birth_time)];
    if (dates?.media_created) lines.push("Media created · " + format(dates.media_created));
    if (dates?.modified_time) lines.push("Modified · " + format(dates.modified_time));
    return lines.map(escHtml).join("<br>");
  }

  function filePosition(id, leftId, rightId, ...others) {
    if (others.length) {
      const index = [leftId, rightId, ...others].map(String).indexOf(String(id));
      return index < 0 ? `File #${id}` : `Player ${"ABCD"[index]}`;
    }
    const stacked = globalThis.matchMedia?.("(max-width: 900px)").matches;
    if (String(id) === String(leftId)) return stacked ? "A · Top" : "A · Left";
    if (String(id) === String(rightId)) return stacked ? "B · Bottom" : "B · Right";
    return `File #${id}`;
  }

  function formatRecommendationSummary(rec, filesById, ...ids) {
    if (!rec) return {
      tone: "neutral", headline: "Not analyzed yet",
      detail: "",
    };
    const name = (id) => [filePosition(id, ...ids), filesById[String(id)]?.basename].filter(Boolean).join(" — ");
    const detail = (rec.reason_codes || []).map(code => reasons[code]).filter(Boolean);
    const pending = rec.decision === "review_manually" ? rec.untested_pairs || [] : [];
    if (rec.warnings?.some(w => w.code === "possible_upscale_no_detail_gain")) {
      detail.push("The higher resolution copy shows no extra detail, so it may be an upscale.");
    }
    if (pending.length && !rec.reason_codes?.includes("footage_not_compared")) {
      detail.push("Some pairs still need a visual comparison.");
    }
    if (rec.warnings?.some(w => w.code === "audio_unchecked")) detail.push("Audio checks are incomplete.");
    if (rec.provisional && ["prefer_file", "similar_in_samples"].includes(rec.decision) &&
        !rec.warnings?.some(w => w.code === "audio_unchecked")) {
      detail.push("Run Verify Full before removing a copy.");
    }
    const prefix = rec.provisional ? "Provisional · " : "";
    if (rec.decision === "identical") {
      return { tone: "prefer", headline: "Identical copies", detail: "The files match byte for byte, so any one can be kept." };
    }
    if (rec.decision === "similar_in_samples") {
      if (rec.smaller_file_id && rec.space_saved_bytes) {
        detail.unshift(`${name(rec.smaller_file_id)} uses ${fmtBytes(rec.space_saved_bytes)} less space.`);
      }
      return { tone: "neutral", headline: prefix + "Similar in the samples", detail: detail.join(" ") };
    }
    const prefer = rec.decision === "prefer_file";
    return {
      tone: rec.damaged_file_ids?.length ? "damaged" : prefer && !rec.provisional ? "prefer" : "warn",
      headline: prefer ? prefix + "Prefer " + name(rec.preferred_file_id) : "Review manually",
      detail: detail.join(" ") || "There is not enough evidence to choose a copy.",
    };
  }

  async function executeSafeDelete({
    sceneId,
    targetId,
    targetIds,
    successorId,
    expectedFiles,
    expectedFingerprints,
    gqlFn,
    cleanupFn,
    fetchSceneFn,
    fetchFingerprintsFn,
  }) {
    const targets = (targetIds || [targetId]).map(String);
    // 1. Recheck live scene membership & primary before mutating
    const freshScene = await fetchSceneFn(sceneId);
    const freshFiles = freshScene?.files || [];
    const expectedIds = (expectedFiles || []).map((f) => String(f.id)).sort().join(",");
    const freshIds = freshFiles.map((f) => String(f.id)).sort().join(",");
    const expectedPrimary = expectedFiles?.[0] ? String(expectedFiles[0].id) : null;
    const freshPrimary = freshFiles[0] ? String(freshFiles[0].id) : null;

    if (expectedIds !== freshIds || expectedPrimary !== freshPrimary) {
      return { ok: false, stage: "stale_state", error: "Scene files or primary changed; confirmation discarded." };
    }

    // 2. Recheck disk fingerprints (size + mtime_ns) so a file replaced under the same ID aborts deletion
    if (expectedFingerprints && fetchFingerprintsFn) {
      const fpRes = await fetchFingerprintsFn(sceneId);
      const freshFps = fpRes?.fingerprints || {};
      for (const fid of Object.keys(expectedFingerprints)) {
        const exp = expectedFingerprints[fid];
        const cur = freshFps[fid];
        if (!cur || cur.size !== exp.size || cur.mtime_ns !== exp.mtime_ns) {
          return {
            ok: false,
            stage: "fingerprint_changed",
            error: `File #${fid} changed on disk since comparison; confirmation discarded.`,
          };
        }
      }
      const survivors = freshFiles.map((f) => String(f.id)).filter((id) => !targets.includes(id));
      if (!survivors.some((id) => freshFps[id])) {
        return { ok: false, stage: "no_survivor", error: "No remaining copy is available on storage. Nothing was deleted." };
      }
      if (targets.some((id) => fpRes?.shared?.[id])) {
        return { ok: false, stage: "same_file", error: "This entry shares its data on disk with another one. Nothing was deleted." };
      }
    }

    await cleanupFn(sceneId).catch(() => {});

    const isPrimary = targets.includes(freshPrimary);
    let promoted = false;
    if (isPrimary) {
      if (!successorId || targets.includes(String(successorId)) || !freshFiles.some((f) => String(f.id) === String(successorId))) {
        return { ok: false, stage: "invalid_successor", error: "Selected successor primary file is no longer present." };
      }
      try {
        await gqlFn(
          `mutation PromoteBeforeDelete($id: ID!, $primary: ID!) {
            sceneUpdate(input: { id: $id, primary_file_id: $primary }) { id }
          }`,
          { id: String(sceneId), primary: String(successorId) }
        );
        promoted = true;
      } catch (err) {
        return { ok: false, stage: "promote_failed", error: `Primary promotion failed; deletion aborted: ${err.message}` };
      }
    }

    try {
      await gqlFn(
        `mutation DeleteComparedFile($ids: [ID!]!) {
          deleteFiles(ids: $ids)
        }`,
        { ids: targets }
      );
      return { ok: true, promoted };
    } catch (err) {
      return {
        ok: false,
        stage: promoted ? "delete_failed_after_promote" : "delete_failed",
        promoted,
        error: promoted
          ? `Primary was promoted to #${successorId}, but file deletion failed: ${err.message}`
          : `Delete failed: ${err.message}`,
      };
    }
  }

  function fmtBytes(bytes) {
    if (!bytes && bytes !== 0) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let val = bytes;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
  }

  function fmtBitrate(bps) {
    if (!bps) return "—";
    if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
    return `${Math.round(bps / 1000)} kbps`;
  }

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec % 60);
    const m = Math.floor((sec / 60) % 60);
    const h = Math.floor(sec / 3600);
    if (h > 0) {
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function fmtOffset(sec) {
    if (!Number.isFinite(sec) || Math.abs(sec) < 0.0005) return "+0.0s";
    const sign = sec >= 0 ? "+" : "";
    const decimals = Math.abs(Math.round(sec * 10) / 10 - sec) < 0.002 ? 1 : 3;
    return `${sign}${sec.toFixed(decimals)}s`;
  }

  // Pan is a percentage of the player size. Limits keep the picture covering the frame.
  function clampPan(pan, zoom) {
    const max = Math.max(0, (zoom - 1) * 50);
    return { x: Math.max(-max, Math.min(max, pan.x)), y: Math.max(-max, Math.min(max, pan.y)) };
  }

  function isHevcCodec(codec) {
    return /^(hevc|h\.?265|hev1|hvc1)$/i.test(String(codec || "").trim());
  }

  function escHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Export testable core for Node/DOM unit tests without requiring window.PluginApi
  if (typeof globalThis !== "undefined") {
    globalThis.__SceneCompareTestAPI = {
      computeSceneFilesFingerprint,
      isAcceptedEntryValid,
      computeOffsetOnSwap,
      chooseDefaultSuccessor,
      formatRecommendationSummary,
      activePair,
      executeSafeDelete,
      reclaimableBytes,
      sortQueue,
      suggestedKeeper,
      keepWarnings,
      clampPan,
      fmtBytes,
      fmtBitrate,
      fmtTime,
      fmtOffset,
    };
  }

  if (typeof window === "undefined" || !window.PluginApi) return;

  const PluginApi = window.PluginApi;
  const React = PluginApi.React;

  // ---------------------------------------------------------------------------
  // Local Storage Helpers
  // ---------------------------------------------------------------------------
  function loadAcceptedMap() {
    try {
      const raw = localStorage.getItem(ACCEPTED_STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function saveAcceptedMap(map) {
    try {
      localStorage.setItem(ACCEPTED_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // ignore storage errors
    }
  }

  function loadPref(key, fallback) {
    try {
      return localStorage.getItem(key) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function savePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // ignore
    }
  }

  // The accepted list lives on the server. A list saved by an older version in this
  // browser is copied there once, and the browser copy stays as an offline fallback.
  async function syncAcceptedMap() {
    const local = loadAcceptedMap();
    const migrate = !loadPref(ACCEPTED_MIGRATED_KEY, "") && Object.keys(local).length > 0;
    const map = await runOp(migrate ? { mode: "accepted", changes: local, only_missing: true } : { mode: "accepted" });
    savePref(ACCEPTED_MIGRATED_KEY, "1");
    saveAcceptedMap(map || {});
    return map || {};
  }

  function loadSavedVolume() {
    try {
      const raw = localStorage.getItem(VOLUME_STORAGE_KEY);
      if (raw === null) return 1;
      const v = parseFloat(raw);
      return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
    } catch {
      return 1;
    }
  }

  function saveVolume(vol) {
    try {
      localStorage.setItem(VOLUME_STORAGE_KEY, String(vol));
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------------------
  // GraphQL Helpers
  // ---------------------------------------------------------------------------
  async function gql(query, variables) {
    const res = await fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ query, variables: variables || {} }),
    });
    if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
    const json = await res.json();
    if (json.errors && json.errors.length) {
      throw new Error(json.errors.map((e) => e.message).join("; "));
    }
    return json.data;
  }

  async function runOp(args) {
    const data = await gql(
      `mutation RunSceneCompareOp($plugin_id: ID!, $args: Map) {
        runPluginOperation(plugin_id: $plugin_id, args: $args)
      }`,
      { plugin_id: PLUGIN_ID, args }
    );
    return data.runPluginOperation;
  }

  async function fetchScene(sceneId) {
    const data = await gql(
      `query FindSceneCompare($id: ID!) {
        findScene(id: $id) {
          id
          title
          files {
            id
            path
            basename
            size
            duration
            width
            height
            video_codec
            audio_codec
            frame_rate
            bit_rate
            format
          }
        }
      }`,
      { id: String(sceneId) }
    );
    return data.findScene;
  }

  async function fetchMultiFileScenes() {
    const scenes = new Map();
    for (let page = 1; ; page++) {
      const { findScenes: found } = await gql(
        `query FindMultiFileScenes($page: Int!) {
          findScenes(
            scene_filter: { file_count: { value: 1, modifier: GREATER_THAN } }
            filter: { page: $page, per_page: 250, sort: "id", direction: DESC }
          ) {
            count
            scenes {
              id
              title
              files {
                id
                basename
                size
              }
            }
          }
        }`,
        { page }
      );
      for (const scene of found.scenes) scenes.set(String(scene.id), scene);
      if (!found.scenes.length || page * 250 >= found.count) return { scenes: [...scenes.values()] };
    }
  }

  function showToast(msg, isError) {
    const existing = document.querySelector(".sc-toast");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.className = `sc-toast${isError ? " sc-toast-error" : ""}`;
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function getQuerySceneId() {
    const params = new URLSearchParams(window.location.search);
    return params.get("scene");
  }

  function setQuerySceneId(sceneId) {
    const url = new URL(window.location.href);
    if (sceneId) url.searchParams.set("scene", String(sceneId));
    else url.searchParams.delete("scene");
    window.history.replaceState(null, "", url.pathname + url.search);
  }

  // ---------------------------------------------------------------------------
  // Compare Page View Controller
  // ---------------------------------------------------------------------------
  class CompareView {
    constructor(containerEl) {
      this.el = containerEl;
      this.sceneId = null;
      this.scene = null;
      this.streams = {};
      this.audioInfo = {};
      this.fingerprints = {};
      this.missingIds = [];
      this.binaries = { ffmpeg: true, ffprobe: true };
      this.analysis = null; // versioned report from backend analyze
      this.analysisBusy = false;
      this.analysisStatus = "";
      this.analysisCancelled = false;
      this._activeJobId = null;
      this.analysisExpanded = loadPref(DETAILS_STORAGE_KEY, "") === "1";
      this.queueStatus = {};
      this.sortMode = loadPref(SORT_STORAGE_KEY, "newest");
      this.compareMode = "side"; // 'side' | 'wipe' | 'flip'
      this.wipePos = 50;
      this.flipShowsB = false;
      this.pan = { x: 0, y: 0 };

      this.allScenes = [];
      this.acceptedMap = loadAcceptedMap();
      this.viewMode = "review";
      this.playerIds = [];
      this.probes = {};
      this.offsets = {};
      this.offsetSide = "right";
      this.leftId = null;
      this.rightId = null;
      this.offsetB = 0;
      this.syncLocked = true;
      this.audioMode = "left";
      this.volume = loadSavedVolume();
      this.playbackRate = 1;
      this.zoomLevel = 1;
      this.loopActive = false;
      this.loopStart = 0;
      this.loudnessMatch = false;
      this.pendingDelete = null; // { targetIds, keepId }
      this.busy = false;
      this.destroyed = false;

      this._loadToken = 0;
      this._driftTimer = null;
      this._loopTimer = null;
      this._audioCtx = null;
      this._gainNodeB = null;
      this._programmaticSeekBoth = null;
      this._programmaticTogglePlay = null;
      this._programmaticSetVolume = null;
      this._onKeyDown = this._onKeyDown.bind(this);
      this._onBeforeUnload = this._onBeforeUnload.bind(this);

      document.addEventListener("keydown", this._onKeyDown);
      window.addEventListener("beforeunload", this._onBeforeUnload);

      this.layoutQuery = globalThis.matchMedia?.("(max-width: 900px)");
      this.onLayoutChange = () => {
        if (!this.el.querySelector("#sc-analysis-panel")) return;
        for (const slot of this.el.querySelectorAll("[data-player-position]")) {
          slot.textContent = filePosition(slot.dataset.playerPosition, ...this.playerIds);
        }
        this._updateAnalysisPanelInPlace();
        if (this.pendingDelete) this._renderConfirmBars();
      };
      this.layoutQuery?.addEventListener("change", this.onLayoutChange);
      this.init();
    }

    _isSceneAccepted(sceneObj) {
      const entry = this.acceptedMap[String(sceneObj.id)];
      if (!entry) return false;
      if (!isAcceptedEntryValid(entry, sceneObj.files)) {
        // Reopen automatically if file membership or sizes changed
        this._setAccepted(sceneObj.id, null);
        return false;
      }
      return true;
    }

    _setAccepted(sceneId, entry) {
      const id = String(sceneId);
      if (entry) this.acceptedMap[id] = entry;
      else delete this.acceptedMap[id];
      saveAcceptedMap(this.acceptedMap);
      return runOp({ mode: "accepted", changes: { [id]: entry } }).catch((err) => {
        showToast(`Accepted list saved only in this browser: ${err.message}`, true);
      });
    }

    get reviewScenes() {
      return this.allScenes.filter((s) => !this._isSceneAccepted(s));
    }

    get acceptedScenes() {
      return this.allScenes.filter((s) => this._isSceneAccepted(s));
    }

    get queue() {
      return sortQueue(
        this.viewMode === "accepted" ? this.acceptedScenes : this.reviewScenes, this.sortMode, this.queueStatus
      );
    }

    async init() {
      this._renderLoading("Loading multi-file scenes…");
      try {
        const [queueData, accepted, status] = await Promise.all([
          fetchMultiFileScenes(),
          syncAcceptedMap().catch(() => null),
          // Only sorting by verdict needs this before the first scene is chosen.
          this.sortMode === "newest" ? null : runOp({ mode: "queue_status" }).catch(() => null),
        ]);
        if (this.destroyed) return;
        this.allScenes = queueData?.scenes || [];
        if (accepted) this.acceptedMap = accepted;
        if (status) this.queueStatus = status;
        else void this._loadQueueStatus();

        const requestedId = getQuerySceneId();
        if (requestedId) {
          const found = this.allScenes.find((s) => String(s.id) === String(requestedId));
          if (found && this._isSceneAccepted(found)) {
            this.viewMode = "accepted";
          }
          await this.loadScene(requestedId, false);
        } else if (this.reviewScenes.length > 0) {
          this.viewMode = "review";
          await this.loadScene(this.queue[0].id, false);
        } else if (this.acceptedScenes.length > 0) {
          this.viewMode = "accepted";
          await this.loadScene(this.queue[0].id, false);
        } else {
          this._renderMessage("No scenes with multiple files found! Your library is clean.");
        }
      } catch (err) {
        if (!this.destroyed) {
          this._renderMessage(`Failed to load multi-file scenes: ${err.message}`);
        }
      }
    }

    async _loadQueueStatus() {
      try {
        const status = await runOp({ mode: "queue_status" });
        if (this.destroyed) return;
        this.queueStatus = status || {};
        this._refreshHeader();
      } catch {
        // The queue still works without saved verdicts.
      }
    }

    _refreshHeader() {
      const header = this.el.querySelector(".sc-header");
      if (!header) return;
      header.outerHTML = this._headerHtml(Boolean(this.el.querySelector("#sc-verdict")));
      this._bindHeaderEvents();
    }

    async _startQueueAnalysis() {
      try {
        await gql(
          `mutation AnalyzeSceneCompareQueue($id: ID!, $task: String) {
            runPluginTask(plugin_id: $id, task_name: $task)
          }`,
          { id: PLUGIN_ID, task: "Analyze Queue" }
        );
        showToast("Analyzing the queue in the background. See Settings → Tasks for progress.");
      } catch (err) {
        showToast(`Could not start the task: ${err.message}`, true);
      }
    }

    async loadScene(sceneId, refreshQueue) {
      if (this.destroyed) return;
      const token = ++this._loadToken;
      const prevSceneId = this.sceneId;
      this.sceneId = String(sceneId);
      setQuerySceneId(this.sceneId);

      if (this._activeJobId) {
        runOp({ mode: "cancel", job_id: this._activeJobId }).catch(() => {});
        this._activeJobId = null;
      }
      this.analysisCancelled = true;
      this.analysisBusy = false;
      this.analysisStatus = "";
      this.analysis = null;
      this.fingerprints = {};
      this.pendingDelete = null;
      this.offsetB = 0;
      this.zoomLevel = 1;
      this.pan = { x: 0, y: 0 };
      this.loopActive = false;
      this.loudnessMatch = false;
      this._stopDriftTimer();
      this._stopLoopTimer();
      this._releaseVideos();
      this._renderLoading(`Preparing streams for Scene #${this.sceneId}…`);

      if (prevSceneId && prevSceneId !== this.sceneId) {
        runOp({ mode: "cleanup", scene_id: prevSceneId }).catch(() => {});
      }

      try {
        const [scene, prep, queueData] = await Promise.all([
          fetchScene(this.sceneId),
          runOp({ mode: "prepare", scene_id: this.sceneId }),
          refreshQueue ? fetchMultiFileScenes().catch(() => null) : Promise.resolve(null),
        ]);
        if (this.destroyed || token !== this._loadToken) return;

        if (queueData && queueData.scenes) {
          this.allScenes = queueData.scenes;
        }
        if (!scene) {
          this._renderMessage(`Scene #${this.sceneId} not found.`);
          return;
        }

        this.scene = scene;
        this.streams = (prep && prep.streams) || {};
        this.probes = prep?.probes || {};
        this.audioInfo = (prep && prep.audio_info) || {};
        this.fingerprints = (prep && prep.fingerprints) || {};
        this.missingIds = (prep && prep.missing) || [];
        this.binaries = (prep && prep.binaries) || { ffmpeg: true, ffprobe: true };

        const files = scene.files || [];
        if (files.length < 2) {
          this._renderDone(`Scene #${this.sceneId} now has only ${files.length} file.`);
          return;
        }

        this.playerIds = files.slice(0, 4).map(f => String(f.id));
        this.offsets = {};
        this.offsetSide = "right";
        this.audioMode = "left";
        this._render();
        // Cache misses are queued serially. No analysis step depends on which panes are visible.
        try {
          const rep = await runOp({ mode: "analyze", scene_id: this.sceneId, check: "recommend" });
          if (this.destroyed || token !== this._loadToken || this.analysisBusy || this.analysis) return;
          this.analysis = rep;
          this._updateAnalysisPanelInPlace();
        } catch {
          // Still try the independent checks when cache loading failed.
        }
        if (!this.destroyed && token === this._loadToken && this.binaries.ffmpeg && this.binaries.ffprobe) {
          // Run comparison in the background so loadScene() resolves immediately and never blocks
          // callers like _deleteFiles() while long FFmpeg checks are running.
          void this._runComparison(false);
        }
      } catch (err) {
        if (!this.destroyed && token === this._loadToken) {
          this._renderMessage(`Failed to load scene: ${err.message}`);
        }
      }
    }

    _getFile(id) {
      return (this.scene?.files || []).find((f) => String(f.id) === String(id)) || null;
    }

    get leftId() { return this.playerIds[0]; }
    set leftId(id) { this.playerIds[0] = id; }
    get rightId() { return this.playerIds[1]; }
    set rightId(id) { this.playerIds[1] = id; }
    get offsetB() { return this.offsets.right || 0; }
    set offsetB(value) { this.offsets.right = value; }

    _players() {
      return this.playerIds.map((id, i) => ({
        id, side: sides[i], video: this.el.querySelector(`#sc-video-${sides[i]}`),
        offset: this.offsets[sides[i]] || 0,
      })).filter(p => p.video);
    }

    _getVideos() {
      return {
        vA: this.el.querySelector("#sc-video-left"),
        vB: this.el.querySelector("#sc-video-right"),
      };
    }

    _releaseVideos() {
      this.syncAbort?.abort();
      this._stopDriftTimer();
      this._stopLoopTimer();
      this._players().forEach(({ video: v }) => {
        if (v) {
          v.pause();
          v.removeAttribute("src");
          v.load();
        }
      });
      if (this._audioCtx) {
        this._audioCtx.close().catch(() => {});
        this._audioCtx = null;
        this._gainNodeB = null;
      }
    }

    _getAdjacentScene(delta) {
      if (!this.queue.length) return null;
      const idx = this.queue.findIndex((s) => String(s.id) === String(this.sceneId));
      if (idx === -1) return this.queue[0] || null;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= this.queue.length) return null;
      return this.queue[nextIdx];
    }

    _getActivePairReport() {
      return activePair(this.analysis?.pairs, this.leftId, this.rightId);
    }

    _measuredOffsets() {
      const pairs = this.analysis?.pairs || {};
      return this.playerIds.slice(1).flatMap((id,i) => {
        const direct = pairs[this.leftId + ":" + id]?.align;
        const match = direct || pairs[id + ":" + this.leftId]?.align;
        return Number.isFinite(match?.offset_sec) && ["medium","high"].includes(match.confidence) && !match.drift_or_cut_detected
          ? [[sides[i+1], direct ? match.offset_sec : -match.offset_sec]] : [];
      });
    }

    _getActivePairOffset() {
      if (!this.analysis?.pairs || !this.leftId || !this.rightId) return null;
      const direct = this.analysis.pairs[`${this.leftId}:${this.rightId}`]?.align;
      if (direct && direct.offset_sec !== null && direct.offset_sec !== undefined) {
        return { offset: direct.offset_sec, align: direct };
      }
      const rev = this.analysis.pairs[`${this.rightId}:${this.leftId}`]?.align;
      if (rev && rev.offset_sec !== null && rev.offset_sec !== undefined) {
        return { offset: computeOffsetOnSwap(rev.offset_sec), align: rev };
      }
      return null;
    }

    _headerHtml(withAnalysis = false) {
      const title = this.scene?.title || (this.sceneId ? `Scene #${this.sceneId}` : "Scene Compare");
      const activeQueue = this.queue;
      const prev = this._getAdjacentScene(-1);
      const next = this._getAdjacentScene(1);
      const isAccepted = this.sceneId ? Boolean(this.acceptedMap[String(this.sceneId)]) : false;
      const reviewCount = this.reviewScenes.length;
      const acceptedCount = this.acceptedScenes.length;

      const tabsHtml = `
        <div class="sc-tab-group" role="tablist">
          <button class="sc-tab-btn ${this.viewMode === "review" ? "sc-tab-active" : ""}" id="sc-tab-review" title="Multi-file scenes to review">
            To Review (${reviewCount})
          </button>
          <button class="sc-tab-btn ${this.viewMode === "accepted" ? "sc-tab-active" : ""}" id="sc-tab-accepted" title="Accepted multi-file duplicates">
            Accepted (${acceptedCount})
          </button>
        </div>
      `;

      const queueHtml = activeQueue.length
        ? `
          <div class="sc-queue-nav">
            <button class="sc-btn" id="sc-prev-scene" ${prev ? "" : "disabled"} title="Previous scene (P)">◀ Prev</button>
            <select class="sc-select" id="sc-queue-select" title="Jump to scene">
              ${activeQueue
                .map(
                  (s, i) =>
                    `<option value="${escHtml(s.id)}" ${
                      String(s.id) === String(this.sceneId) ? "selected" : ""
                    }>${this.queueStatus[s.id]?.ready ? "● " : ""}[${i + 1}/${activeQueue.length}] #${escHtml(s.id)} — ${escHtml(
                      s.title || s.files?.[0]?.basename || "Untitled"
                    )} (${s.files?.length || "?"})</option>`
                )
                .join("")}
            </select>
            <button class="sc-btn" id="sc-next-scene" ${next ? "" : "disabled"} title="Next scene (N)">Next ▶</button>
            <select class="sc-select" id="sc-queue-sort" aria-label="Sort scenes">
              ${[["newest", "Newest first"], ["space", "Most space to free"], ["ready", "Verdict ready first"]]
                .map(([value, label]) => `<option value="${value}" ${value === this.sortMode ? "selected" : ""}>${label}</option>`)
                .join("")}
            </select>
            <button class="sc-btn" id="sc-analyze-queue" title="Analyze all scenes to review as a background task. ● marks scenes that are ready.">Analyze queue</button>
          </div>
        `
        : "";

      const acceptBtnHtml =
        this.sceneId && (this.scene?.files?.length || 0) > 1
          ? isAccepted
            ? `<button class="sc-btn" id="sc-toggle-accept" title="Move back to To Review list">↩ Un-accept</button>`
            : `<button class="sc-btn sc-btn-accept" id="sc-toggle-accept" title="Keep all copies and hide this scene from To Review (A)">✓ Keep all copies</button>`
          : "";

      return `
        <div class="sc-header">
          <div class="sc-header-left">
            ${tabsHtml}
            <span class="sc-title" title="${escHtml(title)}">${escHtml(title)}</span>
            ${queueHtml}
          </div>
          <div class="sc-header-right">
            ${withAnalysis && this.scene.files.length > 2 ? `<select class="sc-select" id="sc-layout" aria-label="Visible players">
              ${[2,3,4].filter(n => n <= this.scene.files.length).map(n => `<option value="${n}" ${n === this.playerIds.length ? "selected" : ""}>${n} players</option>`).join("")}
            </select>` : ""}
            ${withAnalysis ? `<button type="button" class="sc-btn" id="sc-toggle-analysis" title="File table and analysis tools (D)" aria-controls="sc-analysis-panel" aria-expanded="${this.analysisExpanded}">${this.analysisExpanded ? "Hide details" : "Details"}</button>` : ""}
            ${acceptBtnHtml}
            ${
              this.sceneId
                ? `<a class="sc-btn" href="/scenes/${escHtml(this.sceneId)}">Scene page</a>`
                : ""
            }
            <a class="sc-btn" href="/settings?tab=tools">← Settings</a>
          </div>
        </div>
      `;
    }

    _evidenceBadgeHtml(fileRep, duplicateOf) {
      if (duplicateOf) return `<span class="sc-ev-badge sc-ev-ok">Identical to #${escHtml(duplicateOf)}</span>`;
      if (!fileRep) return `<span class="sc-ev-badge">Unchecked</span>`;
      if (fileRep.probe?.state === "failed") return `<span class="sc-ev-badge sc-ev-damaged">Unavailable</span>`;
      const full = fileRep.full;
      const quick = fileRep.quick;
      if (full && full.state === "done") {
        if (full.finding === "no_issue_detected") return `<span class="sc-ev-badge sc-ev-ok">Full: OK</span>`;
        if (full.finding === "damaged") return `<span class="sc-ev-badge sc-ev-damaged">Full: Damaged</span>`;
        return `<span class="sc-ev-badge sc-ev-suspect">Full: ${escHtml(full.finding)}</span>`;
      }
      if (quick && quick.state === "done") {
        if (quick.finding === "no_issue_detected") return `<span class="sc-ev-badge sc-ev-ok">Sampled: OK</span>`;
        if (quick.finding === "damaged") return `<span class="sc-ev-badge sc-ev-damaged">Sampled: Damaged</span>`;
        return `<span class="sc-ev-badge sc-ev-suspect">Sampled: ${escHtml(quick.finding)}</span>`;
      }
      return `<span class="sc-ev-badge">Metadata only</span>`;
    }

    _preferenceBadge(fid) {
      const scene = this.analysis?.recommendation;
      const pair = this._getActivePairReport()?.recommendation;
      const rec = scene?.decision === "prefer_file" ? scene : pair;
      if (rec?.decision !== "prefer_file" || String(rec.preferred_file_id) !== String(fid)) return "";
      const label = rec === scene ? "Preferred" : "Preferred in pair";
      return `<span class="sc-badge sc-choice${rec.provisional ? " sc-choice-pending" : ""}">${rec.provisional ? "Provisional · " : ""}${label}</span>`;
    }

    _verdictHtml() {
      const files = this.scene?.files || [];
      const filesById = Object.fromEntries(files.map((f) => [String(f.id), f]));
      const rec = this.analysis?.recommendation || null;
      const noFfmpeg = !this.binaries?.ffmpeg || !this.binaries?.ffprobe;
      let summary = formatRecommendationSummary(rec, filesById, ...this.playerIds);
      // A missing check is not a verdict while the checks are still running.
      const codes = rec?.reason_codes || [];
      const waiting = !rec || codes.includes("missing_integrity_data") || codes.includes("footage_not_compared");
      if (this.analysisBusy && waiting) summary = { tone: "neutral", headline: "Checking the copies…", detail: "" };

      const keeper = suggestedKeeper(rec, files);
      const freed = keeper ? reclaimableBytes(files, keeper) : 0;
      const slot = this.playerIds.indexOf(keeper);
      const keepLabel = slot < 0 ? "#" + keeper : "ABCD"[slot];
      const evidence = (rec?.evidence_links || []).slice(0, 3).map((ev) => {
        const label = ev.code === "compare_last_playable" ? "Last playable part"
          : ev.code === "inspect_repeated_frames" ? "Repeated frames" : "Inspect match";
        return `<button class="sc-btn" data-ev-seek="${ev.timestamp_sec}">${label} · ${fmtTime(ev.timestamp_sec)}</button>`;
      }).join("");
      const tone = { prefer: "sc-rec-prefer", damaged: "sc-rec-damaged", warn: "sc-rec-warn" }[summary.tone] || "";
      return `
        <div class="sc-rec-banner ${tone}">
          <div class="sc-rec-text" aria-live="polite">
            <strong class="sc-rec-headline">${escHtml(summary.headline)}</strong>
            <span>${escHtml(summary.detail)}</span>
          </div>
          <div class="sc-rec-links">
            ${this.analysisStatus ? `<span class="sc-analysis-status" role="status">${escHtml(this.analysisStatus)}</span>` : ""}
            ${this.analysisBusy ? `<button class="sc-btn" id="sc-cancel-analysis">Stop</button>` : ""}
            ${noFfmpeg ? `<span class="sc-analysis-status">FFmpeg is unavailable. Playback only.</span>` : ""}
            ${evidence}
            ${this._measuredOffsets().length ? '<button class="sc-btn" id="sc-apply-sync" title="Line up the players using the measured offset">Sync players</button>' : ""}
            ${keeper ? `<button class="sc-btn sc-btn-primary" id="sc-keep-suggested" data-keep="${escHtml(keeper)}">Keep ${escHtml(keepLabel)}, delete ${files.length === 2 ? "the other" : "the others"}${freed ? ` · frees ${fmtBytes(freed)}` : ""}</button>` : ""}
          </div>
        </div>
      `;
    }

    _analysisPanelInnerHtml() {
      const files = this.scene?.files || [];
      const filesById = Object.fromEntries(files.map((f) => [String(f.id), f]));
      const repFiles = this.analysis?.files || {};
      const duplicates = this.analysis?.duplicates || {};
      const pairAlign = this._getActivePairOffset();
      const pairRep = this._getActivePairReport();
      const noFfmpeg = !this.binaries?.ffmpeg || !this.binaries?.ffprobe;
      const disabled = this.analysisBusy || noFfmpeg ? "disabled" : "";

      const rowsHtml = files
        .map((f) => {
          const fid = String(f.id);
          const isPrimary = String(files[0].id) === fid;
          const isA = fid === String(this.leftId);
          const isB = fid === String(this.rightId);
          const frep = repFiles[fid] || null;
          const integrity = frep?.full || frep?.quick;
          const motion = frep?.motion;
          const aInfo = this.audioInfo[fid] || {};
          const isDamaged = integrity?.finding === "damaged";
          const picture = isA ? pairRep?.picture_samples?.metrics_a : isB ? pairRep?.picture_samples?.metrics_b : null;
          const audio = isA ? pairRep?.audio?.measured_a : isB ? pairRep?.audio?.measured_b : null;
          const bandwidth = audio?.approx_bandwidth_hz;
          const missingTail = integrity?.missing_video_tail_sec;

          const fps = motion?.observed_fps || f.frame_rate;
          const motionText = [
            fps ? `${fps.toFixed(1)} fps` : null,
            motion?.is_vfr ? "variable" : null,
            motion?.near_repeat_ratio >= 0.02 ? `${Math.round(motion.near_repeat_ratio * 100)}% repeated frames` : null,
          ].filter(Boolean).join(" · ");
          const codecHtml = isHevcCodec(f.video_codec)
            ? `<span class="sc-spec-pill sc-spec-hevc" title="HEVC (H.265) video codec">${escHtml((f.video_codec || "HEVC").toUpperCase())}</span>`
            : escHtml((f.video_codec || "?").toUpperCase());
          const audText = `${(f.audio_codec || "?").toUpperCase()}${aInfo.bit_rate ? " · " + fmtBitrate(aInfo.bit_rate) : ""}${aInfo.channels ? ` (${aInfo.channels}ch)` : ""}`;

          return `
            <tr class="${isDamaged ? "sc-row-damaged" : this.playerIds.includes(fid) ? "sc-row-active" : ""}">
              <td>
                ${this.playerIds.map((id,i) => `<button class="sc-btn sc-btn-sm ${id === fid ? "sc-btn-primary" : ""}" data-assign="${sides[i]}" data-fid="${escHtml(fid)}" title="Show in player ${letter(sides[i])}">${letter(sides[i])}</button>`).join("")}
              </td>
              <td title="${escHtml(f.path)}">
                ${isPrimary ? `<span class="sc-badge sc-badge-primary">Primary</span> ` : ""}
                ${this._preferenceBadge(fid)}
                <strong>${escHtml(f.basename)}</strong> <small>#${escHtml(fid)}</small>
                <span class="sc-metric">${fileDates(this.probes[fid]?.dates).replaceAll("<br>", " · ")}</span>
              </td>
              <td>${escHtml(f.width || "?")}×${escHtml(f.height || "?")} · ${codecHtml} · ${escHtml(fmtBitrate(f.bit_rate))}
                <span class="sc-metric">${escHtml(motionText)}</span>
                ${picture ? `<span class="sc-metric" title="Measured in matched frames at full size. Higher sharpness and lower blocking are better. Noise can raise sharpness.">Sharpness ${picture.edge_energy} · Blocking ${picture.blockiness_ratio}</span>` : ""}
              </td>
              <td>${escHtml(audText)}
                ${bandwidth ? `<span class="sc-metric">Up to ${(bandwidth / 1000).toFixed(1)} kHz</span>` : ""}
              </td>
              <td>${fmtBytes(f.size)}<span class="sc-metric">${fmtTime(f.duration)}</span></td>
              <td>${this._evidenceBadgeHtml(frep, duplicates[fid])}
                ${missingTail > 1 ? `<strong class="sc-metric">Possible gap · ${fmtTime(missingTail)}</strong>` : ""}
              </td>
              <td><button class="sc-btn sc-btn-sm" data-keep="${escHtml(fid)}">Keep only this</button></td>
            </tr>
          `;
        })
        .join("");

      const pairLabel = id => {
        const slot = this.playerIds.indexOf(id);
        return slot < 0 ? "#" + id : "ABCD"[slot];
      };
      const pairRows = files.length <= 2 ? "" : files.flatMap((f, i) =>
        files.slice(i + 1).map(g => {
          const a = String(f.id), b = String(g.id);
          const same = (duplicates[a] || a) === (duplicates[b] || b);
          const result = activePair(this.analysis?.pairs, duplicates[a] || a, duplicates[b] || b)?.recommendation;
          const verdict = result && formatRecommendationSummary(result, filesById, ...this.playerIds);
          return `<div>
            <button class="sc-btn sc-btn-sm" data-pair-a="${escHtml(a)}" data-pair-b="${escHtml(b)}"
              title="Show in A/B · ${escHtml(f.basename)} ↔ ${escHtml(g.basename)}">${escHtml(pairLabel(a))} ↔ ${escHtml(pairLabel(b))}</button>
            ${escHtml(same ? "Identical copies" : verdict?.headline || "No result yet")}
          </div>`;
        })
      ).join("");
      const align = pairAlign?.align;
      const pairStats = [
        align ? `Offset ${fmtOffset(pairAlign.offset)}, ${align.confidence} confidence, ${align.matched_windows ?? "?"}/${align.total_windows ?? "?"} samples matched${align.drift_or_cut_detected ? ", possible cut or drift" : ""}` : null,
        pairRep?.audio?.state === "done" ? `Audio tracks ${pairRep.audio.track_count_a} / ${pairRep.audio.track_count_b}` : null,
      ].filter(Boolean);

      return `
        <div class="sc-analysis-toolbar">
          <div class="sc-analysis-actions">
            <button class="sc-btn" id="sc-compare" ${disabled} title="Run only the checks that are missing">Analyze all</button>
            <select class="sc-select" id="sc-run-one" aria-label="Run one check" ${disabled}>
              <option value="">Run one check…</option>
              <option value="quick">Quick integrity check</option>
              <option value="full">Full integrity check</option>
              <option value="align">Motion, sync and picture</option>
              <option value="audio">Audio</option>
              <option value="refresh">Repeat everything</option>
            </select>
            <button class="sc-btn" id="sc-run-picture" ${disabled} title="Decode the current frame of A and B exactly">Inspect frame</button>
            <button class="sc-btn" id="sc-swap-ab">Swap A and B</button>
          </div>
          <small class="sc-shortcuts">1–4 keep a player · A keep all · N/P next/previous · W wipe · F flip · Z zoom · S side by side · D details</small>
        </div>
        ${this.missingIds.length ? `<div class="sc-analysis-status">Unavailable on storage · ${this.missingIds.map(id => "#" + escHtml(id)).join(", ")}</div>` : ""}
        <table class="sc-summary-table">
          <thead>
            <tr><th>Player</th><th>File</th><th>Picture</th><th>Audio</th><th>Size</th><th>Check</th><th></th></tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        ${pairStats.length ? `<small class="sc-pair-stats">A and B · ${escHtml(pairStats.join(" · "))}</small>` : ""}
        ${pairRows ? `<details class="sc-pairs"><summary>All pair results</summary>${pairRows}</details>` : ""}
      `;
    }

    _updateAnalysisPanelInPlace() {
      const panel = this.el.querySelector("#sc-analysis-panel");
      const verdict = this.el.querySelector("#sc-verdict");
      if (!panel || !verdict) return;
      verdict.innerHTML = this._verdictHtml();
      const pairsOpen = panel.querySelector(".sc-pairs")?.open;
      panel.innerHTML = this._analysisPanelInnerHtml();
      if (pairsOpen && panel.querySelector(".sc-pairs")) panel.querySelector(".sc-pairs").open = true;
      for (const slot of this.el.querySelectorAll("[data-choice-file]")) {
        slot.innerHTML = this._preferenceBadge(slot.dataset.choiceFile);
      }
      this._bindAnalysisPanelEvents();
      this._updateLoudnessButton();
    }

    _bindAnalysisPanelEvents() {
      this.el.querySelector("#sc-compare")?.addEventListener("click", () => this._runComparison(false));
      this.el.querySelectorAll("[data-pair-a]").forEach(btn => btn.addEventListener("click", () => {
        const first = [btn.dataset.pairA, btn.dataset.pairB];
        this._setPlayers([...new Set([...first, ...this.playerIds])].slice(0, this.playerIds.length));
      }));
      this.el.querySelector("#sc-run-one")?.addEventListener("change", (e) => {
        if (e.target.value === "refresh") this._runComparison(true);
        else if (e.target.value) this._runChecks([e.target.value]);
      });
      this.el.querySelectorAll("[data-keep]").forEach((btn) => btn.addEventListener("click", () => {
        this._askKeep(btn.dataset.keep);
      }));
      this.el.querySelector("#sc-run-picture")?.addEventListener("click", () => this._runPictureInspect());
      this.el.querySelector("#sc-cancel-analysis")?.addEventListener("click", () => {
        this.analysisCancelled = true;
        this.analysisStatus = this._activeJobId ? "Stopping FFmpeg…" : "Stopping after this check…";
        if (this._activeJobId) {
          runOp({ mode: "cancel", job_id: this._activeJobId }).catch(() => {});
        }
        this._updateAnalysisPanelInPlace();
      });
      this.el.querySelector("#sc-swap-ab")?.addEventListener("click", () => {
        this._assignPane("left", this.rightId);
      });
      this.el.querySelector("#sc-apply-sync")?.addEventListener("click", () => {
        const entries = this._measuredOffsets();
        Object.assign(this.offsets, Object.fromEntries(entries));
        this.el.querySelector("#sc-offset-display").textContent = fmtOffset(this.offsets[this.offsetSide] || 0);
        this.syncLocked = true;
        const button = this.el.querySelector("#sc-sync-toggle");
        button.classList.add("sc-btn-active");
        button.textContent = "🔗 Sync: ON";
        this._seekBoth(this._getVideos().vA?.currentTime || 0, true);
        showToast(entries.map(([side,value]) => letter(side) + " " + fmtOffset(value)).join(" · "));
      });

      this.el.querySelectorAll("[data-assign]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this._assignPane(btn.dataset.assign, btn.dataset.fid);
        });
      });

      this.el.querySelectorAll("[data-ev-seek]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const t = parseFloat(btn.dataset.evSeek);
          if (Number.isFinite(t)) this._seekBoth(t, true);
        });
      });
    }

    _runComparison(refresh) {
      return this._runChecks(["hash", "quick", "align", "audio", "full"], refresh);
    }

    async _runChecks(checks, refresh = false) {
      if (this.analysisBusy || !this.sceneId) return;
      const token = this._loadToken;
      const current = () => !this.destroyed && token === this._loadToken;
      const ids = this.scene.files.map(f => String(f.id)).filter(id => !this.missingIds.includes(id));
      const steps = checks.includes("hash") ? [["hash", ids]] : [];
      for (const id of ids) if (checks.includes("quick")) steps.push(["quick", [id]]);
      for (const [i,a] of ids.entries()) {
        for (const b of ids.slice(i + 1)) {
          for (const check of ["align","audio"]) if (checks.includes(check)) steps.push([check,[a,b]]);
        }
      }
      if (checks.includes("full")) for (const id of ids) steps.push(["full",[id]]);
      const labels = { hash: "Looking for identical copies", quick: "Quick check", align: "Motion and picture", audio: "Audio", full: "Full decode" };
      const failures = [];
      const refreshedMotion = new Set();
      this.analysisBusy = true;
      this.analysisCancelled = false;
      try {
        for (const [i,[check,files]] of steps.entries()) {
          if (!current() || this.analysisCancelled) break;
          const [a,b] = check === "hash" ? [] : files;
          // Identical copies are judged once, through the copy that represents them.
          if (check !== "hash" && files.some(id => this.analysis?.duplicates?.[id])) continue;
          if (check !== "hash" && this.analysis?.recommendation?.decision === "identical") continue;
          const pair = activePair(this.analysis?.pairs,a,b);
          const prior = check === "hash" ? null : b ? pair?.[check] : this.analysis?.files?.[a]?.[check];
          if (!refresh && prior?.state === "done" &&
              (check !== "align" || pair.picture_samples?.state === "done") &&
              (check !== "audio" || !checks.includes("align") || pair.audio.offset_sec === pair.align?.offset_sec)) continue;
          const task = labels[check] + (check === "hash" ? "" : " " + files.map(id => "#" + id).join(" ↔ "));
          this.analysisStatus = (i + 1) + "/" + steps.length + " · " + task;
          this._updateAnalysisPanelInPlace();
          const job = ["hash", "full"].includes(check) ? "job_" + Date.now() + "_" + Math.random().toString(36).slice(2) : null;
          this._activeJobId = job;
          const aligned = ["high","medium"].includes(pair?.align?.confidence) && !pair.align.drift_or_cut_detected;
          const offset = aligned ? pair.align.offset_sec : 0;
          try {
            const report = await runOp({
              mode: "analyze", scene_id: this.sceneId, check, refresh,
              file_ids: files, job_id: job,
              offset_sec: this.analysis?.pairs?.[a + ":" + b] ? offset : -offset,
              refresh_motion_ids: files.filter(id => !refreshedMotion.has(id)),
            });
            if (!current() || this.analysisCancelled || report?.cancelled) break;
            this.analysis = report;
            if (check === "align") files.forEach(id => refreshedMotion.add(id));
            if (check === "hash") continue;
            const result = b ? activePair(report.pairs,a,b)?.[check] : report.files?.[a]?.[check];
            if (result?.state !== "done") failures.push(task);
          } catch {
            if (current()) failures.push(task);
          }
        }
      } finally {
        if (current()) {
          this._activeJobId = null;
          this.analysisBusy = false;
          this.analysisStatus = this.analysisCancelled ? "Stopped. Use Details → Analyze all to resume." :
            failures.length ? "Incomplete · " + failures.join(", ") : "";
          const rec = this.analysis?.recommendation;
          if (rec && !this.analysisCancelled && !failures.length && checks.includes("hash")) {
            const keep = rec.preferred_file_id || rec.smaller_file_id;
            this.queueStatus[this.sceneId] = { ready: true, decision: rec.decision, keep };
          }
          this._updateAnalysisPanelInPlace();
        }
      }
    }

    async _runPictureInspect() {
      if (this.analysisBusy || !this.sceneId || !this.leftId || !this.rightId) return;
      const token = this._loadToken;
      const { vA, vB } = this._getVideos();
      const timeA = vA ? vA.currentTime : 0;
      const timeB = vB ? vB.currentTime : Math.max(0, timeA + this.offsetB);

      this.analysisBusy = true;
      this.analysisStatus = `Decoding aligned frames at ${fmtTime(timeA)}…`;
      this._updateAnalysisPanelInPlace();

      try {
        const rep = await runOp({
          mode: "analyze",
          scene_id: this.sceneId,
          file_ids: [String(this.leftId), String(this.rightId)],
          check: "picture",
          time_a: timeA,
          time_b: timeB,
        });
        if (this.destroyed || token !== this._loadToken) return;
        this.analysisStatus = "";
        if (rep.picture && rep.picture.state === "done") {
          this._openPictureInspector(rep.picture);
        } else {
          showToast("Could not decode aligned frames.", true);
        }
      } catch (err) {
        if (!this.destroyed && token === this._loadToken) {
          showToast(`Frame inspection failed: ${err.message}`, true);
          this.analysisStatus = "";
        }
      } finally {
        if (!this.destroyed && token === this._loadToken) {
          this.analysisBusy = false;
          this._updateAnalysisPanelInPlace();
        }
      }
    }

    _openPictureInspector(pic) {
      const existing = document.querySelector(".sc-inspect-overlay");
      if (existing) existing.remove();

      const overlay = document.createElement("div");
      overlay.className = "sc-inspect-overlay";
      let mode = "side"; // 'side' | 'a' | 'b'
      let zoom = 1;

      const render = () => {
        const warns = (pic.warnings || []).length ? ` · Warnings: ${pic.warnings.join(", ")}` : "";
        overlay.innerHTML = `
          <div class="sc-header" style="border-radius:6px;">
            <div class="sc-header-left">
              <strong>Aligned Frame Inspection (A: ${fmtTime(pic.time_a)} · B: ${fmtTime(pic.time_b)})</strong>
              <span class="sc-spec-pill">Luma RMS diff: ${pic.luma_rms_diff}</span>
              <span class="sc-spec-pill">A sharpness: ${pic.metrics_a?.edge_energy} · block: ${pic.metrics_a?.blockiness_ratio}</span>
              <span class="sc-spec-pill">B sharpness: ${pic.metrics_b?.edge_energy} · block: ${pic.metrics_b?.blockiness_ratio}</span>
              <span style="font-size:11px;color:#ffd8a8;">${escHtml(warns)}</span>
            </div>
            <div class="sc-header-right">
              <button class="sc-btn ${mode === "side" ? "sc-btn-primary" : ""}" data-imode="side">Side-by-Side</button>
              <button class="sc-btn ${mode === "a" ? "sc-btn-primary" : ""}" data-imode="a">Only A</button>
              <button class="sc-btn ${mode === "b" ? "sc-btn-primary" : ""}" data-imode="b">Only B</button>
              <button class="sc-btn" id="sc-inspect-zoom">Zoom: ${zoom}x</button>
              <button class="sc-btn sc-btn-danger" id="sc-inspect-close">✕ Close</button>
            </div>
          </div>
          <div style="font-size:11px;color:#adb5bd;padding:0 4px;">${escHtml(pic.caveat || "")}</div>
          <div class="sc-inspect-stage">
            ${
              mode !== "b" && pic.still_a
                ? `<img class="sc-inspect-img" src="${pic.still_a}" style="transform:scale(${zoom});${mode === "side" ? "max-width:49%;" : ""}" alt="Frame A" />`
                : ""
            }
            ${
              mode !== "a" && pic.still_b
                ? `<img class="sc-inspect-img" src="${pic.still_b}" style="transform:scale(${zoom});${mode === "side" ? "max-width:49%;" : ""}" alt="Frame B" />`
                : ""
            }
          </div>
        `;
        overlay.querySelectorAll("[data-imode]").forEach((b) => {
          b.addEventListener("click", () => {
            mode = b.dataset.imode;
            render();
          });
        });
        overlay.querySelector("#sc-inspect-zoom")?.addEventListener("click", () => {
          zoom = zoom === 1 ? 2 : zoom === 2 ? 4 : 1;
          render();
        });
        overlay.querySelector("#sc-inspect-close")?.addEventListener("click", () => overlay.remove());
      };

      render();
      document.body.appendChild(overlay);
    }

    _renderLoading(text) {
      this.el.innerHTML = `
        ${this._headerHtml()}
        <div class="sc-center-msg"><div>${escHtml(text)}</div></div>
      `;
      this._bindHeaderEvents();
    }

    _renderMessage(text) {
      this.el.innerHTML = `
        ${this._headerHtml()}
        <div class="sc-center-msg">
          <div>${escHtml(text)}</div>
          <a class="sc-btn sc-btn-primary" href="/settings?tab=tools">Back to Settings → Tools</a>
        </div>
      `;
      this._bindHeaderEvents();
    }

    _renderDone(text) {
      const nextScene = this.queue.find((s) => String(s.id) !== String(this.sceneId)) || null;
      this.el.innerHTML = `
        ${this._headerHtml()}
        <div class="sc-center-msg">
          <div style="font-size:16px;font-weight:600;">${escHtml(text)}</div>
          <div style="color:#adb5bd;font-size:13px;">${this.queue.length} multi-file scene${
            this.queue.length === 1 ? "" : "s"
          } remaining in this tab.</div>
          <div style="display:flex;gap:10px;">
            ${
              nextScene
                ? `<button class="sc-btn sc-btn-primary" id="sc-next-after-done">Next Multi-File Scene →</button>`
                : `<a class="sc-btn sc-btn-primary" href="/settings?tab=tools">All Done — Back to Settings</a>`
            }
          </div>
        </div>
      `;
      this._bindHeaderEvents();
      this.el.querySelector("#sc-next-after-done")?.addEventListener("click", () => {
        if (nextScene) this.loadScene(nextScene.id, false);
      });
    }

    _paneHtml(side, file, allFiles) {
      const fid = String(file.id);
      const isPrimary = String(allFiles[0]?.id) === fid;
      const aInfo = this.audioInfo[fid] || {};
      const audioLabel = aInfo.bit_rate
        ? `🔊 ${fmtBitrate(aInfo.bit_rate)}${aInfo.channels ? ` (${aInfo.channels}ch)` : ""}`
        : aInfo.channels
          ? `🔊 ${aInfo.channels}ch`
          : null;

      const fileSelect =
        allFiles.length > 2
          ? `<select class="sc-select sc-file-select" data-side="${side}">
              ${allFiles
                .map(
                  (f, i) =>
                    `<option value="${escHtml(f.id)}" ${
                      String(f.id) === fid ? "selected" : ""
                    }>#${escHtml(f.id)} ${i === 0 ? "[Primary] " : ""}${escHtml(f.basename)} (${f.width}x${f.height})</option>`
                )
                .join("")}
            </select>`
          : `<span class="sc-filename" title="${escHtml(file.basename)}">${escHtml(file.basename)}</span>`;

      const streamUrl = this.streams[fid] || "";
      const isMissing = this.missingIds.includes(fid);

      return `
        <div class="sc-pane" data-side="${side}">
          <div class="sc-pane-header">
            <div data-choice-file="${escHtml(fid)}">${this._preferenceBadge(fid)}</div>
            <div class="sc-pane-top-row">
              <div class="sc-pane-label">
                <span class="sc-badge ${isPrimary ? "sc-badge-primary" : "sc-badge-secondary"}">
                  <span data-player-position="${escHtml(fid)}">${filePosition(fid, ...this.playerIds)}</span> · ${isPrimary ? "Primary" : "Secondary"}
                </span>
                ${fileSelect}
              </div>
              <div class="sc-pane-actions">
                <button class="sc-btn sc-btn-sm sc-btn-accept" data-keep-pane="${escHtml(fid)}" title="Keep this file and delete every other copy (${"1234"[sides.indexOf(side)]})">Keep only this</button>
                ${
                  !isPrimary
                    ? `<button class="sc-btn sc-btn-sm" data-action="make-primary" data-side="${side}" title="Set as primary file">Make primary</button>`
                    : ""
                }
                <button class="sc-btn sc-btn-sm sc-btn-danger" data-action="ask-delete" data-side="${side}">Delete</button>
              </div>
            </div>
            <div class="sc-file-dates">${fileDates(this.probes[fid]?.dates).replaceAll("<br>", " · ")}</div>
            <div class="sc-filepath" title="${escHtml(file.path)}">${escHtml(file.path)}</div>
            <div class="sc-specs">
              <span class="sc-spec-pill">${file.width || "?"}×${file.height || "?"}</span>
              <span class="sc-spec-pill ${isHevcCodec(file.video_codec) ? "sc-spec-hevc" : ""}" ${isHevcCodec(file.video_codec) ? 'title="HEVC (H.265) video codec"' : ""}>${escHtml((file.video_codec || "?").toUpperCase())} / ${escHtml((file.audio_codec || "?").toUpperCase())}</span>
              <span class="sc-spec-pill">${fmtBitrate(file.bit_rate)}</span>
              ${audioLabel ? `<span class="sc-spec-pill" title="Audio bitrate">${escHtml(audioLabel)}</span>` : ""}
              <span class="sc-spec-pill">${fmtBytes(file.size)}</span>
              <span class="sc-spec-pill">${fmtTime(file.duration)}</span>
              <span class="sc-spec-pill">${file.frame_rate ? file.frame_rate.toFixed(1) + " fps" : "—"}</span>
            </div>
          </div>
          <div class="sc-video-wrap">
            ${
              streamUrl && !isMissing
                ? `<video id="sc-video-${side}" class="sc-video" src="${escHtml(streamUrl)}" controls playsinline preload="auto"></video>`
                : `<div class="sc-center-msg">File unavailable on storage</div>`
            }
            <div class="sc-video-status" id="sc-status-${side}">Loading…</div>
            <div class="sc-overlay-label">${letter(side)}</div>
          </div>
        </div>
      `;
    }

    _render() {
      const files = this.scene.files;
      const visible = this.playerIds.map(id => this._getFile(id));
      const maxDur = Math.max(1, ...visible.map(f => f.duration || 0));

      this.el.innerHTML = `
        ${this._headerHtml(true)}
        <div id="sc-verdict" class="sc-verdict">${this._verdictHtml()}</div>
        <div id="sc-confirm-slot"></div>
        <div class="sc-analysis-panel" id="sc-analysis-panel" ${this.analysisExpanded ? "" : "hidden"}>
          ${this._analysisPanelInnerHtml()}
        </div>
        <div class="sc-body sc-count-${visible.length}">
          ${visible.map((file, i) => this._paneHtml(sides[i], file, files)).join("")}
          <div class="sc-wipe-handle" id="sc-wipe-handle" role="slider" tabindex="0" aria-label="Wipe position" aria-valuemin="0" aria-valuemax="100"></div>
        </div>
        <div class="sc-controls">
          <div class="sc-scrubber-row">
            <span class="sc-time" id="sc-time-display">0:00 / ${fmtTime(maxDur)}</span>
            <input type="range" class="sc-scrubber" id="sc-scrubber" min="0" max="${maxDur}" step="0.05" value="0" />
          </div>
          <div class="sc-controls-row">
            <div class="sc-control-group">
              <button class="sc-btn sc-btn-primary" id="sc-play-btn" title="Play / Pause (Space)">▶ Play</button>
              <button class="sc-btn" id="sc-jump-back" title="Back 10s">-10s</button>
              <button class="sc-btn" id="sc-frame-back" title="Previous frame (,)">◀ 1f</button>
              <button class="sc-btn" id="sc-frame-fwd" title="Next frame (.)">1f ▶</button>
              <button class="sc-btn" id="sc-jump-fwd" title="Forward 10s">+10s</button>
              <button class="sc-btn ${this.loopActive ? "sc-btn-active" : ""}" id="sc-loop-toggle" title="Loop 2-second motion clip around current position">🔁 2s Loop</button>
              <span class="sc-tab-group" role="group" aria-label="View">
                <button class="sc-tab-btn" data-view="side" title="Side by side (S)">Side</button>
                <button class="sc-tab-btn" data-view="wipe" title="Drag a divider between A and B (W)">Wipe</button>
                <button class="sc-tab-btn" data-view="flip" title="Switch between A and B in place (F)">Flip</button>
              </span>
              <button class="sc-btn" id="sc-zoom-toggle" title="Zoom all players (Z). Drag the picture to move it.">🔍 ${this.zoomLevel}x</button>
              <select class="sc-select" id="sc-rate-select" title="Playback speed">
                ${[0.25, 0.5, 1, 1.5, 2]
                  .map(
                    (r) =>
                      `<option value="${r}" ${r === this.playbackRate ? "selected" : ""}>${r}x</option>`
                  )
                  .join("")}
              </select>
            </div>

            <div class="sc-control-group">
              <button class="sc-btn ${this.syncLocked ? "sc-btn-active" : ""}" id="sc-sync-toggle" title="Sync seeking and playback between both videos">
                ${this.syncLocked ? "🔗 Sync: ON" : "🔓 Sync: OFF"}
              </button>
              <span class="sc-control-label">Audio:</span>
              ${visible.map((_,i) => `<button class="sc-btn" data-audio="${sides[i]}">${letter(sides[i])}</button>`).join("")}
              <button class="sc-btn ${this.audioMode === "mute" ? "sc-btn-primary" : ""}" data-audio="mute">Mute</button>
              <button class="sc-btn ${this.loudnessMatch ? "sc-btn-active" : ""}" id="sc-loudness-btn" disabled title="Run Audio Check first to enable temporary loudness matching">⚖ A/B loudness</button>
              <span class="sc-volume-wrap" title="Synced volume for both videos">
                <span class="sc-control-label">🔊</span>
                <input type="range" class="sc-volume-slider" id="sc-volume" min="0" max="1" step="0.02" value="${this.volume}" />
                <span class="sc-volume-pct" id="sc-volume-pct">${Math.round(this.volume * 100)}%</span>
              </span>
            </div>

            <div class="sc-control-group">
              <select id="sc-offset-side" class="sc-select" aria-label="Offset relative to A">
                ${sides.slice(1, visible.length).map(side => `<option value="${side}" ${this.offsetSide === side ? "selected" : ""}>${letter(side)} offset</option>`).join("")}
              </select>
              <button class="sc-btn" data-offset="-1">-1s</button>
              <button class="sc-btn" data-offset="-0.1">-0.1s</button>
              <span class="sc-time" id="sc-offset-display" style="min-width:64px;">${fmtOffset(this.offsets[this.offsetSide] || 0)}</span>
              <button class="sc-btn" data-offset="0.1">+0.1s</button>
              <button class="sc-btn" data-offset="1">+1s</button>
              <button class="sc-btn" data-offset="reset">Reset</button>
            </div>
          </div>
        </div>
      `;

      this._bindHeaderEvents();
      this._bindAnalysisPanelEvents();
      this._bindPaneEvents();
      this._bindVideoSync();
      this._bindControlEvents();
      this._applyAudioMode();
      this._applyZoom();
      this._updateLoudnessButton();
      this._applyLoudnessMatch();
      this._applyView();
      this._renderConfirmBars();
      if (this._startAutoplay) this._startAutoplay();
    }

    _bindHeaderEvents() {
      this.el.querySelector("#sc-layout")?.addEventListener("change", event => {
        const ids = [...new Set([...this.playerIds, ...this.scene.files.map(f => String(f.id))])];
        this._setPlayers(ids.slice(0, Number(event.target.value)));
      });
      this.el.querySelector("#sc-toggle-analysis")?.addEventListener("click", (event) => {
        const panel = this.el.querySelector("#sc-analysis-panel");
        this.analysisExpanded = !this.analysisExpanded;
        savePref(DETAILS_STORAGE_KEY, this.analysisExpanded ? "1" : "0");
        panel.hidden = !this.analysisExpanded;
        event.currentTarget.setAttribute("aria-expanded", String(this.analysisExpanded));
        event.currentTarget.textContent = this.analysisExpanded ? "Hide details" : "Details";
      });
      this.el.querySelector("#sc-queue-sort")?.addEventListener("change", async (event) => {
        this.sortMode = event.target.value;
        savePref(SORT_STORAGE_KEY, this.sortMode);
        this._refreshHeader();
        await this._loadQueueStatus();
      });
      this.el.querySelector("#sc-analyze-queue")?.addEventListener("click", () => this._startQueueAnalysis());
      this.el.querySelector("#sc-tab-review")?.addEventListener("click", () => {
        if (this.viewMode === "review") return;
        this.viewMode = "review";
        if (this.reviewScenes.length > 0) {
          this.loadScene(this.queue[0].id, false);
        } else {
          this._stopDriftTimer();
          this._stopLoopTimer();
          this._releaseVideos();
          this.sceneId = null;
          this.scene = null;
          setQuerySceneId(null);
          this._renderMessage("All multi-file scenes have been reviewed or accepted!");
        }
      });

      this.el.querySelector("#sc-tab-accepted")?.addEventListener("click", () => {
        if (this.viewMode === "accepted") return;
        this.viewMode = "accepted";
        if (this.acceptedScenes.length > 0) {
          this.loadScene(this.queue[0].id, false);
        } else {
          this._stopDriftTimer();
          this._stopLoopTimer();
          this._releaseVideos();
          this.sceneId = null;
          this.scene = null;
          setQuerySceneId(null);
          this._renderMessage("No accepted duplicate scenes yet.");
        }
      });

      this.el.querySelector("#sc-toggle-accept")?.addEventListener("click", () => {
        this._toggleAcceptCurrent();
      });

      this.el.querySelector("#sc-prev-scene")?.addEventListener("click", () => {
        const prev = this._getAdjacentScene(-1);
        if (prev) this.loadScene(prev.id, false);
      });
      this.el.querySelector("#sc-next-scene")?.addEventListener("click", () => {
        const next = this._getAdjacentScene(1);
        if (next) this.loadScene(next.id, false);
      });
      this.el.querySelector("#sc-queue-select")?.addEventListener("change", (e) => {
        this.loadScene(e.target.value, false);
      });
    }

    async _toggleAcceptCurrent() {
      if (!this.sceneId) return;
      const id = String(this.sceneId);
      const currentQueue = this.queue;
      const currentIdx = currentQueue.findIndex((s) => String(s.id) === id);
      const nextCandidateId = currentIdx >= 0 ? currentQueue[currentIdx + 1]?.id : null;
      const prevCandidateId = currentIdx > 0 ? currentQueue[currentIdx - 1]?.id : null;

      const wasAccepted = Boolean(this.acceptedMap[id]);
      if (wasAccepted) {
        void this._setAccepted(id, null);
        showToast(`Moved Scene #${id} back to To Review`);
      } else {
        void this._setAccepted(id, {
          acceptedAt: Date.now(),
          fileFingerprint: computeSceneFilesFingerprint(this.scene?.files || []),
        });
        showToast(`Keeping all copies of scene #${id}`);
      }

      const updatedQueue = this.queue;
      if (!updatedQueue.length) {
        this._stopDriftTimer();
        this._stopLoopTimer();
        this._releaseVideos();
        this.sceneId = null;
        this.scene = null;
        setQuerySceneId(null);
        this._renderMessage(
          this.viewMode === "review"
            ? "All multi-file scenes have been reviewed or accepted!"
            : "No accepted duplicate scenes remaining."
        );
        return;
      }

      const pick =
        (nextCandidateId && updatedQueue.find((s) => String(s.id) === String(nextCandidateId))) ||
        (prevCandidateId && updatedQueue.find((s) => String(s.id) === String(prevCandidateId))) ||
        updatedQueue[Math.min(Math.max(currentIdx, 0), updatedQueue.length - 1)];

      await this.loadScene(pick.id, false);
    }

    _setPlayers(ids) {
      const old = this.playerIds;
      const offset = id => this.offsets[sides[old.indexOf(id)]] || 0;
      const base = offset(ids[0]);
      const next = Object.fromEntries(ids.map((id,i) => [sides[i],
        old.includes(id) && old.includes(ids[0]) ? +(offset(id) - base).toFixed(3) : 0]));
      this.resumeAt = Math.max(0, (this._getVideos().vA?.currentTime || 0) + base);
      this._releaseVideos();
      this.playerIds = ids;
      this.offsets = next;
      if (!ids[sides.indexOf(this.offsetSide)]) this.offsetSide = "right";
      if (this.audioMode !== "mute" && !ids[sides.indexOf(this.audioMode)]) this.audioMode = "left";
      this.pendingDelete = null;
      this.loopActive = false;
      this._render();
    }

    _assignPane(side, fid) {
      const ids = [...this.playerIds];
      const index = sides.indexOf(side), other = ids.indexOf(fid);
      if (other === index || index < 0 || index >= ids.length) return;
      if (other >= 0) ids[other] = ids[index];
      ids[index] = fid;
      this._setPlayers(ids);
    }

    _bindPaneEvents() {
      this.el.querySelectorAll(".sc-file-select").forEach((sel) => {
        sel.addEventListener("change", (e) => {
          this._assignPane(e.target.dataset.side, e.target.value);
        });
      });

      this.el.querySelectorAll("[data-action='ask-delete']").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.pendingDelete = { targetIds: [this.playerIds[sides.indexOf(btn.dataset.side)]], keepId: null };
          this._renderConfirmBars();
        });
      });
      this.el.querySelectorAll("[data-keep-pane]").forEach((btn) => {
        btn.addEventListener("click", () => this._askKeep(btn.dataset.keepPane));
      });

      this.el.querySelectorAll("[data-action='make-primary']").forEach((btn) => {
        btn.addEventListener("click", () => this._makePrimary(btn.dataset.side));
      });
    }

    _askKeep(keepId) {
      const files = this.scene?.files || [];
      if (this.busy || files.length < 2 || !this._getFile(keepId)) return;
      this.pendingDelete = {
        keepId: String(keepId),
        targetIds: files.map((f) => String(f.id)).filter((id) => id !== String(keepId)),
      };
      this._renderConfirmBars();
    }

    _cancelDelete() {
      this.pendingDelete = null;
      this._renderConfirmBars();
    }

    _confirmDelete() {
      const pending = this.pendingDelete;
      if (!pending || this.busy) return;
      const select = this.el.querySelector("#sc-successor-select");
      this._deleteFiles(pending.targetIds, pending.keepId || select?.value || null);
    }

    _renderConfirmBars() {
      const slot = this.el.querySelector("#sc-confirm-slot");
      if (!slot) return;
      slot.innerHTML = "";
      if (!this.pendingDelete) return;

      const { targetIds, keepId } = this.pendingDelete;
      const files = this.scene?.files || [];
      const targets = files.filter((f) => targetIds.includes(String(f.id)));
      const survivors = files.filter((f) => !targetIds.includes(String(f.id)));
      if (!targets.length || !survivors.length) return;
      const repFiles = this.analysis?.files || {};
      const label = (f) => `${filePosition(f.id, ...this.playerIds)} · ${f.basename}`;
      const total = targets.reduce((sum, f) => sum + (f.size || 0), 0);

      let warnMsgs = [];
      if (keepId) {
        warnMsgs = keepWarnings(keepId, files, this.analysis, this.missingIds);
      } else {
        survivors.forEach((f) => {
          const integrity = repFiles[String(f.id)]?.full || repFiles[String(f.id)]?.quick;
          if (this.analysis?.duplicates?.[f.id] || this.analysis?.recommendation?.decision === "identical") return;
          if (!integrity) warnMsgs.push(`"${f.basename}" has not been checked.`);
          else if (integrity.finding === "damaged") warnMsgs.push(`"${f.basename}" is DAMAGED.`);
          else if (integrity.finding === "suspect") warnMsgs.push(`"${f.basename}" may be damaged.`);
        });
      }

      const deletesPrimary = targetIds.includes(String(files[0]?.id));
      const successor = deletesPrimary && !keepId
        ? chooseDefaultSuccessor(survivors, null, repFiles) : null;
      const bar = document.createElement("div");
      bar.className = "sc-confirm-bar";
      bar.setAttribute("role", "alertdialog");
      bar.tabIndex = -1;
      bar.innerHTML = `
        <div class="sc-confirm-row">
          <div>
            ${keepId ? `Keep <strong>${escHtml(label(this._getFile(keepId)))}</strong> and permanently delete` : "Permanently delete"}
            ${targets.map((f) => `<strong>${escHtml(label(f))}</strong> (${fmtBytes(f.size)})`).join(", ")}
            from disk? This frees ${fmtBytes(total)}.
          </div>
          <div class="sc-confirm-actions">
            <button class="sc-btn sc-btn-danger" data-action="confirm-delete">Delete ${targets.length === 1 ? "file" : targets.length + " files"}${warnMsgs.length ? "" : " (Enter)"}</button>
            <button class="sc-btn" data-action="cancel-delete">Cancel (Esc)</button>
          </div>
        </div>
        ${successor ? `<label class="sc-confirm-row sc-confirm-successor">New primary file:
          <select class="sc-select" id="sc-successor-select">
            ${survivors.map((f) => `<option value="${escHtml(f.id)}" ${f === successor ? "selected" : ""}>${escHtml(label(f))}</option>`).join("")}
          </select></label>` : ""}
        ${warnMsgs.length ? `<div class="sc-confirm-warn">⚠ ${escHtml(warnMsgs.join(" "))}</div>` : ""}
      `;
      slot.appendChild(bar);
      // Otherwise Enter would press the button that opened this prompt again.
      bar.focus({ preventScroll: true });
      bar.querySelector("[data-action='cancel-delete']").addEventListener("click", () => this._cancelDelete());
      bar.querySelector("[data-action='confirm-delete']").addEventListener("click", () => this._confirmDelete());
    }

    _bindVideoSync() {
      this.syncAbort?.abort();
      this.syncAbort = new AbortController();
      const options = { signal: this.syncAbort.signal };
      const players = this._players();
      const master = players[0];
      if (!master) return;
      const scrubber = this.el.querySelector("#sc-scrubber");
      const play = this.el.querySelector("#sc-play-btn");
      const clock = this.el.querySelector("#sc-time-display");
      const offset = p => this.offsets[p.side] || 0;
      const time = p => p.video.currentTime - offset(p);
      const update = () => {
        scrubber.value = time(master);
        clock.textContent = fmtTime(time(master)) + " / " + fmtTime(Number(scrubber.max));
        play.textContent = master.video.paused ? "▶ Play" : "⏸ Pause";
      };
      const seek = (p, t, tolerance = 0.04) => {
        const v = p.video;
        if (!v.readyState) { p.pending = t; return; }
        const target = Math.max(0, Math.min(v.duration, t + offset(p)));
        if (Math.abs(target - v.currentTime) <= tolerance) return;
        p.target = target;
        v.currentTime = target;
      };
      const start = p => {
        if (!p.video.paused || p.video.error) return;
        p.starting = true;
        p.video.play().catch(err => {
          p.starting = false;
          if (err.name === "NotAllowedError" && !options.signal.aborted && !p.video.muted) {
            this.audioMode = "mute";
            this._applyAudioMode();
            start(p);
          }
        });
      };
      const follow = (p, t, tolerance) => {
        const target = t + offset(p);
        seek(p, t, tolerance);
        if (target < 0 || target >= p.video.duration) {
          p.holding = true;
          p.video.pause();
        } else {
          p.holding = false;
          start(p);
        }
      };
      this._programmaticSeekBoth = (t, force) => {
        for (const p of players) {
          if (p === master || this.syncLocked) seek(p, t, force ? 0.001 : 0.04);
        }
      };
      this._programmaticTogglePlay = () => {
        if (master.video.paused) {
          if (master.video.ended) this._programmaticSeekBoth(0, true);
          master.video.play().catch(() => {});
        } else master.video.pause();
      };
      this._programmaticSetVolume = vol => {
        this.volume = vol;
        saveVolume(vol);
        this.el.querySelector("#sc-volume").value = vol;
        this.el.querySelector("#sc-volume-pct").textContent = Math.round(vol * 100) + "%";
        for (const {video} of players) if (video.volume !== vol) video.volume = vol;
      };
      for (const p of players) {
        const v = p.video;
        const on = (ev, fn) => v.addEventListener(ev, fn, options);
        const status = this.el.querySelector("#sc-status-" + p.side);
        const showStatus = () => {
          status.textContent = v.error ? "Playback failed · " + fmtTime(v.currentTime) : "Buffering…";
          status.style.display = v.error || v.readyState < 2 ? "block" : "none";
        };
        for (const ev of ["error", "waiting", "canplay", "playing", "loadeddata"]) on(ev, showStatus);
        showStatus();
        on("loadedmetadata", () => {
          if (p.pending != null) seek(p, p.pending, 0.001);
          p.pending = null;
        });
        on("seeked", () => {
          const echo = p.target != null && Math.abs(p.target - v.currentTime) < 0.35;
          p.target = null;
          if (!echo && this.syncLocked) {
            for (const other of players) if (other !== p) seek(other, time(p));
          }
          update();
        });
        on("play", () => {
          const echo = p.starting;
          p.starting = p.holding = false;
          update();
          if (echo || !this.syncLocked) return;
          for (const other of players) if (other !== p) follow(other, time(p), 0.25);
        });
        on("pause", () => {
          update();
          if (!this.syncLocked || p.holding || v.ended || !v.paused) return;
          for (const other of players) if (other !== p) other.video.pause();
        });
        on("ratechange", () => {
          if (!this.syncLocked) return;
          this.playbackRate = v.playbackRate;
          for (const {video} of players) if (video.playbackRate !== v.playbackRate) video.playbackRate = v.playbackRate;
        });
        on("volumechange", () => {
          if (v.volume !== this.volume) this._programmaticSetVolume(v.volume);
          if (!v.muted && p.side !== this.audioMode) {
            this.audioMode = p.side;
            this._applyAudioMode();
          }
        });
        v.volume = this.volume;
        v.playbackRate = this.playbackRate;
      }
      master.video.addEventListener("timeupdate", update, options);
      this._startAutoplay = () => {
        for (const p of players) follow(p, this.resumeAt || 0, 0.001);
        this.resumeAt = 0;
      };
      this._stopDriftTimer();
      this._driftTimer = setInterval(() => {
        if (!this.syncLocked || master.video.paused || master.video.seeking || master.video.readyState < 2) return;
        for (const p of players.slice(1)) {
          if (!p.video.seeking && !p.video.error && (!p.video.paused || p.holding || p.video.ended))
            follow(p, time(master), 0.35);
        }
      }, 400);
    }

    _stopDriftTimer() {
      if (this._driftTimer) {
        clearInterval(this._driftTimer);
        this._driftTimer = null;
      }
    }

    _stopLoopTimer() {
      if (this._loopTimer) {
        clearInterval(this._loopTimer);
        this._loopTimer = null;
      }
    }

    _seekBoth(targetA, force) {
      if (this._programmaticSeekBoth) this._programmaticSeekBoth(targetA, force);
    }

    _togglePlay() {
      if (this._programmaticTogglePlay) this._programmaticTogglePlay();
    }

    _applyAudioMode() {
      for (const {video,side} of this._players()) video.muted = this.audioMode !== side;
      this.el.querySelectorAll("[data-audio]").forEach((btn) => {
        btn.classList.toggle("sc-btn-primary", btn.dataset.audio === this.audioMode);
      });
    }

    _applyZoom() {
      this.pan = clampPan(this.pan, this.zoomLevel);
      const t = this.zoomLevel > 1 ? `translate(${this.pan.x}%, ${this.pan.y}%) scale(${this.zoomLevel})` : "";
      for (const {video} of this._players()) {
        video.style.transform = t;
        // Native controls would be scaled too and would take over dragging.
        video.controls = this.zoomLevel === 1 && this.compareMode === "side";
      }
      this.el.querySelector(".sc-body")?.classList.toggle("sc-zoomed", this.zoomLevel > 1);
      const btn = this.el.querySelector("#sc-zoom-toggle");
      if (btn) btn.textContent = `🔍 ${this.zoomLevel}x`;
    }

    _cycleZoom() {
      this.zoomLevel = this.zoomLevel === 1 ? 2 : this.zoomLevel === 2 ? 4 : 1;
      this._applyZoom();
    }

    _setView(mode) {
      // Choosing Flip again switches the visible copy.
      if (mode === "flip") this.flipShowsB = this.compareMode === "flip" ? !this.flipShowsB : true;
      this.compareMode = mode;
      this._applyView();
      this._applyZoom();
    }

    _applyView() {
      const body = this.el.querySelector(".sc-body");
      if (!body) return;
      body.classList.toggle("sc-overlay", this.compareMode !== "side");
      body.classList.toggle("sc-wipe", this.compareMode === "wipe");
      const right = this.compareMode === "wipe" ? this.wipePos : this.flipShowsB ? 0 : 100;
      body.style.setProperty("--sc-wipe", right + "%");
      body.style.setProperty("--sc-wipe-number", String(this.wipePos / 100));
      this.el.querySelector("#sc-wipe-handle")?.setAttribute("aria-valuenow", String(Math.round(this.wipePos)));
      this.el.querySelectorAll("[data-view]").forEach((btn) => {
        const active = btn.dataset.view === this.compareMode;
        btn.classList.toggle("sc-tab-active", active);
        btn.setAttribute("aria-pressed", String(active));
        if (btn.dataset.view === "flip") btn.textContent = active ? `Flip: ${this.flipShowsB ? "B" : "A"}` : "Flip";
      });
    }

    _bindViewEvents() {
      this.el.querySelectorAll("[data-view]").forEach((btn) => {
        btn.addEventListener("click", () => this._setView(btn.dataset.view));
      });
      const body = this.el.querySelector(".sc-body");
      const handle = this.el.querySelector("#sc-wipe-handle");
      if (!body || !handle) return;
      let drag = null;
      body.addEventListener("pointerdown", (e) => {
        const onHandle = e.target === handle;
        const wrap = e.target.closest?.(".sc-video-wrap");
        if (e.button !== 0 || (!onHandle && !wrap)) return;
        const wipes = this.compareMode === "wipe" && (onHandle || this.zoomLevel === 1);
        if (!wipes && this.zoomLevel === 1) return;
        const box = (wrap || this.el.querySelector(".sc-video-wrap")).getBoundingClientRect();
        drag = { wipes, box, x: e.clientX, y: e.clientY, pan: this.pan };
        body.setPointerCapture(e.pointerId);
        if (wipes) moveWipe(e);
        e.preventDefault();
      });
      const moveWipe = (e) => {
        this.wipePos = Math.max(0, Math.min(100, ((e.clientX - drag.box.left) / drag.box.width) * 100));
        this._applyView();
      };
      body.addEventListener("pointermove", (e) => {
        if (!drag) return;
        if (drag.wipes) return moveWipe(e);
        this.pan = {
          x: drag.pan.x + ((e.clientX - drag.x) / drag.box.width) * 100,
          y: drag.pan.y + ((e.clientY - drag.y) / drag.box.height) * 100,
        };
        this._applyZoom();
      });
      const stop = () => { drag = null; };
      body.addEventListener("pointerup", stop);
      body.addEventListener("pointercancel", stop);
      handle.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        this.wipePos = Math.max(0, Math.min(100, this.wipePos + (e.key === "ArrowLeft" ? -2 : 2)));
        this._applyView();
      });
    }

    _updateLoudnessButton() {
      const btn = this.el.querySelector("#sc-loudness-btn");
      if (!btn) return;
      const pairRep = this._getActivePairReport();
      const db = pairRep?.audio?.loudness_match_db_b;
      const available = db !== null && db !== undefined;
      btn.disabled = !available;
      btn.classList.toggle("sc-btn-active", this.loudnessMatch && available);
      btn.title = available
        ? `Temporary loudness match on B (${db >= 0 ? "+" : ""}${db} dB, non-destructive)`
        : "Run Audio Check first to enable temporary loudness matching";
    }

    _applyLoudnessMatch() {
      const pairRep = this._getActivePairReport();
      const db = pairRep?.audio?.loudness_match_db_b;
      if (!this.loudnessMatch || db === null || db === undefined) {
        if (this._gainNodeB) this._gainNodeB.gain.value = 1.0;
        return;
      }
      const { vB } = this._getVideos();
      if (!vB) return;
      try {
        if (!this._audioCtx) {
          const Ctx = window.AudioContext || window.webkitAudioContext;
          if (!Ctx) return;
          this._audioCtx = new Ctx();
          const src = this._audioCtx.createMediaElementSource(vB);
          this._gainNodeB = this._audioCtx.createGain();
          src.connect(this._gainNodeB);
          this._gainNodeB.connect(this._audioCtx.destination);
        }
        if (this._audioCtx.state === "suspended") this._audioCtx.resume().catch(() => {});
        this._gainNodeB.gain.value = Math.pow(10, db / 20);
      } catch {
        // ignore Web Audio restrictions
      }
    }

    _bindControlEvents() {
      const scrubber = this.el.querySelector("#sc-scrubber");
      scrubber?.addEventListener("input", (e) => {
        this._seekBoth(parseFloat(e.target.value), false);
      });

      this.el.querySelector("#sc-play-btn")?.addEventListener("click", () => this._togglePlay());
      this.el.querySelector("#sc-jump-back")?.addEventListener("click", () => {
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime - 10, false);
      });
      this.el.querySelector("#sc-jump-fwd")?.addEventListener("click", () => {
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime + 10, false);
      });

      const stepFrame = (dir) => {
        const vA = this._players()[0]?.video;
        if (!vA) return;
        for (const {video} of this._players()) video.pause();
        const fps = this._getFile(this.leftId)?.frame_rate || 30;
        const delta = Math.max(1 / fps, 0.016);
        this._seekBoth(vA.currentTime + dir * delta, true);
      };
      this.el.querySelector("#sc-frame-back")?.addEventListener("click", () => stepFrame(-1));
      this.el.querySelector("#sc-frame-fwd")?.addEventListener("click", () => stepFrame(1));

      this.el.querySelector("#sc-loop-toggle")?.addEventListener("click", (e) => {
        this.loopActive = !this.loopActive;
        e.target.classList.toggle("sc-btn-active", this.loopActive);
        this._stopLoopTimer();
        if (this.loopActive) {
          const { vA } = this._getVideos();
          this.loopStart = vA ? vA.currentTime : 0;
          this._loopTimer = setInterval(() => {
            const { vA: curA } = this._getVideos();
            if (curA && !curA.paused && curA.currentTime >= this.loopStart + 2.0) {
              this._seekBoth(this.loopStart, true);
            }
          }, 120);
        }
      });

      this.el.querySelector("#sc-zoom-toggle")?.addEventListener("click", () => {
        this._cycleZoom();
      });
      this._bindViewEvents();

      this.el.querySelector("#sc-loudness-btn")?.addEventListener("click", () => {
        this.loudnessMatch = !this.loudnessMatch;
        this._updateLoudnessButton();
        this._applyLoudnessMatch();
      });

      this.el.querySelector("#sc-rate-select")?.addEventListener("change", (e) => {
        const rate = parseFloat(e.target.value);
        this.playbackRate = rate;
        for (const {video} of this._players()) video.playbackRate = rate;
      });

      const syncBtn = this.el.querySelector("#sc-sync-toggle");
      syncBtn?.addEventListener("click", () => {
        this.syncLocked = !this.syncLocked;
        syncBtn.textContent = this.syncLocked ? "🔗 Sync: ON" : "🔓 Sync: OFF";
        syncBtn.classList.toggle("sc-btn-active", this.syncLocked);
      });

      this.el.querySelectorAll("[data-audio]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.audioMode = btn.dataset.audio;
          this._applyAudioMode();
        });
      });

      this.el.querySelector("#sc-volume")?.addEventListener("input", (e) => {
        const vol = parseFloat(e.target.value);
        if (this._programmaticSetVolume) this._programmaticSetVolume(vol);
      });

      const display = () => {
        this.el.querySelector("#sc-offset-display").textContent = fmtOffset(this.offsets[this.offsetSide] || 0);
      };
      this.el.querySelector("#sc-offset-side")?.addEventListener("change", e => {
        this.offsetSide = e.target.value;
        display();
      });
      this.el.querySelectorAll("[data-offset]").forEach(btn => {
        btn.addEventListener("click", () => {
          const value = btn.dataset.offset;
          const old = this.offsets[this.offsetSide] || 0;
          this.offsets[this.offsetSide] = value === "reset" ? 0 : +(old + Number(value)).toFixed(3);
          display();
          this._seekBoth(this._getVideos().vA?.currentTime || 0, true);
        });
      });
    }

    async _makePrimary(side) {
      const targetId = this.playerIds[sides.indexOf(side)];
      try {
        await gql(
          `mutation SetPrimary($id: ID!, $primary: ID!) {
            sceneUpdate(input: { id: $id, primary_file_id: $primary }) { id }
          }`,
          { id: this.sceneId, primary: targetId }
        );
        showToast("Updated primary file.");
        await this.loadScene(this.sceneId, false);
      } catch (err) {
        showToast(`Failed to set primary: ${err.message}`, true);
      }
    }

    async _deleteFiles(targetIds, successorId) {
      if (this.busy) return;
      this.busy = true;

      const confirmBtn = this.el.querySelector('[data-action="confirm-delete"]');
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = "Deleting…";
      }

      // Stop any running background FFmpeg analysis so it doesn't contend with delete/fingerprints
      this.analysisCancelled = true;
      if (this._activeJobId) {
        runOp({ mode: "cancel", job_id: this._activeJobId }).catch(() => {});
        this._activeJobId = null;
      }

      const files = this.scene?.files || [];
      const targetFiles = targetIds.map((id) => this._getFile(id)).filter(Boolean);

      if (!targetFiles.length) {
        this.busy = false;
        return;
      }

      const currentIdx = this.queue.findIndex((s) => String(s.id) === String(this.sceneId));
      const nextCandidateId = currentIdx >= 0 ? this.queue[currentIdx + 1]?.id : null;
      const prevCandidateId = currentIdx > 0 ? this.queue[currentIdx - 1]?.id : null;
      const remainingOnScene = files.length - targetFiles.length;
      let nextSceneToLoad = null;
      let nextSceneRefreshQueue = false;

      try {
        this._releaseVideos();
        const res = await executeSafeDelete({
          sceneId: this.sceneId,
          targetIds,
          successorId,
          expectedFiles: files,
          expectedFingerprints: this.fingerprints,
          gqlFn: gql,
          cleanupFn: (sid) => runOp({ mode: "cleanup", scene_id: sid }),
          fetchSceneFn: fetchScene,
          fetchFingerprintsFn: (sid) => runOp({ mode: "fingerprints", scene_id: sid }),
        });

        if (!res.ok) {
          this.pendingDelete = null;
          showToast(res.error, true);
          nextSceneToLoad = this.sceneId;
          nextSceneRefreshQueue = true;
          return;
        }

        this.pendingDelete = null;
        showToast(targetFiles.length === 1 ? `Deleted "${targetFiles[0].basename}"` : `Deleted ${targetFiles.length} files`);

        if (remainingOnScene >= 2) {
          nextSceneToLoad = this.sceneId;
          nextSceneRefreshQueue = true;
          return;
        }

        const queueData = await fetchMultiFileScenes().catch(() => null);
        if (this.destroyed) return;
        if (queueData && queueData.scenes) {
          this.allScenes = queueData.scenes;
        } else {
          this.allScenes = this.allScenes.filter((s) => String(s.id) !== String(this.sceneId));
        }

        if (this.acceptedMap[String(this.sceneId)]) {
          void this._setAccepted(this.sceneId, null);
        }

        const activeQueue = this.queue;
        if (!activeQueue.length) {
          this._renderDone("All multi-file scenes in this list have been cleaned up!");
          return;
        }

        const pick =
          (nextCandidateId && activeQueue.find((s) => String(s.id) === String(nextCandidateId))) ||
          (prevCandidateId && activeQueue.find((s) => String(s.id) === String(prevCandidateId))) ||
          activeQueue[Math.min(Math.max(currentIdx, 0), activeQueue.length - 1)];

        nextSceneToLoad = pick.id;
        nextSceneRefreshQueue = false;
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, true);
        nextSceneToLoad = this.sceneId;
        nextSceneRefreshQueue = false;
      } finally {
        this.busy = false;
      }

      if (nextSceneToLoad && !this.destroyed) {
        await this.loadScene(nextSceneToLoad, nextSceneRefreshQueue);
      }
    }

    _onShortcut(e) {
      if (e.repeat || e.shiftKey || this.busy || !this.el.querySelector("#sc-verdict")) return false;
      const key = e.key.toLowerCase();
      if (/^[1-4]$/.test(key)) {
        const id = this.playerIds[Number(key) - 1];
        if (!id) return false;
        this._askKeep(id);
        return true;
      }
      const click = { a: "#sc-toggle-accept", n: "#sc-next-scene", p: "#sc-prev-scene", d: "#sc-toggle-analysis" }[key];
      if (click) this.el.querySelector(click)?.click();
      else if (key === "w") this._setView(this.compareMode === "wipe" ? "side" : "wipe");
      else if (key === "f") this._setView("flip");
      else if (key === "s") this._setView("side");
      else if (key === "z") this._cycleZoom();
      else return false;
      return true;
    }

    _onKeyDown(e) {
      if (e.target?.id === "sc-toggle-analysis" && e.key === " ") return;
      if (e.target && (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) || e.target.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".sc-inspect-overlay")) {
        if (e.key === "Escape") document.querySelector(".sc-inspect-overlay").remove();
        return;
      }
      if (this.pendingDelete && (e.key === "Enter" || e.key === "Escape")) {
        // Enter on a focused button already activates that button.
        if (e.key === "Enter" && (e.repeat || ["BUTTON", "A"].includes(e.target?.tagName))) return;
        e.preventDefault();
        // A warning needs a deliberate click.
        if (e.key === "Enter") {
          if (!this.el.querySelector(".sc-confirm-warn")) this._confirmDelete();
        }
        else this._cancelDelete();
        return;
      }
      if (this._onShortcut(e)) {
        e.preventDefault();
        return;
      }
      if (e.key === " ") {
        e.preventDefault();
        this._togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime - 5, false);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime + 5, false);
      } else if (e.key === "," || e.key === ".") {
        e.preventDefault();
        const vA = this._players()[0]?.video;
        if (!vA) return;
        for (const {video} of this._players()) video.pause();
        const fps = this._getFile(this.leftId)?.frame_rate || 30;
        const delta = Math.max(1 / fps, 0.016);
        this._seekBoth(vA.currentTime + (e.key === "." ? 1 : -1) * delta, true);
      }
    }

    _onBeforeUnload() {
      if (!this.sceneId) return;
      fetch("/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body: JSON.stringify({
          query: `mutation CleanupOnUnload($plugin_id: ID!, $args: Map) {
            runPluginOperation(plugin_id: $plugin_id, args: $args)
          }`,
          variables: { plugin_id: PLUGIN_ID, args: { mode: "cleanup", scene_id: this.sceneId } },
        }),
      }).catch(() => {});
    }

    destroy() {
      this.destroyed = true;
      this.layoutQuery?.removeEventListener("change", this.onLayoutChange);
      this.analysisCancelled = true;
      if (this._activeJobId) {
        runOp({ mode: "cancel", job_id: this._activeJobId }).catch(() => {});
        this._activeJobId = null;
      }
      this._stopDriftTimer();
      this._stopLoopTimer();
      document.removeEventListener("keydown", this._onKeyDown);
      window.removeEventListener("beforeunload", this._onBeforeUnload);
      this._releaseVideos();
      document.querySelector(".sc-inspect-overlay")?.remove();
      if (this.sceneId) {
        runOp({ mode: "cleanup", scene_id: this.sceneId }).catch(() => {});
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Native Stash Route: /plugins/scene-compare
  // ---------------------------------------------------------------------------
  // Stash resets the title shortly after a page change, so it is kept while the page is open.
  function useTabTitle() {
    React.useLayoutEffect(() => {
      const site = () => document.title.split(" | ").pop() || "Stash";
      const apply = () => {
        const title = "Scene Compare | " + site();
        if (document.title !== title) document.title = title;
      };
      apply();
      const observer = new MutationObserver(apply);
      observer.observe(document.head, { childList: true, subtree: true, characterData: true });
      return () => {
        observer.disconnect();
        document.title = site();
      };
    }, []);
  }

  function SceneComparePage() {
    useTabTitle();
    const containerRef = React.useRef(null);

    React.useEffect(() => {
      if (!containerRef.current) return;
      const view = new CompareView(containerRef.current);
      return () => view.destroy();
    }, []);

    return React.createElement("div", { ref: containerRef, className: "sc-page" });
  }

  PluginApi.register.route(ROUTE_PATH, SceneComparePage);

  // ---------------------------------------------------------------------------
  // 2. Settings -> Tools Entry
  // ---------------------------------------------------------------------------
  try {
    PluginApi.patch.before("SettingsToolsSection", function (props) {
      const Setting = PluginApi.components?.Setting;
      const Button = PluginApi.libraries?.Bootstrap?.Button;
      const Link = PluginApi.libraries?.ReactRouterDOM?.Link;
      if (!Setting) return props;

      const btnEl = Button
        ? React.createElement(Button, { variant: "primary" }, "Scene Compare")
        : React.createElement("button", { className: "btn btn-primary", type: "button" }, "Scene Compare");

      const headingEl = Link
        ? React.createElement(Link, { to: ROUTE_PATH }, btnEl)
        : React.createElement("a", { href: ROUTE_PATH }, btnEl);

      return [
        {
          children: React.createElement(
            React.Fragment,
            null,
            props.children,
            React.createElement(Setting, {
              heading: headingEl,
              subHeading: "Compare scenes with multiple files side-by-side and delete the worse file.",
            })
          ),
        },
      ];
    });
  } catch (err) {
    console.warn("[sceneCompare] Failed to patch SettingsToolsSection:", err);
  }

  // ---------------------------------------------------------------------------
  // 3. Scene Page Shortcut Button
  // ---------------------------------------------------------------------------
  let lastCheckedSceneId = null;

  function removeTrigger() {
    const existing = document.getElementById(BUTTON_ID);
    if (existing) existing.remove();
  }

  function injectTrigger(sceneId, fileCount) {
    removeTrigger();
    const mountTarget =
      document.querySelector(".scene-toolbar-group") ||
      document.querySelector(".scene-toolbar") ||
      document.querySelector(".scene-tabs .nav-tabs");
    if (!mountTarget) return;

    const link = document.createElement("a");
    link.id = BUTTON_ID;
    link.className = "sc-trigger-btn";
    link.href = `${ROUTE_PATH}?scene=${encodeURIComponent(sceneId)}`;
    link.textContent = `⇄ Compare Files (${fileCount})`;
    link.title = "Open side-by-side comparison page for this scene";
    mountTarget.appendChild(link);
  }

  async function checkScenePage() {
    const m = window.location.pathname.match(/^\/scenes\/(\d+)/);
    const sceneId = m ? m[1] : null;
    if (!sceneId) {
      lastCheckedSceneId = null;
      removeTrigger();
      return;
    }
    if (sceneId === lastCheckedSceneId && document.getElementById(BUTTON_ID)) return;
    lastCheckedSceneId = sceneId;

    try {
      const data = await gql(
        `query CheckSceneFileCount($id: ID!) {
          findScene(id: $id) { id files { id } }
        }`,
        { id: sceneId }
      );
      if (window.location.pathname !== `/scenes/${sceneId}`) return;
      const count = data?.findScene?.files?.length || 0;
      if (count > 1) {
        setTimeout(() => {
          if (window.location.pathname === `/scenes/${sceneId}`) {
            injectTrigger(sceneId, count);
          }
        }, 250);
      } else {
        removeTrigger();
      }
    } catch {
      // ignore transient errors
    }
  }

  if (PluginApi.Event) {
    PluginApi.Event.addEventListener("stash:location", () => setTimeout(checkScenePage, 150));
  }
  let lastHref = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      checkScenePage();
    }
  }, 500);

  checkScenePage();
})();
