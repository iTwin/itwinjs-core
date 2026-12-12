# Spatial Geometry Queries (`GeomVLib`, `ST_*`, and `iModel_*`)

> **Experimental Feature:** `GeomVLib` table-valued functions and the OGC/solid geometry functions documented on this page are experimental. Queries must opt in using `ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES` on each statement (after a `FROM` clause, including `WITH` CTE statements) or `PRAGMA experimental_features_enabled=true` on the primary connection.
>
> **ConcurrentQuery & Frontend Support:** These virtual tables and geometry functions run on ConcurrentQuery worker connections as well as on the primary connection, so they work with default [IModelDb.createQueryReader]($backend) on the backend, [IModelConnection.createQueryReader]($frontend) on the frontend, [IModelDb.withQueryReader]($backend), and `createQueryReader(..., { usePrimaryConn: true })`. ConcurrentQuery workers read committed database state off the main thread; use `withQueryReader` or `{ usePrimaryConn: true }` when you need to observe uncommitted backend edits.

ECSQL provides a read-only spatial geometry query layer over native iModel geometry streams. It combines:

- **Lazy virtual tables (`GeomVLib.*`)** for reading element geometry metadata, cheap bounding boxes, stream entries (including `GeometryPart` instances), spatial-index candidates, and exact global 3D nearest neighbors.
- **PostGIS-compatible OGC 2D & 3D functions (`ST_*`)** for WKT/WKB interchange, inspection, strict 2D XY predicates/metrics, and true 3D XYZ predicates/metrics.
- **Explicit conversion and strict native solid extensions (`iModel_*`)** for frame association, explicit linearization/tessellation/footprints with caller-supplied tolerances, and engineering solid volume, surface area, clash, and clearance analysis.

Native `GeometryStream` storage remains the single source of truth — no file-format changes or pre-baked sidecar meshes are required, and curved or solid geometry is **never silently tessellated**.

## Enabling Experimental Geometry Queries

You can opt in either per statement (recommended) or per connection:

```sql
-- Per statement (recommended; also works on WITH CTE queries and frontend RPC queries)
SELECT g.ElementId, g.FrameId, g.CoordinateDimension
FROM GeomVLib.ElementGeometry(:elementId) g
ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
```

```sql
-- Per connection (set on the primary connection; propagates dynamically to ConcurrentQuery workers)
PRAGMA experimental_features_enabled=true
```

Existing bounding-box and placement functions (`iModel_bbox`, `iModel_point`, `iModel_placement_aabb`, `iModel_spatial_overlap_aabb`, etc.) documented in [ECSQL Built-in Geometry Functions](../GeometrySqlFuncs.md) remain available without the experimental flag.

### Executing from iTwin.js Backend and Frontend Code

On the backend, default [IModelDb.createQueryReader]($backend) executes geometry queries asynchronously on ConcurrentQuery worker threads without blocking the Node.js event loop. You can also use [IModelDb.withQueryReader]($backend) for synchronous primary-connection execution or `{ usePrimaryConn: true }` when reading uncommitted edits:

```ts
[[include:ECSqlGeometryQueries.CreateQueryReaderPrimaryConn]]
```

On the frontend, call [IModelConnection.createQueryReader]($frontend) with `ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES` on each statement (binding IDs with [QueryBinder.bindId]($common)); queries run on the backend's ConcurrentQuery worker pool over RPC.

## Coordinate Frames (`FrameId`)

An iModel can contain spatial 3D models, non-spatial 3D models (such as definition/template models), and multiple independent 2D drawing or sheet models. Coordinates from different models do not necessarily share a common coordinate space, even when both have `SRID = 0`.

Every geometry value carries an explicit **frame identity** independently of its OGC SRID:

| `FrameId` Format | Meaning |
| --- | --- |
| `spatial3d` | Shared 3D spatial coordinate system of spatially located 3D models (R-tree indexed plus any nonindexed spatial 3D elements). |
| `model3d:0x<hex>` | Model-local 3D coordinate frame of a non-spatial `GeometricModel3d` (`IsNotSpatiallyLocated = true`). |
| `model2d:0x<hex>` | Model-local 2D coordinate frame of a specific 2D `DrawingModel` or `SheetModel`. |
| `unframed` / `unframed:srid:<n>` | Standalone OGC geometry created via `ST_GeomFromText` or `ST_GeomFromWKB` before association with an iModel frame. |

**Frame safety rules:**

- Binary operations (`ST_Intersects`, `ST_3DDistance`, `iModel_solid_distance`, etc.) **reject** mismatched frames with an explicit error — you cannot accidentally compare coordinates from two different 2D drawings, a 2D drawing against 3D spatial data, or an unframed WKT literal against an iModel element.
- Two unframed OGC literals with matching SRIDs can be compared directly.
- To compare an imported WKT/WKB geometry whose coordinates are already in an iModel frame against element geometry, explicitly associate it with `iModel_in_frame(ogcGeom, frameId)`. Note that `iModel_in_frame` attaches frame metadata; it does **not** reproject coordinates.

## Virtual Tables (`GeomVLib`)

The `GeomVLib` schema prefix is optional in ECSQL table-valued function calls (for example, `GeomVLib.ElementGeometry(...)` and `ElementGeometry(...)`), though qualifying with `GeomVLib.` is recommended to avoid ambiguity.

### `GeomVLib.ElementGeometry(elementId)`

Returns one row per geometric element (or 0 rows if `elementId` is `NULL` or refers to a non-geometric element).

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Element's `ECInstanceId`. |
| `ModelId` | `Id` | Element's containing `ModelId`. |
| `FrameId` | `string` | Coordinate frame string (`spatial3d`, `model3d:0x...`, or `model2d:0x...`). |
| `CoordinateDimension` | `int` | `3` for 3D geometric elements, `2` for 2D geometric elements. |
| `Representation` | `string` | `'native_stream'` when a geometry stream is present, `'none'` otherwise. |
| `BBox` | `binary` | Cheap placement bounding box read from placement columns with **zero** `GeometryStream` decompression. Emits a raw 48-byte `iModel_bbox` (`Range3d`, 6 IEEE-754 doubles) for `spatial3d` elements, or a 64-byte framed bounding box (`IMGB`) for `model3d:...` / `model2d:...` elements so frame isolation is preserved in `Candidates3d`/`Candidates2d`. |
| `Geometry` | `binary` | Self-contained native geometry value (`IMGQ`), decoded lazily **only when this column is read**. `NULL` if the element has no stream. |

