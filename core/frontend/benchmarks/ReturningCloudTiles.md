# Reuse an active cloud-cache download on pan reversal

## Decision

Keep a dispatched, non-abortable cloud-cache request attached to its tile when the last user pans away. A returning viewport joins that same request through `TileAdmin.processRequests`. Queued work still cancels. The existing channel still owns one active slot, one decode and one completion notification. Explicit cancellation, replacement, disposal, abandonment and changes to the changeset or content ID make the old result obsolete. The tree owns the immutable geometry GUID and qualifier. This does not share work across tile objects or change RPC, IPC or dynamic scheduling.

Rejected a prototype that scheduled a second request around the same promise: it could bypass decode backpressure, count two active requests and change queue order. Also rejected dropping all unselected responses immediately on arrival. In the 90 ms return case that required another download, increasing median readiness to 244.6 ms. As before, a started cloud read can finish decoding even if the user never returns. Nothing retains a separate copy of the bytes. If a tile's version changes during the download, that tile can wait for the old read to settle before retrying. The stale result is discarded.

## Chromium over loopback HTTP

Compare `48fbd4e8184` with this change. Five runs each, fresh tile URLs per iteration. Use a mock viewport and the real cloud-cache channel and storage download against a loopback server. Delay each 64 KiB response by 80 ms. Request all tiles, pan away at 15 ms, return at 35 ms unless noted and refresh the missing set every 16 ms. Simulate a 40 ms read/decode. Record server payloads, decode calls, time from first request until all tiles are ready, and whether the returning user received a notification. Times are medians in ms, not presented frames.

| Workload | HTTP requests | Payload KiB | Decodes | Ready ms | Runs notified |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3, no-store | 6 → 3 | 384 → 192 | 6 → 3 | 144.4 → 148.5 | 0 → 5 |
| 3, cacheable | 3 → 3 | 192 → 192 | 6 → 3 | 137.0 → 149.9 | 2 → 5 |
| 6, no-store | 12 → 6 | 768 → 384 | 12 → 6 | 150.1 → 149.8 | 0 → 5 |
| 6, cacheable | 6 → 6 | 384 → 384 | 12 → 6 | 149.2 → 148.1 | 0 → 5 |
| 12, no-store | 12 → 12 | 768 → 768 | 12 → 12 | 244.3 → 240.8 | 5 → 5 |
| 6, no-store, return at 90 ms | 12 → 6 | 768 → 384 | 12 → 6 | 148.1 → 152.1 | 0 → 5 |

The improvement is fewer duplicate transfers and decodes plus reliable notification, **not** a consistent latency win. Browser caching already removes duplicate transfers in the cacheable case. The 12-tile control already saturated the six HTTP slots. No remote service or WAN was benchmarked.

Run `rushx test src/test/tile/TileRequestChannel.test.ts src/test/tile/TileRequestChannels.test.ts src/test/tile/TileAdmin.test.ts --maxWorkers=1` from `core/frontend`.
