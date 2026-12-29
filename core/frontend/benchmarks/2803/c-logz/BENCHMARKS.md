# `c-logz` Benchmarks

- **Slice:** `c-logz` (Adaptive LogZ + perspective point-cloud EDL depth guard)
- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Status:** `pending` (awaiting host-serialized operator benchmark run under `.electron-dta-benchmark.lock`; no oracle numbers borrowed)

## Planned Workload & Controls

- **Primary workload:** House View 4 — default and zoomed views with matched settled frusta, comparing `BASE` vs `c-logz` (ABBA/BAAB blocks, sequential Electron launches, Track A off, same native binary, 1280×900 window, DPR, flags, camera, warmups, frame counts, and fixture hashes).
- **Startup smoke:** `Extents_Modelsoutside` / `Plant` startup smoke check (escalate to full startup block if a repeated regression appears; note `c-logz` adapts eagerly onto `BASE`'s `VariedTechnique` so startup shader-source construction cost should be watched).
- **Primary metric & expected direction:** GPU frame time (median of launch p50s **and** worst wheel intervals) expected to decrease on views with `near/far >= ViewingSpace.nearScaleNonLog24` (where non-LogZ shaders omit `gl_FragDepth` writes and keep hardware early-Z active).
- **Correctness checks & guardrails:**
  - Clipping planes (clipped non-LogZ and LogZ variants).
  - Depth precision / z-fighting at extreme depth ratios (`near/far < ViewingSpace.nearScaleNonLog24` switches to LogZ).
  - Transparency / OIT and Ambient Occlusion depth reconstruction (`u_depthBuffer` vs linear depth).
  - Perspective point-cloud Eye-Dome Lighting (EDL) depth comparison (`Target.useLogZ` stays enabled when `RenderPass.PointClouds` has commands in perspective views).
  - Linked-model picks and blanking-region polygon offset when LogZ is inactive.

## Measurements

| Workload | Metric | BASE (`b53b798571eb`) | `c-logz` | Delta | Verdict |
| --- | --- | --- | --- | --- | --- |
| House View 4 (default) | GPU frame time p50 / worst wheel | pending | pending | pending | pending |
| House View 4 (zoomed, matched frusta) | GPU frame time p50 / worst wheel | pending | pending | pending | pending |
| Startup smoke | spawn → WebMCP ready → scene ready | pending | pending | pending | pending |

## Limitations & Coverage

- Timed host measurements: **pending** (owned by single benchmark operator).
- Automated WebGL unit tests verified on macOS Chromium (Playwright/Vitest); Windows, Linux, and cross-browser coverage (including Intel HD 620/630 early-Z workaround hardware verification) remain **outstanding**.
