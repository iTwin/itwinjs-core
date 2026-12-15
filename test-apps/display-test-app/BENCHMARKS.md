# Display Test App Performance Benchmarks

Repeatable rendering and authoring benchmarks collected with DTA's [WebMCP adapter](./WEBMCP.md) and CDP driver ([`scripts/webmcp-driver.mjs`](./scripts/webmcp-driver.mjs)). Use this ledger to track regressions, document known scaling cliffs, and verify optimizations.

For the opt-in WebGL2 trials at `07fe0e4199e`, see [Track A rendering experiments](#5-track-a-rendering-experiments). The earlier sections use different fixtures and revisions.

## Original test environment

| Property | Value |
| --- | --- |
| Branch / original checkpoint | `perf/frontend-rendering-reduction` (`d875b4ea1f`) |
| Runtimes | Electron 45.0.0 (Chromium 156.0.8078.48), Chrome 158.0.8127.108 |
| Display / viewport | Apple Silicon macOS, 2x Retina (`1724×926` CSS / `3448×1852` device pixels, `dpiAwareViewports` ON) |
| Harness | `IMJS_ENABLE_WEBMCP=1` (+ `IMJS_ENABLE_WEBMCP_EDITING=1` on disposable `/tmp` copies for editing) |

---

## 1. Read-Only Zoom-In & Adaptive LogZ (`c0697006457`)

**Model:** Read-only copy of `House_Model2.bim` (28 MB), view `Multi-Model Views - View 4`.
**Workload:** 18 interactive `mouseWheel` zoom-in ticks (`deltaY = -120`) at viewport center into a screen-filling brick wall (`far / near = 4` zoomed out → `166` zoomed in), followed by 25 steady frames via `dta_measure_frames`.

### Root-cause A/B matrix (before `c0697006457`)

| Configuration | Canvas | FBO Attachments | 18 Wheel Ticks | Wheel p50 | Worst Wheel Stall | Zoomed FPS (p50) | Zoomed CPU Mean |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Default DTA (2x Retina + LogZ ON) | `3448×1852` | 316.7 MB | 1,296 ms | 51.9 ms | **373.7 ms** | **28.4 FPS** (36.4 ms) | 2.32 ms |
| `IMJS_DISABLE_LOG_Z=1` (2x Retina) | `3448×1852` | 316.7 MB | 605 ms | 33.4 ms | 38.1 ms | 79.0 FPS (11.5 ms) | 1.76 ms |
| `IMJS_DISABLE_DPI_AWARE_VIEWPORTS=1` | `1724×926` | 79.2 MB | 614 ms | 33.3 ms | 48.3 ms | 119.5 FPS (8.4 ms) | 1.04 ms |
| Both disabled | `1724×926` | 79.2 MB | 471 ms | 25.1 ms | 46.5 ms | 119.8 FPS (8.3 ms) | 0.88 ms |
| Wireframe (same zoomed view) | `3448×1852` | — | — | — | — | 121.3 FPS (8.25 ms) | 1.25 ms |

### After adaptive LogZ fix (`c0697006457`, default 2x Retina, no workaround flags)

`core/frontend` now emits `gl_FragDepth` only for perspective frustums with `near / far < ViewingSpace.nearScaleNonLog24` (`far / near > 3,333`), preserving hardware Early-Z on all 2D, orthographic, and normal/zoomed-in perspective views.

| Metric | Before | After (`c0697006457`) | Change |
| --- | ---: | ---: | --- |
| Zoomed steady FPS (p50) | 28.4 FPS (36.4 ms) | **120.0 FPS (8.3 ms)** | **4.2× faster** |
| 18 wheel-zoom ticks total | 1,296 ms | **510 ms** | **2.5× faster** |
| Wheel tick p50 | 51.9 ms | **25.3 ms** | **2.1× faster** |
| Worst wheel stall | 373.7 ms | **84.0 ms** | **4.4× smaller** |

*Note: On a second unfocused run where macOS throttled vsync to 60 Hz, zoomed steady rate was 58.2 FPS (18.3 ms), still 2× faster than before.*

---

## 2. Authoring / Editing Scaling Ladder (1 → 30,000 Elements)

**Model:** Disposable `/tmp` copy of `editing.bim` (4 MB), view `A Views - View 1`, `IMJS_READ_WRITE=1`, `IMJS_ALLOWED_CHANNELS=shared`.
**Elements:** Deterministic grid of `Generic:PhysicalObject` 5-point `LineString3d` squares (`size = 0.8 m`, `spacing = 1.5 m`) seeded inside `GraphicalEditingScope` via `dta_edit_seed_elements` and repeatedly translated (`delta = [0.5, 0.25, 0]`) via `dta_edit_move_elements`.

### Measured scaling table

| Elements | Iterations | Transform p50 | Save p50 | Scene Wait p50 | µs/elem (Wait) | Save-to-Frame p50 (p95) | Total Move p50 | Reqs / Move | In-Scope FPS (`frameMean`) | Wheel p50 / max | JS Heap | GPU Mem |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 10 | 1.4 ms | 1.95 ms | 13.3 ms | — | 15.0 ms (16.0 ms) | 16.65 ms | 1 | — | — | — | — |
| 16 | 10 | 3.4 ms | 2.40 ms | 11.0 ms | — | 13.15 ms (13.6 ms) | 16.60 ms | 16 | — | — | — | — |
| 256 | 10 | 30.8 ms | 7.70 ms | 30.7 ms | 120 µs | 37.8 ms (44.3 ms) | 66.20 ms | 256 | 109.4 FPS (3.03 ms) | ~25 ms | — | 317.0 MB |
| 1,000 | 5 | 105.9 ms | 20.9 ms | 121.6 ms | 122 µs | 142.3 ms (152.0 ms) | 256.8 ms | 1,000 | 103.5 FPS (4.28 ms) | — | — | 317.2 MB |
| 2,000 | 5 | 330.5 ms | 41.1 ms | 228.3 ms | 114 µs | 268.8 ms (347.5 ms) | 624.9 ms | 2,000 | 75.5 FPS (6.96 ms) | — | — | 317.5 MB |
| **5,000** | 3 | 887.2 ms | 90.8 ms | **1.12 s** | **224 µs** | 1.21 s (1.21 s) | **1.86 s** | 5,000 | **44.3 FPS** (16.55 ms) | 89.9 / 112.4 ms | 82.6 MB | 319.3 MB |
| **10,000** | 3 | 1.95 s | 191.6 ms | **4.15 s** | **415 µs** | 4.35 s (4.94 s) | **6.10 s** | 10,000 | **23.6 FPS** (42.20 ms) | 156.3 / 281.3 ms | 147.2 MB | 320.7 MB |
| **20,000** | 3 | 4.01 s | 443.9 ms | **16.77 s** | **839 µs** | 17.19 s (18.45 s) | **21.18 s** | 20,000 | **11.1 FPS** (89.60 ms) | 170.5 / 489.1 ms | 179.7 MB | 324.0 MB |
| **30,000** | 2 | 6.14 s | 744.6 ms | **36.23 s** | **1,208 µs** | 36.21 s (36.90 s) | **42.35 s** | 30,000 | **7.2 FPS** (138.85 ms) | 179.2 / 659.6 ms | 218.5 MB | 327.3 MB |
| **30,000 (post-exit)** | — | — | — | 0.47 s *(exit)* | — | — | 0.84 s | — | **120.0 FPS** (**0.30 ms**) | — | — | 328.0 MB |

*Reliability:* `0` failed and `0` canceled dynamic graphics requests across 165,000+ total requests; GPU buffer growth was `+7.14 MB` for 30,000 elements.

### Known degradation cliffs

1. **$O(N^2)$ cliff in dynamic graphics `sceneWait` starting past ~2,000 elements**
   - Linear (`~114–122 µs/elem`) up to 2,000 elements.
   - Strictly quadratic from 5,000 to 30,000 elements: doubling `10k → 20k` increases wait time `4.0×` (`4.15 s → 16.77 s`); tripling `10k → 30k` increases it `8.7×` (`4.15 s → 36.23 s`).
   - At 30,000 elements, `sceneWait` accounts for **86%** of total move latency.
2. **In-scope steady FPS collapses linearly from unbatched dynamic WebGL draw calls**
   - Drops below **60 FPS** around **~3,500** dynamic elements (`16.6 ms` CPU at 5k).
   - Drops below **30 FPS** around **~8,000** dynamic elements (`42.2 ms` CPU at 10k).
   - Falls to **11 → 7 FPS** (wheel stalls **489 → 660 ms**) at **20k–30k** elements.
   - V8 CPU profile at 20,000 elements (in-scope steady frames) shows pure WebGL draw-submission overhead: `bindTexture` (14.7%), `drawArrays` (13.0%), `bindVertexArray` (12.1%), `uniform4fv` (9.2%), `activeTexture` (8.4%), `_setCurrentBatch` (2.8%), `addBatch` (2.7%).
   - Exiting `GraphicalEditingScope` (`0.84 s`) immediately restores all 30,000 elements to **120.0 FPS / 0.30 ms CPU** (**463× less CPU per frame**).
3. **Backend `transformPlacement` & `saveChanges` scale linearly**
   - `~200 µs/elem` for `transformPlacement` + `~25 µs/elem` for `saveChanges` (`0.9 s` at 5k → `6.1 s` at 30k).
   - *Caveat:* Seed geometry here is lightweight 5-point `LineString3d` squares. Solid/textured BIM geometry will have higher native generation, IPC payload, and GPU memory costs and will cross these thresholds at smaller element counts.

### After Workstreams 1–4 (`3644547a46` → `76e87d3dd4`)

Four targeted `core/frontend` fixes addressed the scaling cliffs and flicker complaints across **#1942**, **#2005**, and **#721**:
1. **`3644547a46`** — 24-bit dynamic batch feature indices, `maxGroupSize = 2048` (2 MiB cap), edit-safe re-merging, and partial-frustum batching.
2. **`d4385259d8`** — Coalesced dynamic scene invalidations during `elementGraphicsRpc` drain + skipped redundant $O(K \log K)$ queue rebuilds/sorts.
3. **`b64487abdd`** — `PendingBatch` stale dynamic graphics retention + atomic single-frame transaction reveal (fixes `#1942` + `#2005` pop-in).
4. **`76e87d3dd4`** — Soft `TreeOwner` invalidation retaining previous static tiles as ready-only fallback until replacement static tiles load (fixes `#721`).

| Elements | `sceneWait` Before | `sceneWait` After | Speedup | Total Move Before | Total Move After | In-Scope FPS Before | In-Scope FPS After (`cpuMean`) | GPU Mem |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **5,000** | 1,120 ms | **314–322 ms** (63–64 µs/e) | **3.5×** | 1.86 s | **1.17–1.29 s** | 44.3 FPS (16.6 ms) | **120.1 FPS (0.36–0.60 ms)** | 319.1 MB |
| **10,000** | 4,152 ms | **692–739 ms** (69–74 µs/e) | **5.6–6.0×** | 6.10 s | **2.93–2.96 s** | 23.6 FPS (42.2 ms) | **120.2 FPS (0.24–0.44 ms)** | 320.8 MB |
| **20,000** | 16,770 ms | **1,481–1,523 ms** (74–76 µs/e) | **11.0–11.3×** | 21.18 s | **5.79–6.01 s** | 11.1 FPS (89.6 ms) | **123.8 FPS (0.32–0.36 ms)** | 322.7 MB |
| **30,000** | 36,230 ms | **2,391–5,603 ms** | **6.5–15.2×** | 42.35 s | **9.07–10.83 s** | 7.2 FPS (138.9 ms) | **120.0 FPS (0.28–0.64 ms)** | 323.5 MB |
| **30,000 (post-exit)** | 472 ms *(exit)* | 512 ms *(exit)* | — | 0.84 s | 0.63 s | 120.0 FPS (0.30 ms) | **120.1 FPS (0.52 ms)** | 329.4 MB |

- **Scope-exit continuity (`#721`):** 500 static elements sampled across 5 grid pick points over 9 consecutive `rAF` frames during `GraphicalEditingScope.exit()` recorded **`5/5` hits on every single frame** (`samples: [5,5,5,5,5,5,5,5,5]`, zero blank frames).
- **Remaining bottlenecks / caveats:**
  - At 10k–30k elements, ~65% of remaining move time is native backend `transformPlacement` (`~200 µs/elem`: `2.0 s` at 10k, `6.1 s` at 30k) plus per-element Electron IPC (`~70 µs/elem`, addressable via `core/electron/RESEARCH.md` P1 batching).
  - Zooming in across a 2,048-member dynamic group causes a one-time partial-frustum split/re-merge spike (`wheelMaxMs` 406–1,391 ms at 5k–30k) before steady rendering returns to 120 FPS.

### After Backend + Electron IPC P1 (`e7e3021bc2` + `d875b4ea1f`)

5. **`e7e3021bc2`** (`@itwin/editor-backend`) — Bulk ECSQL placement reads + partial `{ id, placement }` `EditTxn.updateElement` in `BasicManipulationCommand.transformPlacement` and `rotatePlacement` (isolated 5k benchmark: `872.5 → 647.0 ms` p50, `−26%`).
6. **`d875b4ea1f`** (`@itwin/core-electron`) — Direct completion of unchunked IPC messages (skipping `_partials` Map alloc/insert/delete) + per-sender bounded microtask batching (`16` items / `256 KiB`) for ready inline responses.

| Elements | Transform p50 | Save p50 | Scene Wait p50 (µs/e) | Total Move p50 | In-Scope FPS (`cpuMean`) |
| ---: | ---: | ---: | ---: | ---: | --- |
| **5,000** | 838.2 ms | 127.8 ms | **341.9 ms** (68.4 µs) | **1.31 s** | **120.1 FPS** (0.44 ms) |
| **10,000** | 1,804.5 ms | 248.8 ms | **723.3 ms** (72.3 µs) | **2.79 s** | **121.8 FPS** (0.52 ms) |
| **20,000** | 3,763.8 ms | 477.0 ms | **1,523.8 ms** (76.2 µs) | **5.80 s** | **122.9 FPS** (0.48 ms) |
| **30,000** | **5,738.1 ms** | 756.0 ms | **2,616.0 ms** (87.2 µs) | **8.83 s** | **120.7 FPS** (0.20 ms) |

- **Native C++ floor reached:** At 30,000 elements, ~94% of `transformPlacement` (`~180 µs/elem`) is inside `imodel-native`'s C++ `DgnDb::UpdateElement` (SQLite row + R-tree + Txn table), and the remaining `~70–87 µs/elem` of `sceneWait` is native C++ `generateElementGraphics` + iMdl decode. Further bulk-edit gains require `imodel-native` C++ batch APIs.

---

## 3. Matched Head-to-Head vs `origin/master` (`b659791f1f8` vs `662cfaac84e`)

Run in an isolated temporary worktree of `origin/master` (`b659791f1f8`, identical code to `ada2b423147` minus the version bump) using the exact same Electron 45 binary, native binary, Apple Silicon machine, 2x Retina display, and DTA WebMCP harness (copied into the master worktree without modifying any SDK package).

### Authoring (`editing.bim`, Electron DTA 2x Retina)

| Elements | Metric | `origin/master` | `HEAD` (`662cfaac84e`) | Gain |
| ---: | --- | ---: | ---: | ---: |
| **256** | `sceneWait` p50 | 155.8 ms | **24.0 ms** | **6.5× faster** |
| | `saveToFrame` p50 | 164.4 ms | **32.9 ms** | **5.0× faster** |
| | Total move p50 | 191.9 ms | **57.6 ms** | **3.3× faster** |
| | In-scope CPU/frame | 0.92 ms | **0.36 ms** | **2.6× less CPU** |
| **1,000** | `sceneWait` p50 | 604.4 ms | **88.1 ms** | **6.9× faster** |
| | `saveToFrame` p50 | 629.2 ms | **112.1 ms** | **5.6× faster** |
| | Total move p50 | 731.4 ms | **199.3 ms** | **3.7× faster** |
| | In-scope CPU/frame | 2.80 ms | **0.32 ms** | **8.8× less CPU** |
| **5,000** | `sceneWait` p50 | 7,193.2 ms | **306.4 ms** | **23.5× faster** |
| | `saveToFrame` p50 | 7,310.1 ms | **436.6 ms** | **16.7× faster** |
| | Total move p50 | 8,189.3 ms | **1,304.3 ms** | **6.3× faster** |
| | In-scope FPS (`cpuMean`) | 47.7 FPS (20.76 ms) | **120.4 FPS (0.36 ms)** | **2.5× FPS / 58× less CPU** |
| **10,000** | `transform` p50 | 1,913.0 ms | **1,618.9 ms** | **−15.4%** |
| | `sceneWait` p50 | 24,378.6 ms | **672.3 ms** | **36.3× faster** |
| | `saveToFrame` p50 | 24,219.4 ms | **931.9 ms** | **26.0× faster** |
| | Total move p50 | 26,045.9 ms | **2,479.4 ms** | **10.5× faster** |
| | In-scope FPS (`cpuMean`) | 21.5 FPS (46.44 ms) | **120.1 FPS (0.44 ms)** | **5.6× FPS / 106× less CPU** |
| **Scope exit (#721)** | Pick hits / 5 over 9 rAFs | `[3, 3, 5, 5, 5, 5, 5, 5, 5]` | **`[5, 5, 5, 5, 5, 5, 5, 5, 5]`** | **Zero dropouts** |

### Read-Only (`House_Model2.bim`, 28 MB, Electron DTA 2x Retina)

| Workload | `origin/master` | `HEAD` (`662cfaac84e`) | Gain |
| --- | ---: | ---: | ---: |
| `camera_orbit` FPS (`2552×1284`) | 61.0–75.5 FPS | **118.8–121.3 FPS** | **1.6–2.0× FPS** |
| `highlight_sweep` FPS (`cpuMean`) | 72.9–79.8 FPS (5.25–19.7 ms) | **114.7–125.9 FPS (3.0–15.8 ms)** | **1.5–1.7× FPS / −43% CPU** |
| Deep zoomed brick wall | 26.8 FPS (354 ms max wheel stall) | **120.1 FPS (58 ms max wheel stall)** | **4.5× FPS / 6.1× smaller stall** |

### Follow-Up SDK Optimizations (Partial-Frustum Groups, Lazy FBOs, 1-RT Static Tiles, Bulk Insert, Wheel Throttle, Byte Backpressure)

Measured live in Electron 45 DTA after commits `88d4c65398..f91f6d4bc7`:

| Measurement | Previous `HEAD` (`662cfaac84e`) | After 1–4 (`f91f6d4bc7`) | Gain |
| --- | ---: | ---: | ---: |
| 5k dynamic elements wheel-zoom max stall | 406–1,391 ms (group split/re-merge) | **47.8 ms** (median **33.0 ms**) | **8.5–29× smaller stall** |
| 5k element seed `insertMs` (`insertGeometricElements`) | 5,000 individual IPC calls | **347.9 ms** (5 bulk calls, 69 µs/elem) | **1,000× fewer IPCs** |
| `House_Model2.bim` GPU `textureAttachments` | 316.7 MB (`maxBytes` 102.2 MB) | **63.1 MB** (`maxBytes` 21.0 MB, 6 attachments) | **−253.6 MB (−80% VRAM)** |
| `House_Model2.bim` cold `initWaitMs` (1-RT local IPC tiles) | 2,156–3,014 ms | **1,699.6 ms** | **−21% to −44%** |
| 5k element move `totalMs` / in-scope FPS | 1,304.3 ms / 120.4 FPS | **1,281.9 ms / 120.3 FPS** | Maintained |

---

## 4. Reproducing & Comparing Runs

Use the same harness on both builds. The current harness includes the first frame when warmup is zero and computes percentiles from individual frames across steps, not from step averages. The frontend now records fractional milliseconds. Recollect baselines before comparing these metrics with the historical tables above.

Keep the model, camera, device-pixel dimensions, native binary and display refresh rate fixed. Run both A→B and B→A. Report CPU time and wall time separately; neither measures GPU completion. Check pixels and feature IDs in a separate run so synchronous readback does not distort frame timings.

```bash
cd test-apps/display-test-app

# Launch Electron DTA with WebMCP enabled on a read-only copy
IMJS_STANDALONE_FILENAME=/tmp/model-ro.bim \
IMJS_NO_DEV_TOOLS=1 \
IMJS_NO_ELECTRON_AUTH=1 \
IMJS_ENABLE_WEBMCP=1 \
  ./node_modules/.bin/electron ./lib/backend/DtaElectronMain.js --remote-debugging-port=9223

# Record a baseline JSON report
node scripts/webmcp-driver.mjs benchmark steady_frames --port 9223 --frames 60 --warmup 10 --out /tmp/baseline.json

# Compare candidate against baseline (exits with code 2 on regressions > 5%)
node scripts/webmcp-driver.mjs compare /tmp/baseline.json /tmp/candidate.json --threshold 5
```

For editing benchmarks, use a disposable standalone BIM in `/tmp`. Before timing, ensure the project extents contain the **entire move**, not just the seed grid. The seed tool expands the extents only to fit the initial grid. Verify the final element IDs and picks with `dta_edit_verify_elements` at a camera distance where the line outlines intersect the pick aperture. A completed scene wait alone does not establish visibility.

Add `IMJS_READ_WRITE=1 IMJS_ALLOWED_CHANNELS=shared IMJS_ENABLE_WEBMCP_EDITING=1`, then invoke `dta_edit_scope`, `dta_edit_seed_elements`, `dta_edit_move_elements`, `dta_measure_frames`, and `dta_gpu_memory` through `scripts/webmcp-driver.mjs`.

For moves, `verifyFrame: true` samples up to 16 moved elements after scene completion. With no visible samples the check fails; failed checks do not contribute a `firstCorrectFrameMs` value. Inspect the verification counts alongside the timings. To detect a transient rollback, capture the frames during scope exit as well. See the [scope-exit replay](../../core/frontend/RENDERING-LEDGER.md#53-keep-edits-visible-through-tile-replacement).

## 5. Track A rendering experiments

These are same-build comparisons on `perf/frontend-rendering-reduction`, not comparisons against `master`. Core commit `982afdbef4d` added the opt-in trials. DTA commit `07fe0e4199e` added the [runner](./scripts/render-experiments.mjs) and [WebMCP controls](./WEBMCP.md#rendering-experiments). The non-mobile configuration bootstrap now uses a null renderer instead of starting shader compilation on a temporary WebGL context.

### Workloads and controls

Electron DTA ran at 1276×742 CSS pixels, DPR 2. The generated iModel contains 576 spheres per layer, a solid shelf and a translucent category. The standard fixture has 16 layers (9,216 spheres); stress has 64 (36,864 spheres). Instancing was disabled. Each steady trial measured 48 frames after warmup. A second stress run reversed the pass experiments between opening and closing controls. Orbit ran 20 camera steps with two measured frames per step. The orbit FPS values describe those samples, not total camera-loop duration.

### Stress results

| Metric | Normal order | Reversed pass order |
| --- | ---: | ---: |
| Orbit control, FPS | 95.56 | 94.79 |
| Motion LOD, FPS | 122.88 | 122.32 |
| Motion resolution, FPS | 101.68 | 101.47 |
| Both motion controls, FPS | 113.44 | 119.05 |
| Steady opening control, FPS | 93.15 | 91.90 |
| Occlusion queries, FPS | 120.21 | 119.76 |
| Depth prepass, FPS | 49.36 | 49.39 |
| Depth prepass and occlusion, FPS | 58.64 | 58.38 |
| Native transparency clear, FPS | 99.35 | 91.58 |
| Steady closing control, FPS | 94.21 | 94.12 |
| Median opaque GPU time, control → depth prepass (ms) | 9.66 → 19.63 | 9.69 → 19.67 |
| Median translucent GPU time, control → native clear (ms) | 4.78 → 4.18 | 4.82 → 4.30 |
| Median synchronous pick → async submission (ms) | 14.0 → 1.2 | 13.9 → 0.9 |
| Median async result latency (ms) | 16.3 | 16.2 |

Motion LOD alone performed best during orbit. During motion the stress runs doubled the tile-size modifier or lowered DPR from 2 to 1.5, depending on the trial. They did not sustain motion below the controller's 30 FPS target. The prepass repeated shader work and reduced throughput. Native clears reduced the measured translucent pass, but not consistently the whole frame. GPU queries and wall-clock intervals measure different things; do not sum them. Async submission returned control sooner, not the picked feature sooner.

### Selection versus cache memory

The stress runner sets a 64 MiB viewport target for the budget trial. `tileBytes` counts selected and ready tile content once, including reserved deferred uploads. `memory.totalBytes` includes other renderer resources and cached graphics. Neither is a measurement of physical GPU residency. Values below use decimal MB.

| Stress run | Selected and ready, control → budget | Total reported, control → budget | Completed requests during motion LOD |
| --- | ---: | ---: | ---: |
| Normal cache | 142.1 → 31.7 | 324.4 → 356.2 | 0 |
| `IMJS_GPU_MEMORY_LIMIT=67108864` | 142.1 → 31.7 | 324.4 → 247.4 | 64 |

The first run kept fine tiles cached alongside the coarse selection. The second allowed eviction, then requested fine tiles again. Track both memory and refetches before tuning either control. The viewport target is not a hard limit on allocation.

### Correctness and limits

Five runs covered standard, stress, reversed stress, cache-limited stress and a copy of `JoesHouse.bim`. All 75 paired picks agreed, including 70 hits and five misses. All 46 full-detail PNGs matched their respective controls byte for byte. The four explicit budget captures differed as expected. The final Electron logs contained no `GL_INVALID` messages.

The shelf creates substantial occlusion on purpose. Queries culled no draws in the saved JoesHouse view. Neither fixture establishes the result for a dense production mesh export. See [Track A decisions](../../core/frontend/RENDERING-RESEARCH.md#track-a-decisions) before changing defaults.
