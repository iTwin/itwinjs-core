# `a-webmcp-readonly` Rendering Handoff & Decisions

- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Slice:** `a-webmcp-readonly`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Affected published packages:** None (`display-test-app` has `"shouldPublish": false`).

## Decisions & Scope Boundaries

- **Default-off opt-in:** WebMCP registration runs only when `IMJS_ENABLE_WEBMCP` (truthy) or `?webmcp=1|true` is set; absent or `SecurityError`-throwing `document.modelContext` degrades cleanly with a warning.
- **Bootstrap & SDK untouched:** `DisplayTestApp.ts` retains master's two-phase startup (no `NullRenderSystem` bootstrap hunk, owned by Lane H). Zero changes to `core/*` or any published package.
- **Track A & Lane D opt-ins omitted:** `configureRenderExperiments`, `dta_render_experiments`, and `readPixelsAsync` are not imported or registered. `dta_pick_element` preserves `asyncRead: false` synchronous timing parity (`submitMs`, `elapsedMs`) and throws `WebMcpError("UNSUPPORTED", ...)` when `asyncRead: true`.
- **Editing excluded:** `WebMcpEditing.ts`, `enableWebMcpEditing`, and `webMcpEditingAllowModel` belong to dependent slice `a-webmcp-editing`.

## Limitations & Status

- Commit 1 adds the adapter, opt-in config flag, `DisplayTestApp.ts` hook, 6 read-only diagnostic tools, and unit tests.
- Commit 2 adds `WebMcpNavigation.ts` (7 navigation/camera/render-mode/highlight/capture tools with lifecycle cleanup of viewport view sync connections) and unit tests.
- Commit 3 adds `WebMcpBenchmarks.ts` (`dta_benchmark_rpc`, `dta_measure_frames` using master's `debugControl.isGLTimerSupported`/`resultsCallback` with type-only `GLTimerResult` import, and `dta_run_benchmark` with pooled per-frame percentiles) and unit tests.
- Commit 4 adds the opt-in Electron loopback static host (`DtaElectronMain.ts`) and CDP driver CLI + benchmark comparator (`scripts/webmcp-driver.mjs`).
- [Electron parity and startup smoke checks](BENCHMARKS.md#results) passed on macOS. Keep editing out of this change: the explicit editing flag did not register editing tools on a writable fixture. Windows, Linux and other browsers remain unverified.
