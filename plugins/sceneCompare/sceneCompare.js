(function () {
  "use strict";

  const PLUGIN_ID = "sceneCompare";
  const ROUTE_PATH = "/plugins/scene-compare";
  const BUTTON_ID = "sc-compare-trigger-btn";
  const ACCEPTED_STORAGE_KEY = "stash_scene_compare_accepted_v1";
  const VOLUME_STORAGE_KEY = "stash_scene_compare_volume_v1";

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
    footage_not_compared: "Select each unchecked pair and run Compare A/B.",
    crop_or_aspect_differs: "Framing differs. Check the image edges.",
    multiple_healthy_candidates: "Several copies passed integrity checks. Compare their details below.",
    conflicting_video_tradeoff: "The clearer picture and smoother motion are in different files.",
    conflicting_audio_video_winners: "The stronger video and wider audio bandwidth are in different files.",
    audio_difference: "Measured audio bandwidth differs. Listen to both copies.",
    cleaner_motion_fewer_repeats: "Fewer repeated frames in the samples.",
    cleaner_picture_less_blocking: "Lower measured blocking in matched frames.",
    higher_resolution_with_measured_detail: "Higher resolution with more measured edge detail.",
  };

  function filePosition(id, leftId, rightId) {
    const stacked = globalThis.matchMedia?.("(max-width: 900px)").matches;
    if (String(id) === String(leftId)) return stacked ? "A · Top" : "A · Left";
    if (String(id) === String(rightId)) return stacked ? "B · Bottom" : "B · Right";
    return `File #${id}`;
  }

  function formatRecommendationSummary(rec, filesById, leftId, rightId) {
    if (!rec) return {
      tone: "neutral", headline: "Choose two files to compare",
      detail: "Compare A/B checks each file’s integrity and samples picture, motion and sound for the selected pair.",
    };
    const name = (id) => [filePosition(id, leftId, rightId), filesById[String(id)]?.basename].filter(Boolean).join(" — ");
    const detail = (rec.reason_codes || []).map(code => reasons[code]).filter(Boolean);
    const pending = rec.untested_pairs || [];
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
      return { tone: "prefer", headline: "Byte-identical copies", detail: "SHA-256 hashes match." };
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
    successorId,
    expectedFiles,
    expectedFingerprints,
    gqlFn,
    cleanupFn,
    fetchSceneFn,
    fetchFingerprintsFn,
  }) {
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
    }

    await cleanupFn(sceneId).catch(() => {});

    const isPrimary = freshPrimary === String(targetId);
    let promoted = false;
    if (isPrimary) {
      if (!successorId || !freshFiles.some((f) => String(f.id) === String(successorId))) {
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
        { ids: [String(targetId)] }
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
    const data = await gql(
      `query FindMultiFileScenes {
        findScenes(
          scene_filter: { file_count: { value: 1, modifier: GREATER_THAN } }
          filter: { per_page: 250, sort: "id", direction: DESC }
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
      }`
    );
    return data.findScenes;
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
      this.showDetails = false;
      this.analysisExpanded = true;
      this.tableSorted = false;

      this.allScenes = [];
      this.acceptedMap = loadAcceptedMap();
      this.viewMode = "review";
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
      this.confirmDeleteSide = null;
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
          slot.textContent = filePosition(slot.dataset.playerPosition, this.leftId, this.rightId);
        }
        this._updateAnalysisPanelInPlace();
        if (this.confirmDeleteSide) this._renderConfirmBars();
      };
      this.layoutQuery?.addEventListener("change", this.onLayoutChange);
      this.init();
    }

    _isSceneAccepted(sceneObj) {
      const entry = this.acceptedMap[String(sceneObj.id)];
      if (!entry) return false;
      if (!isAcceptedEntryValid(entry, sceneObj.files)) {
        // Reopen automatically if file membership or sizes changed
        delete this.acceptedMap[String(sceneObj.id)];
        saveAcceptedMap(this.acceptedMap);
        return false;
      }
      return true;
    }

    get reviewScenes() {
      return this.allScenes.filter((s) => !this._isSceneAccepted(s));
    }

    get acceptedScenes() {
      return this.allScenes.filter((s) => this._isSceneAccepted(s));
    }

    get queue() {
      return this.viewMode === "accepted" ? this.acceptedScenes : this.reviewScenes;
    }

    async init() {
      this._renderLoading("Loading multi-file scenes…");
      try {
        const queueData = await fetchMultiFileScenes();
        if (this.destroyed) return;
        this.allScenes = queueData?.scenes || [];

        const requestedId = getQuerySceneId();
        if (requestedId) {
          const found = this.allScenes.find((s) => String(s.id) === String(requestedId));
          if (found && this._isSceneAccepted(found)) {
            this.viewMode = "accepted";
          }
          await this.loadScene(requestedId, false);
        } else if (this.reviewScenes.length > 0) {
          this.viewMode = "review";
          await this.loadScene(this.reviewScenes[0].id, false);
        } else if (this.acceptedScenes.length > 0) {
          this.viewMode = "accepted";
          await this.loadScene(this.acceptedScenes[0].id, false);
        } else {
          this._renderMessage("No scenes with multiple files found! Your library is clean.");
        }
      } catch (err) {
        if (!this.destroyed) {
          this._renderMessage(`Failed to load multi-file scenes: ${err.message}`);
        }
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
      this.confirmDeleteSide = null;
      this.offsetB = 0;
      this.zoomLevel = 1;
      this.loopActive = false;
      this.loudnessMatch = false;
      this.tableSorted = false;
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
        this.audioInfo = (prep && prep.audio_info) || {};
        this.fingerprints = (prep && prep.fingerprints) || {};
        this.missingIds = (prep && prep.missing) || [];
        this.binaries = (prep && prep.binaries) || { ffmpeg: true, ffprobe: true };

        const files = scene.files || [];
        if (files.length < 2) {
          this._renderDone(`Scene #${this.sceneId} now has only ${files.length} file.`);
          return;
        }

        this.leftId = String(files[0].id);
        this.rightId = String(files[1].id);
        this._render();

        // Load any already-cached analysis for this scene without running heavy decodes
        runOp({ mode: "analyze", scene_id: this.sceneId, check: "recommend" })
          .then((rep) => {
            if (this.destroyed || token !== this._loadToken || this.analysisBusy || this.analysis) return;
            this.analysis = rep;
            this._updateAnalysisPanelInPlace();
          })
          .catch(() => {});
      } catch (err) {
        if (!this.destroyed && token === this._loadToken) {
          this._renderMessage(`Failed to load scene: ${err.message}`);
        }
      }
    }

    _getFile(id) {
      return (this.scene?.files || []).find((f) => String(f.id) === String(id)) || null;
    }

    _getVideos() {
      return {
        vA: this.el.querySelector("#sc-video-left"),
        vB: this.el.querySelector("#sc-video-right"),
      };
    }

    _releaseVideos() {
      const { vA, vB } = this._getVideos();
      [vA, vB].forEach((v) => {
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
            <button class="sc-btn" id="sc-prev-scene" ${prev ? "" : "disabled"} title="Previous scene">◀ Prev</button>
            <select class="sc-select" id="sc-queue-select" title="Jump to scene">
              ${activeQueue
                .map(
                  (s, i) =>
                    `<option value="${escHtml(s.id)}" ${
                      String(s.id) === String(this.sceneId) ? "selected" : ""
                    }>[${i + 1}/${activeQueue.length}] #${escHtml(s.id)} — ${escHtml(
                      s.title || s.files?.[0]?.basename || "Untitled"
                    )} (${s.files?.length || "?"})</option>`
                )
                .join("")}
            </select>
            <button class="sc-btn" id="sc-next-scene" ${next ? "" : "disabled"} title="Next scene">Next ▶</button>
          </div>
        `
        : "";

      const acceptBtnHtml =
        this.sceneId && (this.scene?.files?.length || 0) > 1
          ? isAccepted
            ? `<button class="sc-btn" id="sc-toggle-accept" title="Move back to To Review list">↩ Un-accept</button>`
            : `<button class="sc-btn sc-btn-accept" id="sc-toggle-accept" title="Mark as accepted duplicate and hide from To Review">✓ Accept Duplicate</button>`
          : "";

      return `
        <div class="sc-header">
          <div class="sc-header-left">
            ${tabsHtml}
            <span class="sc-title" title="${escHtml(title)}">${escHtml(title)}</span>
            ${queueHtml}
          </div>
          <div class="sc-header-right">
            ${withAnalysis ? `<button type="button" class="sc-btn" id="sc-toggle-analysis" aria-controls="sc-analysis-panel" aria-expanded="${this.analysisExpanded}">${this.analysisExpanded ? "Hide analysis" : "Show analysis"}</button>` : ""}
            ${acceptBtnHtml}
            ${
              this.sceneId
                ? `<a class="sc-btn" href="/scenes/${escHtml(this.sceneId)}">Open Scene Page</a>`
                : ""
            }
            <a class="sc-btn" href="/settings?tab=tools">← Settings</a>
          </div>
        </div>
      `;
    }

    _evidenceBadgeHtml(fileRep) {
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

    _analysisPanelInnerHtml() {
      const files = this.scene?.files || [];
      const filesById = Object.fromEntries(files.map((f) => [String(f.id), f]));
      const repFiles = this.analysis?.files || {};
      const rec = this.analysis?.recommendation || null;
      const summary = formatRecommendationSummary(rec, filesById, this.leftId, this.rightId);
      const pairAlign = this._getActivePairOffset();
      const pairRep = this._getActivePairReport();
      const noFfmpeg = !this.binaries?.ffmpeg || !this.binaries?.ffprobe;

      const recToneClass =
        summary.tone === "prefer"
          ? "sc-rec-prefer"
          : summary.tone === "damaged"
            ? "sc-rec-damaged"
            : summary.tone === "warn"
              ? "sc-rec-warn"
              : "";

      const evidenceBtns = (rec?.evidence_links || [])
        .map((ev, idx) => {
          const label =
            ev.code === "compare_last_playable"
              ? `Compare last playable (${fmtTime(ev.timestamp_sec)})`
              : ev.code === "inspect_repeated_frames"
                ? `Inspect repeated frames (${fmtTime(ev.timestamp_sec)})`
                : `Jump to ${fmtTime(ev.timestamp_sec)}`;
          return `<button class="sc-btn sc-btn-sm" data-ev-seek="${ev.timestamp_sec}" data-ev-idx="${idx}">${escHtml(label)}</button>`;
        })
        .join("");

      const applySyncBtn =
        pairAlign && pairAlign.align?.confidence !== "none"
          ? `<button class="sc-btn sc-btn-sm sc-btn-primary" id="sc-apply-sync" title="Apply measured offset (${fmtOffset(pairAlign.offset)}, confidence: ${pairAlign.align.confidence})">Apply Sync (${fmtOffset(pairAlign.offset)} · ${escHtml(pairAlign.align.confidence)})</button>`
          : "";

      const displayFiles = this.tableSorted
        ? files.slice().sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))
        : files;

      const rowsHtml = displayFiles
        .map((f, idx) => {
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

          let covText = `${fmtTime(f.duration)} (meta)`;
          if (integrity && integrity.state === "done") {
            const covTag = integrity.coverage === "continuous" ? "Full" : "Sampled";
            if (integrity.video_last_pts !== null && integrity.video_last_pts !== undefined) {
              covText = `${covTag} to ${fmtTime(integrity.video_last_pts)} / ${fmtTime(integrity.expected_video_duration || f.duration)}`;
            }
          }

          let motionText = f.frame_rate ? `${f.frame_rate.toFixed(1)} fps (adv)` : "—";
          if (motion && motion.state === "done") {
            const parts = [];
            if (motion.observed_fps) parts.push(`${motion.observed_fps.toFixed(1)} fps obs`);
            if (motion.is_vfr) parts.push("VFR");
            if (motion.near_repeat_ratio !== null && motion.near_repeat_ratio !== undefined) {
              parts.push(`${Math.round(motion.near_repeat_ratio * 100)}% repeats`);
            }
            motionText = parts.join(" · ") || motionText;
          }

          const picText = `${f.width || "?"}×${f.height || "?"} · ${(f.video_codec || "?").toUpperCase()} · ${fmtBitrate(f.bit_rate)}`;
          const audText = `${(f.audio_codec || "?").toUpperCase()}${aInfo.bit_rate ? " · " + fmtBitrate(aInfo.bit_rate) : ""}${aInfo.channels ? ` (${aInfo.channels}ch)` : ""}`;

          return `
            <tr class="${isDamaged ? "sc-row-damaged" : isA || isB ? "sc-row-active" : ""}">
              <td>
                <button class="sc-btn sc-btn-sm ${isA ? "sc-btn-primary" : ""}" data-assign="left" data-fid="${escHtml(fid)}">A</button>
                <button class="sc-btn sc-btn-sm ${isB ? "sc-btn-primary" : ""}" data-assign="right" data-fid="${escHtml(fid)}">B</button>
              </td>
              <td title="${escHtml(f.path)}">
                ${isPrimary ? `<span class="sc-badge sc-badge-primary">Primary</span> ` : ""}
                ${this._preferenceBadge(fid)}
                <strong>${escHtml(f.basename)}</strong> <small>#${escHtml(fid)}</small>
              </td>
              <td>${escHtml(covText)}
                ${missingTail > 1 ? `<strong class="sc-metric">Possible gap · ${fmtTime(missingTail)}</strong>` : ""}
              </td>
              <td>${escHtml(motionText)}</td>
              <td>${escHtml(picText)}
                ${picture ? `<span class="sc-metric">Edge detail ${picture.edge_energy} · Blocking ${picture.blockiness_ratio}</span>` : ""}
              </td>
              <td>${escHtml(audText)}
                ${bandwidth ? `<span class="sc-metric">Measured up to ${(bandwidth / 1000).toFixed(1)} kHz</span>` : ""}
              </td>
              <td>${fmtBytes(f.size)}</td>
              <td>${this._evidenceBadgeHtml(frep)}</td>
            </tr>
          `;
        })
        .join("");

      const pic = pairRep?.picture_samples;
      const pairSummary = pairRep?.recommendation
        ? formatRecommendationSummary(pairRep.recommendation, filesById, this.leftId, this.rightId) : null;
      const pairStats = [
        pairAlign ? `Sync ${fmtOffset(pairAlign.offset)} · ${pairAlign.align.confidence} confidence` : null,
        pic?.state === "done" ? `${pic.sample_count} picture samples` : null,
        pairRep?.audio?.state === "done" ? `Audio tracks ${pairRep.audio.track_count_a} / ${pairRep.audio.track_count_b}` : null,
      ].filter(Boolean);
      const pending = (rec?.untested_pairs || []).map(([a,b]) =>
        `<button class="sc-btn sc-btn-sm" data-pair-a="${escHtml(a)}" data-pair-b="${escHtml(b)}">Select #${escHtml(a)} ${escHtml(filesById[a]?.basename)} ↔ #${escHtml(b)} ${escHtml(filesById[b]?.basename)}</button>`
      ).join("");
      const detailsHtml = this.showDetails
        ? `<div class="sc-summary-details">
            <div><strong>Pair (${escHtml(this.leftId)} vs ${escHtml(this.rightId)}):</strong>
              ${pairAlign ? `Offset ${fmtOffset(pairAlign.offset)}, confidence: ${escHtml(pairAlign.align.confidence)}, matched ${pairAlign.align.matched_windows}/${pairAlign.align.total_windows} windows${pairAlign.align.drift_or_cut_detected ? " · POSSIBLE CUT/DRIFT" : ""}` : "Not aligned yet"}
              ${pairRep?.motion_pair?.applicable ? ` · Intermediate frames: ${escHtml(pairRep.motion_pair.classification)}` : ""}
              ${pairRep?.audio?.state === "done" ? ` · Audio tracks: ${pairRep.audio.track_count_a} vs ${pairRep.audio.track_count_b}, loudness delta: ${pairRep.audio.loudness_match_db_b ?? "—"} dB` : ""}
            </div>
            ${pic?.state === "done" ? "<div>Lower blocking is generally better. Noise and sharpening can raise edge detail. Inspect matched frames before deciding.</div>" : ""}
            ${rec?.untested_pairs?.length ? `<div><strong>Untested pairs:</strong> ${rec.untested_pairs.map((p) => `#${p[0]} vs #${p[1]}`).join(", ")}</div>` : ""}
          </div>`
        : "";

      return `
        <div class="sc-analysis-toolbar">
          <div class="sc-analysis-actions">
            <button class="sc-btn sc-btn-sm sc-btn-primary" id="sc-compare" ${this.analysisBusy || noFfmpeg ? "disabled" : ""}>Compare A/B</button>
            <button class="sc-btn sc-btn-sm" id="sc-run-quick" ${this.analysisBusy || noFfmpeg ? "disabled" : ""} title="Decode start/middle/end windows on all files">Quick Check</button>
            <button class="sc-btn sc-btn-sm" id="sc-run-full" ${this.analysisBusy || noFfmpeg ? "disabled" : ""} title="Decode entire files to EOF (1 file at a time)">Verify Full</button>
            <button class="sc-btn sc-btn-sm" id="sc-run-motion" ${this.analysisBusy || noFfmpeg ? "disabled" : ""} title="Sample motion, VFR, and align A/B">Motion &amp; Sync</button>
            <button class="sc-btn sc-btn-sm" id="sc-run-audio" ${this.analysisBusy || noFfmpeg ? "disabled" : ""} title="Compare audio tracks, loudness, and bandwidth">Audio Check</button>
            <button class="sc-btn sc-btn-sm" id="sc-run-picture" ${this.analysisBusy || noFfmpeg ? "disabled" : ""} title="Inspect aligned frame at current time">Inspect Frame</button>
            <button class="sc-btn sc-btn-sm" id="sc-swap-ab" title="Swap A and B panes (negates offset)">⇄ Swap A/B</button>
            <button class="sc-btn sc-btn-sm" id="sc-sort-table" title="Sort table by resolution">${this.tableSorted ? "Order: Res" : "Sort by Res"}</button>
            <button class="sc-btn sc-btn-sm" id="sc-toggle-details">${this.showDetails ? "Hide Details" : "Details"}</button>
            <button class="sc-btn sc-btn-sm" id="sc-run-refresh" ${this.analysisBusy || noFfmpeg ? "disabled" : ""} title="Re-run integrity and selected pair checks without cached samples">↻ Recompare</button>
            ${applySyncBtn}
          </div>
          <div class="sc-analysis-status">
            ${noFfmpeg ? `<span style="color:#ffd8a8;">FFmpeg unavailable — manual playback only</span>` : ""}
            ${this.analysisStatus ? `<span>${escHtml(this.analysisStatus)}</span>` : ""}
            ${this.analysisBusy ? `<button class="sc-btn sc-btn-sm sc-btn-danger" id="sc-cancel-analysis">Cancel</button>` : ""}
          </div>
        </div>
        <div class="sc-rec-banner ${recToneClass}" aria-live="polite">
          <div class="sc-rec-text">
            <strong>${files.length > 2 ? "Whole scene · " : ""}${escHtml(summary.headline)}</strong>
            <span>${escHtml(summary.detail)}</span>
            ${pairSummary ? `<div class="sc-pair-verdict"><strong>Selected pair only · ${escHtml(pairSummary.headline)}</strong> ${escHtml(pairSummary.detail)}</div>` : ""}
            ${pairStats.length ? `<small>Selected A/B · ${escHtml(pairStats.join(" · "))}</small>` : ""}
            ${pending ? `<details><summary>Unchecked pairs (${rec.untested_pairs.length})</summary>${pending}</details>` : ""}
          </div>
          <div class="sc-rec-links">${evidenceBtns}</div>
        </div>
        <table class="sc-summary-table">
          <thead>
            <tr>
              <th>Pair</th>
              <th>File</th>
              <th>Coverage</th>
              <th>Motion</th>
              <th>Picture</th>
              <th>Audio</th>
              <th>Size</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        ${detailsHtml}
      `;
    }

    _updateAnalysisPanelInPlace() {
      const panel = this.el.querySelector("#sc-analysis-panel");
      if (!panel) return;
      panel.innerHTML = this._analysisPanelInnerHtml();
      for (const slot of this.el.querySelectorAll("[data-choice-file]")) {
        slot.innerHTML = this._preferenceBadge(slot.dataset.choiceFile);
      }
      this._bindAnalysisPanelEvents();
      this._updateLoudnessButton();
    }

    _bindAnalysisPanelEvents() {
      this.el.querySelector("#sc-compare")?.addEventListener("click", () => this._runComparison(false));
      this.el.querySelectorAll("[data-pair-a]").forEach(btn => btn.addEventListener("click", () => {
        if (this.analysisBusy) return;
        this.leftId = btn.dataset.pairA;
        this.rightId = btn.dataset.pairB;
        this.offsetB = 0;
        this.confirmDeleteSide = null;
        this._render();
      }));
      this.el.querySelector("#sc-run-quick")?.addEventListener("click", () => this._runChecks(["quick"]));
      this.el.querySelector("#sc-run-refresh")?.addEventListener("click", () => this._runComparison(true));
      this.el.querySelector("#sc-run-full")?.addEventListener("click", () => this._runFullVerification());
      this.el.querySelector("#sc-run-motion")?.addEventListener("click", () => this._runChecks(["align"]));
      this.el.querySelector("#sc-run-audio")?.addEventListener("click", () => this._runChecks(["audio"]));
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
      this.el.querySelector("#sc-sort-table")?.addEventListener("click", () => {
        this.tableSorted = !this.tableSorted;
        this._updateAnalysisPanelInPlace();
      });
      this.el.querySelector("#sc-toggle-details")?.addEventListener("click", () => {
        this.showDetails = !this.showDetails;
        this._updateAnalysisPanelInPlace();
      });
      this.el.querySelector("#sc-apply-sync")?.addEventListener("click", () => {
        const pairAlign = this._getActivePairOffset();
        if (!pairAlign) return;
        this.offsetB = Math.round(pairAlign.offset * 1000) / 1000;
        const disp = this.el.querySelector("#sc-offset-display");
        if (disp) disp.textContent = fmtOffset(this.offsetB);
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime, true);
        showToast(`Applied sync offset ${fmtOffset(this.offsetB)}`);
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
      return this._runChecks(["quick", "align", "audio"], refresh);
    }

    async _runChecks(checks, refresh = false) {
      if (this.analysisBusy || !this.sceneId || !this.leftId || !this.rightId) return;
      const token = this._loadToken;
      const ids = [String(this.leftId), String(this.rightId)];
      const current = () => !this.destroyed && token === this._loadToken;
      const labels = { quick: "Checking integrity", align: "Matching footage and measuring motion and picture", audio: "Comparing sound" };
      let offset = this.offsetB;
      this.analysisBusy = true;
      this.analysisCancelled = false;
      try {
        for (const [i, check] of checks.entries()) {
          if (!current() || this.analysisCancelled) break;
          this.analysisStatus = `${i + 1}/${checks.length} · ${labels[check]}…`;
          this._updateAnalysisPanelInPlace();
          const report = await runOp({
            mode: "analyze", scene_id: this.sceneId, check, refresh,
            ...(check === "quick" ? {} : { file_ids: ids, offset_sec: offset }),
          });
          if (!current() || this.analysisCancelled) break;
          this.analysis = report;
          if (check === "align") {
            const [a,b] = ids;
            const direct = report.pairs?.[`${a}:${b}`]?.align;
            const match = direct || report.pairs?.[`${b}:${a}`]?.align;
            if (["medium", "high"].includes(match?.confidence) && !match.drift_or_cut_detected) {
              offset = (direct ? 1 : -1) * match.offset_sec;
            }
          }
        }
      } catch (err) {
        if (current()) showToast(`Comparison failed: ${err.message}`, true);
      } finally {
        if (current()) {
          this.analysisBusy = false;
          this.analysisStatus = this.analysisCancelled ? "Comparison stopped." : "";
          this._updateAnalysisPanelInPlace();
        }
      }
    }

    async _runFullVerification() {
      if (this.analysisBusy || !this.sceneId) return;
      const token = this._loadToken;
      const files = this.scene?.files || [];
      this.analysisBusy = true;
      this.analysisCancelled = false;

      try {
        for (let i = 0; i < files.length; i++) {
          if (this.destroyed || token !== this._loadToken || this.analysisCancelled) break;
          const f = files[i];
          this.analysisStatus = `Full verify ${i + 1}/${files.length}: ${f.basename}…`;
          this._updateAnalysisPanelInPlace();

          const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          this._activeJobId = jobId;
          const rep = await runOp({
            mode: "analyze",
            scene_id: this.sceneId,
            file_ids: [String(f.id)],
            check: "full",
            refresh: false,
            job_id: jobId,
          });
          if (this.destroyed || token !== this._loadToken) return;
          this._activeJobId = null;
          if (rep && rep.cancelled) {
            this.analysisCancelled = true;
            break;
          }
          this.analysis = rep;
        }
        this.analysisStatus = this.analysisCancelled ? "Verification cancelled." : "";
      } catch (err) {
        if (!this.destroyed && token === this._loadToken) {
          showToast(`Full verification failed: ${err.message}`, true);
          this.analysisStatus = "";
        }
      } finally {
        if (!this.destroyed && token === this._loadToken) {
          this._activeJobId = null;
          this.analysisBusy = false;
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
              <span class="sc-spec-pill">A edge: ${pic.metrics_a?.edge_energy} · block: ${pic.metrics_a?.blockiness_ratio}</span>
              <span class="sc-spec-pill">B edge: ${pic.metrics_b?.edge_energy} · block: ${pic.metrics_b?.blockiness_ratio}</span>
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
                  <span data-player-position="${escHtml(fid)}">${filePosition(fid, this.leftId, this.rightId)}</span> · ${isPrimary ? "Primary" : "Secondary"}
                </span>
                ${fileSelect}
              </div>
              <div class="sc-pane-actions">
                ${
                  !isPrimary
                    ? `<button class="sc-btn sc-btn-sm" data-action="make-primary" data-side="${side}" title="Set as primary file">Make Primary</button>`
                    : ""
                }
                <button class="sc-btn sc-btn-sm sc-btn-danger" data-action="ask-delete" data-side="${side}">Delete This File</button>
              </div>
            </div>
            <div class="sc-filepath" title="${escHtml(file.path)}">${escHtml(file.path)}</div>
            <div class="sc-specs">
              <span class="sc-spec-pill">${file.width || "?"}×${file.height || "?"}</span>
              <span class="sc-spec-pill">${escHtml((file.video_codec || "?").toUpperCase())} / ${escHtml((file.audio_codec || "?").toUpperCase())}</span>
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
          </div>
        </div>
      `;
    }

    _render() {
      const files = this.scene.files;
      const leftFile = this._getFile(this.leftId) || files[0];
      const rightFile = this._getFile(this.rightId) || files[1];
      const maxDur = Math.max(leftFile.duration || 0, rightFile.duration || 0, 1);

      this.el.innerHTML = `
        ${this._headerHtml(true)}
        <div class="sc-analysis-panel" id="sc-analysis-panel" ${this.analysisExpanded ? "" : "hidden"}>
          ${this._analysisPanelInnerHtml()}
        </div>
        <div class="sc-body">
          ${this._paneHtml("left", leftFile, files)}
          ${this._paneHtml("right", rightFile, files)}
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
              <button class="sc-btn" id="sc-zoom-toggle" title="Linked video zoom">🔍 ${this.zoomLevel}x</button>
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
              <button class="sc-btn ${this.audioMode === "left" ? "sc-btn-primary" : ""}" data-audio="left">Left (A)</button>
              <button class="sc-btn ${this.audioMode === "right" ? "sc-btn-primary" : ""}" data-audio="right">Right (B)</button>
              <button class="sc-btn ${this.audioMode === "mute" ? "sc-btn-primary" : ""}" data-audio="mute">Mute</button>
              <button class="sc-btn ${this.loudnessMatch ? "sc-btn-active" : ""}" id="sc-loudness-btn" disabled title="Run Audio Check first to enable temporary loudness matching">⚖ Loudness</button>
              <span class="sc-volume-wrap" title="Synced volume for both videos">
                <span class="sc-control-label">🔊</span>
                <input type="range" class="sc-volume-slider" id="sc-volume" min="0" max="1" step="0.02" value="${this.volume}" />
                <span class="sc-volume-pct" id="sc-volume-pct">${Math.round(this.volume * 100)}%</span>
              </span>
            </div>

            <div class="sc-control-group">
              <span class="sc-control-label">B Offset:</span>
              <button class="sc-btn" data-offset="-1">-1s</button>
              <button class="sc-btn" data-offset="-0.1">-0.1s</button>
              <span class="sc-time" id="sc-offset-display" style="min-width:64px;">${fmtOffset(this.offsetB)}</span>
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
      if (this._startAutoplay) this._startAutoplay();
    }

    _bindHeaderEvents() {
      this.el.querySelector("#sc-toggle-analysis")?.addEventListener("click", (event) => {
        const panel = this.el.querySelector("#sc-analysis-panel");
        this.analysisExpanded = !this.analysisExpanded;
        panel.hidden = !this.analysisExpanded;
        event.currentTarget.setAttribute("aria-expanded", String(this.analysisExpanded));
        event.currentTarget.textContent = this.analysisExpanded ? "Hide analysis" : "Show analysis";
      });
      this.el.querySelector("#sc-tab-review")?.addEventListener("click", () => {
        if (this.viewMode === "review") return;
        this.viewMode = "review";
        if (this.reviewScenes.length > 0) {
          this.loadScene(this.reviewScenes[0].id, false);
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
          this.loadScene(this.acceptedScenes[0].id, false);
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
        delete this.acceptedMap[id];
        showToast(`Moved Scene #${id} back to To Review`);
      } else {
        this.acceptedMap[id] = {
          acceptedAt: Date.now(),
          fileFingerprint: computeSceneFilesFingerprint(this.scene?.files || []),
        };
        showToast(`Marked Scene #${id} as accepted duplicate`);
      }
      saveAcceptedMap(this.acceptedMap);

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

    _assignPane(side, fid) {
      const [target, other] = side === "left" ? ["leftId", "rightId"] : ["rightId", "leftId"];
      if (this[target] === fid) return;
      const swapping = this[other] === fid;
      if (swapping) this[other] = this[target];
      this[target] = fid;
      this.offsetB = swapping ? computeOffsetOnSwap(this.offsetB) : 0;
      this.confirmDeleteSide = null;
      this._render();
    }

    _bindPaneEvents() {
      this.el.querySelectorAll(".sc-file-select").forEach((sel) => {
        sel.addEventListener("change", (e) => {
          this._assignPane(e.target.dataset.side, e.target.value);
        });
      });

      this.el.querySelectorAll("[data-action='ask-delete']").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.confirmDeleteSide = btn.dataset.side;
          this._renderConfirmBars();
        });
      });

      this.el.querySelectorAll("[data-action='make-primary']").forEach((btn) => {
        btn.addEventListener("click", () => this._makePrimary(btn.dataset.side));
      });
    }

    _renderConfirmBars() {
      this.el.querySelectorAll(".sc-confirm-bar").forEach((b) => b.remove());
      if (!this.confirmDeleteSide) return;

      const side = this.confirmDeleteSide;
      const files = this.scene?.files || [];
      const targetId = side === "left" ? this.leftId : this.rightId;
      const file = this._getFile(targetId);
      const pane = this.el.querySelector(`.sc-pane[data-side="${side}"]`);
      const header = pane?.querySelector(".sc-pane-header");
      if (!file || !header) return;

      const isPrimary = String(files[0]?.id) === String(targetId);
      const survivors = files.filter((f) => String(f.id) !== String(targetId));
      const repFiles = this.analysis?.files || {};
      const defaultSucc = chooseDefaultSuccessor(files, targetId, repFiles);

      // Surface warnings about unverified or damaged survivors
      const warnMsgs = [];
      survivors.forEach((s) => {
        const frep = repFiles[String(s.id)];
        const integrity = frep?.full || frep?.quick;
        if (!integrity) warnMsgs.push(`Survivor "${s.basename}" has not been verified.`);
        else if (integrity.finding === "damaged") warnMsgs.push(`WARNING: Survivor "${s.basename}" is DAMAGED!`);
        else if (integrity.finding === "suspect") warnMsgs.push(`WARNING: Survivor "${s.basename}" is suspect.`);
      });

      const successorHtml = isPrimary
        ? `<label style="display:inline-flex;align-items:center;gap:6px;">
            <span>Promote to Primary:</span>
            <select class="sc-select" id="sc-successor-select">
              ${survivors
                .map(
                  (s) =>
                    `<option value="${escHtml(s.id)}" ${
                      defaultSucc && String(s.id) === String(defaultSucc.id) ? "selected" : ""
                    }>#${escHtml(s.id)} ${escHtml(s.basename)} (${s.width}x${s.height})</option>`
                )
                .join("")}
            </select>
          </label>`
        : "";

      const bar = document.createElement("div");
      bar.className = "sc-confirm-bar";
      bar.innerHTML = `
        <div class="sc-confirm-row">
          <span>Permanently delete <strong>${filePosition(targetId, this.leftId, this.rightId)} · #${escHtml(targetId)} — ${escHtml(file.basename)}</strong> (${fmtBytes(file.size)}) from disk?</span>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            <button class="sc-btn sc-btn-danger" data-action="confirm-delete" data-side="${side}">Yes, Delete</button>
            <button class="sc-btn" data-action="cancel-delete">Cancel</button>
          </div>
        </div>
        ${successorHtml ? `<div class="sc-confirm-row">${successorHtml}</div>` : ""}
        ${warnMsgs.length ? `<div class="sc-confirm-warn">${escHtml(warnMsgs.join(" "))}</div>` : ""}
      `;
      header.insertAdjacentElement("afterend", bar);

      bar.querySelector("[data-action='cancel-delete']").addEventListener("click", () => {
        this.confirmDeleteSide = null;
        this._renderConfirmBars();
      });
      bar.querySelector("[data-action='confirm-delete']").addEventListener("click", () => {
        const succSel = bar.querySelector("#sc-successor-select");
        const successorId = succSel ? succSel.value : defaultSucc ? String(defaultSucc.id) : null;
        this._deleteFile(side, successorId);
      });
    }

    _bindVideoSync() {
      const { vA, vB } = this._getVideos();
      if (!vA || !vB) return;

      const statusA = this.el.querySelector("#sc-status-left");
      const statusB = this.el.querySelector("#sc-status-right");
      const scrubber = this.el.querySelector("#sc-scrubber");
      const timeDisplay = this.el.querySelector("#sc-time-display");
      const playBtn = this.el.querySelector("#sc-play-btn");

      const updateStatus = (video, el) => {
        if (!el) return;
        if (video.error) {
          el.textContent = "Codec not playable in browser";
          el.style.color = "#ffc9c9";
          el.style.display = "block";
        } else if (video.readyState < 2) {
          el.textContent = "Buffering…";
          el.style.display = "block";
        } else {
          el.style.display = "none";
        }
      };

      const echo = {
        A: { seekTarget: null, seekAt: 0, playAt: 0, pauseAt: 0, rate: null, rateAt: 0, vol: null, volAt: 0 },
        B: { seekTarget: null, seekAt: 0, playAt: 0, pauseAt: 0, rate: null, rateAt: 0, vol: null, volAt: 0 },
      };
      const pendingSeek = { A: null, B: null };

      const clampTime = (v, t) => {
        const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
        return Math.max(0, Math.min(dur, t));
      };

      const programmaticSeek = (video, key, targetTime, force) => {
        const clamped = clampTime(video, targetTime);
        if (video.readyState < 1) {
          pendingSeek[key] = clamped;
          return;
        }
        const eps = force ? 0.001 : 0.04;
        if (Math.abs(video.currentTime - clamped) <= eps) return;
        echo[key].seekTarget = clamped;
        echo[key].seekAt = performance.now();
        video.currentTime = clamped;
      };

      const isSeekEcho = (video, key) => {
        const e = echo[key];
        if (e.seekTarget === null) return false;
        if (performance.now() - e.seekAt > 2000) {
          e.seekTarget = null;
          return false;
        }
        return Math.abs(video.currentTime - e.seekTarget) < 0.35;
      };

      vA.addEventListener("loadedmetadata", () => {
        if (pendingSeek.A !== null) {
          const t = pendingSeek.A;
          pendingSeek.A = null;
          programmaticSeek(vA, "A", t, true);
        }
      });
      vB.addEventListener("loadedmetadata", () => {
        if (pendingSeek.B !== null) {
          const t = pendingSeek.B;
          pendingSeek.B = null;
          programmaticSeek(vB, "B", t, true);
        }
      });

      const updateMasterTime = (timeA) => {
        const dur = Math.max(
          Number.isFinite(vA.duration) ? vA.duration : 0,
          Number.isFinite(vB.duration) ? vB.duration : 0,
          1
        );
        if (scrubber) {
          scrubber.max = dur;
          scrubber.value = Math.max(0, Math.min(dur, timeA));
        }
        if (timeDisplay) {
          timeDisplay.textContent = `${fmtTime(timeA)} / ${fmtTime(dur)}`;
        }
      };

      const syncSeek = (srcVideo, srcKey, dstVideo, dstKey, offset, isSeeked) => {
        if (isSeekEcho(srcVideo, srcKey)) {
          if (isSeeked) echo[srcKey].seekTarget = null;
          return;
        }
        if (srcKey === "A") updateMasterTime(srcVideo.currentTime);
        else updateMasterTime(Math.max(0, srcVideo.currentTime - this.offsetB));
        if (!this.syncLocked) return;
        programmaticSeek(dstVideo, dstKey, srcVideo.currentTime + offset, false);
      };

      const syncPlay = (srcVideo, srcKey, dstVideo, dstKey, offset) => {
        if (playBtn) playBtn.textContent = "⏸ Pause";
        const now = performance.now();
        if (now - echo[srcKey].playAt < 500) {
          echo[srcKey].playAt = 0;
          return;
        }
        if (!this.syncLocked) return;
        const target = clampTime(dstVideo, srcVideo.currentTime + offset);
        if (dstVideo.readyState >= 1 && Math.abs(dstVideo.currentTime - target) > 0.25) {
          programmaticSeek(dstVideo, dstKey, target, false);
        }
        if (dstVideo.paused) {
          echo[dstKey].playAt = performance.now();
          dstVideo.play().catch(() => {});
        }
      };

      const syncPause = (srcVideo, srcKey, dstVideo, dstKey) => {
        if (playBtn) playBtn.textContent = "▶ Play";
        const now = performance.now();
        if (now - echo[srcKey].pauseAt < 500) {
          echo[srcKey].pauseAt = 0;
          return;
        }
        if (!this.syncLocked) return;
        if (!dstVideo.paused) {
          echo[dstKey].pauseAt = performance.now();
          dstVideo.pause();
        }
      };

      const syncRate = (srcVideo, srcKey, dstVideo, dstKey) => {
        const now = performance.now();
        if (echo[srcKey].rate === srcVideo.playbackRate && now - echo[srcKey].rateAt < 500) {
          return;
        }
        this.playbackRate = srcVideo.playbackRate;
        const rateSel = this.el.querySelector("#sc-rate-select");
        if (rateSel) rateSel.value = String(srcVideo.playbackRate);
        if (!this.syncLocked) return;
        if (dstVideo.playbackRate !== srcVideo.playbackRate) {
          echo[dstKey].rate = srcVideo.playbackRate;
          echo[dstKey].rateAt = now;
          dstVideo.playbackRate = srcVideo.playbackRate;
        }
      };

      const updateVolumeUi = (vol) => {
        const slider = this.el.querySelector("#sc-volume");
        const pct = this.el.querySelector("#sc-volume-pct");
        if (slider) slider.value = String(vol);
        if (pct) pct.textContent = `${Math.round(vol * 100)}%`;
      };

      const syncVolume = (srcVideo, srcKey, dstVideo, dstKey) => {
        const now = performance.now();
        if (echo[srcKey].vol !== null && Math.abs(echo[srcKey].vol - srcVideo.volume) < 0.005 && now - echo[srcKey].volAt < 500) {
          return;
        }
        this.volume = srcVideo.volume;
        saveVolume(this.volume);
        updateVolumeUi(this.volume);
        if (Math.abs(dstVideo.volume - srcVideo.volume) >= 0.005) {
          echo[dstKey].vol = srcVideo.volume;
          echo[dstKey].volAt = now;
          dstVideo.volume = srcVideo.volume;
        }
      };

      ["loadeddata", "canplay", "waiting", "playing", "error"].forEach((ev) => {
        vA.addEventListener(ev, () => updateStatus(vA, statusA));
        vB.addEventListener(ev, () => updateStatus(vB, statusB));
      });

      vA.addEventListener("seeking", () => syncSeek(vA, "A", vB, "B", this.offsetB, false));
      vA.addEventListener("seeked", () => syncSeek(vA, "A", vB, "B", this.offsetB, true));
      vB.addEventListener("seeking", () => syncSeek(vB, "B", vA, "A", -this.offsetB, false));
      vB.addEventListener("seeked", () => syncSeek(vB, "B", vA, "A", -this.offsetB, true));

      vA.addEventListener("play", () => syncPlay(vA, "A", vB, "B", this.offsetB));
      vB.addEventListener("play", () => syncPlay(vB, "B", vA, "A", -this.offsetB));
      vA.addEventListener("pause", () => syncPause(vA, "A", vB, "B"));
      vB.addEventListener("pause", () => syncPause(vB, "B", vA, "A"));

      vA.addEventListener("ratechange", () => syncRate(vA, "A", vB, "B"));
      vB.addEventListener("ratechange", () => syncRate(vB, "B", vA, "A"));

      vA.addEventListener("volumechange", () => syncVolume(vA, "A", vB, "B"));
      vB.addEventListener("volumechange", () => syncVolume(vB, "B", vA, "A"));

      this._programmaticSetVolume = (vol) => {
        const clamped = Math.max(0, Math.min(1, vol));
        this.volume = clamped;
        saveVolume(clamped);
        updateVolumeUi(clamped);
        const now = performance.now();
        echo.A.vol = clamped;
        echo.A.volAt = now;
        echo.B.vol = clamped;
        echo.B.volAt = now;
        vA.volume = clamped;
        vB.volume = clamped;
      };

      echo.A.vol = this.volume;
      echo.A.volAt = performance.now();
      echo.B.vol = this.volume;
      echo.B.volAt = performance.now();
      vA.volume = this.volume;
      vB.volume = this.volume;

      this._programmaticSeekBoth = (targetA, force) => {
        programmaticSeek(vA, "A", targetA, force);
        if (this.syncLocked) {
          programmaticSeek(vB, "B", targetA + this.offsetB, force);
        }
        updateMasterTime(targetA);
      };

      this._programmaticTogglePlay = () => {
        if (vA.paused) {
          echo.A.playAt = performance.now();
          vA.play().catch(() => {});
          if (this.syncLocked) {
            echo.B.playAt = performance.now();
            vB.play().catch(() => {});
          }
        } else {
          echo.A.pauseAt = performance.now();
          vA.pause();
          if (this.syncLocked) {
            echo.B.pauseAt = performance.now();
            vB.pause();
          }
        }
      };

      this._startAutoplay = () => {
        vA.playbackRate = this.playbackRate;
        vB.playbackRate = this.playbackRate;
        echo.A.playAt = performance.now();
        echo.B.playAt = performance.now();
        const pA = vA.play();
        const pB = vB.play();
        if (pA && typeof pA.catch === "function") {
          pA.catch((err) => {
            if (err && err.name === "NotAllowedError") {
              this.audioMode = "mute";
              this._applyAudioMode();
              echo.A.playAt = performance.now();
              echo.B.playAt = performance.now();
              vA.play().catch(() => {});
              vB.play().catch(() => {});
            }
          });
        }
        if (pB && typeof pB.catch === "function") pB.catch(() => {});
      };

      vA.addEventListener("timeupdate", () => updateMasterTime(vA.currentTime));

      this._stopDriftTimer();
      this._driftTimer = setInterval(() => {
        if (!this.syncLocked) return;
        if (!vA.paused && !vB.paused && vA.readyState >= 2 && vB.readyState >= 2 && !vA.seeking && !vB.seeking) {
          const expectedB = clampTime(vB, vA.currentTime + this.offsetB);
          if (Math.abs(vB.currentTime - expectedB) > 0.35) {
            programmaticSeek(vB, "B", expectedB, false);
          }
        }
      }, 1000);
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
      const { vA, vB } = this._getVideos();
      if (vA) vA.muted = this.audioMode !== "left";
      if (vB) vB.muted = this.audioMode !== "right";
      this.el.querySelectorAll("[data-audio]").forEach((btn) => {
        btn.classList.toggle("sc-btn-primary", btn.dataset.audio === this.audioMode);
      });
    }

    _applyZoom() {
      const { vA, vB } = this._getVideos();
      const t = this.zoomLevel > 1 ? `scale(${this.zoomLevel})` : "";
      if (vA) vA.style.transform = t;
      if (vB) vB.style.transform = t;
      const btn = this.el.querySelector("#sc-zoom-toggle");
      if (btn) btn.textContent = `🔍 ${this.zoomLevel}x`;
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
        const { vA, vB } = this._getVideos();
        if (!vA || !vB) return;
        vA.pause();
        vB.pause();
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
        this.zoomLevel = this.zoomLevel === 1 ? 2 : this.zoomLevel === 2 ? 4 : 1;
        this._applyZoom();
      });

      this.el.querySelector("#sc-loudness-btn")?.addEventListener("click", () => {
        this.loudnessMatch = !this.loudnessMatch;
        this._updateLoudnessButton();
        this._applyLoudnessMatch();
      });

      this.el.querySelector("#sc-rate-select")?.addEventListener("change", (e) => {
        const rate = parseFloat(e.target.value);
        this.playbackRate = rate;
        const { vA, vB } = this._getVideos();
        if (vA) vA.playbackRate = rate;
        if (vB) vB.playbackRate = rate;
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

      this.el.querySelectorAll("[data-offset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const val = btn.dataset.offset;
          if (val === "reset") this.offsetB = 0;
          else this.offsetB = Math.round((this.offsetB + parseFloat(val)) * 1000) / 1000;

          const disp = this.el.querySelector("#sc-offset-display");
          if (disp) disp.textContent = fmtOffset(this.offsetB);

          const { vA } = this._getVideos();
          if (vA) this._seekBoth(vA.currentTime, true);
        });
      });
    }

    async _makePrimary(side) {
      const targetId = side === "left" ? this.leftId : this.rightId;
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

    async _deleteFile(side, successorId) {
      if (this.busy) return;
      this.busy = true;

      const files = this.scene?.files || [];
      const targetId = side === "left" ? this.leftId : this.rightId;
      const targetFile = this._getFile(targetId);

      if (!targetFile) {
        this.busy = false;
        return;
      }

      const currentIdx = this.queue.findIndex((s) => String(s.id) === String(this.sceneId));
      const nextCandidateId = currentIdx >= 0 ? this.queue[currentIdx + 1]?.id : null;
      const prevCandidateId = currentIdx > 0 ? this.queue[currentIdx - 1]?.id : null;
      const remainingOnScene = files.length - 1;

      try {
        this._releaseVideos();
        const res = await executeSafeDelete({
          sceneId: this.sceneId,
          targetId,
          successorId,
          expectedFiles: files,
          expectedFingerprints: this.fingerprints,
          gqlFn: gql,
          cleanupFn: (sid) => runOp({ mode: "cleanup", scene_id: sid }),
          fetchSceneFn: fetchScene,
          fetchFingerprintsFn: (sid) => runOp({ mode: "fingerprints", scene_id: sid }),
        });

        if (!res.ok) {
          this.confirmDeleteSide = null;
          showToast(res.error, true);
          await this.loadScene(this.sceneId, true);
          return;
        }

        this.confirmDeleteSide = null;
        showToast(`Deleted "${targetFile.basename}"`);

        if (remainingOnScene >= 2) {
          await this.loadScene(this.sceneId, true);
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
          delete this.acceptedMap[String(this.sceneId)];
          saveAcceptedMap(this.acceptedMap);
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

        await this.loadScene(pick.id, false);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, true);
        await this.loadScene(this.sceneId, false);
      } finally {
        this.busy = false;
      }
    }

    _onKeyDown(e) {
      if (e.target?.id === "sc-toggle-analysis" && e.key === " ") return;
      if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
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
        const { vA, vB } = this._getVideos();
        if (!vA || !vB) return;
        vA.pause();
        vB.pause();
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
  function SceneComparePage() {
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
