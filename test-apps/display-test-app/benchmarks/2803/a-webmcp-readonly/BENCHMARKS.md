# `a-webmcp-readonly` Benchmark Record

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Slice:** `a-webmcp-readonly` (Lane A — DTA read-only WebMCP harness)
- **Status:** `pending` (no timed measurements run in writer worktree; coordinator owns host-wide benchmark queue)

## Workload & Parity Scope

- **Classification:** Instrumentation / measurement harness only (`test-apps/display-test-app`). Claims **no** rendering speedup; proves opt-in capability parity on `BASE`, default-off zero-registration behavior, and zero calls to unavailable oracle SDK APIs.
- **Planned parity workload (coordinator queue):** Launch built Electron DTA on a disposable copy of `test-apps/display-test-app/test-models/JoesHouse.bim`:
  1. `IMJS_ENABLE_WEBMCP` unset: normal startup, zero WebMCP tools registered.
  2. `IMJS_ENABLE_WEBMCP=1`: `webmcp-driver.mjs list` returns 16 read-only/navigation/benchmark tools (zero editing tools, zero Track A tools); `dta_wait_for_scene`, `dta_measure_frames` (`gpu: true`), `dta_gpu_memory`, `dta_pick_element` (`asyncRead: false`), and `dta_benchmark_rpc` succeed.

## Commit Log

- Commit 1: Add opt-in WebMCP page adapter and 6 read-only diagnostic tools (`dta_view_status`, `dta_list_views`, `dta_wait_for_scene`, `dta_tile_stats`, `dta_gpu_memory`, sync `dta_pick_element`). Measurements: `pending`.
- Commit 2: Add 7 WebMCP navigation, camera, render-mode, highlight, and image-capture tools (`dta_open_view`, `dta_clone_view`, `dta_set_camera`, `dta_fit_view`, `dta_set_render_mode`, `dta_set_highlight`, `dta_capture_image`). Measurements: `pending`.
- Commit 3: Add 3 WebMCP benchmark tools (`dta_benchmark_rpc`, `dta_measure_frames` with optional `gpu: true` GLTimer support, `dta_run_benchmark` with pooled per-frame percentiles). Total registered tools: 16. Measurements: `pending`.
- Commit 4: Add Electron WebMCP loopback host (`Origin-Agent-Cluster: ?1` + `WebMCP,WebMCPTesting` switches) and zero-dependency CDP driver CLI (`scripts/webmcp-driver.mjs`). Measurements: `pending`.
