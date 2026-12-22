# Spatial Geometry Queries (`GeomVLib`, `ST_*`, and `iModel_*`)

> **Experimental Feature:** `GeomVLib` table-valued functions and the OGC/solid geometry functions documented on this page are experimental. Queries must opt in using `ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES` on each statement (after a `FROM` clause, including `WITH` CTE statements) or `PRAGMA experimental_features_enabled=true` on the primary connection.
>
> **ConcurrentQuery & Frontend Support:** These virtual tables and geometry functions run on ConcurrentQuery worker connections as well as on the primary connection, so they work with default [IModelDb.createQueryReader]($backend) on the backend, [IModelConnection.createQueryReader]($frontend) on the frontend, [IModelDb.withQueryReader]($backend), and `createQueryReader(..., { usePrimaryConn: true })`. ConcurrentQuery workers read committed database state off the main thread; use `withQueryReader` or `{ usePrimaryConn: true }` when you need to observe uncommitted backend edits.

ECSQL provides a read-only spatial geometry query layer over native iModel geometry streams. It combines:

- **Lazy virtual tables (`GeomVLib.*`)** for reading element metadata, bounding boxes, stream entries (including `GeometryPart` instances), spatial candidates, 3D/2D nearest neighbors, 3D ray hits, and corridor stationing.
- **A subset of PostGIS-style OGC functions (`ST_*`)** for WKT/WKB interchange, inspection, 2D XY predicates and metrics, and 3D XYZ predicates and metrics.
- **Native geometry functions (`iModel_*`)** for frame association, conversion, footprints, volume, surface area, and clash and clearance checks on strict solids or mixed 3D geometry.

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

Use `PRAGMA experimental_features_enabled=false` to disable the connection-level opt-in. Subsequent queries require their own opt-in, even when reusing the same SQL text.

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
| `model3d:0x<hex>` | Model-local 3D coordinate frame of a `GeometricModel3d` that is a template or has `IsNotSpatiallyLocated = true`. |
| `model2d:0x<hex>` | Model-local 2D coordinate frame of a specific 2D `DrawingModel` or `SheetModel`. |
| `unframed` / `unframed:srid:<n>` | Standalone OGC geometry created via `ST_GeomFromText` or `ST_GeomFromWKB` before association with an iModel frame. |

**Frame safety rules:**

- Binary operations (`ST_Intersects`, `ST_3DDistance`, `iModel_solid_distance`, etc.) **reject** mismatched frames with an explicit error — you cannot accidentally compare coordinates from two different 2D drawings, a 2D drawing against 3D spatial data, or an unframed WKT literal against an iModel element.
- Two unframed OGC literals with matching SRIDs can be compared directly.
- Use `iModel_in_frame(ogcGeom, frameId)` only when the coordinates already belong to that frame. It preserves the SRID and does **not** reproject coordinates. Repeating the same association is allowed; switching frames is not.
- `Candidates2d`, `Candidates3d`, `Nearest2d`, `Nearest3d`, `RayHits`, and `Corridor` validate a `model3d:...` frame against the database. A missing model or a spatially located model is an error. To search one spatial model, use `spatial3d` with a model filter.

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

Returns one row per occurrence, including the children of each `GeometryPart` instance. The cursor decompresses the element stream, opens parts as it reaches them, and reuses completed part definitions. It transforms and serializes an occurrence only when SQLite requests `Geometry` or `IGeometry`. A simple `LIMIT 1` can therefore stop before later entries or parts are read; sorting or aggregating may require all rows.

Equality filters on `GeometryClass` and `SubCategoryId` preserve the original `EntryPath` indices. Inline entries can be skipped before decoding. Part entries are matched using their effective symbology, since a child can override its instance.

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Element's `ECInstanceId`. |
| `ModelId` | `Id` | Element's `ModelId`. |
| `FrameId` | `string` | Element's coordinate frame string. |
| `EntryPath` | `string` | Slash-separated occurrence path (for example `'0'`, `'1'`, or `'0/0'` for an entry inside a `GeometryPart` instance). |
| `NativeType` | `string` | Entry kind: `'Point'`, `'MultiPoint'`, `'LineString'`, `'Polygon'`, `'CurvePrimitive'`, `'CurveVector'`, `'SolidPrimitive'`, `'Polyface'`, `'BsplineSurface'`, `'BRepEntity'`, `'TextString'`, or `'Image'`. Part instances emit their children, not a separate wrapper row. |
| `PartId` | `Id` | Referenced `GeometryPart` ID for expanded part entries, or `NULL` for inline entries. |
| `SubCategoryId` | `Id` | Effective `SubCategory` ID for the entry, or `NULL`. |
| `GeometryClass` | `int` | `GeometryClass` integer value (`0` = Primary, `1` = Construction, etc.). |
| `Geometry` | `binary` | Single-entry self-contained geometry value usable with `ST_*` and `iModel_*` functions. |
| `IGeometry` | `IGeometry` | Lossless `Bentley.Geometry.Common.IGeometry` value (automatically serialized as IModelJson by ECSQL row readers, parseable via [IModelJson.Reader.parse]($geometry)), or `NULL` for non-`IGeometry` entries such as `BRepEntity`, `TextString`, or `Image`. |

