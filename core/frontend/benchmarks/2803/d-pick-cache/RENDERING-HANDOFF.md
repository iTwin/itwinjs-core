# Rendering Handoff: `d-pick-cache`

- **Slice:** `d-pick-cache` (Lane D — Picking and Selection)
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (Commit 2 ready for PR gates; matched timings pending)

## Decisions and Boundaries

- **Commit 1:** Cache `FrameBuffers.featureId` on `SceneCompositor` and dispose it with the compositor's framebuffers, eliminating per-pick framebuffer creation and deletion in `Compositor.readFeatureIds`.
- **Commit 2:**
  - Introduce immutable `BatchLookupEntry` / `BatchLookup` and `BatchState.snapshot()` (removing unused `BatchState.getElementId` and `BatchState.getFeature`) so cached `PixelBuffer` instances remain valid after `resetBatchState()` clears mutable `Batch._context`.
  - Refactor `PixelBuffer` to cache `_featureId` and `_depthAndOrder` attachments independently (`PixelAttachment<T>`) so reading depth for a sub-rect does not shrink cached feature coverage, and export `@internal PixelBuffer` for `Target._pickCache`.
  - Add Level-1 CPU / Level-2 FBO pick caching on `Target._pickCache` with `protected invalidatePickCache(): void;` (reflected in `common/api/core-frontend.api.md` via `rush extract-api`) invalidated across target/scene/camera/override/hilite/clip/resize/redraw/exclusion changes while preserving master #10152 `setFlashed` behavior.
- **Scope boundaries:** No pick scissor (`d-pick-scissor`), no feature override/selection changes (`d-feature-overrides`), no shader changes (Lane C), no compositor memory/slot-table refactor (Lane B), no `featureTileIds` or `_batches` Set changes (Lane G), and no Track A opt-in async pixel readback (`AsyncPixelRead` / `getRenderTrial` / `pixelTransfer`).
- **Integration notes:**
  - Lane B (`b-compositor-memory`): fold `FrameBuffers.featureId` into `frameBufferSlots` on integration.
  - Lane G (`g-dynamic-batches`): add `featureTileIds` to `BatchLookupEntry`, `BatchState.snapshot()`, and `PixelBuffer.getPixel()` once `Batch.featureTileIds` lands.

## Limitations

- Small-scene disjoint-coordinate picks that miss `_pickCache.fboRect` pay `BatchState.snapshot()` allocation on misses; matched dense and small-scene measurements remain `pending`.
- Cross-browser and Windows/Linux coverage is outstanding (macOS Chromium Vitest checks only in this slice).
