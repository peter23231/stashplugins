(function () {
  "use strict";

  const PluginApi = window.PluginApi;
  if (!PluginApi) return;

  const React = PluginApi.React;
  const PLUGIN_ID = "sceneCompare";
  const ROUTE_PATH = "/plugins/scene-compare";
  const BUTTON_ID = "sc-compare-trigger-btn";
  const ACCEPTED_STORAGE_KEY = "stash_scene_compare_accepted_v1";
  const VOLUME_STORAGE_KEY = "stash_scene_compare_volume_v1";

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
            }
          }
        }
      }`
    );
    return data.findScenes;
  }

  // ---------------------------------------------------------------------------
  // Formatters & Utilities
  // ---------------------------------------------------------------------------
  function fmtBytes(bytes) {
    if (!bytes && bytes !== 0) return "—";
    const units = ["B", "KB", "MB", "GB", "TB"];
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

  function escHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg, isError) {
    const existing = document.querySelector(".sc-toast");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.className = `sc-toast${isError ? " sc-toast-error" : ""}`;
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3500);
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
  // Compare Page View Controller (mounted inside native Stash route)
  // ---------------------------------------------------------------------------
  class CompareView {
    constructor(containerEl) {
      this.el = containerEl;
      this.sceneId = null;
      this.scene = null;
      this.streams = {};
      this.audioInfo = {};
      this.allScenes = [];
      this.acceptedMap = loadAcceptedMap();
      this.viewMode = "review"; // 'review' | 'accepted'
      this.leftId = null;
      this.rightId = null;
      this.offsetB = 0;
      this.syncLocked = true;
      this.audioMode = "left";
      this.volume = loadSavedVolume();
      this.playbackRate = 1;
      this.confirmDeleteSide = null;
      this.busy = false;
      this.destroyed = false;

      this._driftTimer = null;
      this._programmaticSeekBoth = null;
      this._programmaticTogglePlay = null;
      this._programmaticSetVolume = null;
      this._onKeyDown = this._onKeyDown.bind(this);
      this._onBeforeUnload = this._onBeforeUnload.bind(this);

      document.addEventListener("keydown", this._onKeyDown);
      window.addEventListener("beforeunload", this._onBeforeUnload);

      this.init();
    }

    get reviewScenes() {
      return this.allScenes.filter((s) => !this.acceptedMap[String(s.id)]);
    }

    get acceptedScenes() {
      return this.allScenes.filter((s) => Boolean(this.acceptedMap[String(s.id)]));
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
          if (this.acceptedMap[String(requestedId)]) {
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
      const prevSceneId = this.sceneId;
      this.sceneId = String(sceneId);
      setQuerySceneId(this.sceneId);

      this.confirmDeleteSide = null;
      this.offsetB = 0;
      this._stopDriftTimer();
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
        if (this.destroyed) return;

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

        const files = scene.files || [];
        if (files.length < 2) {
          this._renderDone(`Scene #${this.sceneId} now has only ${files.length} file.`);
          return;
        }

        this.leftId = String(files[0].id);
        this.rightId = String(files[1].id);
        this._render();
      } catch (err) {
        if (!this.destroyed) {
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
    }

    _getAdjacentScene(delta) {
      if (!this.queue.length) return null;
      const idx = this.queue.findIndex((s) => String(s.id) === String(this.sceneId));
      if (idx === -1) return this.queue[0] || null;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= this.queue.length) return null;
      return this.queue[nextIdx];
    }

    _headerHtml() {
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
            : `<button class="sc-btn sc-btn-accept" id="sc-toggle-accept" title="Mark this multi-file scene as an accepted duplicate and hide it from To Review">✓ Accept Duplicate</button>`
          : "";

      return `
        <div class="sc-header">
          <div class="sc-header-left">
            ${tabsHtml}
            <span class="sc-title" title="${escHtml(title)}">${escHtml(title)}</span>
            ${queueHtml}
          </div>
          <div class="sc-header-right">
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
          } remaining.</div>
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

    _paneHtml(side, file, otherFile, allFiles) {
      const isPrimary = String(file.id) === String(allFiles[0]?.id);
      const pixels = (file.width || 0) * (file.height || 0);
      const otherPixels = (otherFile?.width || 0) * (otherFile?.height || 0);

      const betterRes = pixels > otherPixels;
      const brVal = (b) => (!b ? 0 : b >= 1_000_000 ? Math.round(b / 10_000) : Math.round(b / 1000));
      const betterBr = brVal(file.bit_rate) > brVal(otherFile?.bit_rate) && fmtBitrate(file.bit_rate) !== fmtBitrate(otherFile?.bit_rate);
      const betterFps =
        Math.round((file.frame_rate || 0) * 10) > Math.round((otherFile?.frame_rate || 0) * 10);
      const aInfo = this.audioInfo[String(file.id)] || {};
      const otherAInfo = otherFile ? this.audioInfo[String(otherFile.id)] || {} : {};
      const betterAudioBr =
        brVal(aInfo.bit_rate) > brVal(otherAInfo.bit_rate) &&
        fmtBitrate(aInfo.bit_rate) !== fmtBitrate(otherAInfo.bit_rate);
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
                      String(f.id) === String(file.id) ? "selected" : ""
                    }>${i === 0 ? "[Primary] " : ""}${escHtml(f.basename)} (${f.width}x${f.height})</option>`
                )
                .join("")}
            </select>`
          : `<span class="sc-filename" title="${escHtml(file.basename)}">${escHtml(file.basename)}</span>`;

      const streamUrl = this.streams[String(file.id)] || "";

      return `
        <div class="sc-pane" data-side="${side}">
          <div class="sc-pane-header">
            <div class="sc-pane-top-row">
              <div class="sc-pane-label">
                <span class="sc-badge ${isPrimary ? "sc-badge-primary" : "sc-badge-secondary"}">
                  ${side === "left" ? "A · " : "B · "}${isPrimary ? "Primary" : "Secondary"}
                </span>
                ${fileSelect}
              </div>
              <div class="sc-pane-actions">
                ${
                  !isPrimary
                    ? `<button class="sc-btn" data-action="make-primary" data-side="${side}" title="Set as primary file">Make Primary</button>`
                    : ""
                }
                <button class="sc-btn sc-btn-danger" data-action="ask-delete" data-side="${side}">Delete This File</button>
              </div>
            </div>
            <div class="sc-filepath" title="${escHtml(file.path)}">${escHtml(file.path)}</div>
            <div class="sc-specs">
              <span class="sc-spec-pill ${betterRes ? "sc-spec-better" : ""}">${file.width || "?"}×${file.height || "?"}</span>
              <span class="sc-spec-pill">${escHtml((file.video_codec || "?").toUpperCase())} / ${escHtml((file.audio_codec || "?").toUpperCase())}</span>
              <span class="sc-spec-pill ${betterBr ? "sc-spec-better" : ""}">${fmtBitrate(file.bit_rate)}</span>
              ${audioLabel ? `<span class="sc-spec-pill ${betterAudioBr ? "sc-spec-better" : ""}" title="Audio bitrate">${escHtml(audioLabel)}</span>` : ""}
              <span class="sc-spec-pill">${fmtBytes(file.size)}</span>
              <span class="sc-spec-pill">${fmtTime(file.duration)}</span>
              <span class="sc-spec-pill ${betterFps ? "sc-spec-better" : ""}">${file.frame_rate ? file.frame_rate.toFixed(1) + " fps" : "—"}</span>
            </div>
          </div>
          <div class="sc-video-wrap">
            ${
              streamUrl
                ? `<video id="sc-video-${side}" class="sc-video" src="${escHtml(streamUrl)}" controls playsinline preload="auto"></video>`
                : `<div class="sc-center-msg">File missing on disk</div>`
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
        ${this._headerHtml()}
        <div class="sc-body">
          ${this._paneHtml("left", leftFile, rightFile, files)}
          ${this._paneHtml("right", rightFile, leftFile, files)}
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
              <span class="sc-time" id="sc-offset-display" style="min-width:56px;">${this.offsetB >= 0 ? "+" : ""}${this.offsetB.toFixed(1)}s</span>
              <button class="sc-btn" data-offset="0.1">+0.1s</button>
              <button class="sc-btn" data-offset="1">+1s</button>
              <button class="sc-btn" data-offset="reset">Reset</button>
            </div>
          </div>
        </div>
      `;

      this._bindHeaderEvents();
      this._bindPaneEvents();
      this._bindVideoSync();
      this._bindControlEvents();
      this._applyAudioMode();
      if (this._startAutoplay) this._startAutoplay();
    }

    _bindHeaderEvents() {
      this.el.querySelector("#sc-tab-review")?.addEventListener("click", () => {
        if (this.viewMode === "review") return;
        this.viewMode = "review";
        if (this.reviewScenes.length > 0) {
          this.loadScene(this.reviewScenes[0].id, false);
        } else {
          this._stopDriftTimer();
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
        this.acceptedMap[id] = { acceptedAt: Date.now() };
        showToast(`Marked Scene #${id} as accepted duplicate`);
      }
      saveAcceptedMap(this.acceptedMap);

      const updatedQueue = this.queue;
      if (!updatedQueue.length) {
        this._stopDriftTimer();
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

    _bindPaneEvents() {
      this.el.querySelectorAll(".sc-file-select").forEach((sel) => {
        sel.addEventListener("change", (e) => {
          const side = e.target.dataset.side;
          if (side === "left") this.leftId = e.target.value;
          else this.rightId = e.target.value;
          this._render();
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
      const file = this._getFile(side === "left" ? this.leftId : this.rightId);
      const pane = this.el.querySelector(`.sc-pane[data-side="${side}"]`);
      const header = pane?.querySelector(".sc-pane-header");
      if (!file || !header) return;

      const bar = document.createElement("div");
      bar.className = "sc-confirm-bar";
      bar.innerHTML = `
        <span>Permanently delete <strong>${escHtml(file.basename)}</strong> (${fmtBytes(file.size)}) from disk?</span>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button class="sc-btn sc-btn-danger" data-action="confirm-delete" data-side="${side}">Yes, Delete</button>
          <button class="sc-btn" data-action="cancel-delete">Cancel</button>
        </div>
      `;
      header.insertAdjacentElement("afterend", bar);

      bar.querySelector("[data-action='cancel-delete']").addEventListener("click", () => {
        this.confirmDeleteSide = null;
        this._renderConfirmBars();
      });
      bar.querySelector("[data-action='confirm-delete']").addEventListener("click", () => {
        this._deleteFile(side);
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

      // Per-video echo suppression so native controls on EITHER video never drop user input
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
          programmaticSeek(vA, "A", t);
        }
      });
      vB.addEventListener("loadedmetadata", () => {
        if (pendingSeek.B !== null) {
          const t = pendingSeek.B;
          pendingSeek.B = null;
          programmaticSeek(vB, "B", t);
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
        programmaticSeek(dstVideo, dstKey, srcVideo.currentTime + offset);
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
          programmaticSeek(dstVideo, dstKey, target);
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
        if (pB && typeof pB.catch === "function") {
          pB.catch(() => {});
        }
      };

      vA.addEventListener("timeupdate", () => updateMasterTime(vA.currentTime));

      this._stopDriftTimer();
      this._driftTimer = setInterval(() => {
        if (!this.syncLocked) return;
        if (!vA.paused && !vB.paused && vA.readyState >= 2 && vB.readyState >= 2 && !vA.seeking && !vB.seeking) {
          const expectedB = clampTime(vB, vA.currentTime + this.offsetB);
          if (Math.abs(vB.currentTime - expectedB) > 0.35) {
            programmaticSeek(vB, "B", expectedB);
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

    _bindControlEvents() {
      const scrubber = this.el.querySelector("#sc-scrubber");
      scrubber?.addEventListener("input", (e) => {
        this._seekBoth(parseFloat(e.target.value));
      });

      this.el.querySelector("#sc-play-btn")?.addEventListener("click", () => this._togglePlay());
      this.el.querySelector("#sc-jump-back")?.addEventListener("click", () => {
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime - 10);
      });
      this.el.querySelector("#sc-jump-fwd")?.addEventListener("click", () => {
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime + 10);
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
          else this.offsetB = Math.round((this.offsetB + parseFloat(val)) * 10) / 10;

          const disp = this.el.querySelector("#sc-offset-display");
          if (disp) disp.textContent = `${this.offsetB >= 0 ? "+" : ""}${this.offsetB.toFixed(1)}s`;

          const { vA } = this._getVideos();
          if (vA) this._seekBoth(vA.currentTime);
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

    async _deleteFile(side) {
      if (this.busy) return;
      this.busy = true;

      const files = this.scene?.files || [];
      const targetId = side === "left" ? this.leftId : this.rightId;
      const targetFile = this._getFile(targetId);
      const otherFile = files.find((f) => String(f.id) !== String(targetId));

      if (!targetFile || !otherFile) {
        this.busy = false;
        return;
      }

      const currentIdx = this.queue.findIndex((s) => String(s.id) === String(this.sceneId));
      const nextCandidateId = currentIdx >= 0 ? this.queue[currentIdx + 1]?.id : null;
      const prevCandidateId = currentIdx > 0 ? this.queue[currentIdx - 1]?.id : null;
      const remainingOnScene = files.length - 1;

      try {
        this._releaseVideos();
        await runOp({ mode: "cleanup", scene_id: this.sceneId }).catch(() => {});

        const isPrimary = String(files[0].id) === String(targetId);
        if (isPrimary) {
          await gql(
            `mutation PromoteBeforeDelete($id: ID!, $primary: ID!) {
              sceneUpdate(input: { id: $id, primary_file_id: $primary }) { id }
            }`,
            { id: this.sceneId, primary: String(otherFile.id) }
          );
        }

        await gql(
          `mutation DeleteComparedFile($ids: [ID!]!) {
            deleteFiles(ids: $ids)
          }`,
          { ids: [String(targetId)] }
        );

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
      if (e.target && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.key === " ") {
        e.preventDefault();
        this._togglePlay();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime - 5);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        const { vA } = this._getVideos();
        if (vA) this._seekBoth(vA.currentTime + 5);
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
      this._stopDriftTimer();
      document.removeEventListener("keydown", this._onKeyDown);
      window.removeEventListener("beforeunload", this._onBeforeUnload);
      this._releaseVideos();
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
  // 2. Settings -> Tools Entry (right alongside Scene Duplicate Checker)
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
  // 3. Optional shortcut button on multi-file Scene pages (navigates cleanly)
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