### `GeomVLib.Candidates3d(queryRangeOrGeometry, distance)`

Returns elements whose bounding boxes may overlap the query box expanded by `distance` along each axis. In `spatial3d`, this includes indexed and nonindexed spatial elements. In `model3d:...`, it scans placements in that model. Use a distance or intersection predicate to rule out false positives.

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

- Tests only the X and Y bounds, including when using the R-tree matcher `iModel_spatial_overlap_aabb_xy`. Different elevations do not exclude a candidate.
- Supports `spatial3d`, `model3d:0x...`, and `model2d:0x...` frames, as well as `WHERE c.ModelId = :modelId` pushdown.
- Returns the same columns (`ElementId`, `ModelId`, `InSpatialIndex`) as `Candidates3d`.

### `GeomVLib.Nearest3d(queryGeometry, k [, excludeElementId [, modelId [, chordTolerance [, categoryId [, classFilter]]]]])`

Returns up to `k` nearest elements in the query frame. The optional `chordTolerance` selects the distance calculation and can change the ranking.

- `queryGeometry` must be a **framed** 3D `Geometry` value (`spatial3d` or `model3d:0x...`). Unframed literals must first be wrapped in `iModel_in_frame(...)`; 2D frames are rejected.
- `k` must be an integer from `0` through `5,000,000`. A valid empty query or `k = 0` returns no rows.
- `excludeElementId` (e.g., the seed element itself), `modelId`, `categoryId`, and `classFilter` (e.g., `'BisCore:PhysicalElement'` or `'ONLY BisCore:PhysicalElement'`) restrict candidates **before** the `k` limit. Use `NULL` for an unused optional argument. Filtering `n.ModelId` or category in an outer `WHERE` instead filters the already ranked results and can return fewer neighbors.
- **Strict OGC mode (tolerance omitted or `NULL`):** Uses `ST_3DDistance` on supported 3D OGC geometry. Here, *exact* means no curve or surface approximation; numerical tolerances still apply. A non-OGC query or a non-OGC candidate that needs distance evaluation raises an error. The search does not validate candidates it can rule out by their boxes.
- **Mixed-geometry mode (finite, positive fifth argument):** Accepts 3D OGC geometry, curves, solids, meshes, surfaces, and BReps. Curves and surfaces are approximated with line segments and facets at `chordTolerance`. Closed solids represent occupied volumes, so containment gives distance `0`. Text/image-only candidates are skipped; a text/image-only query raises an error. Changing the tolerance can change both distances and which neighbors are returned.
- The table ranks by `(Distance ASC, ElementId ASC)`. Use `ORDER BY n.Distance, n.ElementId` to preserve that order in the final result, especially after joins.

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Matching element's `ECInstanceId`. |
| `ModelId` | `Id` | Matching element's `ModelId`. |
| `Distance` | `double` | 3D distance in query coordinates: exact for strict OGC input, tolerance-dependent for approximated geometry. |

### `GeomVLib.Nearest2d(queryGeometry, k [, excludeElementId [, modelId [, chordTolerance [, categoryId [, classFilter]]]]])`

Plan-view (XY-only, ignoring Z) nearest-`k` search with the same pre-limit filters (`excludeElementId`, `modelId`, `categoryId`, `classFilter`) and strict-OGC vs. explicit-`chordTolerance` modes as `Nearest3d`. Supports `spatial3d`, `model3d:0x...`, and `model2d:0x...` frames. Returns `(ElementId, ModelId, Distance)`.

### `GeomVLib.RayHits(raySegment, chordTolerance [, maxHits [, excludeElementId [, modelId [, categoryId [, classFilter]]]]])`

Casts a finite 3D ray segment (`LINESTRING Z` with 2 distinct points in `spatial3d` or `model3d:0x...`) and returns intersected elements ordered by `(Distance ASC, ElementId ASC)`. Curved surfaces and primitives are approximated at `chordTolerance`. Pass `maxHits` (or `NULL` for all hits) to stop early after the closest hits; optional pre-filters (`excludeElementId`, `modelId`, `categoryId`, `classFilter`) apply before `maxHits`.

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Hit element's `ECInstanceId`. |
| `ModelId` | `Id` | Hit element's `ModelId`. |
| `Distance` | `double` | Distance from the ray origin along the ray segment to the earliest intersection. |
| `Fraction` | `double` | Normalized ray parameter in `[0, 1]` (`Distance / rayLength`). |
| `HitPoint` | `binary` | Framed 3D OGC `POINT Z` at the earliest intersection. |

### `GeomVLib.Corridor(centerline, radius, chordTolerance [, excludeElementId [, modelId [, categoryId [, classFilter]]]])`

Returns 3D elements within `radius` (finite, non-negative) of a 3D `LINESTRING Z` (or linear `CurveVector`) `centerline`, ordered by `(Station ASC, Distance ASC, ElementId ASC)`. Curved geometry is approximated at `chordTolerance`. Optional pre-filters (`excludeElementId`, `modelId`, `categoryId`, `classFilter`) narrow candidates before exact distance evaluation.

