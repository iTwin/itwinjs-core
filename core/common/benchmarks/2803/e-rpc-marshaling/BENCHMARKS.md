# Slice Benchmarks: `e-rpc-marshaling`

- **Issue:** iTwin/itwinjs-backlog#2803
- **Base SHA:** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (no timed runs performed in writer worktree; queued for benchmark operator)

## Workload

1. **Primary (codec microbenchmark, Node, no network/DB):**
   - 256 and 10,000 placement JSON payloads (reviver-skip path without `"isBinary"`/`\u` markers)
   - 256 x 1 KiB chunked binary round-trip (`WireFormat` per-call state)
   - Single-chunk large `Uint8Array` deserialize with `ownedData = true` vs unowned copy path
2. **Guardrail (Electron DTA smoke):**
   - Startup + 1/16/256 edit smoke comparison on Electron DTA to verify no regression.
   - Distinguish codec microbenchmark from DTA wall time; do not claim routine Electron DTA edit speedup from this slice alone.

## Measurements

| Commit | Workload | Base | Candidate | Status |
| --- | --- | --- | --- | --- |
| Commit 1 (`40cf773a0f2` — Skip RPC JSON reviver walks without binary markers and isolate per-call state) | Node codec microbenchmark + DTA smoke | `pending` | `pending` | `pending` |
| Commit 2 (`Reuse owned full-buffer Uint8Array once on single-chunk RPC responses`) | Node codec microbenchmark (incl. large owned single-chunk) + DTA smoke | `pending` | `pending` | `pending` |

## Limitations

- All timings remain `pending` until executed sequentially by the designated benchmark operator under the host lock.
- Windows/Linux and cross-browser coverage are not inferred from macOS unit/Electron runs.
