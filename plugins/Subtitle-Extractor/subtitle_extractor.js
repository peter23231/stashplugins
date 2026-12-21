(function () {
  "use strict";

  const PLUGIN_ID = "subtitle_extractor";
  const BUTTON_ID = "se-extract-subs-btn";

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

  function showToast(msg, isError) {
    const prev = document.getElementById("se-toast");
    if (prev) prev.remove();
    const el = document.createElement("div");
    el.id = "se-toast";
    el.textContent = msg;
    Object.assign(el.style, {
      position: "fixed",
      top: "68px",
      left: "50%",
      transform: "translateX(-50%)",
      zIndex: "10001",
      padding: "8px 16px",
      borderRadius: "6px",
      background: isError ? "#c92a2a" : "#2b8a3e",
      color: "#fff",
      fontSize: "13px",
      fontWeight: "500",
      boxShadow: "0 4px 16px rgba(0,0,0,0.45)",
    });
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  function getSceneIdFromUrl() {
    const m = window.location.pathname.match(/^\/scenes\/(\d+)/);
    return m ? m[1] : null;
  }

  function removeButton() {
    const el = document.getElementById(BUTTON_ID);
    if (el) el.remove();
  }

  function injectButton(sceneId) {
    if (document.getElementById(BUTTON_ID)) return;
    const mountTarget =
      document.querySelector(".scene-toolbar-group") ||
      document.querySelector(".scene-toolbar") ||
      document.querySelector(".scene-tabs .nav-tabs");
    if (!mountTarget) return;

    const btn = document.createElement("button");
    btn.id = BUTTON_ID;
    btn.type = "button";
    btn.textContent = "CC Extract Subtitles";
    btn.title = "Extract embedded subtitles to sidecar .srt files";
    Object.assign(btn.style, {
      display: "inline-flex",
      alignItems: "center",
      gap: "5px",
      padding: "5px 10px",
      marginLeft: "8px",
      borderRadius: "4px",
      border: "1px solid #373d52",
      background: "#232736",
      color: "#e9ecef",
      fontSize: "12px",
      fontWeight: "600",
      cursor: "pointer",
      verticalAlign: "middle",
    });

    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = "Extracting…";
      try {
        const data = await gql(
          `mutation ExtractSceneSubtitles($plugin_id: ID!, $args: Map) {
            runPluginOperation(plugin_id: $plugin_id, args: $args)
          }`,
          {
            plugin_id: PLUGIN_ID,
            args: { mode: "extractScene", scene_id: String(sceneId) },
          }
        );
        const out = data.runPluginOperation || {};
        const hasExtracted = Array.isArray(out.extracted) && out.extracted.length > 0;
        const hasErrors = Array.isArray(out.errors) && out.errors.length > 0 && !hasExtracted;
        showToast(out.message || "Done", hasErrors);
        if (hasExtracted) {
          setTimeout(() => window.location.reload(), 1200);
        }
      } catch (err) {
        showToast(`Subtitle extraction failed: ${err.message}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = "CC Extract Subtitles";
      }
    });

    mountTarget.appendChild(btn);
  }

  function checkPage() {
    const sceneId = getSceneIdFromUrl();
    if (!sceneId) {
      removeButton();
      return;
    }
    setTimeout(() => {
      if (getSceneIdFromUrl() === sceneId) {
        injectButton(sceneId);
      }
    }, 300);
  }

  if (window.PluginApi?.Event) {
    window.PluginApi.Event.addEventListener("stash:location", () => setTimeout(checkPage, 150));
  }

  let lastHref = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      removeButton();
      checkPage();
    }
  }, 500);

  checkPage();
})();
