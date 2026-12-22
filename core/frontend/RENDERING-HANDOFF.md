# Frontend rendering and authoring handoff

**Checkpoint:** `perf/frontend-rendering-reduction` through `07fe0e4199e`. `7c0ee98c000` is the pre-trial baseline. `982afdbef4d` adds opt-in core rendering experiments; `07fe0e4199e` adds the Electron Display Test App (DTA) runner. Use `git status -sb` and `git log -3 --oneline` to check the current checkout. No `imodel-native` or WebGPU changes are needed to run these trials.

## Reproduce Track A

From the repository root, after the usual Rush setup:

```bash
rush build -t display-test-app
cd test-apps/display-test-app
node scripts/render-experiments.mjs --stress
node scripts/render-experiments.mjs --stress --reverse
IMJS_GPU_MEMORY_LIMIT=67108864 node scripts/render-experiments.mjs --stress
node scripts/render-experiments.mjs --house
```

Each run prints a temporary directory containing `results.json`, PNG captures, the BIM and `electron.log`. Keep the reports with the tested commit, viewport size, DPR and driver. The [runner guide](../../test-apps/display-test-app/WEBMCP.md#rendering-experiments) describes the flags. The [DTA benchmark ledger](../../test-apps/display-test-app/BENCHMARKS.md#5-track-a-rendering-experiments) gives the controls and expected checks, not fixed performance thresholds.

## Next client validation

1. **Start with motion LOD alone.** Repeat on a dense production export with a matching iModel and a DTA-accessible `IMJS_FRONTEND_TILES_URL_TEMPLATE`. Confirm that the export loaded rather than falling back to primary trees. The lab fixture has 64 models at most. It does not reproduce the earlier industrial view.
2. **Measure recovery.** Capture frames during motion, after the 250 ms idle interval and after tiles settle. Check selection IDs, precision, refill traffic and image parity. A matching settled PNG cannot rule out an intermediate flash. Hold the cache limit constant within each pair.
3. **Test one WebGL change at a time.** Start with the native OIT clear. Keep the replay depth prepass off. Treat temporal occlusion as a stationary-scene prototype and async picks as snapshots. See [Track A decisions](./RENDERING-RESEARCH.md#track-a-decisions) for the remaining checks.

The [rendering ledger](./RENDERING-LEDGER.md#53-keep-edits-visible-through-tile-replacement) also covers editing-scope rollback, many-model navigation and deferred edge uploads. Do not compare mesh exports, primary tiles and synthetic scenes as though they were the same workload.

## Client-only authoring

Keep the backend and native binary fixed. Start with the [combined DTA comparison](../../test-apps/display-test-app/BENCHMARKS.md#combined-client-check-and-failure-cleanup) and [selection and preview decisions](./RENDERING-LEDGER.md#58-avoid-rebuilding-the-edit-selection-index-during-camera-motion). The frame improvement applies to explicit `waitForSceneCompletion` calls. Orbit CPU time fell, but the display cadence did not change.

### Integrated client check at `f91ea5df41f`

The six follow-ups to `b7e110decf7` cover [ordinary render observation](../../test-apps/display-test-app/BENCHMARKS.md#9-observe-ordinary-edit-frames), [viewport readiness](./benchmarks/ViewportReadiness.md), [partial previews](../../editor/frontend/PREVIEW-BENCHMARKS.md), [long sessions](./benchmarks/LongSessionEdits.md), [returning HTTP tiles](./benchmarks/ReturningCloudTiles.md) and [partial batches](./benchmarks/PartialBatches.md). No backend or native changes. Each comparison isolates a different workload; do not multiply the speedups.

Repeat the §9 alternating translations in production Electron with and without `waitForScene`, always with `verifyFrame: true`. Two fresh launches per model and mode, 12 moves per size per launch. All 288 sampled frames passed, all moved origins matched and all 2,048 final picks succeeded. Values below are save-to-frame median / p95 ms, 24 samples per cell. The columns compare **different scheduling modes of the same build**, not a before/after optimization.

| Fixture | IDs | Ordinary frames | Explicit wait |
| --- | ---: | ---: | ---: |
| test_ec_4003 | 1 | 10.30 / 10.90 | 3.60 / 5.18 |
| test_ec_4003 | 16 | 9.00 / 11.74 | 4.90 / 6.00 |
| test_ec_4003 | 256 | 24.15 / 35.55 | 18.55 / 22.17 |
| planprojection | 1 | 9.35 / 10.67 | 3.65 / 5.57 |
| planprojection | 16 | 11.55 / 14.74 | 5.05 / 6.87 |
| planprojection | 256 | 25.90 / 35.07 | 19.30 / 27.11 |

The §58 orbit control used the pre-B client with the observation tool, 5,000 seeded elements, one warmup orbit and one measured 90-step orbit. ABBA: scene CPU means 2.951, 2.821, 2.751, 2.751 ms; wall medians 8.2, 8.2, 8.2, 8.3 ms. The ranges overlap. No FPS gain claimed. All four launches passed the follow-up edits and 500 final picks each.

Validation: `rush build --to display-test-app`, the affected package lints, `rush change --verify`, 1,856 Chromium tests (`rushx test --maxWorkers=2`), 20 WebMCP tests and four editor tests passed. The DTA browser bundle emitted dependency warnings. No hardware GPU timer or WAN benchmark was available.

Next compare natural frames during continuous pointer motion on two linked production views. The isolated two-view experiment used controlled background work, not a live multi-user session. Keep normal frame pacing, shared request limits and sequential custom tool callbacks.

## Native authoring: establish a matched baseline

**Goal:** Reduce time from save to the frame containing every edited element. Preserve progressive display, precision, picking, cancellation, undo and durability. The [native research notes](./RENDERING-RESEARCH.md#native-authoring-without-webgpu) and [authoring measurements](./RENDERING-LEDGER.md#31-dynamic-tiles-for-authoring) are a separate workstream.

- [x] Verified byte-identical native 5.17.31 binaries in `7c4886da5a9` and `c1538ccd34f` after `rush install` and targeted builds.
- [x] Replayed 1, 16 and 256 translations on both [disposable Electron fixtures](../../test-apps/display-test-app/BENCHMARKS.md#7-editing-latency-and-transport). Checked moved origins, sampled frames and all final picks. The [123× large-batch improvement](./RENDERING-LEDGER.md#57-process-bulk-edits-without-shifting-sorted-arrays) is frontend notification processing, not save latency.
- [ ] Measure first visible and first fully correct frames separately. The current probe waits for scene completion before checking a sample. Recheck the `planprojection` p95 slowdown with per-stage timings and moves wider than the pick aperture.
- [ ] In `imodel-native` (`bc175d0861`), instrument `TxnManager::OnGeometricModelChanges` and `GeometricModel::UpdateElementRange`. Count range queries and exact indexed-box matches before changing behavior. Separate save, worker wait, generation, encoding, delivery and rendering. Do not sum overlapping timings.

At `1e0d014f2ca`, 160 timed 256-line moves gave complete-frame medians of 39–42 ms in Electron and 71–76 ms in localhost Chromium. Save calls alone took 15–18 ms versus the 3.44 ms target. These are historical controls, not native-only costs.

### Choose the next native change from the measurements

1. **Repeated range writes:** If frequent and costly, skip only identical index mutations under lock. Keep full-precision notification ranges. Test 2D/3D, invalid bounds, undo/redo and external changes.
2. **Rapid edits:** `c1538ccd34f` verifies the IPC cancellation list for 14 held dispatches across a second edit. Measure whether the native workers stop superseded generation before encoding. Retain stale-response checks.
3. **Delivery or worker overhead:** Measure `requestElementGraphicsBatch` (`dab533669d0`) against individual RPCs. Check whether waiting for the slowest item delays the first visible edit. Try progressive groups before changing `imodel-native-internal` (`4e6b2735`, `Visualization.cpp`, `TileGraphics.cpp`). Preserve individual results, priorities, cancellation and fallback.
4. **Generation dominates:** Investigate revision-verified translation reuse. Regenerate whenever geometry, dependencies, clipping, style, tolerance or coordinate precision may differ.

Record paired results and regressions in the ledger. Keep changes local unless asked to push.