| Column | Type | Description |
| --- | --- | --- |
| `ElementId` | `Id` | Matching element's `ECInstanceId`. |
| `ModelId` | `Id` | Matching element's `ModelId`. |
| `Distance` | `double` | Shortest 3D distance from the centerline to the element (`<= radius`). |
| `Station` | `double` | Arc-length distance from the start of `centerline` to the closest point on the centerline. |
| `Fraction` | `double` | Normalized station fraction in `[0, 1]` (`Station / centerlineLength`). |

### `GeomVLib.Capabilities(kindFilter)`

Queryable runtime catalog of every registered geometry virtual table, scalar function, and R-tree match function. Pass `NULL` (or `'all'`) to list all capabilities, or filter by kind (`'tvf'`, `'function'`, or `'rtree_match'`).

| Column | Type | Description |
| --- | --- | --- |
| `Name` | `string` | Registered function or virtual table name. |
| `Kind` | `string` | `'tvf'`, `'function'`, or `'rtree_match'`. |
| `Signature` | `string` | Parameter list signature. |
| `Semantics` | `string` | Summary of behavior and edge cases. |
| `ApproximationPolicy` | `string` | `'exact'`, `'explicit_tolerance'`, `'exact_or_explicit_tolerance'` (`Nearest2d` and `Nearest3d`), `'conservative_broad_phase'`, or `'metadata'`. |
| `Status` | `string` | `'experimental'`. |

## Function Reference

### OGC Construction, Interchange & Inspection

WKT and WKB accept XY or XYZ coordinates, not measures (`M`/`ZM`) or mixed dimensions. Top-level `EMPTY` values are supported. A `GEOMETRYCOLLECTION` may contain points, linestrings, and polygons, but not nested collections or `MULTI*` members. Empty members of collections or multi-geometries are rejected rather than dropped. For example, `GEOMETRYCOLLECTION EMPTY` is valid; `GEOMETRYCOLLECTION(POINT EMPTY,POINT(1 2))` is not.

| Function | Description |
| --- | --- |
| `ST_GeomFromText(wkt [, srid])` | Parses 2D/3D OGC WKT (`POINT`, `LINESTRING`, `POLYGON`, `MULTI*`, `GEOMETRYCOLLECTION`, including `Z` and `EMPTY`) into an unframed geometry value. |
| `ST_GeomFromWKB(wkb [, srid])` | Parses 2D/3D ISO WKB or EWKB binary bytes into an unframed geometry value. |
| `ST_GeomFromGeoJSON(geojson [, srid])` | Parses a 2D or 3D GeoJSON geometry object (`Point`, `LineString`, `Polygon`, `Multi*`, `GeometryCollection`), not a `Feature` or `FeatureCollection`. The result is unframed. The SRID (default `4326`) labels the input coordinates without converting them. |
| `ST_AsText(geom)` | Exports supported OGC geometry to canonical PostGIS-style WKT. Raises an error on non-OGC native geometry. |
| `ST_AsBinary(geom)` | Exports supported OGC geometry to ISO WKB binary bytes (`Uint8Array`). Raises an error on non-OGC native geometry. |
| `ST_AsGeoJSON(geom)` | Writes a GeoJSON geometry object using the existing coordinates, without reprojection or frame metadata. For RFC 7946, supply WGS84 longitude/latitude coordinates. Non-OGC native geometry raises an error. |
| `ST_GeometryType(geom)` | Returns PostGIS type name (`'ST_Point'`, `'ST_LineString'`, `'ST_Polygon'`, `'ST_MultiPoint'`, `'ST_MultiLineString'`, `'ST_MultiPolygon'`, `'ST_GeometryCollection'`). |
| `ST_CoordDim(geom)` | Returns coordinate dimension (`2` or `3`). |
| `ST_SRID(geom)` | Returns SRID integer metadata (independent of `FrameId`). |
| `ST_IsEmpty(geom)` | Returns `1` if the geometry is `EMPTY`, `0` otherwise. |

### 2D OGC Predicates & Metrics (Strict XY, Ignores Z)

Strict 2D and 3D predicates validate the input types before using bounding boxes to rule out a match. For example, two disjoint native solids are still invalid inputs to `ST_Intersects`. Use `iModel_solid_intersects` for occupied volumes or explicitly convert the inputs to OGC geometry. The `ST_DWithin` and `ST_3DDWithin` comparisons allow `1e-9` query units beyond the supplied distance.

