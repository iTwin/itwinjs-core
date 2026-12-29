# Benchmarks — `b-compositor-memory`

- **Slice:** `b-compositor-memory`
- **Base (`M` = `BASE`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (awaiting single-host coordinator benchmark queue `P01`; no timed runs executed in slice worktree)
- **Track A experiments:** excluded (off)

## Workload & Success Criteria

1. **`Extents_Modelsoutside` (opaque default view):**
   - Metric: tracked `RenderMemory.Statistics` `textureAttachments` bytes and total tracked GPU bytes (control vs candidate; same-session oracle reference pair).
   - Correctness: zero WebGL errors, default pick grid ID parity, clean visual output.
2. **`layers-64` (`SmoothShade → HiddenLine → SmoothShade`):**
   - Metric: tracked `textureAttachments` bytes before, during `HiddenLine` (transparency disabled), and after returning to `SmoothShade`.
   - Correctness: MSAA on/off, resize, dispose/recreate, transparency rendering, zero WebGL errors, no stale pixels.
3. **Startup smoke comparison:**
   - Metric: startup phase delta vs matched control per §4.

## Measurement Status

| Commit | Subject | Measured Results |
| --- | --- | --- |
| 1 | Group compositor resource slots and fix hidden-edge FBO disposal | `pending` (structural slot grouping & hidden-edge FBO leak fix; unit-tested via `RenderDisposable.test.ts`) |
| 2 | Skip unused translucent and hilite composite passes | `pending` (composite input pass guards; unit-tested via `PickableGraphics.test.ts`) |
| 3 | Lazily allocate OIT, hilite, and optional MSAA/EDL compositor attachments | `pending` (deferred OIT/hilite/EDL-MSAA/AO-hidden-edge allocation; unit-tested via `RenderDisposable.test.ts` and `PickableGraphics.test.ts`) |
| 4 | Use RGBA8 pick-copy attachments until transparency requires float precision | `pending` (RGBA8 pick-copy pair upgraded on transparency; unit-tested via `PickableGraphics.test.ts`) |
| 5 | Release float OIT attachments when transparency is disabled | `pending` (float OIT release on transparency disable + `SmoothShade → HiddenLine → SmoothShade`, resize, MSAA, disposal & GL-error regressions; unit-tested via `PickableGraphics.test.ts`, `RenderDisposable.test.ts`, `FrameBuffer.test.ts`) |
| 6 | Cover ambient occlusion MSAA transitions in compositor memory regression test | `pending` (AO + MSAA toggle retention/release assertions and `no-shadow` cleanup in `PickableGraphics.test.ts`) |

## Limitations

- Tracked `RenderMemory.Statistics` bytes measure compositor-owned attachments, not total driver/process VRAM.
- Cross-browser and Windows/Linux verification remain outstanding until CI / multi-host runs complete.
