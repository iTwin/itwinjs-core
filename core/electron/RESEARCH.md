# Electron rendering performance research

**Goal:** Shorten the wait for visible tiles and edits without delaying the first usable frame. Electron can reduce work between the backend and renderer. Faster IPC alone should not improve a fully loaded scene that makes no requests.

The [ledger](./LEDGER.md) records the existing optimization and baseline measurements. The experiments below are **not implemented or benchmarked**. None requires WebGPU or a native release. Start with the current optimized branch, not the transport before `72964946f00`.

## First experiment: separate IPC from graphics generation

Measure the same binary results twice: replay captured bytes through Electron RPC without generating geometry, then run the equivalent real BIM workload. Correlate request IDs and record serialization, queueing, receipt, unmarshalling, decode and upload. Use process-local durations and renderer-side round trips; don't subtract unrelated process clocks or add overlapping work.

- **Transport replay:** Test 1, 10, 100, 256 and 1,000 requests. Sweep payloads from 1 KiB to 16 MiB, including sizes just below and above the inline limit. Bound outstanding bytes. Test multipart transfers separately. Record message count, bytes, throughput, round-trip median/p95, allocations and peak memory.
- **Real views:** Use writable copies of `planprojection.bim` and `test_ec_4003.bim` in the [display test app](../../test-apps/display-test-app/README.md#editing). Compare cold and warm tile loads, camera reversals, repeated translations and overlapping saves. Include single edits, the historical 256-line fixture and larger, more complex geometry. Record first visible and complete-frame latency separately, plus frame-time p95 during loading. Average FPS alone cannot measure edit latency.
- **Controls:** Alternate baseline and candidate order on the same hardware, native binary, view, device resolution and cache state. Check images, selected tile IDs, feature IDs, depth, exclusions and final state after cancellation. Keep sandboxing, context isolation, frame pacing and rendering quality unchanged.

## Candidate changes

| Priority | Experiment | What would justify it? |
| --- | --- | --- |
| P1 | **Combine ready graphics responses.** In [ElectronIpcTransport](./src/common/ElectronIpcTransport.ts), pack results already available for the same destination into a bounded envelope. Try caps of 4, 8, 16 and 32 items plus a byte limit. | Fewer sends and faster complete frames without delaying the first result. Never wait for a full group. Resolve IDs, errors and cancellations independently. Keep windows isolated and handle shutdown. |
| P1 | **Return local static tile bytes in one round trip.** [TileAdmin](../frontend/src/tile/TileAdmin.ts) requests generation, checks cancellation and, for `TileContentSource.Backend`, requests retrieval. Test an optional local path through [IModelTileRpcImpl](../backend/src/rpc-impl/IModelTileRpcImpl.ts). | Faster ready frames without sending excessive unwanted bytes after a camera move. Preserve pending results, external cache routing, cancellation and the existing RPC fallback. This needs coordinated frontend, common and backend work; do not change an existing RPC signature. |
| P1 | **Complete unchunked messages directly.** Avoid inserting and immediately removing a partial-message record when no chunks are expected or pending. | Lower receive CPU time at high message rates. Preserve out-of-order chunks, duplicate checks, push handling and late responses after shutdown. Extend the [transport tests](./src/test/backend/ElectronIpcTransport.test.ts). |
| P1 | **Measure the single-chunk copy.** [RpcMarshaling.unmarshalBinary](../common/src/rpc/core/RpcMarshaling.ts) constructs a new `Uint8Array` from the received typed array. Test reuse only for an independently owned Electron result. | Less allocation and copying on large tiles. Verify byte offsets, subviews, backing-store lifetime and mutation isolation. Keep copying when ownership is uncertain and leave other transports unchanged. |
| P2 | **Tune payload thresholds.** Compare inline limits of 16 KiB, 64 KiB, 256 KiB, 1 MiB and 4 MiB. Test the separate [48 MiB chunk threshold](./src/common/ElectronRpcProtocol.ts) independently. | Better throughput without longer main-thread stalls, higher p95 or excessive memory. Count the entire backing store, not just the view. |
| P2 | **Budget bytes through decode.** Compare the [existing request-count budget](../frontend/RENDERING-LEDGER.md#52-budget-static-rpc-refills-against-cache-and-decode-work) with a byte-aware limit for mixed tile sizes. | Lower peak memory and fewer frame stalls without starving large or high-priority tiles. Release reservations on success, failure, cancellation and shutdown. |
| P3 | **Prototype a dedicated binary channel.** Compare a persistent Electron message port with ordinary RPC for graphics payloads only. Retain RPC for control operations and fallback. | Proceed only if profiling still attributes material latency to transport. Measure actual copies across the preload bridge; a message port does not establish zero-copy delivery. Preserve origin checks and per-window routing. |

## Decision rule

Change one variable at a time. Record the revision pair, workload, sample count, first and complete frame median/p95, memory, correctness checks and rejected trials in the [ledger](./LEDGER.md). A smaller message count is not a frame-time result. If replay is fast but real generation is slow, follow the [native authoring investigation](../frontend/RENDERING-RESEARCH.md#native-authoring-without-webgpu) instead of adding another transport.