| Function | Description |
| --- | --- |
| `ST_Intersects(geomA, geomB)` | `1` if geometries intersect in XY, `0` otherwise. |
| `ST_Contains(geomA, geomB)` | `1` if `geomA` contains `geomB` in XY (respects polygon boundaries and holes). |
| `ST_Within(geomA, geomB)` | `1` if `geomA` is within `geomB` in XY (`ST_Contains(geomB, geomA)`). |
| `ST_DWithin(geomA, geomB, distance)` | `1` if 2D XY distance is `<= distance`. |
| `ST_Distance(geomA, geomB)` | 2D XY Euclidean distance, or `NULL` if either input is `EMPTY`. |
| `ST_Length(geom)` | 2D XY length of linear geometries (`0` for non-linear OGC geometries). |
| `ST_Area(geom)` | 2D XY projected area of polygonal geometries, subtracting holes (`0` for non-areal OGC geometries). |
| `ST_Centroid(geom)` | 2D XY geometric centroid (`POINT`) of an OGC geometry (area-weighted for polygons respecting holes, length-weighted for linestrings, arithmetic mean for points; `POINT EMPTY` for empty inputs). |

### 2D Constructive, Set & Linear Referencing Operations

These functions operate on OGC geometries in strict 2D XY coordinates (ignoring Z on constructive/set operations, and interpolating Z when present on `ST_LineInterpolatePoint`). Binary operations require both arguments to share a coordinate frame. Convert native solids with `iModel_footprint` or `iModel_to_ogc` before calling them.

| Function | Description |
| --- | --- |
| `ST_ConvexHull(geom)` | Returns the 2D XY convex hull (`Point`, `LineString`, `Polygon`, or `EMPTY`), preserving frame and SRID. |
| `ST_Buffer(geom, distance [, chordTolerance])` | Returns a 2D XY rounded-join/rounded-cap buffer polygon (`distance > 0` expands all OGC types; `distance < 0` erodes polygons and returns `POLYGON EMPTY` if collapsed; `distance = 0` cleans polygons). Optional positive `chordTolerance` controls arc approximation. |
| `ST_Intersection(geomA, geomB)` | Returns the 2D XY set intersection of two OGC geometries (polygons, linestrings, points, multi-geometries, collections). |
| `ST_Difference(geomA, geomB)` | Returns the 2D XY set difference `geomA \ geomB`. |
| `ST_Union(geomA, geomB)` | Returns the 2D XY set union `geomA U geomB`. |
| `ST_LineLocatePoint(lineGeom, pointGeom)` | Returns the normalized 2D XY fraction in `[0, 1]` of the closest point on a single `LineString` to `pointGeom`. Rejects `MultiLineString`. |
| `ST_LineInterpolatePoint(lineGeom, fraction)` | Returns the interpolated 2D or 3D `POINT` at normalized fraction `[0, 1]` along a `LineString`. Rejects `MultiLineString` and out-of-range fractions. |

### Coordinate Reprojection (`ST_Transform`)

| Function | Description |
| --- | --- |
| `ST_Transform(geom, targetSridOrFrame)` | Reprojects an OGC geometry to a positive EPSG code (such as `4326`, `3857`, or `32618`) or `'spatial3d'`. A positive input SRID identifies the source CRS even on a framed geometry. SRID `0` is accepted only for `spatial3d` input. Conversions from or to the iModel's spatial coordinates require a valid `GeographicCRS`; EPSG-to-EPSG conversions do not. The result retains the input dimension. Unknown EPSG codes raise an error. |

### 3D OGC Predicates & Metrics (True XYZ)

`ST_3D*` functions use Cartesian XYZ distances. Binary operations reject a mix of XY and XYZ inputs. Two XY inputs have no elevation difference; use XYZ inputs when comparing elevations.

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

### Convex Solid Comparisons

Each argument must represent **one closed, nondegenerate convex polyhedron** in the same 3D frame. Planar solid primitives and closed polyface meshes are supported. A SQL `NULL` argument returns `NULL`. Empty geometry, multiple solids, open meshes, non-convex shapes, curved primitives, and BReps raise errors. `iModel_is_solid` alone does not establish convexity. Explicit tessellation measures the resulting mesh, not the original curved surface.

| Function | Result |
| --- | --- |
| `iModel_3d_contains(a, b)` | `1` if all of `b` is inside or on the boundary of `a`, including equality; otherwise `0`. |
| `iModel_3d_within(a, b)` | Equivalent to `iModel_3d_contains(b, a)`. |
| `iModel_3d_penetration_depth(a, b)` | Shortest translation distance needed to remove interior overlap without rotation. Touching and separated solids both return `0`. |
| `iModel_3d_closest_points(a, b)` | A `LINESTRING Z` from a point on or in `a` to a nearest point on or in `b`, in the input frame. For contact or overlap the endpoints coincide. Ties need not yield a unique segment. |

Use `ST_3DLength(iModel_3d_closest_points(a, b))` for the gap and `ST_AsText` to inspect the endpoints. A zero gap with positive depth indicates interior overlap; a zero gap with zero depth indicates contact. For a box fully inside another, depth includes the distance to move the **entire** inner box out, not just the gap between faces.

### Mixed 3D Distance and Clearance

Use `iModel_3d_*` when an element combines different kinds of geometry, such as a pipe surface and a centerline. These functions use the same mixed-geometry calculation as `GeomVLib.Nearest3d` with a positive fifth argument. Unlike `iModel_solid_*`, they accept open surfaces, meshes, curves, and points alongside closed solids. A line entirely inside a closed solid has distance `0`; a line inside an uncapped cylinder need not touch its surface.

