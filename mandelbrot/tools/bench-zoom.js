"use strict";
// A/B benchmark of the GPU renderer while zooming: two copies of the site
// served side by side, measured in one headless Chrome on the real GPU,
// alternating which goes first in each round, reporting medians.
//
// usage: node mandelbrot/tools/bench-zoom.js OLD_SITE NEW_SITE [rounds]
//   *_SITE   directories holding mandelbrot/, e.g. a commit to compare with:
//            mkdir /tmp/old && git archive <rev> mandelbrot | tar -x -C /tmp/old
//            and this checkout (the directory above mandelbrot/)
//   rounds   default 1 (about 10 s); each round runs both copies
// env: STOPS=4,10 (tour stops to zoom at), ZOOMS=2 (zoom-out/in pairs per stop),
//      DPR=1 (device scale; docs/perf-gpu.md's older numbers used 2, which is
//      4x the pixels and several times slower),
//      DRAFTS=1 (also measure drafts per second while dragging),
//      MAX_S=0 (stop after this many seconds and report what's in; 0 = no cap),
//      CHROME=/path/to/chrome
//
// Measures:
//   settle out/in N   ms from the end of a shift-click / click zoom animation
//                     to renderer.status().done (time to the final image)
//   drafts/s wheel    images completed per second during a wheel zoom in then out
//   drafts/s drag     the same during a drag (with DRAFTS=1)
// Counts come from gl.fenceSync calls (one per completed image), so they work on
// any version of gpu.js. Window 1600x1000 at device scale DPR.
// Medians of a few samples move by ±5-10% between runs: rerun before trusting
// a difference that small.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http");
const { spawn } = require("node:child_process");

