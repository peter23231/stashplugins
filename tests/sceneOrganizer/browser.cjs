const { chromium } = require("playwright-core"),
  assert = require("node:assert/strict");
const { queries } = require("../../plugins/sceneOrganizer/organizer");
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME });
  try {
    const p = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    p.setDefaultTimeout(4000);
    const errors = [],
      edits = [],
      asked = [],
      lists = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const scenes = Array.from({ length: 250 }, (_, i) => String(i + 1)).map((id) => ({
      id, title: "", code: "", details: "", date: null, urls: [], stash_ids: [],
      files: [{ id, basename: id + "_1080p.mp4", path: "/m/" + id + "_1080p.mp4", duration: 99, fingerprints: [{ type: "oshash", value: "h" + id }] }],
      paths: { stream: "/stream" }, tags: [], performers: [], scene_markers: [], studio: null, organized: false,
    }));
    const boxes = ["https://theporndb.net/graphql", "https://fansdb.cc/graphql", "https://stashdb.org/graphql"]
      .map((endpoint, i) => ({ endpoint, name: ["ThePornDB", "FansDB", "StashDB"][i] }));
    const names = { 7: "Sky", 8: "Blue", 4: "Lake", 70: "Nova" };
    const found = (id, extra) => ({
      title: "Title " + id, date: "2024-05-01", details: "", urls: [], duration: 99, remote_site_id: "r" + id,
      fingerprints: [{ algorithm: "OSHASH", hash: "h" + id, duration: 99, submissions: 2 }],
      studio: { stored_id: "4", name: "Lake" },
      performers: [{ stored_id: null, name: "Nova", remote_site_id: "n" }],
      tags: [{ stored_id: "8", name: "Blue" }], ...extra,
    });
    let failEdit = false;
    await p.route("**/*", async (route) => {
      const req = route.request();
      if (!req.url().endsWith("/graphql"))
        return route.fulfill({ contentType: "text/html", body: '<main></main><div class="scene-toolbar"></div>' });
      const { query, variables: v } = req.postDataJSON(),
        k = Object.keys(queries).find((k) => queries[k] === query);
      const send = (x) => route.fulfill({ json: { data: { [k]: x } } });
      const reject = () => route.fulfill({ json: { errors: [{ message: "Offline" }] } });
      if (k === "scene") return send(scenes.find((s) => s.id === v.id));
      if (k === "filters") return send([]);
      if (k === "tags") return send({ tags: [] });
      if (k === "total") return send({ count: 250 });
      if (k === "boxes") return send({ general: { stashBoxes: boxes } });
      if (k === "lookup") {
        const id = v.input.scene_id,
          name = boxes.find((b) => b.endpoint === v.source.stash_box_endpoint).name;
        asked.push(name + id);
        if (id === "1" && name === "StashDB") return send([found(id)]);
        if (id === "2" && name === "ThePornDB")
          return send([found(id, { fingerprints: [{ algorithm: "PHASH", hash: "x", duration: 500, submissions: 1 }], duration: 500 })]);
        return send([]);
      }
      if (k === "list") {
        lists.push(v.filter);
        return send({ count: 250, scenes: scenes.filter((s) => !s.organized).map(({ id }) => ({ id })) });
      }
      if (k === "net")
        return send({
          faces: [{ matches: [{ id: "7", name: "Sky", score: 0.95 }] }],
          results: [], items: [{ guess: { id: "4", name: "Lake" }, text: ["Lake"] }], markers: [],
        });
      if (k === "performers") return send({ performers: v.ids ? [{ id: "7", name: "Sky" }] : [] });
      if (k === "person") return send({ id: "70" });
      if (k === "edit") {
        if (failEdit) {
          failEdit = false;
          return reject();
        }
        edits.push(v.input);
        const s = scenes.find((s) => s.id === v.input.id);
        const { performer_ids, tag_ids, studio_id, ...rest } = v.input;
        const list = (ids) => ids.map((id) => ({ id, name: names[id], stash_ids: [], aliases: [] }));
        Object.assign(s, rest);
        if (performer_ids) s.performers = list(performer_ids);
        if (tag_ids) s.tags = list(tag_ids);
        if (studio_id !== undefined) s.studio = studio_id && list([studio_id])[0];
        return send({ id: s.id });
      }
      errors.push("Unexpected " + k);
      return reject();
    });
    const bundle = require("esbuild").buildSync({
      stdin: {
        contents: `
        const React=require("react"), dom=require("react-dom"), Bootstrap=require("react-bootstrap")
        const {Nav,Tab}=Bootstrap,h=React.createElement,patches={}
        const mount=node=>dom.render(node,document.querySelector("main"))
        // Stand-in for Stash's Apollo cache.
        window.refreshed=[]
        const apollo={query:async q=>{refreshed.push([q.variables.id,q.fetchPolicy])},cache:{modify(){}}}
        window.PluginApi={React,GQL:{FindSceneDocument:{}},utils:{StashService:{getClient:()=>apollo}},libraries:{Bootstrap},patch:{before:(name,fn)=>patches[name]=fn},
          register:{route:(url,fn)=>{if(url===location.pathname)mount(h(fn))}}}
        window.scene=id=>{
          const patch=(name,children)=>patches["ScenePage."+name]({scene:{id},children})[0].children
          mount(h(Tab.Container,{defaultActiveKey:"details",transition:false},
            h(React.Fragment,null,
              h(Nav,{variant:"tabs"},patch("Tabs",h(Nav.Link,{eventKey:"details"},"Details"))),
              h(Tab.Content,null,patch("TabContent",h(Tab.Pane,{eventKey:"details"},"Original details"))))))
        }`,
        resolveDir: process.cwd(),
      },
      nodePaths: require("module").globalPaths,
      write: false,
      bundle: true,
    }).outputFiles[0].text;
    async function open(path) {
      await p.goto("http://example.test" + path);
      await p.addScriptTag({ content: bundle });
      await p.addStyleTag({ content: "body{background:#202b33;color:#f5f8fa;font-family:sans-serif}.tab-pane:not(.active){display:none}" });
      await p.addStyleTag({ path: "plugins/sceneOrganizer/organizer.css" });
      for (const f of ["organizer", "review"]) await p.addScriptTag({ path: "plugins/sceneOrganizer/" + f + ".js" });
      if (path.startsWith("/scenes/")) {
        await p.evaluate((id) => window.scene(id), path.split("/").pop());
        await p.getByText("Organizer", { exact: true }).click();
      }
    }
    const btn = (name) => p.getByRole("button", { name });
    const tick = (name) => p.getByRole("checkbox", { name, exact: true });
    const at = (n) => p.getByText(n + " / 250", { exact: true }).waitFor();

    // Loading a preset takes all matching scenes at once.
    await open("/plugins/scene-organizer");
    assert.equal(await p.title(), "Scene Organizer | Stash");
    // Stash writes its own title after a route change.
    await p.evaluate(() => (document.title = "Stash"));
    await p.waitForFunction(() => document.title === "Scene Organizer | Stash");
    await btn("Unorganized").click();
    await at(1);
    assert.deepEqual(lists.map((f) => f.per_page), [-1]);

    // The first database with a match wins and one key saves it all.
    await btn(/Save 6, organize/).waitFor();
    assert(asked.includes("StashDB1") && !asked.includes("FansDB1"));
    assert.equal(await tick("Performer: Sky").isChecked(), false);
    if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT, fullPage: true });
    failEdit = true;
    await p.keyboard.press("Enter");
    await p.getByText(/failed: Offline/).waitFor();
    await at(1);
    await p.keyboard.press("Enter");
    await at(2);
    assert.equal(edits.length, 1);
    assert.deepEqual(scenes[0].performers.map((x) => x.id), ["70"]);
    assert.equal(scenes[0].title, "Title 1");
    assert.equal(scenes[0].organized, true);

    // A doubtful ThePornDB match is shown but not ticked. StashNet fills in.
    await p.getByText(/Check this/).waitFor();
    assert(asked.indexOf("FansDB2") < asked.indexOf("ThePornDB2"));
    await btn(/Save 1, organize/).waitFor();
    assert.equal(await tick("Title: Title 2").isChecked(), false);
    assert.equal(await tick("Performer: Sky").isChecked(), true);
    if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT.replace(".png", "-2.png"), fullPage: true });

    // Edits survive leaving, and Enter with nothing ticked does not organize.
    await p.getByText("Title & Description drafts", { exact: true }).click();
    await p.getByPlaceholder("Enter title").fill("My title");
    await btn("Next ▶").click();
    await at(3);
    await p.locator("h5").click();
    await tick("Performer: Sky").click();
    await p.keyboard.press("Enter");
    await p.getByText(/Nothing is ticked/).waitFor();
    assert.equal(scenes[2].organized, false);
    await p.locator("h5").click();
    await p.keyboard.press("[");
    await at(2);
    assert.equal(await p.getByPlaceholder("Enter title").inputValue(), "My title");
    await btn(/Save 2, organize/).click();
    await at(3);
    assert.equal(scenes[1].title, "My title");
    await btn("Undo").last().click();
    await p.waitForFunction(() => [...document.querySelectorAll(".so-toast")].some((x) => /Undid/.test(x.textContent)));
    assert.deepEqual([scenes[1].organized, scenes[1].performers.length], [false, 0]);

    // Same list on a scene page, without automatic analysis.
    const before = asked.length;
    await open("/scenes/5");
    assert.equal(await p.title(), ""); // Scene pages keep Stash's own title.
    await btn("Analyze scene").waitFor();
    assert.equal(asked.length, before);
    await btn("Analyze scene").click();
    await btn("Save only").click();
    await p.getByText("Saved: 1 change").waitFor();
    assert.equal(scenes[4].organized, false);
    assert.deepEqual(await p.evaluate(() => window.refreshed), [["5", "network-only"]]);
    assert.deepEqual(errors, []);
    console.log("Browser review passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
