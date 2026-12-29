(() => {
  "use strict";
  const api = window.PluginApi;
  const { createElement: h, useState, useEffect } = api.React;
  const route = "/plugins/scene-health";
  const verdicts = {
    broken: "Broken",
    glitchy: "Glitchy",
    unchecked: "Not checked",
    fine: "Fine",
  };
  const modes = {
    quick: "Quick · headers only",
    smart: "Smart · reads the whole file, same as Scan",
    deep: "Deep · decodes every frame, slow",
  };
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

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
  function clock(seconds) {
    const s = Math.floor(seconds);
    const two = (n) => String(n).padStart(2, "0");
    return s < 3600
      ? Math.floor(s / 60) + ":" + two(s % 60)
      : Math.floor(s / 3600) +
          ":" +
          two(Math.floor(s / 60) % 60) +
          ":" +
          two(s % 60);
  }
  function amount(seconds) {
    return seconds < 120
      ? Math.max(1, Math.round(seconds)) + " s"
      : Math.round(seconds / 60) + " min";
  }
  function summary(r) {
    const d = r.damage;
    if (r.status === "broken" && !d)
      return r.level === "quick" ? "The end is missing" : "Does not play";
    if (r.status === "glitchy" && !d) return "The headers have errors";
    if (!d) return "";
    const [start, end] = d.spans[0];
    if (d.count === 1 && r.duration && end >= r.duration - 1 && d.lost > 2)
      return "The last " + amount(d.lost) + " are lost, from " + clock(start);
    if (d.count === 1 && d.lost <= 1) return "Brief glitch at " + clock(start);
    return (
      "About " +
      amount(d.lost) +
      " damaged" +
      (d.count > 1 ? " in " + d.count + " places" : "") +
      ", from " +
      clock(start)
    );
  }
  async function tagScenes(ids) {
    const data = await gql(
      '{findTags(tag_filter:{name:{value:"Corrupted",modifier:EQUALS}}){tags{id name}}}',
    );
    const tag =
      data.findTags.tags.find((t) => t.name.toLowerCase() === "corrupted") ||
      (await gql('mutation{tagCreate(input:{name:"Corrupted"}){id}}'))
        .tagCreate;
    await gql(
      "mutation($input:BulkSceneUpdateInput!){bulkSceneUpdate(input:$input){id}}",
      { input: { ids, tag_ids: { mode: "ADD", ids: [tag.id] } } },
    );
  }

  function Row({ r, checked, onCheck, onIgnore }) {
    const [links, setLinks] = useState(null);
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
    const bad = r.status === "broken" || r.status === "glitchy";
    const spans = r.damage?.spans || [];
    const name = r.path.split("/").pop();
    const jump = (t, label) =>
      r.scene
        ? h(
            "a",
            {
              href: scene + "?t=" + Math.max(0, Math.floor(t) - 10),
              title: "Opens the scene’s default file 10 seconds earlier",
            },
            label,
          )
        : label;
    return h(
      "article",
      { className: "sh-row" },
      h("input", {
        type: "checkbox",
        "aria-label": "Select " + name,
        checked,
        onChange: onCheck,
      }),
      h(
        "div",
        null,
        h("b", { className: "sh-" + r.status }, verdicts[r.status]),
        r.checked
          ? h(
              "small",
              null,
              r.level + " · " + new Date(r.checked * 1000).toLocaleDateString(),
            )
          : null,
      ),
      h(
        "div",
        null,
        h("strong", null, name),
        h("small", null, r.path),
        bad && h("div", { className: "sh-summary" }, summary(r)),
        r.good &&
          h(
            "div",
            { className: "sh-fine" },
            "This scene has another file that is fine · " +
              r.good.split("/").pop(),
          ),
        r.stuck &&
          h(
            "div",
            null,
            "Skipped after 3 failed tries. Use Advanced → Not checked to retry.",
          ),
        bad
          ? h(
              "details",
              null,
              h("summary", null, "Details"),
              ...spans.map(([a, b]) =>
                h("div", { key: a }, jump(a, clock(a) + " to " + clock(b))),
              ),
              r.damage?.count > spans.length &&
                h("div", null, r.damage.count - spans.length + " more places"),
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
              spans.length
                ? jump(spans[0][0], "Play near damage")
                : h("a", { href: scene }, "Open scene"),
              h(
                "a",
                {
                  href:
                    "/plugins/scene-compare?scene=" +
                    encodeURIComponent(r.scene),
                },
                "SceneCompare",
              ),
              bad && button("Find copies", matches),
              links,
            )
          : "Outside Stash",
        (bad || r.ignored) &&
          button(r.ignored ? "Stop ignoring" : "Reviewed, ignore", onIgnore),
      ),
    );
  }

  // Stash resets the title shortly after a page change, so it is kept while the page is open.
  function useTabTitle() {
    api.React.useLayoutEffect(() => {
      const site = () => document.title.split(" | ").pop() || "Stash";
      const apply = () => {
        const title = "Scene Health | " + site();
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

  function Dashboard() {
    useTabTitle();
    const [status, setStatus] = useState("");
    const [search, setSearch] = useState("");
    const [offset, setOffset] = useState(0);
    const [desktop, setDesktop] = useState("");
    const [level, setLevel] = useState("deep");
    const [scope, setScope] = useState("flagged");
    const [picked, setPicked] = useState(new Map());
    const [report, setReport] = useState(null);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const [refresh, setRefresh] = useState(0);
    useEffect(() => {
      if (!notice.startsWith("Scan queued")) return;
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

    const { info = {}, counts = {}, rows = [], total = 0 } = report || {};
    const levels = report?.levels || {};
    const inScope = (s) =>
      Object.values(levels[s] || {}).reduce((sum, n) => sum + n, 0);
    const desktops = info.desktops || [];
    const selected = info.running ? info.desktop || "" : desktop;
    const offline = selected && !desktops.some((d) => d.root === selected);
    const blocked =
      !!info.running ||
      !!offline ||
      busy ||
      !!error ||
      report?.desktop !== desktop;
    const scenes = [...new Set([...picked.values()].filter(Boolean))];

    function show(next) {
      setStatus(next);
      setOffset(0);
      setPicked(new Map());
    }
    async function attempt(action) {
      setBusy(true);
      try {
        setNotice((await action()) || "");
        setRefresh((v) => v + 1);
      } catch (e) {
        setNotice(e.message);
      }
      setBusy(false);
    }
    function start(args) {
      return attempt(async () => {
        await gql(
          'mutation($a:Map){runPluginTask(plugin_id:"sceneHealth",description:"Scene Health",args_map:$a)}',
          { a: { ...args, desktop } },
        );
        return "Scan queued. You can leave this page.";
      });
    }
    function advanced() {
      const category = scope in verdicts || scope === "ignored";
      const known = levels[scope] || {};
      const deeper =
        category &&
        ((level === "quick" && known.smart) ||
          (level !== "deep" && known.deep));
      if (
        (scope === "all" || deeper) &&
        !confirm(
          "Replace existing results, including deeper checks, with a new " +
            level +
            " scan?",
        )
      )
        return;
      start(
        category
          ? { mode: "category", level, category: scope }
          : {
              mode: level,
              force: scope === "all",
              flagged: scope === "flagged",
            },
      );
    }
    function ignore(paths, value) {
      return attempt(async () => {
        await op({ mode: "ignore", paths, value });
        setPicked(new Map());
      });
    }
    function tag() {
      if (
        !confirm(
          "Add the Corrupted tag to " +
            plural(scenes.length, "scene") +
            "? A tag covers all files of a scene.",
        )
      )
        return;
      attempt(async () => {
        await tagScenes(scenes);
        setPicked(new Map());
        return "Tagged " + plural(scenes.length, "scene");
      });
    }
    function pick(files) {
      setPicked(new Map(files.map((f) => [f.path, f.scene])));
    }

    return h(
      "main",
      { className: "sh-main" },
      h("h2", null, "Scene Health"),
      h(
        "p",
        null,
        "Finds videos that are damaged or cut off. Scan reads every new or changed file from start to end.",
      ),
      h(
        "div",
        { className: "sh-actions" },
        info.running
          ? button("Stop", () =>
              op({ mode: "stop" }).catch((e) => setNotice(e.message)),
            )
          : button(
              "Scan",
              () => start({ mode: "smart", force: false, flagged: false }),
              blocked,
              true,
            ),
        (desktops.length > 0 || offline) &&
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
                  "Desktop · " + d.root + (d.gpu ? " · GPU for Deep" : ""),
                ),
              ),
              offline &&
                h("option", { value: selected }, "Disconnected · " + selected),
            ),
          ),
        h(
          "span",
          { "aria-live": "polite" },
          error || notice || info.message || "Nothing scanned yet.",
          info.category
            ? " · " + (verdicts[info.category] || info.category)
            : "",
          info.total > 0 ? " · " + info.done + " / " + info.total : "",
          info.outside ? " · " + info.outside + " outside the mount" : "",
        ),
      ),
      info.running &&
        h("progress", {
          max: info.total || 1,
          value: info.total ? info.done : undefined,
        }),
      info.outdated &&
        h(
          "p",
          { className: "sh-glitchy" },
          "A desktop worker with a different version tried to connect. Copy this plugin’s folder to it and restart worker.py.",
        ),
      h(
        "details",
        { className: "sh-advanced" },
        h("summary", null, "Advanced"),
        h(
          "div",
          { className: "sh-actions" },
          h(
            "label",
            null,
            "Check ",
            h(
              "select",
              {
                className: "sh-target",
                value: scope,
                onChange: (e) => setScope(e.target.value),
              },
              h("option", { value: "resume" }, "New and changed files"),
              h("option", { value: "flagged" }, "Broken and glitchy files"),
              ...Object.entries({ ...verdicts, ignored: "Ignored" }).map(
                ([key, label]) =>
                  h(
                    "option",
                    { key, value: key },
                    label + " only (" + inScope(key) + ")",
                  ),
              ),
              h("option", { value: "all" }, "Everything again"),
            ),
          ),
          h(
            "label",
            null,
            "with ",
            h(
              "select",
              {
                className: "sh-target",
                value: level,
                onChange: (e) => setLevel(e.target.value),
              },
              ...Object.entries(modes).map(([key, label]) =>
                h("option", { key, value: key }, label),
              ),
            ),
          ),
          button("Start", advanced, blocked),
        ),
        h(
          "small",
          null,
          "Deep also finds small picture errors that Scan can miss.",
        ),
      ),
      h(
        "div",
        { className: "sh-cards" },
        ...Object.entries({ "": "All files", ...verdicts }).map(
          ([key, label]) =>
            h(
              "button",
              {
                key,
                type: "button",
                className: "sh-" + key,
                "aria-pressed": key === status,
                onClick: () => show(key),
              },
              label,
              h(
                "strong",
                null,
                key
                  ? counts[key] || 0
                  : Object.keys(verdicts).reduce(
                      (sum, k) => sum + (counts[k] || 0),
                      0,
                    ),
              ),
            ),
        ),
      ),
      h(
        "div",
        { className: "sh-actions" },
        h("input", {
          type: "search",
          placeholder: "Search file names",
          value: search,
          onChange: (e) => {
            setOffset(0);
            setPicked(new Map());
            setSearch(e.target.value);
          },
        }),
        (counts.ignored > 0 || status === "ignored") &&
          button(
            status === "ignored"
              ? "Back to all files"
              : "Show ignored (" + (counts.ignored || 0) + ")",
            () => show(status === "ignored" ? "" : "ignored"),
          ),
        total
          ? offset + 1 + "–" + Math.min(offset + 50, total) + " of " + total
          : "No files",
        button("Previous", () => setOffset(offset - 50), !offset),
        button("Next", () => setOffset(offset + 50), offset + 50 >= total),
      ),
      total > 0 &&
        h(
          "div",
          { className: "sh-actions sh-bulk" },
          button("Select page", () => pick(rows), busy),
          total > rows.length &&
            button(
              "Select all " + total,
              () =>
                attempt(async () =>
                  pick((await op({ mode: "select", search, status })).files),
                ),
              busy,
            ),
          picked.size > 0 &&
            h(
              api.React.Fragment,
              null,
              h("strong", null, picked.size + " selected"),
              button(
                "Tag Corrupted (" + plural(scenes.length, "scene") + ")",
                tag,
                busy || !scenes.length,
              ),
              button(
                status === "ignored" ? "Stop ignoring" : "Reviewed, ignore",
                () => ignore([...picked.keys()], status !== "ignored"),
                busy,
              ),
              button("Clear", () => setPicked(new Map())),
            ),
        ),
      ...rows.map((r) =>
        h(Row, {
          key: r.path + "|" + r.scene,
          r,
          checked: picked.has(r.path),
          onCheck: () => {
            const next = new Map(picked);
            if (!next.delete(r.path)) next.set(r.path, r.scene);
            setPicked(next);
          },
          onIgnore: () => ignore([r.path], !r.ignored),
        }),
      ),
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
