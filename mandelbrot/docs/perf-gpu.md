# GPU renderer performance notes (mandelbrot/gpu.js)

## How it was measured

- Headless Chrome 157 (`--headless=new --use-angle=metal`), with WebGL2 on the
  real GPU (ANGLE Metal, Apple M5 Pro) and timer queries available. Window
  1600x1000, device scale 1 and 2 (the canvas is 1600x913 or 3200x1826). Driven
  over the DevTools protocol, serving master's core.js (with the faster
  reference orbits) in place of the worktree's copy.
- Scenario: settle at stop 0, tour dive 0 -> 10 (to 2.23e-20, about 23 s), dive
  10 -> 1 (about 58 s), then three click zoom-ins at the deep stop.
- Recorded per frame: rAF interval, main-thread time inside `gpuRenderer.frame`,
  job stage, iterations done, budget. Also counted GL calls and timer query
  results, plus a CPU profile. Time-to-final ("settle") runs from the first
  frame with the final job to `status().done`.
- The CPU side of draft stats (sample collection, `colorRange`, `blendRange`)
  was also timed in Node on synthetic 16k-sample buffers, checking old and new
  give identical ranges.

## Where the time goes

- **GPU budget overshoot (the main problem).** The budget was
  `rate * TARGET_MS`, with `rate` an average of timer measurements in
  pixel-iterations per ms. But what a pixel-iteration costs varies about tenfold:
  an image's first passes iterate every pixel, and its later passes mostly skip
  pixels that have already escaped. The cheap tail of one draft inflated `rate`,
  so the next draft's first frame submitted 5-15x too much work. At device scale
  2, timer queries showed 100-170 ms frames in the deep part of a dive (56-69
  frames over 25 ms per dive, up to 100 ms between frames). Draft scale grew to
  1.0 anyway, because it adapts on frame *count* and the overlong frames were few.
  Timer queries were accurate, just 3-5 frames late.
- **Draft stats on the CPU.** These cost about 0.5-1.1 ms per draft on this
  machine (sorting 16k samples, a `Set` for the repeat test, and an orbit trap
  equalize that gets thrown away when auto mode switches to escape time). This
  is the largest JS cost in the profile, but small next to the GPU.
- **Not significant here:** reference uploads (`makeRef`/`texSubImage2D` came
  to under 10 ms in total over about 85 s), the `useRange` quantile upload
  (2 KB per draft), and draw/reduce passes. With the fast core.js there were no
  final-job restarts on a centered reference in these runs.

## Changes (all in mandelbrot/gpu.js)

1. **Per-job iteration budget.** Each timer result is stored on its job
   (`job.rate`). A job's later passes only get cheaper, so its last measurement
   is a safe rate for the rest of it. The global `rate` now tracks only jobs'
   *first* frames: it drops at once and rises slowly (20% per measurement). A
   new job's budget therefore comes from what first frames cost, not from the
   previous image's tail. The frame-time fallback without timer queries is
   unchanged.
2. **Larger budget once settled.** When the camera sits on the final job's view,
   the budget is `SETTLED_MS = 13` instead of `TARGET_MS = 9`. Nothing is moving
   then, and this wins back most of the time-to-final lost by no longer
   overshooting.
3. **Cheaper draft stats.** Samples are collected into Float64Arrays and sorted
   in place, once, and only for the kinds `colorRange` actually reads. The repeat
   share is counted from the sorted values (the same result as `new Set`, NaNs
   included). Auto mode checks the repeats before equalizing the orbit trap
   values, so the unused equalize is gone. Output is bit-identical to before in
   Node across trap, escape and auto modes, with flat, medium and smooth data,
   including the stored-sample recolor path.
4. **No repeated colorize while waiting for a readback.** A growing final
   recolored its overlay (and redrew) on every frame spent waiting for the stats
   fence. It now colors once, just before issuing the reduce.

## Effect (device scale 2, before -> after)

