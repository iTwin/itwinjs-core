# Benchmarks: `d-pick-cache`

- **Slice:** `d-pick-cache` (Lane D — Picking and Selection)
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (awaiting host-wide single-operator matched runs)

## Planned Workload and Guardrails

- **Primary scenes:** Dense (`layers-64`, `House_Model2`) and small (`Plant`, `Extents_Modelsoutside`).
- **Metrics (all `pending`):**
  - Cold pick latency
  - Warm unchanged-frame repeated pick, contained sub-rect pick, and `Feature` → `All` selector-expansion pick latency
  - Warm disjoint-coordinate grid pick latency (guardrail for small-scene cache-miss and `BatchState.snapshot()` overhead)
  - Startup smoke comparison per §4
- **Correctness parity:** Exact element, model, subCategory, distanceFraction, geometry type, and planarity parity after camera, selection/hilite, primary+additional flash, feature override, clip volume, resize, `excludeNonLocatable`, and `excludedElements` changes.

## Commit Log

- Commit 1 (`Cache featureId framebuffer on SceneCompositor FrameBuffers`): caches `FrameBuffers.featureId` on `SceneCompositor` to avoid per-pick `gl.createFramebuffer` / `deleteFramebuffer` churn. Measurements: `pending`.
- Commit 2 (`Cache pick buffers and detach BatchLookup snapshots across unchanged frames`): adds detached immutable `BatchLookup` snapshots, independently cached `_featureId` / `_depthAndOrder` attachments on `PixelBuffer`, and two-level CPU/FBO pick cache + invalidation hooks on `Target` (including `protected invalidatePickCache(): void;` in `common/api/core-frontend.api.md`). Measurements: `pending`.
