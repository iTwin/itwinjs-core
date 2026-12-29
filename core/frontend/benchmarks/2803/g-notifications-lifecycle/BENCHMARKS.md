# Benchmarks: `g-notifications-lifecycle`

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Slice:** `g-notifications-lifecycle`
- **Base (`M` = `BASE`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Measured implementation:** `114ff74e9d42`, run `P04` on macOS, Electron 45.7.0 and native 5.17.33.

## Workload & Controls

- **Primary workload:** DTA editing §7 explicit-wait and §9 ordinary-frame 1/16/256-element moves on disposable copies of `test_ec_4003` and `planprojection`, plus multi-model/multi-tree `GraphicalEditingScope.notifyGeometryChanged` dispatch overhead and startup smoke comparison.
- **Correctness checks:** `BriefcaseConnection.test.ts` notification suite, verified moved origins, 256 final picks per launch, undo/redo, and concurrent `BriefcaseConnection.close()` (#10144).
- **Controls:** Same host, display, OS, Node, Electron, native binary hash, 1280×900 window, Track A off, fresh profile and disposable writable fixture per launch, ABBA/BAAB matched against `BASE`.

## Results

Both fixtures exercised 1, 16 and 256 elements. The table reports the 256-element case in milliseconds (median / p95), pooled from individual observations across two matched four-launch blocks with the order reversed in the second. The reference launches are excluded from these timings.

| Fixture | Metric | Control | Candidate | Samples per side |
| --- | --- | ---: | ---: | ---: |
| test_ec_4003 | Explicit wait, total | 186.75 / 240.6 | 185.05 / 203.6 | 80 |
| planprojection | Explicit wait, total | 185.6 / 191.4 | 184.8 / 192.4 | 80 |
| test_ec_4003 | Ordinary save to frame | 165.3 / 177.6 | 165.8 / 231.0 | 64 |
| planprojection | Ordinary save to frame | 163.95 / 170.2 | 164.05 / 170.2 | 64 |

Single-model medians were similar. The higher ordinary-frame p95 on test_ec_4003 came from the first block; the second block's slowest candidate observation was 167.6 ms. These are application observations, not measurements of screen presentation. Neither the edit results nor the startup smoke tests establish a speedup. Multi-model notification cost and long editing sessions remain unmeasured.

All 90 launches, including reference and startup checks, completed without GL errors, JS exceptions, failed tiles or GPU sample warnings. Across the explicit and ordinary edit suites, including reference launches, all 10,240 final pick checks and 10,920 origin checks passed.

## Commit Scope

- **Commit 1:** Index graphical editing deltas once per notification via `@internal` `GeometryChangeEvent` for `IModelTileTree` listeners and `BriefcaseConnection` view invalidation, updating accumulated model metadata once per nonempty model.
- **Commit 2:** Replace `SortedArray` shifting in `GraphicalEditingScope` `ModelChanges` with a `Map<Id64String, ElementGeometryChange>` sorted on iteration so repeated edits of older element IDs avoid $O(N)$ array shifts while preserving string-ID iteration order.

## Limitations

- This slice optimizes frontend notification indexing and scene-invalidation model-ID collection only; backend/native save time, tile request batching, dynamic tile lifecycle, and scope-exit fallback belong to other slices.
- Cross-browser and Windows/Linux verification remain outstanding until CI/coordinator validation.
