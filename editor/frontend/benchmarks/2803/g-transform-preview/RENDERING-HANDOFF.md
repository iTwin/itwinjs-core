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
- **Commit 2 (`Group transform preview graphics by overlay state`):**
  - `TransformGraphicsProvider.addGraphics` skips per-element plan projection lookups for 2D views or 3D display styles with no `planProjectionSettings`, and reuses the last model's overlay classification across consecutive elements of the same model within one frame while still refreshing settings on every frame.
  - `isOverlayModel` checks overlay presence before `Id64.isValidId64` so non-overlay models avoid ID validation overhead while invalid IDs remain non-overlay.
  - `cancelPendingRequests` returns early when `pending.size === 0` and sends pending request IDs once via `Array.from(this.pending.values())`.
  - Enabled `@itwin/editor-frontend` Node test script (`editor/frontend/scripts/transformGraphics.test.cjs`).
- **Commit 3 (`Retain completed transform previews across agenda updates`):**
  - Added module-private `AgendaGraphicsProvider` used by `TransformElementsTool.createAgendaGraphics` and `TransformElementsToolBase.createAgendaGraphics` when no custom subclass provider is set.
  - Retains completed `RenderGraphicOwner`s for unchanged element IDs across both complete and partial agenda updates while on the same open `BriefcaseConnection` at the same `chordTolerance` without intervening transaction/geometry invalidations.
  - For incomplete sets, moves completed owners out of `data` before calling `super.cleanupGraphics()` so generation fencing and IPC cancellation suppress late replies, then rechecks transaction, tolerance, and revision state after awaiting cancellation.
  - Disposes removed owners, removes all transaction listeners on cleanup, and resets the provider when `this.iModel` changes.
  - Public `@beta` signatures on `TransformGraphicsProvider`, `TransformElementsTool`, and `TransformElementsToolBase` remain unchanged.

## Non-Goals and Limitations

- No backend bulk IPC changes or WebGL dynamic batching in this slice.
- Matched benchmark timings are `pending` coordinator scheduling.
- Cross-browser and Windows/Linux validation are `pending`.
