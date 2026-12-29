# Benchmarks: `d-pick-cache`

- **Slice:** `d-pick-cache` (Lane D — Picking and Selection)
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (awaiting host-wide single-operator matched runs after PR checks pass)

## Planned Workload and Guardrails

- **Primary scenes:** Dense (`layers-64`, `House_Model2`) and small (`Plant`, `Extents_Modelsoutside`).
- **Metrics (all `pending`):**
  - Cold pick latency
  - Warm unchanged-frame repeated pick, contained sub-rect pick, and `Feature` → `All` selector-expansion pick latency
  - Warm disjoint-coordinate grid pick latency (guardrail for small-scene cache-miss overhead)
  - Startup smoke comparison per §4
- **Correctness parity:** Exact element, model, subCategory, distanceFraction, geometry type, and planarity parity after camera, selection/hilite, primary+additional flash, feature override, clip volume, resize, and exclusion changes.

## Commit Log

- Commit 1 (`Cache featureId framebuffer on SceneCompositor FrameBuffers`): caches `FrameBuffers.featureId` on `SceneCompositor` to avoid per-pick `gl.createFramebuffer` / `deleteFramebuffer` churn. Measurements: `pending`.
