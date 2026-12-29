# `g-transform-preview` Rendering Handoff

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Base:** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Package:** `@itwin/editor-frontend`
- **Status:** `pending`

## Scope and Decisions

- **Commit 1 (`Fetch transform preview placements progressively in small groups`):**
  - `TransformGraphicsProvider.createGraphics` starts the first element preview via `createSingleGraphic` independently, then fetches remaining element placements in 32-ID `getProps` groups (`loadGroup`), falling back to per-ID reads if a group read fails.
  - Multi-ID `getProps` responses may omit missing elements or reorder results; `loadGroup` matches returned elements by `element.id` rather than positional index.
  - Added monotonic `_generation` fencing on `TransformGraphicsProvider` so cleanup increments the generation, disposes existing owners before awaiting IPC cancellation, and discards/disposes late property, graphics, or decoded `RenderGraphic` replies from superseded generations.
  - Public `@beta` API signatures on `TransformGraphicsProvider` remain unchanged.

## Non-Goals and Limitations

- No backend bulk IPC changes or WebGL dynamic batching in this slice.
- Matched benchmark timings are `pending` coordinator scheduling.
- Cross-browser and Windows/Linux validation are `pending`.
