# Rendering Handoff: `d-pick-cache`

- **Slice:** `d-pick-cache` (Lane D — Picking and Selection)
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (Commit 1 in progress)

## Decisions and Boundaries

- **Commit 1:** Cache `FrameBuffers.featureId` on `SceneCompositor` and dispose it alongside the compositor's other framebuffers (`isDisposed` / `[Symbol.dispose]`), eliminating per-pick framebuffer creation and deletion in `Compositor.readFeatureIds`.
- **Scope boundaries:** No pick scissor (`d-pick-scissor`), no feature override/selection changes (`d-feature-overrides`), no shader changes (Lane C), no compositor memory/slot-table refactor (Lane B), no `featureTileIds` or `_batches` Set changes (Lane G), and no Track A opt-in async pixel readback (`AsyncPixelRead` / `getRenderTrial`).
- **Integration note:** When integrating with Lane B (`b-compositor-memory`), fold `featureId` into `FrameBuffers` slot tables (`frameBufferSlots`).

## Limitations

- Commit 1 eliminates per-pick `featureId` FBO churn only; CPU/GPU pick buffer caching across unchanged frames follows in Commit 2.
- Matched performance measurements remain `pending`; cross-browser and Windows/Linux coverage is outstanding.