### `GeomVLib.GeometryEntries(elementId)`

Iterates individual geometric entries inside an element's geometry stream, expanding `GeometryPart` instances into query coordinates while preserving occurrence paths and provenance. Supports equality predicate pushdown on `WHERE GeometryClass = ...` and `WHERE SubCategoryId = ...` (skipping decoding/serialization of non-matching entries while preserving deterministic `EntryPath` indices), and serializes `Geometry` and `IGeometry` lazily only when those columns are selected.

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Element's `ECInstanceId`. |
| `ModelId` | `Id` | Element's `ModelId`. |
| `FrameId` | `string` | Element's coordinate frame string. |
| `EntryPath` | `string` | Slash-separated occurrence path (for example `'0'`, `'1'`, or `'0/0'` for an entry inside a `GeometryPart` instance). |
| `NativeType` | `string` | Entry kind: `'Point'`, `'MultiPoint'`, `'LineString'`, `'Polygon'`, `'CurvePrimitive'`, `'CurveVector'`, `'SolidPrimitive'`, `'Polyface'`, `'BsplineSurface'`, `'BRepEntity'`, `'TextString'`, `'Image'`, `'PartInstance'`, or `'Empty'`. |
| `PartId` | `Id` | Referenced `GeometryPart` ID for expanded part entries, or `NULL` for inline entries. |
| `SubCategoryId` | `Id` | Effective `SubCategory` ID for the entry, or `NULL`. |
| `GeometryClass` | `int` | `GeometryClass` integer value (`0` = Primary, `1` = Construction, etc.). |
| `Geometry` | `binary` | Single-entry self-contained geometry value usable with `ST_*` and `iModel_*` functions. |
| `IGeometry` | `IGeometry` | Lossless `Bentley.Geometry.Common.IGeometry` value (automatically serialized as IModelJson by ECSQL row readers, parseable via [IModelJson.Reader.parse]($geometry)), or `NULL` for non-`IGeometry` entries such as `BRepEntity`, `TextString`, or `Image`. |

### `GeomVLib.Candidates3d(queryRangeOrGeometry, distance)`

Conservative 3D broad-phase candidate generator backed by `BisCore.SpatialIndex` (SQLite R-tree) plus a once-per-cursor cached scan of any nonindexed spatial 3D elements in the same frame.

- `queryRangeOrGeometry` accepts either a cheap `BBox` binary value (from `ElementGeometry.BBox` or [QueryBinder.bindRange3d]($common)) or a framed `Geometry` value.
- `distance` must be a finite, non-negative number (`0` means range overlap).
- Supports predicate pushdown on `WHERE c.ModelId = :modelId`.
- Rejects `model2d:...` frames (use `GeomVLib.Candidates2d` for 2D models).

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Candidate element's `ECInstanceId`. |
| `ModelId` | `Id` | Candidate element's `ModelId`. |
| `InSpatialIndex` | `int` | `1` if matched via `BisCore.SpatialIndex`, `0` if matched via the nonindexed spatial complement or a model-local 3D model. |

### `GeomVLib.Candidates2d(queryRangeOrGeometry, distance)`

Conservative XY-only broad-phase candidate generator ignoring Z separation.

- Uses the XY-only R-tree matcher `iModel_spatial_overlap_aabb_xy` for `spatial3d` elements so elements at different elevations are never dropped.
- Supports `spatial3d`, `model3d:0x...`, and `model2d:0x...` frames, as well as `WHERE c.ModelId = :modelId` pushdown.
- Returns the same columns (`ElementId`, `ModelId`, `InSpatialIndex`) as `Candidates3d`.

### `GeomVLib.Nearest3d(queryGeometry, k [, excludeElementId [, modelId [, chordTolerance]]])`

Exact global 3D nearest-`k` search using SQLite's score-ordered best-first R-tree traversal (`iModel_spatial_distance_aabb`), folding any nonindexed spatial elements into the monotone stopping bound.

- `queryGeometry` must be a **framed** 3D `Geometry` value (`spatial3d` or `model3d:0x...`). Unframed literals must first be wrapped in `iModel_in_frame(...)`; 2D frames are rejected.
- `k` is a non-negative integer limit.
- Optional `excludeElementId` (e.g., the seed element itself) and optional `modelId` filters are applied **before** the `k` limit. When `modelId` is specified, nonindexed spatial elements are scanned for that model only via the `ModelId` index rather than scanning the entire database.
- **Strict OGC mode (4 arguments, or `chordTolerance` is `NULL`):** Exact distances are computed using `ST_3DDistance` semantics. `queryGeometry` is validated upfront as an OGC-compatible 3D geometry, and any non-OGC candidate element encountered in the search (such as solids, meshes, BReps, curves, text, or images) raises an actionable error.
- **Mixed-geometry mode (5th positive `chordTolerance` argument):** Accepts solids, `Polyface` meshes, curved `SolidPrimitive`s, `BsplineSurface`s, `BRepEntity` solids/sheets, curves, and 3D OGC geometries in both the query and candidates. Curved geometry is stroked/faceted at `chordTolerance`, closed solids use occupied-volume containment semantics (`Distance = 0` when enclosed), and non-mathematical `TextString`/`Image`-only candidate elements are skipped cleanly while a non-mathematical `queryGeometry` still raises an error upfront.
- Results are ordered deterministically by `(Distance ASC, ElementId ASC)`.

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Matching element's `ECInstanceId`. |
| `ModelId` | `Id` | Matching element's `ModelId`. |
| `Distance` | `double` | Exact 3D Euclidean distance to `queryGeometry`. |

