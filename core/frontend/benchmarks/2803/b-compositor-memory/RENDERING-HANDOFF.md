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
3. **Lazily allocate OIT, hilite, and optional MSAA/EDL compositor attachments**
   - Decision: Defer allocation of OIT (`accumulation`/`revealage` textures and FBOs), hilite (`hilite` texture/FBOs and `hiliteMsBuff`), and AO hidden-edge MSAA renderbuffers (`featureIdMsBuffHidden`/`depthAndOrderMsBuffHidden`) until a pass actually requires them. Fold in the MSAA toggle fixes (`changeMultiSampling` disposing `edlDrawCol` and checking both init return values, `ensureHiliteMs` checked before enabling EDL) and reuse `pingPong` for translucent clear (removing the duplicate `clearTranslucent` FBO) so no intermediate commit is broken.
   - Timing status: `pending`.
4. **Use RGBA8 pick-copy attachments until transparency requires float precision**
   - Decision: Allocate `accumulation`/`revealage` as `RGBA8` (`UnsignedByte`) when borrowed solely for opaque `pingPong` pick copies, and upgrade the same slots to float/half-float (`ensureOit`) only when a translucent pass or ambient occlusion requires higher precision. Inline the translucent clear into `renderTranslucent` and ensure OIT allocation up front in `draw()` whenever `CompositeFlags.Translucent` is set.
   - Timing status: `pending`.
5. **Release float OIT attachments when transparency is disabled**
   - Decision: Free `_fbos.translucent` and the float `accumulation`/`revealage` pick pair (resetting composite OIT texture bindings to `composite.opaque`) when `CompositeFlags.Translucent` is unset, AO is inactive, and `currentViewFlags.transparency` is false (including `RenderMode.HiddenLine`). Keep the pair allocated across transient empty translucent frames while transparency or AO stays enabled. Added regressions covering `SmoothShade → HiddenLine → SmoothShade`, MSAA toggles, viewport resize, disposal/recreation, and WebGL error cleanliness.
   - Timing status: `pending`.
6. **Cover ambient occlusion MSAA transitions in compositor memory regression test**
   - Decision: Extend the `PickableGraphics.test.ts` compositor memory regression to verify AO retains the float OIT pair across MSAA toggles while active and releases it once both AO and transparency are disabled, and eliminate the shadowed `target` helper parameter flagged by ESLint.
   - Timing status: `pending`.
