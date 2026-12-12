# Frontend rendering decision ledger

## Goal and baseline

Compare with `b659791f1f8` on `perf/frontend-rendering-reduction`. The goals are 50% less production source and 100× faster rendering, with unchanged behavior and no performance regressions. Neither target is a reason to remove functionality or tests.

- Count physical lines (including the last line without a newline) in tracked `core/frontend/src/**/*.ts` outside `src/test`. Baseline: 140,054 lines in 463 files. Target: at most 70,027 lines. Count changes outside the package separately; moving code does not count as a reduction.
- For each iteration, measure against the original baseline, change one path, test behavior and check both small and large workloads. Revise or reject regressions. Record the result and commit significant progress. A hot-path speedup is not a frame speedup.
- Baseline: 80 tests passed in `GltfReader`, `RealityTile`, `RenderDisposable` and `RenderInstances` under headless Chromium. The four-instance glTF case in `RenderInstances.test.ts` took 3.785 ms/frame (median), 3.865 ms/frame (p95). After the first frame, measure 20 `invalidateScene()` / `renderFrame()` pairs per sample with `gl.finish()` at both boundaries. Discard four warm-ups, then sort 21 samples. Check the original pixel colors and feature IDs afterward. This is a small synthetic scene, not a production model or a camera flight.

## 1. Remove the unused glTF prototype

The internal `common/gltf/GltfParser.ts` labels itself incomplete and unused. Repository-wide path and symbol searches found no callers, barrel exports, API report entries or tests. Only this parser imported `GltfModel.ts`. Delete both; keep `GltfSchema.ts`, `GltfReader.ts` and the live rendering path. Unsupported direct imports of the deleted modules would stop working.

Removed 558 lines, leaving 139,496. This reduces source size, not measured runtime or bundle size. `rushx clean`, `rushx build`, 53 glTF reader and instance tests, `rushx lint` and `rushx extract-api` passed in `core/frontend`. No API report changed.
