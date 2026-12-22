# Display Test App Performance Benchmarks

Repeatable rendering and authoring benchmarks collected with DTA's [WebMCP adapter](./WEBMCP.md) and CDP driver ([`scripts/webmcp-driver.mjs`](./scripts/webmcp-driver.mjs)). Use this ledger to track regressions, document known scaling cliffs, and verify optimizations.

For the opt-in WebGL2 trials at `07fe0e4199e`, see [Track A rendering experiments](#5-track-a-rendering-experiments). For the matched full-branch comparison against `master` across all rendering aspects at `f76b53372b9`, see [Section 6](#6-full-branch-comparison-vs-master-b659791f1f8-vs-f76b53372b9). The earlier sections use different fixtures and revisions.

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

---

## 6. Full Branch Comparison vs `master` (`b659791f1f8` vs `f76b53372b9`)

Matched head-to-head Electron DTA comparison of `perf/frontend-rendering-reduction` (`f76b53372b9`, 114 commits) against its exact merge-base `master` (`b659791f1f8`).

### Environment & Controls

| Property | Value |
| --- | --- |
| Baseline (`master`) | `b659791f1f8` in an isolated temporary worktree; zero SDK changes (DTA WebMCP harness copied into `test-apps/display-test-app` only, preserving `master`'s startup bootstrap) |
| Candidate (`branch`) | `perf/frontend-rendering-reduction` (`f76b53372b9`) |
| Runtime & native | Electron `45.0.0`, `@bentley/imodeljs-native` `5.17.31` (identical on both) |
| Hardware & window | Apple Silicon macOS, 2× Retina, `IMJS_WINDOW_SIZE=1280,900`, fresh `--user-data-dir` per launch, Chromium background throttling disabled for editing/targeted suites |
| Correctness checks | `0` `GL_INVALID` errors across all runs; 100% element-ID pick parity across every paired grid |

*Measurement note:* `master`'s `FrameStats` records integer ms (`Date.now()`), whereas `branch` records fractional ms (`performance.now()`). Wall-clock FPS, `EXT_disjoint_timer_query_webgl2` GPU timers, `sceneWait`, `saveToFrame`, startup latency, pick latency, and `RenderMemory` are unaffected.

### 6.1 Adaptive LogZ & GPU Overdraw (Read-Only Real iModels)

`House_Model2.bim` (28 MB, `Multi-Model Views - View 4`), `Plant.bim` (12 MB), and `JoesHouse.bim` (1.3 MB). Deep zoom used 24 rapid `mouseWheel` ticks (`deltaY = -120`) into the screen-filling brick wall.

| Workload / Metric | `master` | `branch` | Change |
| --- | ---: | ---: | --- |
| `House_Model2` default view GPU Total p50 | 15.55 ms | **7.37 ms** | **2.11× faster GPU (−53%)** |
| `House_Model2` View 4 pre-zoom GPU Total p50 | 18.20 ms | **12.30 ms** | **1.48× faster GPU (−32%)** |
| `House_Model2` View 4 zoomed brick-wall GPU Total p50 | 76.45 ms | **10.71 ms** | **7.14× faster GPU (−86%)** |
| ↳ `Render Opaque` GPU p50 | 13.55 ms | **2.35 ms** | **5.76× faster** |
| ↳ `Render Translucent` GPU p50 | 13.61 ms | **2.28 ms** | **5.97× faster** |
| ↳ `Composite` GPU p50 | 13.99 ms | **2.75 ms** | **5.09× faster** |
| 24-tick rapid wheel-zoom worst stall (`max`) | 51.58 ms | **34.35 ms** | **−33% peak stall** |
| `Plant.bim` steady GPU Total p50 | 10.53 ms | **6.71 ms** | **1.57× faster GPU (−36%)** |
| `JoesHouse.bim` steady GPU Total p50 | 15.46 ms | **11.89 ms** | **1.30× faster GPU (−23%)** |

### 6.2 Dense Multi-Model & OIT Stress Scene (64 models, 36,864 spheres, instancing OFF)

Generated `layers-64.bim` (64 models, 576 spheres/layer, shelf occluder, 25% translucent glass), run in interleaved A→B and B→A order with default-on settings (no Track A flags):

| Metric | `master` (#1 / #2) | `branch` (#1 / #2) | Change |
| --- | ---: | ---: | --- |
| Cold startup-to-ready | 2,759 / 2,079 ms | **1,832 / 1,886 ms** | **−10% to −34%** |
| Steady FPS | 56.1 / 56.9 FPS | **100.6 / 98.5 FPS** | **1.76× faster** |
| Steady GPU Total p50 | 59.20 / 58.30 ms | **22.39 / 22.96 ms** | **2.59× faster GPU (−61%)** |
| Camera orbit FPS | 62.6 / 63.5 FPS | **111.1 / 110.2 FPS** | **1.76× faster** |
| GPU memory (`textureAttachments`) | 340.0 MB (196.9 MB) | **324.4 MB (181.8 MB)** | **−15.6 MB** |
| Cold pick | 111.3 / 199.5 ms | **78.3 / 79.2 ms** | **1.4–2.5× faster** |
| Unchanged-frame picks p50 (10-pt grid) | 62.9 / 62.8 ms | **31.3 / 31.1 ms** | **2.0× faster (−50%)** |

### 6.3 Cold Startup, Tile Delivery & Decoding

| Model | Metric | `master` | `branch` | Change |
| --- | --- | ---: | ---: | --- |
| `Extents_Modelsoutside.bim` (36 MB) | Cold startup-to-ready | 1,819.5 ms | **1,530.2 ms** | **−15.9%** |
| `Plant.bim` (12 MB) | Cold startup-to-ready | 1,681.2 ms | **1,513.0 ms** | **−10.0%** |
| `Plant.bim` (12 MB) | `tileAdmin.decoding.total` | 181 ms | **94 ms** | **−48%** |
| `JoesHouse.bim` (1.3 MB) | Cold startup-to-ready | 1,757.4 ms | **1,606.2 ms** | **−8.6%** |
| `House_Model2.bim` (28 MB, 3 interleaved pairs) | Cold startup p50 (range) | 1,708.0 ms (1620–1895) | **1,679.8 ms (1673–1761)** | **−1.7% (tighter variance)** |
| `layers-64.bim` (64 models) | `tileAdmin.decoding.total` | 351–451 ms | 641–1,128 ms | *Higher summed decode despite faster wall startup* |

### 6.4 GPU Memory / VRAM & Compositor FBO Lifecycle

| Scenario | `master` | `branch` | Savings |
| --- | ---: | ---: | --- |
| Opaque default view (`Extents_Modelsoutside`) — total (`textureAttachments`) | 197.5 MB (196.9 MB) | **61.1 MB (60.6 MB)** | **−136.4 MB (−69.1% VRAM)** |
| Translucent default views (`House_Model2`, `Plant`, `JoesHouse`, `layers-64`) — `textureAttachments` | 196.9 MB | **181.8 MB** | **−15.1 MB** (lazy hilite/AO/EDL) |
| Disable transparency (`layers-64` SmoothShade → HiddenLine) — `textureAttachments` | 196.9 MB → 196.9 MB | 181.8 MB → **60.6 MB** | **−121.2 MB (−66.7% released)** |

### 6.5 Picking & Highlight Sweep

| Workload / Model | `master` | `branch` | Change |
| --- | ---: | ---: | --- |
| Unchanged-frame picks p50 — `layers-64` | 62.9 ms | **31.2 ms** | **−50%** |
| Unchanged-frame picks p50 — `Plant` / `JoesHouse` | 6.3 / 6.3 ms | **4.2 / 4.2 ms** | **−33%** |
| Unchanged-frame picks p50 — `House_Model2` / `Extents` | 7.1 / 1.5 ms | **5.7 / 1.2 ms** | **−20%** |
| `highlight_sweep` FPS — `House_Model2` / `JoesHouse` / `Plant` | 101.1 / 105.4 / 110.5 FPS | **111.9 / 114.2 / 116.8 FPS** | **+5.7% to +10.7%** |

### 6.6 Authoring / Graphical Editing & Dynamic Tiles

Disposable copies of `test_ec_4003.bim` inside `GraphicalEditingScope` (`LineString3d` squares at 256–10,000 elements, plus 1,000 solid 3D boxes with visible edges):

| Workload / Scale | Metric | `master` | `branch` | Gain |
| --- | --- | ---: | ---: | --- |
| **Lines N=256** | Seed total (`insertMs`) | 217.3 ms (34.6) | **63.7 ms (16.2)** | **3.4× faster** |
| | `sceneWait` / `saveToFrame` / `totalMove` p50 | 155.6 / 162.0 / 183.7 ms | **25.1 / 29.9 / 47.0 ms** | **6.2× / 5.4× / 3.9×** |
| **Lines N=1,000** | Seed total (`insertMs`) | 755.0 ms (115.6) | **162.9 ms (57.8)** | **4.6× faster** |
| | `sceneWait` / `saveToFrame` / `totalMove` p50 | 603.3 / 621.3 / 700.6 ms | **57.7 / 75.7 / 140.6 ms** | **10.5× / 8.2× / 5.0×** |
| | In-scope FPS (`cpuMean`) | 119.9 FPS (2.10 ms) | **120.1 FPS (0.525 ms)** | **4.0× less CPU** |
| **Lines N=5,000** | Seed total (`insertMs`) | 6,985.3 ms (586.1) | **651.1 ms (269.1)** | **10.7× faster** |
| | `transform` p50 | 750.5 ms | **638.2 ms** | **−15.0%** |
| | `sceneWait` / `saveToFrame` / `totalMove` p50 | 5,664.5 / 5,746.0 / 6,509.1 ms | **247.0 / 325.8 / 964.0 ms** | **22.9× / 17.6× / 6.8×** |
| | In-scope FPS (`cpuMean` / GPU Total p50) | 46.1 FPS (15.60 / 19.34 ms) | **119.8 FPS (0.585 / 9.53 ms)** | **2.6× FPS / 26.7× less CPU / 2.0× GPU** |
| **Lines N=10,000** | `transform` p50 | 1,312.1 ms | **1,127.5 ms** | **−14.1%** |
| | `sceneWait` / `saveToFrame` / `totalMove` p50 | 19,863.4 / 20,108.5 / 21,545.9 ms | **501.9 / 693.3 / 1,926.1 ms** | **39.6× / 29.0× / 11.2×** |
| | In-scope FPS (`cpuMean` / GPU Total p50) | 21.4 FPS (46.45 / 20.35 ms) | **120.0 FPS (0.61 / 9.22 ms)** | **5.6× FPS / 76.1× less CPU / 2.2× GPU** |
| **Single edit in 5k batch** | `sceneWait` / `saveToFrame` p50 | 35.9 / 53.5 ms | **8.9 / 13.9 ms** | **4.0× / 3.8× faster** |
| **Single edit in 10k batch** | `sceneWait` / `saveToFrame` p50 | 83.5 / 113.3 ms | **13.1 / 15.0 ms** | **6.4× / 7.6× faster** |
| **Solid meshes N=1,000 (w/ edges)** | `sceneWait` / `saveToFrame` / `totalMove` p50 | 624.1 / 644.3 / 741.0 ms | **63.2 / 80.8 / 148.4 ms** | **9.9× / 8.0× / 5.0×** |
| | In-scope `cpuMean` / GPU Total p50 / VRAM | 4.95 ms / 15.65 ms / 199.0 MB | **0.585 ms / 11.10 ms / 183.5 MB** | **8.5× less CPU / 1.4× GPU / −15.5 MB** |
| | Single-mesh edit inside 1k batch (`saveToFrame`) | 23.4 ms | **15.4 ms** | **−34%** |
| **Partial-frustum 12-tick wheel-zoom (5k lines)** | `p50` / `total` / `max` | 59.3 / 780.8 / 114.8 ms | **24.9 / 602.7 / 252.4 ms** | **2.4× faster p50**, *1 higher `max` spike* |
| **Scope-exit continuity** | Pick hits / 5 across 6 transition samples | `[3, 5, 5, 5, 5, 5]` | **`[5, 5, 5, 5, 5, 5]`** | **Zero dropouts** |

### 6.7 Opt-In Track A Headroom (`layers-64.bim`, vs `branch` default and `master`)

| Opt-In Control | `branch` + flag | vs `branch` default (`100.6 FPS` / `22.4 ms`) | vs `master` (`56.1 FPS` / `59.2 ms`) |
| --- | --- | --- | --- |
| `motionLod: true` (orbit) | **125.0 FPS** | +12.5% | **2.0× faster** |
| `tileBudgetMiB: 64` (steady) | **119.9 FPS** / **8.53 ms GPU** (31.7 vs 142.1 MB selected tiles) | +19% FPS / 2.6× GPU | **2.1× FPS / 6.9× GPU** |
| `nativeOitClear: true` | 100.7 FPS / 23.7 ms GPU | Neutral on whole frame | 1.8× FPS |
| `occlusion: true` | 95.1 FPS / 26.9 ms GPU | −5.4% (query overhead on this camera) | 1.7× FPS |
| `depthPrepass: true` | 46.7 FPS / 46.9 ms GPU | **−54% (regression — keep off)** | Slower than `master` |
| `asyncRead: true` pick | **9.1 ms** submit (926.9 ms async completion p50 under continuous load) | Lower main-thread block, high completion lag | 6.9–12.2× lower sync stall |

### Caveats & Follow-Ups Observed

1. **Partial-frustum 5k dynamic zoom peak:** Median wheel tick improved 2.4× (`59.3 → 24.9 ms`), but `branch` recorded one `252.4 ms` `max` outlier tick (vs `114.8 ms` on `master`).
2. **`layers-64` summed tile decode time:** `tileAdmin.decoding.total` increased (`351–451 → 641–1,128 ms`) across 64 concurrent single-tile models even though wall-clock startup was 10–34% faster on `branch`.
3. **Track A defaults:** Keep `depthPrepass` off (`−54%`), treat `occlusion` as scene-dependent, and note `asyncRead` completion latency under continuous heavy rendering before enabling any Track A flags by default.

## 7. Editing latency and transport

Compared `7c4886da5a9` (A) with `c1538ccd34f` (B) on macOS arm64, Node 24.11.1, Electron DTA, 1280 × 900 window. Both builds used byte-identical `@bentley/imodeljs-native` 5.17.31 binaries. **Do not claim a routine editing speedup.** The [large frontend notification gains](../../core/frontend/RENDERING-LEDGER.md#57-process-bulk-edits-without-shifting-sorted-arrays) did not transfer consistently to small saves.

### Matched Electron results

Times in ms, median / p95, pooled over 40 iterations per revision per row. Save-to-frame includes the save call and the wait for geometry notification and scene completion. Total starts before the transform and ends at the frame that passed the sampled pick check, excluding the check itself.

| Disposable model | Moved | Save-to-frame A | Save-to-frame B | Total A | Total B |
| --- | ---: | ---: | ---: | ---: | ---: |
| `test_ec_4003` | 1 | 11.30 / 16.52 | 11.50 / 16.13 | 12.35 / 17.42 | 12.50 / 17.04 |
| `test_ec_4003` | 16 | 13.00 / 16.11 | 13.10 / 16.31 | 15.00 / 18.11 | 15.15 / 18.21 |
| `test_ec_4003` | 256 | 27.05 / 29.77 | 25.45 / 29.92 | 41.40 / 44.16 | 39.80 / 44.14 |
| `planprojection` | 1 | 11.15 / 16.80 | 11.00 / 16.25 | 12.10 / 17.80 | 11.95 / 17.26 |
| `planprojection` | 16 | 14.35 / 15.60 | 14.30 / 16.31 | 16.00 / 17.74 | 16.35 / 18.10 |
| `planprojection` | 256 | 26.65 / 28.76 | 25.65 / 33.51 | 39.65 / 42.54 | 38.95 / 47.05 |

**Tail latency:** The last row's total p95 rose 4.51 ms. A separate ABBA run on `planprojection` with only 256-element moves (80 per launch, 160 per revision) measured total **39.30 / 48.37 → 39.90 / 49.20** and save-to-frame **26.00 / 34.81 → 26.55 / 35.61**. The smaller slowdown persisted; the magnitude varied. Transform medians were 13.3 ms on both builds, save medians 3.9 ms. Profile those stages and frame scheduling before changing native writes or batching.

### Repeat the workload

1. Run `rush install` and `rush build --to display-test-app` in each checkout. Use [Electron WebMCP](./WEBMCP.md#electron-desktop-dta) with editing enabled only on **new disposable copies** of the two `core/backend/src/test/assets` BIMs. For `planprojection.bim`, use `StandaloneDb.convertToStandalone` on the copy before opening it. The original is not a writable local fixture. Never convert the source file.
2. Use ABBA for `test_ec_4003` and BAAB for `planprojection`. For each launch, enter `dta_edit_scope`, seed 256 squares with `dta_edit_seed_elements` and fit the top view with `marginPercent: 0.1`. Keep the seed clear of existing geometry. An earlier default-origin run missed one of 25 final picks on both builds.

   | Fixture | Model / category | Origin | Spacing / size (m) |
   | --- | --- | --- | --- |
   | `test_ec_4003` | `0x1c` / `0x17` | `[-8, -9, 19]` | 1.5 / 0.25 |
   | `planprojection` | `0x17` / `0x20` | `[288900, 3803780, 0.25]` | 5 / 1.5 |

3. Call `dta_edit_move_elements` on the first 1, then 16, then 256 seeded IDs. Use 20 iterations each, `delta: [0.0125, 0.0125, 0]`, `waitForScene: true`, `verifyFrame: true`, `timeoutMs: 1000`. Compare returned `perIteration` values, not averages of per-launch percentiles.
4. Check all moved origins after each group within 0.0001 m. At the end, call `dta_edit_verify_elements` with `checkSelectable: true` in groups of 25 for all 256 IDs. On B, `dta_edit_check_changes` should report 256 updates and no missing IDs. Exit the scope. Across both experiments, all 800 iterations passed sampled frame checks without extra frames or failed tile requests. All 256 final picks matched on each of 12 launches. Small moves can overlap the old pick aperture; this does **not** prove stale graphics were absent everywhere.

### Transport decisions and isolated measurements

Node 24.11.1 medians in ms, with no network or database. For the JSON rows, use the placement payload in `dta_benchmark_rpc`. Measure 21 batches after six warmups; 25 messages per batch at 256 rows, one at 10,000. IPC includes parsing the WebSocket envelope and delivering sequence zero on a fresh connection.

| Operation | A | B |
| --- | ---: | ---: |
| RPC decode, 256 placements | 0.571 | 0.090 |
| RPC decode, 10,000 placements | 21.65 | 3.68 |
| IPC decode, 256 placements | 0.583 | 0.148 |
| IPC decode, 10,000 placements | 22.44 | 5.65 |
| RPC decode, 256 × 1 KiB split into 256-byte chunks | 0.278 | 0.277 |
| IPC backlog, 10,000 messages, sequence zero last | 374.02 | 4.92 |

- `30bf09e8cd1`: avoid walking JSON properties when no binary marker can occur. Preserve escaped markers, missing-part errors and owned-buffer rules. Keep chunks local to the call so nested serialization cannot reset the outer message.
- `a480098b915`: keep multipart state per connection and index delayed messages by sequence. The backlog stress case sends sequences 1…9,999 then 0, with seven timed runs after one warmup. All 1,920 permutations of five messages and intervening microtask boundaries delivered in order. This backlog is not typical round-trip latency.
- `25e4a27d6cb`: keep the [two WebMCP probes](./WEBMCP.md#registered-tools) opt-in. The RPC tool tests the codec, not the network. The scope tool checks accumulated changes, not durability or visibility. Use actual saves, origin queries and frame picks for those checks.

## 8. Dispatch and draw during explicit scene waits

**Decision:** When a managed `ScreenViewport` is explicitly waiting for scene completion, start its newly selected edit requests on an idle channel. After the last relevant load, defer rendering to a microtask so the request can detach first. Skip the draw if the view closed, its scene is already valid or the channel is still loading or decoding. Resolve only after the ordinary `onRender` completeness checks. Leave the normal animation loop, native code, request limits and unobserved edits unchanged.

A trace of 16 moves per size on `test_ec_4003` found a median 6.05–8.15 ms between the last ready graphic and the completed frame. A trial raising concurrency from 14 to 32 alone did not help (256-element median total 39.8 → 41.05 ms). Keep 14 on this machine.

Production A/B against a frozen `61a99ca06fc` DTA client, same backend and native 5.17.31. Repeat [the section 7 workload](#repeat-the-workload) with the same fixture origins, ABBA/BAAB order and 40 iterations per revision per row. Times are median / p95 ms. The frame metric measures completed rendering in the client, **not** physical display scanout.

| Model | Moved | Save-to-frame before | Save-to-frame after | Total before | Total after |
| --- | ---: | ---: | ---: | ---: | ---: |
| `test_ec_4003` | 1 | 11.60 / 16.82 | 3.20 / 5.08 | 12.65 / 17.72 | 4.00 / 7.02 |
| `test_ec_4003` | 16 | 11.95 / 16.51 | 5.00 / 6.12 | 13.75 / 18.51 | 6.70 / 8.16 |
| `test_ec_4003` | 256 | 26.20 / 35.64 | 18.30 / 26.35 | 40.65 / 50.06 | 33.15 / 40.95 |
| `planprojection` | 1 | 11.10 / 16.92 | 3.05 / 4.71 | 12.00 / 18.02 | 4.00 / 5.58 |
| `planprojection` | 16 | 13.40 / 16.50 | 5.05 / 6.12 | 15.25 / 18.01 | 6.70 / 7.83 |
| `planprojection` | 256 | 25.45 / 33.98 | 17.70 / 29.32 | 38.65 / 48.21 | 30.80 / 42.65 |

All 480 timed moves passed sampled frame checks without extra frames. All eight launches matched all 256 final picks. A separate candidate check moved all 256 elements four times per fixture by `[1.1, 1.1, 0]` and `[4, 4, 0]` m respectively. Both passed the larger-displacement checks and all final picks. Unit tests cover coalesced completions, outstanding decodes, close before draw, render errors and listener cleanup.

### Combined client check and failure cleanup

Repeat the section 7 comparison after the wait change (`5f1d2897df4`), lazy selection index (`74f59a22080`), preview grouping (`fea68f253e1`) and a listener cleanup fix. A forced synchronous dispatch error left two tile-load listeners instead of the original one. Clean up on failed dispatch or initial selection and propagate the error. The regression now returns to one listener. No native, backend, display quality or concurrency changes.

Final paired results against `61a99ca06fc`, median / p95 ms, 40 iterations per revision per row:

| Model | Moved | Save-to-frame before → after | Total before → after |
| --- | ---: | --- | --- |
| `test_ec_4003` | 1 | 11.40 / 16.62 → 3.10 / 4.12 | 12.40 / 17.63 → 4.05 / 5.75 |
| `test_ec_4003` | 16 | 12.00 / 16.12 → 4.70 / 5.99 | 14.15 / 18.12 → 6.50 / 7.87 |
| `test_ec_4003` | 256 | 26.00 / 35.52 → 18.00 / 29.68 | 40.65 / 50.61 → 33.05 / 44.47 |
| `planprojection` | 1 | 10.90 / 16.92 → 3.10 / 4.55 | 11.75 / 17.91 → 3.95 / 5.89 |
| `planprojection` | 16 | 13.50 / 16.22 → 5.05 / 6.23 | 15.60 / 18.11 → 6.70 / 8.12 |
| `planprojection` | 256 | 25.10 / 29.33 → 17.95 / 30.79 | 38.45 / 42.72 → 31.35 / 44.40 |

The last row's p95 went up in the short run. Repeat with only 256-element `planprojection` moves, ABBA, 80 per launch. Across 160 samples per revision, total was **39.25 / 48.72 → 31.40 / 42.47**, save-to-frame **25.55 / 34.32 → 17.95 / 28.97**. The scene wait fell from 20.8 to 13.8 ms median. Transform and save calls still took 13.4 and 4.1 ms median respectively. Do not add independently computed percentiles. All 800 iterations passed sampled frame checks. After every group the moved origins matched expectations, and all 3,072 final picks matched.

Validation: 1,844 Chromium tests passed with `rushx test --maxWorkers=2` in `core/frontend`. An initial default-parallel run hit the 15 s timeout in `PickableGraphics.test.ts`; all nine tests in that file passed alone. No timeouts or assertions were weakened. Both editor tests and all 20 DTA WebMCP tests passed. The two model copies and explicit scene waits do not establish a universal client performance ceiling.

## 9. Observe ordinary edit frames

Use `dta_edit_move_elements` with `waitForScene: false, verifyFrame: true`. Unlike §8, this mode does not request a redraw. It listens before saving, requires the edit notification for a nonzero move, and checks sampled IDs only after a natural render with no dynamic graphics requested by that viewport. Other views and static tile requests need not finish. A missing notification, timeout or offscreen-only sample is not a success. Failed verifications do not contribute to `saveToFrameMs` or `firstCorrectFrameMs`. Inspect `frameVerification.failedIterations` and `perIteration` before comparing. With both flags false, moves still return without waiting for a frame.

`saveToFrameMs` starts before save; `firstCorrectFrameMs` starts at save acknowledgement. A frame already available at acknowledgement has zero additional wait. The timestamp precedes synchronous pixel readback. `extraFrames` counts observed retries, not display refreshes. The first eligible sampled frame is not necessarily the first changed pixel or physical presentation. Keep the old and new pick areas disjoint. In a pilot, checking the retained old graphic during loading both stalled decode and allowed false matches near the new position.

Production Electron at `b7e110decf7` plus the observer, unchanged backend and native. Seed 256 elements on fresh copies as in §7, fit top view, then move 1, 16 and 256 IDs in separate groups. Alternate the sign of a Y translation (0.7 m on `test_ec_4003`, 2.2 m on `planprojection`) across 16 single-iteration calls per group, 1 s timeout. Compare normal scheduling with an isolated prototype that draws the invalid scene and processes pending graphics in a microtask after the geometry event. Same instrumentation in both bundles. ABBA on the first model, BAAB on the second. All 384 moves passed sampled checks; all 2,048 final picks matched.

| Model | IDs | Natural save-to-frame median / p95 ms | Eager first draw median / p95 ms |
| --- | ---: | ---: | ---: |
| test_ec_4003 | 1 | 9.80 / 11.00 | 9.85 / 10.80 |
| test_ec_4003 | 16 | 8.65 / 14.50 | 8.70 / 10.45 |
| test_ec_4003 | 256 | 26.10 / 33.78 | 27.25 / 61.52 |
| planprojection | 1 | 9.15 / 15.59 | 6.90 / 9.34 |
| planprojection | 16 | 10.90 / 14.48 | 7.55 / 12.50 |
| planprojection | 256 | 25.10 / 33.82 | 24.75 / 30.30 |

Keep the observer, not the forced draws. The single-element median from notification to dispatch was only 1.45 / 1.10 ms across the two ordinary paths, versus 7.20 / 6.70 ms from last ready to render. A second probe also drew in a microtask after the final load. That reduced single-element medians to 3.00 / 2.95 ms, but the 256-element `test_ec_4003` p95 rose from 36.13 to 41.30 ms. Both forced draws bypass normal frame pacing and do not demonstrate earlier display scanout. Prefer targeting contention over forcing global redraws.
