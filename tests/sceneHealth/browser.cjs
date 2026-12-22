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
        patch: { before() {} },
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
          level: "deep",
        };
        const rows = variables?.args?.status === "healthy" ? [] : [row];
        const data =
          variables.id === "stashnet"
            ? { runPluginOperation: { copies: [{ type: "scene", id: "88" }] } }
            : {
                runPluginTask: "54",
                runPluginOperation: {
                  info: {},
                  total: rows.length,
                  counts: { corrupted: 1 },
                  rows,
                },
              };
        return { ok: true, json: async () => ({ data }) };
      };
    });
    await p.addStyleTag({ path: "plugins/sceneHealth/sceneHealth.css" });
    await p.addScriptTag({ path: "plugins/sceneHealth/sceneHealth.js" });
    await p.evaluate(() =>
      ReactDOM.createRoot(document.body).render(React.createElement(View)),
    );
    await p.getByText("test.mp4", { exact: true }).waitFor();
    assert.equal(
      await p.getByText("Play near issue").getAttribute("href"),
      "/scenes/42?t=15",
    );
    await p.getByText("Find copies").click();
    await p.getByText("Copy #88").waitFor();
    p.once("dialog", (dialog) => dialog.dismiss());
    await p.getByText("Tag Corrupted").click();
    await p.getByText("Smart scan", { exact: true }).click();
    await p.getByText(/Submitted job/).waitFor();
    assert.equal(
      await p.evaluate(() => calls.at(-1).variables.a.mode),
      "smart",
    );
    assert.equal(
      await p.evaluate(() => calls.some((c) => c.query.includes("tagCreate"))),
      false,
    );
    await p.getByRole("button", { name: /healthy/i }).click();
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
