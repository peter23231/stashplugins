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
          status: "corrupted",
          at: 25,
          duration: 120,
          detail: "Invalid NAL",
          playback: {
            impact: "degraded",
            outcome: "resumed",
            continuous: 31.4,
            samples: [
              { at: 45, ok: true, errors: false },
              { at: 90, ok: false, errors: true },
            ],
          },
          level: "deep",
        };
        const rows = variables?.args?.status === "healthy" ? [] : [row];
        const data =
          variables.id === "stashnet"
            ? { runPluginOperation: { copies: [{ type: "scene", id: "88" }] } }
            : {
                runPluginTask: "54",
                runPluginOperation: {
                  info: { desktops: [{ root: "/media", gpu: 1 }] },
                  total: rows.length,
                  counts: { corrupted: 1 },
                  impacts: { degraded: 1 },
                  levels: { corrupted: { deep: 1 }, degraded: { deep: 1 } },
                  rows,
                },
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
    await p.getByText("test.mp4", { exact: true }).waitFor();
    assert.equal(
      await p.getByText("Play near issue").getAttribute("href"),
      "/scenes/42?t=15",
    );
    await p.getByText("1 / 2 later samples with sustained output").click();
    assert.equal(
      await p.getByText("00:00:31", { exact: true }).getAttribute("href"),
      "/scenes/42?t=31",
    );
    await p.getByText(/Incomplete output/).waitFor();
    await p.getByText("Find copies").click();
    await p.getByText("Copy #88").waitFor();
    p.once("dialog", (dialog) => dialog.dismiss());
    await p.getByText("Tag Corrupted").click();
    await p.getByLabel("Run on").selectOption("/media");
    await p.getByLabel("Scan scope").selectOption("flagged");
    await p.getByText("Smart scan", { exact: true }).click();
    await p.getByText(/Submitted job/).waitFor();
    assert.equal(
      await p.evaluate(
        () =>
          calls.find((c) => c.variables.a?.mode === "smart").variables.a
            .flagged,
      ),
      true,
    );
    assert.equal(
      await p.evaluate(
        () =>
          calls.find((c) => c.variables.a?.mode === "smart").variables.a
            .desktop,
      ),
      "/media",
    );
    assert.equal(
      await p.evaluate(
        () =>
          calls.find((c) => c.variables.a?.mode === "smart").variables.a.mode,
      ),
      "smart",
    );
    assert.equal(
      await p.evaluate(() => calls.some((c) => c.query.includes("tagCreate"))),
      false,
    );
    await p.getByRole("button", { name: /healthy/i }).click();
    await p.getByText(/No files/).waitFor();
    assert.equal(
      await p.getByText("Deep scan · Healthy (0)").isDisabled(),
      true,
    );
    await p.locator(".sh-cards .sh-corrupted").click();
    assert.equal(await p.getByLabel("Scan scope").count(), 0);
    await p.getByText("Deep scan · Corrupted (1)").click();
    await p.waitForFunction(() =>
      calls.some((c) => c.variables.a?.mode === "category"),
    );
    assert.deepEqual(
      await p.evaluate(
        () => calls.find((c) => c.variables.a?.mode === "category").variables.a,
      ),
      {
        mode: "category",
        category: "corrupted",
        level: "deep",
        desktop: "/media",
      },
    );
    await p.locator(".sh-cards button").first().click();
    assert.equal(await p.getByLabel("Scan scope").inputValue(), "resume");
    await p.getByRole("button", { name: /degraded · 1/i }).click();
    await p.getByText("Deep scan · Degraded (1)").click();
    await p.waitForFunction(() =>
      calls.some((c) => c.variables.a?.category === "degraded"),
    );
    assert.deepEqual(errors, []);
    console.log("Dashboard passed");
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
