# Slice `f1-cloud-return` — Benchmarks

- **Status**: `pending` (awaiting host-serialized operator measurement under §4; no timings run in this worktree)
- **Base SHA**: `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Branch**: `perf/2803-b53b798571eb-20261229-143037/f1-cloud-return`
- **Affected package**: `@itwin/core-frontend`

## Workload & Controls

1. **Loopback HTTP cloud-cache return workload (primary)**:
   - Real `CloudStorageCacheChannel` and storage download against a loopback HTTP server serving 64 KiB tile payloads with 80 ms response delay and 40 ms simulated read/decode.
   - Cells: 3, 6, and 12 tiles; `no-store` and `cacheable` headers; pan away at 15 ms, return at 35 ms (plus 6-tile `no-store` return at 90 ms during decode), refreshing missing tiles every 16 ms across 5 runs with fresh URLs per iteration.
   - **Primary metrics & expected direction**:
     - HTTP requests & transferred payload bytes: reduced by ~50% on unsaturated `no-store` return cells (3 and 6 tiles); unchanged on already-saturated 12-tile cell and browser-cached `cacheable` cells.
     - Decode calls: reduced by ~50% on unsaturated `no-store` and `cacheable` cells (3 and 6 tiles).
     - Returning-user notification rate: 5/5 runs notified across all cells.
     - Ready time (ms): secondary guardrail (primary gain is duplicate transfer/decode elimination and reliable notification, not a latency claim).
2. **Startup smoke comparison**:
   - Standard matched control vs candidate startup smoke block per §4 (no startup regression expected; no cold-boot path altered).

## Results

| Metric / Cell | Base (`b53b798571eb`) | Candidate (`f1-cloud-return`) | Status |
| --- | --- | --- | --- |
| Loopback HTTP returning-cloud-tiles suite | pending | pending | pending |
| Startup smoke comparison | pending | pending | pending |

## Limitations

- Measures loopback HTTP tile downloads and unit tests only; no remote cloud storage service or WAN latency is measured.
- Does not change RPC, IPC, or dynamic tile scheduling.
