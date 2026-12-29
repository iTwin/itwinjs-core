# Rendering Handoff Notes: `e-rpc-marshaling`

- **Issue:** iTwin/itwinjs-backlog#2803
- **Slice:** `e-rpc-marshaling` (Lane E — Transport)
- **Status:** `pending` measurement; Commit 1 (`40cf773a0f2`) + Commit 2 complete pending gates

## Decisions

1. **Per-call `WireFormat` state (Commit 1, `40cf773a0f2`):**
   - Replaced module-global `marshalingTarget` and `chunkThreshold` in `RpcMarshaling` with per-call `WireFormat` instances.
   - Fixes nested `toJSON()` -> `RpcMarshaling.serialize()` calls clobbering the outer serialization's binary target and chunk threshold.
   - Uses `Object.prototype.hasOwnProperty.call(value, "isBinary")` in `unmarshal`.
2. **Reviver-skip fast path (Commit 1, `40cf773a0f2`):**
   - `RpcMarshaling.deserialize` skips the `JSON.parse` reviver walk when `objects` contains neither `'"isBinary"'` nor `'\\u'`.
   - Preserves missing-attachment error checks even when `"isBinary"` is Unicode-escaped (e.g., `"isBinar\u0079"`), and preserves `SyntaxError` wrapping as `IModelError`.
3. **Owned single-chunk zero-copy (Commit 2):**
   - Added `@internal` optional property `ownedData?: boolean` on `RpcSerializedValue` (`common/api/core-common.api.md` regenerated via full API gate).
   - `WebAppRpcRequest.loadBinary` (fresh `response.arrayBuffer()`) and `ElectronRpcRequest.notifyResponse` (IPC response with `data.length > 0`) opt in by setting `ownedData = true`. `DirectRpcProtocol` and `MobileRpcRequest` remain unowned (defensive copy preserved).
   - `WireFormat.unmarshalBinary` returns `chunk` directly only when `ownedData` is true, `chunk` is a plain full-buffer `Uint8Array` (not Node `Buffer`, `byteOffset === 0`, `byteLength === buffer.byteLength`), and that `index` has not already been consumed in the same `deserialize` call.
   - Duplicate marker indices within a malformed JSON payload fall back to copying after first consumption without allocating on the single-chunk hot path; `finally` clears `value.ownedData = false` so subsequent deserializations copy.

## Scope and Limitations

- Touches `@itwin/core-common` and `@itwin/core-electron` only; no `@public` or `@beta` API changes.
- Timed results are `pending` operator execution; do not infer DTA edit wall-time gains from codec microbenchmarks.
