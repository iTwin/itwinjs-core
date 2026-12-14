# Dynamic tile authoring: next steps without WebGPU

**Goal:** Reduce time from save to the frame containing every edited element. Preserve progressive display, precision, picking, cancellation, undo and durability. Keep WebGL2. WebGPU is a separate experiment, not a prerequisite.

**Checkpoint:** `itwinjs-core` branch `perf/frontend-rendering-reduction`, pushed through `63dbf9e0843`. The research update and this handoff are local. No native changes or WebGPU benchmarks yet. Start with `git status -sb` in each checkout. See `core/frontend/RENDERING-RESEARCH.md` (Native authoring without WebGPU) and `core/frontend/RENDERING-LEDGER.md` §31.

## First session: establish a matched baseline

- [ ] Verify the loaded native binary. `core/backend` requested 5.17.31; the installed package reported 5.17.11. Record exact builds and hold the binary constant across frontend comparisons.
- [ ] Replay 1, 16 and 256 translations on writable copies of `planprojection.bim` and `test_ec_4003.bim`. Look for `authoring-tiles-cs10wt/draw/` in temporary storage; use §31 if unavailable. Measure first visible and complete frame median/p95 separately. Verify all edited IDs plus the seed.
- [ ] In `imodel-native` (`bc175d0861`), instrument `TxnManager::OnGeometricModelChanges` and `GeometricModel::UpdateElementRange`. Count range queries and exact indexed-box matches before changing behavior. Separate save, worker wait, generation, encoding, delivery and rendering. Do not sum overlapping timings.

At `1e0d014f2ca`, 160 timed 256-line moves gave complete-frame medians of 39–42 ms in Electron and 71–76 ms in localhost Chromium. Save calls alone took 15–18 ms versus the 3.44 ms target. These are historical controls, not native-only costs.

## Choose the next change from the measurements

1. **Repeated range writes:** If frequent and costly, skip only identical index mutations under lock. Keep full-precision notification ranges. Test 2D/3D, invalid bounds, undo/redo and external changes.
2. **Rapid edits:** Trace `DynamicIModelTile.ts` dispatch IDs versus `TileRequestChannels.ts` content IDs. Hold 14 responses across a second save. Verify native cancellation stops only superseded work; retain stale-response checks.
3. **Delivery or worker overhead:** Try progressive backend groups before changing `imodel-native-internal` (`4e6b2735`, `Visualization.cpp`, `TileGraphics.cpp`). Preserve individual results, priorities, cancellation and fallback.
4. **Generation dominates:** Investigate revision-verified translation reuse. Regenerate whenever geometry, dependencies, clipping, style, tolerance or coordinate precision may differ.

Record paired results and regressions in the ledger. Keep changes local unless asked to push.