| Function | Result |
| --- | --- |
| `iModel_3d_distance(geomA, geomB, chordTolerance)` | Minimum 3D distance between the two inputs, in the coordinate frame's units. |
| `iModel_3d_intersects(geomA, geomB, chordTolerance)` | `1` if the inputs intersect, touch, or one lies inside a closed solid; `0` otherwise. |
| `iModel_3d_dwithin(geomA, geomB, clearance, chordTolerance)` | `1` if the distance is at most `clearance`, allowing `1e-9` query units for numerical comparisons; `0` otherwise. |

Both inputs must share a frame. A 2D model frame or a nonempty geometry without Z coordinates raises an error. Supply a finite, positive `chordTolerance` to control how finely curves and surfaces are approximated. It is not extra clearance. Changing it can change the result near a boundary. `clearance` must be finite and nonnegative.

Text and images are ignored. If either input is `EMPTY` or contains only annotations, distance returns `NULL` and both predicates return `0`. A SQL `NULL` argument instead makes all three functions return `NULL`. If a BRep cannot be restored or tessellated, the query reports an error rather than treating it as a clearance pass.

To find other elements within `0.1` query units, pass `new QueryBinder().bindId("elementId", elementId)` to `createQueryReader`. Use the colon only in ECSQL, not in the [QueryBinder.bindId]($common) call. `Candidates3d` filters bounding boxes first; `iModel_3d_dwithin` checks the remaining geometry using a chord tolerance of `0.01`.

```sql
SELECT c.ElementId
FROM GeomVLib.ElementGeometry(:elementId) a,
     GeomVLib.Candidates3d(a.BBox, 0.1) c,
     GeomVLib.ElementGeometry(c.ElementId) b
WHERE c.ElementId <> a.ElementId
  AND iModel_3d_dwithin(a.Geometry, b.Geometry, 0.1, 0.01) = 1
ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
```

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

![Placement boxes narrow the candidate set before geometry decoding and predicate evaluation](./images/geometry-query-pipeline.svg)

1. **Zero-decode placement access (`GeomVLib.ElementGeometry`):** Reading `ElementId`, `ModelId`, `FrameId`, `CoordinateDimension`, `Representation`, or `BBox` reads only placement columns — no `GeometryStream` is decompressed. `BBox` emits a raw 48-byte `Range3d` (`iModel_bbox`) for `spatial3d` elements and a 64-byte framed `IMGB` blob for `model3d:...` / `model2d:...` elements. The `Geometry` (`IMGQ`) column is decoded lazily **only when SQLite fetches that column**.
2. **Conservative broad phase (`Candidates3d` / `Candidates2d`):**
   - In `spatial3d`, the usual path starts with `BisCore.SpatialIndex` using `iModel_spatial_overlap_aabb` or `iModel_spatial_overlap_aabb_xy`. It also checks nonindexed spatial elements (`InSpatialIndex = 0`). The full nonindexed list can be reused across cursors on a connection; local edits, rollbacks, and external commits invalidate cached results.
   - With `WHERE c.ModelId = :modelId`, the cursor can reuse index boxes for a small model instead of traversing the whole spatial index. It probes at most 33 element rows. At most 32 rows means it can buffer the model's indexed boxes; otherwise it uses the R-tree. The cursor remembers the choice for repeated probes. These thresholds are implementation details.
   - In `model3d:...` and `model2d:...`, the cursor checks placements in the specified model. It does not search the shared spatial index.
3. **Reuse across rows:** An `IMGQ` value stores each referenced part definition once. Bounded thread-local caches can reuse parsed values, decoded primitives, expanded OGC geometry, mesh range trees, and derived conversion results. SQLite can also retain constant arguments for a statement. Reuse depends on the query and the size of the cached data.
4. **Mixed 3D comparisons:** Keep `chordTolerance` consistent across rows to reuse the prepared geometry. Changing it replaces the cached approximation. When two meshes use different local frames, the calculation keeps the larger mesh's range tree and transforms the smaller mesh. Disjoint boxes rule out intersection and containment, but the distance calculation still measures the gap between the meshes.

### Nearest-`k` Search (`GeomVLib.Nearest3d`)

![Nearest3d example with two retained neighbors and an indexed box beyond the stopping distance](./images/geometry-nearest3d-algorithm.svg)

