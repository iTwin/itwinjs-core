# Frontend rendering decision ledger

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
