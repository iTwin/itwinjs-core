# Rendering Handoff Notes: `e-rpc-marshaling`

- **Issue:** iTwin/itwinjs-backlog#2803
- **Slice:** `e-rpc-marshaling` (Lane E — Transport)
- **Status:** `pending` measurement; Commit 1 in progress

## Decisions

1. **Per-call `WireFormat` state (Commit 1):**
   - Replaced module-global `marshalingTarget` and `chunkThreshold` in `RpcMarshaling` with per-call `WireFormat` instances.
   - Fixes nested `toJSON()` -> `RpcMarshaling.serialize()` calls clobbering the outer serialization's binary target and chunk threshold.
   - Uses `Object.prototype.hasOwnProperty.call(value, "isBinary")` in `unmarshal`.
2. **Reviver-skip fast path (Commit 1):**
   - `RpcMarshaling.deserialize` skips the `JSON.parse` reviver walk when `objects` contains neither `'"isBinary"'` nor `'\\u'`.
   - Preserves missing-attachment error checks even when `"isBinary"` is Unicode-escaped (e.g., `"isBinar\u0079"`), and preserves `SyntaxError` wrapping as `IModelError`.

## Scope and Limitations

- Commit 1 touches `@itwin/core-common` only; no exported API signature changes yet.
- Owned single-chunk zero-copy (`RpcSerializedValue.ownedData`, `WebAppRpcRequest`, `ElectronRpcRequest`, and `common/api/core-common.api.md`) is deferred to Commit 2.
- Timed results are `pending` operator execution.
