// End-to-end check: the real page and Python backend against a small fake Stash.
// Needs Playwright (NODE_PATH may point at a global install), ffmpeg and python3.
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const plugin = path.resolve("plugins/sceneCompare");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc_browser_"));
const shots = process.env.SC_SCREENSHOTS;
const clip = (name, args) => {
  const file = path.join(tmp, name);
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args, file]);
  return file;
};
const enc = ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus"];
const hd = clip("hd.webm", ["-f", "lavfi", "-i", "mandelbrot=size=1280x720:rate=10:end_pts=200",
  "-f", "lavfi", "-i", "sine=frequency=440", "-t", "8", ...enc, "-b:v", "12M"]);
const sd = clip("sd.webm", ["-i", hd, "-vf", "scale=426:240", ...enc, "-b:v", "1M"]);
const copies = [1, 2, 3].map((n) => {
  const file = path.join(tmp, `copy${n}.webm`);
  fs.copyFileSync(sd, file);
  return file;
});
const entry = (id, file, width, height) => ({
  id, path: file, basename: path.basename(file), size: fs.statSync(file).size, duration: 8, width, height,
  video_codec: "vp8", audio_codec: "opus", frame_rate: 10, bit_rate: 1e6, format: "webm",
});
const scenes = [
  { id: "9", title: "Two qualities", files: [entry("1", sd, 426, 240), entry("2", hd, 1280, 720)] },
  { id: "8", title: "Three copies", files: copies.map((c, i) => entry(String(i + 3), c, 426, 240)) },
  { id: "7", title: "Another pair", files: [entry("6", sd, 426, 240), entry("7", hd, 1280, 720)] },
];
const mutations = [];
let port;

function backend(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", ["-B", path.join(plugin, "backend.py")], {
      env: { ...process.env, SC_CACHE_DIR: path.join(tmp, "cache"), HOME: tmp }, stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    proc.stdout.on("data", (d) => { out += d; });
    proc.on("close", () => {
      const res = JSON.parse(out);
      if (res.error) reject(new Error(res.error)); else resolve(res.output);
    });
    proc.stdin.end(JSON.stringify({ server_connection: { Scheme: "http", Host: "127.0.0.1", Port: port, Dir: tmp }, args }));
  });
}

async function graphql({ query, variables: v = {} }) {
  if (query.includes("runPluginOperation")) return { runPluginOperation: await backend(v.args) };
  if (query.includes("runPluginTask")) { mutations.push(["task", v.task]); return { runPluginTask: "1" }; }
  if (query.includes("deleteFiles")) {
    mutations.push(["delete", v.ids]);
    for (const s of scenes) s.files = s.files.filter((f) => !v.ids.includes(f.id));
    return { deleteFiles: true };
  }
  if (query.includes("sceneUpdate")) {
    mutations.push(["primary", v.primary]);
    const s = scenes.find((x) => x.id === v.id);
    s.files.sort((a, b) => (b.id === v.primary) - (a.id === v.primary));
    return { sceneUpdate: { id: v.id } };
  }
  if (query.includes("findScenes")) {
    const found = scenes.filter((s) => s.files.length > 1);
    return { findScenes: { count: found.length, scenes: v.page > 1 ? [] : found } };
  }
  if (query.includes("findScene(")) return { findScene: scenes.find((s) => s.id === String(v.id)) || null };
  return { configuration: { plugins: {} } };
}

