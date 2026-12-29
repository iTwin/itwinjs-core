# `g-transform-preview` Benchmarks

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Base:** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Package:** `@itwin/editor-frontend`
- **Status:** `pending` (matched host measurements owned by coordinator benchmark operator; no timings run in writer worktree)

## Workload

- Primary editing & preview verification:
  - `editor/frontend` unit tests (`rushx test`) and `full-stack-tests/core` `GraphicalEditingScope.test.ts` transform preview tests.
  - DTA §7 explicit waits and §9 ordinary frames on disposable `test_ec_4003` and `planprojection` copies (1/16/256 moves, origin parity, 256 final picks, startup smoke comparison).
  - Transform preview placement-fetch progression (first preview latency and multi-element grouped `getProps` call reduction).

## Commit Progress

1. `Fetch transform preview placements progressively in small groups`:
   - Measurement status: `pending`
   - Correctness checks: progressive first preview while grouped `getProps` is gated, missing-element omission handling by ID, stale placement/decode fencing after `cleanupGraphics`.
2. `Group transform preview graphics by overlay state`:
   - Measurement status: `pending`
   - Correctness checks: branch order preservation (overlay submitted before normal), per-frame plan projection setting refresh, 2D view bypass, invalid model ID handling, single-IPC cleanup cancellation.
3. `Retain completed transform previews across agenda updates`:
   - Measurement status: `pending`
   - Correctness checks: owner retention for unchanged IDs on complete and partial agenda updates, stale reply fencing during cancellation, full reload after transaction notifications (`onCommit`, `onChangesApplied`, `onChangesDiscarded`, `onElementsChanged`, `onModelsChanged`, `onModelGeometryChanged`) or `chordTolerance` change, listener cleanup on tool exit.

## Limitations

- Timed measurements have not been executed in this slice worktree and remain `pending` until scheduled in the coordinator's single-host queue.
- Cross-browser and Windows/Linux test coverage is `pending` (local verification is macOS only).
