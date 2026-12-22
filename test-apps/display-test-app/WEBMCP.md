# Driving DTA with WebMCP

Display Test App (DTA) includes an **opt-in WebMCP page adapter** that registers structured viewport, diagnostics, navigation, benchmark, and controlled editing tools on `document.modelContext`. It stays disabled by default. Build DTA and `core-frontend` from the same revision to use the experimental rendering controls.

Use [DTA macros](./GUIDE.md#macros-and-command-discovery) for a fixed sequence of key-ins, and Playwright or the bundled CDP driver ([`scripts/webmcp-driver.mjs`](./scripts/webmcp-driver.mjs)) for launching, invoking tools, saving screenshots, and comparing benchmark reports.

## Enabling WebMCP

### Chrome (browser DTA)

1. Build and start the browser servers with `IMJS_ENABLE_WEBMCP=1` (or append `?webmcp=1` to the page URL):

```bash
cd test-apps/display-test-app
rushx build
IMJS_STANDALONE_FILENAME=/tmp/JoesHouse-copy.bim IMJS_ENABLE_WEBMCP=1 rushx start:servers
```

2. Launch Chrome with experimental WebMCP flags and a debugging port:

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --user-data-dir=/tmp/dta-webmcp-profile \
  --enable-features=WebMCP,WebMCPTesting \
  --remote-debugging-port=9225 \
  "http://localhost:3000"
```

### Electron (desktop DTA)

Set `IMJS_ENABLE_WEBMCP=1` when launching Electron DTA. `DtaElectronMain.ts` automatically appends `--enable-features=WebMCP,WebMCPTesting` before `app` is ready and, for built (non-Vite) runs, serves `lib/` over an isolated loopback origin with `Origin-Agent-Cluster: ?1` so Chromium allows `document.modelContext` (which Chromium blocks on custom `electron://` origins where `document.domain` is enabled).

```bash
cd test-apps/display-test-app
IMJS_STANDALONE_FILENAME=/tmp/JoesHouse-copy.bim \
IMJS_NO_DEV_TOOLS=1 \
IMJS_NO_ELECTRON_AUTH=1 \
IMJS_ENABLE_WEBMCP=1 \
  ./node_modules/.bin/electron ./lib/backend/DtaElectronMain.js --remote-debugging-port=9223
```

If a host does not expose `document.modelContext` or rejects access with a `SecurityError`, DTA logs a warning and continues starting normally. All tool registrations are aborted automatically on `IModelApp.onBeforeShutdown`, `beforeunload`, and `pagehide`.

## Registered Tools

### Read-only viewport and rendering diagnostics (`src/frontend/WebMcp.ts`)

| Tool | Purpose |
| --- | --- |
| `dta_view_status` | Report open viewports, selected viewport ID, view metadata, read-only state, and tile loading counts. |
| `dta_list_views` | Enumerate available persistent public and private views in the iModel. |
| `dta_wait_for_scene` | Bounded wait for tile trees and tile requests (`completed`, `timeout`, `disposed`, `cancelled`, or `incomplete`). |
| `dta_tile_stats` | Read `TileAdmin.statistics` and per-viewport tile counts (with optional cumulative stats reset). |
| `dta_gpu_memory` | Collect `RenderMemory.Statistics` across `all`, `viewport`, `viewedTileTrees`, `selectedTiles`, `allTileTrees`, `renderTarget`, or `system`. |
| `dta_pick_element` | Read rendered pixel feature data at CSS or normalized (`0..1`) coordinates with HiDPI device-pixel conversion. Pass `asyncRead: true` for a deferred WebGL readback. With `asyncRead` explicitly set to `true` or `false`, the response includes `submitMs` and `elapsedMs`. |

### Camera, navigation, display, and image capture (`src/frontend/WebMcpNavigation.ts`)

| Tool | Purpose |
| --- | --- |
| `dta_open_view` | Switch a viewport to a persistent view by `viewId` or `viewName`. |
| `dta_clone_view` | Clone an open DTA viewer window, optionally docking (`left`, `right`, `top`, `bottom`, `full`) and syncing views. |
| `dta_set_camera` | Apply a reproducible 3D camera (`eye`, `target`, `up`, `lensAngleDegrees`) via `ViewState3d.lookAt`. |
| `dta_fit_view` | Fit visible geometry, optionally rotating to a standard orientation (`top`, `iso`, `front`, etc.). |
| `dta_set_render_mode` | Change `RenderMode` (`wireframe`, `hiddenLine`, `solidFill`, `smoothShade`) and optional `visibleEdges`/`shadows`. |
| `dta_set_highlight` | `replace`, `add`, `remove`, or `clear` highlighted element IDs. |
| `dta_capture_image` | Capture a viewport PNG `dataUrl` (optionally resized and after waiting for scene completion). |

### Performance measurement and benchmarks (`src/frontend/WebMcpBenchmarks.ts`)

| Tool | Purpose |
| --- | --- |
| `dta_benchmark_rpc` | Encode and decode `count` synthetic placements (1–10,000, default 256) for `iterations` samples (1–50, default 10) after one warmup. Checks each round trip outside the timed interval. Reports JSON bytes and encode/decode times in milliseconds, **not** network or save latency. No open model required. |
| `dta_measure_frames` | Enable continuous rendering for a bounded frame window, collect `FrameStats` and wall-clock intervals, and restore `continuousRendering`. With one open viewport, `gpu: true` also collects available WebGL timer queries in milliseconds (`null` if unsupported). |
| `dta_run_benchmark` | Run a predefined workload (`steady_frames`, `camera_orbit`, `render_modes`, or `highlight_sweep`), restore view/flags/highlights, and return a schema-v1 JSON report. |
| `dta_render_experiments` | Inspect, replace, or reset the experimental settings of one viewport. |

### Rendering experiments

See the [Track A benchmark results](./BENCHMARKS.md#5-track-a-rendering-experiments) for the reference measurements, image checks and limitations.

After building DTA, run the following commands from `test-apps/display-test-app`. Each launches Electron with a new temporary standalone iModel, not an existing user file. The runner prints the directory containing the iModel, screenshots, log and `results.json`. Remove it when finished.

```bash
node scripts/render-experiments.mjs
node scripts/render-experiments.mjs --stress
node scripts/render-experiments.mjs --stress --reverse
IMJS_GPU_MEMORY_LIMIT=67108864 node scripts/render-experiments.mjs --stress
node scripts/render-experiments.mjs --house
```

The normal fixture contains 16 layers of spheres and one opaque shelf; `--stress` uses 64 layers. `--house` instead runs stationary and pick checks against a temporary copy of `test-models/JoesHouse.bim` in its saved view. The script compares steady redraws, a camera orbit, and 15 paired picks. `--reverse` reverses the order of the WebGL pass trials between the two control measurements. It checks settled images against the control, except when an explicit tile budget permits lower detail. The fixture intentionally has substantial occlusion. It is not a substitute for an actual mesh export.

To run one experiment manually on a DTA viewport, use `dta_render_experiments` with `action: "set"` and any of these options. Each call replaces the previous settings; omitted flags are off. Use `action: "status"` for counters and `action: "reset"` to restore the original viewport settings. Closing the viewport or unregistering WebMCP also ends the trial.

| Option | Behavior and trade-off |
| --- | --- |
| `motionLod` | Double the tile-size modifier during motion, up to 4× on slow frames. Restores after 250 ms without camera changes. Small details can disappear while moving. |
| `motionResolution` | Render at 75% or 50% of the starting device pixel ratio during motion. Resizing buffers has a cost. |
| `tileBudgetMiB` | Adjust refinement in powers of two up to 8× based on selected and ready tile bytes. This is a soft target, not a cap on total GPU memory. It can lower detail while stationary. |
| `depthPrepass` | Replay general opaque draws with color writes disabled before drawing color. This preserves shader discards but doubles vertex work. |
| `occlusion` | Prototype for static redraws only. Sample up to 128 opaque surface draws using nonblocking occlusion queries. Recheck periodically and discard history on scene changes. Do not use for animated or mutable scenes. |
| `nativeOitClear` | Clear the two order-independent transparency attachments directly instead of drawing a full-screen quad. Transparency remains enabled. |

The tile budget changes what the viewport selects. `IMJS_GPU_MEMORY_LIMIT` separately limits unselected cached tile content. Compare `tileBytes` with `memory.totalBytes` and `tileDelta` in the report: selecting coarser tiles can increase total memory until older tiles are evicted, and aggressive eviction can force extra requests when restoring full detail.

Deferred picks return a snapshot of the submitted frame. They can reduce main-thread blocking while increasing response time. They do not change the synchronous `Viewport.readPixels` contract. GPU timer queries can arrive late or be discarded; inspect each metric's sample count. Compare wall time separately from GPU timings.

### Controlled editing on disposable BIMs (`src/frontend/WebMcpEditing.ts`)

Editing tools are **not registered** unless `IMJS_ENABLE_WEBMCP_EDITING=1` is set in the environment (URL query parameters never unlock editing). Even when registered, every editing tool enforces runtime guards requiring:

1. `IMJS_ENABLE_WEBMCP_EDITING=1`
2. A writable `BriefcaseConnection` (`IMJS_READ_WRITE=1`)
3. A disposable file path (inside an OS temp directory, or containing `-disposable` / `_disposable` / `-scratch` / `_scratch`, or matching `IMJS_WEBMCP_EDITING_ALLOW_MODEL`; paths inside `test-models/` are always rejected)

| Tool | Purpose |
| --- | --- |
| `dta_edit_scope` | Inspect, enter, or exit `GraphicalEditingScope`. |
| `dta_edit_check_changes` | Check `elementIds` (up to 50,000) against the active scope’s accumulated geometry changes. Reports insert, update, delete and missing counts for unique requested IDs, plus up to 25 missing IDs. This does not prove that the last save changed them or that their graphics are visible. |
| `dta_edit_seed_elements` | Insert a deterministic grid of `Generic:PhysicalObject` elements, save, and report insert/save/scene timings. |
| `dta_edit_move_elements` | Translate elements across `iterations`, reporting save-to-frame latency and `TileAdmin` request deltas. Set `verifyFrame: true` to check sampled IDs. Add `waitForScene: false` to [observe ordinary frames](./BENCHMARKS.md#9-observe-ordinary-edit-frames) without requesting redraws. See [verification limits](./BENCHMARKS.md#4-reproducing--comparing-runs). |
| `dta_edit_verify_elements` | Verify element existence/origins via ECSQL and optionally confirm rendered pickability via `readPixels`. |

## Driver CLI and Regression Comparison

`scripts/webmcp-driver.mjs` connects to Chrome or Electron over CDP (no extra npm dependencies):

```bash
# Discover registered tools
node scripts/webmcp-driver.mjs list --port 9223

# Invoke a tool and save a viewport screenshot
node scripts/webmcp-driver.mjs call dta_capture_image --port 9223 --args '{"width":640,"height":400}' --save-png /tmp/view.png

# Run a repeatable benchmark and save JSON
node scripts/webmcp-driver.mjs benchmark steady_frames --port 9223 --frames 60 --warmup 10 --out /tmp/baseline.json

# Compare two benchmark reports (exits with code 2 if any metric regresses past --threshold %)
node scripts/webmcp-driver.mjs compare /tmp/baseline.json /tmp/candidate.json --threshold 5
```

## Testing

Run the isolated unit test suite (adapter lifecycle, diagnostics, navigation, benchmarks, editing guards, and regression comparator):

```bash
cd test-apps/display-test-app
rushx test:webmcp
```
