(() => {
  "use strict";
  const api = window.PluginApi;
  if (!api) return;
  const { suggest, ordered, numberNew, move, nameOf, detailChanges } =
    window.ScenePartsCore;
  const {
    React,
    GQL,
    libraries: {
      Apollo: { gql },
      Bootstrap: { Nav, Tab },
      ReactRouterDOM: { Link },
    },
  } = api;
  const { createElement: h, useState, useEffect, useRef } = React;
  const route = "/plugins/scene-parts";
  const eventKey = "scene-parts-panel";
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

  // ---------------------------------------------------------------------------
  // Stash. Links are ordinary groups, the order is the scene number in the group.
  // ---------------------------------------------------------------------------
  const client = () => api.utils.StashService.getClient();
  const fields = `id title files{basename duration} paths{screenshot} studio{id name}
    performers{id name} groups{scene_index group{id name}}`;
  const queries = {
    group: gql`query ScenePartsGroup($id:ID!){findGroup(id:$id){id name custom_fields date duration
      front_image_path studio{id} tags{id} scenes{date tags{id} ${fields}}}}`,
    groups: gql`
      query ScenePartsGroups {
        findGroups(filter: { per_page: -1 }) {
          groups {
            id
            name
            custom_fields
          }
        }
      }
    `,
    all: gql`query ScenePartsAll{findScenes(filter:{per_page:-1}){scenes{${fields}}}}`,
    search: gql`query ScenePartsSearch($q:String!){findScenes(filter:{q:$q,per_page:12}){scenes{${fields}}}}`,
    links: gql`
      query ScenePartsLinks($id: ID!) {
        findScene(id: $id) {
          id
          groups {
            scene_index
            group {
              id
            }
          }
        }
      }
    `,
    settings: gql`
      query ScenePartsSettings {
        configuration {
          plugins
        }
      }
    `,
    create: gql`
      mutation ScenePartsCreate($input: GroupCreateInput!) {
        groupCreate(input: $input) {
          id
          name
        }
      }
    `,
    update: gql`
      mutation ScenePartsUpdate($input: GroupUpdateInput!) {
        groupUpdate(input: $input) {
          id
          date
          duration
          front_image_path
          studio {
            id
            name
          }
          tags {
            id
            name
          }
        }
      }
    `,
    destroy: gql`
      mutation ScenePartsDestroy($id: ID!) {
        groupDestroy(input: { id: $id })
      }
    `,
    configure: gql`
      mutation ScenePartsConfigure($input: Map!) {
        configurePlugin(plugin_id: "sceneParts", input: $input)
      }
    `,
  };
  async function read(name, variables) {
    const { data } = await client().query({
      query: queries[name],
      variables,
      fetchPolicy: "no-cache",
    });
    return data;
  }
  async function write(name, variables) {
    const { data } = await client().mutate({
      mutation: queries[name],
      variables,
      fetchPolicy: "no-cache",
    });
    return data;
  }

  const listeners = new Set();
  let library = null;
  function changed() {
    library = null;
    for (const f of listeners) f((n) => n + 1);
  }
  function useChanges() {
    const [count, setCount] = useState(0);
    useEffect(() => {
      listeners.add(setCount);
      return () => listeners.delete(setCount);
    }, []);
    return count;
  }

  async function getGroup(id) {
    const { findGroup: group } = await read("group", { id });
    if (!group) return null;
    return {
      ...group,
      parts: ordered(group.scenes, id),
      own: !!group.custom_fields?.scene_parts,
    };
  }
  /** Sets, changes or removes (index null) one scene's place in a group. */
  async function place(groupId, id, index) {
    const { findScene } = await read("links", { id });
    if (!findScene) throw Error("Scene " + id + " no longer exists.");
    const groups = findScene.groups
      .filter((g) => g.group.id !== groupId)
      .map((g) => ({ group_id: g.group.id, scene_index: g.scene_index }));
    if (index !== null) groups.push({ group_id: groupId, scene_index: index });
    // Stash's own mutation, so the open scene page shows the change too.
    await client().mutate({
      mutation: GQL.SceneUpdateDocument,
      variables: { input: { id, groups } },
    });
  }
  /** A picture as a data URL, or null if Stash only has its placeholder. */
  async function picture(url) {
    // Same host as this page, also when Stash reports another address.
    const { pathname, search } = new URL(url, location.href);
    const response = await fetch(pathname + search);
    if (!response.ok) throw Error("Could not load a cover: " + response.status);
    const blob = await response.blob();
    if (!/^image\/(?!svg)/.test(blob.type)) return null;
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }
  async function coverChange(group, before) {
    const first = group.parts[0]?.scene,
      old = before[0]?.scene;
    if (!first) return {};
    if (!/[?&]default=true/.test(group.front_image_path || "?default=true")) {
      // Replace it only if it is the cover of the scene that was first before.
      if (!old || old.id === first.id) return {};
      const [now, was] = await Promise.all(
        [group.front_image_path, old.paths.screenshot].map(picture),
      );
      if (now !== was) return {};
    }
    const front_image = await picture(first.paths.screenshot);
    return front_image ? { front_image } : {};
  }
  /** Cover, tags, studio, date and duration, only for groups made here. */
  async function fillDetails(groupId, before) {
    const group = await getGroup(groupId);
    if (!group?.own || !group.parts.length) return false;
    const input = {
      ...detailChanges(group, before || group.parts, group.parts),
      ...(await coverChange(group, before || group.parts)),
    };
    if (!Object.keys(input).length) return false;
    // Updates the group in Stash's cache too.
    await client().mutate({
      mutation: queries.update,
      variables: { input: { id: groupId, ...input } },
    });
    return true;
  }
  /** Runs a change to the parts of a group and brings its details along. */
  async function withDetails(groupId, change) {
    const before = (await getGroup(groupId))?.parts || [];
    await change();
    await fillDetails(groupId, before).catch((e) => {
      throw Error(
        "The scenes are saved, but not the group's cover and details. " +
          e.message,
      );
    });
  }

  /** Returns what it did, for undo. */
  async function join(name, groupId, parts) {
    const added = [];
    const isNew = !groupId;
    let created = null;
    try {
      if (!groupId) {
        const input = { name, custom_fields: { scene_parts: true } };
        groupId = created = (await write("create", { input })).groupCreate.id;
      }
      const group = await getGroup(groupId);
      if (!group) throw Error("The group no longer exists.");
      await withDetails(groupId, async () => {
        for (const { id, index } of numberNew(group.parts, parts)) {
          await place(groupId, id, index);
          created = null;
          added.push(id);
        }
      });
      return { groupId, isNew, added };
    } catch (e) {
      // Nothing was added yet, so don't leave an empty group behind.
      if (created) await write("destroy", { id: created }).catch(() => {});
      e.done = { groupId, isNew, added };
      throw e;
    }
  }
  async function link(...args) {
    try {
      return await join(...args);
    } finally {
      changed();
      forgetGroups();
    }
  }
  async function undoJoin({ groupId, isNew, added }) {
    if (isNew) return write("destroy", { id: groupId });
    await withDetails(groupId, async () => {
      for (const id of added) await place(groupId, id, null);
    });
  }
  async function unlinkAll(group) {
    // Stash unlinks the scenes itself. The open scene page has to load again.
    await write("destroy", { id: group.id });
    await client().refetchQueries({ include: ["FindScene"] });
    changed();
    forgetGroups();
  }
  // The group pages of Stash should load again after a change here.
  const forgetGroups = () => {
    for (const fieldName of ["findGroups", "findGroup"])
      client().cache.evict({ id: "ROOT_QUERY", fieldName });
  };

  async function getSettings() {
    const { plugins } = (await read("settings")).configuration;
    const config = plugins?.sceneParts || {};
    let ignored = [];
    try {
      ignored = JSON.parse(config.ignored || "[]");
    } catch {
      // Start over with an empty list.
    }
    return { config, ignored };
  }
  async function setIgnored(change) {
    const { config, ignored } = await getSettings();
    const input = { ...config, ignored: JSON.stringify(change(ignored)) };
    await write("configure", { input });
    changed();
  }
  function getSuggestions() {
    // Kept for a few minutes, a large library takes a moment to read.
    if (!library || library.until < Date.now()) {
      const entry = { until: Date.now() + 300000 };
      entry.data = Promise.all([read("all"), getSettings()]).then(
        ([all, { ignored }]) => {
          const hidden = new Set(ignored);
          const found = suggest(all.findScenes.scenes);
          return {
            open: found.filter((s) => !hidden.has(s.key)),
            ignored: found.filter((s) => hidden.has(s.key)),
          };
        },
      );
      entry.data.catch(() => {
        if (library === entry) library = null;
      });
      library = entry;
    }
    return library.data;
  }

  // ---------------------------------------------------------------------------
  // Shared pieces
  // ---------------------------------------------------------------------------
  function useLoad(load, keys) {
    const [state, setState] = useState({});
    useEffect(() => {
      let alive = true;
      load().then(
        (data) => alive && setState({ data }),
        (e) => alive && setState((old) => ({ ...old, error: e.message })),
      );
      return () => {
        alive = false;
      };
    }, keys);
    return state;
  }
  function useAction() {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    async function run(action) {
      setBusy(true);
      setError("");
      try {
        await action();
      } catch (e) {
        setError(e.message);
      }
      setBusy(false);
    }
    return [busy, error, run];
  }
  function button(
    label,
    onClick,
    { disabled = false, primary = false, title } = {},
  ) {
    return h(
      "button",
      {
        type: "button",
        className: "btn btn-sm btn-" + (primary ? "primary" : "secondary"),
        onClick,
        disabled,
        title,
        "aria-label": title,
      },
      label,
    );
  }
  const problem = (text) =>
    text && h("p", { className: "scp-error", role: "alert" }, text);
  const time = (seconds) => {
    const s = Math.round(seconds || 0);
    const two = (n) => String(n).padStart(2, "0");
    return (
      (s >= 3600
        ? Math.floor(s / 3600) + ":" + two(Math.floor(s / 60) % 60)
        : Math.floor(s / 60)) +
      ":" +
      two(s % 60)
    );
  };
  function SceneInfo({ scene, current, to, newTab }) {
    const name = nameOf(scene);
    const file = scene.files[0]?.basename;
    const about = [
      scene.files[0] && time(scene.files[0].duration),
      scene.studio?.name,
      scene.performers.map((p) => p.name).join(", "),
    ];
    return h(
      React.Fragment,
      null,
      h("img", { src: scene.paths.screenshot, alt: "", loading: "lazy" }),
      h(
        "div",
        { className: "scp-info" },
        current
          ? h("strong", null, name)
          : h(
              Link,
              {
                to: to || "/scenes/" + scene.id,
                target: newTab ? "_blank" : undefined,
              },
              name,
            ),
        h("small", null, about.filter(Boolean).join(" · ")),
        scene.title && file && h("small", null, file),
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Next and previous, above the tabs of a scene
  // ---------------------------------------------------------------------------
  /** The parts become the Stash queue, so its own next, previous and continue work too. */
  function partLink(parts, id, playOn) {
    const query = new URLSearchParams();
    if (parts.length <= 50)
      for (const p of parts) query.append("qs", p.scene.id);
    if (playOn) query.set("continue", "true");
    return "/scenes/" + id + (query.toString() && "?" + query);
  }
  function PartsBar({ groupId, sceneId, playOn }) {
    const count = useChanges();
    const { data: group } = useLoad(
      () => getGroup(groupId),
      [groupId, sceneId, count],
    );
    const at = group
      ? group.parts.findIndex((p) => p.scene.id === sceneId)
      : -1;
    if (at < 0 || group.parts.length < 2) return null;
    const step = (part, label) =>
      part
        ? h(
            Link,
            {
              className: "btn btn-sm btn-secondary",
              to: partLink(group.parts, part.scene.id, playOn),
              title: nameOf(part.scene),
            },
            label,
          )
        : h(
            "span",
            {
              className: "btn btn-sm btn-secondary disabled",
              "aria-disabled": true,
            },
            label,
          );
    return h(
      "div",
      {
        className: "scp-bar",
        role: "navigation",
        "aria-label": "Parts of " + group.name,
      },
      step(group.parts[at - 1], "‹ Previous"),
      h(
        "span",
        null,
        "Part " + (at + 1) + " of " + group.parts.length + " · ",
        h(Link, { to: "/groups/" + group.id }, group.name),
      ),
      step(group.parts[at + 1], "Next ›"),
    );
  }

  // ---------------------------------------------------------------------------
  // Suggestions
  // ---------------------------------------------------------------------------
  const untouched = (s) => ({
    name: s.name,
    picked: new Set(
      s.parts.filter((p) => !p.repeated || p.linked).map((p) => p.scene.id),
    ),
  });
  /** What the Link button of a suggestion would do now. */
  function planFor(s, { name, picked }) {
    const fresh = s.parts.filter((p) => picked.has(p.scene.id) && !p.linked);
    const ready = s.group
      ? fresh.length > 0
      : fresh.length > 1 && !!name.trim();
    return { fresh, ready, args: [name.trim(), s.group?.id, fresh] };
  }
  /** edits keeps names and ticks for Link all, also of cards not on screen. */
  const levels = ["Possible", "Likely", "Near certain"];
  function Suggestion({ s, sceneId, ignored, edits, locked, badge }) {
    const [choice, setChoice] = useState(
      () => edits?.get(s.key) || untouched(s),
    );
    const { name, picked } = choice;
    const edit = (change) => {
      const next = { ...choice, ...change };
      edits?.set(s.key, next);
      setChoice(next);
    };
    const [working, error, run] = useAction();
    const busy = working || !!locked;
    const { fresh, ready, args } = planFor(s, choice);
    const toggle = (id) => {
      const next = new Set(picked);
      if (!next.delete(id)) next.add(id);
      edit({ picked: next });
    };
    return h(
      "article",
      { className: "scp-card" },
      h(
        "div",
        { className: "scp-actions" },
        s.group
          ? h(
              "span",
              null,
              "Adds to ",
              h(Link, { to: "/groups/" + s.group.id }, s.group.name),
            )
          : h("input", {
              className: "form-control form-control-sm text-input",
              "aria-label": "Name for these parts",
              value: name,
              disabled: busy,
              onChange: (e) => edit({ name: e.target.value }),
            }),
        !ignored &&
          button(
            "Link " + plural(fresh.length, "scene"),
            () => run(() => link(...args)),
            { disabled: busy || !ready, primary: true },
          ),
        button(
          ignored ? "Suggest again" : "Ignore",
          () =>
            run(() =>
              setIgnored((keys) => [
                ...keys.filter((k) => k !== s.key),
                ...(ignored ? [] : [s.key]),
              ]),
            ),
          { disabled: busy },
        ),
        badge && h("small", null, levels[s.level]),
      ),
      problem(error),
      s.parts.map((p) =>
        h(
          "div",
          { className: "scp-row", key: p.scene.id },
          h("input", {
            type: "checkbox",
            "aria-label": "Include " + nameOf(p.scene),
            checked: picked.has(p.scene.id),
            disabled: p.linked || ignored || busy,
            onChange: () => toggle(p.scene.id),
          }),
          h("b", null, p.n),
          h(SceneInfo, {
            scene: p.scene,
            current: p.scene.id === sceneId,
            newTab: true,
          }),
          p.linked && h("small", null, "Already linked"),
          p.repeated &&
            !p.linked &&
            h("small", null, "Same number, maybe another version"),
        ),
      ),
    );
  }

  function useBulk(edits) {
    const [state, setState] = useState({ done: [], failed: [] });
    const stop = useRef(false);
    // Leaving the page finishes the current suggestion and then stops.
    useEffect(() => () => void (stop.current = true), []);

    async function each(verb, items, action) {
      stop.current = false;
      const done = [],
        failed = [];
      let n = 0;
      for (const item of items) {
        if (stop.current) break;
        setState({
          running: verb + " " + ++n + " of " + items.length + "…",
          done,
          failed,
        });
        try {
          await action(item, done);
        } catch (e) {
          failed.push({ item, message: e.message });
        }
      }
      changed();
      forgetGroups();
      return { done, failed };
    }
    async function linkAll(items) {
      const used = new Set();
      let skipped = 0;
      const { done, failed } = await each("Linking", items, async (s, out) => {
        const { args, fresh } = planFor(s, edits.get(s.key) || untouched(s));
        // A scene can be in two suggestions. The second one needs a look.
        if (fresh.some((p) => used.has(p.scene.id))) return void skipped++;
        try {
          out.push(await join(...args));
        } catch (e) {
          if (e.done?.added.length) out.push(e.done);
          throw Error(s.name + ": " + e.message);
        }
        for (const p of fresh) used.add(p.scene.id);
      });
      setState({
        done,
        failed,
        notice:
          "Linked " +
          plural(
            done.reduce((sum, x) => sum + x.added.length, 0),
            "scene",
          ) +
          " in " +
          plural(done.length, "group") +
          "." +
          (skipped
            ? " Left " +
              skipped +
              " that share a scene with another suggestion."
            : ""),
      });
    }
    async function undo() {
      const { done, failed } = await each(
        "Undoing",
        state.done,
        async (x, out) => {
          await undoJoin(x);
          out.push(x);
        },
      );
      const left = state.done.filter((x) => !done.includes(x));
      setState({
        done: left,
        failed,
        notice: "Undid " + done.length + " of " + state.done.length + ".",
      });
    }
    async function fillAll(groups) {
      const { done, failed } = await each(
        "Filling in",
        groups,
        async (g, out) => {
          try {
            if (await fillDetails(g.id)) out.push(g);
          } catch (e) {
            throw Error(g.name + ": " + e.message);
          }
        },
      );
      // An earlier Link all can still be undone.
      setState({
        done: state.done,
        failed,
        notice: "Filled in " + plural(done.length, "group") + ".",
      });
    }
    return {
      ...state,
      linkAll,
      undo,
      fillAll,
      stop: () => (stop.current = true),
    };
  }

  const tabs = {
    all: ["All", "The most certain ones come first."],
    certain: [
      "Near certain",
      "Every name has its own clear label, such as S01E02, Part 2, CD2 or 2 of 3.",
    ],
    likely: [
      "Likely",
      "Less clear labels such as Vol. 2 or Scene 2, a first part or second version without its own label, or only a number and a shared performer.",
    ],
    possible: ["Possible", "Only a number differs. Check these first."],
    ignored: ["Ignored", "Hidden from the other lists."],
  };

  // Stash resets the title shortly after a page change, so it is kept while the page is open.
  function useTabTitle() {
    React.useLayoutEffect(() => {
      const site = () => document.title.split(" | ").pop() || "Stash";
      const apply = () => {
        const title = "Scene Parts | " + site();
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
    const edits = useRef(new Map()).current;
    const bulk = useBulk(edits);
    const [busy, failure, run] = useAction();
    async function fillAll() {
      const { groups } = (await read("groups")).findGroups;
      const own = groups.filter((g) => g.custom_fields?.scene_parts);
      if (!own.length)
        return alert("There are no groups made by Scene Parts yet.");
      if (
        confirm(
          "Fill in cover, tags, studio, date and duration for " +
            plural(own.length, "group") +
            " made by Scene Parts? Only empty fields are filled, and this has no Undo.",
        )
      )
        bulk.fillAll(own);
    }
    const count = useChanges();
    const { data, error } = useLoad(getSuggestions, [count]);
    const [shown, setShown] = useState(25);
    const [filter, setFilter] = useState("");
    const [chosen, setTab] = useState("all");
    const text = filter.trim().toLowerCase();
    const matching = (list = []) =>
      list.filter(
        (s) =>
          !text ||
          [s.name, ...s.parts.map((p) => nameOf(p.scene))].some((x) =>
            x.toLowerCase().includes(text),
          ),
      );
    const open = matching(data?.open);
    const lists = {
      all: open,
      certain: open.filter((s) => s.level === 2),
      likely: open.filter((s) => s.level === 1),
      possible: open.filter((s) => s.level === 0),
      ignored: matching(data?.ignored),
    };
    // The last ignored suggestion may just have been restored.
    const tab = chosen === "ignored" && !data?.ignored.length ? "all" : chosen;
    const ignored = tab === "ignored";
    const list = lists[tab];
    const plan = (s) => planFor(s, edits.get(s.key) || untouched(s));
    const choose = (key) => {
      setTab(key);
      setShown(25);
    };
    const linkAll = () => {
      const now = list.filter((s) => plan(s).ready);
      if (!now.length) return alert("Nothing is ticked in this list.");
      const scenes = now.reduce((sum, s) => sum + plan(s).fresh.length, 0);
      const unsure = now.filter((s) => s.level === 0).length;
      if (
        confirm(
          "Link " +
            plural(scenes, "scene") +
            " from " +
            plural(now.length, "suggestion") +
            (text ? ' matching "' + filter.trim() + '"' : "") +
            (tab === "all" && unsure
              ? ", " + unsure + " of them only possible"
              : "") +
            "? Unticked scenes are left out. You can undo this until you leave the page.",
        )
      )
        bulk.linkAll(now);
    };
    return h(
      "main",
      { className: "scp-main" },
      h("h2", null, "Scene Parts"),
      h(
        "p",
        null,
        "Scenes whose names differ only by a number or part. Linked scenes get next and previous buttons, and are stored as a group in Stash.",
      ),
      h(
        "div",
        { className: "scp-actions" },
        h("input", {
          className: "form-control form-control-sm text-input",
          placeholder: "Filter by name",
          "aria-label": "Filter by name",
          value: filter,
          onChange: (e) => setFilter(e.target.value),
        }),
        button("Refresh", changed, { disabled: !!bulk.running }),
        button("Fill in group details", () => run(fillAll), {
          disabled: busy || !!bulk.running,
        }),
      ),
      problem(error || failure),
      (bulk.running || bulk.notice) &&
        h(
          "div",
          { className: "scp-actions scp-status" },
          h("span", { role: "status" }, bulk.running || bulk.notice),
          bulk.running && button("Stop", bulk.stop),
          !bulk.running &&
            bulk.done.length > 0 &&
            button("Undo", () => {
              if (
                confirm(
                  "Undo the last Link all? This deletes the groups it made. No scene is deleted.",
                )
              )
                bulk.undo();
            }),
        ),
      bulk.failed.map((f, i) =>
        h(React.Fragment, { key: i }, problem(f.message)),
      ),
      !data && !error && h("p", null, "Looking through your scenes…"),
      data &&
        h(
          Nav,
          { variant: "tabs", activeKey: tab, onSelect: choose },
          Object.keys(lists)
            .filter((key) => key !== "ignored" || data.ignored.length)
            .map((key) =>
              h(
                Nav.Item,
                { key },
                h(
                  Nav.Link,
                  { eventKey: key, as: "button", type: "button" },
                  tabs[key][0] + " (" + lists[key].length + ")",
                ),
              ),
            ),
        ),
      data &&
        h(
          "div",
          { className: "scp-actions" },
          !ignored &&
            list.length > 0 &&
            button(
              "Link all" +
                (tab === "all" ? "" : " " + tabs[tab][0].toLowerCase()),
              linkAll,
              {
                disabled: !!bulk.running,
                primary: true,
              },
            ),
          h("span", null, list.length ? tabs[tab][1] : "Nothing to show here."),
        ),
      list.slice(0, shown).map((s) =>
        h(Suggestion, {
          key: s.key,
          s,
          ignored,
          edits,
          locked: !!bulk.running,
          badge: tab === "all" || ignored,
        }),
      ),
      list.length > shown &&
        button(
          "Show " +
            Math.min(25, list.length - shown) +
            " more (" +
            (list.length - shown) +
            " left)",
          () => setShown(shown + 25),
        ),
    );
  }

  // ---------------------------------------------------------------------------
  // The Parts tab of a scene
  // ---------------------------------------------------------------------------
  function Search({ label, exclude, onPick, disabled }) {
    const [text, setText] = useState("");
    const [found, setFound] = useState([]);
    const [error, setError] = useState("");
    useEffect(() => {
      const q = text.trim();
      if (!q) return setFound([]);
      let alive = true;
      const timer = setTimeout(async () => {
        try {
          const { findScenes } = await read("search", { q });
          if (alive) setFound(findScenes.scenes);
          if (alive) setError("");
        } catch (e) {
          if (alive) setError(e.message);
        }
      }, 300);
      return () => {
        alive = false;
        clearTimeout(timer);
      };
    }, [text]);
    return h(
      "div",
      { className: "scp-search" },
      h("input", {
        className: "form-control form-control-sm text-input",
        type: "search",
        placeholder: label,
        "aria-label": label,
        value: text,
        onChange: (e) => setText(e.target.value),
      }),
      problem(error),
      found
        .filter((s) => !exclude.includes(s.id))
        .map((s) =>
          h(
            "div",
            { className: "scp-row", key: s.id },
            h(SceneInfo, { scene: s, newTab: true }),
            button(
              "Add",
              () => {
                setText("");
                onPick(s);
              },
              { disabled, title: "Add " + nameOf(s) },
            ),
          ),
        ),
    );
  }

  function GroupEditor({ groupId, sceneId }) {
    const count = useChanges();
    const { data: group, error: failed } = useLoad(
      () => getGroup(groupId),
      [groupId, count],
    );
    const [busy, error, run] = useAction();
    if (!group) return problem(failed);
    const reorder = (from, to) =>
      run(async () => {
        try {
          await withDetails(groupId, async () => {
            for (const { id, index } of move(group.parts, from, to))
              await place(groupId, id, index);
          });
        } finally {
          changed();
        }
      });
    const dissolve = () => {
      if (
        confirm(
          'Unlink all parts and delete the group "' +
            group.name +
            '"? No scene is deleted.',
        )
      )
        run(() => unlinkAll(group));
    };
    const remove = (id) =>
      group.own && group.parts.length <= 2
        ? dissolve()
        : run(async () => {
            try {
              await withDetails(groupId, () => place(groupId, id, null));
            } finally {
              changed();
            }
          });
    return h(
      "section",
      null,
      h(
        "div",
        { className: "scp-actions" },
        h("h5", null, h(Link, { to: "/groups/" + group.id }, group.name)),
        group.own && button("Unlink all", dissolve, { disabled: busy }),
      ),
      problem(error),
      h(
        "div",
        { className: "scp-list" },
        group.parts.map((p, i) =>
          h(
            "div",
            { className: "scp-row", key: p.scene.id },
            h("b", null, p.index ?? "–"),
            h(SceneInfo, {
              scene: p.scene,
              current: p.scene.id === sceneId,
              to: partLink(group.parts, p.scene.id),
            }),
            h(
              "div",
              { className: "btn-group" },
              button("↑", () => reorder(i, i - 1), {
                disabled: busy || i === 0,
                title: "Move " + nameOf(p.scene) + " up",
              }),
              button("↓", () => reorder(i, i + 1), {
                disabled: busy || i === group.parts.length - 1,
                title: "Move " + nameOf(p.scene) + " down",
              }),
              button("✕", () => remove(p.scene.id), {
                disabled: busy,
                title: "Unlink " + nameOf(p.scene),
              }),
            ),
          ),
        ),
      ),
      h(Search, {
        label: "Add a scene to " + group.name,
        exclude: group.parts.map((p) => p.scene.id),
        disabled: busy,
        onPick: (scene) => run(() => link(null, groupId, [{ scene }])),
      }),
    );
  }

  function PartsPanel({ scene }) {
    const count = useChanges();
    const { data, error: failed } = useLoad(getSuggestions, [count]);
    const [busy, error, run] = useAction();
    const mine = (data?.open || []).filter((s) =>
      s.parts.some((p) => p.scene.id === scene.id),
    );
    return h(
      "div",
      { className: "scp-panel" },
      scene.groups.map(({ group }) =>
        h(GroupEditor, { key: group.id, groupId: group.id, sceneId: scene.id }),
      ),
      mine.length > 0 && h("h5", null, "Suggested"),
      mine.map((s) => h(Suggestion, { key: s.key, s, sceneId: scene.id })),
      !data && !failed && h("p", null, "Looking for matching names…"),
      problem(failed),
      !scene.groups.length &&
        h(
          React.Fragment,
          null,
          h("h5", null, "Link another scene"),
          h(Search, {
            label: "Search for another part",
            exclude: [scene.id],
            disabled: busy,
            onPick: (other) =>
              run(() => {
                const parts = [{ scene }, { scene: other }];
                const match = suggest([scene, other])[0];
                return match
                  ? link(match.name, null, match.parts)
                  : link(nameOf(scene), null, parts);
              }),
          }),
          problem(error),
        ),
      h("p", null, h(Link, { to: route }, "All suggestions")),
    );
  }

  // ---------------------------------------------------------------------------
  // Places in Stash
  // ---------------------------------------------------------------------------
  api.register.route(route, Page);
  const extend = (props, before, after) => [
    {
      ...props,
      children: h(React.Fragment, null, before, props.children, after),
    },
  ];
  api.patch.before("ScenePage.Tabs", (props) =>
    extend(
      props,
      props.scene.groups.map(({ group }) =>
        h(PartsBar, {
          key: group.id,
          groupId: group.id,
          sceneId: props.scene.id,
          playOn: props.continuePlaylist,
        }),
      ),
      h(Nav.Item, null, h(Nav.Link, { eventKey }, "Parts")),
    ),
  );
  api.patch.before("ScenePage.TabContent", (props) =>
    extend(
      props,
      null,
      h(
        Tab.Pane,
        { eventKey, mountOnEnter: true, unmountOnExit: true },
        h(PartsPanel, { key: props.scene.id, scene: props.scene }),
      ),
    ),
  );
  api.patch.before("SettingsToolsSection", (props) => {
    const Setting = api.components.Setting;
    const heading = h(
      Link,
      { to: route, className: "btn btn-primary" },
      "Scene Parts",
    );
    return extend(
      props,
      null,
      Setting
        ? h(Setting, {
            heading,
            subHeading: "Link the parts of multi-part scenes.",
          })
        : h("div", { className: "p-3" }, heading),
    );
  });
})();