1. **Prepare the query.** Validate its 3D frame and geometry even when `k = 0`. Use strict OGC distance unless the caller supplies a positive `chordTolerance`. In mixed mode, prepare the query's points, line segments, and meshes once.
2. **Find candidates in the requested frame.** In `spatial3d`, consider nonindexed spatial elements first. Then visit indexed boxes in increasing order of their minimum possible distance from the query box. SQLite normally supplies this order with `MATCH iModel_spatial_distance_aabb(queryBox)`. For a small filtered model, the cursor sorts its buffered boxes instead. In `model3d:...`, scan the model's placements; they are **not** ordered by distance.
3. **Keep the best `k` results.** Exclude the specified element and other models before ranking. A max-heap keeps the worst retained `(Distance, ElementId)` pair at its root. Once full, the heap supplies a cutoff for skipping individual boxes. In mixed mode, the cutoff also lets the reader skip distant part streams and primitives with known ranges. An over-budget assembly can be retried with a tighter cutoff; if it still cannot be evaluated or ruled out, the query fails rather than returning partial results.
4. **Stop only on an ordered bound.** The distance between bounding boxes is a lower bound, not the reported distance. An ordered index scan can stop when the next lower bound exceeds the cutoff, including the allowance for distances that snap to zero. An unordered placement scan must continue checking later rows. Return results by increasing `Distance`, breaking ties by increasing `ElementId`.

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

![Lines that cross in XY but not in 3D, a segment crossing a hole, and a footprint that preserves a hole](./images/geometry-2d-3d-footprint.svg)

- **Strict 2D XY (`ST_*`):** Operations decompose supported geometry into points, linestrings, and polygons. `ST_Contains(A, B)` requires that no part of `B` lie outside `A` and that their interiors intersect. A point on the boundary alone is not contained. The algorithm works in local XY coordinates, splits lines at boundary crossings, and tests the intervals between them. It scales the fraction tolerance by segment length so a long segment cannot skip a narrow hole. For polygon targets it checks both the uncovered area and the intersection area using the scale of `B`, not the size of its container.
- **3D XYZ (`ST_3D*`):** Uses point and segment distances and triangulates planar linear polygons without changing their shape. A segment can pierce the interior of a polygon without touching its edges. Polygon pairs use facet intersection and closest-approach tests.
- **Footprints (`iModel_footprint`) & explicit conversions (`iModel_to_ogc`, `iModel_tessellate`):**
  - `iModel_footprint` rejects point, linear, open-curve, text, and image entries. It uses the supplied `chordTolerance` to approximate curved regions and surfaces. It projects faces onto XY in local coordinates, drops vertical or degenerate projections (`|area| <= 1e-12`), and cancels opposite shared edges on triangulated meshes. A winding-number union merges the remaining loops and preserves holes. The result is a `Polygon` or `MultiPolygon` in the original XY coordinates, or `POLYGON EMPTY` if no area remains.
  - **Local-origin faceting for large coordinates:** When faceting `SolidPrimitive`s, `BsplineSurface`s, or `CurveVector` regions positioned far from the origin (for example State Plane coordinates `> 1e4` from `(0, 0, 0)`), geometry is temporarily translated to its local bounding-box center before faceting and translated back afterward so closed-mesh vertex stitching and parity-region triangulation stay numerically accurate.
  - **Tolerance scaling & safety check:** When a `GeometryPart` applies a scale transform, the world-space `chordTolerance` is divided by the transform's maximum column magnitude so world-space chord error is preserved. Before allocating facets or stroke points, tolerances finer than `diag * 1e-6` (surfaces/solids) or `diag * 1e-9` (curves) are rejected.

### Numerical Tolerances, Work Caps & Cancellation

| Parameter / Guardrail | Value / Behavior | Purpose |
| --- | --- | --- |
| Geometric touch / snap epsilon | `1e-9` (query coordinate units) | Snaps distances `<= 1e-9` to `0.0` and cushions box pruning |
| `Nearest3d` cutoff | `1e-9` when the k-th distance is zero; otherwise `d_k + 1e-12` | Preserves ties, including a smaller element ID at a distance that rounds to zero |
| Degenerate area / volume / determinant epsilon | `1e-12` | Drops vertical footprint faces; rejects zero-volume meshes and singular `GeometryPart` transforms |
| Containment ray edge-hit deduplication | `1e-7` | Prevents double-counting shared mesh edges/vertices in the 3-ray parity test |
| Host BRep property tolerance | `1e-6` (relative) | Relative accuracy for `BRepEntity` volume and surface-area evaluation |
| Minimum relative `chordTolerance` | `diag * 1e-6` (surfaces/solids), `diag * 1e-9` (curves) | Rejects pathological tolerances before tessellation or stroking allocates memory |
| Serialized geometry value (`IMGQ`) cap | `64 MiB`, `250,000` entries, `50,000` part definitions | Limits the encoded value, not the memory required to expand it |
| Stream and expansion limits | `4,000,000` operations per stream; `250,000` resolved entries or OGC atoms; `10,000,000` expanded OGC vertices | Bounds work even when a small part is referenced many times |
| Mesh / stroke cap per operation | `1,000,000` facets (`3,000,000` vertices / points) | Prevents runaway memory allocation during tessellation or mesh extraction |
| Cache budgets | `64 MiB` for decoded part definitions per cursor; `32 MiB` each for prepared and derived geometry per thread | Estimated retained storage, not a limit on total query or process memory |
| Candidate row cap | `5,000,000` | Bounds candidate output and nearest-neighbor inspections |
| Cooperative query cancellation | Checked across R-tree, decode, mesh, raycast, and pairwise loops | Honors SQLite query interrupts (`SQLITE_INTERRUPT`) promptly |