### `GeomVLib.Capabilities(kindFilter)`

Queryable runtime catalog of every registered geometry virtual table, scalar function, and R-tree match function. Pass `NULL` (or `'all'`) to list all capabilities, or filter by kind (`'tvf'`, `'function'`, or `'rtree_match'`).

| Column | Type | Description |
| --- | --- | --- |
| `Name` | `string` | Registered function or virtual table name. |
| `Kind` | `string` | `'tvf'`, `'function'`, or `'rtree_match'`. |
| `Signature` | `string` | Parameter list signature. |
| `Semantics` | `string` | Summary of behavior and edge cases. |
| `ApproximationPolicy` | `string` | `'exact'`, `'explicit_tolerance'`, `'conservative_broad_phase'`, or `'metadata'`. |
| `Status` | `string` | `'experimental'`. |

## Function Reference

### OGC Construction, Interchange & Inspection

| Function | Description |
| --- | --- |
| `ST_GeomFromText(wkt [, srid])` | Parses 2D/3D OGC WKT (`POINT`, `LINESTRING`, `POLYGON`, `MULTI*`, `GEOMETRYCOLLECTION`, including `Z` and `EMPTY`) into an unframed geometry value. |
| `ST_GeomFromWKB(wkb [, srid])` | Parses 2D/3D ISO WKB or EWKB binary bytes into an unframed geometry value. |
| `ST_AsText(geom)` | Exports supported OGC geometry to canonical PostGIS-style WKT. Raises an error on non-OGC native geometry. |
| `ST_AsBinary(geom)` | Exports supported OGC geometry to ISO WKB binary bytes (`Uint8Array`). Raises an error on non-OGC native geometry. |
| `ST_GeometryType(geom)` | Returns PostGIS type name (`'ST_Point'`, `'ST_LineString'`, `'ST_Polygon'`, `'ST_MultiPoint'`, `'ST_MultiLineString'`, `'ST_MultiPolygon'`, `'ST_GeometryCollection'`). |
| `ST_CoordDim(geom)` | Returns coordinate dimension (`2` or `3`). |
| `ST_SRID(geom)` | Returns SRID integer metadata (independent of `FrameId`). |
| `ST_IsEmpty(geom)` | Returns `1` if the geometry is `EMPTY`, `0` otherwise. |

### 2D OGC Predicates & Metrics (Strict XY, Ignores Z)

| Function | Description |
| --- | --- |
| `ST_Intersects(geomA, geomB)` | `1` if geometries intersect in XY, `0` otherwise. |
| `ST_Contains(geomA, geomB)` | `1` if `geomA` contains `geomB` in XY (respects polygon boundaries and holes). |
| `ST_Within(geomA, geomB)` | `1` if `geomA` is within `geomB` in XY (`ST_Contains(geomB, geomA)`). |
| `ST_DWithin(geomA, geomB, distance)` | `1` if 2D XY distance is `<= distance`. |
| `ST_Distance(geomA, geomB)` | 2D XY Euclidean distance, or `NULL` if either input is `EMPTY`. |
| `ST_Length(geom)` | 2D XY length of linear geometries (`0` for non-linear OGC geometries). |
| `ST_Area(geom)` | 2D XY projected area of polygonal geometries, subtracting holes (`0` for non-areal OGC geometries). |

### 3D OGC Predicates & Metrics (True XYZ)

All `ST_3D*` functions operate in true 3D Cartesian coordinates and reject mixed 2D/3D inputs rather than silently lifting missing Z coordinates to zero.

| Function | Description |
| --- | --- |
| `ST_3DIntersects(geomA, geomB)` | `1` if 3D geometries intersect in XYZ, `0` otherwise. |
| `ST_3DDWithin(geomA, geomB, distance)` | `1` if 3D XYZ distance is `<= distance`. |
| `ST_3DDistance(geomA, geomB)` | True 3D XYZ Euclidean distance, or `NULL` if either input is `EMPTY`. |
| `ST_3DLength(geom)` | True 3D XYZ length of linear geometries. |

### Explicit Frame Association, Conversion & Derivation

| Function | Description |
| --- | --- |
| `iModel_in_frame(ogcGeom, frameId)` | Associates an unframed (or already matching-frame) OGC geometry with an iModel `FrameId` string without reprojecting coordinates. |
| `iModel_to_ogc(geom, representation [, chordTolerance])` | Explicitly converts native geometry to OGC, expanding `GeometryPart` instances into query-space coordinates: `'exact'` / `'lossless'` (zero approximation; errors on curves/solids), `'linearize'` (strokes curved edges using positive `chordTolerance`), or `'footprint'` (2D XY occupied area; `chordTolerance` required for curved solids/surfaces/BReps). |
| `iModel_footprint(geom [, chordTolerance])` | Projects occupied 2D XY area as an OGC `Polygon` or `MultiPolygon`, preserving interior holes. Rejects zero-area point/linear entries. |
| `iModel_tessellate(geom, chordTolerance)` | Explicitly tessellates solid/surface/BRep boundaries into `Polyface` meshes using positive `chordTolerance`. |

### Strict Native Engineering Solid Extensions

Unlike `ST_3D*` (which follow OGC surface semantics), `iModel_solid_*` operations treat closed solids as **occupied 3D volumes**, so a solid fully enclosed inside another solid has distance `0` and intersects (`1`). Planar polyhedral solids (such as boxes and planar extrusions) and closed `Polyface` meshes evaluate exact solid distance directly; curved `SolidPrimitive`s (cylinders/cones/spheres) and `BRepEntity` inputs require explicit `iModel_tessellate(geom, chordTolerance)` so approximation is always caller-controlled.

