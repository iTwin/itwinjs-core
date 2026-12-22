# Frontend rendering decision ledger

## Current measurements

Start with [editing and frame correctness](#53-keep-edits-visible-through-tile-replacement), [many-model navigation](#54-reduce-scene-work-across-many-models), [mesh-export memory](#55-defer-indexed-edge-uploads) and [the opt-in DTA trials](#56-test-track-a-in-electron-dta). The [research tracker](./RENDERING-RESEARCH.md#track-a-decisions) separates experiments from defaults. For historical controls, see [read performance against master](#43-recheck-full-frame-picking-against-master) and [authoring](#31-dynamic-tiles-for-authoring).

### Earlier rendering milestone

At `4aed0aef986`, **neither overall target has been reached**. The original comparison point remains `b659791f1f8`. Production TypeScript in `core/frontend` fell from 140,054 to 137,758 lines (−2,296, 1.64%). The `render` and `gltf` directory subset fell from 47,611 to 45,334 (−2,277, 4.78%). The local hot-path results below do not imply a 100× frame-rate improvement.

The renderer now creates 28 rather than 1,884 WebGL programs at startup. In the instrumented launch comparison in section 27, initial registry construction took 134.65 → 3.50 ms and `IModelApp.startup` took 163.0 → 30.6 ms. The app's two startup calls plus its first viewport and loaded scene took 972.85 → 731.35 ms. First use of a previously unused shader now builds its source synchronously.

On the four local iModels, the current bundle matched the baseline on 68 RGBA comparisons, 6,947 sampled feature hits and selected tile IDs. Selected tile GPU bytes fell 22.1% on JoesHouse, 40.3% on test_ec_4003, 0.4% on sim-master and 34.0% on 3dLinestyle. This does not establish parity on every device, data set or display setting. The frontend build, lint, API extraction and 1,760 tests across 161 files passed. No tracked API report changed. Seven standalone Chromium suites using local iModels passed 58 tests; one existing flaky symbology test in `RenderTarget.test.ts` was already skipped.

Four alternating pairs in Chrome with 16 warm-up groups and 21 timed groups per workload gave these median times (ms). Each frame group includes eight frames and a synchronization read. The last column is a separate full-frame read.

| iModel | Redraw | Rebuild scene | Pan | Read pixels |
| --- | ---: | ---: | ---: | ---: |
| JoesHouse | 0.475 → 0.475 | 1.344 → 0.663 | 1.375 → 1.163 | 3.100 → 3.200 |
| test_ec_4003 | 0.575 → 0.563 | 1.175 → 0.638 | 1.263 → 0.663 | 2.500 → 2.500 |
| sim-master | 0.638 → 0.638 | 1.113 → 0.675 | 1.138 → 0.850 | 2.800 → 3.000 |
| 3dLinestyle | 1.406 → 1.513 | 1.613 → 1.394 | 1.450 → 1.213 | 6.700 → 6.350 |

Separate launches showed a 3dLinestyle pan p95 increase from 2.075 to 2.463 ms and a sim-master read-pixel p95 increase from 3.000 to 3.600 ms. With both revisions running in one browser and the launch order reversed (480 samples per revision), the 3dLinestyle pan median / p95 was 1.463 / 2.175 → 1.363 / 2.250 ms; sim-master read-pixel median / p95 was 2.8 / 3.3 → 2.9 / 3.4 ms. The larger differences did not repeat under these controls. Smaller tail increases remain, so these checks do not prove that all workloads are regression-free.

## Goal and baseline

Compare with `b659791f1f8` on `perf/frontend-rendering-reduction`. The goals are 50% less production source and 100× faster rendering, with unchanged behavior and no performance regressions. Neither target is a reason to remove functionality or tests.

- Count physical lines (including the last line without a newline) in tracked `core/frontend/src/**/*.ts` outside `src/test`. Baseline: 140,054 lines in 463 files. Target: at most 70,027 lines. Count changes outside the package separately; moving code does not count as a reduction.
- For each iteration, measure against the original baseline, change one path, test behavior and check both small and large workloads. Revise or reject regressions. Record the result and commit significant progress. A hot-path speedup is not a frame speedup.
- Baseline: 80 tests passed in `GltfReader`, `RealityTile`, `RenderDisposable` and `RenderInstances` under headless Chromium. The four-instance glTF case in `RenderInstances.test.ts` took 3.785 ms/frame (median), 3.865 ms/frame (p95). After the first frame, measure 20 `invalidateScene()` / `renderFrame()` pairs per sample with `gl.finish()` at both boundaries. Discard four warm-ups, then sort 21 samples. Check the original pixel colors and feature IDs afterward. This is a small synthetic scene, not a production model or a camera flight.

## 1. Remove the unused glTF prototype

The internal `common/gltf/GltfParser.ts` labels itself incomplete and unused. Repository-wide path and symbol searches found no callers, barrel exports, API report entries or tests. Only this parser imported `GltfModel.ts`. Delete both; keep `GltfSchema.ts`, `GltfReader.ts` and the live rendering path. Unsupported direct imports of the deleted modules would stop working.

Removed 558 lines, leaving 139,496. This reduces source size, not measured runtime or bundle size. `rushx clean`, `rushx build`, 53 glTF reader and instance tests, `rushx lint` and `rushx extract-api` passed in `core/frontend`. No API report changed.

## 2. Index repeated protected-tile lookups

`RealityTile.preloadProtectedTiles` scanned the ordered selection for each candidate. Selection finishes before protected preload; the map override of `selectSecondaryTiles` adds missing imagery, not selected tiles. Keep the ordered array, duplicates and descendant associations. Build a membership set only after 32 probes of a selection larger than 64. It lives for one traversal. The thresholds avoid allocating an index when there are few selections or few probes. The set adds temporary memory proportional to the number of distinct selections.

Compared the TypeScript methods from the baseline and working tree in the same Playwright Chromium 156 process. The synthetic four-way tree had `max(16, 2 × selected)` loaded leaves, every other leaf selected up to the requested count. Each measurement includes a new selection context and index construction, not tree construction or drawing. Alternate versions, discard five warm-ups and take the median of 15 samples; repeat small cases within each sample. Times in microseconds per traversal:

| Selected | Baseline | Indexed |
| ---: | ---: | ---: |
| 0 | 0.240 | 0.227 |
| 4 | 0.203 | 0.190 |
| 16 | 0.514 | 0.514 |
| 32 | 1.333 | 1.267 |
| 64 | 4.2 | 4.0 |
| 128 | 14.8 | 6.4 |
| 256 | 59 | 13 |
| 1,024 | 883 | 58 |
| 4,096 | 12,700 | 300 |
| 16,384 | 236,800 | 1,400 |

The largest stress case improved 169×, not the renderer as a whole. Tiny differences can be timer noise. Always building a set slowed the 4-selection case from 0.203 to 0.290 µs, so we rejected it. The package build, lint and 22 reality-tile tests passed, including ordered missing siblings, repeated selections, distinct tiles with equal content IDs and an empty selection. Net cost: 10 production lines.

Rejected a separate change to store all WebGL target batches in a set: faster mass eviction came with slower registration at 4 and 32 batches. A hybrid trial added complexity without clearing the small-workload check.

## 3. Remove unused WebGL paths

The live vertex-array path binds attributes on the WebGL context. Nothing called the parallel `System` state tracker. Delete the two state arrays, enum and update methods. Use the buffer container's existing context for the same enable, divisor and pointer calls in the same order. Remove three unreferenced internal methods: `BatchState.getElementId`, `ShaderProgramExecutor.drawInterrupt` and `TexturedViewportQuadGeometry.createTexturedViewportQuadGeometry`. Keep feature lookup, shader selection and the concrete quad factories. Repository searches and API reports found no consumers of the removed methods.

Net reduction: 101 more production lines. Build, lint, API extraction (no report diff) and all 1,731 frontend tests in 159 files passed. The same four-instance glTF check measured 3.695 ms/frame median and 3.805 ms/frame p95. Neither increased in this run; the difference is too small to claim a material rendering gain.

## 4. Skip the WebGL duplicate scan when assertions are disabled

`Target.addBatch` passed the result of `indexOf` into `assert`. JavaScript evaluated the search even when the assertion immediately returned. Pass a predicate instead, as documented in `core/bentley/src/Assert.ts`. Keep the array, registration order, development check and disposal behavior. This changes first registration, not already registered batches or eviction.

Compared the original and revised `addBatch` methods with the repository's `assert` implementation in Chromium. Each iteration registers distinct objects on a fresh target stub, checks the count and excludes GPU work. The development check also rejects duplicate registration. Medians of 15 alternating samples after five warm-ups, in microseconds per group:

| Batches | Production baseline | Production revised | Development baseline | Development revised |
| ---: | ---: | ---: | ---: | ---: |
| 4 | 0.0315 | 0.0240 | 0.0390 | 0.0355 |
| 32 | 0.3500 | 0.0933 | 0.4000 | 0.3700 |
| 256 | 6.1000 | 0.9000 | 6.7000 | 6.3000 |
| 2,048 | 245 | 6.9531 | 255 | 252.5 |
| 16,384 | 13,300 | 51.3672 | 13,500 | 13,450 |

## Verification and remaining gap

- `rushx build`, `rushx test` (1,731 passed in 159 files), `rushx lint` and `rushx extract-api` passed in `core/frontend` after the last code change. No API report changed.
- One final scene run showed a higher p95 (3.985 vs 3.865 ms). To check it, run six pairs of the same scene from separate baseline and branch source trees, reversing order each pair. Over 126 timed samples per version the nearest-rank median was **3.775 → 3.760 ms/frame** and p95 **4.295 → 4.315 ms/frame**. Per-run p95 ranged from 3.830 to 4.490 ms before and 3.845 to 4.355 ms after. The 0.020 ms pooled tail increase is within run-to-run variation, not proof of parity. Colors and feature IDs passed in every run.
- **139,405 production lines in 461 files**, down 649 (0.46%). Another 69,378 lines would have to go to halve the baseline. The remaining live code cannot be treated as unused. Do not remove functionality, compress formatting, reduce coverage or move code between packages to hit a line count.
- **Neither overall target is met.** The large tile and registration stress cases exceeded 100× locally. Frame time was effectively flat in this scene. No production iModel flight, additional browser, physical GPU matrix or memory profile was measured. The default display-performance configuration requires sign-in and models such as `LinesTest.bim` that are not in the checkout. No universal no-regression claim follows from these tests.

## 5. Validate with repository iModels

Keep the original package baseline. Also track production TypeScript in frontend directories named `render` or `gltf`: 47,611 lines at `b659791f1f8`, 46,952 at `17ffd6aa85a`. This is a diagnostic subset; the original target includes the rest of the frontend and related rendering code.

Use the repository's display-performance app instead of relying on synthetic glTF. Build isolated production bundles directly from each revision and check the resolved `core-frontend` module path. Run the local backend with copies of tracked `.bim` files, sign-in off, external requests blocked, saved views at 800 × 600 and DPR 1. Chrome 158 used the Apple M4 Max GPU through ANGLE Metal. Require selected tiles, visible geometry and valid picks. The first file is in `test-apps/display-test-app/test-models`; the other three are in `core/backend/src/test/assets`.

| File | Saved view | Tiles | Selected GPU bytes | Pick hits on 5 px grid |
| --- | --- | ---: | ---: | ---: |
| `JoesHouse.bim` | 3D Imperial Design - View 1 | 6 | 15,615 | 5,479 |
| `test_ec_4003.bim` | A Views - View 1 | 4 | 254,144 | 12 |
| `sim-master.bim` | xref-Base | 4 | 1,328,145 | 1,259 |
| `3dLinestyle.bim` | Multi-Model Views - View 2 | 1 | 8,256,223 | 197 |

Reject `sim-master.bim`'s `Main Spatial View`: zero selected tiles and zero selected GPU bytes. Its `xref-Base` wireframe view returns real geometry. Keep the geometry-heavy line style case even though the image contains only two lines.

Time redraws, full scene invalidations and deterministic pans separately after warming tiles. Synchronize with a one-pixel WebGL readback before and after each eight-frame group. Discard four groups, then measure 21 groups per case. Time seven full-viewport `Pixel.Selector.All` reads separately after two warm-ups. Exclude startup, browser launch and network from frame times. The first pair (`b659791f1f8` vs `17ffd6aa85a`) matched all eight saved and panned RGBA hashes, selected tile IDs and GPU bytes, and 6,947 sampled hits including element ID, type and depth. Do not infer a speedup from a single pair.

## 6. Simplify viewport quad construction

Share only the CPU-side quad coordinates and indices. Each factory still allocates its own indexed geometry and can return `undefined` on failure. Share sky color and eye-dome lighting (EDL) parameter initialization; preserve texture order, concrete types and independent disposal. The Astra worker removed 78 net production lines. Its new test checks allocation failure, retry and independent disposal. The 27 focused tests, frontend type check and changed-file lint passed.

Two pairs in alternating order against `b659791f1f8` matched all eight images, all selected tile IDs and bytes, and all 6,947 pick hits at `8f12fcff39`. Median full-scene times fell by 0.6–5.8% in these runs. Some redraw and pick cases were slower, including +5.4% median picking for `sim-master` and +14.8% p95 picking for `test_ec_4003`. These small samples do not establish parity. Repeat timing after integration with other builds and tests stopped.

### Profiling decision

Four baseline CPU profiles of 400 warmed pans showed that the active coordinate axes repeatedly build and upload geometry for three of the models. Their display path accounted for roughly 18–23% of samples. The one-pixel readback, which waits on queued GPU work, accounted for 77% in `3dLinestyle`. The profiler process timed out at shutdown; all four profiles were written. Treat profiles as a guide to where work occurs, not as benchmark results.

In a 16-frame pan replay the three axes retained their linear transform and pixel scale, but their translations changed. `sim-master` moves its out-of-view axes several world units; the other two origins vary by roundoff. Reject a cache that ignores translation or assumes a fixed viewport. Validate any reuse against saved and shifted pixel hashes and the pick grid.

## 7. Consolidate shader variants

Polyline and point-string techniques use the same slot layout. Share the layout and program construction, retaining different builders, symbology and the polyline-only early-Z list. Share the basic and full EDL calculation at shader construction time. Keep the named factory functions and generate the same discard, scale division and texture units without a new per-fragment branch.

Net reduction: 114 production lines. The Astra worker reported 12 matching before/after shader hashes covering source, slot selection, uniform order, clipping, hilite, log-Z and early-Z configurations. It also checked the EDL binding order, ran 15 focused tests, typechecked and linted the changed files. I separately compared both generated calculation strings with `b659791f1f8`: all 1,371 Basic and 1,427 Full characters matched. The repository iModel comparison remains a separate gate.

## 8. Exercise the actual primitive-building path

Only `GeometryAccumulator.test.ts` called the internal `PrimitiveBuilder.saveToGraphicList`. Remove the duplicate implementation and exercise `createGraphic()` / `finish()` with the same mesh and path. Assert that the single translated branch contains both children and release them according to the actual branch ownership. Keep `RenderSystem.createMeshGraphics` because it appears in the API report, and `PrimitiveBuilder.primitives` because a full-stack test reads it.

The isolated frontend build and eight geometry accumulator tests passed. Net reduction: 67 production lines. The combined branch now has 139,146 production frontend lines, 908 fewer than the baseline; `render` and `gltf` directories account for 46,693.

### Integrated model check at `46d4fd6d42`

Build, lint, API extraction and 1,732 tests passed. Across four alternating pairs the RGBA hashes, selected tiles and GPU bytes and pick results matched the original baseline. One driver process stayed open after writing results for pair three. The backend had logged completion; I stopped the driver and ran the final pair separately. The same report checks passed for all four pairs.

| iModel | Baseline pan median / p95 (ms) | Revised pan median / p95 (ms) |
| --- | ---: | ---: |
| JoesHouse | 1.363 / 1.463 | 1.363 / 1.463 |
| test_ec_4003 | 1.200 / 1.350 | 1.238 / 1.313 |
| sim-master | 1.088 / 1.238 | 1.100 / 1.313 |
| 3dLinestyle | 1.675 / 2.075 | 1.531 / 2.400 |

These results do not establish a general speedup. Recheck the line-style p95 increase. A control doing only the synchronization read took about 0.05 ms per read, amortized across eight frames. It is a measurement cost, not a renderer improvement.

## 9. Share mesh coordinate conversion

The live and worker builders each normalized mesh coordinates. `MeshBuilderMap` creates one shared range and uses one position representation for all meshes. Extract the common translation once, before building geometry. Preserve independent quantization origins and the distinction between local-space worker batches and model-space locate ranges. Test both representations with two meshes far from the origin. Build and 101 focused tests passed. Renamed a shadowed local after lint flagged it; the package lint rerun passed. Net reduction: 53 production lines (corrected from 55 by counting the three source files separately from the test).

## 10. Trial coordinate-axis reuse

A test-app-only prototype reused the first active axis graphic and applied subsequent translations through a non-owning branch. Each of the three affected views built the axes once for 404 submissions. Saved, panned and restored images and picks matched; pan medians fell 36–49% versus one `46d4fd6d42` run. This is not yet a production change. Require validation of scale, orientation, style, target lifecycle, picking and camera transitions before accepting it.

## 11. Simplify compositor resource lifetimes

Use explicitly typed groups of owned textures, multisample buffers and geometry for cleanup and memory accounting. Preserve classifier cleanup guards and separate traversal orders for disposal and statistics. Do not reflect over other properties or change borrowed framebuffer lifetimes. The Astra worker compared the access order of 17 texture/buffer and 11 geometry slots and checked the changed files with TypeScript and ESLint. All 24 tests across `RenderDisposable`, `RenderMemory` and `PlanarClassifier` passed, including seven single-sample attachments before disposal and none afterward. Net reduction: 51 production lines.

## 12. Write clip-plane texture rows directly

`ClipPlanesBuffer` had one caller and always chose 32-bit floats. Fold its storage into `ClipVolume`. Remove the unused byte encoder, per-value callback, redundant normal copies and spread of scratch vectors. Retain explicit little-endian writes, transform caching, in-place buffer updates, set separators and a terminator after every union. Count and write only nonempty sets. Previously a leading empty set could cause an extra separator and a write beyond the allocated buffer. The new translation test covers that case.

Build, package lint and 24 clip, branch-uniform and disposal tests passed. A Node comparison against `b659791f1f8` matched every byte for 32 rotated and translated matrices at each of 2, 21, 99 and 771 rows. Median update times in µs were 0.159 → 0.123, 2.118 → 1.469, 10.836 → 7.446 and 86.297 → 59.521, respectively (15 alternating samples after five warm-ups). These are clip updates, not frames. Net reduction: 116 production lines.

At `681491967f` the original baseline and revised bundles matched all 68 image comparisons across four iModels. Each model supplied the saved and shifted frames plus 15 checks: active axes, near and larger pans, moving past an edge and back, axes hidden and shown, a contrasting background, zoom, aspect skew, two standard rotations, perspective on and off, and the restored view. Selected tile IDs, selected GPU bytes and 6,947 pick hits matched. This checks the combined mesh, compositor and clip changes on real files. The dedicated clip tests exercise clip data not necessarily present in those views.

## 13. Keep one render-state copy path

A TypeScript symbol scan and repository searches found no calls to the five nested render-state clone helpers or their copy constructors. No other module imports those internal types. Remove them; keep `RenderState.clone`, its constructor and the nested `copyFrom` methods that it uses. Unsupported deep imports relying on the removed methods would no longer work. Build and 15 tests covering render state, branch state and shader techniques passed. Net reduction: 75 production lines.

At `60490855bc`, 138,851 production lines remain across the frontend (1,203 fewer, 0.86%). The `render` and `gltf` subset is 46,398 lines (1,213 fewer, 2.55%). Neither reaches 50%. The original goal remains open.

## 14. Test bounded active-axis reuse

The Astra implementation holds at most one active orthographic axis graphic per viewport and uses a non-owning translated branch for each submission. Cache replacement and viewport disposal release the owner's graphics only after the last live submission is also released. Dynamic, perspective, inactive, custom-context and pickable paths stay uncached. Compare effective flags, target, matrix, view rotation, colors and actual geometry-range chord tolerance before reuse. The independent pickable origin remains on the original path.

The first translation test produced different scales (0.11130434782608617 and 0.11130434782608745) on a horizontal pan. The cache correctly missed. Keep exact comparisons rather than introducing a tolerance that could silently change pixels. A vertical clamped pan isolates translation without changing the scale. All 15 focused tests passed, including deferred disposal, independent viewports, skew, rotation, LOD and bypasses. The change adds 65 production lines; accept that cost only if real model timings and view transitions support it.

At `21344f830d`, all 68 image comparisons, tile IDs and bytes and sampled picks matched. Four alternating pairs gave the following pan and scene results, in ms/frame (median / p95):

| Model | Pan before | Pan after | Invalidated scene before | Invalidated scene after |
| --- | ---: | ---: | ---: | ---: |
| JoesHouse | 1.363 / 1.463 | 0.750 / 0.963 | 1.138 / 1.313 | 0.638 / 0.700 |
| test_ec_4003 | 1.225 / 1.363 | 0.650 / 0.725 | 1.200 / 1.300 | 0.638 / 0.713 |
| sim-master | 1.100 / 1.263 | 0.863 / 0.963 | 1.069 / 1.163 | 0.675 / 0.750 |
| 3dLinestyle | 1.619 / 1.913 | 1.538 / 1.900 | 1.263 / 1.875 | 1.288 / 1.525 |

The separate JoesHouse redraw control had unchanged median (0.488 ms) but p95 rose from 0.575 to 1.150 ms. Every sample above 0.7 ms was among the first six groups on both builds. Do not discard that result. Repeat with 16 warm-up groups instead of four and retain those startup samples separately to distinguish initial variation from sustained regressions. Check rotating views too: the cache must miss when orientation changes.

Two balanced orbit pairs matched rotated RGBA hashes, tiles and picks. Rotation medians changed by −0.4%, +2.1% and −1.1% for JoesHouse, test_ec_4003 and sim-master respectively. For 3dLinestyle, which does not display the triad, median improved 1.550 → 1.300 ms and p95 worsened 1.700 → 2.013 ms. This control still varies. Retain the bounded cache for its measured reduction in repeated work, not as proof of a universal win.

## 15. Remove unused WebGL matrix paths

The compiler reference scan and an independent worker audit found no external consumers of the internal `Matrix4` camera, perspective, product and transpose helpers or their indexed accessors. Preserve live projection, inversion, conversion, clone, rotation and shader paths. Write the 16 entries directly in WebGL column order. Reuse a scratch matrix for the instanced RTC uniform because `UniformHandle` copies the values and WebGL consumes the upload synchronously.

All 38 targeted tests and the frontend build passed. In Node, 64 nontrivial transforms, orthographic projections, `Matrix4d` conversions and inverses matched the baseline. For 100,000 transform conversions, medians were 13.013 → 5.536 ms reusing an output on both versions, and 15.121 → 5.536 ms replacing a per-call allocation. Net reduction: 150 production lines.

### Longer warm-up at `1f5096f26b`

Build, lint, API extraction, 1,739 tests in 160 files and all 68 iModel image comparisons passed. In four balanced pairs, JoesHouse redraw p95 after 16 warm-up groups was 0.525 → 0.513 ms. Across the 64 initial groups, median was 0.500 → 0.600 ms and p95 1.300 → 1.387 ms. Startup and sustained draws are not interchangeable. Warm pan medians improved by 16.4% on JoesHouse, 48.0% on test_ec_4003 and 26.9% on sim-master. On 3dLinestyle the median fell 3.9% but p95 rose from 1.575 to 2.100 ms. Investigate this control separately before concluding there is no regression.

## 16. Keep background passes and framebuffer cleanup consistent

Route map and overlay graphics through the existing forced-pass loop. Share the framebuffer execution for background, skybox and background map without merging the passes or moving their performance events. Use one ordered list of 23 owned framebuffer slots for disposal and the disposed check. The old code released the hidden-edge framebuffer but assigned the result to the wrong slot, leaving a stale reference. A new ambient-occlusion test reproduced `compositor.isDisposed === false` after viewport disposal before the fix. The same test now passes, along with the other 29 focused tests and the package build. Net reduction: 86 production lines. Package lint passed.

Six isolated pairs of `3dLinestyle.bim` at `ca47ee4341`, 101 groups after 16 warm-ups, matched images and picks but had slower redraw medians in five of six pairs. Pooled redraw median increased 1.363 → 1.588 ms (+16.5%) and p95 was 2.150 ms on both. Panning median decreased 1.525 → 1.338 ms, with p95 up 1.950 → 2.113 ms. Treat the redraw increase as an open regression signal; compare interleaved workloads with tighter control of GPU variability.

## 17. Avoid a second feature-table scan on batch creation

`PerTargetBatchData` immediately calls `update` after initialization. Snapshot the target's hilite and pick state and matching iModel flash before evaluating appearances so that the second call only rescans if inputs changed. Refresh single-feature uniform flags once the texture exists. Direct callers of `initFromMap` retain their first-update refresh because a standalone viewport can change hilites without notifying the target. Five new tests cover scan count, mid-scan changes, uniform flags, hidden and disabled cases, callback cleanup and context loss.

The frontend build, package lint, 14 override tests and 11 standalone Chromium tests for feature overrides and primitive building passed. In Chromium, alternating old and new `PerTargetBatchData` instances with the same packed table, appearance provider and target produced identical lookup bytes and flags. At 10,000 features, cold registration and disposal took 580 → 260 µs with no hilites and 960 → 440 µs with half hilited. One-feature medians stayed at 2 µs. Fifteen measured samples followed five warm-ups. These are CPU-side initialization costs, not GPU completion times. Net reduction: 5 production lines.

### Interleaved line-style control at `7493a084ad`

All 68 view captures, sampled picks, tile IDs and selected GPU bytes matched `b659791f1f8` again. To investigate the inconsistent 3dLinestyle timings, load the same local snapshot into two separate contexts in **one** Chrome process. Verify both RGBA hashes and the eight WebGL draw calls including vertex and instance counts before and after each replay. Alternate ten groups per context, reverse the order each round, discard four warm-up rounds, and measure 24 rounds. Repeat with context launch order reversed.

A baseline-versus-baseline control gave identical redraw medians (1.400 ms) but p95 values of 1.788 and 2.175 ms. The two baseline-versus-branch runs gave these pooled times over 480 groups per version:

| 3dLinestyle workload | Median before → after (ms) | p95 before → after (ms) |
| --- | ---: | ---: |
| Redraw | 1.375 → 1.400 | 1.850 → 1.838 |
| Rebuild scene | 1.313 → 1.313 | 2.050 → 2.088 |
| Pan | 1.300 → 1.300 | 1.625 → 1.650 |

The isolated +16.5% median redraw increase did not repeat with matched workloads. The revised version was slower in 24 of 48 paired redraw rounds; the pooled median was 1.8% higher. Do not claim an improvement on this file or zero regressions elsewhere. The scene submits approximately 3.23 million vertices per frame. The line-style GPU workload is unchanged by the axis cache.

Source at this commit: 138,675 frontend production lines (−1,379, 0.98%) and 46,156 in the `render`/`gltf` subset (−1,455, 3.06%). A 100× reduction of the baseline line-style pan time would require 0.013 ms/frame; measured time was 1.300 ms.

At `7493a084ad`, `rushx build`, `rushx lint`, `rushx extract-api` and `rushx test` passed in `core/frontend`: 1,745 tests across 160 files. No tracked API report changed. The reviewed draw trace does not establish that any of the eight draws is redundant; preserve all eight. In particular, the two calls with 284 instances submit different geometry. Do not infer a safe culling rule from vertex counts.

### Integrated timing and visibility evidence

A separate four-pair replay of `7493a084ad` confirmed matching images and picks. With 16 warm-up groups, median pan times changed from 1.388 → 1.213 ms (JoesHouse), 1.275 → 0.631 ms (test_ec_4003), 1.125 → 0.838 ms (sim-master), and 1.325 → 1.394 ms (3dLinestyle). The last case still shows variable p95 across separate browser launches (1.850 → 2.625 ms in this run); the interleaved test above did not reproduce an increase of that size.

Instrumenting the 3dLinestyle draw transforms in a separate build found **zero of 284** instance boxes wholly outside the viewing volume for either instanced draw in the saved view or on the ±2% pan. The non-instanced model bounds also intersected the view. A 45% pan put 116 instance boxes outside, but a box test without stroke expansion is not a safe rejection rule. Do not add a per-instance CPU scan or change drawing order to optimize a case that cannot benefit in the measured path.

## 18. Compute instanced bounds in one place

The glTF reader and WebGL implementation independently transformed the same eight corners. Share the calculation without importing WebGL into the reader. Keep the translation-first floating-point order, the optional output and its aliasing semantics. Calculating extrema from coefficients alone would not reproduce the case where each new corner extends its own source range. Return the already-owned range instead of cloning it again.

Build, package lint and 59 focused tests passed. Differential checks included rotations, reflections, shear, empty and null ranges, large coordinates, multiple instances and an aliased destination. A separate Node run matched 1,000 deterministic cases and measured 30.615 → 24.621 µs per group of 284 general transforms. One-instance and 10,000-instance cases improved as well. Net reduction: 18 production lines.

## 19. Share indexed edge storage and packing

Use the same table allocator for ordinary meshes, compact iMdl edges and split vertex tables. Preserve the six identical 24-bit indices per quad, segment-before-silhouette layout, padding, zero normal pairs and little-endian encoding. Both mesh and compact inputs now use the same endpoint and normal writer. The splitter no longer needs placeholder casts. A regression test decodes mixed edges with high 24-bit indices and zero and nonzero normals.

The first shared helper regressed compact packing by 2–4%. Write the repeating bytes directly, calculating the middle and high bytes once per edge. Reject an unrolled assignment chain as harder to read. Byte-for-byte Node comparisons with the baseline matched 3, 300, 30,000 and 300,000 mixed edges. The resulting medians were 0.204 → 0.193, 10.929 → 9.830, 1,041 → 913 and 10,437 → 9,157 µs, respectively. Lint and 46 focused tests passed. Net reduction: 57 production lines. The bundle at `9eec43593a` also passed the full four-model transition and pick comparison and API extraction.

### GPU edge experiment

The two triangles for an indexed edge share two corners. A temporary WebGL probe used an additional element buffer to reuse them. All eight pan poses of 3dLinestyle matched; median pan time went from 1.000 to 0.881 ms, but it needed 3,726,000 extra GPU bytes. Reject that implementation. Any replacement must account for memory, vertex attribute requirements, primitive restart, feature addressing and instancing, not just draw time.

## 20. Bound texture queue duplicate searches

Keep the two active requests and the first wave of pending requests as direct comparisons. Only longer queues allocate a name index per connection. An unindexed request can only move closer to the front, so scanning that prefix and checking the index covers the entire queue. Retire the index entry when dequeuing; active requests continue to suppress duplicates until completion. A WeakMap keys by object identity, not by an iModel ID shared by different connections. The queue still drains in FIFO order.

Always allocating a set for short queues increased four-name submission from 0.260 to 0.320 µs. With the bounded prefix it measured 0.260 µs on both versions. In Chromium, submitting each name twice across two connections with outstanding fetches took 155 → 20 µs for 256 names, 10.4 → 0.15 ms for 2,048 and 221.2 → 0.8 ms for 10,000. These are enqueue times; they exclude the network, image decoding, upload and queue drain. The index costs 12 production lines and temporary space proportional to queued names. Package build, lint and 11 focused tests passed, including FIFO, duplicate requests, independent connections, failed fetch and retry. The signed-in Hub texture suite was not used.

## 21. Derive sequential edge IDs instead of uploading them

The first Astra candidate encoded both the edge ID and corner in an element buffer. All 68 images matched, but the 32-bit index path raised selected GPU bytes for 3dLinestyle from 8,256,223 to 9,183,907. Reject it. A second candidate keeps the existing six-vertex layout. For sequential quads the shader can derive the table offset from `gl_VertexID / 6`. Keep the original per-vertex attribute for arbitrary edge order or repeated IDs. No worker or tile format change.

The second candidate matched all 68 images, tile selections and sampled picks. Selected GPU bytes changed from 15,615 → 12,159 on JoesHouse, 254,144 → 151,760 on test_ec_4003, 1,328,145 → 1,322,529 on sim-master, and 8,256,223 → 5,450,275 on 3dLinestyle. Memory comparison intentionally checks the reduction rather than expecting the old byte count.

Accept the second path. Two matched runs in reversed launch order on 3dLinestyle (480 groups per version) retained the same eight draws, hash and vertex counts. Redraw median / p95 was 1.313 / 1.763 → 1.250 / 1.788 ms. Rebuild was 1.350 / 2.138 → 1.313 / 2.088 ms. Pan was 1.319 / 1.600 → 1.275 / 1.663 ms. The small timing differences are not the justification; the selected GPU storage reductions are. Cost: 12 production lines and a per-quad check at upload. The test renders the original mesh, a repeated explicit edge and its equivalent sequential table, then switches back. Build, package lint and 57 focused tests passed. Chromium software and Metal checks do not cover every WebGL2 driver.

At `12ed3a2c7be` the full build, lint, API extraction and 1,749 tests in 161 files passed, with no tracked API changes. The committed bundle reproduced the four GPU storage reductions and matched all 68 RGBA comparisons, selected tiles and 6,947 sampled pick hits. Production lines: 138,624 across the frontend (−1,430, 1.02%) and 46,164 in the render/glTF subset (−1,447, 3.04%).

Four more balanced pairs on that commit with 16 warm-up groups produced these median frame times in ms. Identical pick and image comparisons are separate from the performance measurements.

| Model | Redraw | Rebuild scene | Pan | Read pixels |
| --- | ---: | ---: | ---: | ---: |
| JoesHouse | 0.488 → 0.475 | 1.338 → 0.694 | 1.388 → 1.156 | 3.300 → 3.300 |
| test_ec_4003 | 0.563 → 0.575 | 1.200 → 0.638 | 1.288 → 0.644 | 2.550 → 2.500 |
| sim-master | 0.638 → 0.638 | 1.100 → 0.669 | 1.138 → 0.856 | 2.800 → 2.800 |
| 3dLinestyle | 1.150 → 1.094 | 1.500 → 1.488 | 1.888 → 1.625 | 6.700 → 6.400 |

Pan p95 improved on all four. The largest p95 increase in the other cases was +2.9% (JoesHouse pick, 3.5 → 3.6 ms). The largest measured end-to-end gain here is 2×, not 100×.

## 22. Investigate animation node remapping

`remapIndex` searches each output node’s vertex map for each edge or polyline reference. With the same 2,048 triangles in a Node fixture, splitting the polyline path took approximately 1.07 ms for one node and 36.2 ms for 1,024 nodes. Compare an indexed lookup with the original across narrow, wide and sparse partitions. Check output node order, material and color remapping, signed node IDs and local index zero. Avoid an unconditional dense allocation for sparse inputs.

The first Astra change replaced the nested searches with a map containing an object per vertex. It sped up wide splits but raised retained memory at 100,000 triangles from 18.50 to 29.94 MiB. Two parallel arrays improved the dense case but used 1.89 vs 0.84 MiB on a sparse input. Reject both storage choices. Instead store the 24-bit local vertex index and the node ordinal in one exact number. Reserve ordinal zero for unseen vertices. The arbitrary animation node ID remains in the ordered output map. Use a sparse map when the vertex count exceeds twice the number of references; otherwise use a `Float64Array`. Repeated primary vertices skip copying and feature decoding. Both production callers map each feature deterministically.

With the final change, Node heap plus array-buffer usage sampled after GC at the last feature callback was 18.50 → 6.79 MiB at 100,000 triangles and one node, 18.58 → 6.86 MiB at 128 nodes, and 0.83 → 0.82 MiB at 5,000 triangles with every 32nd vertex used. These are retained allocations during splitting, not peak process memory. The differential harness matched output data and map order for plain meshes, indexed edges and polylines, including sparse inputs and IDs beyond 32 bits. At 2,048 triangles and 1,024 nodes, median indexed-edge time fell 36.19 → 3.10 ms and polyline time 35.99 → 1.93 ms. One-node cases also improved. Build, lint and 26 focused tests passed. Net reduction: 107 production lines.

## 23. Resolve dirty framebuffer attachments in one binding

The previous multisample resolve compacted its output slots when an earlier attachment had already been read. Reading attachment zero and then resolving the rest triggered WebGL `INVALID_OPERATION` (1282). Keep `NONE` in each unused slot, bind the read and draw targets once per resolve, skip clean resolves and restore the stack in `finally`. Popping the last framebuffer no longer unbinds it twice. Remove the unreferenced internal invalidation wrapper and its only helper, not the live resolve or debug paths.

The new test failed before the change and now reads the expected green pixel from attachment one with the correct stack binding and no GL error. Build, lint and 29 focused tests passed. Net reduction: 33 production lines.

## 24. Verify the splitter and repair highlighting during first draw

The integrated `b06a0f50172` build passed API extraction and 1,753 tests. It matched all 68 image pairs, selected tiles and 6,947 sampled picks. Across four paired launches, pan medians fell 50.5% on JoesHouse, 47.1% on test_ec_4003, 26.4% on sim-master and 19.6% on 3dLinestyle versus the original baseline. The JoesHouse pick median rose 3.1 → 3.3 ms; keep checking it separately.

The Astra reviewer identified a missed synchronous change in step 17. A custom appearance provider can change the hilite set before the viewport notifies its target. Removing the test's manual target invalidation reproduced incorrect first-frame flags: 2048 instead of 2304. Track a per-set change version internally and check it across initial evaluation, so we rescan only if necessary. Check mode changes too, since a later row can change the mode applicable to earlier rows. Do not add an API or change the normal warm-update path.

Frontend build, lint, API extraction, 58 focused tests and three standalone browser tests passed. Repeated Chromium cold timings for 10,000 features were 560 → 260 µs with no hilites and 900 → 440 µs with half hilited. The single-feature case remained 2 µs.

## 25. Share glTF polyface emission

Keep the point and UV decoding rules specific to each input representation but use one loop for normals, one for indices and one validation path for all triangles. Reuse scratch points, normals and UVs only where the polyface copies coordinates. Retain the original UV precision for decoded Draco data. The new GLB test exercises transforms, every combination of the two optional attributes and rejection of an invalid middle triangle.

Frontend build, lint and 68 glTF and reality-tile tests passed. Differential Node checks matched polyfaces for typed, quantized and floating-point inputs with 12 and 30,000 vertices and all four normal/UV combinations. With all attributes at 30,000 vertices, median conversion times were 5.047 → 3.065, 4.653 → 3.316 and 3.690 → 2.864 ms respectively. These tests use decoded inputs, not the Draco decoder. Net reduction: 54 production lines.

## 26. Declare each shader uniform and its binding together

In 38 shader modules, 196 declarations repeated the uniform name in a second registration callback. Use typed graphic and program binding methods on the existing builders. The methods retain the shader-stage or precision argument and defer registration until the program is built. The migration covers 156 graphic and 40 program uniforms with identical literal names. Leave dynamic names, shared callback references and special cases such as the `u_lightSettings[16]` declaration bound at `u_lightSettings[0]` alone.

The worker checked callback syntax, names, comments and ordering against `a0dbd824eb`. Independent browser checks matched all 1,884 programs in each of four logarithmic-depth / early-Z configurations: exact GLSL strings, descriptions, attribute maps, pick output flags, uniform names and order, basic and clipped slots. All 910 idle compilation requests and the full compilation traversal matched. A separate real compile-all test ran in Chromium. Build, lint and 24 focused tests passed. Median creation time for the registry was essentially flat at 92.1 → 91.6 ms; 100,000 warm lookups took 2.4 ms on each. Net reduction: 378 production lines.

### Next performance question

Constructing all 1,884 programs generated about 72 MB of UTF-8 shader text and binding metadata in the measurement fixture. That is serialized length, not heap usage. Test whether building variants only when requested reduces initialization time without moving the cost onto the first draw. Require exact exhaustive shader and compile-order comparisons, stable warm lookups, disposal, explicit debug enumeration and paired iModel timings.

## 27. Build shader variants on first use

Register canonical flags by shader slot rather than constructing an entire `ProgramBuilder` and two WebGL programs per combination. Populate independent basic and clipped caches on demand. A request can carry flags ignored by the slot calculation, so build from the registered flags, not the first caller's flags. Preserve idle priorities, diagnostic compilation of the full inventory, early-Z behavior and disposal of only the programs actually created. Remove the one-program clipping wrapper. Net reduction: 185 production lines.

The four inventory digests and the 910-step idle trace matched the eager implementation (`f9d28fd08be`). All 1,884 slots, including clipping, had the same GLSL, uniform order, attribute maps, descriptions and pick flags. Real debug captures with and without the translation extension correctly marked programs used and released all 30 GL programs in the probe. Build, lint, API extraction, 34 focused tests including real compile-all and 68 iModel images passed.

Four balanced Chrome launch pairs against the eager version reduced initial registry creation from 132.35 to 3.50 ms and initial GL program creation from 1,884 to 28. The app starts the renderer twice: the second registry took 99.70 → 0.90 ms. First `IModelApp.startup` was 158.95 → 30.30 ms; the sum of the two startups and first loaded viewport fell from 959.95 to 732.45 ms. JoesHouse first-frame time was 62.15 → 61.80 ms. test_ec_4003 was 22.30 → 22.90 ms; the other two first-frame medians were unchanged. This shifts some work onto cold shader requests. A six-technique cold lookup went from below timer resolution to 0.6 ms. The microbenchmark for 100,000 warm lookups measured 2.4 → 2.6 ms.

JoesHouse pan medians were inconsistent across separate launches (0.613 → 1.188 ms in this run). In two same-browser, alternating tests with launch order reversed, the paired medians were 0.600 → 0.650 and 0.588 → 0.600 ms. Each side reused one axis graphic for all 4,480 submissions per test; the separate-launch difference did not reproduce at that magnitude. Continue checking the warmed path against the original baseline.

The committed `29e98537ed5` passed all 1,759 frontend tests, API extraction and 68 image comparisons. Four additional launch pairs against `b659791f1f8` measured the first registry at 134.65 → 3.50 ms and first `IModelApp.startup` at 163.0 → 30.6 ms. The app's two startups plus first viewport and scene fell from 972.85 to 731.35 ms. First draws were 60.65 → 63.25 ms for JoesHouse, 21.50 → 22.75 ms for test_ec_4003, 1.90 → 2.60 ms for sim-master and 0.40 → 0.45 ms for 3dLinestyle. The first two views created eight and three programs, respectively, after opening. Separate launches showed 3dLinestyle pan median +26.1% and p95 +33.1%; check again using interleaved uninstrumented builds. Do not count the startup gain as a frame-time gain.

## 28. Remove disabled shader logging

Remove console dumps guarded by hard-coded `false` values and their duplicate varying-slot calculation. Keep the tested `computeNumVaryingVectors` packing check, debug shader capture, translated-source handling, shader diagnostics and the optional debug-color component. All four exhaustive inventory and compilation-order hashes still match. Both debug-capture configurations, build, package lint and 17 focused tests passed. Net reduction: 132 production lines. The full suite at `32030760467` passed all 1,759 tests. All 68 images, tile IDs and 6,947 pick records matched. Rechecking the 3dLinestyle signal in two launch orders in a shared browser gave pooled pan median / p95 of 1.338 / 2.200 → 1.300 / 2.025 ms. The separate-launch slowdown did not repeat in that control.

## 29. Resolve dynamic techniques by assigned ID

A registry review identified a pre-existing duplicate offset in `getDynamicTechniqueId`: the second named effect received ID 39 but looked up ID 40. The focused test reproduced the mismatch. Store the actual ID assigned by the list in a name-to-ID map. This avoids rescanning names and preserves registration order, including duplicates. The three-name regression test and four screen-space effect tests passed. No public signature changed.

## 30. Keep the 28 startup programs

An isolated follow-up deferred even the singular programs and canonical slot descriptions until the first technique lookup. All four inventories and all view comparisons matched, and the initial registry creation measurement fell below timer resolution. But the JoesHouse first render had to create 13 programs instead of eight. In four paired launches it took 66.30 rather than 62.15 ms; test_ec_4003 increased 22.65 → 23.15 ms and sim-master 2.50 → 2.90 ms. The app's two startups plus first viewport and loaded scene fell only 727.25 → 722.55 ms. Reject the extra deferral. A near-zero registry microbenchmark is not worth a longer first draw. The branch retains the measured 28-program startup and lazy individual variants.

## 31. Dynamic tiles for authoring

Use `6784df4267a` as the authoring baseline, distinct from the earlier rendering baseline. The primary metric is the time from invoking save to the frame with all newly authored graphics ready, with first partial frame, request count, saved models and actual pixel picks checked separately. Do not count a faster internal notification as a faster end-to-end edit.

### Where the work happens

- `GraphicalEditingScope.notifyGeometryChanged` accumulates element changes. Each live `IModelTileTree` listens for deltas. A changed model keeps its static branch, hides edited/deleted elements in it and draws temporary graphics for inserted/modified elements. The editing scope's exit restores static rendering. A new save invalidates affected elements' old levels of detail, not every model's tiles.
- `DynamicIModelTile.ts` selects one graphics tile per visible changed element at the requested tolerance. It can show an existing level of detail while the desired one loads. `TileAdmin.requestElementGraphics` requests an individual element; the backend `IModelTileRpcImpl` and `ElementGraphics.ts` forward to native. Keep the precision threshold, transform, clipping, edge flags and independent delivery of each result.
- In `imodel-native` at `bc175d0861`, `iModelJsNodeAddon/IModelJsNative.cpp` obtains a per-database request manager. In `imodel-native-internal` at `4e6b2735`, `iModelCore/Visualization/src/Visualization.cpp` queues one loader per request ID; `TileGraphics.cpp` resolves the element and produces its graphics. No multi-element generation API was found on this path. Both repositories were inspected read-only. The internal checkout is behind its tracking branch. `core/backend` pins 5.17.31 but the locally installed wrapper and binary report 5.17.11. Compare both versions of the frontend against that same binary; don't attribute measured times to either native checkout.

### Refill available graphics slots between frames

The original scheduler dispatched only during the tile-admin processing pass. With 14 slots, 256 edits took 19 frame waves even when each response arrived early. Let an element graphics response immediately refill free slots from the last prioritized queue, only while the next tree has dynamic priority. Never exceed the current concurrency limit. Skip canceled or replaced requests and cancel abandoned tiles rather than fetching them. Ordinary tile scheduling stays frame-based. Do not change native cancellation as part of this change: the current IPC channel sends tile content IDs, while dynamic graphics use separate request IDs.

The benchmark uses a writable temporary copy of `core/backend/src/test/assets/planprojection.bim`, a seeded physical model, an on-screen 512 × 512 top view, real edits, real graphics requests and the native renderer data path. Time nine alternating translations per size after insertion. Wait on geometry notifications and rendered frames, not a fixed 150 ms sleep. Verify every expected element with a pick and check deletion and exit. Keep all test lines within the project extents: the initial wider fixture correctly clipped some of them, so it was excluded.

| Moved elements | Baseline median (ms) | Refill median (ms) | Baseline p95 (ms) | Refill p95 (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 20.7 | 21.3 | 27.4 | 25.4 |
| 16 | 48.0 | 32.2 | 49.9 | 34.2 |
| 64 | 93.9 | 29.4 | 96.6 | 47.8 |
| 128 | 187.8 | 64.0 | 192.3 | 70.8 |
| 256 | 344.2 | 112.2 | 359.8 | 128.2 |

For 256 elements, the first partial frame stayed at 39.1 ms, the last dispatch moved from 325.5 to 102.2 ms and all 257 IDs including the seed were visible. Request count remained 256. The desired 100× result would be 3.44 ms, less than the measured 16.8 ms for the save call alone. The two new scheduling tests failed on the baseline; 24 channel tests, build, lint and API extraction passed after the change. These are local workload results, not a guarantee for arbitrary geometry or machines.

### Index model changes once per notification

Every open interactive tree used to iterate over the event from the beginning, repeatedly decoding unrelated model ranges. Index the wire records lazily for multi-model events. Retain the fast single-model comparison, first-match behavior, event-local deltas, fresh ranges on each public iteration, nested notifications and ordinary iterable fallback. Refresh the scope's accumulated model metadata once per nonempty model rather than once per element.

An isolated Chromium benchmark used real `GraphicalEditingScope` notifications and `IModelTileTree` listeners with a mocked connection, one updated element per changed model. Median event processing time over eleven samples was 0.0034 → 0.0032 ms for one tree/one model, 0.045 → 0.010 ms for 128 trees/one model, 2.70 → 0.367 ms for 128 trees/128 models, 38.9 → 1.4 ms for 512/512 and 152.8 → 3.0 ms for 1,024/1,024 (50.9×). This deliberately excludes saving, graphics generation and drawing. Build, lint, API extraction and 45 focused tests passed; no API reports changed.

### Maintain dynamic bounds and test the group before individual elements

Compared with `224355030ea`, **256-element save-to-frame time remains about 105–108 ms, not 100× faster**. Two narrower operations exceeded 100×: moving one interior element in a large edit set and rejecting an entire offscreen group. Neither removes the cost of saving or delivering 256 graphics responses.

Extend the dynamic range as elements arrive or move outward. Recompute it once at the end of the notification if an element was removed, an update involves a null range, or a previous extreme could have moved inward. In the isolated Chromium notification test, moving one interior element back and forth took 2.8 → 2.68 µs with one edited element, 13.3 → 2.60 µs with 1,024, 82.5 → 2.60 µs with 8,192 and 440 → 2.64 µs with 32,768 (167×). These are medians of 15 groups using a mocked connection, not database edits. The previous run used 45–1,000 notifications per group; the new run used 2,500 to resolve the shorter times.

For at least 16 elements with known ranges, transform the aggregate box into world coordinates. Skip an outside group and omit individual visibility tests for a fully contained group with no clips. Keep individual tests for partial overlap, clipping and unknown extents. Do not use the root's stale bounding sphere. Tolerance, fallback graphics, request scheduling and precision settings are unchanged.

Two opposite-order pairs per file used temporary writable copies, the same native 5.17.11 installation and the seeded top view above. The lines were centered in depth and fit within both the project and view. Each version timed 18 translations per size on `planprojection.bim` and 10 on `test_ec_4003.bim`. Selection medians below time only the dynamic branch with captured draw arguments from a loaded viewport (13 groups per run, 5,000 selections per offscreen group). Save-to-frame includes real saves, requests and rendering.

| File, 256 edits | Visible selection (µs) | Offscreen selection (µs) | Save-to-frame median (ms) | Save-to-frame p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| `planprojection.bim` | 186.2 → 103.4 | 63.63 → 0.26 | 111.85 → 107.6 | 130.0 → 127.0 |
| `test_ec_4003.bim` | 179.3 → 103.4 | 62.89 → 0.26 | 105.55 → 104.6 | 125.9 → 124.8 |

Smaller edits varied by run. On `planprojection.bim`, the 128-element median rose from 57.6 to 60.6 ms. Two more opposite-order pairs (50 translations per size and version) measured 57.35 → 59.0 ms at 128 (p95 72.9 → 72.3), 30.8 → 30.25 ms at 64 and 22.6 → 21.75 ms at one. Do not infer a consistent save-to-frame improvement. For 256 edits on that file, the candidate's median save alone took 17.3 ms and the last response arrived at 102.3 ms.

Each 256-element move issued 256 requests and all 257 IDs were picked. A separate zoom check matched exhaustive selection in order: 256 edited elements visible, 110 or 76 partially visible respectively, zero offscreen, and 256 restored. Pixel picks matched those counts. Deletion and scope exit left only the seed. Excluded two files that failed on both versions: `3dLinestyle.bim` produced no geometry notification and `sim-master.bim` reported `Wrong IModel`.

Frontend build, lint, API extraction and all 1,767 frontend tests passed. The Chromium `GraphicalEditingScope` suite passed 16 tests with its existing accumulation test skipped. No API reports changed.

### Receive localhost editing graphics as array buffers

`LocalhostIpcApp` used the browser's default WebSocket binary type. Each graphics response therefore needed a `Blob.arrayBuffer()` read before the shared IPC transport could reconstruct its typed array and release messages in order. Request `arraybuffer` directly, as the mobile RPC socket already does. This changes neither the wire format nor the shared receiver. It affects the localhost editing test application and the display test app in localhost mode, **not Electron, HTTP or mobile RPC**.

With 256 real graphics requests at concurrency 14, replaying the same element IDs with fresh request IDs and no drawing took a median 83.0 → 34.45 ms in an alternating transport trial. Raising concurrency to 32 with blobs still took 81.25 ms. Keep the request limit unchanged.

Compared with `577647d622d`, two opposite-order Chromium pairs per file gave the following times in ms. Each version timed 18 moves per size for `planprojection.bim` and 12 for `test_ec_4003.bim`. Delivery measures first dispatch to last receipt; the remaining columns start at save.

| File | Elements | Delivery median | First frame with edits | All ready median | All ready p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `planprojection.bim` | 128 | 39.3 → 13.3 | 33.8 → 35.7 | 59.2 → 36.0 | 71.4 → 50.5 |
| `planprojection.bim` | 256 | 81.5 → 45.05 | 40.95 → 40.85 | 110.55 → 72.55 | 129.4 → 79.2 |
| `test_ec_4003.bim` | 128 | 39.7 → 25.1 | 28.4 → 27.45 | 58.6 → 43.35 | 74.1 → 58.4 |
| `test_ec_4003.bim` | 256 | 82.05 → 43.5 | 35.2 → 37.75 | 106.1 → 69.45 | 126.3 → 81.8 |

Small edits remained frame-sensitive. Follow-up pairs with 64 moves per size and version measured one and 16 edits at 22.4 → 22.35 and 30.1 → 31.0 ms on `planprojection.bim`, 24.2 → 25.7 and 23.55 → 22.8 ms on `test_ec_4003.bim`. Each move issued one request per element and picked every expected ID. Pan, restoration, deletion and scope exit passed. A separate five-move Electron reference on `planprojection.bim` measured 43.1 ms at 256; it does not use this socket and is not a before/after result.

Frontend build, lint and 62 focused tests passed. The Chromium `GraphicalEditingScope`, `ElementGraphics` and `TileRequest` suites passed 41 tests with one existing skip.

### Defer WebGL override textures for unmodified appearances

`BatchUniforms` does not bind feature overrides when no feature is overridden. Keep the CPU lookup data for those batches but do not allocate the WebGL texture until the first override. Reuse that texture on subsequent changes. This applies to the shared renderer, not just localhost editing. It does not skip appearance evaluation, change feature IDs or combine graphics requests.

Compared with `1affb86886e`, the median number of WebGL `texImage2D` calls during a 256-element move and pick fell from 513 to 257 on both Chromium and Electron. Texture deletions fell by the same amount. The 256 avoided uploads were 3 × 1 RGBA textures; the saving is mostly the number of WebGL objects, not their payload size. Highlighting the first element created one texture and highlighting the rest created 255. Across two opposite-order pairs on each BIM and runtime, all 80 paired RGBA hashes matched for ordinary, one highlighted, all highlighted and cleared frames. Pixel picks, pan, restoration, deletion and exit passed.

In an isolated Chromium test of 256 single-feature tables (30 alternating samples), median initialization fell from 0.4 to 0.1 ms. **First highlighting all 256 now pays for the deferred allocation**: 0.2 → 0.35 ms. The combined median including disposal was 0.6 → 0.5 ms. These timings measure CPU submission, not GPU completion.

The renderer change alone did not consistently improve save-to-frame time. The initial instrumented Chromium medians at 256 edits were 73.25 → 72.4 ms on `planprojection.bim` and 64.3 → 69.8 ms on `test_ec_4003.bim`. Follow-up pairs without WebGL instrumentation measured the following. Electron numbers include the WebGL counters.

| Runtime and file | Moves per version | Save-to-frame median (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| Chromium, `planprojection.bim` | 50 | 75.25 → 74.7 | 91.9 → 89.6 |
| Chromium, `test_ec_4003.bim` | 50 | 70.95 → 71.15 | 76.5 → 77.3 |
| Electron, `planprojection.bim` | 24 | 46.0 → 45.9 | 48.9 → 49.4 |
| Electron, `test_ec_4003.bim` | 24 | 43.1 → 42.7 | 47.9 → 49.1 |

Repeated the entire Chromium `planprojection.bim` follow-up because one pair stalled in both versions during saves and response delivery. The original 50-move medians were 77.25 → 75.0 ms with p95 460.9 → 338.2 ms. The stalls remain unexplained. The 100× end-to-end goal remains unmet.

The new test failed on the baseline (12 WebGL bytes instead of zero) and now checks allocation on first highlight and reuse after clearing. Frontend build, lint, API extraction and all 1,768 tests passed. Seven full-stack suites passed 68 tests with two existing skips in each of Chromium and Electron. No API reports changed.

### Coalesce each small Electron response into one IPC message

Compared with `33bdd640f78`, send a small binary result alongside its serialized metadata. The existing Electron receiver already consumes inline data when no chunks are pending. Limit this to one buffer with its entire backing store plus the UTF-16 object string at most 64 KiB. Keep the old path for larger, multipart or already chunked results and for requests. This works for small binary RPC responses generally. It changes no RPC signature and does not batch different elements together: each retains its own request ID, priority, error and completion time. Waiting for a group of native loaders would delay fast results behind slow ones.

On `planprojection.bim`, instrumenting a 256-element move counted 256 object messages plus 256 binary messages before and 256 object messages carrying the data afterward. The four image hashes (ordinary, one highlighted, all highlighted, cleared) matched. Two opposite-order Electron pairs without counters timed 30 translations per size and version. Delivery is first dispatch to last receipt. All times are ms.

| File | Elements | Delivery median | Save-to-frame median | Save-to-frame p95 |
| --- | ---: | ---: | ---: | ---: |
| `planprojection.bim` | 16 | 2.4 → 2.3 | 14.6 → 15.0 | 18.8 → 19.8 |
| `planprojection.bim` | 128 | 10.0 → 9.2 | 29.05 → 26.1 | 32.1 → 33.0 |
| `planprojection.bim` | 256 | 19.45 → 17.85 | 44.1 → 41.45 | 48.4 → 48.0 |
| `test_ec_4003.bim` | 16 | 2.4 → 2.3 | 14.95 → 14.3 | 17.1 → 18.4 |
| `test_ec_4003.bim` | 128 | 9.5 → 8.05 | 27.6 → 24.75 | 32.9 → 32.7 |
| `test_ec_4003.bim` | 256 | 17.95 → 15.7 | 42.4 → 37.95 | 47.6 → 46.3 |

All edits retained one request per element, pixel picks, pan and restoration, deletion and scope exit. The new loopback test failed on the baseline and checks inline delivery, large backing buffers, multiple chunks and empty results. Electron build, lint, API extraction and 17 package tests passed. Three full-stack Electron suites passed 41 tests with one existing skip.

### Read model IDs directly when invalidating scenes

The `BriefcaseConnection` listener needs only the changed model IDs. Use the notification's wire records instead of decoding every model range again. Preserve order, duplicate IDs, the ordinary iterable fallback and fresh ranges for public listeners. The new test counted three range decodes on `72964946f00` and two afterward for one model and one element.

An isolated Chromium run used the same mocked connection and real tree listeners as the earlier notification benchmark. Median times over 19 groups with one changed element per model were 2.53 → 2.23 µs for one tree/one changed model, 330 → 295 µs for 128/128, 1.33 → 1.20 ms for 512/512, 2.76 → 2.44 ms for 1,024/1,024 and 1.37 → 1.13 ms for 1,024 models with no trees. These numbers exclude database saves and drawing.

In nine real Electron moves of 256 elements in one model, the synchronous `notifyGeometryChanged` call including listeners took a median 1.1 ms on `planprojection.bim` and 1.0 ms on `test_ec_4003.bim`. Both save calls took 16.3 ms. The measurements overlap: do not attribute the remainder to native code without profiling. Native save work is deferred. Both files passed the 16- and 256-element pick, pan, restore, deletion and exit checks. Frontend build, lint, API extraction and 48 focused tests passed.

### Build commands only for passes that draw a single-primitive batch

Previously the renderer pushed each ordinary batch onto every render pass and then removed it from unused passes. When a batch contains just one primitive, emit the push, draw and pop together in the passes that draw it. Keep the original path for nested graphics, layers and forced passes. Clear command arrays in place without creating discarded arrays. Track a target's live batches in an insertion-ordered set instead of repeatedly searching and splicing an array. This trades some registry memory for faster removal. The ordered `BatchState` used to map picks to features is unchanged.

Compared with `8244d3a8245`, two opposite-order pairs per runtime and BIM measured CPU command construction for loaded graphics, including batch state reset. Each run used 17 timed groups of 47 iterations at 256 edits. All 64 paired render-pass/opcode signatures and 64 paired RGBA hashes matched across 16 and 256 edits with no, one, all and cleared highlights. This reduces CPU work, not the number of GPU draws.

| Runtime and file, 256 edits | Ordinary commands (µs) | All highlighted (µs) | Save-to-frame median (ms) | Save-to-frame p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Electron, `planprojection.bim` | 394.68 → 381.91 | 401.06 → 379.79 | 40.75 → 41.9 | 48.3 → 48.4 |
| Electron, `test_ec_4003.bim` | 70.21 → 57.45 | 76.6 → 61.7 | 38.4 → 39.15 | 44.5 → 45.8 |
| Chromium, `planprojection.bim` | 338.3 → 320.21 | 346.81 → 325.53 | 73.7 → 75.5 | 77.5 → 76.3 |
| Chromium, `test_ec_4003.bim` | 68.09 → 53.19 | 74.47 → 59.57 | 71.35 → 70.6 | 77.6 → 77.4 |

Save-to-frame columns are separate runs without command or WebGL counters, 40 translations per size, file, version and runtime. The end-to-end medians were mixed (−0.75 to +1.8 ms at 256 and −0.2 to +1.45 ms at 16). Do not count the isolated improvements as faster saves. All requests and picks, pan, restoration, deletion and scope exit passed.

An isolated Chromium target registry test registered existing batches and removed them in forward or reverse order, excluding graphics allocation and disposal. Medians over 13 groups were 19.35 → 6.45 µs for 256 in either order, 0.5 → 0.1 ms forward and 1.0 → 0.1 ms reverse at 4,096, and 7.3 → 0.9 ms forward and 13.5 → 0.8 ms reverse at 16,384. The new renderer test checks untouched passes, balanced opaque, translucent and highlight commands, and the next unbatched draw. Frontend build, lint, API extraction and all 1,770 tests passed. Eight full-stack suites passed 80 tests with two existing skips in each of Chromium and Electron.

## 32. Index model clip membership

[Research item 1](./RENDERING-RESEARCH.md#1-clip-membership). Build the model-to-group index alongside the view's render clip volumes, not on the public mutable collection. Preserve the first match, including explicit exemptions, and stop indexing at the first catch-all. Use the original scan for up to 32 memberships. Replacing groups rebuilds the lookup independently for primary and linked views.

A Chromium sweep with the implemented helper, mocked volume creation and groups of 100 IDs measured 0.035 → 0.0024 ms at 256 IDs and 0.485 → 0.011 ms at 1,024. The 10,000-ID scan varied substantially (481 ms in this run vs 40–45 ms in the earlier prototype); indexed lookup took 0.16 ms. These are isolated measurements, not real frame timings. Build, lint and 127 viewport and spatial-view tests passed.

## 33. Group transform preview property reads

[Research item 2](./RENDERING-RESEARCH.md#23-transform-previews). Start one placement read immediately, then read groups of up to 32 IDs. Use returned IDs because a grouped response can omit missing elements. Fall back to individual reads if a group fails. Graphics still arrive independently. Invalidate pending work on cleanup so a late placement or graphics response cannot repopulate a disposed preview.

Temporary writable copies, 256 seeded lines, two warmups and nine timed runs per variant measured time to the first and last preview owner, not a rendered frame or save. All requested IDs matched. On Chromium `planprojection.bim`, first/all medians went from 20.2/33.5 to 13.6/25.6 ms. On Electron `test_ec_4003.bim` they went from 20.2/27.9 to 13.2/20.7 ms. Property calls fell from 256 to nine. At 16 lines the two complete-preview medians were 2.7 → 2.2 and 1.9 → 1.8 ms. These are individual local trials, not a claim of broad latency improvement.

Editor build, lint and API extraction passed. Full-stack build and lint passed with existing warnings. The editing suite passed 17 tests per runtime, one existing skip.

## 34. Retain completed transform previews

[Research item 3](./RENDERING-RESEARCH.md#23-transform-previews). The built-in transform tools now keep completed graphics for IDs still in the agenda on the same open briefcase at the same tolerance. Release removed owners and load additions. Fall back to rebuilding for incomplete previews, custom providers, untracked connections or a transaction notification. Conservatively invalidate the whole preview after changes because edited geometry parts can affect multiple elements. This is selection reuse, not a replacement for post-save graphics; it depends on receiving transaction notifications and does not detect silent backend writes.

In ten alternating one-member swaps of a 256-element agenda, 255 owners survived and only one graphics request was issued per swap on both Chromium `planprojection.bim` and Electron `test_ec_4003.bim`. This measures requests, not latency. Tests check refresh after a real save, tolerance changes, cleanup of listeners and a late placement response. Editor build, lint and API extraction passed. Full-stack build and lint passed with existing warnings; 19 editing tests passed per runtime, one existing skip.

## 35. Discard superseded dynamic graphics

[Research item 4](./RENDERING-RESEARCH.md#4-rapid-successive-edits). Remember whether a request was dispatched for dynamic element graphics. Do not decode or install results for an abandoned tile or overwrite a replacement request. Dispose graphics that finished decoding after the edit became obsolete. Keep valid temporarily unselected loads and ordinary tiles on their existing paths. Do not change native cancellation.

In a temporary 256-line test, hold the first 14 responses across a second move and save, then release them in reverse order. Chromium `planprojection.bim` and Electron `test_ec_4003.bim` both skipped all 14 stale decodes, received 256 fresh requests, picked all 257 IDs and drained the channel. Pan, restoration, deletion and scope exit passed. This avoids wasted work; it does not recover time already spent generating or transferring obsolete graphics. Two new tests failed before the change. Frontend build, lint, API extraction and 76 focused tests passed.

## 36. Limit small browser picks to the device rectangle

[Research item 5](./RENDERING-RESEARCH.md#5-and-8-picking-and-draw-submissions). Keep the viewport and pick projection intact. Use a WebGL scissor around the pick draw for rectangles up to a quarter of the target area. Convert the device rectangle to a bottom-left origin and restore the previous box even when drawing throws. Keep the full path for native apps, screen-space effects that prevent frustum culling, classifiers, drapes and an already active scissor.

Two opposite-order pairs per file and runtime compared the first trial with `c2ca32f158d`. Each state and rectangle used 72 timed picks with alternating element exclusions. On the two 512 × 512 Chromium static scenes, median 16 × 16 and 64 × 64 picks fell from 1.0–1.1 to 0.5 ms. Dynamic 16 × 16 picks fell from 1.4 to 1.2 ms on `planprojection.bim` and 0.9 to 0.8 ms on `test_ec_4003.bim`. Electron showed little benefit and dynamic 16 × 16 picks on `planprojection.bim` slowed from 1.25 to 1.4 ms, then 1.2 to 1.4 ms on repeat. Do not enable the optimization there.

A final paired check on both files confirmed no scissor calls on Electron or for full frames. Chromium static 16 × 16 picks measured 1.0 → 0.5 ms on both files. All 24 paired pixel signatures matched across 6,082,560 samples of element, model, primary reference, distance, type and planarity (every small-rectangle pixel and every eighth row and column for full frames). The browser test covers 2× device scaling, the screen-space fallback, failure cleanup and a subsequent pick. The initial implementation passed all 1,775 frontend tests and 83 full-stack tests per runtime with two existing skips. After restricting it to browsers, build, lint, API extraction, 21 focused tests and the paired BIM checks passed.

## 37. Refill primary cache hits after decoding

[Research item 6](./RENDERING-RESEARCH.md#scope-and-progress). Compared with `af24dc0b0d6`, each successful first-wave primary iModel cache request can start one more primary request from the same prioritized queue after decode. Do not chain replacements. Check the current user selections and viewport controller and render-plan validity. Count a replacement that is still decoding against the next frame's capacity unless the view has moved away. Keep dynamic element graphics on their previous response-based path.

Rejected a trial that refilled on cache misses: it increased peak simultaneous decodes from 18 to 28 with an injected 25 ms delay. Refilling direct RPCs gave inconsistent latency improvements and raised the delayed-decode peak from 28 to 32 on Chromium. Both paths remain frame-based. An earlier cache-hit trial also reached 12 decodes instead of six across a frame boundary; reserving capacity until replacement decode finishes addressed that case.

The probe created one physical model and line per tile in writable local BIM copies and warmed tree metadata in a 512 × 512 top view. Before each run it discarded loaded content. Cache hits replayed copies of the original iMdl bytes in memory through the cache channel and real decoder, **not** a remote storage service. Misses used the normal local cache and RPC path. Two opposite-order pairs per runtime timed 14 loads per case and version. Times below are ms from invalidating the scene to a rendered frame with at least one, half or all of 64 tiles ready. The half-ready frame is a progress measure, not a claim of usability.

| Cache hits | First median | Half median | Complete median | Complete p95 | Idle capacity before last dispatch, median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium, `planprojection.bim` | 16.0 → 14.1 | 99.1 → 48.3 | 184.2 → 98.0 | 186.7 → 106.9 | 163.0 → 77.8 |
| Electron, `test_ec_4003.bim` | 3.9 → 3.6 | 45.7 → 20.4 | 87.4 → 45.4 | 89.6 → 48.1 | 77.4 → 35.8 |

Idle capacity integrates unused network slots from first to last dispatch, divided by the six-slot limit. Both versions issued 64 cache requests, picked every expected ID and peaked at six simultaneous cache-hit decodes (about 10 KiB of input, not total heap or GPU memory). Injecting a 25 ms delay left peaks at 18 on Chromium and 30 on Electron in both versions. Zooming away immediately after dispatch and back again produced no extra requests during the invalidated interval; all IDs returned. Four-tile cache-hit medians varied from 10.1 → 9.6 ms and 4.0 → 5.2 ms. The 64-tile miss medians were 199.8 → 204.2 ms and 103.4 → 103.6 ms; no miss-path improvement is claimed.

Frontend build, lint, API extraction and 81 focused tests passed. Three full-stack suites passed 44 tests per runtime with one existing skip. The cache-hit refill test failed on the baseline.

## 38. Group partially visible edits by location

[Research item 7](./RENDERING-RESEARCH.md#scope-and-progress), dynamic branch only. Compared with `6a2c7935be3`, lazily group at least 128 edited elements by center along the axis with the greatest spread when the overall range intersects the frustum boundary. Each group bounds the full element ranges, not just their centers. Classify the groups in world coordinates, then walk elements in the original order so selection and request order are unchanged. Retain individual checks for boundary groups and clips. Unknown ranges bypass grouping. Any geometry notification invalidates the index; a fully visible or offscreen branch never needs to build it.

Rejected consecutive-ID groups: interleaving positions across IDs slowed narrow and partial selection by 8% and 7% in a Chromium pilot. With the spatial grouping, two opposite-order pairs per workload timed 13 groups of 200 selections per run using draw arguments captured after zoom. Times below are medians in µs for 256 edited lines; rebuild includes forcing a fresh index on every selection. The interleaved fixture assigns line `i` to row `(107 × i) mod 256`.

| Runtime / BIM / order | Partial (visible) | Narrow (visible) | Narrow including rebuild |
| --- | ---: | ---: | ---: |
| Chromium / `planprojection.bim` / ordered | 140.25 → 108.0 (110) | 88.75 → 23.0 (10) | 89.0 → 34.25 |
| Chromium / `planprojection.bim` / interleaved | 144.0 → 108.75 (110) | 93.5 → 23.0 (10) | 93.0 → 36.25 |
| Electron / `test_ec_4003.bim` / interleaved | 126.5 → 74.5 (76) | 91.0 → 20.5 (8) | 91.25 → 32.0 |

All five views (full, partial, narrow, offscreen and restored) matched exhaustive selection in order. Pixel picks, deletion and exit passed. Fully visible selection varied by about 3% or less. This is not a save optimization: the Chromium interleaved save-to-frame median rose from 72.55 to 78.3 ms in 18 moves per version, then 72.4 to 73.6 ms in a 50-move follow-up. The test for interleaved IDs, translated bounds and moves, inserts and deletes verifies that the renderer skips individual tests. Build, lint, API extraction, 106 focused tests and 44 full-stack tests per runtime passed, with one existing skip in each runtime.

Static model references need a separate approach. `PrimaryTreeReference.addToScene` loads trees and initializes layers, while `TileTree.selectTiles` updates selection time and usage. Skipping either before establishing those invariants could change loading or eviction.

## 39. Reject offscreen static models before draw setup

[Research item 7b](./RENDERING-RESEARCH.md#scope-and-progress). Compared with `413d974b5fb`, use existing tree bounds rather than maintaining a second, potentially stale spatial index. Still visit every model, load the tree and initialize layers. For ordinary static 3D primary models in views of at least 16 models, bypass draw-argument construction only when the entire transformed root box is outside the scene frustum and that frustum matches the viewing space. Refresh the selection timestamp, mark the root used and preserve the empty-selection entry. Keep the normal path for editing, linked references, display transforms, animation, section cuts, projections, layer classifiers and unknown ranges. Do not change fit or depth calculations.

A pilot sharing mutable frustum planes saved 10% for sparse views but risked coupling unrelated draw arguments. Reusing only scratch storage was slower. Repeating the full root check for visible models cost about 10% in a dense view. Use the content center to cheaply fall back to normal selection for visible models; never use it to reject a model.

Two opposite-order pairs on local writable copies created one line per physical model. Median scene construction time in µs over 21 groups per run, not full frame time:

| 64 models | All visible | Narrow view | All outside | Restored |
| --- | ---: | ---: | ---: | ---: |
| Chromium, `planprojection.bim` | 238.0 → 243.7 | 150.7 → 95.8 | 144.4 → 77.5 | 238.7 → 245.1 |
| Electron, `test_ec_4003.bim` | 240.9 → 250.7 | 145.1 → 88.7 | 140.9 → 78.9 | 239.4 → 252.1 |

Narrow views built 5 and 3 draw arguments instead of 64 for 4 and 2 visible lines respectively. Dense views cost an additional 6–13 µs. Eight-model controls varied by under 2.1%. Image hashes, visible ID counts, foreground graphics counts and selection timestamp updates matched. Frontend and full-stack builds and lint passed (existing full-stack warnings), as did API extraction, 136 focused tests and 63 full-stack tests per runtime with two existing skips.

## 40. Reject two dynamic line batching prototypes

[Research item 8](./RENDERING-RESEARCH.md#5-and-8-picking-and-draw-submissions). No production change. Both experiments used 256 edited lines after individual graphics were ready, plus a static seed in a 512 × 512 top view. Count WebGL draw calls and compare every RGBA pixel, element ID, source tile ID and distance fraction with the original dynamic view. Include highlights, clearing, a 3° rotation, a 6.125° tilt and restoration. This tests a favorable steady state, not construction during progressive delivery.

- On `planprojection.bim` all 256 polylines had identical local geometry with different relative-to-center translations. Submit one instanced polyline with a distinct feature ID per instance. Ordinary draws fell from 259 to 4, but Chromium changed two color and feature pixels after rotation. Tilt changed 8,600 distance samples in Chromium and 17,914 in Electron. A single batch also lost the original per-tile ID used by `Pixel.Data`.
- On `test_ec_4003.bim` all 256 absolute-position vertex arrays differed. Concatenate the two-vertex records without re-quantizing, remap the feature indexes, and offset each previous, current and next vertex index. Color, depth and element IDs matched in the sampled views, but original tile IDs changed at 87,944 Chromium pixels and 176,262 Electron pixels in the top view.
- Keeping the original graphics for pick draws restored tile IDs. The absolute-position display-only merge also matched hidden-element and transparent-color override trials. Median synchronized redraw in one trial fell from 5.46 to 1.24 ms on Chromium and 1.26 to 1.09 ms on Electron (15 groups of eight redraws and one image read). However, the combined graphic added 28,680 reported bytes to 30,720 original bytes, a 93% increase before counting additional retained CPU inputs. Display-only instancing added 16,236 bytes and still changed two rotated color pixels on Chromium.

The draw reduction is real, but none of these designs satisfies all acceptance checks. A follow-up must share storage, preserve source identity and per-element visibility, handle LOD and incremental changes without a whole-group wait, and pass rotated and tilted views before measuring throughput.

## 41. Keep independent spatial scenes valid

[Research item 9](./RENDERING-RESEARCH.md#scope-and-progress). Compared with `0c2d1aee9d6`, avoid invalidating a completed spatial viewport on primary iModel tile and child-load events when it has no pending tile requests, did not use the root, has no custom tiled graphics providers and does not view the affected model through any primary or linked reference. Preserve general invalidation for unknown roots, other tree types, sheets, reconnects and tree loads. This reuses a whole independent scene, not individual subtrees after camera movement.

Two 512 × 512 viewports displayed disjoint sets of 32 physical models on the same connection. Discard and reload one viewport's 32 selected tiles. Over two opposite-order pairs, 20 reloads per file and version, the other viewport went from 64 invalidations and three rebuilds (0.8 ms of scene CPU) per reload to zero in both runtimes. The loading viewport still rebuilt four times. Median time waiting for both views was 116.55 → 114.75 ms on Chromium `planprojection.bim` and 71.0 → 68.55 ms on Electron `test_ec_4003.bim`. Image hashes and all expected picked IDs matched.

The independent-scene test failed before the change. A second test covers a linked model before its first usage mark. Frontend build, lint, API extraction and all 1,783 tests passed. Eight full-stack suites passed 84 tests in each runtime with two existing skips.

## 42. Submit both shader stages before waiting

[Research item 10](./RENDERING-RESEARCH.md#scope-and-progress). Submit vertex and fragment compilation and program linking before querying the driver. A successful link implies both stages compiled. Query individual status for debug captures and link failures. Preserve shader and linker diagnostics, uniform checks, synchronous first use and the existing lazy inventory. No extension is required.

Compared with `a9f1931b2b6`, three alternating Chrome launch pairs instrumented new program compilation and draw CPU time in the display performance app. Medians in ms per view, in the order shown within each launch. Later views can reuse programs compiled earlier. 'Loaded' measures target creation to the benchmark's loaded-view hook, including tile waits. These are not GPU timer queries.

| BIM | Sum of new program compile times | Longest cold draw | Loaded |
| --- | ---: | ---: | ---: |
| JoesHouse | 95.0 → 72.8 | 62.2 → 48.5 | 699.4 → 668.2 |
| test_ec_4003 | 33.6 → 22.5 | 19.3 → 14.3 | 615.9 → 592.9 |
| sim-master | 118.2 → 88.2 | 124.9 → 93.7 | 896.8 → 871.8 |
| 3dLinestyle | 8.5 → 6.5 | 9.2 → 7.4 | 549.9 → 555.4 |

A second trial used `KHR_parallel_shader_compile` to pre-submit two common screen programs on creation of the first on-screen target. In four pairs against stage overlap alone, JoesHouse's first draw fell from 38.35 to 36.25 ms, but loaded time rose from 672.4 to 679.5 ms. The other three loaded medians changed by under 2 ms. Reject speculative prelinking. Both trials matched image hashes, picked features, tile IDs and selected tile bytes.

The WebGL call-order spy placed immediately after the full shader inventory test caused a timeout in the following syntax-error test. The same code passed without the spy; running the isolated spy before the inventory kept the original diagnostics order and timeouts. All 1,784 frontend tests passed, including real compile-all, syntax-error and missing-uniform checks. Two separate debug capture checks passed with and without the translation extension. Build, lint, API extraction and docs passed. Eight suites passed 84 tests per runtime with two existing skips.

## 43. Recheck full-frame picking against master

Compared `origin/master` (`ada2b423147`) with `7a8234ce1f4` in isolated Chrome builds using the same dependencies and local backend. Four opposite-order launch pairs, 16 warmups and 21 timed groups for redraw, scene and pan; seven full-frame picks per launch. Medians in ms, except where noted. All 68 image cases, 6,947 sampled hits and selected tile IDs matched.

| BIM | Redraw | Scene rebuild | Pan | Full pick median / p95 | Selected tile GPU bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| JoesHouse | 0.475 → 0.488 | 1.375 → 0.675 | 1.388 → 0.919 | 3.30 / 3.50 → 3.15 / 3.40 | −26.2% |
| test_ec_4003 | 0.569 → 0.575 | 1.088 → 0.613 | 1.138 → 0.625 | 2.50 / 2.70 → 2.65 / 3.00 | −40.3% |
| sim-master | 0.638 → 0.638 | 1.125 → 0.663 | 1.150 → 0.831 | 2.80 / 3.10 → 3.00 / 3.70 | −0.4% |
| 3dLinestyle | 1.588 → 1.213 | 2.106 → 1.494 | 1.775 → 1.331 | 6.85 / 7.90 → 6.85 / 7.90 | −34.0% |

The separate-launch `sim-master` pick p95 increase repeated. Check it, `test_ec_4003` and the earlier `3dLinestyle` signal in one browser, alternating groups of ten full picks across two pages, then reverse launch order. Pooled 480 samples per revision per model gave median / p95: `sim-master` 2.8 / 3.4 → 2.9 / 3.3 ms, `test_ec_4003` 2.5 / 2.9 → 2.5 / 2.9 ms, `3dLinestyle` 3.5 / 4.8 → 3.5 / 4.6 ms. For the latter, p95 rose 5.0 → 5.9 ms in one order but fell 4.6 → 4.4 ms in the other. The workload and launch order matter. No consistent tail regression was isolated, so no speculative pick change was made. These are full-frame reads, not the small scissored picks from section 36. This comparison does not retime authoring.

## 44. Share GPU storage for dynamic line segments

[Research item 8](./RENDERING-RESEARCH.md#scope-and-progress), compared with `394cb5ab4b6`. Keep progressive display. Once the full edit set is selected, combine runs of 32 compatible solid, opaque, two-vertex lines in ordinary 3D primary graphics. Copy the unquantized position bytes without transforming them. Remap feature and vertex indexes and store the source tile ID per feature for `Pixel.Data`. Do not instance relative-to-center lines, regroup across style boundaries or change the tile selection. Non-WebGL systems keep the original path.

Create the shared batch before releasing the individual GPU resources. The tile retains 40 vertex and 60 tessellation bytes plus CPU metadata to reconstruct the original when necessary. A changed or removed member or partial selection can dissolve a group. Recreate individual graphics only when needed and do not repeatedly regroup split members in competing views. The LRU continues to charge the original individual allocation. Selected graphic statistics do not include CPU copies or transient upload peaks.

On local `test_ec_4003.bim` with 256 edited lines and one seed, ordinary draws fell from 259 to 11, all-highlighted draws from 517 to 21, and ordinary reported graphic bytes from 30,720 to 28,736. A final paired trial used nine groups of eight requested redraws plus an image read, divided by eight. Median ordinary redraw was 5.83 → 1.38 ms in Chromium and 1.28 → 0.89 ms in Electron. All-highlighted redraw was 15.31 → 5.74 and 2.09 → 1.05 ms. Eight translations per version measured save-to-frame at 70.5 → 65.05 ms in Chromium and 37.0 → 38.75 ms in Electron. Do not treat this as a consistent saving improvement. On the relative-to-center `planprojection.bim` control, both versions issued 259 ordinary draws.

Paired signatures matched for 13 states in each runtime: ordinary, highlights, clearing, rotation, tilt, reset, visibility, transparency, partial zoom, restoration and a subsequent edit. Compared RGBA, element ID, tile ID, model ID, type and distance fraction; sampled 1, 5 and 16 pixel picks with and without exclusions. The permanent full-stack test checks a second viewport, move and deletion. Frontend build, lint and all 1,784 tests passed. Full-stack build and lint passed with existing warnings; 85 tests passed per runtime with two existing skips. API extraction only reordered the unrelated `MapTilingScheme.rootLevel` union; no API change was retained.

## 45. Reuse visible leaf selections during navigation

[Research item 9](./RENDERING-RESEARCH.md#scope-and-progress), compared with `44f5e5abb0e`. For a static, unclipped orthographic view, remember a complete selection of four or more ready, drawable leaf siblings. The cache key is the child array, so pruning releases the entry. Cache a box containing a point inside each region and each content range. If that box is completely inside the current frustum after applying the current transform, neither the regions nor their content can be entirely outside. Recheck each leaf's readiness, graphics and displayability before replaying the original order and ready marks. The parent still performs its LOD, refinement and usage checks. Replace content, evict a leaf, cross the cached boundary, use a camera, supply a clip or enter editing and the normal path applies. This does not cache rendered pixels or assume that panning preserves LOD.

Create a 3D grid of line segments in a temporary writable copy of `test_ec_4003.bim`, using a 768 × 768 top view with smaller tile sizes to force subdivision. Compare six horizontal pan positions at full and quarter view scale. Ordered selected and ready IDs, missing request counts, image hashes and sampled element sets matched. The Chromium fixture used 4,096 lines; Electron used 1,000. These are instrumented tests of dense, warmed local trees, not typical project timings.

| Wide view | Selected tiles | Median individual visibility tests | Median selection CPU (µs) | Median frame submission (ms) | Synchronized frame (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 294 | 367 → 139 | 268 → 128 | 0.838 → 0.669 | 6.681 → 6.644 |
| Electron | 250 | 309 → 85 | 232 → 80 | 0.681 → 0.563 | 2.950 → 2.894 |

Selection timings used separate runs of the original and first candidate traversal. The first paired Chromium command timed out after the baseline; the completed candidate pilot was compared with that baseline. An initial Electron synchronized median rose from 2.54 to 2.91 ms. The last two columns instead use the final implementation and original traversal alternated within one loaded page, 30 groups per version of eight pans plus one image read. At quarter scale the synchronized medians were 2.30 → 2.31 ms in Chromium and 2.48 → 2.39 ms in Electron. Chromium quarter-scale p95 rose from 2.45 to 2.59 ms. The main gain is less CPU selection work, not a proportional frame-rate gain.

The new test failed on the original traversal. It checks a pan, parent LOD change, clip, camera, content replacement and eviction. Build, lint, API extraction, docs and all 1,785 frontend tests passed. Nine full-stack suites passed 104 tests per runtime with two existing skips. The final frontend also matched the stored `ada2b423147` master reference for 68 image cases, 6,947 sampled feature hits and selected tile IDs across the original four read views.

## 46. Batch variable-length dynamic line strings

Compared with `24323307cc7`, pack compatible absolute-position line strings with different vertex and triangle counts into the same 32-member groups as straight segments. Remap the current, previous and next vertex indices using cumulative offsets, leaving the joint parameters and position bytes intact. Use the renderer's normal texture dimensions. Cap retained vertex and tessellation data at 2 KiB per member (64 KiB per group), excluding object metadata. Keep the existing fallback for larger inputs, relative-to-center graphics, quantized vertices and unsupported styles.

On a writable `test_ec_4003.bim` copy, create 128 bent lines with 9–12 points each. Two opposite-order pairs per runtime measured nine timed groups of eight requested redraws plus a synchronized image read per state and run. Ordinary WebGL submissions fell from 131 to 7, and highlighted submissions from 261 to 13. Ordinary reported GPU bytes fell from 102,400 to 101,408. This does not measure the CPU backup or transient uploads.

| Runtime | Ordinary redraw (ms) | All highlighted (ms) | Save to complete frame (ms) |
| --- | ---: | ---: | ---: |
| Chromium | 3.00 → 1.31 | 10.75 → 5.96 | 42.75 → 40.30 |
| Electron | 1.13 → 0.84 | 1.68 → 1.08 | 29.15 → 28.85 |

Save times are medians over 14 translations per version. Narrow views with split groups used 49 draws in both versions and showed no consistent gain. The relative-to-center `planprojection.bim` Chromium control stayed at 131 ordinary draws. Paired color and pick signatures matched in 13 states, including rotations, tilt, alpha overrides, exclusions, partial zoom and replacement. The mixed segment and line-string test failed on the baseline with 34 draws. It verifies source tile attribution with more than 255 merged vertices, a second viewport, a move and deletion. Builds, lint, API extraction, 48 focused frontend tests and 61 full-stack tests per runtime passed, with one existing skip per runtime and existing full-stack lint warnings.

## 47. Reuse sibling visibility in perspective and mixed-detail views

Compared with `3c5a32b71a9`, extend the earlier leaf-only path to perspective views and groups containing both leaves and refinable siblings. Cache points inside each tile region and content range as one enclosing box. Both projection types have convex frusta. Only if the transformed box is entirely inside the current frustum can the renderer skip the individual culling tests. It still evaluates screen-space error for each non-leaf, descends into children where necessary, and uses ordinary traversal for missing graphics, clips, bounded selections and editing. Content replacement invalidates the bounds. Discard an unsuccessful group hint when the selection shrinks across a boundary.

Use a writable `test_ec_4003.bim` copy with 1,000 segments in a 10 × 10 × 10 grid, a 768 × 768 view and a subdivided static tree with 250 initially selected tiles. Alternate the previous and new traversal in the same loaded page. Compare six pan positions per case, 15 timed selection groups per position, then 48 groups of eight pans with one image read per group. Median times below are CPU selection in µs, CPU frame submission in ms and synchronized frame in ms. The mixed case selected from depths 1, 2 and 3.

| Runtime and view | Visibility tests | Selection | Submission | Synchronized frame |
| --- | ---: | ---: | ---: | ---: |
| Chromium, perspective | 289 → 193 | 203.85 → 146.15 | 0.625 → 0.562 | 5.294 → 5.319 |
| Electron, perspective | 289 → 193 | 211.54 → 150.00 | 0.550 → 0.488 | 2.338 → 2.331 |
| Chromium, mixed | 209 → 185 | 142.86 → 132.10 | 0.450 → 0.425 | 3.925 → 3.931 |
| Electron, mixed | 209 → 185 | 148.78 → 135.00 | 0.400 → 0.375 | 2.081 → 2.081 |

Tight boundary views stayed at 97 tests and cost about 1.7 µs more per selection. Orthographic selection was 78 → 80 µs in Chromium and 80 → 80 µs in Electron. The gain is in CPU selection, not overall frame rate. Earlier alternating trials showed inconsistent Electron p95 increases. With the final traversal and balanced execution order, perspective synchronized p95 was 5.663 → 5.525 ms in Chromium and 2.838 → 2.775 ms in Electron. Ordered selected IDs, ready IDs, missing requests, image hashes and picked sets matched in all 48 runtime/view/position checks.

The test failed before implementation and now exercises a tapered frustum, mixed refinement, a detail threshold change, clipping, content replacement and eviction. Build, lint, API extraction and all 1,785 frontend tests passed. Nine full-stack suites passed 104 tests per runtime with two existing skips. A separate comparison with the stored `ada2b423147` master reference matched 68 image cases, 6,947 sampled feature hits and selected tile IDs on four read views.

## 48. Share storage for plain dynamic meshes

Compared with `6ff29dfec47`, use the existing bounded 32-member groups for solid, uniformly colored lit or unlit surfaces with unquantized positions and matching lighting, fill and planarity. Keep the 2 KiB per-member input limit. Exclude textures, material overrides in the mesh, edges, modifiers, auxiliary channels, animation and relative-to-center geometry. Remap triangle indexes and feature IDs without changing positions or normals.

A tilted 5-pixel Electron pick changed depth by one encoded step when some members were excluded. Mixed feature overrides can select a different shader for the other members. Split such mesh groups instead. This exposed a second problem: a batch created during an excluded pick could stay hidden. Refresh the all-hidden flag along with the exclusion bits. The new exclusion test failed before that fix.

Two opposite-order pairs per runtime used a grid of 128 solid boxes on a writable `test_ec_4003.bim` copy. Ordinary draws fell from 131 to 7. Median synchronized redraw fell from 6.64 to 4.23 ms on Chromium and 1.25 to 0.88 ms on Electron (nine groups of eight redraws and one image read per run). Save-to-frame medians over 16 moves each were 38.8 → 36.65 ms and 28.9 → 31.0 ms respectively. No consistent save gain. Some groups stayed split after exclusions and partial views. Reported graphics bytes did not increase for ordinary draws; the CPU backup is separate.

Color and pick signatures matched across 13 states per pair, including tilting, exclusions, 1/5/16-pixel apertures, highlighting, partial views and a subsequent edit. The full-stack test now checks lines and boxes, a second viewport, exclusions, moves and deletion. Builds, lint, API extraction, 33 focused frontend tests and 86 full-stack tests per runtime passed, with two existing skips per runtime and existing full-stack lint warnings.

## 49. Share exact relative-to-center transforms

Compared with `45dbfcec55c`, keep each original relative-to-center translation and local coordinate system. Group otherwise compatible members only when their branch origins and matrices are exactly equal. Wrap the shared draw in that same transform. Never rebase different centers, change the precision threshold or combine a relative branch with an absolute one. This is deliberately narrower than the imprecise instancing trial in section 40.

On `planprojection.bim`, 128 lines of differing slopes through one center used 7 draws instead of 131, and 13 instead of 261 when highlighted. Two opposite-order pairs per runtime gave median ordinary redraw of 3.35 → 1.19 ms in Chromium and 1.38 → 0.88 ms in Electron. Reported graphics bytes were 15,360 → 14,368, excluding CPU backup. Median save-to-frame was 35.45 → 32.90 ms in Chromium and 28.45 → 30.35 ms in Electron. A 128-distinct-center control stayed at 131 draws; it has no batching benefit and eligible members can still retain CPU copies. Color and pick signatures matched across 13 states per pair, including tilting and rotation. A final early placement check avoids constructing a candidate list when adjacent placements differ.

The permanent relative-coordinate test forces this path on the georeferenced fixture and checks exclusions, another viewport, movement and deletion. Builds, lint, API extraction, 33 focused frontend tests and 63 full-stack tests in each runtime passed, with one existing skip per runtime and existing full-stack lint warnings.

## 50. Update one member of a shared GPU batch

Compared with `5a380685451`, temporarily omit the old triangle interval when replacing a member of an absolute-position group. Skip its feature in tile queries too. For an interior slot, draw the prefix and suffix separately until the replacement arrives. Keep the shared buffers when the tile ID, model, feature, style, vertex count, tessellation and index arrays match. Update only the member's columns of a one-row vertex texture, retaining its feature index and refreshing bounds. A second pending member, new topology, different placement, partial group or unsupported texture layout takes the ordinary split path. This avoids recreating unaffected siblings, not the initial decode and upload of the changed element itself.

In Chromium and Electron on a writable `test_ec_4003.bim` copy, move one of 128 members at a time and hold each response while checking the intermediate scene. Eight alternating moves included first, middle and last slots and a second group. For the first move, `bufferData` calls fell from 96 to 3 for lines and from 32 to 1 for boxes. The single `texSubImage2D` patch was 40 bytes for a segment, 180–240 for bent lines and 640 for a box. `drawArrays` calls after the first replacement fell from 36 to 5. Counts are workload-specific and are not frame times.

All 102 before/after state pairs matched in image and pick signatures across the three geometry types and both runtimes. Screen picks and tile queries excluded the pending ID and retained all other IDs. The permanent tests hold a replacement, check both feature paths and verify a nonzero texture offset. Builds, lint, API extraction, 46 focused frontend tests and 87 full-stack tests per runtime passed with two existing skips per runtime and existing full-stack lint warnings.

## 51. Profile dense read views and skip unused composite inputs

Compared with `d1f4626d2ca`, use the same `CompositeFlags` that select the composite shader to decide whether to clear and draw its translucency and highlight inputs. Previously, a highlight-only frame cleared the full order-independent transparency buffers even with no translucent geometry. A transparency-only frame cleared the unused highlight buffer. Restore color writes before a highlight clear if the transparency pass was skipped. The composite itself, ambient occlusion, translucent layers and pick path remain unchanged.

Reopen a seeded copy of `test_ec_4003.bim` read-only. Use 1,000 line segments on a 10 × 10 × 10 grid, a top view, tile size modifier 0.06, small tiles and unexpanded project extents. Warm all 250 selected tiles. Compare ordinary redraw, scene rebuild and a diagnostic center scissor covering 1/16 of the area. Rotate order over 21 timed groups of eight frames per launch after three warmups. Synchronize with a single-pixel read; measure CPU submission before that read. Run separate per-pass GL timers for attribution. Do not add instrumented pass times to the whole-frame query: query boundaries perturb the driver. Scissoring was only a diagnostic, not a reduction in shipped rendering quality.

Electron on Apple M4 Max, ANGLE Metal, 1,536 × 1,536 device pixels. Two opposite-order pairs; 42 group samples per version. GPU timing uses `EXT_disjoint_timer_query_webgl2`, checks availability and discards disjoint results. Times in ms per redraw:

| State | Draws | CPU submission median | Synchronized median | GPU median | GPU p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ordinary | 252 → 252 | 0.319 → 0.325 | 1.062 → 1.050 | 0.858 → 0.825 | 0.927 → 0.943 |
| 860 visible IDs highlighted | 504 → 503 | 0.612 → 0.613 | 2.050 → 1.763 | 2.297 → 1.718 | 2.325 → 1.754 |

The original highlight frame spent a median 0.51 ms in the empty translucent pass. Afterward its measured composite, clear opaque and end-paint operations were 0.58, 0.47 and 0.86 ms respectively. Center scissoring cut whole GPU time from 1.72 to 0.21 ms without reducing submissions, pointing to pixel and attachment costs rather than just draw count. Chromium used SwiftShader at 768 × 768 with no GPU timer. Its synchronized highlighted redraw was 20.95 → 20.09 ms in one pair; do not compare the runtimes as equivalent GPUs.

Image hashes matched in normal and highlighted states. Selected tile IDs and all 860 visible IDs survived the probe. The new alternating highlight/transparency test failed before the change. All 1,787 frontend tests, builds, lint and API extraction passed. Nine full-stack suites passed 106 tests per runtime with two existing skips. The four original read views matched the stored master reference for all 68 image cases, 6,947 sampled hits and selected tile IDs.

## 52. Budget static RPC refills against cache and decode work

Compared with `ba55185f0f9`, each completed first-wave primary RPC can replace one slot in the same prioritized frame. Count both static channels from dispatch through completion or failure, including time in the decoder. Do not refill an RPC while cache work is pending or the combined outstanding count reaches the RPC limit. Keep the current selection checks, reserve unfinished speculative decodes across frames and do not chain another wave. This is an admission rule for extra requests, not a hard memory limit or a throttle on the ordinary scheduler. Cache misses still fall back on the next frame.

The first trial also throttled cache hits and slowed the mixed Chromium fixture from 49.6 to 65.9 ms. Keep the existing cache-hit wave and give it priority. Two opposite-order pairs per runtime used 12 timed loads per case and version on temporary BIM copies. The 64-model view used one short segment per model except every fourth model used a 96-point line string. Direct RPC means local generation and delivery. Fast replay supplies previously captured iMdl bytes on the RPC channel after a 2 ms delay, then uses the real decoder. Times are ms to a frame with all 64 tiles ready.

| Workload | Chromium `planprojection.bim` median / p95 | Electron `test_ec_4003.bim` median / p95 |
| --- | ---: | ---: |
| Direct RPC | 106.7 / 121.8 → 97.1 / 115.5 | 86.3 / 88.2 → 86.2 / 88.0 |
| Fast replay | 82.8 / 86.4 → 49.9 / 57.2 | 45.1 / 47.0 → 34.8 / 36.8 |
| Fast replay, zoom away and back | 116.1 / 121.6 → 82.6 / 92.2 | 112.0 / 114.4 → 103.1 / 110.7 |
| Mixed cache and RPC replay | 50.0 / 52.4 → 49.8 / 62.1 | 36.4 / 38.4 → 35.2 / 44.0 |

No speculative RPCs ran in the mixed, cache-miss, four-tile or 25 ms delayed-decode controls. Their timings varied; the mixed p95 increases above should be monitored. Fast replay peaked at 14 concurrent decodes and 49.7 KiB of in-flight input on Chromium and one decode and 8.3 KiB on Electron, unchanged in both. With delayed direct RPC decoding the peak was 28 in both versions and runtimes. No dispatch was observed during the invalidated camera interval. This is not a remote storage or total memory measurement.

The primary RPC refill test failed on the baseline. Tests also cover cache contention and failed decode release. All 1,791 frontend tests, builds, lint, docs and API extraction passed. Nine full-stack suites passed 106 tests per runtime with two existing skips. The final frontend matched the stored master reference on 68 image cases, 6,947 sampled hits and selected tile IDs.

## 53. Keep edits visible through tile replacement

`9657cd78735` waits for geometry notifications before measuring scene completion. `5a7c171a1ff`, `b77ed33c4ff`, `dab533669d0` and `75bbb7ee7f3` reuse dynamic selections, patch compatible translations, group up to 64 element requests per IPC call and avoid throwaway per-element GPU uploads. `4312ccb81e3` fixed missing child requests on repeated tree references, duplicate levels of detail after batch compaction and unresolved requests on connection close. A pick for features followed by a contained pick for all data now needs only one additional GPU read, for depth and order.

The follow-up was not uniformly faster. On the 4,096-element geolocated Electron fixture, median total move time at `7301027b0eb` versus `4312ccb81e3` was 40.25 → 36.25 ms for one element, 86.40 → 88.35 ms for 256 and 618.40 → 606.65 ms for 4,096. These compare six measured iterations with twelve, excluding the first two of each eight-iteration run. Both final runs verified all 4,096 elements and 25 picks. Post-edit CPU p95 rose from 0.71 ms to 1.11 and 1.00 ms despite steady throughput near 120 FPS.

A separate scope-exit replay exposed a rollback that post-settle picks missed. With 100 original shapes, 30 additions and 80 moves, the additions disappeared and the old positions returned while replacement tiles loaded. `1f0da984b25` retains the dynamic graphics and visibility mask with the previous tree, without requesting old content. It also refreshes WebGL overrides when the branch appearance provider changes. Two Electron replays retained the edits across 24 sampled frames each. These were line outlines, not the original solid cubes.

## 54. Reduce scene work across many models

A live browser trace counted 25,265 translated box tests in one scene rebuild. `a7b5c1602d7` tests the furthest corner along each frustum plane normal, shares projection work within a scene and tracks missing tiles per draw. Keep the general test for non-translation transforms, clipping and custom culling. `cbc84358e46` submits prioritized surface and pick variants during idle time where parallel shader compilation is available. `5ca89b52820` releases the float transparency attachments when transparency is disabled and ambient occlusion no longer needs them.

In a local ITDP comparison at 2560×1287, device pixel ratio (DPR) 1, `1f0da984b25` versus `5ca89b52820`, the primary-tree path had 2,154 references and 4,057 versus 4,060 primitives. Dense pan scene creation fell from 13.53 to 6.36 ms mean and 23.50 to 13.71 ms p95. Pan rose from 15.38 to 23.46 FPS. Both runs hit 35/35 grid positions. Both were streaming; this was one pair. The original two-second first-scroll freeze did not reproduce in the control. A separate opaque draw stalled for about six seconds without any shader links. Do not attribute all stalls to compilation.

The mesh-export route used only five references. Its dense translucent pass still averaged 111 ms in the candidate run. The two mesh runs loaded different amounts of geometry, so they do not establish a GPU speedup. Do not compare that route with the primary-tree results above.

## 55. Defer indexed edge uploads

Verify the executing SDK, not just the package manifest. A stale Vite cache served 5.16.1 and allocated about 1.77 GB of repeated edge indices on the selected mesh tiles. The branch already derives sequential indices from vertex IDs (§21). Exclude the stale build from the following comparison.

`59becfa1865` honors explicit `omitEdges` in both iMdl parsing paths. `7c0ee98c000` defers edge-table texture uploads until an edge draw needs them. The tile eviction budget reserves the future allocation, while GPU statistics count only uploaded textures. Hiding edges again does not unload an already uploaded table.

On the same settled mesh export, `5ca89b52820` versus `7c0ee98c000` held 483 selected tiles, 85 ready tiles and 9,024 primitives constant. At DPR 2, estimated GPU allocation fell from 5,463 to 4,668 MB, including 794 → 0 MB of edge tables. At DPR 1 it fell from 4,988 to 4,194 MB, but reported JS heap use rose from 308 to 1,101 MB. This moves storage to the CPU until first use; it does not save the same amount of total memory. Lowering DPR separately cut framebuffer attachments from 633 to 158 MB.

A 1 GiB eviction target alone freed only about 5 MB. With the same target and a 4× tile-size modifier, selection fell to 134 tiles and allocation to 1,896 MB. The center pick matched but 0.312% of pixels changed. Keep that trade-off explicit; it is not an SDK default.

## 56. Test Track A in Electron DTA

`982afdbef4d` adds internal, opt-in viewport and WebGL trials. `07fe0e4199e` adds the [DTA runner and controls](../../test-apps/display-test-app/WEBMCP.md#rendering-experiments). The comparisons below switch individual settings on the same build, not against master. See the [benchmark table](../../test-apps/display-test-app/BENCHMARKS.md#5-track-a-rendering-experiments) for both pass orders, sampling windows and units.

- **Continue testing motion LOD.** Orbit throughput rose from about 95 to 122 FPS. Lowering resolution as well did not beat LOD alone. Full detail returned after motion stopped.
- **Keep selection and eviction separate.** A 64 MiB viewport target reduced selected and ready tile bytes from 142.1 to 31.7 MB. Total allocation rose from 324.4 to 356.2 MB with cached fine tiles. With a separate 64 MiB eviction target, it fell to 247.4 MB, but restoring detail after motion required 64 requests.
- **Reject the replay depth prepass as a default.** It repeats the color shaders with color writes disabled. Opaque GPU time roughly doubled and steady throughput fell from 92–93 to 49 FPS. Combining it with queries did not recover the loss.
- **Limit temporal occlusion to experiments.** On stationary, deliberately obstructed layers, steady throughput reached about 120 FPS. No draws were culled on `JoesHouse.bim`. The result does not establish safe reuse across moving or mutable scenes.
- **Test native transparency clears on more drivers.** Clearing both attachments directly reduced median translucent-pass time in both stress runs. Overall FPS did not consistently improve.
- **Keep asynchronous picks optional.** Median submission took 0.9–1.2 ms instead of blocking for about 14 ms, but the result arrived after 16.2–16.3 ms. Keep synchronous click and snap behavior unchanged.

Across five runs, 75 paired picks agreed (70 hits, five misses). All 46 full-detail captures matched their respective controls byte for byte; the four explicit budget captures differed. The generated fixture and `JoesHouse.bim` do not reproduce the industrial mesh export. The clean build, API extraction, frontend and DTA lint, 1,837 frontend tests, 19 WebMCP tests and Rush change verification passed at this checkpoint.

## 57. Process bulk edits without shifting sorted arrays

Compared `7c4886da5a9` with `c1538ccd34f` in headless Chromium. The largest **frontend notification** workload improved 123×. This is not a 123× improvement in interactive editing. The [matched Electron runs](../../test-apps/display-test-app/BENCHMARKS.md#7-editing-latency-and-transport) showed no consistent reduction in total time for 1–256 translations.

### Decisions

- `662a4912651`: index dynamic tiles by ID. Append new children, sort only after out-of-order additions and compact once per transaction. Preserve the live child array and test object identity when a deleted ID is reinserted. Removing 100,000 ascending IDs from an edited root took 3,208 → 16.45 ms (six measured batches). This trades an extra map entry per tile for fewer array shifts.
- `b6411f51920`: keep the latest geometry change per ID in a map. Sort on iteration to preserve string order. In a scope without a tree, editing 100,000 older IDs after inserting 100,000 newer ones took 3,693 → 31.6 ms. Reading the 200,000 accumulated changes cost **1.9 → 4.4 ms**. Prefer this trade for frequent writes and infrequent reads.
- `c1538ccd34f`: cancel abandoned graphics by the ID sent to the backend, not by a reusable tile name. A test held 14 dispatches across a second geometry notification. The IPC spy received exactly the 13 superseded IDs, not the temporarily unselected request or the replacement. Late responses did not detach the replacement. This verifies cancellation arguments, not native worker time saved.

### Combined scope and tile-tree benchmark

Median milliseconds for three notifications and one complete ordered read. One warmup per size, then four measured runs (three at 200,000). Each run created a fresh editing scope and an `IModelTileTree` using the `BriefcaseConnection.test.ts` graphical editing fixture. No viewport, backend writes, transport, decoding of graphics or GPU work. The unfavorable ID order models editing older elements after inserting new ones; do not extrapolate to arbitrary edit sequences.

| IDs per notification | Before | After | Speedup |
| ---: | ---: | ---: | ---: |
| 256 | 1.6 | 1.4 | 1.1× |
| 10,000 | 50.5 | 25.2 | 2.0× |
| 50,000 | 5,016.75 | 140.55 | 35.7× |
| 100,000 | 17,086.4 | 280.4 | 60.9× |
| 200,000 | 83,863.2 | 679.1 | 123.5× |

Checks at `c1538ccd34f`: targeted builds and lint passed for common, frontend and DTA. The full common suite (429), full Chromium frontend suite (1,840), WebMCP tests (20) and Rush change verification passed. No native code or RPC signatures changed.

To repeat, use the `graphical editing notifications` suite helpers in `src/test/BriefcaseConnection.test.ts`. Build both ID sets before timing. Run this body for each `n` and sample, allowing at least 120 seconds per large control sample. Exclude setup, assertions and teardown. At 200,000, all three control samples were 77.2–85.6 s and all three candidate samples were 655–682 ms.

```ts
const props = (start: number) => ({
  ids: CompressedId64Set.compressIds(Array.from({ length: n }, (_, i) => `0x${(start + i).toString(16)}`)),
  ranges: Array(n).fill(range),
});
const id = "0x10";
const first = { id, guid: Guid.createValue(), range, inserted: props(0x200000) };
const second = { id, guid: Guid.createValue(), range, updated: props(0x100000) };
const last = { id, guid: Guid.createValue(), range, deleted: second.updated.ids };
const scope = await connection.enterEditingScope();
using tree = createTree(id);
const start = performance.now();
scope.notifyGeometryChanged([first]);
scope.notifyGeometryChanged([second]);
scope.notifyGeometryChanged([last]);
const count = Array.from(scope.getGeometryChangesForModel(id)!).length;
const elapsedMs = performance.now() - start;
expect(count).toBe(2 * n);
const branch = tree.rootTile.children![1] as DynamicIModelTile;
expect(branch.dynamicElements).toHaveLength(n);
expect(branch.dynamicElements[0]).toBe("0x200000");
await scope.exit();
```

## 58. Avoid rebuilding the edit selection index during camera motion

[Explicit scene waits](../../test-apps/display-test-app/BENCHMARKS.md#8-dispatch-and-draw-during-explicit-scene-waits) improved edit completion in `5f1d2897df4`. This comparison starts there and measures camera motion **after** the edit. Each viewing-space change discards the previous selection. Keep a flat copy of the new graphics in draw order, excluding entries from other branches. Pay for the element map only when an edit, deletion or eviction needs it. This shifts one index build to the first incremental change after navigation. The cache must not retain the caller's reusable output array.

Headless Chromium, `DynamicIModelTile.test.ts` fake root, ready graphics, no GPU draws. Set `n` unit boxes two metres apart along X, pixel size 0.1 m, identity transform. Replace the viewing-space and matching world-to-view map each selection for motion; alternate frusta covering opposite halves for partial visibility. Keep the same view for stationary selections. Check the selected count and zero missing requests. Median / p95 ms per selection over 32 samples after eight warmups, six selections per sample at 10k and two at 50k:

| Elements | Full motion before → after | Half visible before → after | Stationary before → after |
| ---: | ---: | ---: | ---: |
| 10,000 | 0.350 / 0.408 → 0.167 / 0.183 | 0.267 / 0.291 → 0.200 / 0.250 | 0.058 / 0.067 → 0.050 / 0.067 |
| 50,000 | 2.525 / 3.245 → 0.900 / 0.995 | 1.700 / 1.823 → 0.950 / 1.095 | 0.250 / 0.300 → 0.250 / 0.300 |

Reject a shared `for…of` over array and map iterators: stationary 50k cost doubled to 0.50 ms. `forEach` retained the stationary median. Tests cover reusing the output array, losing a selected tile to eviction, and deleting it from two viewport caches.

Electron DTA ABBA, [section 7 `test_ec_4003` fixture](../../test-apps/display-test-app/BENCHMARKS.md#repeat-the-workload), 5,000 squares at 0.45 m spacing and 0.18 m size. Warm up with one 90-step `camera_orbit`, then measure another at one frame per step. Mean scene time was 2.833 and 2.859 ms before, 2.732 and 2.667 ms after. Wall median stayed 8.2 ms; wall p95 rose slightly from 8.96–9.06 to 9.11–9.26 ms. No tile requests completed during the measured orbits. Four subsequent 256-element moves per launch passed frame checks; all 500 sampled final picks per launch matched. Keep this for lower selection CPU cost, not as an FPS improvement.

## 59. Classify transform previews once per model run

Compared with `74f59a22080`. `TransformGraphicsProvider.addGraphics` runs during drag dynamics. A 2D view or a 3D style with no plan projections needs no per-element overlay checks. Otherwise reuse the previous model's classification within the current call only. Preserve graphic order within each branch, overlay-first submission, invalid-ID handling and style changes between frames. Cleanup sends the pending request IDs once and skips IPC when empty.

Node 24.11.1 median / p95 ms for **building preview branches**, not drawing or fetching graphics. Use the compiled editor frontend, real `DisplayStyle3dSettings`, an identity transform and a dynamics context that returns each branch's entries. Populate `data` with distinct mock graphics and model `0x10000000456`, alternating with `0x10000000123` for mixed workloads. Only the former has an overlay when enabled. Check both branch lengths. At 10,000 entries use 12 calls per sample; at 50,000 use four. Discard ten warmups, then measure 40 samples.

| 50,000 graphics | Before | After |
| --- | ---: | ---: |
| 3D, no projections | 1.264 / 1.417 | 0.433 / 0.601 |
| One overlay model | 1.289 / 1.434 | 0.441 / 0.595 |
| Alternating ordinary and overlay | 1.292 / 1.464 | 1.096 / 1.282 |
| Alternating, no projections | 1.256 / 1.421 | 0.421 / 0.558 |
| 2D | 1.120 / 1.268 | 0.422 / 0.549 |

At 10,000 graphics the no-projection median fell from 0.250 to 0.080 ms. The first trial validated every changed ID before checking for an overlay and regressed the 50,000 alternating case to 1.508 ms. Check for the overlay first, then validate the ID before using it. Do not parallelize arbitrary `ModifyElementTool` acceptance callbacks: subclasses can depend on sequential evaluation. Run `rushx build`, `rushx test` and `rushx lint` in `editor/frontend`.