## Multi-Domain Usage Examples

### Inspecting Element Geometry, `GeometryPart` Instances, and `IGeometry`

Read cheap placement metadata and `BBox` from `GeomVLib.ElementGeometry` without decompressing the geometry stream, and expand shared `GeometryPart` references with `GeomVLib.GeometryEntries`. The `IGeometry` column is returned as IModelJson and can be parsed directly with [IModelJson.Reader.parse]($geometry):

```ts
[[include:ECSqlGeometryQueries.InspectAndEntries]]
```

### Plant / MEP: Index-Assisted 3D Solid Clash & Clearance

Find clashes, touches, containment cases (`Gap = 0`), and clearance violations (`Gap <= :clearance`) between cylindrical piping and structural steel. `Candidates3d` can use `ga.BBox` before reading the pipe geometry. `iModel_tessellate(ga.Geometry, 0.005)` approximates the curved pipe at an explicit tolerance; planar steel boxes need no conversion. The subquery computes the gap for both filtering and display:

```ts
[[include:ECSqlGeometryQueries.PlantClashClearance]]
```

### Building / BIM: Room Footprint Containment & Solid Quantity Takeoff

Project building spaces (including openings/holes) with `iModel_footprint`, test XY equipment placement with `ST_Contains` / `ST_Area`, and compute exact closed-solid volumes and true 3D surface areas while filtering out open shells via `iModel_is_solid`:

```ts
[[include:ECSqlGeometryQueries.BuildingFootprintAndVolume]]
```

### Civil / Corridor: 3D Alignment Length, Curve Linearization, and Nearest-k Assets

Compare sloped 3D alignment length (`ST_3DLength`) against plan XY length (`ST_Length`), explicitly linearize curved road/rail arcs with a caller-specified `chordTolerance`, and find the nearest point assets in the civil model using strict `GeomVLib.Nearest3d`:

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

This parcel's WKB coordinates already match the iModel's spatial coordinates, so `iModel_in_frame` can associate them without conversion. If they differ, use `ST_Transform(ST_GeomFromWKB(:parcelWkb, :sourceSrid), 'spatial3d')` on a georeferenced iModel instead. Use `GeomVLib.Candidates2d` with `ST_DWithin` and `ST_Within` to separate assets fully inside the parcel from those in the setback zone:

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

### Centroids, 2D Plan Nearest-`k`, and Category/Class Pre-Limit Filters

Compute area-weighted 2D centroids with `ST_Centroid` (composing with `iModel_footprint` for 3D solids), rank plan-view neighbors ignoring elevation with `GeomVLib.Nearest2d` (in both `spatial3d` and `model2d:` frames), and apply `categoryId` / `classFilter` arguments on `Nearest3d` / `Nearest2d` so candidates are filtered before applying the `k` limit:

```ts
[[include:ECSqlGeometryQueries.CentroidNearest2dAndFilters]]
```

### 3D Ray Casting (`GeomVLib.RayHits`) & Stationed Corridor Envelopes (`GeomVLib.Corridor`)

Cast finite 3D rays for elevation probes, line-of-sight checks, and pick queries with `GeomVLib.RayHits`, or query elements within a cylindrical radius around a 3D centerline with linear stationing (`Station`, `Fraction`, `Distance`) using `GeomVLib.Corridor`:

```ts
[[include:ECSqlGeometryQueries.RayHitsAndCorridor]]
```

### GeoJSON Interchange & Coordinate Reprojection (`ST_AsGeoJSON`, `ST_GeomFromGeoJSON`, `ST_Transform`)

For RFC 7946 GeoJSON, transform the footprint from a georeferenced iModel to WGS84 longitude/latitude before export. `ST_AsGeoJSON` alone would write the iModel's local coordinates. The second query parses a WGS84 point and projects it to Web Mercator:

```ts
[[include:ECSqlGeometryQueries.GeoJsonAndTransform]]
```

### 2D Buffers & Boolean Set Operations (`ST_Buffer`, `ST_Intersection`, `ST_Difference`, `ST_Union`)

Expand or erode 2D footprints with positive/negative rounded buffers and compute 2D polygon/line/point set intersections, differences, and unions:

```ts
[[include:ECSqlGeometryQueries.BufferAndSetOperations]]
```

### Convex Hulls & Linear Referencing (`ST_ConvexHull`, `ST_LineLocatePoint`, `ST_LineInterpolatePoint`)

Compute 2D convex hulls and locate or interpolate normalized station fractions along alignments:

```ts
[[include:ECSqlGeometryQueries.ConvexHullAndLinearReferencing]]
```

### Runtime Capability Discovery

Inspect all supported virtual tables, functions, and approximation policies dynamically at runtime:

```ts
[[include:ECSqlGeometryQueries.Capabilities]]
```

## Performance Guidelines & Best Practices

