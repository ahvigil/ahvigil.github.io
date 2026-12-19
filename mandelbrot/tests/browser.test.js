"use strict";
// End-to-end checks of mandelbrot/index.html in headless Chrome:
// - no script errors or console.error (gpu.js logs invariant violations),
// - the GPU renderer agrees with the CPU renderer (hi-res, double precision)
//   on which pixels are inside the set at deep views. A float32 precision
//   glitch on the GPU shows up as missing or extra chunks of a minibrot.
//
// Run from mandelbrot/: npm test   (skips if Chrome isn't found; set CHROME to
// its path). SITE=<dir> serves another copy of the site, a directory holding
// mandelbrot/ (e.g. an older commit: git archive <rev> mandelbrot | tar -x -C <dir>).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

// The site root: the directory holding mandelbrot/ (served at /mandelbrot/).
const SITE = path.resolve(process.env.SITE || path.join(__dirname, "..", ".."));
const CHROME = process.env.CHROME || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find((p) => fs.existsSync(p));
const WIDTH = 800, HEIGHT = 500;

// --- static server ---------------------------------------------------------------------

function serve(root) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p.endsWith("/")) p += "index.html";
    const file = path.join(root, p);
    if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// --- Chrome over the DevTools protocol -------------------------------------------------------

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mb-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    `--window-size=${WIDTH},${HEIGHT}`, "--no-first-run", "--no-default-browser-check",
    "--hide-scrollbars", "about:blank",
  ], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  return { proc, port, profile };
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
    if (d.method === "Runtime.exceptionThrown") {
      const x = d.params.exceptionDetails;
      errors.push("exception: " + ((x.exception && x.exception.description) || x.text));
    }
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") {
      errors.push("console.error: " + d.params.args.map((a) => a.value ?? a.description).join(" "));
    }
  };
  const send = (method, params = {}) => new Promise((r) => {
    const i = ++id;
    waits.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Polls a page expression every 50 ms until it's truthy. Evaluating can
// fail while a navigation swaps documents; that counts as not yet.
async function waitFor(page, expr, what, timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    try { if (await page.evaluate(expr)) return; } catch (err) { /* mid-navigation */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// True once the page's script has run to the end (its last steps set the
// camera and fill in the HUD).
const READY = `document.readyState === "complete" && (() => {
  try { return !!camera.cam && hudText.textContent !== ""; } catch (err) { return false; } })()`;

// Navigates to url and waits until the new page has started up. The marker
// keeps the old document from passing for the new one.
async function load(page, url) {
  await page.evaluate("window.__stale = true");
  await page.send("Page.navigate", { url });
  await waitFor(page, `!window.__stale && ${READY}`, `loading ${url}`);
}

// Loads url and waits until the page reports its view rendered.
async function render(page, url, timeoutMs = 90000) {
  await load(page, url);
  await waitFor(page, "rendered", `rendering ${url}`, timeoutMs);
  await sleep(600);  // color fade
  await page.evaluate(`hud.style.display = "none"; hudBadge.style.display = "none";
    for (const el of document.querySelectorAll("#mb-bar")) el.style.display = "none"; true`);
  await sleep(100);
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  return decodePng(Buffer.from(shot.result.data, "base64"));
}

// --- PNG decoding (8-bit RGB/RGBA, non-interlaced: what Chrome produces) ---------------------

function decodePng(buf) {
  let p = 8, width = 0, height = 0, colorType = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString("ascii", p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error("unsupported PNG");
      colorType = data[9];
    } else if (type === "IDAT") idat.push(data);
    p += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) throw new Error("unsupported PNG color type " + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * bpp;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride, up = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[row + x - bpp] : 0, b = y ? px[up + x] : 0, c = x >= bpp && y ? px[up + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[row + x] = v & 255;
    }
  }
  return { width, height, bpp, px };
}

// Pixels drawn black: inside the set (no palette starts this dark).
function insideMask(img) {
  const n = img.width * img.height, mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * img.bpp;
    mask[i] = img.px[o] + img.px[o + 1] + img.px[o + 2] < 24 ? 1 : 0;
  }
  return mask;
}

// --- tests ---------------------------------------------------------------------------------

const VIEWS = [
  // Deep minibrots, centered and off-center; the last is where a GPU
  // precision glitch was first reported.
  { name: "neck stop", query: "location=4&once" },
  { name: "seahorse stop", query: "location=2&once" },
  { name: "off-center neck view", query: "at=-1.25065946995669,0.02012025532361,4.392e-10,3" },
];

// Records, for every GPU frame drawn, the share of pixels that changed by more
// than 64 (of 255) from the frame before reprojected to the new camera, in
// window.__jumps (tools/frame-jumps.js measures the same).
const JUMP_HOOK = `(() => {
    const c = gpuRenderer.canvas, gl = c.getContext("webgl2"), clr = gl.clear.bind(gl);
    let drew = false, prev = null, prevCam = null;
    gl.clear = (m) => { if (!gl.getParameter(gl.FRAMEBUFFER_BINDING)) drew = true; clr(m); };
    const frame = gpuRenderer.frame;
    window.__jumps = [];
    gpuRenderer.frame = (cam) => {
      drew = false;
      frame(cam);
      if (!drew) return;
      const W = c.width, H = c.height, px = new Uint8Array(W * H * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      if (prev) {
        const step = cam.distance / 3 / W, pstep = prevCam.distance / 3 / W;
        const dcx = bigToDouble(bigSub(cam.center.x, prevCam.center.x)), dcy = bigToDouble(bigSub(cam.center.y, prevCam.center.y));
        let big = 0, m = 0;
        for (let sy = 4; sy < H - 4; sy += 3) for (let sx = 4; sx < W - 4; sx += 3) {
          const psx = Math.round(W / 2 + ((sx - W / 2) * step + dcx) / pstep);
          const psy = Math.round(H / 2 + ((sy - H / 2) * step + dcy) / pstep);
          if (psx < 0 || psy < 0 || psx >= W || psy >= H) continue;
          const a = 4 * ((H - 1 - sy) * W + sx), b = 4 * ((H - 1 - psy) * W + psx);
          m++;
          if ((Math.abs(px[a] - prev[b]) + Math.abs(px[a + 1] - prev[b + 1]) + Math.abs(px[a + 2] - prev[b + 2])) / 3 > 64) big++;
        }
        window.__jumps.push(m ? big / m : 0);
      }
      prev = px; prevCam = cam;
    };
    return true;
  })()`;

test("mandelbrot page in headless Chrome", { skip: !CHROME && "Chrome not found (set CHROME)", timeout: 600000 }, async (t) => {
  const server = await serve(SITE);
  const base = `http://127.0.0.1:${server.address().port}/mandelbrot/`;
  const chrome = await launchChrome();
  const page = await openPage(chrome.port);
  try {
    await t.test("tour loads and dives without errors", async () => {
      await render(page, base);
      await page.evaluate("setAnim({ speed: 8 }); go(1); true");
      await waitFor(page, "!camera.animating() && rendered", "the dive to finish", 120000);
      assert.deepEqual(page.errors, []);
    });

    await t.test("pause freezes a dive and resume continues it", async () => {
      await render(page, base);
      await page.evaluate("setAnim({ speed: 2 }); go(1); true");
      await sleep(1500);
      await page.evaluate("togglePause(); true");
      const a = await page.evaluate("camera.cam.distance");
      await sleep(800);
      assert.equal(await page.evaluate("camera.cam.distance"), a, "camera moved while paused");
      assert.equal(await page.evaluate("camera.animating() && paused"), true);
      await page.evaluate("togglePause(); true");
      await sleep(800);
      assert.notEqual(await page.evaluate("camera.cam.distance"), a, "camera didn't resume");
    });

    await t.test("clicking mid-dive zooms from what's on screen, not the next stop", async () => {
      await render(page, base);
      await page.evaluate("setAnim({ speed: 2 }); go(1); true");
      await sleep(1500);
      await page.evaluate("togglePause(); true");  // freeze the camera so the reading holds
      assert.equal(await page.evaluate("camera.animating()"), true, "expected to be mid-dive");
      const r = JSON.parse(await page.evaluate(`(() => {
        const onScreen = camera.cam.distance, stop = view[2];
        zoom(stage.clientWidth / 2, stage.clientHeight / 2, 0.25);
        return JSON.stringify({ onScreen, stop, target: view[2], mode });
      })()`));
      assert.equal(r.mode, "explore");
      assert.ok(Math.abs(r.target / (r.onScreen * 0.25) - 1) < 1e-9,
        `target ${r.target} should be on-screen ${r.onScreen} / 4 (next stop was ${r.stop})`);
    });

    await t.test("bad ?at= values are ignored and the tour runs", async () => {
      // Huge exponents on x or y are still numbers (zero here), so those views
      // show; they just mustn't throw or hang while being read exactly.
      for (const at of ["0e999999999,0,1", "1e-99999999,0,1"]) {
        page.errors.length = 0;
        await load(page, `${base}?at=${at}`);
        assert.deepEqual(page.errors, [], `?at=${at}`);
        assert.equal(await page.evaluate("view[0] === 0 && view[2] === 1"), true, `?at=${at}`);
      }
      for (const at of ["0,0,0", "0,0,-1", "0,0,1e-320", "0,0,100"]) {
        page.errors.length = 0;
        await load(page, `${base}?at=${at}`);
        assert.deepEqual(page.errors, [], `?at=${at}`);
        const s = JSON.parse(await page.evaluate("JSON.stringify({ tour: locations === TOUR, once, mode })"));
        assert.deepEqual(s, { tour: true, once: false, mode: "tour" }, `?at=${at}`);
      }
      await load(page, `${base}?at=-0.75,0.1,1e-5`);
      assert.equal(await page.evaluate("locations === TOUR"), false, "a valid ?at= still shows that view");
    });

    await t.test("?location=N&once stays in the URL; a moving tour's stop doesn't", async () => {
      await load(page, `${base}?location=3&once`);
      assert.equal(await page.evaluate("current"), 3);
      assert.equal(await page.evaluate("location.search"), "?location=3&once");
      await load(page, `${base}?location=3`);
      assert.equal(await page.evaluate("current"), 3);
      assert.equal(await page.evaluate("new URLSearchParams(location.search).has('location')"), false);
    });

    await t.test("leaving explore resumes a paused tour", async () => {
      await render(page, `${base}?location=1`);
      await page.evaluate("togglePause(); true");
      assert.equal(await page.evaluate("paused"), true);
      await page.evaluate("zoom(stage.clientWidth / 2, stage.clientHeight / 2, 0.25); true");
      assert.equal(await page.evaluate("mode"), "explore");
      await page.evaluate("togglePause(); true");  // space / ▶ while exploring
      assert.deepEqual(JSON.parse(await page.evaluate("JSON.stringify({ mode, paused })")), { mode: "tour", paused: false });
    });

    await t.test("shift-click stops zooming out at the same limit as wheel and pinch", async () => {
      await render(page, `${base}?at=-0.75,0,6.75`);
      const r = JSON.parse(await page.evaluate(`(() => {
        for (let i = 0; i < 3; i++) zoom(stage.clientWidth / 2, stage.clientHeight / 2, 4);
        return JSON.stringify({ d: view[2], max: camera.MAX_DISTANCE });
      })()`));
      assert.equal(r.d, r.max);
    });

    await t.test("share links carry the view and any non-default look", async () => {
      await load(page, `${base}?location=3&once`);
      let u = new URL(await page.evaluate("shareUrl()"));
      assert.equal(u.pathname, "/mandelbrot/");
      assert.deepEqual([...u.searchParams.keys()], ["location"], "defaults stay out");
      assert.equal(u.searchParams.get("location"), "3");
      await page.evaluate(`setPalette("fire"); setColorMap("bands"); setAutoRange(false);
        zoom(stage.clientWidth / 2, stage.clientHeight / 2, 0.25); true`);
      u = new URL(await page.evaluate("shareUrl()"));
      assert.equal(u.searchParams.get("at"), await page.evaluate("coords().split(' ').join(',')"));
      assert.equal(u.searchParams.has("location"), false);
      assert.deepEqual([u.searchParams.get("palette"), u.searchParams.get("map"), u.searchParams.get("auto")], ["fire", "bands", "0"]);
      // Opening the link shows the same view and look.
      await load(page, u.href.replace(/^http:\/\/[^/]+/, base.replace(/\/mandelbrot\/$/, "")));
      assert.deepEqual(JSON.parse(await page.evaluate("JSON.stringify({ at: coords().split(' ').join(','), palette, colorMap, autoRange })")),
        { at: u.searchParams.get("at"), palette: "fire", colorMap: "bands", autoRange: false });
      // Leave the stored preferences as the other tests expect them.
      await page.evaluate(`setPalette("ultra"); setColorMap("cycles"); setAutoRange(true); true`);
    });

    await t.test("a shift-click zoom-out keeps the sharp image: no frame jumps", { skip: !(await page.evaluate("gpuRenderer.available")) && "no WebGL2 here" }, async () => {
      // Every drawn GPU frame is compared with the one before, reprojected to
      // the new camera: the share of pixels that change a lot. Before the held
      // image (gpu.js `hold`), the first draft repainted the minibrot's halo
      // at the base iteration count (black filaments, new colors): 0.25 or more.
      await render(page, `${base}?location=4&once`);
      await page.evaluate(JUMP_HOOK);
      await page.evaluate("zoom(stage.clientWidth / 2, stage.clientHeight / 2, 4); true");
      await waitFor(page, "!camera.animating() && rendered", "the zoom to finish");
      await sleep(600);  // color fade
      const jumps = JSON.parse(await page.evaluate("JSON.stringify(window.__jumps)"));
      await load(page, `${base}?location=1&once`);  // drop the hook
      assert.ok(jumps.length > 10, `only ${jumps.length} frames drawn`);
      const worst = Math.max(...jumps);
      assert.ok(worst < 0.12, `a frame changed ${(100 * worst).toFixed(1)}% of its pixels`);
      assert.deepEqual(page.errors, []);
    });

    await t.test("a wheel zoom-out from a deep view keeps its colors: no frame jumps", { skip: !(await page.evaluate("gpuRenderer.available")) && "no WebGL2 here" }, async () => {
      // The owner's view: drafts inherit the held image's iteration count only
      // while it covers KEEP_COVER of their view. Once it covered less, the
      // count dropped to the base one in one step: the filaments around the
      // held image turned black and the rest went dark (about 0.2 of the
      // pixels in one frame; master 0.18-0.23, with this fix 0.02 here). See gpu.js startJob, KEEP_UPPER.
      // map=equal: the default log cycles are high-frequency bands, so
      // reprojecting a held image shifts many pixels by itself.
      await render(page, `${base}?color=escape&map=equal&at=-1.77644033,-0.002499864,0.0000212,3`);
      await page.evaluate(JUMP_HOOK);
      for (let i = 0; i < 25; i++) {
        await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 420, y: 240, deltaX: 0, deltaY: 60 });
        await sleep(40);  // deliberate: a steady wheel
      }
      await waitFor(page, "!camera.animating() && rendered", "the zoom to finish", 60000);
      await sleep(600);  // color fade
      const jumps = JSON.parse(await page.evaluate("JSON.stringify(window.__jumps)"));
      await load(page, `${base}?location=1&once`);  // drop the hook
      assert.ok(jumps.length > 10, `only ${jumps.length} frames drawn`);
      const worst = Math.max(...jumps);
      assert.ok(worst < 0.10, `a frame changed ${(100 * worst).toFixed(1)}% of its pixels`);
      assert.deepEqual(page.errors, []);
    });

    await t.test("the info panel minimizes to a badge, stays so, and ?hud=0 hides it", async () => {
      const state = `JSON.stringify({ shown: hud.classList.contains("show"), badge: !hudBadge.hidden })`;
      await load(page, `${base}?location=1&once`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: true, badge: false });
      await page.evaluate(`document.getElementById("hud-min").click(); true`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: false, badge: true });
      // Remembered across a reload; routine updates stay hidden.
      await load(page, `${base}?location=1&once`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: false, badge: true });
      // A message still shows, then it goes back to the badge.
      await page.evaluate(`updateHud("   link copied", 300); true`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: true, badge: false });
      await waitFor(page, "!hud.classList.contains('show') && !hudBadge.hidden", "the badge to come back");
      // The badge restores it (and that's remembered too).
      await page.evaluate(`hudBadge.click(); true`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: true, badge: false });
      // ?hud=0: nothing at all, messages included; i brings it back.
      await load(page, `${base}?location=1&once&hud=0`);
      await page.evaluate(`updateHud("   link copied"); true`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: false, badge: false });
      await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "i" })); true`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)), { shown: true, badge: false });
      await page.evaluate(`store("mb-hud", ""); true`);
    });

    await t.test("0 and Home fly back to the whole set and explore there", async () => {
      for (const key of ["0", "Home"]) {
        await render(page, `${base}?location=2&once`);
        await page.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)} })); true`);
        await waitFor(page, "!camera.animating() && rendered", "the flight home to finish", 60000);
        const got = JSON.parse(await page.evaluate(
          "JSON.stringify({ mode, view, cx: bigToDouble(camera.cam.center.x), d: camera.cam.distance })"));
        assert.equal(got.mode, "explore", key);
        assert.deepEqual(got.view, [-0.5, 0, 6.75, 256], key);
        assert.equal(got.cx, -0.5, key);
        assert.equal(got.d, 6.75, key);
      }
      assert.deepEqual(page.errors, []);
    });

    await t.test("tour order: each round visits every stop once, neighbors apart", async () => {
      const bad = await page.evaluate(`(() => {
        const problems = [];
        const near = (a, b) => Math.hypot(locations[a][0] - locations[b][0], locations[a][1] - locations[b][1]) < 0.05;
        for (let k = 0; k < 200; k++) {
          const first = k % n, o = shuffled(first);
          if (o[0] !== first || o.length !== n || new Set(o).size !== n) problems.push("not a permutation: " + o);
          for (let i = 1; i < o.length; i++) if (near(o[i - 1], o[i])) problems.push("neighbors adjacent: " + o);
        }
        return problems.slice(0, 3);
      })()`);
      assert.deepEqual(bad, []);
    });

    await t.test("URL parameters set the settings; bad values fall back", async () => {
      const state = "JSON.stringify({ r: rendererPref, scale: iterationScale, speed: anim.speed, dive: anim.dive, keep: anim.keep, map: colorMap, color: colorMode, palette, auto: autoRange, hd: hiRes })";
      await load(page, `${base}?renderer=cpu&scale=4&speed=fast&dive=0&keep=0&map=bands&color=escape&palette=ice&auto=0&hd=1&once`);
      assert.deepEqual(JSON.parse(await page.evaluate(state)),
        { r: "cpu", scale: 4, speed: 6, dive: false, keep: false, map: "bands", color: "escape", palette: "ice", auto: false, hd: true });
      await load(page, `${base}?renderer=nope&scale=-2&speed=bogus&map=nope&color=nope&palette=nope&once`);
      const d = JSON.parse(await page.evaluate(state));
      assert.equal(d.scale, 1);
      assert.ok(d.speed > 0 && d.speed !== 6);
      assert.ok(["auto", "gpu", "cpu"].includes(d.r));
      assert.ok(["equal", "blend", "bands", "cycles"].includes(d.map));
      assert.equal(d.color, "escape");
      assert.ok(d.palette !== "nope");
    });

    await t.test("HUD and buttons stay on screen and apart at common sizes", async () => {
      const sizes = [[390, 844, true], [844, 390, true], [360, 640, true], [820, 1180, true], [660, 500, false], [1280, 800, false]];
      try {
        for (const [w, h, touch] of sizes) {
          await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: touch });
          await page.send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: touch ? 5 : 0 });
          await load(page, `${base}?location=1&once`);
          for (const m of ["tour", "explore"]) {
            const r = JSON.parse(await page.evaluate(`mode = "${m}"; updateHud("", 60000);
              JSON.stringify((() => { const h = hud.getBoundingClientRect(), b = document.getElementById("mb-bar").getBoundingClientRect();
                return { overlap: !(h.right <= b.left || b.right <= h.left || h.bottom <= b.top || b.bottom <= h.top),
                         offscreen: h.left < 0 || h.right > innerWidth || h.top < 0 || h.bottom > innerHeight ||
                                    b.left < 0 || b.right > innerWidth || b.top < 0 || b.bottom > innerHeight }; })())`));
            assert.deepEqual(r, { overlap: false, offscreen: false }, `${w}x${h} ${touch ? "touch" : "mouse"} ${m}`);
          }
        }
      } finally {
        await page.send("Emulation.setTouchEmulationEnabled", { enabled: false, maxTouchPoints: 0 });
        await page.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
      }
    });

    const gpu = await page.evaluate("gpuRenderer.available");

    await t.test("without WebGL2 the page says why it uses the CPU renderer", async () => {
      const hook = await page.send("Page.addScriptToEvaluateOnNewDocument", { source:
        "{ const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (k, ...a) { return k === 'webgl2' ? null : g.call(this, k, ...a); }; }" });
      try {
        page.errors.length = 0;
        await load(page, `${base}?location=1&once`);
        assert.equal(await page.evaluate("renderer.name"), "cpu");
        assert.match(await page.evaluate("hud.textContent"), /GPU unavailable \(WebGL2 not supported\): using the CPU renderer/);
        assert.deepEqual(page.errors, []);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.result.identifier });
      }
      // Choosing the CPU isn't a fallback: no notice.
      await load(page, `${base}?location=1&once&renderer=cpu`);
      assert.doesNotMatch(await page.evaluate("hud.textContent"), /GPU unavailable/);
    });

    await t.test("a lost GPU context falls back with a notice; restoring it reloads the view", { skip: !gpu && "no WebGL2 here" }, async () => {
      await render(page, `${base}?at=-0.75,0.1,0.01`);
      assert.equal(await page.evaluate("renderer.name"), "gpu");
      await page.evaluate(`window.__lose = gpuRenderer.canvas.getContext("webgl2").getExtension("WEBGL_lose_context");
        window.__lose.loseContext(); window.__before = 1; true`);
      await waitFor(page, `renderer.name === "cpu"`, "the CPU fallback");
      assert.equal(await page.evaluate("renderer.name"), "cpu");
      assert.match(await page.evaluate("hud.textContent"), /GPU unavailable \(GPU context lost\)/);
      await page.evaluate("window.__lose.restoreContext(); true");
      await waitFor(page, `typeof window.__before === "undefined" && ${READY}`, "the page to reload");
      assert.equal(await page.evaluate("typeof window.__before"), "undefined", "page reloaded");
      assert.equal(await page.evaluate("renderer.name"), "gpu");
      assert.equal(await page.evaluate("new URLSearchParams(location.search).get('at')"), "-0.75,0.1,0.01");
    });
    await t.test("GPU renders below a 1e-30 pixel step (the FS_FE shader)", { skip: !gpu && "no WebGL2 here" }, async () => {
      page.errors.length = 0;
      await render(page, `${base}?at=-0.75,0.1,1e-28&once`);
      assert.equal(await page.evaluate("renderer.name"), "gpu");
      assert.deepEqual(page.errors, []);
    });

    await t.test("CPU workers start only when the CPU renderer renders", async () => {
      // Worker is wrapped before the page's scripts run, to count new ones.
      const hook = await page.send("Page.addScriptToEvaluateOnNewDocument", { source:
        "window.__workers = 0; { const W = Worker; window.Worker = class extends W { constructor(...a) { super(...a); window.__workers++; } }; }" });
      try {
        if (gpu) {
          await render(page, `${base}?location=1&once`);
          assert.equal(await page.evaluate("renderer.name"), "gpu");
          assert.equal(await page.evaluate("__workers"), 1, "only the reference-orbit worker");
        }
        await render(page, `${base}?location=1&once&renderer=cpu`);
        assert.ok(await page.evaluate("__workers") > 1, "CPU workers started");
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: hook.result.identifier });
      }
    });

    for (const view of VIEWS) {
      await t.test(`GPU matches CPU inside the set: ${view.name}`, { skip: !gpu && "no WebGL2 here" }, async () => {
        page.errors.length = 0;
        const g = await render(page, `${base}?${view.query}&color=trap`);
        assert.equal(await page.evaluate("renderer.name"), "gpu");
        const gi = await page.evaluate("renderer.status().effectiveIterations");
        // Same iteration count on the CPU (?iterations is the floor both
        // renderers grow from), so only precision differs.
        const c = await render(page, `${base}?${view.query}&color=trap&gpu=0&hd=1&iterations=${gi}`);
        assert.equal(await page.evaluate("renderer.name"), "cpu");
        const ci = await page.evaluate("renderer.status().effectiveIterations");
        if (process.env.DUMP) {
          for (const [k, img] of [["gpu", g], ["cpu", c]]) {
            fs.writeFileSync(path.join(process.env.DUMP, `${view.name.replace(/\W+/g, "-")}-${k}.ppm`),
              Buffer.concat([Buffer.from(`P6 ${img.width} ${img.height} 255\n`),
                Buffer.from(Array.from({ length: img.width * img.height * 3 }, (_, i) => img.px[Math.floor(i / 3) * img.bpp + i % 3]))]));
          }
        }
        assert.deepEqual(page.errors, []);
        const a = insideMask(g), b = insideMask(c);
        let either = 0, differ = 0;
        for (let i = 0; i < a.length; i++) { either += a[i] | b[i]; differ += a[i] ^ b[i]; }
        assert.ok(either > 50, `${view.name}: expected a visible minibrot (${either} inside pixels)`);
        // The renderers pick different iteration counts and the GPU's
        // float32 rounds differently, so the edges differ a little.
        const share = differ / either;
        assert.ok(share < 0.15, `${view.name}: GPU (${gi} iterations) and CPU (${ci}) disagree on ${(100 * share).toFixed(1)}% of inside pixels`);
      });
    }
  } finally {
    page.close();
    chrome.proc.kill();
    server.close();
    await sleep(200);
    fs.rmSync(chrome.profile, { recursive: true, force: true });
  }
});
