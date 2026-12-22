# Experiment F: Partially Visible Dynamic GPU Batches

Baseline: `perf/frontend-rendering-reduction` at `b7e110decf7`.
Target: `core/frontend/src/internal/render/webgl/DynamicBatches.ts` (`Group.match` and `groupDynamicGraphics`).
Environment: Headless Chromium via `@vitest/browser-playwright` (`--maxWorkers=1`), WebGL renderer `WebKit WebGL`, `EXT_disjoint_timer_query_webgl2 = false` (no driver GPU timer queries; GPU cost inferred from synchronized 1×1 `readImageBuffer` minus CPU submission).

## Decision

1. **Kept (small, strictly local, zero global tracking):**
   - Store `Member.groupIndex` (group-local membership slot index maintained in `Member.join`, `Group.replace`, and `Group.dispose`) and check `entry === this._entries[memberIdx]` in `Group.match` before calling `memberOf(entry)` / `compatiblePlacement(entry)` or scanning `this.members`.
   - In `groupDynamicGraphics`'s lazy `getSelected()`, scan only live compacted outputs (`entries[start..dst)`) and remaining unprocessed entries (`entries[i..entries.length)`) instead of re-scanning stale overwritten slots (`entries[dst..i)`), and extract plain `Batch` element IDs with `indexOf("_")`/`slice` instead of `split("_", 1)[0]`.
   - Preserves plain `Batch` and mixed-detail conflict checks, precision, depth, picking, tile IDs, highlight, feature appearance overrides, and selection order without a global registry. Each member stores one extra number, written when it joins or leaves a group.
2. **Rejected (global per-`RenderSystem` live-member registry pilot):**
   - A `WeakMap<RenderSystem, ...>` registry tracking live `Member` counts per `elementId` eliminated `Map` construction during conflict-free partial pans (4.4×–12.0× faster `groupDynamicGraphics` CPU, 0.54–1.19 ms → 0.05–0.26 ms at 20k–30k elements), but was **rejected** because it introduces global cross-call lifecycle state coupled to `Member` construction/disposal (+7.0 ms on 30k creates, +0.9 ms on 30k disposes), depends on every caller properly disposing `Member`s, and does not change Chromium rAF frame cadence (~16.4 ms vsync-capped).
3. **Rejected (skipping plain `Batch` or mixed-detail checks / grouped-LOD-only counters):**
   - Unsound: a plain `Batch` or alternate-LOD `Member` in `entries` can share an `elementId` with an offscreen member of a partial group.

## Controlled Chromium ABBA Benchmarks

### 1. Kept small local change vs `b7e110decf7` (20k elements, 10 groups, ABBA 2× launches, 20 samples × 16 reps/sample)

Medians / p95 in **ms** per `groupDynamicGraphics` call (`full` = all 20,000 visible; `edge1_first` = drop first 100 of group 0; `edge1_last` = drop last 100 of group 9; `stride2` = every 2nd element across all 10 groups; `rtc` = pure-translation `Branch`-wrapped members):

| Workload (20,000 elements) | Baseline `b7e110decf7` med / p95 (ms) | Kept local change med / p95 (ms) | Speedup |
| --- | ---: | ---: | ---: |
| `20k_full` (control) | 0.0187 / 0.0282 | 0.0187 / 0.0313 | 1.00× |
| `20k_edge1_first` | 0.5375 / 0.6500 | 0.5282 / 0.6719 | 1.02× |
| `20k_edge1_last` | 0.7000 / 0.8344 | 0.3656 / 0.5281 | **1.91×** |
| `20k_stride2` | 0.4312 / 0.5031 | 0.4531 / 0.5125 | 0.95× |
| `20k_rtc_edge1_last` | 0.9875 / 1.7093 | 0.4032 / 1.1750 | **2.45×** |
| `20k_rtc_stride2` | 0.8500 / 1.0813 | 0.6531 / 0.7469 | **1.30×** |

**Interpretation:** Without global tracking, `getSelected()` still builds one per-call `Map<string, RenderGraphic>` whenever any group is partially visible, so leading-group (`edge1_first`) and non-`Branch` `stride2` partial cases remain dominated by V8 `Map.set` (~0.45–0.53 ms at 20k). When earlier full groups have already compacted in place (`edge1_last`), avoiding double-insertion of stale slots saves **1.91×–2.45×**, and `groupIndex` + `_entries` fast matching saves **1.30×** on `Branch`-wrapped `rtcCenter` partial views.

### 2. Baseline scaling & rejected global-registry pilot (10k–30k elements, ABBA 2× launches, 24 samples × 20 reps/sample)