1. **Bind element and model IDs with `QueryBinder.bindId`:** Table-valued function parameters (`ElementGeometry(:elementId)`, `GeometryEntries(:elementId)`, `Nearest3d(..., :excludeId, :modelId)`) are untyped at bind time. Always pass `Id64String` values via [QueryBinder.bindId]($common) (not `QueryBinder.from({ elementId })`, which binds a string and yields 0 rows).
2. **Prune with `BBox` before decoding `Geometry`:** Pass `g.BBox` or a bound `Range3d` to `Candidates3d` / `Candidates2d`. When inspecting individual entries, select only the metadata you need and use `LIMIT` if you only need a prefix.
3. **Use `ModelId` to specify scope, not as a universal speedup:** Use `WHERE c.ModelId = :modelId` on candidate tables or the fourth argument of `Nearest3d` when only one model is eligible. An R-tree traversal can still visit boxes belonging to other models. A filter can save substantial work for a small model and a broad range, but add overhead when most hits already belong to the requested model. Measure with representative model sizes and search ranges.
4. **Use the 5th `chordTolerance` argument on `Nearest3d` for heterogeneous models:** In general-3D mode (`chordTolerance > 0`), `Nearest3d` tessellates solids/curves as needed and prunes distant `GeometryPart` instances by their lightweight part bounding boxes against the active top-`k` distance cutoff — avoiding decoding far-away parts inside site-spanning multi-part elements.
5. **Avoid repeated distance calculations:** SQLite may evaluate the same function separately in `SELECT` and `WHERE`. In the plant example, `LIMIT -1` on the distance subquery prevents SQLite from flattening it into the outer filtered query.
6. **Check the representation before applying a strict operation:** Use `iModel_is_ogc` for `ST_*` predicates, `iModel_is_solid(geom, 'exact')` for direct solid distance, and `iModel_can_footprint` for footprints. `iModel_volume` and `iModel_surface_area` also require a single entry. Use `iModel_entry_count` or inspect individual entries with `GeometryEntries`.
7. **Prefer ConcurrentQuery workers for expensive queries:** Default [IModelDb.createQueryReader]($backend) and frontend [IModelConnection.createQueryReader]($frontend) execute geometry queries on ConcurrentQuery worker threads with active timeout and cancellation interrupts, keeping the Node.js event loop responsive. Reserve `withQueryReader` or `{ usePrimaryConn: true }` for lightweight synchronous reads or queries that must inspect uncommitted local transactions.

### Example: Measuring Model Filters

This synthetic example uses 2,000 indexed points spaced 10 units apart in one model and three assemblies in a second model. Each query uses 50 point elements from the first model as seeds. `Candidates3d` counts hits, including the seed; `Nearest3d` requests one strict OGC neighbor and excludes the seed.

| Query over 50 seeds | All models | Point model only | Assembly model only |
| --- | ---: | ---: | ---: |
| `Candidates3d`, distance `1` | 0.15 ms (50 hits) | 0.18 ms (50 hits) | 0.07 ms (0 hits) |
| `Candidates3d`, distance `25000` | 9.21 ms (100,150 hits) | 10.22 ms (100,000 hits) | 0.08 ms (150 hits) |
| `Nearest3d`, `k = 1` | 0.52 ms (50 hits) | 0.56 ms (50 hits) | Not measured |

These are illustrative local measurements, not latency guarantees. Each cell is the median of 11 warm samples of three executions each, in milliseconds per query, using `withQueryReader` and a release build on macOS ARM64. In the same setup, reading `EntryPath` and `NativeType` with `LIMIT 1` took about 0.08 ms for both one and 500 instances of a shared 1,000-vertex linestring. Counting all 500 occurrences took about 0.14 ms.

## Roadmap & Planned Enhancements

> **Note:** Items below describe planned future directions for the experimental geometry query layer and are not yet implemented. Use `GeomVLib.Capabilities(NULL)` to inspect the exact set of functions and virtual tables available in your current build.

| Area | Planned Capabilities |
| --- | --- |
| **Richer OGC Predicates & Witness Helpers** | Expand topological predicates (`ST_Touches`, `ST_Crosses`, `ST_Overlaps`, `ST_Covers`) and OGC witness-point helpers (`ST_ClosestPoint`, `ST_3DClosestPoint`). |
| **Advanced Native Solids** | Support direct analytic/BRep solid distance without mandatory pre-tessellation, extend clash witnesses and penetration depth beyond convex polyhedra, and support multi-solid unioned volume. |
| **Stabilization & Graduation** | Provide configurable query work budgets/diagnostics and graduate stabilized APIs out of the `ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES` opt-in. |

## Related Documentation

- [Spatial Queries](../SpatialQueries.md) — direct `BisCore.SpatialIndex` broad-phase range queries
- [ECSQL Built-in Geometry Functions](../GeometrySqlFuncs.md) — placement, point, angle, and bounding-box functions
- [ECSQLOPTIONS or OPTIONS clause](./ECSqlOptions.md) — enabling `ENABLE_EXPERIMENTAL_FEATURES`
- [Pragmas](./Pragmas.md#pragma-experimental_features_enabled) — connection-level experimental feature toggle