const page = `<!doctype html><meta charset=utf-8><style>body{margin:0}</style><link rel=stylesheet href=/sc.css><div style="height:56px;background:#222"></div><div id=root class=sc-page></div>
<script>window.PluginApi={React:{useRef:()=>({current:document.getElementById("root")}),useEffect:f=>f(),useLayoutEffect:f=>f(),createElement(){}},
register:{route:(_,C)=>C()},patch:{before(){}}};</script><script src=/sc.js></script>`;

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/graphql") {
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", async () => {
      let out;
      try { out = { data: await graphql(JSON.parse(body)) }; } catch (e) { out = { errors: [{ message: e.message }] }; }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(out));
    });
  } else if (url === "/sc.js" || url === "/sc.css") {
    res.setHeader("Content-Type", url.endsWith("js") ? "text/javascript" : "text/css");
    res.end(fs.readFileSync(path.join(plugin, "sceneCompare" + path.extname(url))));
  } else if (url.includes("/streams/")) {
    const file = path.join(plugin, "assets/streams", path.basename(url));
    if (!fs.existsSync(file)) { res.statusCode = 404; return res.end(); }
    const { size } = fs.statSync(file);
    const [, a, b] = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "bytes=0-");
    const end = b ? Number(b) : size - 1;
    res.writeHead(206, { "Content-Type": "video/webm", "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${a}-${end}/${size}`, "Content-Length": end - a + 1 });
    fs.createReadStream(file, { start: Number(a), end }).on("error", () => res.end()).pipe(res);
  } else {
    res.setHeader("Content-Type", "text/html");
    res.end(page);
  }
});

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const browser = await chromium.launch();
  const errors = [];
  try {
    const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    tab.on("pageerror", (e) => errors.push(e.message));
    const shot = (name) => shots && tab.screenshot({ path: path.join(shots, name + ".png") });
    const headline = (text) => tab.locator(".sc-rec-headline", { hasText: text }).waitFor({ timeout: 60000 });
    // A list saved by an older version in this browser moves to the server.
    await tab.addInitScript(() => {
      if (!localStorage.getItem("seeded")) {
        localStorage.setItem("seeded", "1");
        localStorage.setItem("stash_scene_compare_accepted_v1", JSON.stringify({ 7: { acceptedAt: 1 } }));
      }
    });
    await tab.goto(`http://127.0.0.1:${port}/plugins/scene-compare`);
    await headline("Prefer B");
    await tab.locator("#sc-cancel-analysis").waitFor({ state: "detached", timeout: 60000 });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(tmp, "sceneCompare_accepted.json")))), ["7"]);
    assert.match(await tab.locator("#sc-tab-accepted").innerText(), /\(1\)/);
    assert.equal(await tab.locator("#sc-analysis-panel").isVisible(), false);
    await shot("1-side");

    // Details
    await tab.keyboard.press("d");
    assert.equal(await tab.locator(".sc-summary-table tbody tr").count(), 2);
    assert.match(await tab.locator("#sc-analysis-panel").innerText(), /Sharpness/);
    await shot("2-details");
    await tab.keyboard.press("d");

    // Wipe follows the pointer, flip switches copies, neither reloads the videos
    await tab.evaluate(() => document.querySelectorAll("video").forEach((v) => { v.pause(); v.dataset.kept = "1"; }));
    await tab.keyboard.press("w");
    const box = await tab.locator('.sc-pane[data-side="left"] .sc-video-wrap').boundingBox();
    await tab.mouse.move(box.x + box.width / 2, box.y + 50);
    await tab.mouse.down();
    await tab.mouse.move(box.x + box.width * 0.3, box.y + 50, { steps: 3 });
    await tab.mouse.up();
    const handle = await tab.locator("#sc-wipe-handle").boundingBox();
    assert.ok(Math.abs(handle.x + handle.width / 2 - (box.x + box.width * 0.3)) < 3, "Divider follows the pointer");
    await shot("3-wipe");
    const clipOf = () => tab.evaluate(() => getComputedStyle(document.querySelector('[data-side="right"] .sc-video-wrap')).clipPath);
    await tab.keyboard.press("f");
    assert.match(await clipOf(), /0%?\)$|0px\)$/);
    await tab.keyboard.press("f");
    assert.match(await clipOf(), /100%/);

    // Zoom and pan
    await tab.keyboard.press("s");
    await tab.keyboard.press("z");
    const wrap = await tab.locator('.sc-pane[data-side="left"] .sc-video-wrap').boundingBox();
    await tab.mouse.move(wrap.x + 200, wrap.y + 100);
    await tab.mouse.down();
    await tab.mouse.move(wrap.x + 260, wrap.y + 130, { steps: 3 });
    await tab.mouse.up();
    const moved = await tab.evaluate(() => [...document.querySelectorAll("video")].map((v) => [v.style.transform, v.dataset.kept, v.paused]));
    assert.equal(moved[0][0], moved[1][0], "Both players pan together");
    assert.match(moved[0][0], /translate\([1-9]/);
    assert.deepEqual(moved.map((m) => m.slice(1)), [["1", true], ["1", true]]);
    await shot("4-zoom");

    // Keep one: cancel with Escape, a warning blocks Enter, then confirm the suggestion
    await tab.keyboard.press("1");
    assert.match(await tab.locator(".sc-confirm-warn").innerText(), /rated better/);
    await shot("5-warning");
    await tab.keyboard.press("Enter");
    await tab.keyboard.press("Escape");
    assert.equal(await tab.locator(".sc-confirm-bar").count(), 0);
    assert.deepEqual(mutations, []);
    await tab.keyboard.press("2");
    assert.equal(await tab.locator(".sc-confirm-warn").count(), 0);
    await tab.keyboard.press("Enter");

    // The next scene has three identical copies: verdict without decoding, primary is kept
    await headline("Identical copies");
    assert.deepEqual(mutations, [["primary", "2"], ["delete", ["1"]]]);
    await shot("6-identical");
    await tab.locator("#sc-keep-suggested").click();
    await tab.keyboard.press("Enter");
    await tab.getByText("All multi-file scenes in this list").waitFor();
    assert.deepEqual(mutations.at(-1), ["delete", ["4", "5"]]);

    await tab.locator("#sc-tab-accepted").click();
    await tab.locator("#sc-analyze-queue").click();
    await tab.locator(".sc-toast").waitFor();
    assert.deepEqual(mutations.at(-1), ["task", "Analyze Queue"]);
    assert.deepEqual(errors, []);
    console.log("Scene Compare browser test passed");
  } finally {
    await browser.close();
    server.close();
    for (const name of fs.existsSync(path.join(plugin, "assets/streams")) ? fs.readdirSync(path.join(plugin, "assets/streams")) : []) {
      const link = path.join(plugin, "assets/streams", name);
      if (fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link).startsWith(tmp)) fs.unlinkSync(link);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
