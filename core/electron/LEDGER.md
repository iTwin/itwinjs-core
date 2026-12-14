# Electron rendering decision ledger

This ledger separates measured changes from proposed [transport experiments](./RESEARCH.md). The measurements below are historical Electron results, not a new run at `6919b5488bb`.

## 1. Send small binary responses with their metadata

**Implemented in `72964946f00`, compared with `33bdd640f78`.** [ElectronIpcTransport](./src/common/ElectronIpcTransport.ts) sends one response message when there is one binary result, no pending chunk count and the backing buffer plus two bytes per character of serialized object data fit within 64 KiB. Requests, larger results and multipart results retain the previous path. This combines the parts of **one response**, not results from multiple requests.

For a 256-line move on `planprojection.bim`, instrumentation counted 256 metadata messages plus 256 binary messages before the change and 256 combined messages afterward. The request count stayed at 256. Ordinary, one-highlighted, all-highlighted and cleared images matched.

Two opposite-order pairs without counters measured 30 translations per size, file and version. Times are milliseconds, before → after. Delivery runs from first dispatch to last receipt. Save-to-frame runs from invoking save to the rendered frame with all edited graphics ready.

| BIM | Edits | Delivery median | Save-to-frame median | Save-to-frame p95 |
| --- | ---: | ---: | ---: | ---: |
| `planprojection` | 16 | 2.40 → 2.30 | 14.60 → 15.00 | 18.80 → 19.80 |
| `planprojection` | 128 | 10.00 → 9.20 | 29.05 → 26.10 | 32.10 → 33.00 |
| `planprojection` | 256 | 19.45 → 17.85 | 44.10 → 41.45 | 48.40 → 48.00 |
| `test_ec_4003` | 16 | 2.40 → 2.30 | 14.95 → 14.30 | 17.10 → 18.40 |
| `test_ec_4003` | 128 | 9.50 → 8.05 | 27.60 → 24.75 | 32.90 → 32.70 |
| `test_ec_4003` | 256 | 17.95 → 15.70 | 42.40 → 37.95 | 47.60 → 46.30 |

**Decision:** Keep the bounded inline path. At 256 edits, median save-to-frame fell 6.0% and 10.5% respectively. Small edits were mixed: both 16-edit p95s rose. Do not generalize the result to steady-state redraw, browser IPC or larger payloads.

The [loopback test](./src/test/backend/ElectronIpcTransport.test.ts) failed before the change and checked inline, large backing buffer, multipart and empty results. The original run passed Electron build, lint, API extraction, 17 package tests and 41 full-stack tests with one existing skip. Picks, pan, restoration, deletion and scope exit passed. [Original experiment and validation](../frontend/RENDERING-LEDGER.md#coalesce-each-small-electron-response-into-one-ipc-message).

## 2. Locate the remaining wait

**Historical baseline at `1e0d014f2ca`, not another transport change.** The [authoring breakdown](../frontend/RENDERING-RESEARCH.md#where-the-time-went) covers 40 translations of 256 lines per Electron fixture, excluding initial insertion. All moves issued 256 requests and picked all 257 IDs including the seed. Medians in ms:

| BIM | Save call | Save start to first dispatch | First dispatch to last receipt | Last receipt to complete frame | Save start to complete frame |
| --- | ---: | ---: | ---: | ---: | ---: |
| `planprojection` | 15.30 | 18.40 | 17.90 | 4.85 | 41.90 |
| `test_ec_4003` | 15.90 | 17.65 | 16.05 | 2.60 | 39.15 |

The save call overlaps time to first dispatch. Delivery includes scheduling, native generation, IPC and concurrent frontend work. Do not add the medians or count the entire delivery interval as removable Electron overhead.

**Decision:** Measure replay against real generation before choosing a transport change. For scale, removing 5 ms from the critical path of a 39.15 ms frame would yield 34.15 ms (1.15×). That is arithmetic, not evidence that IPC costs 5 ms. Likewise, 256 results in full groups of eight would require 32 response envelopes, and 64 backend-served static tiles could take 64 instead of 128 RPC calls. Neither count predicts latency.

No results have been recorded yet for cross-request grouping, single-round-trip tile delivery, direct receive completion, buffer reuse, threshold changes, byte budgets or a dedicated channel.