| Function | Description |
| --- | --- |
| `iModel_is_solid(geom [, mode])` | Returns `1` if `geom` satisfies the requested solid classification mode (`'any'` default: closed `SolidPrimitive`s, closed `Polyface`s, or `BRepEntity` solids; `'exact'` / `'polyhedral'`: directly usable in `iModel_solid_*` without `iModel_tessellate`; `'volume'`: single closed solid usable directly in `iModel_volume`), `0` otherwise. |
| `iModel_is_ogc(geom)` | Returns `1` if `geom` is `EMPTY` or every resolved entry is a lossless OGC primitive or linear `CurveVector` (`Point`, `MultiPoint`, `LineString`, `Polygon`, linear `UnionRegion`, or linear `BagOfCurves`), `0` otherwise. Use as a pre-filter before strict `ST_*` / `ST_3D*` operations on mixed models. |
| `iModel_entry_count(geom)` | Returns the number of resolved geometry entries after `GeometryPart` expansion (`0` for `EMPTY`). Use with `= 1` to gate single-entry functions (`iModel_volume`, `iModel_surface_area`). |
| `iModel_can_footprint(geom)` | Returns `1` if `geom` is `EMPTY` or every resolved entry supports `iModel_footprint` (solids, meshes, surfaces, BReps, areal curves/polygons), `0` otherwise. |
| `iModel_volume(geom)` | Strict closed-solid volume for a single validated solid. Rejects open meshes, uncapped primitives, linear/areal entries, and multi-solid elements (to avoid misreporting overlapping unions). |
| `iModel_surface_area(geom)` | True 3D surface area of a single solid, mesh, surface, or closed planar region entry. Solid closure is not required, so open meshes, uncapped primitives, and BRep sheet bodies report their surface area; use `iModel_is_solid` to require closed solids. Rejects multi-entry elements (select entries with `GeomVLib.GeometryEntries`). |
| `iModel_solid_intersects(geomA, geomB)` | `1` if occupied solid volumes overlap, touch, or one contains the other; `0` otherwise. Wrap curved solids or BReps in `iModel_tessellate(geom, chordTolerance)`. |
| `iModel_solid_distance(geomA, geomB)` | Shortest distance between occupied solids (`0` when overlapping, touching, or contained). Wrap curved solids or BReps in `iModel_tessellate(geom, chordTolerance)`. |
| `iModel_solid_dwithin(geomA, geomB, clearance)` | `1` if `iModel_solid_distance(geomA, geomB) <= clearance`, `0` otherwise. |

### R-Tree Match Functions (Direct `BisCore.SpatialIndex` Use)

| Function | Description |
| --- | --- |
| `iModel_spatial_overlap_aabb_xy(bbox)` | XY-only R-tree `MATCH` predicate ignoring Z bounds. |
| `iModel_spatial_distance_aabb(bbox)` | Monotone 3D lower-bound distance scorer for best-first R-tree ordering. |

## How Operations Are Computed

Understanding how each virtual table and scalar function evaluates geometry helps explain performance characteristics, edge-case behavior, and why certain inputs require explicit conversion.

### Two-Phase Execution, Lazy Decoding & Caching

![Two-phase execution pipeline showing zero-decode ElementGeometry, R-tree broad-phase pruning, lazy IMGQ decoding, and per-statement caching](./images/geometry-query-pipeline.svg)

1. **Zero-decode placement access (`GeomVLib.ElementGeometry`):** Reading `ElementId`, `ModelId`, `FrameId`, `CoordinateDimension`, `Representation`, or `BBox` reads only placement columns — no `GeometryStream` is decompressed. `BBox` emits a raw 48-byte `Range3d` (`iModel_bbox`) for `spatial3d` elements and a 64-byte framed `IMGB` blob for `model3d:...` / `model2d:...` elements. The `Geometry` (`IMGQ`) column is decoded lazily **only when SQLite fetches that column**.
2. **Conservative broad phase (`Candidates3d` / `Candidates2d`):**
   - For `spatial3d`, queries drive `BisCore.SpatialIndex` via `CROSS JOIN` (`iModel_spatial_overlap_aabb` in 3D or `iModel_spatial_overlap_aabb_xy` in 2D) so the SQLite R-tree leads the loop, then merge a once-per-cursor cached table of any nonindexed spatial 3D elements (`InSpatialIndex = 0`) so results are never incomplete.
   - For `model3d:...` and `model2d:...`, candidate scans read only that model's placement table.
   - `WHERE c.ModelId = :modelId` is pushed directly into the candidate virtual table before joining `ElementGeometry`.
3. **Bounded LRU caching & `GeometryPart` deduplication:** Scalar functions cache parsed `IMGQ` values — together with lazily constructed `PolyfaceIndexedHeapRangeTree` spatial trees for meshes/solids and derived `iModel_tessellate`, `iModel_footprint`, and `iModel_to_ogc` outputs — in bounded thread-local LRUs (with SQLite `auxdata` fallback for oversized constants). Outer-join geometries and nested `iModel_tessellate(...)` expressions are faceted and indexed once and reused across candidate rows. Shared `GeometryPart` definitions are stored once inside `IMGQ` and expanded into query coordinates on demand.

### Global Exact Nearest-`k` (`GeomVLib.Nearest3d`)

![GeomVLib.Nearest3d best-first priority-queue R-tree traversal and monotone BoxDistance3d stopping bound](./images/geometry-nearest3d-algorithm.svg)

`GeomVLib.Nearest3d` finds exact global 3D nearest neighbors without scanning or decoding the entire model:

