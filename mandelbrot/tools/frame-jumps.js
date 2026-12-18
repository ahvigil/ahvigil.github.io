"use strict";
// Measures how much the GPU image jumps from frame to frame while zooming,
// panning and diving: every frame the GPU renderer draws is read back and
// compared with the previous one reprojected to the new camera, so plain
// camera motion scores ~0 and pops (detail turning black, colors cutting,
// borders filling in) stand out. See docs/perf-gpu.md, "Zoom continuity".
//
// usage: node mandelbrot/tools/frame-jumps.js [SITE] [OUTDIR] [scenario...]
//   SITE     directory holding mandelbrot/ (default: this checkout). To compare
//            with an older commit: git archive <rev> mandelbrot | tar -x -C /tmp/old
//   OUTDIR   per-frame logs (<scenario>.json) and saved frames (default /tmp/mb-jumps)
//   scenarios: zoomin zoomout zoomout3 wheelin wheelout drag dive (default: all)
// env: Q=query to start from (default "location=4&once", a deep stop)
//      DIVE=stop to dive to (default 10), DIVEMS=how long to record it (8000)
//      FRAMES=a-b saves frames a..b of each scenario as PNG
//      CHROME=/path/to/chrome
//
// Per scenario it prints:
//   maxJump  worst frame: share of pixels that changed by more than 64 (of 255)
//   pops     frames whose share is over 2%
//   black    share of black pixels: first..last, and the maximum
//   edge     maximum black share in the outer 12% border (drafts lagging the camera)
// Readback costs a few ms a frame, so frame rates are lower than normal:
// compare runs with each other, not with real use.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

