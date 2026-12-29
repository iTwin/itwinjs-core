# Benchmarks: `g-notifications-lifecycle`

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Slice:** `g-notifications-lifecycle`
- **Base (`M` = `BASE`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (awaiting coordinator-scheduled matched runs; no timings recorded in writer worktree)

## Workload & Controls

- **Primary workload:** DTA editing §7 explicit-wait and §9 ordinary-frame 1/16/256-element moves on disposable copies of `test_ec_4003` and `planprojection`, plus multi-model/multi-tree `GraphicalEditingScope.notifyGeometryChanged` dispatch overhead and startup smoke comparison.
- **Correctness checks:** `BriefcaseConnection.test.ts` notification suite, verified moved origins, 256 final picks per launch, undo/redo, and concurrent `BriefcaseConnection.close()` (#10144).
- **Controls:** Same host, display, OS, Node, Electron, native binary hash, 1280×900 window, Track A off, fresh profile and disposable writable fixture per launch, ABBA/BAAB matched against `BASE`.

## Results

| Metric | Control (`BASE`) | Candidate | Status |
| --- | --- | --- | --- |
| Editing §7 explicit-wait 1/16/256 moves (`test_ec_4003`, `planprojection`) | pending | pending | pending |
| Editing §9 ordinary-frame 1/16/256 moves (`test_ec_4003`, `planprojection`) | pending | pending | pending |
| Startup smoke comparison | pending | pending | pending |

## Commit Scope

- **Commit 1:** Index graphical editing deltas once per notification via `@internal` `GeometryChangeEvent` for `IModelTileTree` listeners and `BriefcaseConnection` view invalidation, updating accumulated model metadata once per nonempty model.
- **Commit 2:** Replace `SortedArray` shifting in `GraphicalEditingScope` `ModelChanges` with a `Map<Id64String, ElementGeometryChange>` sorted on iteration so repeated edits of older element IDs avoid $O(N)$ array shifts while preserving string-ID iteration order.

## Limitations

- This slice optimizes frontend notification indexing and scene-invalidation model-ID collection only; backend/native save time, tile request batching, dynamic tile lifecycle, and scope-exit fallback belong to other slices.
- Cross-browser and Windows/Linux verification remain outstanding until CI/coordinator validation.
