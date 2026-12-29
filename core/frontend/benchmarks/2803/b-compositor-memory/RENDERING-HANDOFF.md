# Rendering Handoff — `b-compositor-memory`

- **Slice:** `b-compositor-memory`
- **Package:** `@itwin/core-frontend`
- **Base (`M` = `BASE`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Benchmark Status:** `pending`

## Decisions & Scope Boundaries

- **Included:** `SceneCompositor` resource slot grouping and hidden-edge FBO disposal fix, unused composite pass guards, lazy OIT/hilite/EDL-MSAA/AO-hidden-edge allocation, RGBA8 opaque pick-copy attachments with float upgrade for transparency, and float OIT release when transparency is disabled.
- **Excluded:** Lane D pick cache (`BatchLookup`, `FrameBuffers.featureId`, `readFeatureIds` FBO caching, `PixelBuffer` rewrite, `readPixels` signature), Lane C adaptive LogZ, Track A opt-in experiments (`RenderExperiments`, `AsyncPixelRead`, `OcclusionTrial`, `nativeOitClear`), `renderBackground` helper deduplication, and Lane B sibling slices (`b-fbo-msaa-resolve`, `b-external-texture-dedup`).
- **Master semantics preserved:** All public and internal API contracts remain unchanged (`common/api/core-frontend.api.md` unaffected).

## Commit Log

1. **Group compositor resource slots and fix hidden-edge FBO disposal**
   - Decision: Group `Textures`, `FrameBuffers`, and `Geometry` resource slots into `const` tables so disposal, `isDisposed`, and `collectStatistics` cannot drift or skip fields. Fixes the pre-existing bug on master where `FrameBuffers[Symbol.dispose]` assigned `this.opaqueAndCompositeAll = dispose(this.opaqueAndCompositeAllHidden)`, leaving `this.opaqueAndCompositeAllHidden` undisposed on `isDisposed`.
   - Note: `frameBufferSlots` excludes `"featureId"` (owned by Lane D).
   - Timing status: `pending`.
2. **Skip unused translucent and hilite composite passes**
   - Decision: Guard `Render Translucent` and `Render Hilite` behind `CompositeFlags.Translucent` and `CompositeFlags.Hilite` so opaque/non-hilited frames avoid clearing and binding unused composite attachments. Apply `_noDepthMaskRenderState` before hilite when the translucent pass is skipped so the hilite clear cannot inherit disabled color writes.
   - Timing status: `pending`.
