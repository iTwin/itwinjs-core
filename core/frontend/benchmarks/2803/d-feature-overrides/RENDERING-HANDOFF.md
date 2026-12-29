# Rendering Handoff: `d-feature-overrides` (iTwin/itwinjs-backlog#2803)

- **Slice:** `d-feature-overrides`
- **Affected published package:** `@itwin/core-frontend`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` measurements

## Decisions (Commit 1)

1. **Single-scan batch override initialization (`Graphic.ts`, `FeatureOverrides.ts`):**
   - `PerTargetBatchData.getFeatureOverrides` invokes `ovrs.initFromMap(batch.featureTable, state, true)` immediately before `ovrs.update(batch.featureTable, state)`.
   - `initFromMap` snapshots `state.symbologyOverrides`, primary/additional flash state (`_lastFlashId`, `_additionalFlashedSyncObserver`), and (when `forImmediateUpdate` is true) syncs `_hiliteSyncObserver` and `_pickExclusionsSyncObserver` *before* evaluating appearances, so the immediate `update` skips the duplicate table scan unless inputs actually mutated during evaluation.
   - `updateUniformSymbologyFlags()` is invoked once after `_initialize` and once per `_update` rather than inside `buildLookupTable` (where `_lut` did not yet exist on initial creation).
2. **Internal hilite versioning (`internal/HiliteChanges.ts`, `SelectionSet.ts`):**
   - Track a package-internal `WeakMap<HiliteSet, number>` (`hiliteVersions`) bumped in `HiliteSet.#onChanged` and `HiliteSet.modelSubCategoryMode` setter so synchronous hilite mutations by a custom `FeatureAppearanceProvider` during initial scan still force a rescan on the immediate `update`, without adding public API.
3. **Preserved master semantics:**
   - **#10137:** `HiliteSet.#onChanged` preserves `IModelApp.viewManager.invalidateSelectionSetAllViews(this.iModel)` and all `SelectionSet` events.
   - **#10140:** `getPickExclusions(state)` continues resolving pick exclusions through `state.iModelRef`.
   - **#10152:** `getFlashedFeatures()` and `_additionalFlashedSyncObserver` / `additionalFlashedUpdated` are preserved across `initFromMap` and `update`.
4. **Explicit exclusions (owned by Lane G):**
   - `_allOverridden` / `hasMixedOverrides` (grouped dynamic meshes) and `_branchProvider` (`g-scope-exit-continuity`) are intentionally omitted from this slice.

## Limitations and Open Items

- Pending matched measurements by the benchmark operator (`BENCHMARKS.md`).
- Commits 2 (lazy LUT WebGL texture upload) and 3 (pick-exclusion `_allHidden` refresh) follow in separate atomic commits on this branch.