const [OLD, NEW] = process.argv.slice(2, 4).map((p) => p && path.resolve(p));
const ROUNDS = Number(process.argv[4] || 1);
const STOPS = (process.env.STOPS || "4,10").split(",").map(Number);
const ZOOMS = Number(process.env.ZOOMS || 2);
const MAX_S = Number(process.env.MAX_S || 0);
const CHROME = process.env.CHROME || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find((p) => fs.existsSync(p));
const W = 1600, H = 1000, DPR = Number(process.env.DPR || 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve(root) {
  const s = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p.endsWith("/")) p += "index.html";
    const f = path.join(root, p);
    if (!f.startsWith(root) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": p.endsWith(".js") ? "text/javascript" : "text/html", "cache-control": "no-store" });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r(s)));
}

async function chrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mb-bench-"));
  const proc = spawn(CHROME, ["--headless=new", "--use-angle=metal", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    `--window-size=${W},${H}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
  const pf = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(pf); i++) await sleep(100);
  return { proc, port: fs.readFileSync(pf, "utf8").split("\n")[0], profile };
}

async function page(port) {
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waits = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); } };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => {
    const r = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result;
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Runtime.enable"); await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: DPR, mobile: false });
  return { send, ev, close: () => ws.close() };
}

// Waits in the page (checked every frame, one round trip) until expr is true.
const until = (p, expr, ms = 120000) => p.ev(`new Promise((resolve, reject) => {
  const t0 = performance.now();
  const tick = () => { if (${expr}) resolve(true); else if (performance.now() - t0 > ${ms}) reject(new Error("timed out: " + ${JSON.stringify(expr)})); else requestAnimationFrame(tick); };
  tick();
})`);

let loads = 0;
async function load(p, base, stop) {
  const tag = `bench=${++loads}`;  // tells the new document from the old one
  await p.send("Page.navigate", { url: `${base}?location=${stop}&once&renderer=gpu&${tag}` });
  for (const t0 = Date.now(); !(await p.ev(`location.search.endsWith(${JSON.stringify(tag)}) && document.readyState === "complete"`).catch(() => false)); await sleep(20)) {
    if (Date.now() - t0 > 30000) throw new Error("timed out loading stop " + stop);
  }
  await until(p, "typeof rendered !== 'undefined' && rendered && renderer.status().done");
}

// Click zoom near the center; ms from the end of the animation to done.
function clickZoom(p, factor) {
  return p.ev(`new Promise((resolve) => {
    zoom(stage.clientWidth * 0.52, stage.clientHeight * 0.48, ${factor});
    let tEnd = 0, seen = false; const t0 = performance.now();
    const tick = () => {
      const now = performance.now();
      if (!tEnd && !camera.animating()) tEnd = now;
      const d = renderer.status().done; if (!d) seen = true;
      if (tEnd && seen && d && rendered) resolve(now - tEnd);
      else if (now - t0 > 60000) resolve(-1); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })`);
}

async function draftRate(p, kind) {
  await p.ev(`(() => { const gl = gpuRenderer.canvas.getContext("webgl2"), f = gl.fenceSync.bind(gl);
    window.__images = 0; gl.fenceSync = (a, b) => { window.__images++; return f(a, b); }; return true; })()`);
  const t0 = Date.now();
  if (kind === "wheel") {
    for (let i = 0; i < 30; i++) {
      await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 820, y: 480, deltaX: 0, deltaY: i < 15 ? -40 : 40 });
      await sleep(50);
    }
  } else {
    const mouse = (type, x, y) => p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseMoved" ? 1 : 0, clickCount: 1 });
    await mouse("mousePressed", 800, 500);
    for (let i = 1; i <= 40; i++) { await mouse("mouseMoved", 800 + 240 * Math.sin(i / 6), 500 + i * 3); await sleep(50); }
    await mouse("mouseReleased", 800, 620);
  }
  return (await p.ev("window.__images")) / ((Date.now() - t0) / 1000);
}

(async () => {
  if (!OLD || !NEW) throw new Error("usage: node bench-zoom.js OLD_SITE NEW_SITE [rounds]");
  if (!CHROME) throw new Error("Chrome not found (set CHROME)");
  const R = {};
  const add = (k, v, x) => { (R[k] = R[k] || { old: [], new: [] })[v].push(x); };
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const report = () => {
    for (const [k, r] of Object.entries(R)) {
      if (!r.old.length || !r.new.length) continue;
      const o = med(r.old), n = med(r.new), f = k.startsWith("drafts") ? 1 : 0;
      console.log(`${k.padEnd(16)} old ${o.toFixed(f).padStart(6)}  new ${n.toFixed(f).padStart(6)}  (${n >= o ? "+" : ""}${((n / o - 1) * 100).toFixed(0)}%)` +
        `   old [${r.old.map((x) => x.toFixed(f)).join(" ")}] new [${r.new.map((x) => x.toFixed(f)).join(" ")}]`);
    }
  };
  if (MAX_S) setTimeout(() => { console.log(`(stopped after ${MAX_S} s)`); report(); process.exit(2); }, MAX_S * 1000).unref();
  const so = await serve(OLD), sn = await serve(NEW);
  const bases = { old: `http://127.0.0.1:${so.address().port}/mandelbrot/`, new: `http://127.0.0.1:${sn.address().port}/mandelbrot/` };
  const c = await chrome(); const p = await page(c.port);
  try {
    for (let round = 0; round < ROUNDS; round++) {
      for (const v of round % 2 ? ["new", "old"] : ["old", "new"]) {
        for (const stop of STOPS) {
          await load(p, bases[v], stop);
          for (let k = 0; k < ZOOMS; k++) {
            add(`settle out ${stop}`, v, await clickZoom(p, 4));
            add(`settle in ${stop}`, v, await clickZoom(p, 0.25));
          }
        }
        add("drafts/s wheel", v, await draftRate(p, "wheel"));
        if (process.env.DRAFTS) { await load(p, bases[v], STOPS[0]); add("drafts/s drag", v, await draftRate(p, "drag")); }
      }
    }
    report();
  } finally {
    p.close(); c.proc.kill(); so.close(); sn.close();
    await sleep(300);
    fs.rmSync(c.profile, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
