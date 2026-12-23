/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { assert } from "chai";
import { Id64String } from "@itwin/core-bentley";
import {
  Arc3d, Box, Cone, GeometryQuery, IModelJson, LineSegment3d, LineString3d, Loop, ParityRegion,
  Point2d, Point3d, PointString3d, PolyfaceBuilder, Range3d, YawPitchRollAngles,
} from "@itwin/core-geometry";
import {
  Code, GeographicCRS, GeometricElement2dProps, GeometryClass, GeometryParams, GeometryPartProps,
  GeometryStreamBuilder, IModel, PhysicalElementProps, QueryBinder, QueryRowFormat,
  SubCategoryAppearance,
} from "@itwin/core-common";
import {
  DocumentListModel, Drawing, DrawingCategory, DrawingGraphic, EditTxn, GenericSchema,
  GeometryPart, PhysicalModel, PhysicalObject, SpatialCategory, StandaloneDb, SubCategory,
  TemplateRecipe3d, withEditTxn,
} from "@itwin/core-backend";
import { IModelTestUtils } from "./IModelTestUtils";

/** Runnable multi-domain examples for ECSQL spatial geometry queries (`GeomVLib`, `ST_*`, `iModel_*`). */
describe("ECSQL spatial geometry query examples", () => {
  let iModel: StandaloneDb;

  let plantModelId: Id64String;
  let pipingCategoryId: Id64String;
  let steelCategoryId: Id64String;
  let pipeAId: Id64String;
  let beamClashId: Id64String;
  let beamNearId: Id64String;
  let beamFarId: Id64String;
  let valvePartId: Id64String;
  let valveAssemblyId: Id64String;

  let buildingModelId: Id64String;
  let buildingCategoryId: Id64String;
  let roomWithStairwellId: Id64String;
  let columnSolidId: Id64String;
  let openShellId: Id64String;

  let civilModelId: Id64String;
  let civilCategoryId: Id64String;
  let slopedAlignmentId: Id64String;
  let curvedRampId: Id64String;
  let milepostSeedId: Id64String;
  let milepostNearId: Id64String;
  let milepostMidId: Id64String;

  let gridModelId: Id64String;
  let gridCategoryId: Id64String;
  let lineLowId: Id64String;
  let lineHighId: Id64String;

  let drawingModelId: Id64String;
  let drawingCategoryId: Id64String;
  let drawingBoxAId: Id64String;
  let drawingBoxBId: Id64String;

  let siteModelId: Id64String;
  let siteCategoryId: Id64String;
  let parcelWkb: Uint8Array;
  let padInsideId: Id64String;
  let padStraddlingId: Id64String;
  let padSetbackId: Id64String;
  let padOutsideId: Id64String;
  let ductAssemblyId: Id64String;

  let stagingModelId: Id64String;
  let envelopeCategoryId: Id64String;
  let equipmentCategoryId: Id64String;
  let keepOutZoneId: Id64String;
  let containedPumpId: Id64String;
  let adjacentPanelId: Id64String;
  let clearSkidId: Id64String;

  let facadeModelId: Id64String;
  let facadeCategoryId: Id64String;
  let facadeDefaultSubCatId: Id64String;
  let facadeTrimSubCatId: Id64String;

  let templateModelId: Id64String;
  let templateBaseId: Id64String;
  let templateMotorId: Id64String;

  before(() => {
    GenericSchema.registerSchema();
    const dbPath = IModelTestUtils.prepareOutputFile("ECSQLGeometryQueriesExamples.bim");
    iModel = StandaloneDb.createEmpty(dbPath, {
      rootSubject: { name: "Multi-Domain Geometry Queries Example" },
      projectExtents: { low: { x: -1000, y: -1000, z: -100 }, high: { x: 1000, y: 1000, z: 200 } },
    });

    const requireDefined = <T>(val: T | undefined, label: string): T => {
      assert.isDefined(val, `Expected ${label} to be defined`);
      return val as T;
    };

    const insertPhysical = (
      txn: EditTxn,
      model: Id64String,
      category: Id64String,
      userLabel: string,
      geom: GeometryStreamBuilder["geometryStream"],
      origin: Point3d = Point3d.createZero(),
    ): Id64String => {
      const props: PhysicalElementProps = {
        classFullName: PhysicalObject.classFullName,
        model,
        category,
        code: Code.createEmpty(),
        userLabel,
        placement: { origin, angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
        geom,
      };
      return txn.insertElement(props);
    };

    const geomOf = (...items: GeometryQuery[]) => {
      const builder = new GeometryStreamBuilder();
      for (const item of items)
        assert.isTrue(builder.appendGeometry(item));
      return builder.geometryStream;
    };

    withEditTxn(iModel, "Populate multi-domain example iModel", (txn) => {
      iModel.setGeographicCoordinateSystem(new GeographicCRS({
        horizontalCRS: { epsg: 3857 },
        verticalCRS: { id: "ELLIPSOID" },
      }));
      txn.updateIModelProps();

      // --- 1. Plant / MEP: piping vs. structural steel + shared GeometryPart ---
      plantModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "PlantModel");
      pipingCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "Piping", new SubCategoryAppearance());
      steelCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "StructuralSteel", new SubCategoryAppearance());

      // Horizontal pipe cylinder along X from (0, 0, 2) to (10, 0, 2), radius 0.5
      pipeAId = insertPhysical(
        txn, plantModelId, pipingCategoryId, "Pipe-101",
        geomOf(requireDefined(Cone.createAxisPoints(Point3d.create(0, 0, 2), Point3d.create(10, 0, 2), 0.5, 0.5, true), "Pipe-101")),
      );
      // Clashing steel column passing right through the pipe at X in [4, 5]
      beamClashId = insertPhysical(
        txn, plantModelId, steelCategoryId, "Steel-Clash",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(4, -1, 0, 5, 1, 5), true), "Steel-Clash")),
      );
      // Near-miss steel beam sitting 0.25 m above the pipe top (z = 2.5 -> z = 2.75)
      beamNearId = insertPhysical(
        txn, plantModelId, steelCategoryId, "Steel-NearClearance",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(1, -0.5, 2.75, 3, 0.5, 3.75), true), "Steel-NearClearance")),
      );
      // Distant clear steel beam (20 m away)
      beamFarId = insertPhysical(
        txn, plantModelId, steelCategoryId, "Steel-Clear",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(30, 0, 0, 31, 1, 5), true), "Steel-Clear")),
      );

      // Reusable valve GeometryPart placed twice inside a single assembly element
      const partProps: GeometryPartProps = {
        classFullName: GeometryPart.classFullName,
        model: IModel.dictionaryId,
        code: Code.createEmpty(),
        geom: geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(-0.2, -0.2, -0.2, 0.2, 0.2, 0.2), true), "ValvePart")),
      };
      valvePartId = txn.insertElement(partProps);

      const assemblyBuilder = new GeometryStreamBuilder();
      assemblyBuilder.appendGeometryPart3d(valvePartId, Point3d.create(2, 5, 2));
      assemblyBuilder.appendGeometryPart3d(valvePartId, Point3d.create(8, 5, 2));
      valveAssemblyId = insertPhysical(txn, plantModelId, pipingCategoryId, "ValveAssembly", assemblyBuilder.geometryStream);

      // --- 2. Building / BIM: room footprint with stairwell hole, solid column, open shell ---
      buildingModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "BuildingModel");
      buildingCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "Architecture", new SubCategoryAppearance());

      // 10m x 10m floor slab polygon with a 2m x 2m stairwell opening in the center (net area = 96 m^2)
      const outerLoop = Loop.createPolygon([
        Point3d.create(100, 0, 0),
        Point3d.create(110, 0, 0),
        Point3d.create(110, 10, 0),
        Point3d.create(100, 10, 0),
        Point3d.create(100, 0, 0),
      ]);
      const stairwellHole = Loop.createPolygon([
        Point3d.create(104, 4, 0),
        Point3d.create(106, 4, 0),
        Point3d.create(106, 6, 0),
        Point3d.create(104, 6, 0),
        Point3d.create(104, 4, 0),
      ]);
      roomWithStairwellId = insertPhysical(
        txn, buildingModelId, buildingCategoryId, "Room-101",
        geomOf(ParityRegion.create(outerLoop, stairwellHole)),
      );

      // Concrete column: 0.5m x 0.5m x 4m closed solid (volume = 1.0 m^3, surface area = 8.5 m^2)
      columnSolidId = insertPhysical(
        txn, buildingModelId, buildingCategoryId, "Column-C1",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(101, 1, 0, 101.5, 1.5, 4), true), "Column-C1")),
      );

      // Open decorative screen (uncapped box -> not a valid closed solid)
      const openMeshBuilder = PolyfaceBuilder.create();
      openMeshBuilder.addPolygon([
        Point3d.create(108, 1, 0),
        Point3d.create(109, 1, 0),
        Point3d.create(109, 1, 3),
        Point3d.create(108, 1, 3),
      ]);
      openShellId = insertPhysical(
        txn, buildingModelId, buildingCategoryId, "OpenScreen",
        geomOf(openMeshBuilder.claimPolyface()),
      );

      // --- 3. Civil / Corridor: sloped alignment, curved arc, and milepost points ---
      civilModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "CivilModel");
      civilCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "Roadway", new SubCategoryAppearance());

      // 3-4-5 right-triangle ramp: XY length = 40 m, rise = 30 m, 3D length = 50 m
      slopedAlignmentId = insertPhysical(
        txn, civilModelId, civilCategoryId, "Alignment-Main",
        geomOf(LineString3d.create([Point3d.create(200, 0, 0), Point3d.create(240, 0, 30)])),
      );

      // Semicircular ramp arc of radius 10 m (arc length = 10 * pi ~= 31.4159 m)
      curvedRampId = insertPhysical(
        txn, civilModelId, civilCategoryId, "Ramp-Arc",
        geomOf(requireDefined(Arc3d.createCircularStartMiddleEnd(
          Point3d.create(200, 20, 0),
          Point3d.create(210, 30, 0),
          Point3d.create(220, 20, 0),
        ), "Ramp-Arc")),
      );

      // Corridor point assets for Nearest3d
      milepostSeedId = insertPhysical(txn, civilModelId, civilCategoryId, "MP-0", geomOf(PointString3d.create(Point3d.create(300, 0, 0))));
      milepostNearId = insertPhysical(txn, civilModelId, civilCategoryId, "MP-1", geomOf(PointString3d.create(Point3d.create(303, 4, 0)))); // dist = 5
      milepostMidId = insertPhysical(txn, civilModelId, civilCategoryId, "MP-2", geomOf(PointString3d.create(Point3d.create(300, 12, 0)))); // dist = 12
      insertPhysical(txn, civilModelId, civilCategoryId, "MP-3", geomOf(PointString3d.create(Point3d.create(300, 50, 0)))); // dist = 50

      // --- 4. Electrical Grid: conductors crossing in XY at different elevations ---
      gridModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "ElectricalGridModel");
      gridCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "Conductors", new SubCategoryAppearance());

      // East-West conductor at Z = 10 m
      lineLowId = insertPhysical(
        txn, gridModelId, gridCategoryId, "Feeder-Low",
        geomOf(LineSegment3d.create(Point3d.create(400, 5, 10), Point3d.create(420, 5, 10))),
      );
      // North-South transmission conductor crossing above at Z = 16 m (vertical clearance = 6 m)
      lineHighId = insertPhysical(
        txn, gridModelId, gridCategoryId, "Transmission-High",
        geomOf(LineSegment3d.create(Point3d.create(410, 0, 16), Point3d.create(410, 10, 16))),
      );

      // --- 5. 2D Drawing Sheet: DrawingModel with DrawingGraphic elements ---
      const docListModelId = DocumentListModel.insert(txn, IModel.rootSubjectId, "Drawings");
      drawingModelId = Drawing.insert(txn, docListModelId, "PlanSheet-1");
      drawingCategoryId = DrawingCategory.insert(txn, IModel.dictionaryId, "Annotations", new SubCategoryAppearance());

      const insertDrawingPoly = (userLabel: string, pts: Point3d[]): Id64String => {
        const props: GeometricElement2dProps = {
          classFullName: DrawingGraphic.classFullName,
          model: drawingModelId,
          category: drawingCategoryId,
          code: Code.createEmpty(),
          userLabel,
          placement: { origin: Point2d.createZero(), angle: 0 },
          geom: geomOf(Loop.createPolygon(pts)),
        };
        return txn.insertElement(props);
      };

      drawingBoxAId = insertDrawingPoly("DetailBox-A", [
        Point3d.create(0, 0, 0), Point3d.create(4, 0, 0), Point3d.create(4, 4, 0), Point3d.create(0, 4, 0), Point3d.create(0, 0, 0),
      ]);
      drawingBoxBId = insertDrawingPoly("DetailBox-B", [
        Point3d.create(3, 1, 0), Point3d.create(7, 1, 0), Point3d.create(7, 5, 0), Point3d.create(3, 5, 0), Point3d.create(3, 1, 0),
      ]);

      // --- 6. GIS / Site boundary geofencing & part-instanced OGC export ---
      siteModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "SiteModel");
      siteCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "SiteAssets", new SubCategoryAppearance());

      const makeSquare = (x0: number, y0: number, x1: number, y1: number) =>
        Loop.createPolygon([
          Point3d.create(x0, y0, 0), Point3d.create(x1, y0, 0),
          Point3d.create(x1, y1, 0), Point3d.create(x0, y1, 0),
          Point3d.create(x0, y0, 0),
        ]);

      // Parcel boundary will be [500..510] x [0..10]
      padInsideId = insertPhysical(txn, siteModelId, siteCategoryId, "Pad-Inside", geomOf(makeSquare(502, 2, 504, 4)));
      padStraddlingId = insertPhysical(txn, siteModelId, siteCategoryId, "Pad-Straddling", geomOf(makeSquare(509, 2, 511, 4)));
      padSetbackId = insertPhysical(txn, siteModelId, siteCategoryId, "Pad-InSetback", geomOf(makeSquare(512, 2, 514, 4))); // 2 m east of parcel
      padOutsideId = insertPhysical(txn, siteModelId, siteCategoryId, "Pad-Outside", geomOf(makeSquare(525, 2, 527, 4))); // 15 m east

      // Part-instanced polyline assembly for exact OGC export (expanded into MultiLineString)
      const ductPartId = txn.insertElement({
        classFullName: GeometryPart.classFullName,
        model: IModel.dictionaryId,
        code: Code.createEmpty(),
        geom: geomOf(LineString3d.create([Point3d.create(0, 0, 0), Point3d.create(4, 0, 0)])),
      } as GeometryPartProps);
      const ductBuilder = new GeometryStreamBuilder();
      ductBuilder.appendGeometryPart3d(ductPartId, Point3d.create(0, 0, 1));
      ductBuilder.appendGeometryPart3d(ductPartId, Point3d.create(0, 2, 1));
      ductAssemblyId = insertPhysical(txn, siteModelId, siteCategoryId, "DuctBank", ductBuilder.geometryStream, Point3d.create(800, 0, 0));

      // --- 7. Keep-out / maintenance envelope & occupied-solid containment ---
      stagingModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "StagingModel");
      envelopeCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "KeepOutEnvelopes", new SubCategoryAppearance());
      equipmentCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "Equipment", new SubCategoryAppearance());

      // 4m x 4m x 4m keep-out volume at [600..604] x [0..4] x [0..4]
      keepOutZoneId = insertPhysical(
        txn, stagingModelId, envelopeCategoryId, "CraneKeepOutZone",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(600, 0, 0, 604, 4, 4), true), "CraneKeepOutZone")),
      );
      // Pump strictly inside the keep-out volume (boundaries do not touch, but occupied volumes intersect)
      containedPumpId = insertPhysical(
        txn, stagingModelId, equipmentCategoryId, "Pump-Contained",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(601, 1, 1, 602, 2, 2), true), "Pump-Contained")),
      );
      // Control panel 0.3 m outside the keep-out zone (within 0.5 m clearance threshold)
      adjacentPanelId = insertPhysical(
        txn, stagingModelId, equipmentCategoryId, "Panel-NearKeepOut",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(604.3, 1, 1, 605.3, 2, 2), true), "Panel-NearKeepOut")),
      );
      // Distant clear skid (6 m away)
      clearSkidId = insertPhysical(
        txn, stagingModelId, equipmentCategoryId, "Skid-Clear",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(610, 1, 1, 611, 2, 2), true), "Skid-Clear")),
      );

      // --- 8. Facade open-surface takeoff by SubCategory & GeometryClass ---
      facadeModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "FacadeModel");
      facadeCategoryId = SpatialCategory.insert(txn, IModel.dictionaryId, "CurtainWall", new SubCategoryAppearance());
      facadeDefaultSubCatId = IModel.getDefaultSubCategoryId(facadeCategoryId);
      facadeTrimSubCatId = SubCategory.insert(txn, facadeCategoryId, "MullionTrim", new SubCategoryAppearance());

      const makeVerticalQuad = (x0: number, x1: number, y: number, z0: number, z1: number) => {
        const pb = PolyfaceBuilder.create();
        pb.addPolygon([
          Point3d.create(x0, y, z0), Point3d.create(x1, y, z0),
          Point3d.create(x1, y, z1), Point3d.create(x0, y, z1),
        ]);
        return pb.claimPolyface();
      };

      const facadeBuilder = new GeometryStreamBuilder();
      // Primary glass panel: 4 m x 3 m = 12 m^2 (open mesh, default subcategory)
      assert.isTrue(facadeBuilder.appendGeometry(makeVerticalQuad(700, 704, 0, 0, 3)));
      // Primary mullion trim strip: 4 m x 0.5 m = 2 m^2 (open mesh, MullionTrim subcategory)
      assert.isTrue(facadeBuilder.appendSubCategoryChange(facadeTrimSubCatId));
      assert.isTrue(facadeBuilder.appendGeometry(makeVerticalQuad(700, 704, 0, 3, 3.5)));
      // Construction alignment guide: 4 m x 1 m = 4 m^2 (GeometryClass.Construction -> excluded from takeoff)
      const constructionParams = new GeometryParams(facadeCategoryId, facadeDefaultSubCatId);
      constructionParams.geometryClass = GeometryClass.Construction;
      assert.isTrue(facadeBuilder.appendGeometryParamsChange(constructionParams));
      assert.isTrue(facadeBuilder.appendGeometry(makeVerticalQuad(700, 704, 0, 4, 5)));
      insertPhysical(txn, facadeModelId, facadeCategoryId, "CurtainWall-North", facadeBuilder.geometryStream);

      // --- 9. Non-spatial 3D template model (model3d:0x... frame) ---
      templateModelId = TemplateRecipe3d.insert(txn, IModel.dictionaryId, "PumpSkidTemplate");
      // Local coordinates intentionally overlap PlantModel's [0..3] spatial3d region to demonstrate frame isolation
      templateBaseId = insertPhysical(
        txn, templateModelId, equipmentCategoryId, "Template-Base",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1), true), "Template-Base")),
      );
      templateMotorId = insertPhysical(
        txn, templateModelId, equipmentCategoryId, "Template-Motor",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(1.5, 0, 0, 2.5, 1, 1), true), "Template-Motor")),
      );
    });

    // External GIS parcel polygon serialized as ISO WKB bytes (POLYGON((500 0, 510 0, 510 10, 500 10, 500 0)))
    parcelWkb = iModel.withQueryReader(
      `SELECT ST_AsBinary(ST_GeomFromText('POLYGON((500 0, 510 0, 510 10, 500 10, 500 0))')) AS Wkb
       FROM BisCore.Subject LIMIT 1
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => {
        assert.isTrue(reader.step());
        return reader.current.toRow().Wkb as Uint8Array;
      },
      undefined,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
  });

  after(() => {
    iModel.close();
  });

  it("executes geometry queries via ConcurrentQuery workers and primary connection", async () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.CreateQueryReaderPrimaryConn
    const sql = `
      SELECT g.ElementId, g.FrameId, g.CoordinateDimension, g.Representation
      FROM GeomVLib.ElementGeometry(:elementId) g
      ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
    `;

    // Option 1 (recommended): Async createQueryReader on ConcurrentQuery worker connections
    const workerReader = iModel.createQueryReader(
      sql,
      new QueryBinder().bindId("elementId", pipeAId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    const workerRows = await workerReader.toArray();

    // Option 2: Synchronous primary-connection reader (always bind Id64Strings via bindId)
    const syncRow = iModel.withQueryReader(
      sql,
      (queryReader) => queryReader.step() ? queryReader.current.toRow() : undefined,
      new QueryBinder().bindId("elementId", pipeAId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // Option 3: Async createQueryReader explicitly routed to the primary connection (sees uncommitted edits)
    const reader = iModel.createQueryReader(
      sql,
      new QueryBinder().bindId("elementId", pipeAId),
      { usePrimaryConn: true, rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    const asyncRows = await reader.toArray();
    // __PUBLISH_EXTRACT_END__

    assert.equal(workerRows.length, 1);
    assert.equal(workerRows[0].ElementId, pipeAId);
    assert.isDefined(syncRow);
    assert.equal(syncRow.FrameId, "spatial3d");
    assert.equal(syncRow.CoordinateDimension, 3);
    assert.equal(syncRow.Representation, "native_stream");
    assert.equal(asyncRows.length, 1);
    assert.equal(asyncRows[0].ElementId, pipeAId);
  });

  it("inspects element metadata, cheap BBox, GeometryPart entries, and IModelJson IGeometry", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.InspectAndEntries
    // 1. Metadata & cheap BBox (does not decompress GeometryStream when Geometry column is omitted)
    const metaRow = iModel.withQueryReader(
      `SELECT g.ElementId, g.FrameId, g.CoordinateDimension, g.BBox
       FROM GeomVLib.ElementGeometry(:elementId) g
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("elementId", valveAssemblyId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    const bboxBytes: Uint8Array = metaRow.BBox;
    const range = Range3d.fromArrayBuffer(bboxBytes.slice().buffer);

    // 2. Expand GeometryPart instances and decode lossless IGeometry (returned as IModelJson)
    const entries = iModel.withQueryReader(
      `SELECT p.EntryPath, p.NativeType, p.PartId, p.IGeometry
       FROM GeomVLib.GeometryEntries(:elementId) p
       ORDER BY p.EntryPath
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("elementId", valveAssemblyId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    const firstPartGeom = IModelJson.Reader.parse(entries[0].IGeometry) as GeometryQuery;
    // __PUBLISH_EXTRACT_END__

    assert.isTrue(range.low.x <= 1.81 && range.high.x >= 8.19);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].EntryPath, "0/0");
    assert.equal(entries[1].EntryPath, "1/0");
    assert.equal(entries[0].PartId, valvePartId);
    assert.equal(entries[0].NativeType, "SolidPrimitive");
    assert.instanceOf(firstPartGeom, Box);
    const firstRange = firstPartGeom.range();
    assert.approximately(firstRange.center.x, 2, 1e-6);
    assert.approximately(firstRange.center.y, 5, 1e-6);
    assert.approximately(firstRange.center.z, 2, 1e-6);
  });

  it("detects 3D solid clashes and clearance violations between piping and steel", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.PlantClashClearance
    // Pass cheap ga.BBox into Candidates3d so outer elements with no neighbors skip stream decode.
    // Curved pipes (Cone/Cylinder) require explicit iModel_tessellate(geom, chordTolerance) because
    // silent faceting is disabled; planar polyhedral solids (Box/Polyface) evaluate directly without it.
    // Compute iModel_solid_distance once per pair inside a subquery; LIMIT -1 stops SQLite from flattening
    // the subquery into the outer query, which would evaluate the function in both WHERE and SELECT.
    const clearance = 0.5;
    const clashes = iModel.withQueryReader(
      `SELECT PipeId, SteelId, Gap
       FROM (
         SELECT a.ECInstanceId AS PipeId,
                b.ECInstanceId AS SteelId,
                iModel_solid_distance(iModel_tessellate(ga.Geometry, 0.005), gb.Geometry) AS Gap
         FROM BisCore.PhysicalElement a,
              GeomVLib.ElementGeometry(a.ECInstanceId) ga,
              GeomVLib.Candidates3d(ga.BBox, :clearance) c,
              BisCore.PhysicalElement b,
              GeomVLib.ElementGeometry(b.ECInstanceId) gb
         WHERE a.Category.Id = :pipingCat
           AND b.ECInstanceId = c.ElementId
           AND b.Category.Id = :steelCat
         LIMIT -1
       )
       WHERE Gap <= :clearance
       ORDER BY Gap, PipeId, SteelId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindId("pipingCat", pipingCategoryId)
        .bindId("steelCat", steelCategoryId)
        .bindDouble("clearance", clearance),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(clashes.length, 2);
    assert.equal(clashes[0].PipeId, pipeAId);
    assert.equal(clashes[0].SteelId, beamClashId);
    assert.approximately(clashes[0].Gap, 0, 1e-6);

    assert.equal(clashes[1].PipeId, pipeAId);
    assert.equal(clashes[1].SteelId, beamNearId);
    assert.approximately(clashes[1].Gap, 0.25, 0.01);
    assert.isUndefined(clashes.find((r) => r.SteelId === beamFarId));
  });

  it("computes building room footprint containment (with holes) and solid quantity takeoff", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.BuildingFootprintAndVolume
    // 1. Project the room slab (preserving its stairwell hole) and test XY containment & net area
    const roomCheck = iModel.withQueryReader(
      `SELECT ST_Area(iModel_footprint(g.Geometry)) AS NetArea,
              ST_Contains(
                iModel_footprint(g.Geometry),
                iModel_in_frame(ST_GeomFromText('POINT(102 2)'), g.FrameId)
              ) AS PointInFloor,
              ST_Contains(
                iModel_footprint(g.Geometry),
                iModel_in_frame(ST_GeomFromText('POINT(105 5)'), g.FrameId)
              ) AS PointInStairwellHole
       FROM GeomVLib.ElementGeometry(:roomId) g
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("roomId", roomWithStairwellId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Solid quantity takeoff across a model: gate with iModel_is_solid so open shells are skipped cleanly
    const solids = iModel.withQueryReader(
      `SELECT e.ECInstanceId AS ElementId,
              p.EntryPath,
              iModel_volume(p.Geometry)       AS Volume,
              iModel_surface_area(p.Geometry) AS SurfaceArea
       FROM BisCore.GeometricElement3d e,
            GeomVLib.GeometryEntries(e.ECInstanceId) p
       WHERE e.Model.Id = :modelId
         AND iModel_is_solid(p.Geometry) = 1
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("modelId", buildingModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.approximately(roomCheck.NetArea, 96.0, 1e-6);
    assert.equal(roomCheck.PointInFloor, 1);
    assert.equal(roomCheck.PointInStairwellHole, 0);

    assert.equal(solids.length, 1);
    assert.equal(solids[0].ElementId, columnSolidId);
    assert.notEqual(solids[0].ElementId, openShellId);
    assert.approximately(solids[0].Volume, 1.0, 1e-6);
    assert.approximately(solids[0].SurfaceArea, 8.5, 1e-6);
  });

  it("measures 3D vs 2D civil alignment lengths, linearizes curves, and finds the nearest assets in one model", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.CivilAlignmentAndNearest
    // 1. Compare true 3D sloped length against plan XY length, and explicitly linearize a curved ramp
    const lengths = iModel.withQueryReader(
      `SELECT ST_Length(s.Geometry)                                      AS PlanLength,
              ST_3DLength(s.Geometry)                                    AS SlopeLength3D,
              ST_3DLength(iModel_to_ogc(c.Geometry, 'linearize', 0.005)) AS CurvedRampLength
       FROM GeomVLib.ElementGeometry(:slopedId) s,
            GeomVLib.ElementGeometry(:curvedId) c
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("slopedId", slopedAlignmentId).bindId("curvedId", curvedRampId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Restrict the search to the civil model and exclude the seed before ranking.
    const nearest = iModel.withQueryReader(
      `SELECT n.ElementId, n.Distance
       FROM GeomVLib.ElementGeometry(:seedId) t,
            GeomVLib.Nearest3d(t.Geometry, 2, :seedId, :modelId) n
       ORDER BY n.Distance, n.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("seedId", milepostSeedId).bindId("modelId", civilModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.approximately(lengths.PlanLength, 40.0, 1e-6);
    assert.approximately(lengths.SlopeLength3D, 50.0, 1e-6);
    assert.approximately(lengths.CurvedRampLength, Math.PI * 10, 0.05);

    assert.equal(nearest.length, 2);
    assert.equal(nearest[0].ElementId, milepostNearId);
    assert.approximately(nearest[0].Distance, 5.0, 1e-6);
    assert.equal(nearest[1].ElementId, milepostMidId);
    assert.approximately(nearest[1].Distance, 12.0, 1e-6);
  });

  it("distinguishes plan XY crossings from true 3D clearance on electrical conductors", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.ElectricalXYvs3D
    // Find conductors that cross above or below a feeder in XY (Candidates2d ignores Z),
    // then report both 2D plan intersection and true 3D clearance.
    const crossings = iModel.withQueryReader(
      `SELECT c.ElementId                              AS CrossingConductorId,
              ST_Intersects(a.Geometry, b.Geometry)    AS CrossesInXY,
              ST_3DIntersects(a.Geometry, b.Geometry)  AS IntersectsIn3D,
              ST_Distance(a.Geometry, b.Geometry)      AS DistanceXY,
              ST_3DDistance(a.Geometry, b.Geometry)    AS Clearance3D
       FROM GeomVLib.ElementGeometry(:feederId) a,
            GeomVLib.Candidates2d(a.BBox, 0) c,
            GeomVLib.ElementGeometry(c.ElementId) b
       WHERE c.ModelId = :gridModelId
         AND c.ElementId <> :feederId
         AND ST_Intersects(a.Geometry, b.Geometry) = 1
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("feederId", lineLowId).bindId("gridModelId", gridModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(crossings.length, 1);
    assert.equal(crossings[0].CrossingConductorId, lineHighId);
    assert.equal(crossings[0].CrossesInXY, 1);
    assert.equal(crossings[0].IntersectsIn3D, 0);
    assert.approximately(crossings[0].DistanceXY, 0, 1e-6);
    assert.approximately(crossings[0].Clearance3D, 6.0, 1e-6);
  });

  it("queries 2D drawing sheets in model2d frames and round-trips WKT/WKB", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.Drawing2dAndWkt
    // Find 2D DrawingGraphics overlapping a WKT window inside a specific DrawingModel frame
    const hits = iModel.withQueryReader(
      `SELECT g.ElementId,
              g.FrameId,
              ST_AsText(g.Geometry)   AS Wkt,
              ST_AsBinary(g.Geometry) AS Wkb,
              ST_Area(g.Geometry)     AS Area
       FROM GeomVLib.ElementGeometry(:seedGraphicId) seed,
            GeomVLib.Candidates2d(
              iModel_in_frame(ST_GeomFromText('POLYGON((2 0, 6 0, 6 6, 2 6, 2 0))'), seed.FrameId),
              0
            ) c,
            GeomVLib.ElementGeometry(c.ElementId) g
       WHERE ST_Intersects(
               g.Geometry,
               iModel_in_frame(ST_GeomFromText('POLYGON((2 0, 6 0, 6 6, 2 6, 2 0))'), seed.FrameId)
             ) = 1
       ORDER BY g.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("seedGraphicId", drawingBoxAId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(hits.length, 2);
    assert.sameMembers(hits.map((h) => h.ElementId), [drawingBoxAId, drawingBoxBId]);
    assert.isTrue((hits[0].FrameId as string).startsWith("model2d:"));
    assert.isTrue((hits[0].Wkt as string).startsWith("POLYGON"));
    assert.instanceOf(hits[0].Wkb, Uint8Array);
    assert.isAbove((hits[0].Wkb as Uint8Array).byteLength, 0);
    assert.approximately(hits[0].Area, 16.0, 1e-6);
  });

  it("discovers registered geometry capabilities at runtime", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.Capabilities
    const capabilities = iModel.withQueryReader(
      `SELECT Name, Kind, Signature, ApproximationPolicy, Status
       FROM GeomVLib.Capabilities(NULL)
       ORDER BY Kind, Name
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      undefined,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    const names = new Set(capabilities.map((c) => c.Name as string));
    assert.isTrue(names.has("GeomVLib.ElementGeometry"));
    assert.isTrue(names.has("GeomVLib.Candidates3d"));
    assert.isTrue(names.has("GeomVLib.Nearest3d"));
    assert.isTrue(names.has("ST_3DDistance"));
    assert.isTrue(names.has("iModel_solid_distance"));
    assert.isTrue(names.has("iModel_is_ogc"));
    assert.isTrue(names.has("iModel_entry_count"));
    assert.isTrue(names.has("iModel_can_footprint"));
    assert.isTrue(names.has("iModel_spatial_overlap_aabb_xy"));
  });

  it("geofences site assets against an external WKB parcel boundary and setback buffer", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.SiteGeofencingWkb
    // The parcel is already in this iModel's spatial coordinates (Web Mercator, no origin offset).
    // iModel_in_frame preserves SRID 3857 without reprojecting. For a different CRS use ST_Transform instead.
    // Prune with Candidates2d expanded by the setback buffer, then classify fully-inside vs setback hits.
    const setbackMeters = 3.0;
    const siteHits = iModel.withQueryReader(
      `SELECT g.ElementId,
              ST_Within(g.Geometry, iModel_in_frame(ST_GeomFromWKB(:parcelWkb, 3857), 'spatial3d')) AS FullyInside,
              ST_SRID(iModel_in_frame(ST_GeomFromWKB(:parcelWkb, 3857), 'spatial3d'))               AS ParcelSrid
       FROM GeomVLib.Candidates2d(
              iModel_in_frame(ST_GeomFromWKB(:parcelWkb, 3857), 'spatial3d'),
              :setback
            ) c,
            GeomVLib.ElementGeometry(c.ElementId) g
       WHERE c.ModelId = :siteModelId
         AND ST_DWithin(g.Geometry, iModel_in_frame(ST_GeomFromWKB(:parcelWkb, 3857), 'spatial3d'), :setback) = 1
       ORDER BY FullyInside DESC, g.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindBlob("parcelWkb", parcelWkb)
        .bindDouble("setback", setbackMeters)
        .bindId("siteModelId", siteModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(siteHits.length, 3);
    assert.equal(siteHits[0].ElementId, padInsideId);
    assert.equal(siteHits[0].FullyInside, 1);
    assert.equal(siteHits[0].ParcelSrid, 3857);
    assert.sameMembers(
      siteHits.slice(1).map((r) => r.ElementId),
      [padStraddlingId, padSetbackId],
    );
    assert.isTrue(siteHits.slice(1).every((r) => r.FullyInside === 0));
    assert.isUndefined(siteHits.find((r) => r.ElementId === padOutsideId));
  });

  it("queries assets around an ad-hoc 3D sensor coordinate using bindRange3d, ST_3DDWithin, and Nearest3d", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.PointProximityAndNearest
    // 1. Radius search around an ad-hoc 3D coordinate (no seed element required)
    const probePoint = Point3d.create(301, 2, 1);
    const probeWkt = `POINT Z (${probePoint.x} ${probePoint.y} ${probePoint.z})`;
    const radius = 5.0;

    const withinRadius = iModel.withQueryReader(
      `SELECT g.ElementId
       FROM GeomVLib.Candidates3d(:probeRange, :radius) c,
            GeomVLib.ElementGeometry(c.ElementId) g
       WHERE c.ModelId = :modelId
         AND ST_3DDWithin(g.Geometry, iModel_in_frame(ST_GeomFromText(:probeWkt), 'spatial3d'), :radius) = 1
       ORDER BY g.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindRange3d("probeRange", Range3d.create(probePoint))
        .bindDouble("radius", radius)
        .bindId("modelId", civilModelId)
        .bindString("probeWkt", probeWkt),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Find the two nearest assets in the civil model. A probe point has no element ID to exclude.
    const nearestToPoint = iModel.withQueryReader(
      `SELECT n.ElementId, n.Distance
       FROM GeomVLib.Nearest3d(
              iModel_in_frame(ST_GeomFromText(:probeWkt), 'spatial3d'),
              2,
              NULL,
              :modelId
            ) n
       ORDER BY n.Distance, n.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindString("probeWkt", probeWkt)
        .bindId("modelId", civilModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.sameMembers(withinRadius.map((r) => r.ElementId), [milepostSeedId, milepostNearId]);
    assert.equal(nearestToPoint.length, 2);
    assert.equal(nearestToPoint[0].ElementId, milepostSeedId);
    assert.approximately(nearestToPoint[0].Distance, Math.sqrt(6), 1e-6);
    assert.equal(nearestToPoint[1].ElementId, milepostNearId);
    assert.approximately(nearestToPoint[1].Distance, 3.0, 1e-6);
  });

  it("checks keep-out envelopes for occupied-solid containment and clearance violations", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.KeepOutEnvelopeSolids
    // Unlike surface-only OGC predicates, iModel_solid_intersects treats closed solids as occupied
    // 3D volumes, so equipment fully inside a keep-out box reports IntersectsOrContains = 1.
    const clearance = 0.5;
    const violations = iModel.withQueryReader(
      `SELECT eq.ElementId                                      AS EquipmentId,
              iModel_solid_intersects(zone.Geometry, eq.Geometry) AS IntersectsOrContains,
              iModel_3d_contains(zone.Geometry, eq.Geometry) AS Enclosed,
              iModel_3d_penetration_depth(zone.Geometry, eq.Geometry) AS Depth,
              ST_AsText(iModel_3d_closest_points(zone.Geometry, eq.Geometry)) AS Witness
       FROM GeomVLib.ElementGeometry(:zoneId) zone,
            GeomVLib.Candidates3d(zone.BBox, :clearance) c,
            BisCore.PhysicalElement e,
            GeomVLib.ElementGeometry(e.ECInstanceId) eq
       WHERE c.ModelId = :stagingModelId
         AND e.ECInstanceId = c.ElementId
         AND e.Category.Id = :equipmentCat
         AND iModel_solid_dwithin(zone.Geometry, eq.Geometry, :clearance) = 1
       ORDER BY IntersectsOrContains DESC, eq.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindId("zoneId", keepOutZoneId)
        .bindDouble("clearance", clearance)
        .bindId("stagingModelId", stagingModelId)
        .bindId("equipmentCat", equipmentCategoryId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(violations.length, 2);
    assert.equal(violations[0].EquipmentId, containedPumpId);
    assert.equal(violations[0].IntersectsOrContains, 1);
    assert.equal(violations[0].Enclosed, 1);
    assert.approximately(violations[0].Depth, 2, 1e-9);
    assert.equal(violations[1].EquipmentId, adjacentPanelId);
    assert.equal(violations[1].IntersectsOrContains, 0);
    assert.equal(violations[1].Enclosed, 0);
    assert.equal(violations[1].Depth, 0);
    assert.match(violations[1].Witness, /^LINESTRING Z/);
    assert.isUndefined(violations.find((r) => r.EquipmentId === clearSkidId));
  });

  it("computes open-surface facade area grouped by SubCategory while excluding Construction geometry", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.SurfaceTakeoffBySubCategory
    // iModel_surface_area measures open meshes, surfaces, and uncapped primitives without requiring
    // closed solids. Filter GeometryClass = 0 (Primary) to exclude Construction helper geometry.
    const takeoff = iModel.withQueryReader(
      `SELECT p.SubCategoryId,
              COUNT(*)                             AS PanelCount,
              SUM(iModel_surface_area(p.Geometry)) AS TotalArea
       FROM BisCore.GeometricElement3d e,
            GeomVLib.GeometryEntries(e.ECInstanceId) p
       WHERE e.Model.Id = :facadeModelId
         AND p.GeometryClass = 0
         AND p.NativeType IN ('Polyface', 'SolidPrimitive', 'BsplineSurface', 'BRepEntity', 'Polygon')
       GROUP BY p.SubCategoryId
       ORDER BY TotalArea DESC
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("facadeModelId", facadeModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(takeoff.length, 2);
    assert.equal(takeoff[0].SubCategoryId, facadeDefaultSubCatId);
    assert.equal(takeoff[0].PanelCount, 1);
    assert.approximately(takeoff[0].TotalArea, 12.0, 1e-6);
    assert.equal(takeoff[1].SubCategoryId, facadeTrimSubCatId);
    assert.equal(takeoff[1].PanelCount, 1);
    assert.approximately(takeoff[1].TotalArea, 2.0, 1e-6);
  });

  it("exports native geometry to OGC ('exact' and 'footprint') and audits type, dimension, SRID, and emptiness", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.OgcExportAndAudit
    // 1. Exact conversion expands GeometryPart instances into query-space OGC geometry with zero approximation
    const exactAudit = iModel.withQueryReader(
      `SELECT ST_GeometryType(iModel_to_ogc(g.Geometry, 'exact')) AS GeomType,
              ST_CoordDim(iModel_to_ogc(g.Geometry, 'exact'))     AS CoordDim,
              ST_SRID(iModel_to_ogc(g.Geometry, 'exact'))         AS Srid,
              ST_IsEmpty(iModel_to_ogc(g.Geometry, 'exact'))      AS IsEmpty,
              ST_AsText(iModel_to_ogc(g.Geometry, 'exact'))       AS Wkt
       FROM GeomVLib.ElementGeometry(:ductId) g
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("ductId", ductAssemblyId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Explicit footprint conversion of a curved solid, plus empty-geometry detection
    const footprintAudit = iModel.withQueryReader(
      `SELECT ST_GeometryType(iModel_to_ogc(g.Geometry, 'footprint', 0.01)) AS FootprintType,
              ST_CoordDim(iModel_to_ogc(g.Geometry, 'footprint', 0.01))     AS FootprintDim,
              ST_Area(iModel_to_ogc(g.Geometry, 'footprint', 0.01))         AS FootprintArea,
              ST_IsEmpty(ST_GeomFromText('POLYGON EMPTY'))                  AS EmptyCheck
       FROM GeomVLib.ElementGeometry(:pipeId) g
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("pipeId", pipeAId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(exactAudit.GeomType, "ST_MultiLineString");
    assert.equal(exactAudit.CoordDim, 3);
    assert.equal(exactAudit.Srid, 0);
    assert.equal(exactAudit.IsEmpty, 0);
    assert.equal(exactAudit.Wkt, "MULTILINESTRING Z ((800 0 1,804 0 1),(800 2 1,804 2 1))");

    assert.equal(footprintAudit.FootprintType, "ST_Polygon");
    assert.equal(footprintAudit.FootprintDim, 2);
    // Horizontal pipe cylinder: length 10 m x diameter 1 m = 10 m^2 XY footprint
    assert.approximately(footprintAudit.FootprintArea, 10.0, 0.2);
    assert.equal(footprintAudit.EmptyCheck, 1);
  });

  it("runs broad-phase-only R-tree queries directly on BisCore.SpatialIndex", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.DirectSpatialIndexMatchers
    // 1. XY-only R-tree overlap ignoring Z (matches conductors at Z = 10 m and Z = 16 m from a Z = 0..1 box)
    const xyStack = iModel.withQueryReader(
      `SELECT rt.ECInstanceId AS ElementId
       FROM BisCore.SpatialIndex rt
       WHERE rt.ECInstanceId MATCH iModel_spatial_overlap_aabb_xy(:xyWindow)
       ORDER BY rt.ECInstanceId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindRange3d("xyWindow", Range3d.createXYZXYZ(405, 4, 0, 415, 6, 1)),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Fast best-first AABB lower-bound ordering without decoding any GeometryStream
    const nearestBoxes = iModel.withQueryReader(
      `SELECT rt.ECInstanceId AS ElementId
       FROM BisCore.SpatialIndex rt
       WHERE rt.ECInstanceId MATCH iModel_spatial_distance_aabb(:targetBox)
       LIMIT 3
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindRange3d("targetBox", Range3d.create(Point3d.create(300, 0, 0))),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.sameMembers(xyStack.map((r) => r.ElementId), [lineLowId, lineHighId]);
    assert.deepEqual(
      nearestBoxes.map((r) => r.ElementId),
      [milepostSeedId, milepostNearId, milepostMidId],
    );
  });

  it("queries non-spatial 3D template models in model3d frames and pushes ModelId filters to Candidates3d", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.TemplateModel3dFrame
    // 1. Non-spatial 3D template models use a model-local 'model3d:0x...' frame. Passing a.BBox
    //    (a 64-byte framed IMGB box) into Candidates3d searches only that template model, never spatial3d.
    const templateNeighbors = iModel.withQueryReader(
      `SELECT a.FrameId, c.ElementId, c.InSpatialIndex
       FROM GeomVLib.ElementGeometry(:templateElemId) a,
            GeomVLib.Candidates3d(a.BBox, 1.0) c
       ORDER BY c.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("templateElemId", templateBaseId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Within 'spatial3d', push WHERE c.ModelId = :modelId onto Candidates3d to scope a search to one model
    const scopedSpatial = iModel.withQueryReader(
      `SELECT c.ElementId, c.ModelId, c.InSpatialIndex
       FROM GeomVLib.ElementGeometry(:pipeId) a,
            GeomVLib.Candidates3d(a.BBox, 0.5) c
       WHERE c.ModelId = :plantModelId
       ORDER BY c.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindId("pipeId", pipeAId)
        .bindId("plantModelId", plantModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(templateNeighbors.length, 2);
    assert.isTrue((templateNeighbors[0].FrameId as string).startsWith("model3d:"));
    assert.sameMembers(templateNeighbors.map((r) => r.ElementId), [templateBaseId, templateMotorId]);
    assert.isTrue(templateNeighbors.every((r) => r.InSpatialIndex === 0));

    assert.sameMembers(scopedSpatial.map((r) => r.ElementId), [pipeAId, beamClashId, beamNearId]);
    assert.isTrue(scopedSpatial.every((r) => r.ModelId === plantModelId && r.InSpatialIndex === 1));
  });

  it("finds nearest neighbors across mixed solids/parts with 5-arg Nearest3d and pre-filters heterogeneous elements", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.MixedNearestAndPrefilters
    // 1. The fifth argument approximates the curved pipe at a chord tolerance of 0.01.
    //    Changing that tolerance can change both the distances and the ranking.
    const nearestToPipe = iModel.withQueryReader(
      `SELECT n.ElementId, n.Distance
       FROM GeomVLib.ElementGeometry(:pipeId) t,
            GeomVLib.Nearest3d(t.Geometry, 2, :pipeId, :plantModelId, 0.01) n
       ORDER BY n.Distance, n.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("pipeId", pipeAId).bindId("plantModelId", plantModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Classify heterogeneous elements before calling strict OGC, footprint, or single-solid functions
    const profile = iModel.withQueryReader(
      `SELECT e.UserLabel,
              iModel_is_solid(g.Geometry)      AS IsSolid,
              iModel_is_ogc(g.Geometry)        AS IsOgc,
              iModel_can_footprint(g.Geometry) AS CanFootprint,
              iModel_entry_count(g.Geometry)   AS EntryCount
       FROM BisCore.PhysicalElement e,
            GeomVLib.ElementGeometry(e.ECInstanceId) g
       WHERE e.ECInstanceId IN (:pipeId, :valveId, :alignId)
       ORDER BY e.UserLabel
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindId("pipeId", pipeAId)
        .bindId("valveId", valveAssemblyId)
        .bindId("alignId", slopedAlignmentId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(nearestToPipe.length, 2);
    assert.equal(nearestToPipe[0].ElementId, beamClashId);
    assert.approximately(nearestToPipe[0].Distance, 0, 1e-6);
    assert.equal(nearestToPipe[1].ElementId, beamNearId);
    assert.approximately(nearestToPipe[1].Distance, 0.25, 0.02);

    assert.equal(profile.length, 3);
    assert.deepEqual(
      profile.map((r) => [r.UserLabel, r.IsSolid, r.IsOgc, r.CanFootprint, r.EntryCount]),
      [
        ["Alignment-Main", 0, 1, 0, 1],
        ["Pipe-101", 1, 0, 1, 1],
        ["ValveAssembly", 1, 0, 1, 2],
      ],
    );
  });

  it("computes centroids, finds 2D plan nearest neighbors, and pre-filters Nearest3d by category/class", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.CentroidNearest2dAndFilters
    // 1. Compute the geometric centroid of a projected footprint (respecting holes)
    const roomCentroid = iModel.withQueryReader(
      `SELECT ST_AsText(ST_Centroid(iModel_footprint(g.Geometry))) AS CentroidWkt
       FROM GeomVLib.ElementGeometry(:roomId) g
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("roomId", roomWithStairwellId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Plan-view nearest-k in XY ignoring Z separation (Nearest2d also works in model2d: frames)
    const nearestPlan = iModel.withQueryReader(
      `SELECT n.ElementId, n.Distance
       FROM GeomVLib.ElementGeometry(:feederId) t,
            GeomVLib.Nearest2d(t.Geometry, 2, :feederId, :gridModelId, 0.05) n
       ORDER BY n.Distance, n.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("feederId", lineLowId).bindId("gridModelId", gridModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 3. Pre-limit categoryId and classFilter narrow Nearest3d candidates BEFORE ranking top-k
    const nearestSteel = iModel.withQueryReader(
      `SELECT n.ElementId, n.Distance
       FROM GeomVLib.ElementGeometry(:pipeId) t,
            GeomVLib.Nearest3d(t.Geometry, 2, :pipeId, :plantModelId, 0.01, :steelCat, 'BisCore:PhysicalElement') n
       ORDER BY n.Distance, n.ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindId("pipeId", pipeAId)
        .bindId("plantModelId", plantModelId)
        .bindId("steelCat", steelCategoryId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.equal(roomCentroid.CentroidWkt, "POINT(105 5)");
    assert.equal(nearestPlan.length, 1);
    assert.equal(nearestPlan[0].ElementId, lineHighId);
    assert.approximately(nearestPlan[0].Distance, 0, 1e-6);

    assert.equal(nearestSteel.length, 2);
    assert.equal(nearestSteel[0].ElementId, beamClashId);
    assert.equal(nearestSteel[1].ElementId, beamNearId);
  });

  it("casts 3D rays with GeomVLib.RayHits and queries stationed envelopes with GeomVLib.Corridor", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.RayHitsAndCorridor
    // 1. Cast a 3D ray through the plant model to find hits ordered by distance.
    const rayHits = iModel.withQueryReader(
      `SELECT ElementId, Distance, Fraction,
              ST_AsText(HitPoint) AS HitPt
       FROM GeomVLib.RayHits(
              iModel_in_frame(ST_GeomFromText('LINESTRING Z (0 0 2, 10 0 2)'), 'spatial3d'),
              0.01, 5, :pipeId, :plantModelId
            )
       ORDER BY Distance, ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder().bindId("pipeId", pipeAId).bindId("plantModelId", plantModelId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Query steel elements within a 1.0 m cylindrical corridor around the pipe centerline, with stationing
    const corridorHits = iModel.withQueryReader(
      `SELECT ElementId, Station, Fraction, Distance
       FROM GeomVLib.Corridor(
              iModel_in_frame(ST_GeomFromText('LINESTRING Z (0 0 2, 10 0 2)'), 'spatial3d'),
              1.0, 0.01, :pipeId, :plantModelId, :steelCat, 'BisCore:PhysicalElement'
            )
       ORDER BY Station, Distance, ElementId
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.toArray(),
      new QueryBinder()
        .bindId("pipeId", pipeAId)
        .bindId("plantModelId", plantModelId)
        .bindId("steelCat", steelCategoryId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.lengthOf(rayHits, 1);
    assert.equal(rayHits[0].ElementId, beamClashId);
    assert.equal(rayHits[0].HitPt, "POINT Z (4 0 2)");
    assert.approximately(rayHits[0].Distance, 4, 1e-6);
    assert.approximately(rayHits[0].Fraction, 0.4, 1e-6);
    assert.deepEqual(corridorHits.map((r) => r.ElementId), [beamNearId, beamClashId]);
    assert.approximately(corridorHits[0].Distance, 0.75, 1e-6);
    assert.approximately(corridorHits[1].Distance, 0, 1e-6);
    for (const hit of corridorHits)
      assert.approximately(hit.Fraction, hit.Station / 10, 1e-6);
  });

  it("exports/imports RFC 7946 GeoJSON and reprojects coordinates with ST_Transform", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.GeoJsonAndTransform
    // 1. Transform the georeferenced iModel footprint to WGS84 longitude/latitude before export.
    const exported = iModel.withQueryReader(
      `SELECT ST_AsGeoJSON(ST_Transform(iModel_footprint(g.Geometry), 4326)) AS FootprintGeoJson
       FROM GeomVLib.ElementGeometry(:roomId) g
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindId("roomId", roomWithStairwellId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );

    // 2. Parse GeoJSON (defaults to WGS84 SRID 4326) and reproject to Web Mercator (EPSG:3857)
    //    (Pass 'spatial3d' as the target on a geo-referenced iModel to project directly into iModel coordinates.)
    const geoJsonPoint = JSON.stringify({ type: "Point", coordinates: [-73.9857, 40.7484] });
    const projected = iModel.withQueryReader(
      `SELECT ST_SRID(ST_Transform(ST_GeomFromGeoJSON(:geoJson), 3857)) AS ProjectedSrid,
              ST_AsText(ST_Transform(ST_GeomFromGeoJSON(:geoJson), 3857)) AS ProjectedWkt
       FROM BisCore.Subject LIMIT 1
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder().bindString("geoJson", geoJsonPoint),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    const parsed = JSON.parse(exported.FootprintGeoJson);
    assert.equal(parsed.type, "Polygon");
    assert.equal(parsed.coordinates.length, 2); // outer ring + stairwell hole
    assert.approximately(Math.min(...parsed.coordinates[0].map(([lon]: number[]) => lon)), 0.000898315, 1e-9);
    assert.equal(projected.ProjectedSrid, 3857);
    assert.match(projected.ProjectedWkt, /^POINT\(-8236050\.4\d+ 4975301\.2\d+\)$/);
  });

  it("computes 2D buffers and boolean set operations (ST_Buffer, ST_Intersection, ST_Difference, ST_Union)", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.BufferAndSetOperations
    // Expand a parcel boundary by a 1 m buffer, erode by 1 m for a buildable setback, and combine two polygons
    const result = iModel.withQueryReader(
      `SELECT ST_Area(ST_Buffer(ST_GeomFromText('POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))'), 1.0, 0.01)) AS ExpandedArea,
              ST_Area(ST_Buffer(ST_GeomFromText('POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))'), -1.0)) AS SetbackArea,
              ST_Area(ST_Intersection(
                ST_GeomFromText('POLYGON((0 0, 6 0, 6 6, 0 6, 0 0))'),
                ST_GeomFromText('POLYGON((4 0, 10 0, 10 6, 4 6, 4 0))')
              )) AS OverlapArea,
              ST_Area(ST_Difference(
                ST_GeomFromText('POLYGON((0 0, 6 0, 6 6, 0 6, 0 0))'),
                ST_GeomFromText('POLYGON((4 0, 10 0, 10 6, 4 6, 4 0))')
              )) AS RemainingArea,
              ST_Area(ST_Union(
                ST_GeomFromText('POLYGON((0 0, 6 0, 6 6, 0 6, 0 0))'),
                ST_GeomFromText('POLYGON((4 0, 10 0, 10 6, 4 6, 4 0))')
              )) AS CombinedArea
       FROM BisCore.Subject LIMIT 1
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      undefined,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.approximately(result.ExpandedArea, 140.0 + Math.PI, 0.05);
    assert.approximately(result.SetbackArea, 64.0, 1e-6);
    assert.approximately(result.OverlapArea, 12.0, 1e-6);
    assert.approximately(result.RemainingArea, 24.0, 1e-6);
    assert.approximately(result.CombinedArea, 60.0, 1e-6);
  });

  it("computes 2D convex hulls and linear referencing along alignments", () => {
    // __PUBLISH_EXTRACT_START__ ECSqlGeometryQueries.ConvexHullAndLinearReferencing
    // 1. Compute the 2D convex hull of a room footprint (enclosing any concave recesses)
    // 2. Project a point onto an alignment to find its normalized station fraction, then interpolate the midpoint
    const result = iModel.withQueryReader(
      `SELECT ST_Area(ST_ConvexHull(iModel_footprint(r.Geometry))) AS HullArea,
              ST_LineLocatePoint(
                a.Geometry,
                iModel_in_frame(ST_GeomFromText('POINT(220 5)'), 'spatial3d')
              ) AS StationFraction,
              ST_AsText(ST_LineInterpolatePoint(a.Geometry, 0.5)) AS Midpoint3d
       FROM GeomVLib.ElementGeometry(:roomId) r,
            GeomVLib.ElementGeometry(:alignId) a
       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      (reader) => reader.step() ? reader.current.toRow() : undefined,
      new QueryBinder()
        .bindId("roomId", roomWithStairwellId)
        .bindId("alignId", slopedAlignmentId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
    // __PUBLISH_EXTRACT_END__

    assert.approximately(result.HullArea, 100.0, 1e-6);
    assert.approximately(result.StationFraction, 0.5, 1e-6);
    assert.equal(result.Midpoint3d, "POINT Z (220 0 15)");
  });
});
