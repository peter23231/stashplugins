(() => {
  "use strict";
  const api = window.PluginApi;
  const { createElement: h, useState, useEffect } = api.React;
  const route = "/plugins/scene-health";
  const statuses = ["corrupted", "suspicious", "unchecked", "healthy"];
  const modes = {
    quick: "Headers and MP4 boundaries",
    smart: "Headers, zero-filled tail and sampled playback",
    deep: "Continuous video and audio decode",
  };

  async function gql(query, variables = {}) {
    const response = await fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json();
    if (!response.ok || body.errors?.length)
      throw Error(body.errors?.[0]?.message || response.statusText);
    return body.data;
  }
  async function op(args, plugin = "sceneHealth") {
    const data = await gql(
      "mutation($id:ID!,$args:Map){runPluginOperation(plugin_id:$id,args:$args)}",
      { id: plugin, args },
    );
    if (data.runPluginOperation == null)
      throw Error("No response from " + plugin);
    return data.runPluginOperation;
  }
  function button(label, onClick, disabled = false, title = "") {
    return h(
      "button",
      {
        type: "button",
        className: "btn btn-secondary btn-sm",
        onClick,
        disabled,
        title,
      },
      label,
    );
  }
  function clock(seconds) {
    return [
      Math.floor(seconds / 3600),
      Math.floor(seconds / 60) % 60,
      Math.floor(seconds) % 60,
    ]
      .map((n) => String(n).padStart(2, "0"))
      .join(":");
  }
  async function tagScene(scene) {
    const data = await gql(
      '{findTags(tag_filter:{name:{value:"Corrupted",modifier:EQUALS}}){tags{id name}}}',
    );
    const tag =
      data.findTags.tags.find((t) => t.name.toLowerCase() === "corrupted") ||
      (await gql('mutation{tagCreate(input:{name:"Corrupted"}){id}}'))
        .tagCreate;
    await gql(
      "mutation($input:BulkSceneUpdateInput!){bulkSceneUpdate(input:$input){id}}",
      { input: { ids: [scene], tag_ids: { mode: "ADD", ids: [tag.id] } } },
    );
  }
  function Playback({ r, scene }) {
    const p = r.playback;
    if (!p)
      return r.status === "corrupted" || r.status === "suspicious"
        ? h("small", null, "Playback unrated · run Deep with v0.0.6")
        : null;
    const messages = {
      continuous: "Output continued through the fault",
      complete: "Full decode completed with a warning",
      resumed: "Playback resumed",
      seek: "Later footage decoded after seeking",
      end: "Warning near the end of the check",
      short: "Playback ended early",
      none: "No recovery observed",
      recurring: "Playback problems recur",
      inconclusive: "Recovery check inconclusive",
    };
    const delay =
      p.continuous != null && r.at != null
        ? Math.round(p.continuous - r.at)
        : 0;
    const samples = p.samples || [];
    const good = samples.filter((x) => x.ok).length;
    function jump(t, label) {
      return r.scene
        ? h(
            "a",
            {
              href: scene + "?t=" + Math.floor(t),
              title: "Open default scene file",
            },
            label,
          )
        : label;
    }
    return h(
      "div",
      { className: "sh-recovery" },
      h(
        "strong",
        { className: "sh-" + p.impact },
        p.impact === "unknown" ? "Unrated" : p.impact + " impact",
      ),
      " · ",
      messages[p.outcome] || "Review manually",
      p.continuous != null &&
        p.outcome !== "continuous" &&
        h(
          "div",
          null,
          "Output resumed near ",
          jump(p.continuous, clock(p.continuous)),
          delay > 0 ? " · about " + delay + " s after the issue" : null,
        ),
      p.outcome === "seek" &&
        p.seek != null &&
        h("div", null, "First successful seek · ", jump(p.seek, clock(p.seek))),
      samples.length > 0 &&
        h(
          "details",
          null,
          h(
            "summary",
            null,
            good +
              " / " +
              samples.length +
              " later samples with sustained output",
          ),
          ...samples.map((x) =>
            h(
              "div",
              { key: x.at },
              jump(x.at, clock(x.at)),
              x.ok
                ? x.errors
                  ? " · Output with warnings"
                  : " · Passed"
                : " · Incomplete output",
            ),
          ),
        ),
    );
  }

  function Row({ r }) {
    const [links, setLinks] = useState(null);
    const [tag, setTag] = useState("Tag Corrupted");
    const [error, setError] = useState("");
    const scene = "/scenes/" + encodeURIComponent(r.scene);
    async function matches() {
      setLinks("Checking StashNet…");
      try {
        const result = await op(
          {
            mode: "duplicates",
            item: { type: "scene", id: r.scene },
            against: ["scene"],
          },
          "stashnet",
        );
        if (result.problem || !Array.isArray(result.copies))
          throw Error(
            result.problem || "Update StashNet to use duplicate lookup",
          );
        const items = [
          ["Copy", result.copies],
          ["Longer scene", result.cut_of],
          ["Clip", result.cuts],
        ].flatMap(([name, list]) =>
          (list || [])
            .filter((x) => x.type === "scene" && String(x.id) !== r.scene)
            .map((x) =>
              h(
                "a",
                {
                  key: name + x.id,
                  href: "/scenes/" + encodeURIComponent(x.id),
                },
                name + " #" + x.id,
              ),
            ),
        );
        setLinks(items.length ? items : "No indexed matches");
      } catch (e) {
        setLinks("StashNet · " + e.message);
      }
    }
    async function apply() {
      if (
        !confirm(
          "Add the Corrupted tag to the entire scene #" +
            r.scene +
            "? This applies to all its files.",
        )
      )
        return;
      setError("");
      setTag("Saving…");
      try {
        await tagScene(r.scene);
        setTag("Tagged");
      } catch (e) {
        setError(e.message);
        setTag("Tag Corrupted");
      }
    }
    const at = r.at != null && r.duration > 0;
    return h(
      "article",
      { className: "sh-row" },
      h(
        "div",
        null,
        h("b", { className: "sh-" + r.status }, r.status),
        h(
          "small",
          null,
          r.level || "Pending",
          r.checked ? " · " + new Date(r.checked * 1000).toLocaleString() : "",
        ),
      ),
      h(
        "div",
        null,
        h("strong", null, r.path.split("/").pop()),
        h("small", null, r.path),
        at &&
          h(
            "div",
            null,
            (r.level === "smart" ? "Failed sample near " : "Issue near ") +
              clock(r.at) +
              " / " +
              clock(r.duration) +
              " · " +
              Math.round((100 * r.at) / r.duration) +
              "% into file",
          ),
        h(Playback, { r, scene }),
        r.playback
          ? h(
              "details",
              null,
              h("summary", null, "Technical details"),
              h("div", { className: "sh-detail" }, r.detail),
            )
          : h("div", { className: "sh-detail" }, r.detail),
      ),
      h(
        "div",
        { className: "sh-actions" },
        r.scene
          ? h(
              api.React.Fragment,
              null,
              h(
                "a",
                {
                  href:
                    scene +
                    (at ? "?t=" + Math.max(0, Math.floor(r.at) - 10) : ""),
                  title: "Opens the scene’s default file",
                },
                at ? "Play near issue" : "Scene #" + r.scene,
              ),
              h(
                "a",
                {
                  href:
                    "/plugins/scene-compare?scene=" +
                    encodeURIComponent(r.scene),
                },
                "SceneCompare",
              ),
              r.status !== "healthy" && button("Find copies", matches),
              r.status === "corrupted" &&
                button(tag, apply, tag !== "Tag Corrupted"),
              links,
              error,
            )
          : "Outside Stash",
      ),
    );
  }

  function Dashboard() {
    const [status, setStatus] = useState("");
    const [search, setSearch] = useState("");
    const [offset, setOffset] = useState(0);
    const [desktop, setDesktop] = useState("");
    const [scope, setScope] = useState("resume");
    const force = !status && scope === "all";
    const [report, setReport] = useState(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
      if (!notice.startsWith("Submitted job")) return;
      const timeout = setTimeout(() => setNotice(""), 8000);
      return () => clearTimeout(timeout);
    }, [notice]);
    useEffect(() => {
      let active = true,
        timer;
      async function poll() {
        try {
          const result = await op({
            mode: "report",
            search,
            status,
            offset,
            desktop,
          });
          if (!active) return;
          setReport({ ...result, desktop });
          setError("");
          if (result.info.running) setNotice("");
          if (offset && offset >= result.total) setOffset(0);
        } catch (e) {
          if (active) setError(e.message);
        }
        if (active) timer = setTimeout(poll, 4000);
      }
      timer = setTimeout(poll, 200);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }, [search, status, offset, refresh, desktop]);
    async function start(mode) {
      if (
        (force ||
          (status &&
            ((mode === "quick" && levels.smart) ||
              (mode !== "deep" && levels.deep)))) &&
        !confirm(
          "Replace cached results, including deeper checks, for " +
            (status || "all files") +
            " with a new " +
            mode +
            " scan?",
        )
      )
        return;
      setNotice("Submitting…");
      try {
        const result = await gql(
          'mutation($a:Map){runPluginTask(plugin_id:"sceneHealth",description:"Scene Health",args_map:$a)}',
          {
            a: status
              ? { mode: "category", level: mode, category: status, desktop }
              : { mode, force, desktop, flagged: scope === "flagged" },
          },
        );
        setNotice(
          "Submitted job #" + result.runPluginTask + " · see Stash tasks",
        );
        setScope("resume");
        setRefresh((v) => v + 1);
      } catch (e) {
        setNotice(e.message);
      }
    }
    const {
      info = {},
      counts = {},
      impacts = {},
      rows = [],
      total = 0,
    } = report || {};
    const levels = report?.levels?.[status] || {};
    const ready = report?.desktop === desktop && !error;
    const count = Object.values(levels).reduce((sum, n) => sum + n, 0);
    const name = status
      ? status[0].toUpperCase() + status.slice(1)
      : "All files";
    const desktops = info.desktops || [];
    const selected = info.running ? info.desktop || "" : desktop;
    const offline = selected && !desktops.some((d) => d.root === selected);
    return h(
      "main",
      { className: "sh-main" },
      h("h2", null, "Scene Health"),
      h(
        "p",
        null,
        "Quick checks headers. Smart samples playback and checks the tail. Deep decodes every audio and video stream.",
      ),
      h("strong", null, "Choose a category to scan"),
      h(
        "div",
        { className: "sh-cards" },
        ...["", ...statuses].map((s) =>
          h(
            "button",
            {
              key: s,
              className: "sh-" + s,
              "aria-pressed": s === status,
              onClick: () => {
                setStatus(s);
                setScope("resume");
                setOffset(0);
              },
            },
            s || "All files",
            h(
              "strong",
              null,
              s
                ? counts[s] || 0
                : Object.values(counts).reduce((a, b) => a + b, 0),
            ),
          ),
        ),
      ),
      h(
        "div",
        { className: "sh-impact-options" },
        h("strong", null, "Playback impact"),
        ...["severe", "degraded", "minor"].map((key) =>
          h(
            "button",
            {
              key,
              type: "button",
              className: "sh-" + key,
              "aria-pressed": status === key,
              onClick: () => {
                setStatus(key);
                setScope("resume");
                setOffset(0);
              },
            },
            key + " · " + (impacts[key] || 0),
          ),
        ),
        h(
          "small",
          null,
          "Ratings cover flagged files only. A successful seek can skip damaged footage.",
        ),
      ),
      h(
        "div",
        { className: "sh-scope", "aria-live": "polite" },
        h("strong", null, "Scan target · " + name),
        status
          ? " · " +
              (ready
                ? count + " file" + (count === 1 ? "" : "s")
                : "Checking count…") +
              (desktop ? " under " + desktop : "") +
              " · Includes cached results across all pages."
          : " · " +
              (scope === "flagged"
                ? "Corrupted and suspicious only"
                : force
                  ? "Recheck every file"
                  : "Resume and check new files"),
      ),
      h(
        "div",
        { className: "sh-actions" },
        h(
          "label",
          null,
          "Run on ",
          h(
            "select",
            {
              className: "sh-target",
              value: selected,
              disabled: !!info.running,
              onChange: (e) => setDesktop(e.target.value),
            },
            h("option", { value: "" }, "Stash server"),
            ...desktops.map((d) =>
              h(
                "option",
                { key: d.root, value: d.root },
                "Desktop · " + d.root + (d.gpu ? " · GPU auto" : " · CPU"),
              ),
            ),
            offline &&
              h("option", { value: selected }, "Disconnected · " + selected),
          ),
        ),
        ...Object.entries(modes).map(([mode, title]) =>
          button(
            mode[0].toUpperCase() +
              mode.slice(1) +
              " scan" +
              (status ? " · " + name + (ready ? " (" + count + ")" : "") : ""),
            () => start(mode),
            !!info.running ||
              !!offline ||
              !ready ||
              (!!status && !count) ||
              notice === "Submitting…",
            title,
          ),
        ),
        info.running
          ? button("Stop", () =>
              op({ mode: "stop" }).catch((e) => setNotice(e.message)),
            )
          : status
            ? null
            : h(
                "label",
                null,
                "Scan scope ",
                h(
                  "select",
                  {
                    className: "sh-target",
                    value: scope,
                    onChange: (e) => setScope(e.target.value),
                  },
                  h("option", { value: "resume" }, "Resume / scan new files"),
                  h("option", { value: "flagged" }, "Recheck flagged only"),
                  h("option", { value: "all" }, "Recheck all files"),
                ),
              ),
      ),
      h(
        "p",
        { "aria-live": "polite" },
        error || notice || info.message || "Run Smart scan to get started.",
        info.category ? " · " + info.category : "",
        info.total > 0
          ? " · " + info.done + " / " + info.total + " processed"
          : "",
        info.desktop ? " · " + info.active + " active" : "",
        info.outside ? " · " + info.outside + " outside mount" : "",
        info.cached ? " · " + info.cached + " cached" : "",
      ),
      h(
        "small",
        null,
        selected
          ? "Desktop scans only files under " + selected + "."
          : desktops.length
            ? "Desktop available. Choose a mount to offload scanning."
            : "No desktop connected. Start worker.py on your PC to scan there.",
      ),
      !status &&
        scope === "flagged" &&
        h(
          "small",
          null,
          "Choose Deep to rate playback recovery for all corrupted and suspicious files. Deeper results are preserved.",
        ),
      !info.running &&
        counts.unchecked > 0 &&
        h(
          "p",
          { className: "sh-suspicious" },
          counts.unchecked +
            " files still need checks. Select Unchecked for reasons. Run the same scan again to retry without rechecking cached files.",
        ),
      info.running &&
        h("progress", {
          max: info.total || 1,
          value: info.total ? info.done : undefined,
        }),
      h(
        "div",
        { className: "sh-actions" },
        h("input", {
          type: "search",
          placeholder: "Search results only · does not change scan",
          value: search,
          onChange: (e) => {
            setOffset(0);
            setSearch(e.target.value);
          },
        }),
        total
          ? offset + 1 + "–" + Math.min(offset + 50, total) + " of " + total
          : "No files",
        button("Previous", () => setOffset(offset - 50), !offset),
        button("Next", () => setOffset(offset + 50), offset + 50 >= total),
      ),
      h(
        "small",
        null,
        "Healthy means the selected check passed. Times are estimates. Playback opens the scene’s default file.",
      ),
      ...rows.map((r) => h(Row, { key: r.path + "|" + r.scene, r })),
    );
  }
  api.register.route(route, Dashboard);
  api.patch.before("SettingsToolsSection", (props) => {
    const Setting = api.components?.Setting;
    const link = h(
      "a",
      { href: route, className: "btn btn-primary" },
      "Scene Health",
    );
    const entry = Setting
      ? h(Setting, { heading: link })
      : h("div", { className: "p-3" }, link);
    return [
      {
        ...props,
        children: h(api.React.Fragment, null, props.children, entry),
      },
    ];
  });
})();
