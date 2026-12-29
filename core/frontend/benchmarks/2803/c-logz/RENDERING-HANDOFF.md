# `c-logz` Rendering Handoff

- **Slice:** `c-logz` (Lane C · Rendering)
- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Branch:** `perf/2803-b53b798571eb-20261229-143037/c-logz`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Source commits:** `c0697006457` (adaptive LogZ) + `a7fa30c9c52` (`Target.useLogZ` perspective point-cloud EDL depth guard and regression test)
- **Measurement status:** [Five matched blocks](BENCHMARKS.md#measurements) at `c126d783ce83`. Keep the change independent of shader warm-up. The GPU benefit was strongest on layers-64; do not claim a wheel or startup improvement.

## Decisions & Extraction Notes

1. **Adaptive logarithmic depth selection:** `FrustumUniforms.needsLogZ` enables LogZ only for perspective frusta with `near > 0`, `far > 0`, and `near / far < ViewingSpace.nearScaleNonLog24`. Orthographic/2D views and perspective views within 24-bit linear depth precision use non-LogZ shaders without `gl_FragDepth` writes so hardware early-Z remains active.
2. **Perspective point-cloud EDL guard (`a7fa30c9c52`):** `Target.useLogZ` preserves logarithmic depth whenever `frustum.type === FrustumUniformType.Perspective && this._renderCommands.hasCommands(RenderPass.PointClouds)`, ensuring all passes sharing the scene depth buffer match EDL's logarithmic depth comparison. Included in the same commit with its regression test (`Technique.test.ts`).
3. **Standalone adaptation onto `BASE`'s `Technique.ts`:** Rather than importing `c-shader-variants` (`29e98537ed5` lazy variant cache) or deleting `ClippingProgram.ts`, `VariedTechnique` retains `BASE`'s eager variant tables extended with `_logZBasicPrograms` and `_logZClippingPrograms` when `System.instance.supportsLogZBuffer` is true. `AmbientOcclusion` and `PlanarGrid` use `LogZTechnique` to lazily build non-LogZ and LogZ programs, and `Techniques.draw` selects `logZDefaultFlags` vs `TechniqueFlags.defaults` from `params.target.useLogZ`.
4. **Blanking-region polygon offset & early-Z bug workaround:** `SurfaceGeometry._draw` enables `POLYGON_OFFSET_FILL` whenever `!(useLogZ ?? system.supportsLogZBuffer)` for `RenderOrder.BlankingRegion`. `VariedTechnique.addShader` applies `requiresEarlyZWorkaround` only to unclipped LogZ hilite shaders writing `gl_FragDepth`.
5. **Non-goals / exclusions:** No public API changes, no `c-shader-variants` / `c-shader-uniforms` / `c-shader-warmup` changes, no Track A experiments.

## Known Limitations & Risks

- Because `c-logz` is independent of `c-shader-variants`, `VariedTechnique` builds JS `ShaderProgram` wrappers for LogZ and clipped-LogZ variants eagerly at `Techniques.create` time (no WebGL compilation occurs until first draw or `compileShaders()`). Watch startup smoke timing for JS construction overhead; `c-shader-variants` removes eager construction independently.
- One first wheel interval reached 192.75 ms versus 84.67 ms worst on the control. Review that tail separately from the steady GPU measurements. Exact post-zoom frustum coordinates, linked-model picks on customer data, Windows, Linux and non-Chromium GPU drivers remain unverified.