| | before | after |
|---|---|---|
| dive 0->10, frames > 25 ms | 56-69 | 0 |
| dive 0->10, worst frame interval | 76-101 ms | 17.6-17.9 ms |
| dive 10->1, frames > 25 ms / worst | 3-8 / 201-249 ms | 0 / 17.8 ms |
| drafts completed, dive 0->10 | 207-229 | 304-316 |
| settle after dive 0->10 | 404-469 ms | 486 ms (685-1237 ms without change 2) |
| settle after clicks | 386 / 700 / 151 ms | 456 / 735 / 203 ms |
| `colorRange` + collect per draft (Node) | 0.4-0.93 ms | 0.18-0.68 ms |

At device scale 1 the baseline was already smooth on this GPU, with no frames
over 25 ms, so that size wasn't re-measured. Settle times vary between runs by
about ±30%. Finals are slightly slower than before, because the old code
finished them by overshooting the frame budget, which caused visible stalls.

## Evaluated and not done

- **Uploading only the new rows of an extended reference:** measured
  negligible here (see above).
- **Not restarting a nearly finished final when a centered reference
  arrives:** it never happened in these runs with the fast core.js, and the
  centered reference is part of the precision design.
- **A smaller sample grid for drafts:** after change 3 it would save only
  about 0.2 ms, and it would make quantiles noisier (a visual risk).
- **Skipping identical `useRange` uploads:** it is already skipped when the
  range object is the same, and blended draft ranges differ every time anyway.
