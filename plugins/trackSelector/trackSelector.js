(function () {
  "use strict";

  const PLUGIN_ID = "trackSelector";
  const WRAPPER_CLASS = "ts-vjs-btn";
  const TRACK_ATTR = "data-ts-injected";
  const STORAGE_KEY = "stash_track_selector_prefs_v1";
  const MAX_SAVED_PREFS = 500;

  const SVG_CC =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1z"/></svg>';

  const SVG_AUDIO =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h3v-8H5v-1a7 7 0 0 1 14 0v1h-3v8h3a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z"/></svg>';

  // ---------------------------------------------------------------------------
  // GraphQL Helpers & Plugin Settings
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
      `mutation RunTrackSelectorOp($plugin_id: ID!, $args: Map) {
        runPluginOperation(plugin_id: $plugin_id, args: $args)
      }`,
      { plugin_id: PLUGIN_ID, args }
    );
    return data.runPluginOperation;
  }

  let cachedSettings = null;
  let settingsFetchedAt = 0;

  async function getPluginSettings() {
    const now = Date.now();
    if (cachedSettings && now - settingsFetchedAt < 60_000) {
      return cachedSettings;
    }
    const defaults = { preferredLanguage: "en", autoSubtitles: true };
    try {
      const data = await gql(`query GetTrackSelectorConfig { configuration { plugins } }`);
      const cfg = data?.configuration?.plugins?.[PLUGIN_ID] || {};
      const prefLang =
        typeof cfg.preferredLanguage === "string" && cfg.preferredLanguage.trim()
          ? cfg.preferredLanguage.trim().toLowerCase().slice(0, 2)
          : "en";
      const autoSub = cfg.autoSubtitles === undefined ? true : Boolean(cfg.autoSubtitles);
      cachedSettings = { preferredLanguage: prefLang, autoSubtitles: autoSub };
      settingsFetchedAt = now;
      return cachedSettings;
    } catch {
      return defaults;
    }
  }

  // ---------------------------------------------------------------------------
  // Per-File Preference Storage (localStorage)
  // ---------------------------------------------------------------------------
  function loadAllPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  function getSavedPref(fileId) {
    if (!fileId) return null;
    const all = loadAllPrefs();
    return all[String(fileId)] || null;
  }

  function savePref(fileId, patch) {
    if (!fileId) return;
    try {
      const all = loadAllPrefs();
      const key = String(fileId);
      all[key] = Object.assign({}, all[key] || {}, patch, { updatedAt: Date.now() });

      // Trim oldest entries if over cap
      const keys = Object.keys(all);
      if (keys.length > MAX_SAVED_PREFS) {
        keys
          .sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0))
          .slice(0, keys.length - MAX_SAVED_PREFS)
          .forEach((k) => delete all[k]);
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
    } catch {
      // ignore storage quota errors
    }
  }

  // ---------------------------------------------------------------------------
  // DOM & Player Helpers
  // ---------------------------------------------------------------------------
  function showToast(msg, isError) {
    const prev = document.querySelector(".ts-toast");
    if (prev) prev.remove();
    const el = document.createElement("div");
    el.className = `ts-toast${isError ? " ts-toast-error" : ""}`;
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function getSceneIdFromUrl() {
    const m = window.location.pathname.match(/^\/scenes\/(\d+)/);
    return m ? m[1] : null;
  }

  function getVideoEl() {
    return document.querySelector(".video-js video, #VideoJsPlayer video, video");
  }

  function getVjsPlayer(videoEl) {
    if (!videoEl) return null;
    const container = videoEl.closest(".video-js");
    if (container && container.player) return container.player;
    if (window.videojs && container && container.id) {
      try {
        return window.videojs.getPlayer(container.id) || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function waitForControlBar(sceneId, timeoutMs) {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        if (getSceneIdFromUrl() !== sceneId) return resolve(null);
        const bar = document.querySelector(".video-js .vjs-control-bar");
        if (bar) return resolve(bar);
        if (Date.now() - start >= timeoutMs) return resolve(null);
        setTimeout(check, 200);
      };
      check();
    });
  }

  function formatSubLabel(s) {
    const parts = [];
    if (s.language) parts.push(s.language.toUpperCase());
    else if (s.raw_language) parts.push(s.raw_language.toUpperCase());
    else parts.push(`Track ${s.pos + 1}`);
    if (s.title) parts.push(s.title);
    if (s.is_forced) parts.push("[Forced]");
    if (!s.supported) parts.push(`(${s.codec} - unsupported)`);
    else if (s.codec) parts.push(`[${s.codec}]`);
    return parts.join(" · ");
  }

  function formatAudioLabel(a, isDefaultChoice) {
    const parts = [];
    if (a.language) parts.push(a.language.toUpperCase());
    else if (a.raw_language) parts.push(a.raw_language.toUpperCase());
    else parts.push(`Track ${a.pos + 1}`);
    if (a.title) parts.push(a.title);
    const meta = [a.codec, a.channels ? `${a.channels}ch` : ""].filter(Boolean).join(" ");
    if (meta) parts.push(`[${meta}]`);
    if (isDefaultChoice) parts.push("(Default)");
    return parts.join(" ");
  }

  function shortLang(track) {
    if (!track) return "";
    if (track.language) return track.language.toUpperCase();
    if (track.raw_language) return track.raw_language.slice(0, 3).toUpperCase();
    return `#${track.pos + 1}`;
  }

  // ---------------------------------------------------------------------------
  // Active Track State
  // ---------------------------------------------------------------------------
  let activeSceneId = null;
  let injectedVjsTrack = null;
  let altAudio = null;
  let altAudioCleanup = null;
  let docClickHandler = null;

  function closeAllMenus() {
    document.querySelectorAll(`.${WRAPPER_CLASS}.ts-open`).forEach((el) => el.classList.remove("ts-open"));
  }

  function clearInjectedSubtitle() {
    const video = getVideoEl();
    const player = getVjsPlayer(video);

    if (player && injectedVjsTrack) {
      try {
        player.removeRemoteTextTrack(injectedVjsTrack);
      } catch {
        // ignore
      }
    }
    injectedVjsTrack = null;

    if (video) {
      video.querySelectorAll(`track[${TRACK_ATTR}]`).forEach((t) => t.remove());
      if (video.textTracks) {
        for (let i = 0; i < video.textTracks.length; i++) {
          if (video.textTracks[i].mode === "showing") {
            video.textTracks[i].mode = "disabled";
          }
        }
      }
    }
  }

  function applySubtitle(url, trackMeta) {
    clearInjectedSubtitle();
    const video = getVideoEl();
    if (!video) return false;

    const label = formatSubLabel(trackMeta);
    const srclang = trackMeta.language || "en";
    const player = getVjsPlayer(video);

    if (player && typeof player.addRemoteTextTrack === "function") {
      const tracks = player.textTracks();
      for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === "showing") tracks[i].mode = "disabled";
      }
      injectedVjsTrack = player.addRemoteTextTrack(
        { kind: "subtitles", src: url, srclang, label, default: true },
        false
      );
      if (injectedVjsTrack && injectedVjsTrack.track) {
        injectedVjsTrack.track.mode = "showing";
      }
    } else {
      const trackEl = document.createElement("track");
      trackEl.setAttribute(TRACK_ATTR, "1");
      trackEl.kind = "subtitles";
      trackEl.label = label;
      trackEl.srclang = srclang;
      trackEl.src = url;
      trackEl.default = true;
      video.appendChild(trackEl);
      if (trackEl.track) {
        trackEl.track.mode = "showing";
      }
    }
    return true;
  }

  function clearAltAudio(restoreVideoUnmute) {
    if (altAudioCleanup) {
      altAudioCleanup();
      altAudioCleanup = null;
    }
    if (altAudio) {
      altAudio.pause();
      altAudio.removeAttribute("src");
      altAudio.load();
      altAudio.remove();
      altAudio = null;
    }
    if (restoreVideoUnmute) {
      const video = getVideoEl();
      if (video) video.muted = false;
    }
  }

  function attachAltAudio(url) {
    clearAltAudio(false);
    const video = getVideoEl();
    if (!video) return false;

    const audio = document.createElement("audio");
    audio.id = "ts-alt-audio";
    audio.src = url;
    audio.preload = "auto";
    audio.style.display = "none";
    document.body.appendChild(audio);
    altAudio = audio;

    video.muted = true;
    audio.volume = Number.isFinite(video.volume) ? video.volume : 1;
    audio.playbackRate = video.playbackRate || 1;

    const syncPos = () => {
      if (audio.readyState >= 1 && Number.isFinite(video.currentTime)) {
        if (Math.abs(audio.currentTime - video.currentTime) > 0.08) {
          audio.currentTime = video.currentTime;
        }
      }
    };

    const onLoadedMetadata = () => {
      audio.currentTime = video.currentTime || 0;
      audio.playbackRate = video.playbackRate || 1;
      if (!video.paused) audio.play().catch(() => {});
    };

    const onPlay = () => {
      video.muted = true;
      syncPos();
      audio.play().catch(() => {});
    };

    const onPause = () => audio.pause();
    const onSeek = () => syncPos();
    const onRateChange = () => {
      audio.playbackRate = video.playbackRate || 1;
    };
    const onVolumeChange = () => {
      audio.volume = Number.isFinite(video.volume) ? video.volume : 1;
      if (!video.muted) video.muted = true;
    };
    const onWaiting = () => audio.pause();
    const onPlaying = () => {
      video.muted = true;
      syncPos();
      audio.play().catch(() => {});
    };

    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("seeking", onSeek);
    video.addEventListener("seeked", onSeek);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("volumechange", onVolumeChange);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("playing", onPlaying);

    const driftTimer = setInterval(() => {
      if (!video.paused && !audio.paused && audio.readyState >= 2 && !video.seeking) {
        if (Math.abs(audio.currentTime - video.currentTime) > 0.25) {
          audio.currentTime = video.currentTime;
        }
      }
    }, 500);

    altAudioCleanup = () => {
      clearInterval(driftTimer);
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("seeking", onSeek);
      video.removeEventListener("seeked", onSeek);
      video.removeEventListener("ratechange", onRateChange);
      video.removeEventListener("volumechange", onVolumeChange);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("playing", onPlaying);
    };
    return true;
  }

  // ---------------------------------------------------------------------------
  // Control Bar UI Construction
  // ---------------------------------------------------------------------------
  function cleanupUI() {
    clearInjectedSubtitle();
    clearAltAudio(false);
    document.querySelectorAll(`.${WRAPPER_CLASS}, .ts-fallback-bar`).forEach((el) => el.remove());
    if (docClickHandler) {
      document.removeEventListener("click", docClickHandler);
      docClickHandler = null;
    }
  }

  function createMenuButton({ id, title, iconSvg, initialBadge, menuTitle, items, onSelect }) {
    const wrap = document.createElement("div");
    wrap.id = id;
    wrap.className = `${WRAPPER_CLASS} vjs-control`;

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "ts-vjs-trigger";
    trigger.title = title;
    trigger.innerHTML = `<span class="ts-vjs-icon">${iconSvg}</span><span class="ts-vjs-badge">${initialBadge}</span>`;

    const menu = document.createElement("div");
    menu.className = "ts-vjs-menu";

    const header = document.createElement("div");
    header.className = "ts-vjs-menu-header";
    header.textContent = menuTitle;
    menu.appendChild(header);

    const itemEls = [];
    items.forEach((item) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ts-vjs-menu-item";
      btn.dataset.value = item.value;
      if (item.disabled) btn.disabled = true;
      btn.innerHTML = `<span class="ts-vjs-check"></span><span class="ts-vjs-item-text"></span>`;
      btn.querySelector(".ts-vjs-item-text").textContent = item.label;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        wrap.classList.remove("ts-open");
        onSelect(item.value, true);
      });
      menu.appendChild(btn);
      itemEls.push(btn);
    });

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const wasOpen = wrap.classList.contains("ts-open");
      closeAllMenus();
      if (!wasOpen) wrap.classList.add("ts-open");
    });

    wrap.appendChild(trigger);
    wrap.appendChild(menu);

    const setSelected = (val, badgeText, active) => {
      const badgeEl = trigger.querySelector(".ts-vjs-badge");
      if (badgeEl) badgeEl.textContent = badgeText;
      wrap.classList.toggle("ts-active", Boolean(active));
      itemEls.forEach((btn) => {
        const isSel = btn.dataset.value === String(val);
        btn.classList.toggle("ts-selected", isSel);
        btn.querySelector(".ts-vjs-check").textContent = isSel ? "✓" : "";
      });
    };

    const setLoading = (loading) => {
      wrap.classList.toggle("ts-loading", Boolean(loading));
      const badgeEl = trigger.querySelector(".ts-vjs-badge");
      if (badgeEl && loading) badgeEl.textContent = "…";
    };

    return { wrap, setSelected, setLoading };
  }

  async function mountControls(sceneId, probe, settings) {
    cleanupUI();

    const subs = probe.subtitles || [];
    const audio = probe.audio || [];
    if (subs.length === 0 && audio.length <= 1) return;

    const controlBar = await waitForControlBar(sceneId, 5000);
    if (getSceneIdFromUrl() !== sceneId) return;

    const fileId = probe.file_id;
    const saved = getSavedPref(fileId);
    const defaultAudioIdx = audio.findIndex((a) => a.is_default);
    const defAudioPos = defaultAudioIdx >= 0 ? defaultAudioIdx : 0;
    const defaultAudioTrack = audio[defAudioPos] || null;

    let selectedAudioVal = "default";
    let selectedSubVal = "";

    let audioCtrl = null;
    let subCtrl = null;

    const selectAudio = async (val, persist) => {
      if (!audioCtrl) return;
      if (val === "default") {
        clearAltAudio(true);
        selectedAudioVal = "default";
        audioCtrl.setSelected("default", shortLang(defaultAudioTrack) || "A1", false);
        if (persist) savePref(fileId, { audio: "default" });
        return;
      }

      const meta = audio.find((a) => String(a.index) === String(val));
      if (!meta) return;

      audioCtrl.setLoading(true);
      try {
        const out = await runOp({ mode: "audio", scene_id: sceneId, stream_index: Number(val) });
        if (getSceneIdFromUrl() !== sceneId) return;
        attachAltAudio(out.url);
        selectedAudioVal = String(val);
        audioCtrl.setSelected(selectedAudioVal, shortLang(meta), true);
        if (persist) savePref(fileId, { audio: selectedAudioVal });
      } catch (err) {
        showToast(`Audio track failed: ${err.message}`, true);
        clearAltAudio(true);
        selectedAudioVal = "default";
        audioCtrl.setSelected("default", shortLang(defaultAudioTrack) || "A1", false);
      } finally {
        audioCtrl.setLoading(false);
      }
    };

    const selectSubtitle = async (val, persist) => {
      if (!subCtrl) return;
      if (!val) {
        clearInjectedSubtitle();
        selectedSubVal = "";
        subCtrl.setSelected("", "OFF", false);
        if (persist) savePref(fileId, { subtitle: "" });
        return;
      }

      const meta = subs.find((s) => String(s.index) === String(val) && s.supported);
      if (!meta) return;

      subCtrl.setLoading(true);
      try {
        const out = await runOp({ mode: "subtitle", scene_id: sceneId, stream_index: Number(val) });
        if (getSceneIdFromUrl() !== sceneId) return;
        applySubtitle(out.url, meta);
        selectedSubVal = String(val);
        subCtrl.setSelected(selectedSubVal, shortLang(meta), true);
        if (persist) savePref(fileId, { subtitle: selectedSubVal });
      } catch (err) {
        showToast(`Subtitle load failed: ${err.message}`, true);
        clearInjectedSubtitle();
        selectedSubVal = "";
        subCtrl.setSelected("", "OFF", false);
      } finally {
        subCtrl.setLoading(false);
      }
    };

    const nodesToInsert = [];

    if (audio.length > 1) {
      const items = audio.map((a, i) => ({
        value: i === defAudioPos ? "default" : String(a.index),
        label: formatAudioLabel(a, i === defAudioPos),
      }));
      audioCtrl = createMenuButton({
        id: "ts-audio-btn",
        title: "Select embedded audio track",
        iconSvg: SVG_AUDIO,
        initialBadge: shortLang(defaultAudioTrack) || "A1",
        menuTitle: "Audio Track",
        items,
        onSelect: selectAudio,
      });
      audioCtrl.setSelected("default", shortLang(defaultAudioTrack) || "A1", false);
      nodesToInsert.push(audioCtrl.wrap);
    }

    if (subs.length > 0) {
      const items = [{ value: "", label: "Off" }].concat(
        subs.map((s) => ({
          value: String(s.index),
          label: formatSubLabel(s),
          disabled: !s.supported,
        }))
      );
      subCtrl = createMenuButton({
        id: "ts-sub-btn",
        title: "Select embedded subtitle track",
        iconSvg: SVG_CC,
        initialBadge: "OFF",
        menuTitle: "Subtitles",
        items,
        onSelect: selectSubtitle,
      });
      subCtrl.setSelected("", "OFF", false);
      nodesToInsert.push(subCtrl.wrap);
    }

    if (controlBar) {
      const anchor =
        controlBar.querySelector(".vjs-picture-in-picture-control") ||
        controlBar.querySelector(".vjs-fullscreen-control");
      nodesToInsert.forEach((node) => {
        if (anchor) controlBar.insertBefore(node, anchor);
        else controlBar.appendChild(node);
      });
    } else {
      const toolbar =
        document.querySelector(".scene-toolbar-group") ||
        document.querySelector(".scene-toolbar") ||
        document.querySelector(".scene-tabs .nav-tabs");
      if (!toolbar) return;
      const fallback = document.createElement("div");
      fallback.className = "ts-fallback-bar";
      nodesToInsert.forEach((n) => fallback.appendChild(n));
      toolbar.appendChild(fallback);
    }

    docClickHandler = () => closeAllMenus();
    document.addEventListener("click", docClickHandler);

    // 1. Restore saved audio preference (if any)
    let effectiveAudioTrack = defaultAudioTrack;
    if (saved && saved.audio && saved.audio !== "default" && audioCtrl) {
      const matchAudio = audio.find((a) => String(a.index) === String(saved.audio));
      if (matchAudio) {
        effectiveAudioTrack = matchAudio;
        selectAudio(saved.audio, false);
      }
    }

    // 2. Restore saved subtitle preference, OR auto-enable preferred language for foreign audio
    if (subCtrl) {
      const hasSavedSub = saved && Object.prototype.hasOwnProperty.call(saved, "subtitle");
      if (hasSavedSub) {
        if (saved.subtitle) {
          const matchSub = subs.find((s) => String(s.index) === String(saved.subtitle) && s.supported);
          if (matchSub) selectSubtitle(saved.subtitle, false);
        }
      } else if (settings.autoSubtitles) {
        const prefLang = settings.preferredLanguage || "en";
        const audioLang = effectiveAudioTrack?.language || "";
        // Only auto-enable if audio language is determined and differs from preferred language
        if (audioLang && audioLang !== prefLang) {
          const matchingSubs = subs.filter((s) => s.supported && s.language === prefLang);
          if (matchingSubs.length > 0) {
            // Prefer non-forced full subtitle track over forced
            const best =
              matchingSubs.find((s) => !s.is_forced && s.is_default) ||
              matchingSubs.find((s) => !s.is_forced) ||
              matchingSubs[0];
            selectSubtitle(String(best.index), false);
          }
        }
      }
    }
  }

  async function checkPage() {
    const sceneId = getSceneIdFromUrl();
    if (!sceneId) {
      activeSceneId = null;
      cleanupUI();
      return;
    }
    if (sceneId === activeSceneId && document.querySelector(`.${WRAPPER_CLASS}`)) return;

    activeSceneId = sceneId;
    cleanupUI();

    try {
      const [probe, settings] = await Promise.all([
        runOp({ mode: "probe", scene_id: sceneId }),
        getPluginSettings(),
      ]);
      if (getSceneIdFromUrl() !== sceneId) return;
      if (!probe || ((probe.subtitles || []).length === 0 && (probe.audio || []).length <= 1)) {
        return;
      }
      await mountControls(sceneId, probe, settings);
    } catch {
      // ignore transient errors during navigation
    }
  }

  if (window.PluginApi?.Event) {
    window.PluginApi.Event.addEventListener("stash:location", () => setTimeout(checkPage, 150));
  }

  let lastHref = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      checkPage();
    }
  }, 500);

  checkPage();
})();
