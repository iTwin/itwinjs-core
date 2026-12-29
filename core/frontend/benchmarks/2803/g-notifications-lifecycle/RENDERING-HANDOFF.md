# Rendering Handoff: `g-notifications-lifecycle`

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Slice:** `g-notifications-lifecycle`
- **Base (`M` = `BASE`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Measurement status:** [Matched edit checks](BENCHMARKS.md#results) at `114ff74e9d42` passed for picks and origins. No single-model speedup claimed.

## Decisions (Commit 1)

- **Index wire notification payloads lazily in `@internal` `GeometryChangeEvent`:** Each `GraphicalEditingScope.notifyGeometryChanged` call wraps `ModelGeometryChangesProps[]` in `GeometryChangeEvent`, which implements `Iterable<ModelGeometryChanges>` by yielding fresh decoded ranges per iteration while exposing:
  - `findElementChanges(modelId)` for `IModelTileTree` listeners: keeps a fast single-model path (`props.length <= 1`), builds a first-match `Map<Id64String, ModelGeometryChangesProps>` lazily for multi-model events so each listening tree avoids scanning and decoding unrelated models, and preserves event-local deltas across nested notifications.
  - `modelIds` for `BriefcaseConnection`'s `ModelChangeMonitor.onGeometryChanges` listener: reads model IDs directly from wire records instead of re-decoding model `Range3d` instances during scene invalidation.
- **Preserve iterable fallback:** Both `IModelTileTree`'s `findElementChangesForModel` and `BriefcaseConnection`'s listener fall back to ordinary `Iterable<ModelGeometryChanges>` handling when given a non-`GeometryChangeEvent` iterable.
- **Update accumulated model metadata once per nonempty model:** `GraphicalEditingScope.notifyGeometryChanged` updates `_geometryChanges` metadata (`geometryGuid`, cloned `range`) once per model with at least one element change rather than repeating on every element in the model.
- **Preserve master #10144 concurrent close semantics:** `BriefcaseConnection.close()`, `isClosing`, and `GraphicalEditingScope.exit()`/`stopTracking()` retry behavior are preserved unchanged.
- **No public API changes:** `GeometryChangeEvent` lives in `core/frontend/src/internal/GeometryChangeEvent.ts` and is not re-exported.

## Decisions (Commit 2)

- **Sort accumulated scope geometry changes on read:** `GraphicalEditingScope`'s internal `ModelChanges` class now stores element deltas in a `Map<Id64String, ElementGeometryChange>` instead of `SortedArray`, and sorts values by `compareStrings(a.id, b.id)` inside `[Symbol.iterator]()`. This preserves exact string-ID iteration order and latest-change-per-ID replacement semantics for `getGeometryChanges()` and `getGeometryChangesForModel()`, while eliminating $O(N)$ element shifting on each edit notification.

## Limitations & Non-Goals

- Does not include `g-scope-exit-continuity`'s `invalidateTileTreesForGeometricModels` / soft invalidation fallback in `BriefcaseConnection.ts` or `IModelTileTree.ts`.
- Watch the higher ordinary-frame p95 on test_ec_4003. It did not repeat in the reversed block. A many-model workload is still needed to quantify the notification indexing benefit.