1. **Upfront validation:** Validates that `queryGeometry` is in a framed 3D coordinate system (`spatial3d` or `model3d:0x...`; `unframed` and `model2d:...` are rejected). In 4-argument mode, validates that `queryGeometry` is OGC-3D compatible; with an explicit 5th `chordTolerance`, pre-facets/strokes `queryGeometry` once into points, polylines, and indexed meshes (rejecting 2D or non-mathematical queries upfront even when `k = 0`).
2. **Nonindexed spatial elements first (`spatial3d`):** Scans cached nonindexed spatial elements with `GeometryStream IS NOT NULL` (scoped to `modelId` via the `ModelId` index when `modelId` is supplied, and cached across cursors on the `DgnDb` keyed by SQLite `data_version`, modified-row count, and savepoint/changeset mutation epoch so repeated queries skip rescanning while automatically invalidating on edits or rollbacks) to seed a sorted top-`k` buffer, skipping elements whose placement `BoxDistance3d` already exceeds the current `k`-th best distance.
3. **Best-first R-tree priority queue:** Queries `BisCore.SpatialIndex` with `MATCH iModel_spatial_distance_aabb(queryBox)`. The R-tree match callback scores every internal node and leaf with `m_score = BoxDistance3d(queryBox, nodeRange)`. Because every child bounding box lies inside its parent, `BoxDistance3d` is a monotone lower bound on true 3D Euclidean distance and SQLite's R-tree priority queue yields leaves in nondecreasing `m_score` order.
4. **Exact distance, spatial part-BBox pruning & monotone early stop:** Filters (`excludeElementId`, `modelId`) are applied before counting toward `k`. Each surviving candidate is evaluated using exact `ST_3DDistance` (4-arg strict mode) or mixed-geometry 3D distance with occupied-solid containment and top-`k` cutoff pruning (5-arg `chordTolerance` mode, skipping text/image-only candidates). In 5-arg mode, once a finite top-`k` cutoff is established, `GeometryPart` instances, BReps, and inline primitives are pruned against the active cutoff using lightweight part/sub-range bounding boxes (reading only the 6 `BBox` columns of `BisCore.GeometryPart` without decompressing distant part streams); site-spanning multi-part candidates that would exceed the unfiltered part/entry budget are deferred until the R-tree scan establishes the tightest possible cutoff and then re-evaluated under that tight spatial filter. Traversal stops immediately once `k` results are buffered and `lowerBound > topK[k - 1].distance + 1e-12` — farther R-tree subtrees are never opened or decompressed. Results are ordered deterministically by `(Distance ASC, ElementId ASC)`. For `model3d:0x...` frames, the cursor scans that model's `GeometricElement3d` rows (`GeometryStream IS NOT NULL`) with placement-box pruning against the top-`k` bound.

### Occupied-Solid Distance, Containment & Quantity Takeoff (`iModel_solid_*`, `iModel_volume`, `iModel_surface_area`)

![Four-stage occupied-solid evaluation pipeline for iModel_solid_distance and iModel_solid_intersects](./images/geometry-solid-distance-pipeline.svg)

`iModel_solid_distance`, `iModel_solid_intersects`, and `iModel_solid_dwithin` treat closed solids as **occupied 3D volumes**, not hollow boundary surfaces. A solid strictly enclosed inside another solid therefore has distance `0` and `iModel_solid_intersects = 1`.

**Four-stage occupied-solid pipeline:**

1. **Strict validation & local-frame tree reuse:** Every entry is validated upfront. `Polyface` meshes must pass closed edge pairing (`IsClosedByEdgePairing`; non-triangular planar faces are triangulated without approximation), and planar `SolidPrimitive`s (closed volume with no curved faces or edges) are faceted exactly. Open shells, un-tessellated curved solids, `BRepEntity` inputs, and singular `GeometryPart` transforms (`|det| <= 1e-12`) are rejected with an error. When an operand has a rigid-plus-uniform-signed-scale transform, the opposing mesh is transformed into its local frame so its cached `PolyfaceIndexedHeapRangeTree` is reused, scaling resulting distances back by `|scale|`.
2. **AABB pruning & transverse boundary intersection:** Element AABBs and per-entry `SubGraphicRange`s prune pairs against the current best distance or cutoff. Surviving mesh pairs search face intersections (`PolyfaceQuery::SearchIntersectionSegments`) accelerated by both range trees and filtered for `Transverse` crossings (filtering out coplanar-disjoint false positives). Any transverse crossing immediately returns distance `0`.
3. **Occupied-volume containment (3-ray majority vote):** If boundaries do not cross, connected shells are grouped via union-find (ignoring orphan vertices) to select one referenced vertex per shell. Each representative point casts **3 non-axis-aligned skewed rays** into the opposite mesh, deduplicating hits near shared edges/vertices within `1e-7`, and takes a **>= 2/3 odd-parity majority vote** (checked in both directions: A-in-B and B-in-A). If any shell lies strictly inside the opposite solid, distance is `0`.
4. **Exact disjoint closest approach:** If solids neither cross nor contain each other, `PolyfaceQuery::SearchClosestApproach` computes the exact shortest facet-to-facet distance using both heap range trees, passing a safe positive cutoff (`cutoff / scale + 1e-9`) for `iModel_solid_dwithin` / `iModel_solid_intersects` pruning and snapping distances `<= 1e-9` to `0.0`.

**Validation & quantity takeoff:**

- **`iModel_is_solid`:** With 1 argument (or `'any'`), verifies every resolved entry is a closed `SolidPrimitive` (`IsClosedVolume`), a closed `Polyface` with `|ValidatedVolume()| * |det| > 1e-12`, or a `BRepEntity` solid, with non-singular part transforms (`|det| > 1e-12`). Pass `'exact'` (or `'polyhedral'`) to require exact polyhedral solids accepted directly by `iModel_solid_*` without `iModel_tessellate`, or `'volume'` to require a single closed solid accepted by `iModel_volume`.
- **`iModel_volume`:** Single-entry only (rejects multi-solid elements to avoid overcounting overlapping solids). Uses analytic principal moments for `SolidPrimitive`, signed mesh volume (`ValidatedVolume`) for closed `Polyface`, and host solid volume properties (`1e-6` relative tolerance) for `BRepEntity`, scaled by `|det(M)|`.
- **`iModel_surface_area`:** Single-entry only; closure is **not** required. Uses analytic area moments for `SolidPrimitive`/`MSBsplineSurface`, summed facet areas for `Polyface`, planar area for closed `CurveVector`, and host area properties (`1e-6` relative tolerance) for `BRepEntity` solids and sheets. Scales by `scale^2` for rigid-scale part transforms, or transforms a copy for non-uniform affine transforms.

