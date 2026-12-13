# Client rendering research and work tracker

Use this file to choose the next experiment. Record what shipped, what failed and the measurements in the [rendering ledger](./RENDERING-LEDGER.md#31-dynamic-tiles-for-authoring). Update the status and evidence here in the same commit as the change. A prototype is not a completed optimization.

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
| 8 | Combine compatible geometry submissions | Implemented for eligible absolute-position segments and line strings | Reduce actual draw calls while preserving individual IDs, precision, LOD and progressive display. |
| 9 | Reuse unchanged scene work | Independent scenes and sibling visibility reuse implemented | Preserve linked and custom providers, selection, requests, usage and eviction. |
| 10 | Overlap shader compilation and loading | Shader stages overlapped; speculative prelink rejected | Measure cold first use and warm p95. Keep synchronous fallback and exact shader variants. |

### Implementation results

1. `createModelClipLookup` now serves primary and linked views. It scans up to 32 memberships and indexes larger lists on assignment. The viewport test verifies first-match semantics and replacement. See [clip validation](./RENDERING-LEDGER.md#32-index-model-clip-membership).
2. `TransformGraphicsProvider` requests the first placement independently and groups the remaining reads by 32. The full-stack test delays and reorders the group and omits an unknown ID. See [preview measurements](./RENDERING-LEDGER.md#33-group-transform-preview-property-reads).
3. Completed briefcase previews retain unchanged owners on selection changes. A one-member swap retained 255 of 256 graphics in both local trials. See [agenda validation](./RENDERING-LEDGER.md#34-retain-completed-transform-previews).
4. Guard dynamic responses and dispose obsolete results. In the overlapping edit probe none of the 14 abandoned responses reached decode. See [request validation](./RENDERING-LEDGER.md#35-discard-superseded-dynamic-graphics).
5. Scissor ordinary small browser picks. Keep native apps on the full path after a repeated Electron slowdown. See [pick validation](./RENDERING-LEDGER.md#36-limit-small-browser-picks-to-the-device-rectangle).

6. Refill up to one extra wave of primary cache hits after successful decode. Leave misses and direct RPCs frame-based: trials raised peak decoder load. See [static scheduling validation](./RENDERING-LEDGER.md#37-refill-primary-cache-hits-after-decoding).

7. Partial views of at least 128 edits now test spatial groups before individual elements, in the original element order. See [partial-selection validation](./RENDERING-LEDGER.md#38-group-partially-visible-edits-by-location).

For [static references](./RENDERING-LEDGER.md#39-reject-offscreen-static-models-before-draw-setup), reuse each loaded tree's existing spatial bounds instead of maintaining a second index. This avoids draw setup but still visits the references.

8. [The first two trials](./RENDERING-LEDGER.md#40-reject-two-dynamic-line-batching-prototypes) failed precision, identity or memory checks. [Shared line storage](./RENDERING-LEDGER.md#44-share-gpu-storage-for-dynamic-line-segments) now replaces individual GPU allocations in groups of 32 and maps picked features back to their original tiles. [Variable-length line strings](./RENDERING-LEDGER.md#46-batch-variable-length-dynamic-line-strings) use the same groups with a 64 KiB limit on retained vertex and tessellation bytes per group. Retain the ordinary path for different relative-to-center transforms, oversized lines and unsupported styles.

### Already done

- Read views: protected-tile lookup, WebGL resource and edge storage changes, shader variant reduction and lazy startup. See [the read benchmarks](./RENDERING-LEDGER.md#current-measurements).
- Editing: dynamic request refill (`47e90a225bb`), event-local indexing (`224355030ea`), incremental ranges and group culling (`577647d622d`), localhost binary delivery (`1affb86886e`), small Electron responses (`72964946f00`) and ID-only scene invalidation (`8244d3a8245`).
- Shared renderer: deferred override textures (`33bdd640f78`) and single-primitive pass writes plus indexed batch removal (`1e0d014f2ca`). These reduce setup and resource churn, not the number of draws.

9. [Independent viewport reuse](./RENDERING-LEDGER.md#41-keep-independent-spatial-scenes-valid) avoids rebuilding an unrelated scene when primary tiles load. [Terminal subtree reuse](./RENDERING-LEDGER.md#45-reuse-visible-leaf-selections-during-navigation) now extends to [perspective and mixed-detail views](./RENDERING-LEDGER.md#47-reuse-sibling-visibility-in-perspective-and-mixed-detail-views). Recheck the current frustum and all non-leaf detail decisions; do not replay a previous camera's selected tiles.

10. [Shader submission](./RENDERING-LEDGER.md#42-submit-both-shader-stages-before-waiting) avoids waiting between stages. Prelinking two programs during loading did not improve readiness consistently.

### Latest comparison and open work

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
| 1. Compatible opaque meshes | Implemented for plain surfaces | [Mesh storage and pick checks](./RENDERING-LEDGER.md#48-share-storage-for-plain-dynamic-meshes). Split groups with mixed overrides. |
| 2. Large-coordinate batching | Implemented for identical placements | [Exact shared transforms](./RENDERING-LEDGER.md#49-share-exact-relative-to-center-transforms). Distinct origins stay separate. |
| 3. Incremental buffer updates | Implemented for one compatible replacement per group | [Omit pending triangles and patch their vertices](./RENDERING-LEDGER.md#50-update-one-member-of-a-shared-gpu-batch). Rebuild on incompatible topology or placement. |
| 4. Dense read-view profiling | Profiled and removed unused compositor passes | [GPU timer results](./RENDERING-LEDGER.md#51-profile-dense-read-views-and-skip-unused-composite-inputs). Next measure clear and end-of-frame bandwidth on additional GPUs. |
| 5. Decode-budget-aware scheduling | Implemented for spare primary RPC capacity | [Shared load accounting](./RENDERING-LEDGER.md#52-budget-static-rpc-refills-against-cache-and-decode-work). Count active loads through decode and defer to pending cache work. |

## Remaining experiments

- **6 follow-up.** Measure the count-based RPC budget against real remote latency and much larger tiles. The local tests mixed two payload sizes, not remote storage or arbitrary payloads. Keep cache misses on the frame path unless measured peak memory stays bounded.
- **7 follow-up.** Consider a cross-model hierarchy only if traversal still dominates after early root rejection. The iterator also supplies fit/depth calculations. Do not filter it globally. Preserve tree loading, layer initialization, current display and linked transforms, animation, selection timestamps and usage tracking. A 10,000-to-50 reduction in candidates does not imply 200× faster navigation.
- **9 follow-up.** Measure GPU time on representative dense projects separately from selection CPU. Tight frustum boundaries still require per-tile checks. Keep refinement, request, fallback, readiness and usage checks intact.
- **10 follow-up.** Revisit prelinking only with evidence for predicting the actual first-use variants. Measure time to the loaded view and warm regressions separately.
