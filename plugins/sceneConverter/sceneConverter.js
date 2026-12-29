(() => {
  "use strict";
  const api = window.PluginApi;
  const React = api.React;
  const { createElement: h, useState, useEffect } = React;
  const route = "/plugins/scene-converter";
  const states = {
    queued: "Waiting",
    converting: "Converting",
    converted: "Adding to scene",
    done: "Done",
    failed: "Failed",
  };
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const percent = (x) => Math.round((x || 0) * 100) + "%";
  const bytes = (n) =>
    n >= 1e9
      ? (n / 1e9).toFixed(1) + " GB"
      : Math.max(1, Math.round(n / 1e6)) + " MB";
  const sceneLink = (id, label) =>
    h("a", { href: "/scenes/" + encodeURIComponent(id) }, label);
  const compareLink = (id) =>
    h(
      "a",
      { href: "/plugins/scene-compare?scene=" + encodeURIComponent(id) },
      "Compare",
    );

  async function op(args) {
    const response = await fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query:
          'mutation($args:Map){runPluginOperation(plugin_id:"sceneConverter",args:$args)}',
        variables: { args },
      }),
    });
    const body = await response.json();
    if (!response.ok || body.errors?.length)
      throw Error(body.errors?.[0]?.message || response.statusText);
    if (body.data.runPluginOperation == null)
      throw Error("No answer from the plugin. Check the Stash log.");
    return body.data.runPluginOperation;
  }
  function button(label, onClick, disabled = false, primary = false) {
    return h(
      "button",
      {
        type: "button",
        className: "btn btn-sm btn-" + (primary ? "primary" : "secondary"),
        onClick,
        disabled,
      },
      label,
    );
  }

  function usePolling(args, active) {
    const [report, setReport] = useState(null);
    const [error, setError] = useState("");
    const [tick, setTick] = useState(0);
    const key = JSON.stringify(args);
    useEffect(() => {
      if (!active) return;
      let alive = true,
        timer;
      async function poll() {
        let busy = true;
        try {
          const result = await op(JSON.parse(key));
          if (!alive) return;
          setReport(result);
          setError("");
          busy = result.running;
        } catch (e) {
          if (alive) setError(e.message);
        }
        if (alive) timer = setTimeout(poll, busy ? 3000 : 15000);
      }
      poll();
      return () => {
        alive = false;
        clearTimeout(timer);
      };
    }, [key, active, tick]);
    return [report, error, () => setTick((n) => n + 1)];
  }

  function Group({ g, checked, onCheck, onConvert, busy }) {
    const [shown, setShown] = useState(0);
    const name = [g.format, g.video, g.audio || "no audio"].join(" · ");
    return h(
      "article",
      { className: "scv-row" },
      h("input", {
        type: "checkbox",
        "aria-label": "Select " + name,
        checked,
        onChange: onCheck,
      }),
      h(
        "div",
        null,
        h("strong", null, name),
        h(
          "small",
          null,
          plural(g.scenes.length, "scene") +
            " · " +
            bytes(g.size) +
            " · " +
            (g.duration < 5400
              ? Math.ceil(g.duration / 60) + " min"
              : Math.round(g.duration / 3600) + " h") +
            " of video",
        ),
        h(
          "small",
          null,
          g.lossless
            ? "Repackaged without quality loss where possible, fast"
            : "Has to be re-encoded, slow",
        ),
        h(
          "details",
          { onToggle: (e) => setShown(e.target.open ? 50 : 0) },
          h("summary", null, "Show scenes"),
          ...g.scenes.slice(0, shown).map((s) =>
            h(
              "div",
              { key: s.id, className: "scv-scene" },
              sceneLink(s.id, s.title),
              h("span", null, bytes(s.size)),
              button("Convert", () => onConvert([s.id]), busy),
            ),
          ),
          shown > 0 &&
            shown < g.scenes.length &&
            button("Show more", () => setShown(shown + 50)),
        ),
      ),
    );
  }

  function Job({ j, onRetry, busy }) {
    return h(
      "article",
      { className: "scv-row" },
      h(
        "b",
        { className: "scv-" + j.state },
        states[j.state],
        j.state === "converting" && " " + percent(j.progress),
      ),
      h(
        "div",
        null,
        sceneLink(j.scene, j.title),
        j.new_size && j.state === "done"
          ? h("small", null, bytes(j.size) + " → " + bytes(j.new_size))
          : null,
        j.note && h("small", null, j.note),
      ),
      h(
        "div",
        { className: "scv-actions" },
        j.state === "done" && compareLink(j.scene),
        j.state === "failed" && button("Retry", onRetry, busy),
      ),
    );
  }

  // Stash resets the title shortly after a page change, so it is kept while the page is open.
  function useTabTitle() {
    React.useLayoutEffect(() => {
      const site = () => document.title.split(" | ").pop() || "Stash";
      const apply = () => {
        const title = "Scene Converter | " + site();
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

  function Page() {
    useTabTitle();
    const [report, error, refresh] = usePolling({ mode: "report" }, true);
    const [groups, setGroups] = useState(null);
    const [picked, setPicked] = useState(new Set());
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);

    async function attempt(action) {
      setBusy(true);
      try {
        setNotice((await action()) || "");
      } catch (e) {
        setNotice(e.message);
      }
      setBusy(false);
      refresh();
    }
    async function load() {
      setGroups((await op({ mode: "overview" })).groups);
    }
    useEffect(() => {
      attempt(load);
    }, []);
    useEffect(() => {
      if (!notice.includes(" queued.")) return;
      const timeout = setTimeout(() => setNotice(""), 8000);
      return () => clearTimeout(timeout);
    }, [notice]);

    const counts = report?.counts || {};
    const jobs = report?.jobs || [];
    const chosen = (groups || []).filter((g) => picked.has(g.key));
    const scenes = chosen.flatMap((g) => g.scenes.map((s) => s.id));
    const running = !!report?.running;
    const copyable = (groups || []).filter((g) => g.lossless);

    function convert(ids, copyOnly = false) {
      return attempt(async () => {
        const { added } = await op({
          mode: "add",
          scenes: ids,
          copy_only: copyOnly,
        });
        setPicked(new Set());
        await load();
        return added
          ? plural(added, "scene") + " queued. You can leave this page."
          : "Nothing to convert, these scenes already have a playable file.";
      });
    }
    function ask(from, copyOnly) {
      const ids = from.flatMap((g) => g.scenes.map((s) => s.id));
      const size = from.reduce((sum, g) => sum + g.size, 0);
      if (
        confirm(
          "Convert " +
            plural(ids.length, "scene") +
            (copyOnly ? " without re-encoding" : "") +
            "? Originals are kept, so this can need another " +
            bytes(size) +
            " or more of disk space.",
        )
      )
        convert(ids, copyOnly);
    }

    return h(
      "main",
      { className: "scv-main" },
      h("h2", null, "Scene Converter"),
      h(
        "p",
        null,
        "Makes a playable MP4 next to the original, adds it to the same scene and makes it the primary file. The original is never deleted.",
      ),
      h(
        "div",
        { className: "scv-actions" },
        running &&
          button(
            report.stopping ? "Stopping…" : "Stop",
            () => attempt(() => op({ mode: "stop" }).then(() => "")),
            busy || report.stopping,
          ),
        !running &&
          (counts.queued > 0 ||
            counts.converting > 0 ||
            counts.converted > 0) &&
          button(
            "Resume",
            () => attempt(() => op({ mode: "start" }).then(() => "")),
            busy,
            true,
          ),
        ...["queued", "failed", "done"].map(
          (s) =>
            counts[s] > 0 &&
            button(
              "Clear " + states[s].toLowerCase() + " (" + counts[s] + ")",
              () =>
                attempt(async () => {
                  await op({ mode: "clear", state: s });
                  await load();
                }),
              busy,
            ),
        ),
        h("span", { "aria-live": "polite" }, error || notice),
      ),
      jobs.map((j) =>
        h(Job, {
          key: j.scene,
          j,
          busy,
          onRetry: () =>
            attempt(() => op({ mode: "retry", scene: j.scene }).then(() => "")),
        }),
      ),
      h("h3", null, "Not playable in the browser"),
      h(
        "div",
        { className: "scv-actions" },
        button(
          scenes.length
            ? "Convert " + plural(scenes.length, "scene")
            : "Convert selected",
          () => ask(chosen, false),
          busy || !scenes.length,
          true,
        ),
        copyable.length > 0 &&
          button(
            "Convert all without re-encoding (" +
              copyable.reduce((sum, g) => sum + g.scenes.length, 0) +
              ")",
            () => ask(copyable, true),
            busy,
          ),
        groups?.length > 0 &&
          button(
            chosen.length === groups.length ? "Select none" : "Select all",
            () =>
              setPicked(
                new Set(
                  chosen.length === groups.length
                    ? []
                    : groups.map((g) => g.key),
                ),
              ),
            busy,
          ),
        button("Refresh", () => attempt(load), busy),
      ),
      !groups && h("p", null, "Looking through your scenes…"),
      groups &&
        !groups.length &&
        h("p", null, "Every scene has a playable file."),
      (groups || []).map((g) =>
        h(Group, {
          key: g.key,
          g,
          busy,
          checked: picked.has(g.key),
          onCheck: () => {
            const next = new Set(picked);
            if (!next.delete(g.key)) next.add(g.key);
            setPicked(next);
          },
          onConvert: convert,
        }),
      ),
    );
  }

  // One line in the File Info tab of a scene that has no playable file.
  function ScenePanel({ scene }) {
    const [report, error, refresh] = usePolling(
      { mode: "check", scene: scene.id },
      true,
    );
    const [notice, setNotice] = useState("");
    const job = report?.jobs[0];
    if (!report || (!report.unplayable && !job)) return null;
    async function convert() {
      try {
        await op(
          job?.state === "failed"
            ? { mode: "retry", scene: scene.id }
            : { mode: "add", scenes: [scene.id] },
        );
        setNotice("");
      } catch (e) {
        setNotice(e.message);
      }
      refresh();
    }
    const open = !job || job.state === "failed" || job.state === "done";
    return h(
      "div",
      { className: "scv-panel" },
      job && (job.state !== "done" || !report.unplayable)
        ? h(
            "span",
            null,
            "Scene Converter: " + states[job.state],
            job.state === "converting" && " " + percent(job.progress),
            job.note && " · " + job.note,
          )
        : h("span", null, "Browsers cannot play this file directly."),
      open &&
        report.unplayable &&
        button("Make playable copy", convert, false, true),
      job?.state === "done" && compareLink(scene.id),
      h("span", null, error || notice),
    );
  }

  api.register.route(route, Page);
  api.patch.after("SceneFileInfoPanel", (props, ...rest) =>
    h(
      React.Fragment,
      null,
      props.scene?.id &&
        h(ScenePanel, { key: props.scene.id, scene: props.scene }),
      rest.at(-1),
    ),
  );
  api.patch.before("SettingsToolsSection", (props) => {
    const Setting = api.components?.Setting;
    const link = h(
      "a",
      { href: route, className: "btn btn-primary" },
      "Scene Converter",
    );
    const entry = Setting
      ? h(Setting, {
          heading: link,
          subHeading:
            "Make playable copies of videos that browsers cannot play.",
        })
      : h("div", { className: "p-3" }, link);
    return [
      { ...props, children: h(React.Fragment, null, props.children, entry) },
    ];
  });
})();
