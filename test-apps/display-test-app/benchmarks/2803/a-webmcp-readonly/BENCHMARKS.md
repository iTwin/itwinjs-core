# `a-webmcp-readonly` Benchmark Record

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Slice:** `a-webmcp-readonly` (Lane A — DTA read-only WebMCP harness)
- **Status:** Parity passed on macOS at `12190a97ea2f` (run `P07`).

## Workload & Parity Scope

- **Classification:** Instrumentation / measurement harness only (`test-apps/display-test-app`). Claims **no** rendering speedup; proves opt-in capability parity on `BASE`, default-off zero-registration behavior, and zero calls to unavailable oracle SDK APIs.
- **Parity workload:** Launch the production Electron DTA build on a disposable copy of `test-apps/display-test-app/test-models/JoesHouse.bim`:
  1. `IMJS_ENABLE_WEBMCP` unset: normal startup, zero WebMCP tools registered.
  2. `IMJS_ENABLE_WEBMCP=1`: `webmcp-driver.mjs list` returns 16 read-only/navigation/benchmark tools (zero editing tools, zero Track A tools); `dta_wait_for_scene`, `dta_measure_frames` (`gpu: true`), `dta_gpu_memory`, `dta_pick_element` (`asyncRead: false`), and `dta_benchmark_rpc` succeed.

## Results

All seven parity launches passed with separate fixture copies and profiles. The candidate registered no tools with the flag unset or set to `0`. With the flag enabled, the driver listed 6 diagnostic, 7 navigation and 3 benchmark tools. No editing tools appeared even when the editing flag was set on a writable copy. The tool inventory, view list and GPU timer support matched the common subset of the control and reference harnesses. All 11 pick IDs matched each comparator.

The control used an external adapter because master does not include WebMCP. A separate startup smoke comparison used two alternating four-launch blocks for each of House, Plant, Extents and JoesHouse (32 launches), plus 8 reference launches. All completed without reported GL errors, JS exceptions, failed tiles or GPU sample warnings. Startup differences changed direction between blocks on all four fixtures. These results establish tool parity, not a startup or rendering speedup.

Environment: Apple M4 Max, Electron 45.7.0, native 5.17.33, 1280×900 window, DPR 2. Run `rushx test:webmcp` in `test-apps/display-test-app` for the automated checks (19 passed).
