// Started by test_stash.py against a real Stash. Needs playwright in NODE_PATH.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { STASH_URL, OLD, OTHER, GOOD, SCREENSHOTS } = process.env;
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  try {
    const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
    p.setDefaultTimeout(20000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const shot = (name) =>
      SCREENSHOTS && p.screenshot({ path: `${SCREENSHOTS}/${name}.png` });
    const info = async (id) => {
      await p.goto(`${STASH_URL}/scenes/${id}`);
      await p.getByRole("tab", { name: "File Info" }).click();
    };

    await p.goto(STASH_URL + "/settings?tab=tools");
    // A new Stash shows its release notes first.
    await p.getByRole("button", { name: "Close" }).click();
    // Stash renders this section twice, under Tools and Scene Tools.
    await p.getByRole("link", { name: "Scene Converter" }).first().click();
    await p.getByText("wmv · wmv2 · wmav2").waitFor();
    assert.equal(await p.getByText("mp4 · h264").count(), 0);
    await shot("list");
    await p.getByRole("button", { name: "Select all" }).click();
    await p.getByRole("button", { name: "Convert 3 scenes" }).waitFor();
    await p.getByRole("button", { name: "Select none" }).click();
    p.once("dialog", (d) => d.accept());
    await p.getByLabel(/Select avi/).check();
    await p.getByRole("button", { name: "Convert 1 scene" }).click();
    await p.getByText("Done", { exact: true }).waitFor();
    assert.equal(await p.getByText("avi · mpeg4").count(), 0);
    assert.equal(
      await p.getByRole("link", { name: "Compare" }).getAttribute("href"),
      "/plugins/scene-compare?scene=" + OTHER,
    );
    await shot("done");

    p.once("dialog", (d) => d.accept());
    await p
      .getByRole("button", { name: "Convert all without re-encoding (1)" })
      .click();
    await p.getByText("Picture copied without quality loss").waitFor();
    assert.equal(await p.getByText("wmv · wmv2 · wmav2").count(), 1);

    await info(GOOD);
    await p.getByText("good.mp4").first().waitFor();
    await p.waitForTimeout(1500);
    assert.equal(await p.getByText("Make playable copy").count(), 0);
    await info(OLD);
    await p.getByText("Make playable copy").waitFor();
    await shot("scene");
    await p.getByText("Make playable copy").click();
    await p.getByText(/Scene Converter: Done/).waitFor();
    assert.deepEqual(errors, []);
    console.log("Page passed");
  } catch (e) {
    if (SCREENSHOTS)
      await b
        .contexts()[0]
        .pages()[0]
        .screenshot({ path: SCREENSHOTS + "/failed.png" });
    throw e;
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