### 2D vs. 3D OGC Predicates, Footprints & Explicit Tessellation

![Comparison of 2D XY versus 3D XYZ OGC semantics, DE-9IM boundary partitioning for ST_Contains, and XY projection in iModel_footprint](./images/geometry-2d-3d-footprint.svg)

- **Strict 2D XY (`ST_*`):** Inputs are decomposed into OGC atoms (`Point`, `LineString`, `Polygon`) and pruned by 2D AABB distance (`+ 1e-9`). `ST_Distance` / `ST_Intersects` combine analytic point/segment distance, XY point-in-polygon tests, ring/segment intersection, and curve-curve closest approach. `ST_Contains` and `ST_Within` follow full DE-9IM semantics in local bbox-centered XY coordinates (preserving precision in large State Plane coordinates): polygon atoms of `A` are unioned (`AreaUnion`), odd-degree linear endpoints of `A` define its 1D boundary, every `LineString` segment of `B` is partitioned at every crossing or vertex with `A` so each sub-segment midpoint is tested (correctly rejecting chords spanning an interior hole), and polygon containment verifies both small `AreaDifference(B, A)` and area conservation (`AreaIntersection(B, A) == Area(B)`).
- **True 3D XYZ (`ST_3D*`):** Never lifts 2D coordinates to `Z = 0` (mixed 2D/3D inputs raise an error). Computes exact 3D point/segment distances and exact zero-approximation triangulation of planar linear polygons. `LineString`-vs-`Polygon` checks ray-facet piercing (so segments piercing a polygon's interior are detected even when far from edges), and `Polygon`-vs-`Polygon` combines transverse facet intersection search with 3D facet closest approach.
- **Footprints (`iModel_footprint`) & explicit conversions (`iModel_to_ogc`, `iModel_tessellate`):**
  - `iModel_footprint` rejects point, linear, open-curve, text, and image entries. Curved regions are stroked and meshes, solids, surfaces, and BReps are faceted with the caller-supplied `chordTolerance`; faces are projected orthogonally onto `Z = 0` centered around the geometry's XY bounding box (preserving full floating-point precision in large State Plane / georeferenced coordinates); vertical or degenerate projections (`|area| <= 1e-12`) are dropped; opposite shared half-edges on triangulated meshes are canceled before extracting boundary loops; and all surviving loops are merged in a single batch winding-number union (`CurveVector::AreaAnalysis`) and translated back to world XY as an OGC `Polygon` or `MultiPolygon` preserving holes (or `POLYGON EMPTY` if all faces are vertical or cancel).
  - **Local-origin faceting for large coordinates:** When faceting `SolidPrimitive`s, `BsplineSurface`s, or `CurveVector` regions positioned far from the origin (for example State Plane coordinates `> 1e4` from `(0, 0, 0)`), geometry is temporarily translated to its local bounding-box center before faceting and translated back afterward so closed-mesh vertex stitching and parity-region triangulation stay numerically accurate.
  - **Tolerance scaling & safety check:** When a `GeometryPart` applies a scale transform, the world-space `chordTolerance` is divided by the transform's maximum column magnitude so world-space chord error is preserved. Before allocating facets or stroke points, tolerances finer than `diag * 1e-6` (surfaces/solids) or `diag * 1e-9` (curves) are rejected.

### Numerical Tolerances, Work Caps & Cancellation

| Parameter / Guardrail | Value / Behavior | Purpose |
| --- | --- | --- |
| Geometric touch / snap epsilon | `1e-9` (world units) | Snaps distances `<= 1e-9` to `0.0`, bounds polygon area-difference checks, and cushions AABB pruning |
| `Nearest3d` tie / stopping epsilon | `1e-12` | Monotone lower-bound stopping cushion (`lowerBound > d_k + 1e-12`) |
| Degenerate area / volume / determinant epsilon | `1e-12` | Drops vertical footprint faces; rejects zero-volume meshes and singular `GeometryPart` transforms |
| Containment ray edge-hit deduplication | `1e-7` | Prevents double-counting shared mesh edges/vertices in the 3-ray parity test |
| Host BRep property tolerance | `1e-6` (relative) | Relative accuracy for `BRepEntity` volume and surface-area evaluation |
| Minimum relative `chordTolerance` | `diag * 1e-6` (surfaces/solids), `diag * 1e-9` (curves) | Rejects pathological tolerances before tessellation or stroking allocates memory |
| Serialized geometry value (`IMGQ`) cap | `64 MiB` (`250,000` entries, `50,000` part definitions; up to `4,000,000` scanned ops when spatially pruning in `Nearest3d`) | Bounds single-element decode memory |
| Mesh / stroke cap per operation | `1,000,000` facets (`3,000,000` vertices / points) | Prevents runaway memory allocation during tessellation or mesh extraction |
| Per-cursor cache & candidate row cap | `64 MiB` cursor cache, `5,000,000` candidate rows | Bounds nonindexed spatial element caching and broad-phase candidate scans |
| Cooperative query cancellation | Checked across R-tree, decode, mesh, raycast, and pairwise loops | Honors SQLite query interrupts (`SQLITE_INTERRUPT`) promptly |

## Multi-Domain Usage Examples

### Inspecting Element Geometry, `GeometryPart` Instances, and `IGeometry`

Read cheap placement metadata and `BBox` from `GeomVLib.ElementGeometry` without decompressing the geometry stream, and expand shared `GeometryPart` references with `GeomVLib.GeometryEntries`. The `IGeometry` column is returned as IModelJson and can be parsed directly with [IModelJson.Reader.parse]($geometry):

```ts
[[include:ECSqlGeometryQueries.InspectAndEntries]]
```

### Plant / MEP: Index-Assisted 3D Solid Clash & Clearance

Find all clashes, touches (`Gap = 0`), containment cases, and clearance violations (`Gap <= :clearance`) between cylindrical piping and structural steel. Passing `ga.BBox` (not `ga.Geometry`) into `GeomVLib.Candidates3d` ensures elements with no spatial-index neighbors never decompress their `GeometryStream`, wrapping curved pipe solids in `iModel_tessellate(ga.Geometry, 0.005)` keeps tessellation tolerance explicit (planar steel boxes evaluate directly), and computing `iModel_solid_distance` inside a subquery that ends with `LIMIT -1` evaluates it once per candidate pair (without `LIMIT -1`, SQLite flattens the subquery and evaluates the function in both `WHERE` and `SELECT`):

```ts
[[include:ECSqlGeometryQueries.PlantClashClearance]]
```

### Building / BIM: Room Footprint Containment & Solid Quantity Takeoff

Project building spaces (including openings/holes) with `iModel_footprint`, test XY equipment placement with `ST_Contains` / `ST_Area`, and compute exact closed-solid volumes and true 3D surface areas while filtering out open shells via `iModel_is_solid`:

```ts
[[include:ECSqlGeometryQueries.BuildingFootprintAndVolume]]
```

### Civil / Corridor: 3D Alignment Length, Curve Linearization, and Global Nearest-k Assets

Compare true sloped 3D alignment length (`ST_3DLength`) against plan XY length (`ST_Length`), explicitly linearize curved road/rail arcs with a caller-specified `chordTolerance`, and find the exact `k` nearest 3D assets using `GeomVLib.Nearest3d`:

```ts
[[include:ECSqlGeometryQueries.CivilAlignmentAndNearest]]
```

### Electrical Grid / Utilities: XY Crossings vs. True 3D Conductor Clearance

Overhead conductors crossing in plan view at different elevations illustrate why 2D and 3D predicates are kept strictly separate. Use `GeomVLib.Candidates2d` for plan-view crossings regardless of height, and `ST_3DDistance` / `ST_3DIntersects` for true 3D electrical clearance:

```ts
[[include:ECSqlGeometryQueries.ElectricalXYvs3D]]
```

### 2D Drawings, Frame Isolation, and WKT/WKB Interchange

Query 2D `DrawingGraphic` elements safely within their `model2d:0x...` frame using `GeomVLib.Candidates2d`, associate external WKT/WKB search polygons via `iModel_in_frame`, and export OGC geometry using `ST_AsText` / `ST_AsBinary`:

```ts
[[include:ECSqlGeometryQueries.Drawing2dAndWkt]]
```

### GIS / Site Boundary & Setback Geofencing

Import an external parcel or right-of-way polygon from ISO WKB/EWKB bytes with `ST_GeomFromWKB`, bind it directly into the `'spatial3d'` frame via `iModel_in_frame` (preserving SRID metadata), and use `GeomVLib.Candidates2d` with `ST_DWithin` and `ST_Within` to separate assets fully inside the boundary from those in the setback zone:

```ts
[[include:ECSqlGeometryQueries.SiteGeofencingWkb]]
```

### Ad-Hoc 3D Point / Sensor Proximity Search

Query assets around an arbitrary 3D coordinate without needing a seed element: pass a `Range3d` bound with [QueryBinder.bindRange3d]($common) to `GeomVLib.Candidates3d` plus `ST_3DDWithin` for a 3D radius filter, or pass `iModel_in_frame(ST_GeomFromText('POINT Z (...)'), 'spatial3d')` directly to `GeomVLib.Nearest3d` (with `NULL` for `excludeElementId`) for ranked nearest-`k` results:

```ts
[[include:ECSqlGeometryQueries.PointProximityAndNearest]]
```

### Keep-Out / Maintenance Envelopes & Occupied-Solid Containment

Verify whether equipment collides with, is fully enclosed inside, or violates clearance against a keep-out volume. Because `iModel_solid_intersects` and `iModel_solid_dwithin` evaluate occupied 3D solid volumes rather than boundary surfaces alone, equipment strictly inside a keep-out box is flagged as intersecting (`1`) even when its faces never touch the box walls:

```ts
[[include:ECSqlGeometryQueries.KeepOutEnvelopeSolids]]
```

### Facade & Coating Surface-Area Takeoff by `SubCategoryId` and `GeometryClass`

Sum true 3D surface area over open meshes, surfaces, or uncapped primitives with `iModel_surface_area` (which does not require closed solids), filtering `GeometryClass = 0` (`Primary`) to exclude `Construction` guide geometry and grouping by `SubCategoryId`:

```ts
[[include:ECSqlGeometryQueries.SurfaceTakeoffBySubCategory]]
```

### OGC Export & Geometry Auditing

Convert native elements explicitly to OGC via `iModel_to_ogc` (`'exact'` expands `GeometryPart` instances into query-space coordinates with zero approximation; `'footprint'` projects curved solids using an explicit `chordTolerance`), and inspect `ST_GeometryType`, `ST_CoordDim`, `ST_SRID`, and `ST_IsEmpty`:

```ts
[[include:ECSqlGeometryQueries.OgcExportAndAudit]]
```

### Lightweight Broad-Phase Queries Directly on `BisCore.SpatialIndex`

When AABB precision is sufficient, invoke `iModel_spatial_overlap_aabb_xy` (XY-only overlap ignoring Z) or `iModel_spatial_distance_aabb` (best-first ascending 3D AABB lower-bound distance ordering) directly against `BisCore.SpatialIndex` without decoding any `GeometryStream`:

```ts
[[include:ECSqlGeometryQueries.DirectSpatialIndexMatchers]]
```

### Non-Spatial 3D Template Models (`model3d:0x...`) & `ModelId` Pushdown

Non-spatial `GeometricModel3d` instances (such as 3D template models) occupy their own `model3d:0x...` frame isolated from `'spatial3d'` even when coordinates overlap. Passing a template element's framed `BBox` into `GeomVLib.Candidates3d` searches only that model; within `'spatial3d'`, push `WHERE c.ModelId = :modelId` onto `Candidates3d` to restrict candidates to a single model:

```ts
[[include:ECSqlGeometryQueries.TemplateModel3dFrame]]
```

### Mixed-Geometry Nearest-`k` & Heterogeneous Model Pre-Filtering

In real-world iModels mixing curved solids, meshes, curves, and `GeometryPart` assemblies, pass a positive 5th `chordTolerance` argument to `GeomVLib.Nearest3d` (which prunes distant part instances by their lightweight part BBoxes against the active top-`k` cutoff), and use `iModel_is_solid`, `iModel_is_ogc`, `iModel_can_footprint`, and `iModel_entry_count` to classify elements before calling strict OGC, footprint, or single-entry solid functions:

```ts
[[include:ECSqlGeometryQueries.MixedNearestAndPrefilters]]
```

### Runtime Capability Discovery

Inspect all supported virtual tables, functions, and approximation policies dynamically at runtime:

```ts
[[include:ECSqlGeometryQueries.Capabilities]]
```

## Performance Guidelines & Best Practices

1. **Bind element and model IDs with `QueryBinder.bindId`:** Table-valued function parameters (`ElementGeometry(:elementId)`, `GeometryEntries(:elementId)`, `Nearest3d(..., :excludeId, :modelId)`) are untyped at bind time. Always pass `Id64String` values via [QueryBinder.bindId]($common) (not `QueryBinder.from({ elementId })`, which binds a string and yields 0 rows).
2. **Always prune with `BBox` before decoding `Geometry`:** Pass `g.BBox` (or a bound `Range3d` via `QueryBinder.bindRange3d`) to `GeomVLib.Candidates3d` / `GeomVLib.Candidates2d`. Because `ElementGeometry` decodes `Geometry` lazily only when selected, outer rows with zero candidate hits skip `GeometryStream` decompression completely.
3. **Push `ModelId` filters onto candidate and nearest TVFs:** Adding `WHERE c.ModelId = :modelId` on `Candidates3d` / `Candidates2d` or passing `:modelId` as the 4th argument to `Nearest3d` restricts both R-tree hits and non-indexed spatial fallback scans to that model. On read-only iModels, cross-model non-indexed scans are also cached per connection (keyed by SQLite's `data_version`) so subsequent queries reuse the cached list without rescanning.
4. **Use the 5th `chordTolerance` argument on `Nearest3d` for heterogeneous models:** In general-3D mode (`chordTolerance > 0`), `Nearest3d` tessellates solids/curves as needed and prunes distant `GeometryPart` instances by their lightweight part bounding boxes against the active top-`k` distance cutoff — avoiding decoding far-away parts inside site-spanning multi-part elements.
5. **Avoid evaluating expensive predicates twice:** SQLite does not automatically deduplicate user-defined functions repeated in `SELECT` and `WHERE`, and it flattens plain subqueries into the outer query. When you need both filtering and the numeric distance, compute `iModel_solid_distance` or `ST_3DDistance` in a `FROM` subquery that ends with `LIMIT -1`; the `LIMIT` stops flattening, so the function runs once per row.
6. **Filter heterogeneous models with capability predicates (`iModel_is_solid`, `iModel_is_ogc`, `iModel_can_footprint`, `iModel_entry_count`):** `iModel_volume`, `iModel_surface_area`, `iModel_footprint`, `iModel_solid_*`, and strict `ST_*` / `ST_3D*` raise errors on unsupported or multi-entry elements rather than returning misleading zeros. Pre-filter elements (or expand entries with `GeomVLib.GeometryEntries`) using these predicates so mixed-geometry queries skip unsupported rows cleanly.
7. **Prefer ConcurrentQuery workers for expensive queries:** Default [IModelDb.createQueryReader]($backend) and frontend [IModelConnection.createQueryReader]($frontend) execute geometry queries on ConcurrentQuery worker threads with active timeout and cancellation interrupts, keeping the Node.js event loop responsive. Reserve `withQueryReader` or `{ usePrimaryConn: true }` for lightweight synchronous reads or queries that must inspect uncommitted local transactions.

## Roadmap & Planned Enhancements

> **Note:** Items below describe planned future directions for the experimental geometry query layer and are not yet implemented. Use `GeomVLib.Capabilities(NULL)` to inspect the exact set of functions and virtual tables available in your current build.

| Area | Planned Capabilities |
| --- | --- |
| **Expanded Spatial Search (`GeomVLib`)** | Add `GeomVLib.Nearest2d` (XY nearest-`k` for `spatial3d` and `model2d:0x...`), and introduce ray/corridor broad-phase R-tree traversal for line-of-sight and alignment queries. |
| **Richer OGC Operations & Interchange** | Expand predicates (`ST_Touches`, `ST_Crosses`, `ST_Overlaps`, `ST_Covers`), witness-point helpers (`ST_ClosestPoint`, `ST_3DClosestPoint`, `ST_Centroid`), 2D constructive/aggregate operations (`ST_Buffer`, `ST_Intersection`, `ST_Difference`, `ST_Union`, `ST_ConvexHull`), linear referencing (`ST_LineLocatePoint`, `ST_LineInterpolatePoint`), and GeoJSON (`ST_AsGeoJSON`, `ST_GeomFromGeoJSON`). |
| **Native Solids & CRS Integration** | Support direct analytic/BRep solid distance without mandatory pre-tessellation, clash witness points and penetration depth, multi-solid unioned volume, and coordinate reprojection (`ST_Transform`) between external EPSG CRS inputs and the iModel's `GeographicCRS`. |
| **Stabilization & Graduation** | Provide configurable query work budgets/diagnostics and graduate stabilized APIs out of the `ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES` opt-in. |

## Related Documentation

- [Spatial Queries](../SpatialQueries.md) — direct `BisCore.SpatialIndex` broad-phase range queries
- [ECSQL Built-in Geometry Functions](../GeometrySqlFuncs.md) — placement, point, angle, and bounding-box functions
- [ECSQLOPTIONS or OPTIONS clause](./ECSqlOptions.md) — enabling `ENABLE_EXPERIMENTAL_FEATURES`
- [Pragmas](./Pragmas.md#pragma-experimental_features_enabled) — connection-level experimental feature toggle
