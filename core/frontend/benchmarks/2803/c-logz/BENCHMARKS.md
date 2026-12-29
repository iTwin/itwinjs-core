# `c-logz` Benchmarks

- **Slice:** `c-logz` (Adaptive LogZ + perspective point-cloud EDL depth guard)
- **Epoch:** `2803-b53b798571eb-20261229-143037`
- **Base (`BASE` = `M`):** `b53b798571eb82e20d72abd622f94a4ebd733224`
- **Measured implementation:** `c126d783ce83` against `b53b798571eb`. The results cover this change alone.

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
| House View 4 before zoom | GPU time (ms) | 16.165 | 15.248 | −5.7% | Small difference |
| House View 4 after spaced zoom | GPU time (ms) | 21.860 | 16.044 | −26.6% | Lower on this device |
| layers-64 | GPU time (ms) | 58.309 | 24.296 | −58.3% | Lower on this device |
| House View 4 rapid wheel | Median / p95 / worst (ms) | 33.43 / 45.24 / 84.67 | 33.35 / 35.68 / 192.75 | Worst +108.08 ms | No latency win claimed |
| Extents | Median spawn to completed scene (ms) | 2,104 | 2,188 | +84 | Inconclusive |
| Plant | Median spawn to completed scene (ms) | 2,545 | 2,528 | −17 | Inconclusive |

Run `P02`, blocks 1–5: five alternating ABBA/BAAB blocks on each of five fixtures, 10 launches per revision per fixture. All 100 launches completed with no reported GL errors, JS exceptions, failed tiles or GPU sample warnings. The separate reference pair is not pooled. The host used Apple M4 Max, Electron 45.7.0, native 5.17.33, DPR 2 and a 1280×900 window. Both revisions used the same external read-only measurement tools and fresh profiles and fixture copies.

GPU times are medians of per-launch GPU Total p50s. House View 4 used 8 warmup and 48 measured frames per sample. Wheel statistics pool 24 dispatch-to-next-animation-frame intervals per launch (240 per revision), not physical presentation times. The candidate's worst interval was the first tick of one launch. The initial same-build pilot also had a first tick over 300 ms. No cause was established.

## Limitations & Coverage

- The initial same-build pilot reached different zoom endpoints after rapid wheel input. We excluded those zoom timings. For both revisions, we timed the rapid burst separately, reopened View 4 and replayed 24 ticks spaced 250 ms apart before measuring steady frames. Settled thumbnails and pick IDs matched, but the probe did not expose exact frustum coordinates. Treat zoom comparisons as visually matched, not proof of identical frusta.
- Two corrected same-build blocks gave zoomed GPU medians of 22.154 and 21.774 ms across the two labels. Startup varied considerably. The scene-ready metric is not time to first presentation.
- Automated WebGL unit tests verified on macOS Chromium (Playwright/Vitest); Windows, Linux, and cross-browser coverage (including Intel HD 620/630 early-Z workaround hardware verification) remain **outstanding**.