const SITE = path.resolve(process.argv[2] || path.join(__dirname, "..", ".."));
const OUT = path.resolve(process.argv[3] || path.join(os.tmpdir(), "mb-jumps"));
const ONLY = process.argv.slice(4);
const CHROME = process.env.CHROME || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find((p) => fs.existsSync(p));
const WIDTH = 800, HEIGHT = 500;
const FRAMES = process.env.FRAMES ? process.env.FRAMES.split("-").map(Number) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve(root) {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p.endsWith("/")) p += "index.html";
    const file = path.join(root, p);
    if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": p.endsWith(".js") ? "text/javascript" : "text/html", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mb-jumps-"));
  const proc = spawn(CHROME, ["--headless=new", "--use-angle=metal", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    `--window-size=${WIDTH},${HEIGHT}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  return { proc, port: fs.readFileSync(portFile, "utf8").split("\n")[0], profile };
}

async function openPage(port) {
  const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const waits = new Map(), errors = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); }
    if (d.method === "Runtime.exceptionThrown") errors.push(JSON.stringify(d.params.exceptionDetails).slice(0, 300));
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push("console.error " + JSON.stringify(d.params.args).slice(0, 300));
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result;
    if (r.exceptionDetails) throw new Error("evaluate: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
  return { send, evaluate, errors, close: () => ws.close() };
}

// Wraps gpuRenderer.frame: after each frame that drew to the screen (seen as a
// clear of the default framebuffer), reads the pixels back and logs
// { t, dist, black, edge, diff, big } to window.__log.
const hook = (frames) => `(() => {
  const c = gpuRenderer.canvas, gl = c.getContext("webgl2"), clr = gl.clear.bind(gl);
  let drew = false, prev = null, prevCam = null;
  gl.clear = (m) => { if (!gl.getParameter(gl.FRAMEBUFFER_BINDING)) drew = true; clr(m); };
  const frame = gpuRenderer.frame;
  window.__log = []; window.__saved = {}; window.__rec = true;
  const save = ${JSON.stringify(frames)};
  gpuRenderer.frame = (cam) => {
    drew = false;
    frame(cam);
    if (!drew || !window.__rec) return;
    const W = c.width, H = c.height, px = new Uint8Array(W * H * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const dark = (k) => px[k] + px[k + 1] + px[k + 2] < 24;
    let black = 0, n = 0, eb = 0, en = 0;
    for (let i = 0; i < W * H; i += 7) { n++; if (dark(4 * i)) black++; }
    for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) {
      if (x > W * 0.12 && x < W * 0.88 && y > H * 0.12 && y < H * 0.88) continue;
      en++; if (dark(4 * (y * W + x))) eb++;
    }
    let diff = 0, big = 0, m = 0;
    if (prev) {
      const step = cam.distance / 3 / W, pstep = prevCam.distance / 3 / W;
      const dcx = bigToDouble(bigSub(cam.center.x, prevCam.center.x)), dcy = bigToDouble(bigSub(cam.center.y, prevCam.center.y));
      for (let sy = 4; sy < H - 4; sy += 3) for (let sx = 4; sx < W - 4; sx += 3) {
        const psx = Math.round(W / 2 + ((sx - W / 2) * step + dcx) / pstep);
        const psy = Math.round(H / 2 + ((sy - H / 2) * step + dcy) / pstep);
        if (psx < 0 || psy < 0 || psx >= W || psy >= H) continue;
        const a = 4 * ((H - 1 - sy) * W + sx), b = 4 * ((H - 1 - psy) * W + psx);
        const d = (Math.abs(px[a] - prev[b]) + Math.abs(px[a + 1] - prev[b + 1]) + Math.abs(px[a + 2] - prev[b + 2])) / 3;
        diff += d; m++; if (d > 64) big++;
      }
    }
    const i = window.__log.length;
    if (save && i >= save[0] && i <= save[1]) {
      let s = ""; for (let k = 0; k < px.length; k += 0x8000) s += String.fromCharCode.apply(null, px.subarray(k, k + 0x8000));
      window.__saved[i] = { W, H, b64: btoa(s) };
    }
    window.__log.push({ t: performance.now(), dist: cam.distance, black: black / n, edge: eb / en, diff: m ? diff / m : 0, big: m ? big / m : 0 });
    prev = px; prevCam = cam;
  };
  return true;
})()`;

// RGBA rows bottom-up (as readPixels gives them) to an RGB PNG.
function png(W, H, rgba) {
  const raw = Buffer.alloc(H * (W * 3 + 1));
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const s = 4 * ((H - 1 - y) * W + x), d = y * (W * 3 + 1) + 1 + 3 * x;
    raw[d] = rgba[s]; raw[d + 1] = rgba[s + 1]; raw[d + 2] = rgba[s + 2];
  }
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// Waits in the page (checked every frame, one round trip) until expr is true.
const waitFor = (page, expr, ms = 60000) => page.evaluate(`new Promise((resolve, reject) => {
  const t0 = performance.now();
  const tick = () => { if (${expr}) resolve(true); else if (performance.now() - t0 > ${ms}) reject(new Error("timed out waiting for " + ${JSON.stringify(expr)})); else requestAnimationFrame(tick); };
  tick();
})`);

// Navigates and waits for the new document (not the old one) to load.
let loads = 0;
async function navigate(page, url) {
  const tag = `jumps=${++loads}`;
  await page.send("Page.navigate", { url: `${url}&${tag}` });
  for (const t0 = Date.now(); !(await page.evaluate(`location.search.endsWith(${JSON.stringify(tag)}) && document.readyState === "complete"`).catch(() => false)); await sleep(20)) {
    if (Date.now() - t0 > 30000) throw new Error("timed out loading " + url);
  }
}

const wheel = (p, dy) => p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 420, y: 240, deltaX: 0, deltaY: dy });
const FADE = 500;  // gpu.js FADE_MS (400) and a little
const settled = (p) => waitFor(p, "!camera.animating() && rendered").then(() => sleep(FADE));
const SCENARIOS = {
  zoomin: async (p) => { await p.evaluate("zoom(stage.clientWidth * 0.55, stage.clientHeight * 0.45, 0.25); true"); await settled(p); },
  zoomout: async (p) => { await p.evaluate("zoom(stage.clientWidth / 2, stage.clientHeight / 2, 4); true"); await settled(p); },
  zoomout3: async (p) => {
    for (let i = 0; i < 3; i++) { await p.evaluate("zoom(stage.clientWidth / 2, stage.clientHeight / 2, 4); true"); await sleep(300); }
    await settled(p);
  },
  wheelin: async (p) => { for (let i = 0; i < 25; i++) { await wheel(p, -60); await sleep(40); } await settled(p); },
  wheelout: async (p) => { for (let i = 0; i < 25; i++) { await wheel(p, 60); await sleep(40); } await settled(p); },
  drag: async (p) => {
    const mouse = (type, x, y) => p.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseMoved" ? 1 : 0, clickCount: 1 });
    await mouse("mousePressed", 400, 250);
    for (let i = 1; i <= 30; i++) { await mouse("mouseMoved", 400 + i * 5, 250 + i * 2); await sleep(30); }
    await mouse("mouseReleased", 550, 310);
    await settled(p);
  },
  dive: async (p) => {
    await p.evaluate(`setAnim({ speed: 2 }); order = [current, ${Number(process.env.DIVE || 10)}]; pos = 0; go(1); true`);
    await sleep(Number(process.env.DIVEMS || 8000));
  },
};

(async () => {
  if (!CHROME) throw new Error("Chrome not found (set CHROME)");
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve(SITE);
  const base = `http://127.0.0.1:${server.address().port}/mandelbrot/`;
  const chrome = await launchChrome();
  const page = await openPage(chrome.port);
  try {
    for (const name of Object.keys(SCENARIOS)) {
      if (ONLY.length && !ONLY.includes(name)) continue;
      await navigate(page, `${base}?${process.env.Q || "location=4&once"}`);
      await waitFor(page, "typeof rendered !== 'undefined' && rendered && renderer.name === 'gpu'");
      await sleep(FADE);
      await page.evaluate("hud.style.display = 'none'; true");
      await page.evaluate(hook(FRAMES));
      await SCENARIOS[name](page);
      await page.evaluate("window.__rec = false; true");
      const log = JSON.parse(await page.evaluate("JSON.stringify(window.__log)"));
      fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(log));
      if (FRAMES) {
        for (const i of JSON.parse(await page.evaluate("JSON.stringify(Object.keys(window.__saved))"))) {
          const f = JSON.parse(await page.evaluate(`JSON.stringify(window.__saved[${i}])`));
          fs.writeFileSync(path.join(OUT, `${name}-${String(i).padStart(4, "0")}.png`), png(f.W, f.H, Buffer.from(f.b64, "base64")));
        }
      }
      const max = (k) => Math.max(0, ...log.map((e) => e[k]));
      console.log(`${name.padEnd(9)} frames ${String(log.length).padStart(4)}  maxJump ${max("big").toFixed(3)}  ` +
        `pops ${String(log.filter((e) => e.big > 0.02).length).padStart(3)}  ` +
        `black ${log[0].black.toFixed(3)}..${log[log.length - 1].black.toFixed(3)} max ${max("black").toFixed(3)}  edge max ${max("edge").toFixed(3)}`);
    }
    if (page.errors.length) console.log("page errors:", page.errors);
  } finally {
    page.close();
    chrome.proc.kill();
    server.close();
    await sleep(200);
    fs.rmSync(chrome.profile, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