Recorded for reference on why the per-call `Map` build dominates partial views and what a global registry bought vs cost:

| Workload | Baseline med / p95 (ms) | Baseline `Map` set/get | Rejected global pilot med / p95 (ms) | Pilot `Map` set/get |
| --- | ---: | ---: | ---: | ---: |
| `10k_full` (control) | 0.0100 / 0.0175 | 0 / 0 | 0.0100 / 0.0200 | 0 / 0 |
| `10k_edge1_95pct` | 0.2662 / 0.3150 | 9,900 / 2,048 | 0.0525 / 0.0750 | 0 / 0 |
| `20k_full` (control) | 0.0188 / 0.0350 | 0 / 0 | 0.0175 / 0.0300 | 0 / 0 |
| `20k_edge1_95pct` | 0.6213 / 0.6850 | 19,900 / 2,048 | 0.1000 / 0.1150 | 0 / 0 |
| `20k_allPartial_stride2` | 0.6550 / 0.7075 | 10,000 / 20,000 | 0.0975 / 0.1050 | 0 / 0 |
| `30k_full` (control) | 0.0250 / 0.0325 | 0 / 0 | 0.0250 / 0.0325 | 0 / 0 |
| `30k_edge1_95pct` | 0.8987 / 0.9850 | 29,900 / 2,048 | 0.1425 / 0.1575 | 0 / 0 |
| `30k_allPartial_stride2` | 1.1300 / 1.2325 | 15,000 / 30,000 | 0.1400 / 0.1500 | 0 / 0 |
| `20k_rtc_edge1_plus50Batches` | 0.8450 / 0.9275 | 19,950 / 2,048 | 0.1338 / 0.1475 | 50 / 100 |
| `20k_rtc_stride2_with500CachedLods` | 1.1488 / 1.3450 | 10,000 / 20,000 | 0.2600 / 0.2850 | 500 / 5,500 |

Lifecycle overhead of the rejected global pilot (30,000 `Member`s): create **39.60 → 46.60 ms**, dispose **0.40 → 1.30 ms**.

### 3. Whole-frame WebGL context (20k elements, 512×512 `ScreenViewport`, ABBA)

| State | Baseline `group` / CPU / sync / rAF (ms) | Rejected pilot `group` / CPU / sync / rAF (ms) |
| --- | ---: | ---: |
| `webgl_20k_full` | 0.000 / 3.175 / 4.675 / 16.43 | 0.050 / 3.025 / 4.475 / 16.15 |
| `webgl_20k_edge1_95pct` | 0.700 / 3.800 / 5.775 / 16.48 | 0.100 / 3.050 / 4.525 / 16.45 |
| `webgl_20k_stride2_50pct` | 1.075 / 4.075 / 6.150 / 16.70 | 0.125 / 3.200 / 5.200 / 16.40 |

## Correctness Verification

Focused tests added in `core/frontend/src/test/render/webgl/DynamicBatches.test.ts` (all 10 tests pass in headless Chromium):
- Plain `Batch` conflicts (direct after partial group, `Branch`-wrapped before partial group) dissolve partial groups; non-conflicting plain `Batch`es and unselected cached alternate LODs do not dissolve partial groups and preserve selection order.
- Out-of-order subsets dissolve existing groups rather than silently reusing them.
- Real WebGL 64×64 `ScreenViewport` test with rebased `rtcCenter` quads at distinct depths comparing partial-frustum grouped rendering against ungrouped baseline: byte-for-byte RGBA match, exact `Pixel.Data` (`elementId`, `tileId`, `distanceFraction`, `type`), highlight (`hilited.elements`), feature appearance overrides (hide + recolor), and mixed-detail dissolution when an alternate LOD enters the view.

## Limitations & Residual Risks

- Headless Chromium lacked `EXT_disjoint_timer_query_webgl2`, so GPU time was estimated via synchronized pixel readback rather than hardware timer queries, and rAF cadence was vsync-capped near 16.4 ms.
- Without global tracking, leading-group partial pans (`edge1_first`) and non-`Branch` `stride2` views still spend ~0.45–0.53 ms at 20k elements building the per-call `selected` `Map`; only trailing-group partial pans (`edge1_last`, 1.91×–2.45×) and `rtcCenter` partial views (`1.30×`) improve materially.
- The isolated batch measurements exclude Electron, saving and backend work. Run `rushx test src/test/render/webgl/DynamicBatches.test.ts src/test/tile/DynamicIModelTile.test.ts --maxWorkers=1` from `core/frontend` to check rendering and selection.
