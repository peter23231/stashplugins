(() => {
  "use strict";
  const api = window.PluginApi;
  if (!api) return;
  const {
    client,
    draft,
    same,
    norm,
    pathMentions,
    dedupeFaces,
    formatScore,
    missingSummary,
    isSure,
    proposals,
    batchFrom,
  } = window.SceneOrganizerCore;

  const db = client();
  const route = "/plugins/scene-organizer";
  const modes = {
    identify: "Performers",
    similar: "Tags",
    studio: "Studio",
    suggest_markers: "Markers",
  };

  const read = (k, d) => {
    try {
      return JSON.parse(sessionStorage.getItem("so." + k) || "null") ?? d;
    } catch {
      return d;
    }
  };
  const store = (k, x) => {
    try {
      sessionStorage.setItem("so." + k, JSON.stringify(x));
    } catch {
      // ignore storage quota errors
    }
  };

  const options = {
    native: false,
    queue: true,
    lookahead: true,
    highConfidence: 0.85,
    excluded: "",
    vocabulary: "Swimming pool",
    title: "{performers} | {studio} | {date}",
    details: "Featuring {performers} | {tags} | {markers}",
    ...JSON.parse(localStorage.getItem("so.settings") || "{}"),
  };

  function el(name, ...children) {
    const n = document.createElement(name);
    n.append(...children);
    return n;
  }
  const row = (...items) => {
    const n = el("div", ...items);
    n.className = "so-row";
    return n;
  };
  const muted = (x) => {
    const n = el("div", x);
    n.className = "so-muted";
    return n;
  };
  function pill(text, cls = "") {
    const p = el("span", text);
    p.className = cls || "so-score-pill";
    return p;
  }
  function button(label, fn, variant = "btn-secondary") {
    const b = el("button", label);
    b.type = "button";
    b.className = "btn btn-sm " + variant;
    b.onclick = async () => {
      b.disabled = true;
      try {
        await fn();
      } catch (e) {
        if (!e.shown) toast(e.message, { error: true });
      } finally {
        b.disabled = false;
      }
    };
    return b;
  }
  function link(label, url, cls = "") {
    const a = el("a", label);
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    if (cls) a.className = cls;
    return a;
  }
  function field(label, value = "", type = "text") {
    const i = el("input");
    i.type = type;
    i.placeholder = label;
    i.setAttribute("aria-label", label);
    i.value = value;
    i.className = type === "checkbox" ? "" : "form-control form-control-sm";
    if (type !== "checkbox") i.style.width = "auto";
    return i;
  }
  function check(label, value, fn) {
    const i = field(label, "", "checkbox");
    i.checked = value;
    i.onchange = () => fn(i.checked);
    const wrap = el("label", i, " ", label);
    wrap.style.display = "inline-flex";
    wrap.style.alignItems = "center";
    wrap.style.gap = "0.35rem";
    wrap.style.margin = "0.2rem 0.6rem 0.2rem 0";
    return wrap;
  }
  const fold = (label, ...children) => {
    const d = el("details", el("summary", label), ...children);
    d.className = "so-fold";
    return d;
  };
  const video = () =>
    document.querySelector(
      ".so-player-col video, #VideoJsPlayer video, video.video-js, .video-js video, video",
    );

  // ---------------------------------------------------------------------------
  // Floating Toast Stack (with optional inline Undo / Retry)
  // ---------------------------------------------------------------------------
  function getToastStack() {
    let stack = document.querySelector(".so-toast-stack");
    if (!stack) {
      stack = el("div");
      stack.className = "so-toast-stack";
      document.body.append(stack);
    }
    return stack;
  }

  function toast(message, { error = false, undoFn = null, duration = 4500 } = {}) {
    const stack = getToastStack();
    const t = el("div", el("span", message));
    t.className = "so-toast" + (error ? " so-toast-err" : "");
    let timer = null;
    const dismiss = () => {
      if (timer) clearTimeout(timer);
      t.remove();
    };
    if (undoFn) {
      const ub = button(
        "Undo",
        async () => {
          dismiss();
          await undoFn();
        },
        "btn-outline-light",
      );
      t.append(ub);
    }
    const closeBtn = el("button", "×");
    closeBtn.type = "button";
    closeBtn.className = "so-chip-x";
    closeBtn.onclick = dismiss;
    t.append(closeBtn);
    stack.append(t);
    while (stack.childNodes.length > 4) stack.firstChild.remove();
    timer = setTimeout(dismiss, error ? 7000 : duration);
    return dismiss;
  }

  // ---------------------------------------------------------------------------
  // Settings Drawer
  // ---------------------------------------------------------------------------
  function settingsBox() {
    const box = fold("Settings & Templates");
    function change(k, v) {
      options[k] = v;
      localStorage.setItem("so.settings", JSON.stringify(options));
    }
    box.append(
      row(
        check("Auto-analyze on scene tab", options.native, (v) => change("native", v)),
        check("Auto-analyze on queue item", options.queue, (v) => change("queue", v)),
        check("Pre-analyze next 2 queue scenes", options.lookahead, (v) => change("lookahead", v)),
      ),
    );
    const threshInput = field("High-confidence %", Math.round((options.highConfidence || 0.85) * 100), "number");
    threshInput.min = "50";
    threshInput.max = "99";
    threshInput.style.width = "5rem";
    threshInput.onchange = () => {
      const pct = Math.max(50, Math.min(99, Number(threshInput.value) || 85));
      change("highConfidence", pct / 100);
    };
    box.append(row(el("span", "High-confidence threshold (%):"), threshInput));

    for (const [k, label] of Object.entries({
      excluded: "Ignore tags (comma separated)",
      vocabulary: "Starter tags (comma separated)",
      title: "Title template",
      details: "Description template",
    })) {
      const i = field(label, options[k]);
      i.style.width = "100%";
      i.onchange = () => change(k, i.value);
      const lbl = el("label", el("div", label), i);
      lbl.style.display = "block";
      lbl.style.margin = "0.4rem 0";
      box.append(lbl);
    }
    box.append(
      muted("Separate optional template parts with |. Variables: {performers}, {studio}, {date}, {tags}, {markers}."),
    );

    box.append(
      muted("Databases come from Settings → Metadata Providers. Order: StashDB, FansDB, any others, then ThePornDB only if none of them has the scene."),
    );
    const healthOut = muted("");
    box.append(
      row(
        button(
          "Check StashNet",
          async () => {
            const h = await db.call("net", { args: { mode: "health" } });
            options.version = [h.faces.built_at, h.search.built_at];
            healthOut.textContent =
              "StashNet " +
              h.version +
              " • Faces: " +
              (h.faces.problem || h.faces.learned || 0) +
              " • Indexed scenes: " +
              (h.search.problem || h.search.scene || 0) +
              " • OCR: " +
              (h.features.text ? "enabled" : "off");
          },
          "btn-outline-secondary",
        ),
        healthOut,
      ),
    );
    return box;
  }

  // Stash keeps scenes in a browser cache. Reload the saved scene into it, so
  // the Details and Edit tabs show the change without a page refresh.
  async function refreshStash(id) {
    const apollo = api.utils?.StashService?.getClient?.();
    const query = api.GQL?.FindSceneDocument;
    if (!apollo || !query) return;
    await apollo.query({ query, variables: { id }, fetchPolicy: "network-only" });
    // Lists that depend on scene metadata are loaded again when next shown.
    const gone = (_, { DELETE }) => DELETE;
    apollo.cache.modify({
      fields: { findScenes: gone, findPerformers: gone, findStudios: gone, findTags: gone },
    });
  }

  // ---------------------------------------------------------------------------
  // Scene Review Workspace (used in BOTH Scene Tab and Queue View)
  // ---------------------------------------------------------------------------
  let busy = 0;
  let interactive = 0;

  function review(root, initial, inQueue, onSceneUpdated) {
    let s = initial;
    // Unsaved title and description edits survive leaving the scene.
    const draftKey = "draft." + s.id;
    const drafts = read(draftKey, {});
    const keepDrafts = () => store(draftKey, drafts);
    const picks = new Map();
    const waiting = new Set();
    let chosen = 0;
    let picked = false;
    const markerDrafts = new Map();
    const sections = {};
    const results = {};
    const seq = {};

    const active = () => root.isConnected;
    const topBar = el("div");
    const missingBar = el("div");
    missingBar.className = "so-missing-bar";
    const metaCard = el("div");
    metaCard.className = "so-card-section";
    const acceptCard = el("section");
    acceptCard.className = "so-card-section so-accept";
    const grid = el("div");
    grid.className = "so-grid";
    const markersFold = fold("Marker proposals");
    const templatesFold = fold("Title & Description drafts");

    for (const [mode, label] of Object.entries(modes)) {
      const body = el("div", muted("Click Analyze to fetch StashNet suggestions."));
      sections[mode] = body;
      const head = el("div", el("h6", label), button("↻", () => run(mode, true), "btn-outline-secondary"));
      head.className = "so-section-head";
      head.firstChild.className = "so-section-title";
      const card = el("section", head, body);
      card.className = "so-card-section";
      (mode === "suggest_markers" ? markersFold : grid).append(card);
    }

    const historyKey = "links." + s.id;
    const history = read(historyKey, []).filter(
      (a) => s[a.kind]?.some((x) => x.id === a.value) === a.remove,
    );

    function save(label, a, undoing = false) {
      busy++;
      return db
        .save(s.id, a)
        .then(({ fresh, undo }) => {
          s = fresh;
          const values = a.kind === "batch" ? a.set : { [a.kind]: a.value };
          for (const k of Object.keys(drafts)) if (drafts[k].value === values[k]) delete drafts[k];
          keepDrafts();
          if (a.kind === "marker" && a.key) {
            markerDrafts.delete(a.key);
            store(a.key, true);
            if (undo) undo.key = a.key;
          }
          if (a.kind === "removeMarker" && a.key) store(a.key, false);

          if (undo && ["tags", "performers"].includes(undo.kind)) {
            const idx = history.findIndex((x) => x.kind === undo.kind && x.value === undo.value);
            if (idx !== -1) history.splice(idx, 1);
            if (!undoing) history.unshift(undo);
            store(historyKey, history.slice(0, 30));
          }

          toast((undoing ? "Undid: " : "Saved: ") + label, {
            undoFn: undo && !undoing ? () => save(label, undo, true) : null,
            duration: a.kind === "batch" ? 12000 : 4500,
          });
          render();
          onSceneUpdated?.(s);
          refreshStash(s.id).catch(() =>
            toast("Saved, but Stash's own tabs could not be updated. Refresh the page to see it there.", { error: true }),
          );
        })
        .catch((e) => {
          toast(label + " failed: " + e.message, { error: true });
          e.shown = true;
          throw e;
        })
        .finally(() => {
          busy--;
        });
    }

    const add = (kind, x) => save(x.name, { kind, value: x.id });

    function choice(kind, x) {
      if (kind === "studio") {
        if (s.studio?.id === x.id) return pill("Assigned", "so-done-pill");
        return button(
          s.studio ? "Replace with " + x.name : "Assign " + x.name,
          () =>
            save(x.name, {
              kind: "studio_id",
              value: x.id,
              expected: s.studio?.id ?? null,
            }),
          "btn-primary",
        );
      }
      if (s[kind].some((y) => y.id === x.id)) return pill("Assigned", "so-done-pill");
      return button("+ " + x.name, () => add(kind, x), "btn-primary");
    }

    function searchBox(kind, initialQuery = "") {
      const q = field("Search " + kind + "…", initialQuery);
      q.style.flex = "1";
      const out = el("div");
      const find = async () => {
        if (!q.value.trim()) return;
        const group = kind === "studio" ? "studios" : kind;
        const items =
          kind === "tags"
            ? (await db.call("tags")).tags.filter((t) =>
                [t.name, ...t.aliases].some((n) => norm(n).includes(norm(q.value))),
              )
            : (await db.call(group, { filter: { q: q.value.trim(), per_page: 20 } }))[group];
        out.replaceChildren(
          ...items
            .slice(0, 15)
            .map((x) => row(choice(kind, x), link("#" + x.id, "/" + group + "/" + x.id, "so-muted"))),
        );
        if (!items.length) out.append(muted("No local match"));
      };
      const b = button("Find", find, "btn-outline-secondary");
      q.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          b.click();
        }
      };
      return el("div", row(q, b), out);
    }

    function personCard(x) {
      const card = el("div");
      card.className = "so-person-card";
      if (x.image_path) {
        const img = el("img");
        img.src = x.image_path;
        img.alt = x.name;
        card.append(img);
      }
      const body = el("div");
      body.className = "so-person-body";
      const metaRow = el("div");
      metaRow.className = "so-person-meta";
      const scoreText = formatScore(x.score);
      if (scoreText) {
        const isHigh = Number(x.score) >= (options.highConfidence || 0.85);
        metaRow.append(pill(scoreText, "so-score-pill" + (isHigh ? " so-score-high" : "")));
      }
      if (pathMentions(s, x)) metaRow.append(pill("In path", "so-path-pill"));
      if (x.handle) metaRow.append(muted(x.handle));
      if (metaRow.childNodes.length) body.append(metaRow);

      const sub = [x.disambiguation, ...(x.alias_list || [])].filter(Boolean).join(" • ");
      if (sub) body.append(muted(sub));

      if (x.local !== false) {
        body.append(row(choice("performers", x), link("Profile", "/performers/" + x.id, "btn btn-sm btn-link")));
        card.append(body);
        return card;
      }

      const ids = x.stash_ids || [];
      const input = { name: x.name, stash_ids: ids };
      const ext = fold(
        "External: " + x.name,
        muted(ids.map((i) => i.endpoint + " #" + i.stash_id).join(", ") || x.id),
        searchBox("performers", x.name),
      );
      if (x.disambiguation) {
        ext.append(
          check("Include disambiguation (" + x.disambiguation + ")", false, (v) => {
            if (v) input.disambiguation = x.disambiguation;
            else delete input.disambiguation;
          }),
        );
      }
      ext.append(
        button(
          "Create & add " + x.name,
          () => save(x.name, { kind: "performers", create: { ...input } }),
          "btn-primary",
        ),
      );
      body.append(ext);
      card.append(body);
      return card;
    }

    function newTagRow(name) {
      const i = field("New tag name", name);
      i.style.flex = "1";
      return row(
        i,
        button("Create & add", () => save(i.value, { kind: "tags", create: { name: i.value } }), "btn-outline-primary"),
      );
    }

    function markerCard(m) {
      const key = "marker." + s.id + "." + m.start + "." + m.tag.id + "." + m.end;
      if (
        read(key, false) ||
        s.scene_markers.some(
          (x) => x.primary_tag.id === m.tag.id && Math.abs(x.seconds - m.start) < 0.01,
        )
      ) {
        return el("span");
      }
      const start = field("Start (s)", m.start, "number");
      const end = field("End (s)", m.end ?? "", "number");
      const tag = field("Tag", m.tag.name);
      start.style.width = "5.5rem";
      end.style.width = "5.5rem";
      const warning = muted("");
      const times = () => ({
        seconds: start.valueAsNumber,
        end_seconds: end.value === "" ? null : end.valueAsNumber,
      });
      function checkOverlap() {
        const { seconds, end_seconds } = times();
        warning.textContent = s.scene_markers.some(
          (x) => x.seconds <= (end_seconds ?? seconds) && (x.end_seconds ?? x.seconds) >= seconds,
        )
          ? "Overlaps an existing marker"
          : "";
      }
      const prev = markerDrafts.get(key);
      if (prev) [start.value, end.value, tag.value] = prev;
      start.oninput = end.oninput = tag.oninput = () => {
        markerDrafts.set(key, [start.value, end.value, tag.value]);
        checkOverlap();
      };
      checkOverlap();

      const box = el(
        "div",
        row(
          pill(formatScore(m.score) || String(m.score)),
          muted(m.how),
          button(
            "▶ Seek " + Math.floor(m.start) + "s",
            () => {
              const v = video();
              if (!v) throw Error("Video player not loaded.");
              v.currentTime = m.start;
            },
            "btn-outline-secondary",
          ),
        ),
        row(start, end, tag),
        warning,
        row(
          button(
            "+ Add marker",
            async () => {
              busy++;
              try {
                const tags = same((await db.call("tags")).tags, tag.value);
                if (tags.length !== 1) throw Error("Choose a unique existing tag name.");
                return save("Marker " + tag.value, {
                  kind: "marker",
                  key,
                  value: { ...times(), primary_tag_id: tags[0].id, title: tags[0].name, tag_ids: [] },
                });
              } finally {
                busy--;
              }
            },
            "btn-primary",
          ),
          button(
            "Dismiss",
            () => {
              store(key, true);
              box.remove();
            },
            "btn-outline-secondary",
          ),
        ),
      );
      box.style.padding = "0.45rem 0";
      box.style.borderBottom = "1px solid var(--border-color, rgba(255,255,255,0.08))";
      return box;
    }

    function draw(mode) {
      const r = results[mode];
      const out = sections[mode];
      if (!r) return;
      out.replaceChildren();

      if (mode === "lookup") drawLookup(out, r.data);

      if (mode === "identify") {
        out.append(muted(r.label));
        if (r.frame) {
          r.data.forEach((matches, i) =>
            out.append(el("div", muted("Face " + (i + 1)), ...matches.map(personCard))),
          );
          if (!r.data.some((a) => a.length)) out.append(muted("No matches found."));
        } else {
          const deduped = dedupeFaces(r.data);
          if (deduped.length) out.append(...deduped.map(personCard));
          else out.append(muted("No matches found."));
        }
      }

      if (mode === "similar") {
        const cloud = el("div");
        cloud.className = "so-tag-cloud";
        const pendingTags = r.data.filter((t) => !s.tags.some((x) => x.id === t.id)).slice(0, 16);
        for (const t of pendingTags) {
          const b = button("", () => add("tags", t), "btn-outline-primary so-tag-btn");
          b.title = t.named
            ? "In the title or file name"
            : t.why + ": " + t.sources.map((id) => "#" + id).join(", ");
          b.append(el("span", "+ " + t.name), el("span", t.named ? "file name" : t.sources.length + "/" + t.voters));
          b.lastChild.className = "so-tag-count";
          cloud.append(b);
        }
        if (cloud.childNodes.length) out.append(cloud);
        else out.append(muted("No new tags that fit this scene."));
      }

      if (mode === "studio") {
        const { guess, watermark = [], text = [], new_studio } = r.data;
        if (text.length) out.append(muted("OCR: " + text.join(" · ")));
        const found = new Map(watermark.map((x) => [x.id, x]));
        if (guess) found.set(guess.id, guess);
        for (const x of found.values()) {
          const items = [choice("studio", x)];
          if (pathMentions(s, x)) items.push(pill("In path", "so-path-pill"));
          items.push(muted(x.key || "StashNet"));
          out.append(row(...items));
        }
        if (new_studio?.name) {
          out.append(
            row(
              muted("OCR studio: " + new_studio.name),
              button(
                "Create & assign " + new_studio.name,
                () =>
                  save(new_studio.name, {
                    kind: "studio_id",
                    expected: s.studio?.id ?? null,
                    create: { name: new_studio.name },
                  }),
                "btn-outline-primary",
              ),
            ),
          );
        }
        if (!found.size && !new_studio?.name) out.append(muted("No local studio match."));
        if (s.studio && watermark.some((x) => x.id !== s.studio.id)) {
          const warn = el("div", "Conflicting watermark detected — check for host branding.");
          warn.className = "alert alert-warning py-1 px-2 mt-2 mb-0 small";
          out.append(warn);
        }
      }

      if (mode === "suggest_markers") {
        out.append(...r.data.map(markerCard));
        if (!out.textContent) out.append(muted("No pending marker proposals."));
      }
    }

    const matchTitle = (m) =>
      [m.title || "Untitled", m.studio?.name, m.date].filter(Boolean).join(" · ");

    function drawLookup(out, d) {
      if (d.box) {
        const match = d.matches[chosen] || d.matches[0];
        const level = {
          exact: "Same file",
          likely: "Visual match, same length",
          check: "Check this: visual match, length " + (Number.isFinite(match.off) ? "differs by " + Math.round(match.off) + " s" : "unknown"),
        }[match.level];
        const line = row(
          pill(d.box.name, "so-path-pill"),
          pill(level, "so-score-pill" + (match.level === "check" ? "" : " so-score-high")),
        );
        if (d.matches.length > 1) {
          const sel = el("select");
          sel.className = "form-control form-control-sm so-match";
          sel.setAttribute("aria-label", "Database match");
          d.matches.forEach((m, i) => {
            const o = el("option", `${i + 1}/${d.matches.length} · ${matchTitle(m)}`);
            o.value = String(i);
            o.selected = i === chosen;
            sel.append(o);
          });
          sel.onchange = () => {
            chosen = Number(sel.value);
            picked = true;
            picks.clear();
            draw("lookup");
            drawAccept();
          };
          line.append(sel);
        } else line.append(el("span", matchTitle(match)));
        if (match.remote_site_id)
          line.append(
            link("View", d.box.endpoint.replace(/\/graphql\/?$/, "") + "/scenes/" + match.remote_site_id, "so-muted"),
          );
        out.append(line);
        if (!picked && !isSure(d.matches))
          out.append(
            row(
              muted(
                d.matches.length > 1 && match.level !== "check"
                  ? "Several matches are equally good, so nothing from the database is ticked."
                  : "This may be the wrong scene, so nothing from the database is ticked.",
              ),
              button(
                "Use this match",
                () => {
                  picked = true;
                  picks.clear();
                  draw("lookup");
                  drawAccept();
                },
                "btn-outline-primary",
              ),
            ),
          );
      } else if (d.none) {
        out.append(muted("No database set up. Add one under Settings → Metadata Providers."));
      } else if (d.tried.length) {
        out.append(muted("No match in " + d.tried.join(", ") + "."));
      }
      for (const e of d.errors) out.append(muted(e.name + " could not be checked: " + e.message));
      if (d.skipped.length)
        out.append(muted(d.skipped.join(", ") + " was not asked, because an earlier database failed."));
      if (d.errors.length) out.append(button("Retry databases", () => run("lookup", true), "btn-outline-secondary"));
    }

    function currentItems() {
      const d = results.lookup?.data;
      const ctx = {
        box: d?.box,
        match: d?.matches[chosen] || d?.matches[0],
        sure: picked || isSure(d?.matches),
        results,
        drafts,
        threshold: options.highConfidence || 0.85,
      };
      const ticked = (list) => list.map((x) => ({ ...x, on: picks.get(x.key) ?? x.on }));
      const items = ticked(proposals(s, ctx));
      // Fill the title template as if the ticked items were already saved.
      const names = (kind) => items.filter((x) => x.on && x.field === kind).map((x) => ({ name: x.value }));
      const after = {
        ...s,
        performers: [...s.performers, ...names("performers")],
        tags: [...s.tags, ...names("tags")],
        studio: names("studio")[0] || s.studio,
        date: items.find((x) => x.on && x.field === "date")?.value || s.date,
      };
      return ticked(proposals(s, { ...ctx, title: draft(after, options.title) }));
    }

    const itemRows = el("div");
    const acceptFoot = el("div");
    const lookupBody = (sections.lookup = el("div"));
    acceptCard.append(
      Object.assign(el("h6", "Save to this scene"), { className: "so-section-title" }),
      lookupBody,
      itemRows,
      acceptFoot,
    );

    function drawAccept() {
      const items = currentItems();
      const groups = new Map();
      itemRows.replaceChildren();
      for (const x of items) {
        const box = field(x.label + ": " + x.value, "", "checkbox");
        box.checked = x.on;
        box.onchange = () => {
          // A scene has one studio.
          if (box.checked && x.field === "studio")
            for (const y of items) if (y.field === "studio") picks.set(y.key, false);
          picks.set(x.key, box.checked);
          drawAccept();
          [...itemRows.querySelectorAll("input")]
            .find((i) => i.getAttribute("aria-label") === box.getAttribute("aria-label"))
            ?.focus();
        };
        const value = el("span", x.value);
        value.className = "so-item-value";
        value.title = x.value;
        const wrap = el("label", box, value);
        wrap.className = "so-item" + (x.on ? "" : " so-item-off");
        if (x.create) wrap.append(pill("New", "so-missing-pill"));
        if (x.replaces) wrap.append(muted("replaces " + x.replaces));
        wrap.append(muted([x.source, x.note].filter(Boolean).join(" · ")));
        if (!groups.has(x.label)) {
          const name = el("div", x.label);
          name.className = "so-chip-label";
          const list = el("div");
          list.className = x.field === "tags" ? "so-item-tags" : "so-item-list";
          const group = el("div", name, list);
          group.className = "so-item-group";
          groups.set(x.label, list);
          itemRows.append(group);
        }
        groups.get(x.label).append(wrap);
      }
      const on = items.filter((x) => x.on).length;
      if (!items.length)
        itemRows.append(
          muted(
            waiting.size
              ? "Checking…"
              : Object.keys(results).length
                ? "Nothing new to save."
                : "Click Analyze scene to check the databases and StashNet.",
          ),
        );
      const go = (label, fn, variant) => {
        const b = button(label, fn, variant);
        b.disabled = !on || waiting.size > 0;
        return b;
      };
      const buttons = inQueue
        ? [
            go(`✓ Save ${on}, organize & next (Enter)`, () => canLeave.saveAndNext(), "btn-success"),
            go("Save only", () => accept(false), "btn-outline-success"),
          ]
        : [
            go(`✓ Save ${on} & organize`, () => accept(true), "btn-success"),
            go("Save only", () => accept(false), "btn-outline-success"),
          ];
      if (waiting.size && items.length) buttons.push(muted("Still checking…"));
      acceptFoot.replaceChildren(row(...buttons));
    }

    let accepting = false;
    async function accept(organize) {
      if (accepting) return false;
      if (waiting.size) throw Error("Still checking this scene. Try again in a moment.");
      const items = currentItems().filter((x) => x.on);
      if (!items.length)
        throw Error(
          inQueue ? "Nothing is ticked. Press O to organize anyway or S to skip." : "Nothing is ticked.",
        );
      accepting = true;
      try {
        await save(
          items.length + (items.length === 1 ? " change" : " changes") + (organize ? ", organized" : ""),
          batchFrom(s, items, organize && !s.organized ? { organized: true } : {}),
        );
        return true;
      } finally {
        accepting = false;
      }
    }

    function renderTopBar() {
      const btns = [
        button("Analyze scene", () => analyze(true), "btn-primary"),
        button("Identify frame", () => run("identify", true, true), "btn-secondary"),
      ];
      if (!s.organized) {
        btns.push(
          button(
            "✓ Mark organized",
            () => save("Organized", { kind: "organized", expected: false, value: true }),
            "btn-outline-success",
          ),
        );
      } else {
        btns.push(pill("✓ Organized", "so-done-pill"));
      }
      if (!inQueue) {
        btns.push(
          button(
            "Open in Queue",
            () => {
              if (!canLeave()) return;
              store("time." + s.id, video()?.currentTime || 0);
              openQueue([s.id]);
            },
            "btn-outline-secondary",
          ),
        );
      }
      topBar.replaceChildren(row(...btns));
    }

    function render() {
      renderTopBar();

      // Missing metadata summary
      const missing = missingSummary(s);
      missingBar.replaceChildren();
      if (missing.length) {
        for (const m of missing) missingBar.append(pill(m, "so-missing-pill"));
      } else {
        missingBar.append(pill("✓ Complete & Organized", "so-done-pill"));
      }

      // Assigned metadata card with removable chips
      metaCard.replaceChildren();
      const fileLine = muted(s.files[0]?.basename || "No file attached");
      fileLine.style.marginBottom = "0.4rem";
      metaCard.append(fileLine);

      // Duplicate warnings (positive conflicts only)
      for (const [kind] of [["performers"], ["tags"]]) {
        for (const [index, x] of s[kind].entries()) {
          for (const other of s[kind].slice(index + 1)) {
            const sharedName = [x.name, ...(x.alias_list || x.aliases || [])].find(
              (name) => same([other], name).length,
            );
            const sharedId = x.stash_ids?.find((a) =>
              other.stash_ids.some((b) => a.endpoint === b.endpoint && a.stash_id === b.stash_id),
            );
            if (!sharedName && !sharedId) continue;
            const evidence = sharedId ? sharedId.endpoint + " #" + sharedId.stash_id : sharedName;
            const sig = Array.from(evidence).reduce((v, ch) => (Math.imul(v, 31) + ch.codePointAt(0)) | 0, 0);
            const key = ["flag", s.id, kind, x.id, other.id].join(".");
            if (read(key, null) === sig) continue;
            const alert = el(
              "div",
              el("strong", "Possible duplicate: "),
              `shared ${sharedId ? "external ID" : "name/alias"} “${evidence}” `,
            );
            alert.className = "alert alert-warning py-1 px-2 mb-2 small d-flex flex-wrap align-items-center gap-2";
            for (const a of [x, other]) {
              alert.append(
                link(a.name + " #" + a.id, "/" + kind + "/" + a.id),
                button(
                  "Remove #" + a.id,
                  () => save("Remove " + a.name, { kind, value: a.id, remove: true }),
                  "btn-outline-danger",
                ),
              );
            }
            alert.append(
              button(
                "Dismiss",
                () => {
                  store(key, sig);
                  alert.remove();
                },
                "btn-outline-secondary",
              ),
            );
            metaCard.append(alert);
          }
        }
      }

      // Studio chip
      const studioGroup = el("div", el("span", "Studio"));
      studioGroup.className = "so-chip-group";
      studioGroup.firstChild.className = "so-chip-label";
      if (s.studio) {
        const chip = el("span", link(s.studio.name, "/studios/" + s.studio.id));
        chip.className = "so-chip";
        const xBtn = el("button", "×");
        xBtn.type = "button";
        xBtn.className = "so-chip-x";
        xBtn.title = "Unlink studio";
        xBtn.onclick = () => save("Clear studio", { kind: "studio_id", expected: s.studio.id, value: null });
        chip.append(xBtn);
        studioGroup.append(chip);
      } else {
        studioGroup.append(muted("None"));
      }
      metaCard.append(studioGroup);

      // Performers & Tags removable chips
      for (const [kind, label] of [
        ["performers", "Performers"],
        ["tags", "Tags"],
      ]) {
        const grp = el("div", el("span", label));
        grp.className = "so-chip-group";
        grp.firstChild.className = "so-chip-label";
        if (!s[kind].length) {
          grp.append(muted("None"));
        } else {
          for (const x of s[kind]) {
            const chip = el("span", link(x.name, "/" + kind + "/" + x.id));
            chip.className = "so-chip";
            const xBtn = el("button", "×");
            xBtn.type = "button";
            xBtn.className = "so-chip-x";
            xBtn.title = "Remove " + x.name;
            xBtn.onclick = () => save("Remove " + x.name, { kind, value: x.id, remove: true });
            chip.append(xBtn);
            grp.append(chip);
          }
        }
        metaCard.append(grp);
      }

      for (const mode in results) draw(mode);
      drawAccept();

      // Title & Description editor fold
      templatesFold.replaceChildren(el("summary", "Title & Description drafts"));
      for (const k of ["title", "details"]) {
        const i = el("textarea");
        i.className = "form-control form-control-sm mb-1";
        i.rows = k === "title" ? 2 : 3;
        i.value = drafts[k]?.value ?? draft(s, options[k]);
        i.placeholder = "Enter " + k;
        const expected = drafts[k] ? drafts[k].expected : s[k];
        i.oninput = () => {
          if (i.value === (expected || "")) delete drafts[k];
          else drafts[k] = { expected, value: i.value };
          keepDrafts();
          drawAccept();
        };
        templatesFold.append(
          muted("Current " + k + ": " + (expected || "Empty")),
          i,
          row(
            button(
              "Save " + k,
              () => {
                if (!i.value.trim()) throw Error("Enter text before saving.");
                return save(k, { kind: k, expected, value: i.value });
              },
              "btn-primary",
            ),
            button(
              "Regenerate",
              () => {
                delete drafts[k];
                keepDrafts();
                render();
              },
              "btn-outline-secondary",
            ),
          ),
        );
      }
    }

    async function run(mode, refresh = false, frame = false) {
      const n = (seq[mode] = (seq[mode] || 0) + 1);
      const out = sections[mode];
      delete results[mode];
      out.replaceChildren(muted(mode === "lookup" ? "Checking databases…" : "Analyzing…"));
      if (mode === "lookup") {
        chosen = 0;
        picked = false;
      }
      waiting.add(mode);
      drawAccept();
      interactive++;
      try {
        const opts = { ...options };
        let label = "Scene analysis";
        if (frame) {
          const v = video();
          if (!v || v.readyState < 2) throw Error("Load the video first.");
          opts.at = v.currentTime;
          try {
            const c = el("canvas");
            c.width = Math.min(1600, v.videoWidth);
            c.height = Math.round((v.videoHeight * c.width) / v.videoWidth);
            c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
            opts.image = c.toDataURL("image/jpeg", 0.9).split(",")[1];
            label = "Captured frame";
          } catch {
            label = "Approximate timestamp (capture blocked)";
          }
          label += " at " + opts.at.toFixed(2) + "s";
        }
        const data = await db.analyze(s, mode, opts, refresh);
        if (!active() || n !== seq[mode]) return;
        results[mode] = { frame, label, data };
        draw(mode);
      } catch (e) {
        if (n === seq[mode]) {
          out.replaceChildren(muted(e.message), button("Retry", () => run(mode, true, frame), "btn-outline-secondary"));
        }
      } finally {
        interactive--;
        if (n === seq[mode]) {
          waiting.delete(mode);
          if (active()) drawAccept();
        }
      }
    }

    const analyze = (refresh) =>
      Promise.all(["lookup", ...Object.keys(modes)].map((m) => run(m, refresh)));
    const markOrganized = () =>
      s.organized ? Promise.resolve() : save("Organized", { kind: "organized", expected: false, value: true });

    for (const [i, k] of ["performers", "tags", "studio"].entries()) {
      grid.children[i].append(searchBox(k));
    }
    grid.children[1].append(
      fold(
        "New / starter tags",
        newTagRow(""),
        ...options.vocabulary
          .split(",")
          .filter((x) => x.trim())
          .map((x) => newTagRow(x.trim())),
      ),
    );

    root.replaceChildren(topBar, missingBar, acceptCard, metaCard, grid, markersFold, templatesFold, settingsBox());
    templatesFold.open = Object.keys(drafts).length > 0;
    render();
    if (options[inQueue ? "queue" : "native"]) analyze(false);

    function canLeave() {
      if (!busy) {
        if (Object.keys(drafts).length && active())
          toast("Unsaved text for this scene was kept. It will be here when you come back.");
        return true;
      }
      toast("Wait for saves to finish before advancing.", { error: true });
      return false;
    }
    canLeave.analyze = () => analyze(true);
    canLeave.identifyFrame = () => run("identify", true, true);
    canLeave.markOrganized = markOrganized;
    canLeave.accept = accept;
    return canLeave;
  }

  // ---------------------------------------------------------------------------
  // Queue Page (/plugins/scene-organizer) with Lookahead & Pagination
  // ---------------------------------------------------------------------------
  function openQueue(ids) {
    store("queue", [...new Set([...ids, ...read("queue", [])])]);
    store("pos", 0);
    store("querySpec", null);
    location.assign(route);
  }

  function queuePage(root) {
    root.className = "so so-page";
    let ids = read("queue", []);
    let pos = read("pos", 0);
    let sourceLabel = read("querySpec", null)?.label || "";
    let canLeave = () => !busy;
    let serial = 0;
    let playing = null;
    let lookaheadToken = 0;

    const topHeader = el("div");
    topHeader.className = "so-queue-top";
    const progressBar = el("div");
    progressBar.className = "so-progress-track";
    const progressFill = el("div");
    progressFill.className = "so-progress-fill";
    progressBar.append(progressFill);

    const navBar = row();
    const layout = el("div");
    layout.className = "so-layout";
    const playerCol = el("div");
    playerCol.className = "so-player-col";
    const reviewCol = el("div");
    layout.append(playerCol, reviewCol);

    // Quick-start queue source picker
    const idInput = field("Scene IDs (comma separated)", ids.slice(0, 50).join(", "));
    const pathInput = field("Folder path (e.g. /media/ToBeProcessed)");
    const filterSelect = el("select");
    filterSelect.className = "form-control form-control-sm";
    filterSelect.style.width = "auto";
    filterSelect.append(el("option", "Saved scene filter…"));
    db.call("filters")
      .then((items) =>
        items.forEach((f) => {
          const o = el("option", f.name);
          o.filter = f;
          filterSelect.append(o);
        }),
      )
      .catch(() => {});

    // Take every matching ID now. Fetching later pages would skip scenes,
    // because organized scenes drop out of the results in the meantime.
    async function loadQuery(where, filter, label) {
      const { scenes } = await db.call("list", {
        where,
        filter: { sort: "created_at", direction: "DESC", ...filter, per_page: -1, page: 1 },
      });
      if (!scenes.length) throw Error("No matching scenes found.");
      replaceQueue([...new Set(scenes.map((x) => x.id))], label);
    }

    const sourceFold = fold(
      "Queue Source" + (sourceLabel ? " • " + sourceLabel : ""),
      row(
        button("Unorganized", () => loadQuery({ organized: false }, {}, "Unorganized"), "btn-primary"),
        button("Missing Performers", () => loadQuery({ performer_count: { value: 0, modifier: "EQUALS" } }, {}, "Missing Performers"), "btn-outline-primary"),
        button("Missing Studio", () => loadQuery({ studio_id: { modifier: "IS_NULL" } }, {}, "Missing Studio"), "btn-outline-primary"),
        button("Missing Tags", () => loadQuery({ tag_count: { value: 0, modifier: "EQUALS" } }, {}, "Missing Tags"), "btn-outline-primary"),
      ),
      row(
        idInput,
        button(
          "Load IDs",
          () => {
            const list = idInput.value.trim().split(/[\s,]+/).filter(Boolean);
            if (!list.length || list.some((x) => !/^\d+$/.test(x))) throw Error("Enter numeric scene IDs.");
            replaceQueue([...new Set(list)], "");
          },
          "btn-secondary",
        ),
      ),
      row(
        pathInput,
        button(
          "Load Folder",
          () => {
            if (!pathInput.value.trim()) throw Error("Enter a folder path.");
            return loadQuery(
              { path: { modifier: "INCLUDES", value: pathInput.value.trim().replace(/\/+$/, "") + "/" } },
              {},
              "Folder: " + pathInput.value.trim(),
            );
          },
          "btn-secondary",
        ),
      ),
      row(
        filterSelect,
        button(
          "Load Filter",
          () => {
            const f = filterSelect.selectedOptions[0]?.filter;
            if (!f?.object_filter) throw Error("Choose a saved filter first.");
            return loadQuery(f.object_filter, f.find_filter || {}, "Filter: " + f.name);
          },
          "btn-secondary",
        ),
      ),
    );
    sourceFold.open = !ids.length;

    const kbdHint = el("div");
    kbdHint.className = "so-kbd-hint";
    kbdHint.innerHTML =
      "Shortcuts: <kbd>Enter</kbd> Save ticked, organize &amp; next · <kbd>[</kbd> Back · <kbd>]</kbd> Next · <kbd>O</kbd> Organize only · <kbd>S</kbd> Skip · <kbd>A</kbd> Analyze · <kbd>F</kbd> Identify frame";
    topHeader.append(el("h4", "Scene Organizer"), kbdHint);
    topHeader.firstChild.style.margin = "0";

    root.append(topHeader, sourceFold, progressBar, navBar, layout);

    function replaceQueue(list, label) {
      if (!canLeave()) return;
      ids = list;
      sourceLabel = label;
      store("queue", ids);
      store("querySpec", { label });
      sourceFold.firstChild.textContent = "Queue Source" + (label ? " • " + label : "");
      sourceFold.open = false;
      show(0);
    }

    // Background lookahead pre-analysis of the next 2 scenes
    async function triggerLookahead(fromPos) {
      if (!options.lookahead || !root.isConnected) return;
      const myToken = ++lookaheadToken;
      const targets = [ids[fromPos + 1], ids[fromPos + 2]].filter(Boolean);
      for (const nextId of targets) {
        if (myToken !== lookaheadToken || !root.isConnected) return;
        while (interactive > 0 && myToken === lookaheadToken && root.isConnected) {
          await new Promise((r) => setTimeout(r, 300));
        }
        if (myToken !== lookaheadToken || !root.isConnected) return;
        try {
          const nextScene = await db.scene(nextId);
          for (const m of ["lookup", ...Object.keys(modes)]) {
            if (myToken !== lookaheadToken || !root.isConnected) return;
            while (interactive > 0 && myToken === lookaheadToken && root.isConnected) {
              await new Promise((r) => setTimeout(r, 300));
            }
            if (myToken !== lookaheadToken || !root.isConnected) return;
            await db.analyze(nextScene, m, { ...options }).catch(() => {});
          }
        } catch {
          // ignore pre-fetch errors silently
        }
      }
    }

    function rememberPlayhead() {
      if (playing?.readyState) store("time." + playing.dataset.id, playing.currentTime);
    }

    async function advanceNext() {
      if (pos + 1 < ids.length) return show(pos + 1);
      toast("Reached the end of the queue!");
    }

    async function show(index) {
      if (!canLeave() || !ids[index]) return;
      rememberPlayhead();
      playing?.pause();
      playing = null;
      pos = index;
      store("pos", pos);

      const id = ids[pos];
      const token = ++serial;
      progressFill.style.width = `${Math.round(((pos + 1) / Math.max(1, ids.length)) * 100)}%`;

      // Jump-to selector
      const jumpSel = el("select");
      jumpSel.className = "form-control form-control-sm";
      jumpSel.style.width = "auto";
      // Keep the list short for big queues.
      ids.slice(Math.max(0, pos - 100), pos + 101).forEach((qid, n) => {
        const i = Math.max(0, pos - 100) + n;
        const skipped = read("skip." + qid, false) ? " (skipped)" : "";
        const opt = el("option", `${i + 1}/${ids.length} • #${qid}${skipped}`);
        opt.value = String(i);
        if (i === pos) opt.selected = true;
        jumpSel.append(opt);
      });
      jumpSel.onchange = () => show(Number(jumpSel.value));

      navBar.replaceChildren(
        muted(`${pos + 1} / ${ids.length}`),
        jumpSel,
        link("Open Scene", "/scenes/" + id, "btn btn-sm btn-outline-secondary"),
      );
      if (pos > 0) navBar.append(button("◀ Back", () => show(pos - 1), "btn-secondary"));

      const hasMore = pos + 1 < ids.length;
      if (hasMore) {
        navBar.append(
          button(
            "Skip",
            () => {
              store("skip." + id, true);
              return advanceNext();
            },
            "btn-outline-secondary",
          ),
          button(
            "Organize & Next (O)",
            async () => {
              if (canLeave.markOrganized) await canLeave.markOrganized();
              return advanceNext();
            },
            "btn-outline-success",
          ),
          button("Next ▶", () => advanceNext(), "btn-primary"),
        );
      } else {
        navBar.append(
          button(
            "✓ Mark Organized",
            () => (canLeave.markOrganized ? canLeave.markOrganized() : undefined),
            "btn-success",
          ),
        );
      }

      playerCol.replaceChildren();
      reviewCol.replaceChildren(muted("Loading scene #" + id + "…"));
      canLeave = () => !busy;

      try {
        const s = await db.scene(id);
        if (serial !== token || !root.isConnected) return;

        const vWrap = el("div");
        vWrap.className = "so-video-frame";
        const v = el("video");
        v.controls = true;
        v.dataset.id = id;
        playing = v;
        v.onloadedmetadata = () => {
          v.currentTime = read("time." + id, 0);
        };
        v.onpause = () => store("time." + id, v.currentTime);
        v.src = s.paths.stream;
        vWrap.append(v);

        const jumpPct = (pct) => {
          if (v.duration) v.currentTime = v.duration * pct;
        };
        const playerControls = el(
          "div",
          row(
            button("🎯 Identify Frame (F)", () => canLeave.identifyFrame?.(), "btn-primary"),
            button("-10s", () => { v.currentTime = Math.max(0, v.currentTime - 10); }, "btn-outline-secondary"),
            button("+10s", () => { v.currentTime = Math.min(v.duration || 1e9, v.currentTime + 10); }, "btn-outline-secondary"),
          ),
          row(
            button("25%", () => jumpPct(0.25), "btn-outline-secondary"),
            button("50%", () => jumpPct(0.5), "btn-outline-secondary"),
            button("75%", () => jumpPct(0.75), "btn-outline-secondary"),
          ),
        );
        playerControls.className = "so-player-bar";

        const heading = el("h5", s.title || s.files[0]?.basename || "#" + id);
        heading.style.margin = "0.25rem 0 0";
        playerCol.append(vWrap, playerControls, heading);

        canLeave = review(reviewCol, s, true, (updated) => {
          heading.textContent = updated.title || updated.files[0]?.basename || "#" + updated.id;
        });

        canLeave.saveAndNext = async () => {
          if ((await canLeave.accept(true)) && serial === token) await advanceNext();
        };

        // Kick off background pre-analysis of next 2 scenes after current starts
        setTimeout(() => triggerLookahead(pos), 800);
      } catch (e) {
        if (token === serial) {
          reviewCol.replaceChildren(muted(e.message), button("Retry", () => show(index), "btn-secondary"));
        }
      }
    }

    const onKeyDown = (e) => {
      if (
        !root.isConnected ||
        e.repeat ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (["INPUT", "TEXTAREA", "SELECT"].includes(e.target?.tagName) && e.target.type !== "checkbox")
      )
        return;
      const failed = (err) => {
        if (!err.shown) toast(err.message, { error: true });
      };
      if (e.key === "Enter") {
        // Enter on a focused button or link keeps its normal meaning.
        if (e.target?.closest?.("button, a, summary, video")) return;
        e.preventDefault();
        canLeave.saveAndNext?.().catch(failed);
      } else if (e.key === "[" && pos > 0) {
        e.preventDefault();
        show(pos - 1);
      } else if (e.key === "]") {
        e.preventDefault();
        advanceNext();
      } else if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        store("skip." + ids[pos], true);
        advanceNext();
      } else if (e.key === "o" || e.key === "O") {
        e.preventDefault();
        Promise.resolve(canLeave.markOrganized?.()).then(() => advanceNext())
          .catch(failed);
      } else if (e.key === "a" || e.key === "A") {
        e.preventDefault();
        canLeave.analyze?.();
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        canLeave.identifyFrame?.();
      }
    };
    document.addEventListener("keydown", onKeyDown);

    if (ids.length) {
      pos = Math.min(Math.max(0, pos), ids.length - 1);
      show(pos);
    } else {
      reviewCol.replaceChildren(muted("Pick a preset above (e.g. Unorganized) to start reviewing."));
    }

    return () => {
      lookaheadToken++;
      document.removeEventListener("keydown", onKeyDown);
      rememberPlayhead();
      playing?.pause();
    };
  }

  // ---------------------------------------------------------------------------
  // Route, Settings -> Tools, Scene Tab, and /scenes Toolbar Registration
  // ---------------------------------------------------------------------------
  // Stash resets the title shortly after a page change, so it is kept while the page is open.
  function useTabTitle() {
    api.React.useLayoutEffect(() => {
      const site = () => document.title.split(" | ").pop() || "Stash";
      const apply = () => {
        const title = "Scene Organizer | " + site();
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
    const ref = api.React.useRef(null);
    api.React.useEffect(() => queuePage(ref.current), []);
    return api.React.createElement("div", { ref });
  }
  api.register.route(route, Page);

  try {
    api.patch.before("SettingsToolsSection", (props) => {
      const Setting = api.components?.Setting;
      const Button = api.libraries?.Bootstrap?.Button;
      const Link = api.libraries?.ReactRouterDOM?.Link;
      if (!Setting) return props;
      const btnEl = Button
        ? api.React.createElement(Button, { variant: "primary" }, "Scene Organizer")
        : api.React.createElement("button", { className: "btn btn-primary", type: "button" }, "Scene Organizer");
      const headingEl = Link
        ? api.React.createElement(Link, { to: route }, btnEl)
        : api.React.createElement("a", { href: route }, btnEl);
      return [
        {
          children: api.React.createElement(
            api.React.Fragment,
            null,
            props.children,
            api.React.createElement(Setting, {
              heading: headingEl,
              subHeading: "Review StashNet suggestions and triage unorganized scenes in a dedicated queue.",
            }),
          ),
        },
      ];
    });
  } catch {
    // ignore if SettingsToolsSection is unavailable
  }

  const {
    React,
    libraries: {
      Bootstrap: { Nav, Tab },
    },
  } = api;
  const h = React.createElement;
  const eventKey = "scene-organizer-panel";

  function OrganizerPanel({ id }) {
    const ref = React.useRef(null);
    React.useEffect(() => {
      const root = ref.current;
      let disposed = false;
      async function load() {
        root.replaceChildren(muted("Loading scene…"));
        try {
          const scene = await db.scene(id);
          if (!disposed) review(root, scene, false);
        } catch (e) {
          if (!disposed) root.replaceChildren(muted(e.message), button("Retry", load, "btn-secondary"));
        }
      }
      load();
      return () => {
        disposed = true;
      };
    }, [id]);
    return h("div", { className: "so p-2", ref });
  }

  api.patch.before("ScenePage.Tabs", (props) => [
    {
      ...props,
      children: h(
        React.Fragment,
        null,
        props.children,
        h(Nav.Item, null, h(Nav.Link, { eventKey }, "Organizer")),
      ),
    },
  ]);

  api.patch.before("ScenePage.TabContent", (props) => [
    {
      ...props,
      children: h(
        React.Fragment,
        null,
        props.children,
        h(Tab.Pane, { eventKey, unmountOnExit: false }, h(OrganizerPanel, { key: props.scene.id, id: props.scene.id })),
      ),
    },
  ]);

  // Clean native toolbar buttons on /scenes
  let mount;
  function attach() {
    const target =
      location.pathname === "/scenes"
        ? document.querySelector(".btn-toolbar, .filter-container")
        : null;
    if (mount?.isConnected && target) return;
    mount?.remove();
    if (!target) return;

    const root = (mount = el("div"));
    root.className = "so-scenes-bar";
    root.append(
      button(
        "Organize visible",
        () => {
          const cards = [...document.querySelectorAll(".scene-card")];
          const selected = cards.filter((c) => c.matches(".selected") || c.querySelector("input:checked"));
          const list = (selected.length ? selected : cards)
            .map((c) => c.querySelector('a[href*="/scenes/"]')?.pathname.match(/^\/scenes\/(\d+)/)?.[1])
            .filter(Boolean);
          if (!list.length) throw Error("No visible scenes to organize.");
          openQueue(list);
        },
        "btn-secondary",
      ),
      button("Organizer Queue", () => location.assign(route), "btn-outline-secondary"),
    );
    target.append(root);
  }

  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      attach();
    }, 150);
  }
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  schedule();
})();
