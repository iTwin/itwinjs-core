# Benchmarks · `e-ipc-websocket`

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Slice:** `e-ipc-websocket` (Lane E · Transport)
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (no timed runs executed by extraction worker; benchmark operator owns all host timings)

## Workload & Scope

- **Primary workload (pending):** Node codec and ordering microbenchmark comparing `BASE` vs candidate:
  1. Decode 256 and 10,000 JSON-only placement IPC messages through `IpcWebSocketTransport.notifyIncoming` (reviver fast path).
  2. Out-of-order backlog drain stress: 10,000-message backlog behind sequence `0` (`seq 1..9999` queued, then `seq 0` arrives) verifying O(1) `Map<number, ...>` lookup vs O(N² log N) per-arrival `Array.sort`.
  3. Ordering equivalence across all 5-message permutations (`5! = 120` arrival orders).
- **Non-goal / scope boundary:** Electron DTA uses `ElectronIpcTransport`, not `IpcWebSocketTransport`; do not claim Electron DTA wall-time gains from this slice.

## Commit Log

| Commit | Scope | Status |
| --- | --- | --- |
| 1 (`Keep IpcWebSocketTransport multipart and sequence state per connection`) | `core/common/src/ipc/IpcWebSocketTransport.ts`, `core/common/src/test/IpcWebSocketTransport.test.ts` | `pending` |
| 2 (`Receive LocalhostIpcApp WebSocket binary frames as ArrayBuffer`) | `core/frontend/src/LocalhostIpcApp.ts` | `pending` |

## Limitations

- Measurements are `pending` operator execution; oracle historical numbers are not reused here.
- Cross-browser and Windows/Linux test runs are outstanding (macOS unit tests only in local extraction).
