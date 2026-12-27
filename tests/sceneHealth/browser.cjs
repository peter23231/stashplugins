// Run with playwright-core, React 18, ReactDOM 18 and CHROMIUM_PATH.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const path = require("node:path");
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  try {
    const p = await b.newPage();
    p.setDefaultTimeout(4000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    for (const name of ["react", "react-dom"]) {
      await p.addScriptTag({
        path: path.join(
          path.dirname(require.resolve(name)),
          "umd",
          name + ".production.min.js",
        ),
      });
    }
    await p.evaluate(() => {
      window.calls = [];
      window.PluginApi = {
        React,
        register: {
          route: (route, view) => {
            window.View = view;
          },
        },
        components: {
          Setting: ({ heading }) =>
            React.createElement("section", null, heading),
        },
        patch: {
          before(name, patch) {
            window.tools = patch;
          },
        },
      };
      window.fetch = async (_, options) => {
        const { query, variables } = JSON.parse(options.body);
        calls.push({ query, variables });
        const row = {
          path: "/synthetic/test.mp4",
          scene: "42",
          status: "broken",
          at: 328,
          duration: 600,
          detail: "Invalid NAL",
          damage: { lost: 90, count: 1, spans: [[328, 418]] },
          good: "/synthetic/copy.mkv",
          ignored: 0,
          level: "smart",
          checked: 1798390000,
        };
        const glitch = {
          ...row,
          path: "/synthetic/glitch.ts",
          scene: "43",
          status: "glitchy",
          at: 99,
          damage: { lost: 1, count: 1, spans: [[99, 100]] },
          good: null,
        };
        const cut = {
          ...row,
          path: "/synthetic/cut.avi",
          scene: "42",
          damage: { lost: 180, count: 1, spans: [[420, 600]] },
          good: null,
        };
        const args = variables?.args || {};
        const rows = args.status === "fine" ? [] : [row, cut, glitch];
        let result = {
          info: { desktops: [{ root: "/media", gpu: 1 }] },
          total: rows.length && 60,
          counts: { broken: 2, glitchy: 58, ignored: 4 },
          levels: { broken: { deep: 2 }, glitchy: { smart: 58 } },
          rows,
        };
        if (variables.id === "stashnet")
          result = { copies: [{ type: "scene", id: "88" }] };
        if (args.mode === "select")
          result = {
            files: Array.from({ length: 60 }, (_, n) => ({
              path: "/synthetic/" + n,
              scene: String(n >> 1),
            })),
          };
        if (args.mode === "ignore") result = { ok: true };
        const data = {
          runPluginTask: "54",
          runPluginOperation: result,
          findTags: { tags: [{ id: "7", name: "Corrupted" }] },
        };
        return { ok: true, json: async () => ({ data }) };
      };
    });
    await p.addStyleTag({ path: "plugins/sceneHealth/sceneHealth.css" });
    await p.addScriptTag({ path: "plugins/sceneHealth/sceneHealth.js" });
    await p.evaluate(() => {
      const tools = document.createElement("div");
      tools.style.cssText = "display:flex;flex-direction:column;width:760px";
      document.body.append(tools);
      ReactDOM.createRoot(tools).render(window.tools({})[0].children);
      ReactDOM.createRoot(
        document.body.appendChild(document.createElement("div")),
      ).render(React.createElement(View));
    });
    const link = p.locator("section a");
    assert.equal(await link.getAttribute("href"), "/plugins/scene-health");
    assert.ok((await link.boundingBox()).width < 200);
    const task = (test) =>
      p.waitForFunction(
        (test) =>
          calls
            .map((c) => c.variables.a)
            .find(
              (a) => a && Object.entries(test).every(([k, v]) => a[k] === v),
            ),
        test,
      );
    await p.getByText("test.mp4", { exact: true }).waitFor();
    await p.getByText("About 90 s damaged, from 5:28").waitFor();
    await p.getByText("The last 3 min are lost, from 7:00").waitFor();
    await p.getByText("Brief glitch at 1:39").waitFor();
    await p.getByText(/another file that is fine · copy.mkv/).waitFor();
    assert.equal(
      await p.getByText("Play near damage").first().getAttribute("href"),
      "/scenes/42?t=318",
    );
    await p.getByText("Find copies").first().click();
    await p.getByText("Copy #88").waitFor();

    // One visible scan button, the rest folded away.
    assert.equal(await p.getByRole("button", { name: "Start" }).count(), 0);
    await p.getByLabel("Run on").selectOption("/media");
    await p.getByRole("button", { name: "Scan", exact: true }).click();
    await task({
      mode: "smart",
      force: false,
      flagged: false,
      desktop: "/media",
    });
    await p.getByText("Advanced", { exact: true }).click();
    await p.getByRole("button", { name: "Start" }).click();
    await task({ mode: "deep", flagged: true });
    await p.getByLabel(/^Check /).selectOption("broken");
    await p.getByRole("button", { name: "Start" }).click();
    await task({ mode: "category", category: "broken", level: "deep" });
    // Replacing deeper results asks first.
    p.once("dialog", (dialog) => dialog.dismiss());
    await p.getByLabel(/^with /).selectOption("quick");
    await p.getByRole("button", { name: "Start" }).click();
    assert.equal(
      await p.evaluate(() =>
        calls.some((c) => c.variables.a?.level === "quick"),
      ),
      false,
    );

    // Two selected files of one scene count as one scene.
    await p.getByLabel("Select test.mp4").check();
    await p.getByLabel("Select cut.avi").check();
    p.once("dialog", (dialog) => dialog.dismiss());
    await p.getByText("Tag Corrupted (1 scene)").click();
    const tagged = () =>
      p.evaluate(
        () =>
          calls.find((c) => c.query.includes("bulkSceneUpdate"))?.variables
            .input,
      );
    assert.equal(await tagged(), undefined);
    await p.getByText("Select all 60").click();
    await p.getByText("60 selected").waitFor();
    p.once("dialog", (dialog) => dialog.accept());
    await p.getByText("Tag Corrupted (30 scenes)").click();
    await p.getByText("Tagged 30 scenes").waitFor();
    const input = await tagged();
    assert.equal(input.ids.length, 30);
    assert.deepEqual(input.tag_ids, { mode: "ADD", ids: ["7"] });

    await p.getByText("Reviewed, ignore").last().click();
    await p.waitForFunction(() =>
      calls.some((c) => c.variables.args?.mode === "ignore"),
    );
    assert.deepEqual(
      await p.evaluate(
        () =>
          calls.find((c) => c.variables.args?.mode === "ignore").variables.args,
      ),
      { mode: "ignore", paths: ["/synthetic/glitch.ts"], value: true },
    );
    await p.getByText("Show ignored (4)").click();
    await p.getByText("Back to all files").waitFor();
    if (process.env.SCREENSHOT)
      await p.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
    await p.getByRole("button", { name: /^Fine/ }).click();
    await p.getByText(/No files/).waitFor();
    assert.deepEqual(errors, []);
    console.log("Dashboard passed");
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
