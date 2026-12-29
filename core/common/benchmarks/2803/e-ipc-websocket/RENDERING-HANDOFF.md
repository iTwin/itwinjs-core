# Rendering Handoff · `e-ipc-websocket`

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Slice:** `e-ipc-websocket` (Lane E · Transport)
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending`

## Decisions

1. **Per-connection `Incoming` state (`IpcWebSocketTransport`):**
   - Moved multipart assembly (`partial`), sequence counter (`_next`), pending backlog (`_pending`), and closed state (`_closed`) from transport-instance / module-global fields into a per-connection `Incoming` instance stored in `_incoming: Map<any, Incoming>`.
   - Eliminated module-global `parts` array in `serialize` and `parseMessage`.
   - Replaced per-arrival `Array.sort` with `Map<number, ...>` lookup and microtask backlog flushing (`queueMicrotask(() => this.flush())`) so callers subscribe to each delivered message before the backlog drains.
   - Resolved all pending promises with `IpcWebSocketMessage.internal()` on `notifyClose(connection)` and dropped the closed `Incoming` entry so in-flight `Blob` unwraps cannot corrupt a reopened connection.
   - Bypassed the `JSON.parse` reviver when `parts.length === 0` and the JSON contains neither `"ipc"` nor `\u` escapes, preserving reviver handling for escaped marker keys and missing binary parts.
2. **Negative-path test coverage:**
   - Added unit tests for interleaved multi-connection multipart/JSON frames, Blob-delayed out-of-order delivery and duplicate suppression, synchronous backlog draining, close/reopen sequence reset, close while a Blob `unwrap` is in flight, malformed JSON rejection, and missing binary part rejection (including Unicode-escaped `"ip\u0063"` keys).
3. **`LocalhostIpcApp` binary frame type (`@itwin/core-frontend`):**
   - Set `this._client.binaryType = "arraybuffer"` in `LocalTransport`'s constructor so localhost web-editing binary frames arrive directly as `ArrayBuffer` instead of requiring asynchronous `Blob.arrayBuffer()` reads in `IpcWebSocketTransport.unwrap`.
   - Wire format, shared receiver, Electron IPC, HTTP RPC, and mobile RPC are unchanged. Independently revertible commit.
4. **API & compatibility:**
   - `IpcWebSocketTransport` and `LocalhostIpcApp` remain `@internal` with no exported signature changes (`common/api/core-common.api.md` and `common/api/core-frontend.api.md` unchanged).

## Limitations & Next Steps

- Timed codec/backlog measurements are `pending` under the host benchmark operator.
- Queue §4 benchmark request for operator review; Electron DTA wall time is not expected to change because Electron uses `ElectronIpcTransport`.
