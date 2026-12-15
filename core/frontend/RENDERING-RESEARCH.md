# Client rendering research and work tracker

Use [Track A decisions](#track-a-decisions) to choose the next client experiment. Record the measurements and rejected approaches in the [rendering ledger](./RENDERING-LEDGER.md#current-measurements). The [handoff](./RENDERING-HANDOFF.md) lists the commands and checks. A prototype is not a completed optimization.

## Scope and progress

The client can avoid repeated work without reducing fidelity. Measure read-only navigation, interactive previews and authoritative save-to-frame separately. At `1e0d014f2ca` the original 344.2 ms Chromium benchmark for 256 edits measured 75.5 ms. The 100× goal is 3.44 ms. A separate Electron save alone took 16.3 ms. Faster previews do not change this constraint. Native generation and saving are out of scope.

| # | Work | Status | Acceptance check |
| ---: | --- | --- | --- |
| 1 | Index model clipping membership | Implemented | Preserve the first matching group in primary and linked views, including exemptions and catch-alls. |
| 2 | Read transform properties progressively in batches | Implemented | Reduce property calls without delaying the first preview or losing partial results. |
| 3 | Retain valid transform previews | Implemented | Replace one member without requesting unchanged graphics. Reject obsolete completions. |
| 4 | Skip obsolete dynamic graphics | Implemented | Avoid stale decode and installation without canceling temporarily unselected tiles. |
| 5 | Restrict small GPU picks to the requested rectangle | Implemented for browsers | Verify pixel identity, depth, exclusions and GL state restoration; retain a full fallback. |
| 6 | Refill static tile requests between frames | Implemented for primary cache hits | Measure idle slots, first usable view and wasted fetches during camera reversals. |
| 7 | Spatially index model references and partial dynamic groups | Dynamic groups and static root rejection implemented | Reduce visited candidates without losing unknown bounds, ordering, linked transforms or fallback. |
| 8 | Combine compatible geometry submissions | Implemented for eligible lines and meshes, including nearby translation-only placements | Preserve individual IDs, precision, LOD, partial views and progressive display. |
| 9 | Reuse unchanged scene work | Per-viewport static and dynamic selection reuse implemented | Preserve linked and custom providers, selection, requests, usage and eviction. |
| 10 | Overlap shader compilation and loading | Bounded idle submission implemented on supported drivers | Measure cold first use and warm p95. Keep synchronous fallback and exact shader variants. |

### Implementation results

1. `createModelClipLookup` now serves primary and linked views. It scans up to 32 memberships and indexes larger lists on assignment. The viewport test verifies first-match semantics and replacement. See [clip validation](./RENDERING-LEDGER.md#32-index-model-clip-membership).
2. `TransformGraphicsProvider` requests the first placement independently and groups the remaining reads by 32. The full-stack test delays and reorders the group and omits an unknown ID. See [preview measurements](./RENDERING-LEDGER.md#33-group-transform-preview-property-reads).
3. Completed briefcase previews retain unchanged owners on selection changes. A one-member swap retained 255 of 256 graphics in both local trials. See [agenda validation](./RENDERING-LEDGER.md#34-retain-completed-transform-previews).
4. Guard dynamic responses and dispose obsolete results. In the overlapping edit probe none of the 14 abandoned responses reached decode. See [request validation](./RENDERING-LEDGER.md#35-discard-superseded-dynamic-graphics).
5. Scissor ordinary small browser picks. Keep native apps on the full path after a repeated Electron slowdown. See [pick validation](./RENDERING-LEDGER.md#36-limit-small-browser-picks-to-the-device-rectangle).

6. Refill up to one extra wave of primary cache hits after successful decode. Leave misses and direct RPCs frame-based: trials raised peak decoder load. See [static scheduling validation](./RENDERING-LEDGER.md#37-refill-primary-cache-hits-after-decoding).

7. Partial views of at least 128 edits now test spatial groups before individual elements, in the original element order. See [partial-selection validation](./RENDERING-LEDGER.md#38-group-partially-visible-edits-by-location).

For [static references](./RENDERING-LEDGER.md#39-reject-offscreen-static-models-before-draw-setup), reuse each loaded tree's existing spatial bounds instead of maintaining a second index. This avoids draw setup but still visits the references.

8. [The first two trials](./RENDERING-LEDGER.md#40-reject-two-dynamic-line-batching-prototypes) failed precision, identity or memory checks. [Shared line storage](./RENDERING-LEDGER.md#44-share-gpu-storage-for-dynamic-line-segments) and [variable-length line strings](./RENDERING-LEDGER.md#46-batch-variable-length-dynamic-line-strings) introduced smaller groups. The current [batcher](./src/internal/render/webgl/DynamicBatches.ts) limits members to 64 KiB each and groups to 2,048 members and 2 MiB. It maps picks back to the source tiles. Keep the ordinary path for incompatible placements, oversized graphics and unsupported styles.

### Already done

- Read views: protected-tile lookup, WebGL resource and edge storage changes, shader variant reduction and lazy startup. See [the read benchmarks](./RENDERING-LEDGER.md#current-measurements).
- Editing: dynamic request refill (`47e90a225bb`), event-local indexing (`224355030ea`), incremental ranges and group culling (`577647d622d`), localhost binary delivery (`1affb86886e`), small Electron responses (`72964946f00`) and ID-only scene invalidation (`8244d3a8245`).
- Shared renderer: deferred override textures (`33bdd640f78`) and single-primitive pass writes plus indexed batch removal (`1e0d014f2ca`). These reduce setup and resource churn, not the number of draws.

9. [Independent viewport reuse](./RENDERING-LEDGER.md#41-keep-independent-spatial-scenes-valid) avoids rebuilding an unrelated scene when primary tiles load. [Terminal subtree reuse](./RENDERING-LEDGER.md#45-reuse-visible-leaf-selections-during-navigation) now extends to [perspective and mixed-detail views](./RENDERING-LEDGER.md#47-reuse-sibling-visibility-in-perspective-and-mixed-detail-views). Recheck the current frustum and all non-leaf detail decisions; do not replay a previous camera's selected tiles.

10. [Shader submission](./RENDERING-LEDGER.md#42-submit-both-shader-stages-before-waiting) avoids waiting between stages. The original two-program trial did not improve readiness consistently. The [later idle warmup](./RENDERING-LEDGER.md#54-reduce-scene-work-across-many-models) submits only prioritized variants on supported drivers. It moves work earlier, not off the critical path in every case.

### Historical comparison against master

[Read views and picking vs master](./RENDERING-LEDGER.md#43-recheck-full-frame-picking-against-master) at `7a8234ce1f4`: the separate-launch `sim-master` full-frame pick p95 increase did not repeat in 480 interleaved samples per revision. Keep that measurement in future comparisons. The remaining design questions include batching additional geometry types without precision loss and reducing GPU work on dense views where selection CPU no longer dominates. No 100× end-to-end gain has been demonstrated.

## Research baseline

The following feasibility probes used `1e0d014f2ca`. Times are local medians in milliseconds, not projected frame gains. Use the same runtime and workload on each side of a comparison. The previous read benchmarks selected just 1–6 tiles per view, so add a large federated project before generalizing results.

### 1. Clip membership

`ModelClipGroups.findGroupIndex` scans groups and their model arrays. `ViewState3d` and `LinkedSpatialIModelRef` already maintain corresponding render clip volumes. Index membership when the groups change, not globally on mutable group arrays.

A Chromium probe queried each synthetic model ID and one unlisted ID. Groups contained up to 100 IDs, followed by an overlapping group, a catch-all and an unreachable group. All indexes matched. Eleven timed groups followed three warmups.

| IDs | Current scan | Build + query | Cached query |
| ---: | ---: | ---: | ---: |
| 16 | 0.00024 | 0.00044 | 0.00012 |
| 256 | 0.02923 | 0.00574 | 0.00188 |
| 1,024 | 0.42245 | 0.02321 | 0.00785 |
| 10,000 | 39.98 | 0.33 | 0.09667 |

At 10,000 IDs the two longer runs measured 121–123× including construction and 414–421× cached. These are **lookup sweeps**, not whole frames. Keep the small-list path.

### 2–3. Transform previews

`editor/frontend/src/TransformElementsTool.ts` already transforms owned graphics locally during motion. After an agenda change it can discard every owner and request properties and graphics per element. `IModelConnection.elements.getProps` already accepts multiple IDs. Match returned records by ID, not position. Compare a leading individual request followed by groups with issuing everything individually. A single large request can delay the first preview.

On writable copies of the two BIMs below, insert 256 lines and a seed in a 512 × 512 top view. Move the lines twice. For the same IDs, issue property requests concurrently within each variant and rotate variant order. ID, model and placement matched across three warmups and twelve timed groups. Values show first result / all results, **not** time to draw.

| Runtime / BIM | 256 single calls | 8 calls of 32 | 1 call of 256 |
| --- | ---: | ---: | ---: |
| Chromium / planprojection | 4.80 / 19.70 | 9.60 / 12.70 | 13.90 / 13.90 |
| Chromium / test_ec_4003 | 4.65 / 19.70 | 3.25 / 13.70 | 14.50 / 14.50 |
| Electron / planprojection | 2.45 / 14.10 | 1.30 / 7.65 | 8.65 / 8.65 |
| Electron / test_ec_4003 | 2.50 / 14.10 | 1.40 / 7.80 | 8.25 / 8.25 |

For a one-member replacement, target one new graphics request rather than 256. Preserve owners only for matching connection, geometry, placement, tolerance and rendering options. Exercise undo, deletion, external changes, missing elements, cancellation and cleanup during in-flight reads.

### 4. Rapid successive edits

The ordinary benchmark waits for every edit to finish. Overlap updates and reverse response order, then delete elements and exit the scope. `TileRequest.isCanceled` intentionally lets valid loads finish. Identify permanently abandoned dynamic requests before decoding and before installation; dispose any obsolete result. Measure wasted bytes, decodes, memory and latest-edit p95. Do not change native cancellation semantics.

### 5 and 8. Picking and draw submissions

Compare the same seeded view during editing and after scope exit. All 257 IDs were picked in both states. Median redraw times use 15 groups of eight frames plus one synchronized image read per group, divided by eight. Pick times show ordinary → scissored 16 × 16 `Pixel.Selector.All` reads.

| Runtime / BIM | Dynamic / static redraw | Dynamic pick | Static pick |
| --- | ---: | ---: | ---: |
| Chromium / planprojection | 5.90 / 1.48 | 1.1 → 1.0 | 0.9 → 0.5 |
| Chromium / test_ec_4003 | 5.81 / 1.38 | 0.8 → 0.7 | 0.9 → 0.5 |
| Electron / planprojection | 1.78 / 0.86 | 1.0 → 0.9 | 0.5 → 0.45 |
| Electron / test_ec_4003 | 1.46 / 1.08 | 0.7 → 0.7 | 0.5 → 0.5 |

`Target.readPixelsFromFbo` already culls by pick frustum. A temporary GL scissor around ordinary picks matched 2,088,960 comparisons of ID, distance fraction, geometry type and planarity. Each runtime, BIM and state used 24 alternating pairs per size at 16 × 16 and 64 × 64 across three positions. Verify high DPI, reference identity, transparency, overlays, effects, classifiers and exclusion filters before shipping. Avoid clipping unrelated offscreen passes.

A sampled dynamic redraw issued 257 `drawArrays` and two `drawElements` calls versus one and two after exit. This is **259 vs 3 draws**, not a 257× frame gain. Chromium image hashes matched between modes; Electron hashes differed. Never substitute static output for dynamic output. Measure compatible contiguous runs first. Prototype instancing only for identical geometry, otherwise consider merged buffers with distinct feature IDs. Compare against the original dynamic image, including highlighting, clips and transparency.

## GPU follow-ups

| Work | Status | Evidence or gate |
| --- | --- | --- |
| 1. Compatible opaque meshes | Extended beyond plain surfaces in `e76072ca269` | [Mesh storage and pick checks](./RENDERING-LEDGER.md#48-share-storage-for-plain-dynamic-meshes). Preserve supported edges and uniform opaque materials. |
| 2. Large-coordinate batching | Exact placements and nearby pure translations | [Exact shared transforms](./RENDERING-LEDGER.md#49-share-exact-relative-to-center-transforms) came first. `88d4c653980` added rebasing; verify world-space bounds, picking and precision at large coordinates. |
| 3. Incremental buffer updates | Implemented for one compatible replacement per group | [Omit pending triangles and patch their vertices](./RENDERING-LEDGER.md#50-update-one-member-of-a-shared-gpu-batch). Rebuild on incompatible topology or placement. |
| 4. Dense read-view profiling | Profiled and removed unused compositor passes | [GPU timer results](./RENDERING-LEDGER.md#51-profile-dense-read-views-and-skip-unused-composite-inputs). Next measure clear and end-of-frame bandwidth on additional GPUs. |
| 5. Decode-budget-aware scheduling | Implemented for spare primary RPC capacity | [Shared load accounting](./RENDERING-LEDGER.md#52-budget-static-rpc-refills-against-cache-and-decode-work). Count active loads through decode and defer to pending cache work. |

## Track A decisions

All seven trials use WebGL2 and are **off by default**. The [DTA measurements](../../test-apps/display-test-app/BENCHMARKS.md#5-track-a-rendering-experiments) compare settings on the same SDK build. They are not an end-to-end comparison with a release or a production mesh export.

| Trial | Decision | Evidence needed before enabling more broadly |
| --- | --- | --- |
| Motion level of detail (LOD) | Test first on a dense export | Reproduce sustained motion below 30 FPS. Check for missing parts, flashes and request bursts when full detail returns. |
| Tile budget | Keep opt-in | Measure selected and ready bytes, cached bytes, framebuffer allocations and refetches separately. Check multiple viewports sharing tiles. |
| Motion resolution | Test separately from LOD | Compare readable text, thin edges, picks and buffer resize costs across DPRs. Combining the two controls did not beat LOD alone. |
| Depth prepass | Reject the current replay as a default | Only revisit with a cheaper depth shader that preserves clipping, alpha discard and logarithmic depth. |
| Order-independent transparency (OIT) | Broaden testing of native clears | Check pixel parity and GPU timing on additional drivers, including multisampling, ambient occlusion, hilites and empty passes. The clear does not reduce translucent overdraw. |
| Asynchronous occlusion | Prototype for stationary redraws only | Compare against a camera with little occlusion. Test rapidly changing visibility, transforms, view attachments and late query results. A stale result must never hide visible geometry. |
| Asynchronous picking | Candidate for hover, not a synchronous replacement | Measure submission and end-to-end latency under GPU pressure. Reject stale hover results after a camera change. Check cancellation, device loss and linked-model identity. |

The [gate for a production decision](./RENDERING-LEDGER.md#56-test-track-a-in-electron-dta) is correctness at the same camera, geometry and display settings. For quality-changing experiments, compare the moving image separately from the restored full-detail frame. Keep the steady redraw, camera motion and save-to-frame workloads separate.

## WebGPU feasibility

**Prototype a second renderer before considering a replacement.** Use optimized WebGL2 at `63dbf9e0843` as the control, not master. No WebGPU timings have been collected. Native already produces portable iMdl bytes. Neither a new tile format nor a change to `imodel-native` is required to test WebGPU.

### What could get faster?

[The dense read benchmark](./RENDERING-LEDGER.md#51-profile-dense-read-views-and-skip-unused-composite-inputs) used 250 warm tiles at 1,536 × 1,536 device pixels in Electron on an M4 Max. These WebGL medians come from that experiment, not a new run. The last two columns ask separate **hypothetical** questions, not what WebGPU will deliver.

| View | Measured synchronized redraw | CPU work saved if submission time halves | Redraw if GPU time falls 20% and all savings shorten the frame |
| --- | ---: | ---: | ---: |
| Ordinary | 1.050 ms | 0.163 ms | 0.885 ms (1.19×) |
| 860 visible IDs highlighted | 1.763 ms | 0.307 ms | 1.419 ms (1.24×) |

CPU and GPU work overlap. Do not add these savings. Halving submission time may not shorten a GPU-bound frame. Restricting the highlighted draw to 1/16 of the area cut GPU time from 1.72 to 0.21 ms without reducing submissions. That diagnostic rendered fewer pixels. Test whether reducing attachment reads and writes helps at **full** quality, including on WebGL. Separately test [render bundles](https://developer.mozilla.org/en-US/docs/Web/API/GPURenderBundle) for stable draws and measure how often a pan, tile arrival or edit forces them to be rebuilt. Compare incremental writes against the [existing WebGL patch path](./RENDERING-LEDGER.md#50-update-one-member-of-a-shared-gpu-batch), not the original per-element draws.

### Prototype and compatibility checks

1. Render one opaque iMdl mesh offscreen. Reuse the parser and packed inputs to `createMeshGeometry`, not WebGL objects. Hold parser limits constant: `ImdlReader` reads `IModelApp.renderSystem.maxTextureSize`. Compare color, feature IDs and depth, then translate the camera and geometry together far from the origin. Preserve relative coordinates and account for WebGPU's 0–1 clip depth.
2. Request a device before startup and pass a `RenderSystem` instance to `IModelApp.startup({ renderSys })`. Keep WebGL2 as the default and fallback. Reuse selection, LOD and streaming. Implement GPU buffers, WGSL shaders, pipelines, passes and targets separately. Account for device loss, WebGL-specific antialiasing settings and application-supplied GLSL effects.
3. Prove picking before expanding coverage. `ElementPicker.doPick` and `Viewport.determineVisibleDepthRange` consume results before `readPixels` returns. `readImageBuffer` is synchronous too. [WebGPU mapping is asynchronous](https://developer.mozilla.org/en-US/docs/Web/API/GPUBuffer/mapAsync). Test an additive async path and reject stale results after a view or edit change. Keep synchronous consumers on WebGL. Compare click-to-correct-hit latency, exclusions, snapping, source tile identity and depth.
4. Alternate both backends on the same hardware with matching tile selections, device pixels and antialiasing. Measure ordinary and highlighted views, navigation and editing. Record median and p95 frame time, submission, GPU time, cold startup and memory. Check clipping, classification, transparency, highlighting and multiple views. Never compare software Chromium with hardware Electron as an API benchmark.

**Proposed investment threshold:** at least 20% lower p95 frame time on a representative slow project, repeated on a second GPU family, with correct picking, unchanged fidelity and no material regressions. An API swap alone may be flat or slower. Defer GPU-driven culling and indirect draws until profiling shows the need.

WebGPU does not remove database saves or per-element graphics generation. In the [authoring measurements](./RENDERING-LEDGER.md#31-dynamic-tiles-for-authoring), the Electron save call alone took 16.3 ms, longer than the 3.44 ms target for all 256 edits. That interval includes more than native commit work. Investigate cancellation, generation and delivery independently of the renderer.

## Native authoring without WebGPU

**Start with commit-time range updates for settled edits and cancellation for overlapping edits.** Both work with the current WebGL renderer and iMdl format. The native proposals below are source findings, not measured speedups.

### Where the time went

Recomputed medians from the saved [single-primitive command experiment](./RENDERING-LEDGER.md#31-dynamic-tiles-for-authoring) at `1e0d014f2ca`, not a fresh run at the branch tip. Each row covers 40 translations of 256 lines in two launches, excluding initial insertion. Every move made 256 requests and picked all 257 IDs including the seed. Times in ms:

| Runtime / BIM | Save call | Save start to first dispatch | First dispatch to last response | Last response to complete frame | Save start to complete frame |
| --- | ---: | ---: | ---: | ---: | ---: |
| Electron / `planprojection` | 15.30 | 18.40 | 17.90 | 4.85 | 41.90 |
| Electron / `test_ec_4003` | 15.90 | 17.65 | 16.05 | 2.60 | 39.15 |
| Chromium localhost / `planprojection` | 17.90 | 24.30 | 45.90 | 5.15 | 75.50 |
| Chromium localhost / `test_ec_4003` | 14.80 | 21.45 | 44.70 | 4.75 | 70.60 |

Compute each interval per move before taking its median. The save call overlaps the time to first dispatch. The response interval includes scheduling, generation, transport and overlapping frontend work. The last interval excludes rendering already done during delivery. Do not sum the medians or attribute the browser/Electron difference to native code alone.

### Experiments in order

1. **Measure redundant spatial index writes.** In `imodel-native`, direct edits can update the range index in `DgnModel.cpp` (`GeometricModel::UpdateRangeIndex`). `TxnManager.cpp` (`OnGeometricModelChanges`) reads each inserted or updated element's placement and bounds through `GetElementRange`, then calls `UpdateElementRange`, which removes and reinserts the entry if an index exists. Count exact matches first. Test skipping just that mutation when the indexed `FBox` already matches the new one, including flags, under the tree lock. Keep the full-precision notification range. Never skip the whole handler: undo, redo and external changes may need real updates. Verify index contents, query results, model extents, notification order and selected tiles, including invalid ranges and 2D models.
2. **Cancel the right request during rapid edits.** `TileRequestChannels.ts` queues the tile content ID (`elementId_tolerance`), while `DynamicIModelTile.ts` generates a separate ID per dispatch. `IpcHost` forwards the supplied IDs and native `Requests::Cancel` looks up dispatch IDs. Trace the exact dispatched request through IPC before changing native code. Hold the first wave across a second save and check native work stopped, not just [obsolete frontend decodes](./RENDERING-LEDGER.md#35-discard-superseded-dynamic-graphics). Keep late-result rejection and ensure replacement requests survive.
3. **Separate queueing from generation and delivery.** Instrument request creation, element/model lookup, worker wait, `GenerateGeometry`, `WriteIModelTile`, the copy into `Napi::Uint8Array`, transport, decode and upload. If transport dominates, test small progressive groups over the existing backend first. If per-request setup dominates, test an optional enqueue-many entry in `imodel-native/iModelJsNodeAddon/IModelJsNative.cpp` with bounded workers in `imodel-native-internal`. Keep per-item IDs, status, priority, cancellation, worker geometry scopes, shutdown handling and a single-item fallback. Do not wait for the slowest element before displaying the others.
4. **Avoid regeneration for verified translations.** `Geometric::HasChangeInColumns` currently returns a boolean, not proof that only placement changed. Explore an optional, revision-checked translation hint for previously loaded dynamic graphics. Require unchanged geometry, dependencies, appearance, tolerance, edge policy, clipping and coordinate precision. Revalidate at delivery. Fall back on uncertainty, missing prior graphics, changed geometry parts or incompatible batches. Validate rotated and tilted views, picks, source tile IDs and depth against regeneration. Preview reuse alone is not authoritative completion.

Source checkpoints: `imodel-native` `bc175d0861` (`iModelCore/iModelPlatform/DgnCore` owns transaction and index code) and `imodel-native-internal` `4e6b2735` (`iModelCore/Visualization/src/Visualization.cpp` and `TileGraphics.cpp` own scheduling and generation). The installed package reported 5.17.11 while `core/backend` declared 5.17.31. Establish a matched binary baseline before attributing native timings. Test one, 16 and 256 edits, small lines and complex geometry, and report first visible and complete-frame median/p95, wasted work and peak memory. Preserve durability and undo history.

## Remaining experiments

- **6 follow-up.** Measure the count-based RPC budget against real remote latency and much larger tiles. The local tests mixed two payload sizes, not remote storage or arbitrary payloads. Keep cache misses on the frame path unless measured peak memory stays bounded.
- **7 follow-up.** Consider a cross-model hierarchy only if traversal still dominates after early root rejection. The iterator also supplies fit/depth calculations. Do not filter it globally. Preserve tree loading, layer initialization, current display and linked transforms, animation, selection timestamps and usage tracking. A 10,000-to-50 reduction in candidates does not imply 200× faster navigation.
- **9 follow-up.** Measure GPU time on representative dense projects separately from selection CPU. Tight frustum boundaries still require per-tile checks. Keep refinement, request, fallback, readiness and usage checks intact.
- **10 follow-up.** Compare idle submission with a genuinely cold driver cache. Record first-interaction link waits separately from opaque draws and readback stalls. The original two-second freeze did not repeat in the control.
