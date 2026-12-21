(function () {
  "use strict";

  const PLUGIN_ID = "trackSelector";
  const BAR_ID = "ts-track-selector-bar";
  const TRACK_ATTR = "data-ts-injected";

  // ---------------------------------------------------------------------------
  // GraphQL Helper
  // ---------------------------------------------------------------------------
  async function runOp(args) {
    const res = await fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        query: `mutation RunTrackSelectorOp($plugin_id: ID!, $args: Map) {
          runPluginOperation(plugin_id: $plugin_id, args: $args)
        }`,
        variables: { plugin_id: PLUGIN_ID, args },
      }),
    });
    if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
    const json = await res.json();
    if (json.errors && json.errors.length) {
      throw new Error(json.errors.map((e) => e.message).join("; "));
    }
    return json.data.runPluginOperation;
  }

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
    if (isDefaultChoice) parts.push("Default:");
    if (a.language) parts.push(a.language.toUpperCase());
    else if (a.raw_language) parts.push(a.raw_language.toUpperCase());
    else parts.push(`Track ${a.pos + 1}`);
    if (a.title) parts.push(a.title);
    const meta = [a.codec, a.channels ? `${a.channels}ch` : ""].filter(Boolean).join(" ");
    if (meta) parts.push(`[${meta}]`);
    return parts.join(" ");
  }

  // ---------------------------------------------------------------------------
  // Active Track State (cleaned up on scene navigation)
  // ---------------------------------------------------------------------------
  let activeSceneId = null;
  let injectedVjsTrack = null;
  let altAudio = null;
  let altAudioCleanup = null;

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
    if (!video) {
      showToast("Video player not found on page.", true);
      return;
    }

    const label = formatSubLabel(trackMeta);
    const srclang = trackMeta.language || "en";
    const player = getVjsPlayer(video);

    if (player && typeof player.addRemoteTextTrack === "function") {
      // Hide any existing text tracks so they don't overlap
      const tracks = player.textTracks();
      for (let i = 0; i < tracks.length; i++) {
        if (tracks[i].mode === "showing") tracks[i].mode = "disabled";
      }
      injectedVjsTrack = player.addRemoteTextTrack(
        {
          kind: "subtitles",
          src: url,
          srclang,
          label,
          default: true,
        },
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
    if (!video) {
      showToast("Video player not found on page.", true);
      return;
    }

    const audio = document.createElement("audio");
    audio.id = "ts-alt-audio";
    audio.src = url;
    audio.preload = "auto";
    audio.style.display = "none";
    document.body.appendChild(audio);
    altAudio = audio;

    // Mute original video track while alternate audio is active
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
      if (!video.paused) {
        audio.play().catch(() => {});
      }
    };

    const onPlay = () => {
      video.muted = true;
      syncPos();
      audio.play().catch(() => {});
    };

    const onPause = () => {
      audio.pause();
    };

    const onSeek = () => {
      syncPos();
    };

    const onRateChange = () => {
      audio.playbackRate = video.playbackRate || 1;
    };

    const onVolumeChange = () => {
      audio.volume = Number.isFinite(video.volume) ? video.volume : 1;
      if (!video.muted) {
        // Keep original video track muted so user doesn't hear both tracks
        video.muted = true;
      }
    };

    const onWaiting = () => {
      audio.pause();
    };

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
  }

  // ---------------------------------------------------------------------------
  // UI Injection on Scene Page
  // ---------------------------------------------------------------------------
  function removeBar() {
    clearInjectedSubtitle();
    clearAltAudio(false);
    const existing = document.getElementById(BAR_ID);
    if (existing) existing.remove();
  }

  function renderBar(sceneId, probe) {
    const existing = document.getElementById(BAR_ID);
    if (existing) existing.remove();

    const subs = probe.subtitles || [];
    const audio = probe.audio || [];
    if (subs.length === 0 && audio.length <= 1) return;

    const mountTarget =
      document.querySelector(".scene-toolbar-group") ||
      document.querySelector(".scene-toolbar") ||
      document.querySelector(".scene-tabs .nav-tabs");
    if (!mountTarget) return;

    const bar = document.createElement("div");
    bar.id = BAR_ID;
    bar.className = "ts-bar";

    const statusEl = document.createElement("span");
    statusEl.className = "ts-status";

    // Subtitle selector
    if (subs.length > 0) {
      const group = document.createElement("div");
      group.className = "ts-group";

      const lbl = document.createElement("span");
      lbl.className = "ts-label";
      lbl.textContent = "CC:";

      const sel = document.createElement("select");
      sel.className = "ts-select";
      sel.title = "Select embedded subtitle track";

      const offOpt = document.createElement("option");
      offOpt.value = "";
      offOpt.textContent = "Off";
      sel.appendChild(offOpt);

      subs.forEach((s) => {
        const opt = document.createElement("option");
        opt.value = String(s.index);
        opt.textContent = formatSubLabel(s);
        if (!s.supported) opt.disabled = true;
        sel.appendChild(opt);
      });

      sel.addEventListener("change", async () => {
        const val = sel.value;
        if (!val) {
          clearInjectedSubtitle();
          statusEl.textContent = "";
          return;
        }
        const meta = subs.find((s) => String(s.index) === val);
        sel.disabled = true;
        statusEl.textContent = "Loading subtitles…";
        try {
          const out = await runOp({ mode: "subtitle", scene_id: sceneId, stream_index: Number(val) });
          if (getSceneIdFromUrl() !== sceneId) return;
          applySubtitle(out.url, meta);
          statusEl.textContent = "";
        } catch (err) {
          showToast(`Subtitle load failed: ${err.message}`, true);
          sel.value = "";
          statusEl.textContent = "";
        } finally {
          sel.disabled = false;
        }
      });

      group.appendChild(lbl);
      group.appendChild(sel);
      bar.appendChild(group);
    }

    // Audio selector (only if > 1 audio stream)
    if (audio.length > 1) {
      const group = document.createElement("div");
      group.className = "ts-group";

      const lbl = document.createElement("span");
      lbl.className = "ts-label";
      lbl.textContent = "Audio:";

      const sel = document.createElement("select");
      sel.className = "ts-select";
      sel.title = "Select embedded audio track";

      // Identify which track is the video's default track (first marked default, or index 0)
      const defaultIdx = audio.findIndex((a) => a.is_default);
      const defPos = defaultIdx >= 0 ? defaultIdx : 0;

      audio.forEach((a, i) => {
        const opt = document.createElement("option");
        opt.value = i === defPos ? "default" : String(a.index);
        opt.textContent = formatAudioLabel(a, i === defPos);
        if (i === defPos) opt.selected = true;
        sel.appendChild(opt);
      });

      sel.addEventListener("change", async () => {
        const val = sel.value;
        if (val === "default") {
          clearAltAudio(true);
          statusEl.textContent = "";
          return;
        }
        sel.disabled = true;
        statusEl.textContent = "Preparing audio track…";
        try {
          const out = await runOp({ mode: "audio", scene_id: sceneId, stream_index: Number(val) });
          if (getSceneIdFromUrl() !== sceneId) return;
          attachAltAudio(out.url);
          statusEl.textContent = "";
        } catch (err) {
          showToast(`Audio track failed: ${err.message}`, true);
          sel.value = "default";
          clearAltAudio(true);
          statusEl.textContent = "";
        } finally {
          sel.disabled = false;
        }
      });

      group.appendChild(lbl);
      group.appendChild(sel);
      bar.appendChild(group);
    }

    bar.appendChild(statusEl);
    mountTarget.appendChild(bar);
  }

  async function checkPage() {
    const sceneId = getSceneIdFromUrl();
    if (!sceneId) {
      activeSceneId = null;
      removeBar();
      return;
    }
    if (sceneId === activeSceneId && document.getElementById(BAR_ID)) return;

    activeSceneId = sceneId;
    removeBar();

    try {
      const probe = await runOp({ mode: "probe", scene_id: sceneId });
      if (getSceneIdFromUrl() !== sceneId) return;
      if (!probe || ((probe.subtitles || []).length === 0 && (probe.audio || []).length <= 1)) {
        return;
      }
      setTimeout(() => {
        if (getSceneIdFromUrl() === sceneId) {
          renderBar(sceneId, probe);
        }
      }, 300);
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
