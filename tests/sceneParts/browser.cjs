// Runs the plugin inside a real Stash. Set STASH_BIN to a stash-linux binary and
// NODE_PATH to a folder with playwright. Needs ffmpeg.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { STASH_BIN, SCREENSHOTS, CHROMIUM_PATH } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const request = (url) => async (query, variables) => {
  const response = await fetch(url + "/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = await response.json();
  if (body.errors) throw Error(JSON.stringify(body.errors));
  return body.data;
};
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    const result = await check().catch(() => null);
    if (result) return result;
    await sleep(200);
  }
  throw Error("Timed out: " + what);
}

// Each section has its own Stash, so they can run at the same time.
async function main(section, index) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scene-parts-"));
  const port = 20000 + (process.pid % 10000) * 3 + index;
  const url = "http://127.0.0.1:" + port;
  const gql = request(url);
  const dir = (name) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    return path.join(root, name);
  };
  const media = dir("media");
  const names = [
    "Lake House Part 1",
    "Lake House Part 2",
    "Lake House Part 3",
    "Red Barn",
    "Red Barn 2",
    "Lonely",
    ...(section === "linkAll"
      ? ["S01E01", "S01E02", "S01E03", "S02E01", "S02E02"].map(
          (x) => "Cage - " + x,
        )
      : []),
    "Zebra finale",
  ];
  names.forEach((name, i) =>
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=320x180:rate=10,hue=h=${i * 25}`,
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      path.join(media, name + ".mp4"),
    ]),
  );
  fs.cpSync(
    path.join(__dirname, "../../plugins/sceneParts"),
    path.join(dir("plugins"), "sceneParts"),
    { recursive: true },
  );
  // JSON is valid YAML.
  fs.writeFileSync(
    path.join(root, "config.yml"),
    JSON.stringify({
      host: "127.0.0.1",
      port,
      stash: [{ path: media }],
      database: path.join(root, "stash.sqlite"),
      generated: dir("generated"),
      cache: dir("cache"),
      blobs_path: dir("blobs"),
      blobs_storage: "FILESYSTEM",
      plugins_path: path.join(root, "plugins"),
      jwt_secret_key: "a".repeat(32),
      session_store_key: "b".repeat(32),
    }),
  );
  const server = spawn(
    STASH_BIN,
    ["--nobrowser", "-c", path.join(root, "config.yml")],
    { stdio: "ignore", cwd: root },
  );
  let browser;
  try {
    await until(async () => {
      const { systemStatus } = await gql("{systemStatus{status}}");
      if (systemStatus.status === "OK") return true;
      await gql('mutation{migrate(input:{backupPath:""})}');
    }, "Stash start");
    await gql("mutation{metadataScan(input:{scanGenerateCovers:true})}");
    await until(
      async () => !(await gql("{jobQueue{id}}")).jobQueue?.length,
      "scan",
    );
    const { scenes } = (
      await gql(
        "{findScenes(filter:{per_page:-1}){scenes{id files{basename}}}}",
      )
    ).findScenes;
    assert.equal(scenes.length, names.length);
    const id = (name) =>
      scenes.find((s) => s.files[0].basename === name + ".mp4").id;
    const groups = async () =>
      (
        await gql(
          "{findGroups(filter:{per_page:-1}){groups{id name scenes{id groups{group{id} scene_index}}}}}",
        )
      ).findGroups.groups;
    const order = async (name) => {
      const group = (await groups()).find((g) => g.name === name);
      return (
        group &&
        group.scenes
          .map((s) => [
            names.find((n) => id(n) === s.id),
            s.groups.find((g) => g.group.id === group.id).scene_index,
          ])
          .sort((a, b) => a[1] - b[1])
      );
    };
    // An unrelated group has to survive every change.
    const other = (
      await gql('mutation{groupCreate(input:{name:"Favorites"}){id}}')
    ).groupCreate.id;
    await gql("mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}", {
      i: {
        id: id("Lake House Part 1"),
        groups: [{ group_id: other, scene_index: 7 }],
      },
    });

    browser = await chromium.launch({
      executablePath: CHROMIUM_PATH || undefined,
    });
    const p = await browser.newPage({
      viewport: { width: 1400, height: 1000 },
    });
    p.setDefaultTimeout(8000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.on(
      "console",
      (m) =>
        m.type() === "error" &&
        /Warning|Invariant/.test(m.text()) &&
        errors.push(m.text()),
    );
    const shot = (name) =>
      SCREENSHOTS && p.screenshot({ path: `${SCREENSHOTS}/${name}.png` });
    const openParts = () =>
      p.getByRole("tab", { name: "Parts", exact: true }).click();
    const at = (name) =>
      p.waitForURL((u) => u.pathname === "/scenes/" + id(name));
    const linkLake = async () => {
      const { id: group } = (
        await gql(
          'mutation{groupCreate(input:{name:"Lake House",custom_fields:{scene_parts:true}}){id}}',
        )
      ).groupCreate;
      for (const n of [1, 2, 3])
        await gql("mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}", {
          i: {
            id: id("Lake House Part " + n),
            groups: [
              { group_id: group, scene_index: n },
              ...(n === 1 ? [{ group_id: other, scene_index: 7 }] : []),
            ],
          },
        });
    };
    const sections = {
      async suggestions() {
        await p.goto(url + "/settings?tab=tools");
        await p.getByRole("link", { name: "Scene Parts" }).first().click();
        await p.getByRole("button", { name: "Near certain (1)" }).waitFor();
        await p.getByRole("button", { name: "Possible (1)" }).waitFor();
        await shot("suggestions");
        const card = p
          .locator(".scp-card")
          .filter({ hasText: "Lake House Part 1" });
        await card.getByLabel("Include Lake House Part 3").uncheck();
        await card.getByRole("button", { name: "Link 2 scenes" }).click();
        await p.getByText("Adds to").waitFor();
        assert.deepEqual(await order("Lake House"), [
          ["Lake House Part 1", 1],
          ["Lake House Part 2", 2],
        ]);
        await card.getByLabel("Include Lake House Part 3").check();
        await card.getByRole("button", { name: "Link 1 scene" }).click();
        await p.getByRole("button", { name: "Near certain (0)" }).waitFor();
        assert.equal((await order("Lake House")).length, 3);
        assert.deepEqual(await order("Favorites"), [["Lake House Part 1", 7]]);
        // Ignore and restore
        await p.getByRole("button", { name: "Ignore", exact: true }).click();
        await p.getByText("Nothing to show here.").waitFor();
        await p.reload();
        await p.getByRole("button", { name: "Ignored (1)" }).click();
        await p.getByRole("button", { name: "Suggest again" }).click();
        await p.getByRole("button", { name: "Possible (1)" }).waitFor();
      },
      async linkAll() {
        // One group exists already and gets its missing part.
        const g = (
          await gql('mutation{groupCreate(input:{name:"Lake House"}){id}}')
        ).groupCreate.id;
        for (const n of [1, 2])
          await gql(
            "mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}",
            {
              i: {
                id: id("Lake House Part " + n),
                groups: [{ group_id: g, scene_index: n }],
              },
            },
          );
        await p.goto(url + "/plugins/scene-parts");
        const cage = p
          .locator(".scp-card")
          .filter({ hasText: "Cage - S01E01" });
        await cage.getByLabel("Name for these parts").fill("Cage season 1");
        await cage.getByLabel("Include Cage - S01E03").uncheck();
        const messages = [];
        p.on("dialog", (d) => (messages.push(d.message()), d.accept()));
        await p
          .getByRole("button", { name: "Link all", exact: true })
          .waitFor();
        assert.equal(await p.locator(".scp-card").count(), 4);
        await shot("tabs");
        await p.getByRole("button", { name: "Possible (1)" }).click();
        await p.getByRole("button", { name: "Link all possible" }).waitFor();
        assert.equal(await p.locator(".scp-card").count(), 1);
        // Ticks and names survive changing tabs.
        await p.getByRole("button", { name: "Near certain (3)" }).click();
        await p.getByRole("button", { name: "Link all near certain" }).click();
        await p.getByText("Linked 5 scenes in 3 groups.").waitFor();
        await shot("link-all");
        assert.match(messages[0], /^Link 5 scenes from 3 suggestions\?/);
        assert.deepEqual(await order("Cage season 1"), [
          ["Cage - S01E01", 1],
          ["Cage - S01E02", 2],
        ]);
        assert.deepEqual(
          (await order("Cage - S02")).map((x) => x[1]),
          [1, 2],
        );
        assert.equal((await order("Lake House")).length, 3);
        assert.equal(await order("Red Barn"), undefined);
        await p.getByRole("button", { name: "Undo" }).click();
        await p.getByText("Undid 3 of 3.").waitFor();
        assert.equal(await order("Cage season 1"), undefined);
        assert.equal((await order("Lake House")).length, 2);
        assert.equal((await groups()).length, 2);

        // The filter limits it. A failure is shown and the rest goes on.
        await p.getByLabel("Filter by name").fill("cage");
        await p.getByRole("button", { name: "Near certain (2)" }).click();
        let failed = false;
        await p.route("**/graphql", (route) => {
          const body = route.request().postData() || "";
          if (!failed && body.includes("ScenePartsCreate")) {
            failed = true;
            return route.fulfill({
              json: { errors: [{ message: "Disk full" }] },
            });
          }
          return route.continue();
        });
        await p.getByRole("button", { name: "Link all near certain" }).click();
        await p.getByText(/^Linked \d scenes in 1 group\.$/).waitFor();
        await p.getByText(/Cage.*Disk full/).waitFor();
        assert.equal((await groups()).length, 3);
        assert.equal((await order("Lake House")).length, 2);
      },
      async details() {
        const make = async (kind, name) =>
          (await gql(`mutation{${kind}Create(input:{name:"${name}"}){id}}`))[
            kind + "Create"
          ].id;
        const [shared, single, own] = [
          await make("tag", "Shared"),
          await make("tag", "Single"),
          await make("tag", "Own"),
        ];
        const studio = await make("studio", "Lake Studio");
        for (const n of [1, 2, 3])
          await gql(
            "mutation($i:SceneUpdateInput!){sceneUpdate(input:$i){id}}",
            {
              i: {
                id: id("Lake House Part " + n),
                studio_id: studio,
                date: "2020-01-0" + n,
                tag_ids: n === 1 ? [shared, single] : [shared],
              },
            },
          );
        const look = async (name) => {
          const { groups } = (
            await gql(
              "{findGroups(filter:{per_page:-1}){groups{name date duration front_image_path studio{name} tags{name}}}}",
            )
          ).findGroups;
          const g = groups.find((x) => x.name === name);
          const bytes = async (u) =>
            Buffer.from(await (await fetch(u)).arrayBuffer()).toString(
              "base64",
            );
          let cover = g.front_image_path.includes("default=true")
            ? "none"
            : "other";
          if (cover === "other")
            for (const s of scenes)
              if (
                (await bytes(g.front_image_path)) ===
                (await bytes(`${url}/scene/${s.id}/screenshot`))
              )
                cover = names.find((n) => id(n) === s.id);
          return [
            cover,
            g.date,
            g.duration,
            g.studio?.name ?? null,
            g.tags.map((t) => t.name),
          ];
        };
        // Groups from before: one made here, one by hand, one with its own details.
        await linkLake();
        await gql(
          "mutation($s:ID!,$g:ID!){sceneUpdate(input:{id:$s,groups:[{group_id:$g,scene_index:1}]}){id}}",
          { s: id("Lonely"), g: other },
        );
        p.on("dialog", (d) => d.accept());
        await p.goto(url + "/plugins/scene-parts");
        await p.getByRole("button", { name: "Fill in group details" }).click();
        await p.getByText("Filled in 1 group.").waitFor();
        assert.deepEqual(await look("Lake House"), [
          "Lake House Part 1",
          "2020-01-01",
          6,
          "Lake Studio",
          ["Shared"],
        ]);
        assert.deepEqual(await look("Favorites"), [
          "none",
          null,
          null,
          null,
          [],
        ]);
        await p.getByRole("button", { name: "Fill in group details" }).click();
        await p.getByText("Filled in 0 groups.").waitFor();

        // New groups get it at once.
        await p.getByRole("button", { name: "Link 2 scenes" }).click();
        await p.getByText("Nothing to show here.").waitFor();
        assert.deepEqual(await look("Red Barn"), [
          "Red Barn",
          null,
          4,
          null,
          [],
        ]);
        await p.goto(url + "/groups");
        await p.getByText("Red Barn").first().waitFor();
        await p.waitForLoadState("networkidle");
        await shot("groups");

        // Another first part brings its cover and date. Own changes stay.
        const g = (await groups()).find((x) => x.name === "Lake House").id;
        await gql("mutation($i:GroupUpdateInput!){groupUpdate(input:$i){id}}", {
          i: { id: g, tag_ids: [own] },
        });
        await p.goto(url + "/scenes/" + id("Lake House Part 2"));
        await openParts();
        await p
          .getByRole("button", { name: "Move Lake House Part 2 up" })
          .click();
        const bar = p.getByRole("navigation", { name: "Parts of Lake House" });
        await bar.getByText("Part 1 of 3").waitFor();
        await until(
          async () => (await look("Lake House"))[1] === "2020-01-02",
          "new date",
        );
        assert.deepEqual(await look("Lake House"), [
          "Lake House Part 2",
          "2020-01-02",
          6,
          "Lake Studio",
          ["Own"],
        ]);
        const pixel =
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        await gql("mutation($i:GroupUpdateInput!){groupUpdate(input:$i){id}}", {
          i: { id: g, front_image: pixel },
        });
        await p
          .getByRole("button", { name: "Unlink Lake House Part 2" })
          .click();
        await until(
          async () => (await look("Lake House"))[2] === 4,
          "new duration",
        );
        assert.deepEqual(await look("Lake House"), [
          "other",
          "2020-01-01",
          4,
          "Lake Studio",
          ["Own"],
        ]);
      },
      async navigation() {
        await linkLake();
        await p.goto(url + "/scenes/" + id("Lake House Part 1"));
        const bar = p.getByRole("navigation", { name: "Parts of Lake House" });
        await bar.getByText("Part 1 of 3").waitFor();
        assert.equal(await p.locator(".scp-bar").count(), 1);
        await bar.getByRole("link", { name: "Next" }).click();
        await at("Lake House Part 2");
        await bar.getByText("Part 2 of 3").waitFor();
        await shot("scene");
        assert.equal(await p.getByRole("tab", { name: "Queue" }).count(), 1);
        await bar.getByRole("link", { name: "Next" }).click();
        await bar.getByText("Part 3 of 3").waitFor();
        assert.equal(await bar.getByRole("link", { name: "Next" }).count(), 0);
        await bar.getByRole("link", { name: "Previous" }).click();
        await bar.getByText("Part 2 of 3").waitFor();

        // Order, add and remove
        await openParts();
        await p
          .getByRole("button", { name: "Move Lake House Part 2 up" })
          .click();
        await bar.getByText("Part 1 of 3").waitFor();
        assert.deepEqual(
          (await order("Lake House")).map((x) => x[0][16]),
          ["2", "1", "3"],
        );
        await p.getByLabel("Add a scene to Lake House").fill("zebra");
        await p.getByRole("button", { name: "Add Zebra finale" }).click();
        await bar.getByText("Part 1 of 4").waitFor();
        await shot("editor");
        assert.deepEqual((await order("Lake House")).at(-1), [
          "Zebra finale",
          4,
        ]);
        await p.getByRole("button", { name: "Unlink Zebra finale" }).click();
        await bar.getByText("Part 1 of 3").waitFor();
        p.once("dialog", (d) => d.accept());
        await p.getByRole("button", { name: "Unlink all" }).click();
        await bar.waitFor({ state: "detached" });
        assert.equal(await order("Lake House"), undefined);
        assert.deepEqual(await order("Favorites"), [["Lake House Part 1", 7]]);
      },
      async byHand() {
        await p.goto(url + "/scenes/" + id("Lonely"));
        await openParts();
        await p.getByLabel("Search for another part").fill("zebra");
        await p.getByRole("button", { name: "Add Zebra finale" }).click();
        await p
          .getByRole("navigation", { name: "Parts of Lonely" })
          .getByText("Part 1 of 2")
          .waitFor();
        p.once("dialog", (d) => d.accept());
        await p.getByRole("button", { name: "Unlink Lonely" }).click();
        await p.locator(".scp-bar").waitFor({ state: "detached" });
        assert.equal(await order("Lonely"), undefined);
        await p.goto(url + "/scenes/" + id("Red Barn 2"));
        await openParts();
        await p.getByRole("button", { name: "Link 2 scenes" }).click();
        await p.getByText("Part 2 of 2").waitFor();
        assert.deepEqual(await order("Red Barn"), [
          ["Red Barn", 1],
          ["Red Barn 2", 2],
        ]);
        await p.setViewportSize({ width: 390, height: 844 });
        await shot("phone");
      },
    };
    try {
      // A new Stash shows its release notes first.
      await p.goto(url);
      await p.getByRole("button", { name: "Close" }).click();
      await sections[section]();
      assert.deepEqual(errors, []);
    } catch (e) {
      await shot("failed-" + section);
      throw e;
    }
  } finally {
    await browser?.close();
    server.kill();
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

Promise.allSettled(
  ["suggestions", "linkAll", "details", "navigation", "byHand"].map(main),
).then((results) => {
  for (const r of results) if (r.reason) console.error(r.reason);
  if (results.some((r) => r.reason)) process.exitCode = 1;
  else console.log("Passed");
});
