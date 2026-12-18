# mandelbrot/

Browser Mandelbrot viewer (published at https://arthurvigil.com/mandelbrot/).
Read `docs/README.md` first: layout, tests, deploy, adding tour stops, pitfalls.

- No build step, no dependencies. Classic scripts, one global each; contracts
  and URL parameters are documented at the top of `index.html`'s script.
- Test: `cd mandelbrot && npm test`. It includes headless-Chrome GPU-vs-CPU
  checks; run it after touching `core.js`, `gpu.js`, `cpu.js` or the tour.
- Not published (excluded in the root `_config.yml`): `docs/`, `tests/`,
  `tools/`, `package.json`, this file. New dev-only files here need adding
  there too.
- The GPU color shader (`FS_COLOR` in `gpu.js`) and `renderBand` (`core.js`)
  must implement the same color mappings, and the same goes for both
  renderers' `colorRange`.
- Functions shipped to workers via `toString()` must stay self-contained.
- Changing how the GPU renderer draws, iterates or schedules work (`gpu.js`,
  `camera.js`)? Measure it against the previous commit:
  `tools/frame-jumps.js` (image jumps while zooming) and `tools/bench-zoom.js`
  (time to final, drafts per second). Usage and caveats are in
  `docs/README.md` ("Measuring smoothness and speed"). Each run takes under
  a minute. Keep benchmarks that short and wait on them with a monitor, not
  sleeps.
- After pushing: GitHub Pages deploys in about a minute, but Cloudflare can
  serve stale `.js` for up to 4 hours; purge it or check with a
  `?nocache=` query.
