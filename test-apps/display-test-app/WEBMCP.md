# Driving DTA with WebMCP

Display Test App (DTA) includes an **opt-in WebMCP page adapter** that registers structured viewport, diagnostics, navigation, benchmark, and controlled editing tools on `document.modelContext`. It stays disabled by default and requires no changes to `core-frontend`, `core-electron`, or native code.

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
| `dta_pick_element` | Read rendered pixel feature data at CSS or normalized (`0..1`) coordinates with HiDPI device-pixel conversion. |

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
| `dta_measure_frames` | Enable continuous rendering for a bounded frame window, collect `FrameStats` and wall-clock intervals, and restore `continuousRendering`. |
| `dta_run_benchmark` | Run a predefined workload (`steady_frames`, `camera_orbit`, `render_modes`, or `highlight_sweep`), restore view/flags/highlights, and return a schema-v1 JSON report. |

### Controlled editing on disposable BIMs (`src/frontend/WebMcpEditing.ts`)

Editing tools are **not registered** unless `IMJS_ENABLE_WEBMCP_EDITING=1` is set in the environment (URL query parameters never unlock editing). Even when registered, every editing tool enforces runtime guards requiring:

1. `IMJS_ENABLE_WEBMCP_EDITING=1`
2. A writable `BriefcaseConnection` (`IMJS_READ_WRITE=1`)
3. A disposable file path (inside an OS temp directory, or containing `-disposable` / `_disposable` / `-scratch` / `_scratch`, or matching `IMJS_WEBMCP_EDITING_ALLOW_MODEL`; paths inside `test-models/` are always rejected)

| Tool | Purpose |
| --- | --- |
| `dta_edit_scope` | Inspect, enter, or exit `GraphicalEditingScope`. |
| `dta_edit_seed_elements` | Insert a deterministic grid of `Generic:PhysicalObject` elements, save, and report insert/save/scene timings. |
| `dta_edit_move_elements` | Translate elements across `iterations`, reporting per-iteration and summary save-to-frame latency plus `TileAdmin` request deltas. |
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