- **One reference fetch per iteration instead of two** (2026-12): `FS_F32`
  and `FS_FE` fetch `refAt(m)` at the top of each step, the same texel as the
  previous step's `refAt(m + 1)`. Carrying `Z = Zn.xy` across steps (zero on
  rebase) gave bit-identical images but was 3-6% *slower* on Apple M5 Pro
  (ANGLE Metal, 3200x2000): medians 1081 -> 1143 ms (stop 2), 396 -> 413 ms
  (stop 4), 516 -> 532 ms (stop 10), 15 interleaved runs each. Likely the
  texture cache already serves the repeat fetch, and carrying Z puts the
  next fetch's latency on the loop's dependency chain. Not re-measured on
  other GPUs. Method: settle a stop with `?once&renderer=gpu`, then time
  `renderer.stop(); camera.refresh()` until `renderer.status().done`
  (`camera.refresh()` alone doesn't restart a finished final).
- **Deferring shader status checks** (2026-12): submitting all compiles and
  links at init and checking `LINK_STATUS` only when a program is first used
  (FS_FE lazily, with `KHR_parallel_shader_compile`), plus one shared vertex
  shader. On Apple M5 Pro with the GPU program caches disabled, init finished
  7-9 ms sooner, but the first colored image and the final weren't
  measurably sooner (run-to-run spread +-30-50 ms): the wait just moves to
  the first draw. Might matter on Windows/ANGLE-D3D, where looping shaders
  compile slowly; not measured there.

## Follow-ups / not verified

- Only one GPU (Apple M5 Pro, headless Chrome) was tested: no other GPUs,
  browsers or displays, no 120 Hz screens, and no devices without timer queries,
  where the frame-time fallback is used and was not changed.
- Colors were not compared pixel by pixel in a browser. The color math is
  identical by construction (Node check), and the budget only changes how many
  iterations run per frame, not the result.
- Larger idea, which needs camera.js: start the final render at the start of a
  click zoom-in. Zoom-ins send no drafts, so the GPU sits idle for the roughly
  600 ms animation. Starting there could cut time-to-final after a click by
  about that much.

## Zoom continuity (held image, `?keep=`)

What the owner noticed: the image changes while zooming. Drafts render at
the base iteration count (`limitFor`) and often at reduced resolution, and
the first one to complete replaced the settled final outright. Filaments
turned black and colors jumped at the start of every zoom-out, drag, wheel
zoom and dive. Other causes found on the way:
- Finals could finish with fewer iterations than the image they replaced.
- Zoom-out drafts lag the camera, so a black border grew around each one.
- A final restarted on a centered reference blinked its progress overlay off.
- Auto coloring switching between orbit trap and escape time mid-dive cut
  instead of blending: `blendRange` can't mix kinds.

How it works now (`gpu.js`, see the comment at `hold`):
- **Held image.** The last final stays on screen over the drafts. Drafts
  fill in around it and use its color range, so there's no seam. It fades
  out over `FADE_MS` once it is stretched to `KEEP_BLUR` (2x) a draft's
  pixel size, or shrinks below `KEEP_MIN_WIDTH` (1/5) of the screen.
  Afterwards drafts move toward their own colors in small steps
  (`KEEP_CATCHUP`).
- **Iterations.** Drafts never go below the iteration count of the last
  final while it covers at least `KEEP_COVER` (1/20) of their view. Finals
  start directly at that count. On a zoom-out they don't probe a doubling
  past it. On a zoom-in they start from the count that last helped
  (`useful`) and probe once, as usual. That keeps the count from creeping
  upward with each click.
- **Draw order.** Front image, then a draft's progress overlay, then any
  fading old colors, then the held image, then a final's progress overlay.
  A draft's overlay must stay under a fade, or it flickers through it.
- **camera.js.** Click zoom-outs draft their end view once, since it
  contains every view on the way. Other zoom-outs (wheel, pinch, dives)
  render drafts at 1.4x the camera's distance (`OVERSCAN`).

### Measurements

Measured with `tools/frame-jumps.js`: 800x500 window, start at stop 4,
dive to stop 10 over 15 s. "Jump" is the worst frame's share of pixels
that changed by more than 64 (of 255) from the previous frame reprojected.

| scenario | jump before | jump after | max black before | max black after |
|---|---|---|---|---|
| click zoom-in | 0.009 | 0.009 | 0.096 | 0.096 |
| shift-click zoom-out | 0.21 | 0.067 | 0.31 | 0.007 |
| 3 quick zoom-outs | 0.26 | 0.099 | 0.27 | 0.067 |
| wheel zoom-in | 0.24 | 0.056 | 1.0 | 0.58 |
| wheel zoom-out | 0.37 | 0.13 | 0.31 | 0.22 |
| drag | 0.21 | 0.036 | 0.21 | 0.04 |
| dive | 0.59 | 0.28 | 0.16 | 0.03 |

Wheel zoom-in ends at black 0.49 in both versions (the minibrot fills the
view). The dive's 0.59 was the coloring kind switch; now about 0.02 there.

Cost, measured with `tools/bench-zoom.js`: 1600x1000 at device scale 2,
medians, against 948874f (before the held image). Time from the end of the
zoom animation to the final image:
- stop 4: zoom-out 304 -> 322 ms, zoom-in 404 -> 404 ms
- stop 10: zoom-out 469 -> 455 ms, zoom-in 505 -> 505 ms
- drafts per second while wheeling: 12 -> 12

While dragging, drafts per second drops about 20%, since drafts inherit the
held image's iterations. A 2x cap on those iterations recovered it. But the
dragged edges, the only draft pixels visible under the held image, measured
the same with or without the cap (black share in the outer 12%: mean
0.018-0.026 either way). Capping also put black drafts on screen when a
wheel zoom-in let go of the held image, so there is no cap. Before the
`useful` count, finals had to double up to the inherited count, and stop 4
was 50-72% slower.

### Weaknesses

- Only measured on one GPU (Apple M5 Pro, headless Chrome). No phones, no
  devices without timer queries, no 120 Hz.
- On wheel zoom-out, the first tick shows a black border before any draft
  exists, since overscan only starts with the second draft. Dive zoom-outs
  still show single-frame jumps of about 0.2-0.28: the colors catching up
  after the held image is let go.
- While a dive zooms out under the held image, the drafts around it use its
  color range, so the outer area looks a little dull until it is let go.
- Drafts under the held image do their full work even where it covers them.
- A zoom-out final inherits the count it replaces, even if the wider view
  needs fewer. Repeated zoom-outs from a deep minibrot keep that count all
  the way out. This costs time but no detail.
- The held image's colors are fixed RGBA8 values: it can't be recolored to
  match drafts, hence the range lock. Keeping its per-pixel values (S1/S2)
  would allow recoloring, at 2 RGBA32F textures (about 190 MB at 3200x1826).
- The 1/5-width and 2x-blur thresholds and the catch-up rate are hand-tuned
  on a few scenarios.
- `frame-jumps.js` reads every frame back, which slows frame rates. Compare
  its runs with each other, not with real use.

### Ideas

- Let go only once a draft at full iterations has completed for the current
  view (request one, keep holding until it lands), instead of predicting
  from the thresholds. "Never reveal something worse" would then hold at the
  let-go too.
- Skip pixels covered by the held image in draft passes (scissor or discard
  inside its rectangle minus a margin), so draft cost scales with the
  visible strips. The let-go then needs the idea above.
- Overscan the first wheel-out draft too: predict direction from the wheel
  delta, not from the previous draft.
- Store a compact value texture for the held image (smooth value plus trap
  value), so it can be recolored with each draft's range. No range lock, no
  dull outer area, no catch-up.
- Start the final render during a click zoom-in (also in the list above).
  The GPU idles during the animation, and the held/stretched image covers
  the screen anyway.
- Cap the inherited iteration count on zoom-out by the share of the view
  the source image covers, so long zoom-outs from deep minibrots come down
  to the base count.

### Wheel zoom-out, wheel-in pops, edge feather (2026-12-17)

Owner's view `color=escape&at=-1.77644033,-0.002499864,0.0000212,3`. Three
changes on master dc8c36e. frame-jumps (maxJump / pops / black max / edge
max), 2 runs each, old tools (not comparable with later numbers).

| Scenario | master (owner) | branch (owner) | master (default) | branch (default) |
|---|---|---|---|---|
| wheelout | .179-.226 / 11-14 / .94 / .95-1.0 | .084 / 4-5 / .869 / .879 | .147 / 24-27 / .217 / .497 | .099 / 9 / .216 / .497 |
| wheelin | .033-.103 / 3-10 | .013-.016 / 0 | .05-.066 / 5-6 | .063-.066 / 1-4 |
| zoomin | .029 / 6 | .024 / 1 | .009 / 0 | .008 / 0 |
| zoomout | .014 / 0 | .014 / 0 | .067 / 1 | .014-.023 / 0-1 |
| drag | .004 / 0 | .004 / 0 | .02-.033 / 1-2 | .013-.017 / 0 |

bench-zoom (DRAFTS=1, 2 rounds): settle times -3..+5%, drafts/s wheel 11.2
vs 11.6, drag 10.9 vs 10.9: noise. The browser test's worst frame on the
branch is about 0.02 (threshold 0.10; master 0.18-0.23).

What helped: drafts keep the previous draft's count (`KEEP_UPPER`); easing
the final's overlay in (`SHOW_MS`) with premultiplied textures (wheelin pops
3-10 to 0); the held-image edge feather and cubic upsampling.

The first version of the draft rule looked at `front`, the last completed
image. At a high count drafts are slow, so `front` was often still the final
and the cliff came back in about 1 run in 3 (maxJump .24, screen black at
7e-5). It now goes by the last draft started (`lastDraft`, cleared when a
final completes): 10 of 10 runs without the cliff.

### Evaluated and not done (zoom continuity, 2026-12-17)

- **1.4x more draft pixels each way on zoom-out** (`setTarget` overscan):
  owner wheelout maxJump 0.226 vs 0.205 on master, edge 1.000 vs 0.953,
  wheel drafts/s -17%. Worse on every count.
