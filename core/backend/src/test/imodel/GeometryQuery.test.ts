/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { assert, expect } from "chai";
import { Id64String } from "@itwin/core-bentley";
import {
  Arc3d, BagOfCurves, Box, Cone, GeometryQuery, IModelJson, LinearSweep, LineSegment3d, LineString3d, Loop, ParityRegion,
  Point2d, Point3d, PointString3d, PolyfaceBuilder, Range3d, Transform, UnionRegion, Vector3d, YawPitchRollAngles,
} from "@itwin/core-geometry";
import {
  Code, GeographicCRS, GeometricElement2dProps, GeometryPartProps, GeometryStreamBuilder, IModel,
  PhysicalElementProps, QueryBinder, QueryRowFormat, SubCategoryAppearance,
} from "@itwin/core-common";
import {
  _nativeDb, DocumentListModel, Drawing, DrawingCategory, DrawingGraphic, EditTxn, GenericSchema,
  GeometryPart, PhysicalModel, PhysicalObject, SpatialCategory, StandaloneDb, SubCategory, withEditTxn,
} from "../../core-backend";
import { createBRepDataProps } from "../GeometryTestUtil";
import { IModelTestUtils } from "../IModelTestUtils";
import { TestUtils } from "../TestUtils";

describe("ECSQL Spatial Geometry Queries (GeomVLib / ST_* / iModel_*)", () => {
  let iModel: StandaloneDb;

  // Spatial models & categories
  let modelAId: Id64String;
  let modelBId: Id64String;
  let catPipingId: Id64String;
  let catSteelId: Id64String;
  let catCivilId: Id64String;

  // Solids (Plant / Building)
  let solidBoxAId: Id64String;         // [0..2] x [0..2] x [0..2]  (vol=8, area=24)
  let solidBoxOverlapId: Id64String;   // [1..3] x [0..2] x [0..2]  (overlaps A)
  let solidBoxTouchId: Id64String;     // [2..4] x [0..2] x [0..2]  (touches A at x=2)
  let solidBoxContainedId: Id64String; // [0.5..1.5]^3              (strictly inside A)
  let solidBoxGapId: Id64String;       // [3.5..4.5] x [0..2] x [0..2] (gap=1.5 from A)
  let solidCylinderId: Id64String;     // r=1, h=4 along Z at x=20  (vol=4*pi, area=10*pi)
  let closedPolyfaceId: Id64String;    // meshed [30..32] x [0..2] x [0..2] (vol=8, area=24)
  let openBoxId: Id64String;           // uncapped Box at x=40      (is_solid=0)
  let openPolyfaceId: Id64String;      // single quad at x=50       (is_solid=0)
  let multiSolidId: Id64String;        // two boxes in one element  (is_solid=1, volume errors)
  let modelBBoxId: Id64String;         // solid box in modelB near A ([0..1]x[0..1]x[0..1])

  // Curves & polygons (Civil / Electrical / Building)
  let lineLowId: Id64String;           // (100,5,0) -> (110,5,0)
  let lineHighId: Id64String;          // (105,0,5) -> (105,10,5)  (crosses lineLow in XY, dz=5)
  let slopedLineId: Id64String;        // (120,0,0) -> (124,0,3)   (len2D=4, len3D=5)
  let arcElemId: Id64String;           // semicircle R=10 in XY at (140,0,0)
  let polygonWithHoleId: Id64String;   // 10x10 square with 2x2 hole at (160..170, 0..10) -> area=96

  // Points for Nearest3d (isolated in modelB at x=300..350)
  let nearestSeedId: Id64String;       // (300, 0, 0) in modelB
  let nearestTie1Id: Id64String;       // (305, 0, 0) dist=5
  let nearestTie2Id: Id64String;       // (295, 0, 0) dist=5 (same distance -> tie-break by ElementId)
  let nearestFarId: Id64String;        // (320, 0, 0) dist=20
  let nearestOtherModelId: Id64String; // (301, 0, 0) dist=1, but in modelA!

  // GeometryPart & instanced element
  let partId: Id64String;
  let partHostId: Id64String;
  let partTrimSubCategoryId: Id64String; // sub-category of the second part instance in partHost

  // 2D Drawings (separate model2d frames)
  let drawingModel1Id: Id64String;
  let drawingModel2Id: Id64String;
  let drawing1BoxAId: Id64String;
  let drawing1BoxBId: Id64String;
  let drawing2BoxId: Id64String;

  const queryRows = (ecsql: string, params?: QueryBinder): any[] => {
    return iModel.withQueryReader(
      ecsql,
      (reader) => reader.toArray(),
      params,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    );
  };

  const queryOne = (ecsql: string, params?: QueryBinder): any => {
    const rows = queryRows(ecsql, params);
    assert.equal(rows.length, 1, `Expected 1 row for query:\n${ecsql}`);
    return rows[0];
  };

  const expectQueryError = (ecsql: string, params?: QueryBinder, expectedPattern?: RegExp): void => {
    let threw = false;
    try {
      queryRows(ecsql, params);
    } catch (err: unknown) {
      threw = true;
      if (expectedPattern) {
        const msg = err instanceof Error ? err.message : String(err);
        const lastError = iModel[_nativeDb].getLastError();
        const combined = lastError ? `${msg}\n${lastError}` : msg;
        assert.match(combined, expectedPattern, `Unexpected error message: ${combined}`);
      }
    }
    assert.isTrue(threw, `Expected query to throw an error:\n${ecsql}`);
  };

  const requireDefined = <T>(val: T | undefined, label: string): T => {
    assert.isDefined(val, `Expected ${label} to be defined`);
    return val as T;
  };

  const geomOf = (...items: GeometryQuery[]) => {
    const builder = new GeometryStreamBuilder();
    for (const item of items)
      assert.isTrue(builder.appendGeometry(item));
    return builder.geometryStream;
  };

  before(async () => {
    await TestUtils.startBackend();
    GenericSchema.registerSchema();

    const dbPath = IModelTestUtils.prepareOutputFile("GeometryQuery", "GeometryQuery.bim");
    iModel = StandaloneDb.createEmpty(dbPath, {
      rootSubject: { name: "GeometryQuery Test iModel" },
      projectExtents: { low: { x: -500, y: -500, z: -100 }, high: { x: 500, y: 500, z: 200 } },
    });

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

    withEditTxn(iModel, "Populate GeometryQuery test fixtures", (txn) => {
      modelAId = PhysicalModel.insert(txn, IModel.rootSubjectId, "ModelA");
      modelBId = PhysicalModel.insert(txn, IModel.rootSubjectId, "ModelB");
      catPipingId = SpatialCategory.insert(txn, IModel.dictionaryId, "Piping", new SubCategoryAppearance());
      catSteelId = SpatialCategory.insert(txn, IModel.dictionaryId, "Steel", new SubCategoryAppearance());
      catCivilId = SpatialCategory.insert(txn, IModel.dictionaryId, "Civil", new SubCategoryAppearance());

      // --- Solids ---
      solidBoxAId = insertPhysical(txn, modelAId, catPipingId, "SolidBoxA",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(0, 0, 0, 2, 2, 2), true), "SolidBoxA")));
      solidBoxOverlapId = insertPhysical(txn, modelAId, catSteelId, "SolidBoxOverlap",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(1, 0, 0, 3, 2, 2), true), "SolidBoxOverlap")));
      solidBoxTouchId = insertPhysical(txn, modelAId, catSteelId, "SolidBoxTouch",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(2, 0, 0, 4, 2, 2), true), "SolidBoxTouch")));
      solidBoxContainedId = insertPhysical(txn, modelAId, catSteelId, "SolidBoxContained",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(0.5, 0.5, 0.5, 1.5, 1.5, 1.5), true), "SolidBoxContained")));
      solidBoxGapId = insertPhysical(txn, modelAId, catSteelId, "SolidBoxGap",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(3.5, 0, 0, 4.5, 2, 2), true), "SolidBoxGap")));
      solidCylinderId = insertPhysical(txn, modelAId, catPipingId, "SolidCylinder",
        geomOf(requireDefined(Cone.createAxisPoints(Point3d.create(20, 0, 0), Point3d.create(20, 0, 4), 1.0, 1.0, true), "SolidCylinder")));

      const closedBuilder = PolyfaceBuilder.create();
      closedBuilder.addBox(requireDefined(Box.createRange(Range3d.createXYZXYZ(30, 0, 0, 32, 2, 2), true), "ClosedPolyface"));
      closedPolyfaceId = insertPhysical(txn, modelAId, catSteelId, "ClosedPolyface",
        geomOf(closedBuilder.claimPolyface()));

      openBoxId = insertPhysical(txn, modelAId, catSteelId, "OpenBox",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(40, 0, 0, 42, 2, 2), false), "OpenBox")));

      const openBuilder = PolyfaceBuilder.create();
      openBuilder.addPolygon([
        Point3d.create(50, 0, 0), Point3d.create(52, 0, 0), Point3d.create(52, 2, 0), Point3d.create(50, 2, 0),
      ]);
      openPolyfaceId = insertPhysical(txn, modelAId, catSteelId, "OpenPolyface",
        geomOf(openBuilder.claimPolyface()));

      multiSolidId = insertPhysical(txn, modelAId, catSteelId, "MultiSolid",
        geomOf(
          requireDefined(Box.createRange(Range3d.createXYZXYZ(60, 0, 0, 61, 1, 1), true), "MultiSolid[0]"),
          requireDefined(Box.createRange(Range3d.createXYZXYZ(62, 0, 0, 63, 1, 1), true), "MultiSolid[1]"),
        ));

      modelBBoxId = insertPhysical(txn, modelBId, catSteelId, "ModelBBox",
        geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1), true), "ModelBBox")));

      // --- Curves & Polygons ---
      lineLowId = insertPhysical(txn, modelAId, catCivilId, "LineLow",
        geomOf(LineSegment3d.create(Point3d.create(100, 5, 0), Point3d.create(110, 5, 0))));
      lineHighId = insertPhysical(txn, modelAId, catCivilId, "LineHigh",
        geomOf(LineSegment3d.create(Point3d.create(105, 0, 5), Point3d.create(105, 10, 5))));
      slopedLineId = insertPhysical(txn, modelAId, catCivilId, "SlopedLine",
        geomOf(LineString3d.create([Point3d.create(120, 0, 0), Point3d.create(124, 0, 3)])));
      arcElemId = insertPhysical(txn, modelAId, catCivilId, "ArcElem",
        geomOf(requireDefined(Arc3d.createCircularStartMiddleEnd(
          Point3d.create(140, 0, 0), Point3d.create(150, 10, 0), Point3d.create(160, 0, 0),
        ), "ArcElem")));

      const outerLoop = Loop.createPolygon([
        Point3d.create(160, 0, 0), Point3d.create(170, 0, 0), Point3d.create(170, 10, 0),
        Point3d.create(160, 10, 0), Point3d.create(160, 0, 0),
      ]);
      const innerHole = Loop.createPolygon([
        Point3d.create(164, 4, 0), Point3d.create(166, 4, 0), Point3d.create(166, 6, 0),
        Point3d.create(164, 6, 0), Point3d.create(164, 4, 0),
      ]);
      polygonWithHoleId = insertPhysical(txn, modelAId, catCivilId, "PolygonWithHole",
        geomOf(ParityRegion.create(outerLoop, innerHole)));

      // --- Points for Nearest3d ---
      nearestSeedId = insertPhysical(txn, modelBId, catCivilId, "NearestSeed",
        geomOf(PointString3d.create(Point3d.create(300, 0, 0))));
      nearestTie1Id = insertPhysical(txn, modelBId, catCivilId, "NearestTie1",
        geomOf(PointString3d.create(Point3d.create(305, 0, 0))));
      nearestTie2Id = insertPhysical(txn, modelBId, catCivilId, "NearestTie2",
        geomOf(PointString3d.create(Point3d.create(295, 0, 0))));
      nearestFarId = insertPhysical(txn, modelBId, catCivilId, "NearestFar",
        geomOf(PointString3d.create(Point3d.create(320, 0, 0))));
      nearestOtherModelId = insertPhysical(txn, modelAId, catCivilId, "NearestOtherModel",
        geomOf(PointString3d.create(Point3d.create(301, 0, 0))));

      // --- Shared GeometryPart + Multi-Instance Host ---
      const partProps: GeometryPartProps = {
        classFullName: GeometryPart.classFullName,
        model: IModel.dictionaryId,
        code: Code.createEmpty(),
        geom: geomOf(LineSegment3d.create(Point3d.create(0, 0, 0), Point3d.create(2, 0, 0))),
      };
      partId = txn.insertElement(partProps);
      partTrimSubCategoryId = SubCategory.insert(txn, catPipingId, "PipingTrim", new SubCategoryAppearance());

      const hostBuilder = new GeometryStreamBuilder();
      hostBuilder.appendGeometryPart3d(partId, Point3d.create(0, 10, 0));
      hostBuilder.appendSubCategoryChange(partTrimSubCategoryId);
      hostBuilder.appendGeometryPart3d(partId, Point3d.create(5, 10, 0));
      // Element placement shifts everything by (+200, +50, +3)
      partHostId = insertPhysical(txn, modelAId, catPipingId, "PartHost", hostBuilder.geometryStream, Point3d.create(200, 50, 3));

      // --- 2D Drawings in two distinct DrawingModels ---
      const docListId = DocumentListModel.insert(txn, IModel.rootSubjectId, "Docs");
      drawingModel1Id = Drawing.insert(txn, docListId, "Sheet1");
      drawingModel2Id = Drawing.insert(txn, docListId, "Sheet2");
      const drawingCatId = DrawingCategory.insert(txn, IModel.dictionaryId, "DrawingCat", new SubCategoryAppearance());

      const insertDrawingBox = (model: Id64String, label: string, minX: number, minY: number, maxX: number, maxY: number): Id64String => {
        const props: GeometricElement2dProps = {
          classFullName: DrawingGraphic.classFullName,
          model,
          category: drawingCatId,
          code: Code.createEmpty(),
          userLabel: label,
          placement: { origin: Point2d.createZero(), angle: 0 },
          geom: geomOf(Loop.createPolygon([
            Point3d.create(minX, minY, 0), Point3d.create(maxX, minY, 0),
            Point3d.create(maxX, maxY, 0), Point3d.create(minX, maxY, 0),
            Point3d.create(minX, minY, 0),
          ])),
        };
        return txn.insertElement(props);
      };

      drawing1BoxAId = insertDrawingBox(drawingModel1Id, "D1-BoxA", 0, 0, 4, 4);
      drawing1BoxBId = insertDrawingBox(drawingModel1Id, "D1-BoxB", 3, 0, 7, 4);
      drawing2BoxId = insertDrawingBox(drawingModel2Id, "D2-Box", 0, 0, 4, 4);
    });
  });

  after(() => {
    iModel.close();
  });

  describe("Experimental gating and connection routing", () => {
    it("rejects GeomVLib TVFs, ST_*, and new iModel_* functions when experimental gate is off", () => {
      expectQueryError(
        `SELECT ElementId FROM GeomVLib.ElementGeometry(:id)`,
        new QueryBinder().bindId("id", solidBoxAId),
      );
      expectQueryError(`SELECT ST_AsText(ST_GeomFromText('POINT(1 2)'))`);
      expectQueryError(
        `SELECT iModel_is_solid(NULL)`,
      );

      // Existing non-experimental bbox/point functions remain unaffected when gate is off
      const existing = queryOne(`SELECT iModel_bbox_areaxy(iModel_bbox(0, 0, 0, 3, 4, 5)) AS AreaXY`);
      assert.approximately(existing.AreaXY, 12.0, 1e-9);
    });

    it("honors repeated PRAGMA toggles for identical cached primary queries", () => {
      const sql = "SELECT ST_AsText(ST_GeomFromText('POINT(3 4)')) AS Wkt";
      const tvf = "SELECT ApproximationPolicy FROM GeomVLib.Capabilities('tvf') WHERE Name = 'GeomVLib.Nearest3d'";
      for (let i = 0; i < 2; ++i) {
        queryRows("PRAGMA experimental_features_enabled=true");
        try {
          assert.equal(queryOne(sql).Wkt, "POINT(3 4)");
          assert.equal(queryOne(tvf).ApproximationPolicy, "exact_or_explicit_tolerance");
        } finally {
          queryRows("PRAGMA experimental_features_enabled=false");
        }
        expectQueryError(sql, undefined, /experimental feature/i);
        expectQueryError(tvf, undefined, /experimental feature/i);
      }
    });

    it("exposes uncommitted geometry changes only to primary readers", async () => {
      const sql = `SELECT iModel_volume(Geometry) AS Vol FROM GeomVLib.ElementGeometry(:id)
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const params = new QueryBinder().bindId("id", solidBoxAId);
      const txn = new EditTxn(iModel, "Temporarily remove solid");
      txn.start();
      try {
        txn.deleteElement(solidBoxAId);
        assert.isEmpty(queryRows(sql, params));
        assert.isEmpty(await iModel.createQueryReader(sql, params, { usePrimaryConn: true }).toArray());
        const committed = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
        assert.lengthOf(committed, 1);
        assert.approximately(committed[0].Vol, 8, 1e-6);
      } finally {
        txn.end("abandon");
      }
      assert.approximately(queryOne(sql, params).Vol, 8, 1e-6);
    });

    it("executes geometry queries on default ConcurrentQuery workers and primary connection", async () => {
      const sql = `
        SELECT g.ElementId, g.FrameId, iModel_volume(g.Geometry) AS Vol
        FROM GeomVLib.ElementGeometry(:id) g
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `;

      // Primary connection via createQueryReader({ usePrimaryConn: true })
      const primaryRows = await iModel.createQueryReader(
        sql,
        new QueryBinder().bindId("id", solidBoxAId),
        { usePrimaryConn: true, rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      ).toArray();
      assert.equal(primaryRows.length, 1);
      assert.equal(primaryRows[0].ElementId, solidBoxAId);
      assert.equal(primaryRows[0].FrameId, "spatial3d");
      assert.approximately(primaryRows[0].Vol, 8.0, 1e-6);

      // Default worker connection enforces experimental gate when opt-in is omitted
      const ungatedQueries: Array<[string, QueryBinder | undefined]> = [
        [`SELECT ElementId FROM GeomVLib.ElementGeometry(:id)`, new QueryBinder().bindId("id", solidBoxAId)],
        [`SELECT ST_AsText(ST_GeomFromText('POINT(1 2)')) FROM BisCore.Subject LIMIT 1`, undefined],
        [`SELECT iModel_is_solid(NULL) FROM BisCore.Subject LIMIT 1`, undefined],
      ];
      for (const [ungatedSql, ungatedParams] of ungatedQueries) {
        let failed = false;
        try {
          await iModel.createQueryReader(ungatedSql, ungatedParams).toArray();
        } catch (err) {
          assert.match(String(err), /experimental feature/i);
          failed = true;
        }
        assert.isTrue(failed, `Expected ungated worker query to fail:\n${ungatedSql}`);
      }

      // Default worker connection succeeds with ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES (including WITH CTEs)
      const workerRows = await iModel.createQueryReader(
        sql,
        new QueryBinder().bindId("id", solidBoxAId),
        { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      ).toArray();
      assert.equal(workerRows.length, 1);
      assert.equal(workerRows[0].ElementId, solidBoxAId);
      assert.equal(workerRows[0].FrameId, "spatial3d");
      assert.approximately(workerRows[0].Vol, 8.0, 1e-6);

      const cteWorkerRows = await iModel.createQueryReader(
        `WITH g AS (SELECT ElementId, Geometry, BBox FROM GeomVLib.ElementGeometry(:id))
         SELECT g.ElementId,
                iModel_volume(g.Geometry) AS Vol,
                iModel_surface_area(g.Geometry) AS Area,
                ST_Area(iModel_footprint(g.Geometry)) AS FootprintArea,
                (SELECT COUNT(*) FROM GeomVLib.Candidates3d(g.BBox, 0.0) c WHERE c.ModelId = :modelId) AS CandCount
         FROM g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidBoxAId).bindId("modelId", modelAId),
        { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      ).toArray();
      assert.equal(cteWorkerRows.length, 1);
      assert.approximately(cteWorkerRows[0].Vol, 8.0, 1e-6);
      assert.approximately(cteWorkerRows[0].Area, 24.0, 1e-6);
      assert.approximately(cteWorkerRows[0].FootprintArea, 4.0, 1e-6);
      assert.isAtLeast(cteWorkerRows[0].CandCount, 1);

      // Step errors propagate cleanly through default worker createQueryReader()
      let workerStepErr: Error | undefined;
      try {
        await iModel.createQueryReader(
          `SELECT ST_GeomFromText('NOT_VALID_WKT') FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        ).toArray();
      } catch (err) {
        workerStepErr = err as Error;
      }
      assert.isDefined(workerStepErr, "Expected step error on default ConcurrentQuery worker");
      expect(workerStepErr!.message).to.match(/WKT|expected|token|geometry/i);

      // Primary PRAGMA experimental_features_enabled propagates to workers and invalidates worker statement cache
      const pragmaSql = `SELECT iModel_volume(Geometry) AS Vol FROM GeomVLib.ElementGeometry(:id)`;
      queryRows(`PRAGMA experimental_features_enabled=true`);
      try {
        const enabledRows = await iModel.createQueryReader(
          pragmaSql,
          new QueryBinder().bindId("id", solidBoxAId),
          { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
        ).toArray();
        assert.equal(enabledRows.length, 1);
        assert.approximately(enabledRows[0].Vol, 8.0, 1e-6);
      } finally {
        queryRows(`PRAGMA experimental_features_enabled=false`);
      }

      let failedAfterDisable = false;
      try {
        await iModel.createQueryReader(pragmaSql, new QueryBinder().bindId("id", solidBoxAId)).toArray();
      } catch (err) {
        assert.match(String(err), /experimental feature/i);
        failedAfterDisable = true;
      }
      assert.isTrue(failedAfterDisable, "Expected worker query to fail after disabling experimental_features_enabled");

      // Insert a BRep solid (and a 2x-scaled copy sharing the identical BRep payload) to verify
      // parallel multi-worker execution and transform-aware BRep mass-property caching.
      let brepModelId: Id64String = "";
      let brepElemId: Id64String = "";
      let brepScaledElemId: Id64String = "";
      withEditTxn(iModel, "Insert BRep solid for ConcurrentQuery worker test", (txn) => {
        brepModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "ConcurrentQueryBRepModel");
        const brepBuilder = new GeometryStreamBuilder();
        brepBuilder.setLocalToWorld3d(Point3d.createZero(), YawPitchRollAngles.createDegrees(0, 0, 0));
        assert.isTrue(brepBuilder.appendBRepData(createBRepDataProps(Point3d.createZero(), YawPitchRollAngles.createDegrees(0, 0, 0))));
        brepElemId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: brepModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: brepBuilder.geometryStream,
        } as PhysicalElementProps);

        const scaledProps = createBRepDataProps(Point3d.createZero(), YawPitchRollAngles.createDegrees(0, 0, 0));
        scaledProps.transform = Transform.createScaleAboutPoint(Point3d.createZero(), 2).toJSON();
        const scaledBuilder = new GeometryStreamBuilder();
        scaledBuilder.setLocalToWorld3d(Point3d.createZero(), YawPitchRollAngles.createDegrees(0, 0, 0));
        assert.isTrue(scaledBuilder.appendBRepData(scaledProps));
        brepScaledElemId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: brepModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: scaledBuilder.geometryStream,
        } as PhysicalElementProps);
      });

      // Baseline BRep metrics on primary connection to compare against parallel worker results
      const brepSql = `
        SELECT iModel_is_solid(g.Geometry) AS IsSolid,
               iModel_is_solid(g.Geometry, 'volume') AS IsVolSolid,
               iModel_volume(g.Geometry) AS Vol,
               iModel_surface_area(g.Geometry) AS Area,
               ST_Area(iModel_footprint(g.Geometry, 0.05)) AS FootprintArea
        FROM GeomVLib.ElementGeometry(:id) g
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `;
      const expectedBrep = queryOne(brepSql, new QueryBinder().bindId("id", brepElemId));
      assert.equal(expectedBrep.IsSolid, 1);
      assert.equal(expectedBrep.IsVolSolid, 1);
      assert.isAbove(expectedBrep.Vol, 0);
      assert.isAbove(expectedBrep.Area, 0);
      assert.isAbove(expectedBrep.FootprintArea, 0);

      const nearestBRep = () => queryOne(
        `SELECT n.ElementId, n.Distance
         FROM GeomVLib.Nearest3d(iModel_in_frame(ST_GeomFromText('POINT Z (-100 0 0)'), 'spatial3d'), 1, :excludeId, :modelId, 0.05) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("excludeId", brepScaledElemId).bindId("modelId", brepModelId),
      );
      const original = nearestBRep();
      assert.equal(original.ElementId, brepElemId);
      assert.deepEqual(nearestBRep(), original);
      const move = new EditTxn(iModel, "Temporarily move cached BRep");
      move.start();
      try {
        const element = iModel.elements.getElement<PhysicalObject>(brepElemId);
        element.placement.origin.x += 1000;
        move.updateElement(element.toJSON());
        assert.isAbove(nearestBRep().Distance, original.Distance + 900);
      } finally {
        move.end("abandon");
      }
      assert.deepEqual(nearestBRep(), original);

      // Verify identical BRep payload with 2x scale produces 8x volume and 4x area (no false cache aliasing)
      const scaledPairSql = `
        SELECT e.ECInstanceId AS Id,
               iModel_is_solid(g.Geometry, 'any') AS IsAny,
               iModel_is_solid(g.Geometry, 'volume') AS IsVol,
               iModel_volume(g.Geometry) AS Vol,
               iModel_surface_area(g.Geometry) AS Area
        FROM BisCore.PhysicalElement e, GeomVLib.ElementGeometry(e.ECInstanceId) g
        WHERE e.ECInstanceId IN (:id1, :id2)
        ORDER BY Vol ASC
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `;
      const scaledPairPrimary = queryRows(scaledPairSql, new QueryBinder().bindId("id1", brepElemId).bindId("id2", brepScaledElemId));
      assert.equal(scaledPairPrimary.length, 2);
      assert.approximately(scaledPairPrimary[0].Vol, expectedBrep.Vol, 1e-4);
      assert.approximately(scaledPairPrimary[1].Vol, expectedBrep.Vol * 8, 1e-3);
      assert.approximately(scaledPairPrimary[1].Area, expectedBrep.Area * 4, 1e-3);
      const scaledPairWorker = await iModel.createQueryReader(
        scaledPairSql,
        new QueryBinder().bindId("id1", brepElemId).bindId("id2", brepScaledElemId),
        { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      ).toArray();
      assert.equal(scaledPairWorker.length, 2);
      assert.equal(scaledPairWorker[0].IsAny, 1);
      assert.equal(scaledPairWorker[0].IsVol, 1);
      assert.equal(scaledPairWorker[1].IsAny, 1);
      assert.equal(scaledPairWorker[1].IsVol, 1);
      assert.approximately(scaledPairWorker[0].Vol, expectedBrep.Vol, 1e-4);
      assert.approximately(scaledPairWorker[1].Vol, expectedBrep.Vol * 8, 1e-3);
      assert.approximately(scaledPairWorker[1].Area, expectedBrep.Area * 4, 1e-3);

      const parallelPromises = Array.from({ length: 12 }, async (_, idx) => {
        if (idx % 3 === 0) {
          return iModel.createQueryReader(
            brepSql,
            new QueryBinder().bindId("id", brepElemId),
            { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
          ).toArray();
        }
        if (idx % 3 === 1) {
          return iModel.createQueryReader(
            `SELECT iModel_volume(g.Geometry) AS Vol, iModel_surface_area(g.Geometry) AS Area
             FROM GeomVLib.ElementGeometry(:id) g
             ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
            new QueryBinder().bindId("id", solidBoxAId),
            { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
          ).toArray();
        }
        return iModel.createQueryReader(
          `SELECT n.ElementId, n.Distance
           FROM GeomVLib.ElementGeometry(:id) g,
                GeomVLib.Nearest3d(g.Geometry, 2, :id, :modelId, 0.01) n
           ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
          new QueryBinder().bindId("id", solidBoxAId).bindId("modelId", modelAId),
          { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
        ).toArray();
      });

      const parallelResults = await Promise.all(parallelPromises);
      parallelResults.forEach((rows, idx) => {
        if (idx % 3 === 0) {
          assert.equal(rows.length, 1);
          assert.equal(rows[0].IsSolid, 1);
          assert.approximately(rows[0].Vol, expectedBrep.Vol, 1e-4);
          assert.approximately(rows[0].Area, expectedBrep.Area, 1e-4);
          assert.approximately(rows[0].FootprintArea, expectedBrep.FootprintArea, 1e-4);
        } else if (idx % 3 === 1) {
          assert.equal(rows.length, 1);
          assert.approximately(rows[0].Vol, 8.0, 1e-6);
          assert.approximately(rows[0].Area, 24.0, 1e-6);
        } else {
          assert.equal(rows.length, 2);
          assert.approximately(rows[0].Distance, 0.0, 1e-6);
        }
      });

      // Existing iModel_bbox functions still succeed on default ConcurrentQuery workers without experimental opt-in
      const workerBbox = await iModel.createQueryReader(
        `SELECT iModel_bbox_areaxy(iModel_bbox(0, 0, 0, 2, 5, 1)) AS AreaXY`,
        undefined,
        { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      ).toArray();
      assert.approximately(workerBbox[0].AreaXY, 10.0, 1e-9);
    });

    it("lists registered TVFs, functions, and R-tree matchers via GeomVLib.Capabilities(kindFilter)", () => {
      const rows = queryRows(`
        SELECT Name, Kind, Signature, Semantics, ApproximationPolicy, Status
        FROM GeomVLib.Capabilities(NULL)
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `);
      assert.isAtLeast(rows.length, 30);

      const byName = new Map<string, any>(rows.map((r) => [r.Name as string, r]));
      const expectedEntries: Array<[string, string]> = [
        ["GeomVLib.ElementGeometry", "tvf"],
        ["GeomVLib.GeometryEntries", "tvf"],
        ["GeomVLib.Candidates3d", "tvf"],
        ["GeomVLib.Candidates2d", "tvf"],
        ["GeomVLib.Nearest3d", "tvf"],
        ["GeomVLib.Nearest2d", "tvf"],
        ["GeomVLib.RayHits", "tvf"],
        ["GeomVLib.Corridor", "tvf"],
        ["GeomVLib.Capabilities", "tvf"],
        ["ST_GeomFromText", "function"],
        ["ST_GeomFromWKB", "function"],
        ["ST_AsText", "function"],
        ["ST_AsBinary", "function"],
        ["ST_Centroid", "function"],
        ["ST_Intersects", "function"],
        ["ST_3DDistance", "function"],
        ["iModel_in_frame", "function"],
        ["iModel_to_ogc", "function"],
        ["iModel_footprint", "function"],
        ["iModel_tessellate", "function"],
        ["iModel_is_solid", "function"],
        ["iModel_volume", "function"],
        ["iModel_surface_area", "function"],
        ["iModel_solid_intersects", "function"],
        ["iModel_solid_distance", "function"],
        ["iModel_solid_dwithin", "function"],
        ["iModel_3d_contains", "function"],
        ["iModel_3d_within", "function"],
        ["iModel_3d_penetration_depth", "function"],
        ["iModel_3d_closest_points", "function"],
        ["iModel_spatial_overlap_aabb_xy", "rtree_match"],
        ["iModel_spatial_distance_aabb", "rtree_match"],
      ];
      for (const [name, kind] of expectedEntries) {
        const entry = byName.get(name);
        assert.isDefined(entry, `Missing capability entry '${name}'`);
        assert.equal(entry.Kind, kind);
        assert.equal(entry.Status, "experimental");
      }

      // Filtering by kind returns only matching entries
      const tvfRows = queryRows(`
        SELECT Name, Kind
        FROM GeomVLib.Capabilities('tvf')
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `);
      assert.equal(tvfRows.length, 9);
      assert.isTrue(tvfRows.every((r) => r.Kind === "tvf"));
    });
  });

  describe("ElementGeometry and GeometryEntries virtual tables", () => {
    it("returns metadata and cheap BBox without requiring Geometry, and 0 rows for non-geometric or NULL IDs", () => {
      const row = queryOne(
        `SELECT ElementId, ModelId, FrameId, CoordinateDimension, Representation, BBox
         FROM GeomVLib.ElementGeometry(:id)
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidBoxAId),
      );
      assert.equal(row.ElementId, solidBoxAId);
      assert.equal(row.ModelId, modelAId);
      assert.equal(row.FrameId, "spatial3d");
      assert.equal(row.CoordinateDimension, 3);
      assert.equal(row.Representation, "native_stream");
      assert.instanceOf(row.BBox, Uint8Array);

      const range = Range3d.fromArrayBuffer((row.BBox as Uint8Array).slice().buffer);
      assert.approximately(range.low.x, 0, 1e-6);
      assert.approximately(range.high.x, 2, 1e-6);
      assert.approximately(range.high.z, 2, 1e-6);

      // Non-geometric element (root subject) -> 0 rows
      const subjectRows = queryRows(
        `SELECT ElementId FROM GeomVLib.ElementGeometry(:id) ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", IModel.rootSubjectId),
      );
      assert.equal(subjectRows.length, 0);

      // NULL ID -> 0 rows
      const nullRows = queryRows(
        `SELECT ElementId FROM GeomVLib.ElementGeometry(NULL) ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
      assert.equal(nullRows.length, 0);
    });

    it("expands GeometryPart instances with world transforms, EntryPath, PartId, and IModelJson IGeometry", () => {
      const rows = queryRows(
        `SELECT ElementId, ModelId, FrameId, EntryPath, NativeType, PartId, SubCategoryId, GeometryClass,
                ST_AsText(Geometry) AS Wkt,
                ST_3DLength(Geometry) AS Len3D,
                IGeometry
         FROM GeomVLib.GeometryEntries(:id)
         ORDER BY EntryPath
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", partHostId),
      );

      assert.equal(rows.length, 2);
      assert.equal(rows[0].EntryPath, "0/0");
      assert.equal(rows[1].EntryPath, "1/0");
      assert.equal(rows[0].NativeType, "LineString");
      assert.equal(rows[0].PartId, partId);
      assert.equal(rows[1].PartId, partId);
      // Part streams carry no sub-category; each entry reports the sub-category of its own instance.
      assert.equal(rows[0].SubCategoryId, IModel.getDefaultSubCategoryId(catPipingId));
      assert.equal(rows[1].SubCategoryId, partTrimSubCategoryId);
      assert.equal(rows[0].GeometryClass, 0);
      assert.approximately(rows[0].Len3D, 2.0, 1e-6);
      assert.approximately(rows[1].Len3D, 2.0, 1e-6);

      // Part local (0,0,0)->(2,0,0) + part offset (0,10,0)/(5,10,0) + element origin (200,50,3)
      const geom0 = IModelJson.Reader.parse(rows[0].IGeometry) as GeometryQuery;
      const geom1 = IModelJson.Reader.parse(rows[1].IGeometry) as GeometryQuery;
      assert.isDefined(geom0);
      assert.isDefined(geom1);
      const r0 = geom0.range();
      const r1 = geom1.range();
      assert.approximately(r0.low.x, 200, 1e-6);
      assert.approximately(r0.high.x, 202, 1e-6);
      assert.approximately(r0.low.y, 60, 1e-6);
      assert.approximately(r0.low.z, 3, 1e-6);
      assert.approximately(r1.low.x, 205, 1e-6);
      assert.approximately(r1.high.x, 207, 1e-6);
    });
  });

  describe("OGC WKT/WKB construction, interchange, and inspection", () => {
    it("round-trips 2D and 3D WKT/WKB and reports type, dimension, SRID, and emptiness", () => {
      const row = queryOne(`
        SELECT ST_GeometryType(ST_GeomFromText('POINT Z (1 2 3)', 4326))   AS PtType,
               ST_CoordDim(ST_GeomFromText('POINT Z (1 2 3)', 4326))       AS PtDim,
               ST_SRID(ST_GeomFromText('POINT Z (1 2 3)', 4326))           AS PtSrid,
               ST_IsEmpty(ST_GeomFromText('POINT Z (1 2 3)', 4326))        AS PtEmpty,
               ST_IsEmpty(ST_GeomFromText('POLYGON EMPTY'))                AS PolyEmpty,
               ST_GeometryType(ST_GeomFromText('POLYGON EMPTY'))           AS EmptyType,
               ST_AsText(ST_GeomFromText('LINESTRING(0 0, 3 4)'))          AS LineWkt,
               ST_AsBinary(ST_GeomFromText('LINESTRING Z (1 2 3, 4 5 6)')) AS LineWkb
        FROM BisCore.Subject
        LIMIT 1
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `);

      assert.equal(row.PtType, "ST_Point");
      assert.equal(row.PtDim, 3);
      assert.equal(row.PtSrid, 4326);
      assert.equal(row.PtEmpty, 0);
      assert.equal(row.PolyEmpty, 1);
      assert.equal(row.EmptyType, "ST_Polygon");
      assert.equal(row.LineWkt, "LINESTRING(0 0,3 4)");
      assert.instanceOf(row.LineWkb, Uint8Array);

      // Bind WKB bytes back through QueryBinder.bindBlob
      const roundTrip = queryOne(
        `SELECT ST_AsText(ST_GeomFromWKB(:wkb, 3857))  AS Wkt,
                ST_SRID(ST_GeomFromWKB(:wkb, 3857))    AS Srid,
                ST_CoordDim(ST_GeomFromWKB(:wkb, 3857)) AS Dim
         FROM BisCore.Subject
         LIMIT 1
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindBlob("wkb", row.LineWkb as Uint8Array),
      );
      assert.equal(roundTrip.Wkt, "LINESTRING Z (1 2 3,4 5 6)");
      assert.equal(roundTrip.Srid, 3857);
      assert.equal(roundTrip.Dim, 3);
    });

    it("rejects lossless OGC export on native solids and rejects mismatched unframed SRIDs", () => {
      expectQueryError(
        `SELECT ST_AsText(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidBoxAId),
      );
      expectQueryError(
        `SELECT ST_Distance(ST_GeomFromText('POINT(0 0)', 4326), ST_GeomFromText('POINT(1 1)', 3857)) FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        undefined,
        /SRID/i,
      );
    });
  });

  describe("2D vs 3D OGC predicates and metrics", () => {
    it("separates strict 2D XY predicates from true 3D XYZ predicates on skew crossing lines", () => {
      const row = queryOne(
        `SELECT ST_Intersects(a.Geometry, b.Geometry)       AS Intersects2D,
                ST_Distance(a.Geometry, b.Geometry)         AS Distance2D,
                ST_DWithin(a.Geometry, b.Geometry, 0.01)    AS DWithin2D,
                ST_3DIntersects(a.Geometry, b.Geometry)     AS Intersects3D,
                ST_3DDistance(a.Geometry, b.Geometry)       AS Distance3D,
                ST_3DDWithin(a.Geometry, b.Geometry, 5.0)   AS DWithin3DPass,
                ST_3DDWithin(a.Geometry, b.Geometry, 4.9)   AS DWithin3DFail
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.ElementGeometry(:b) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", lineLowId).bindId("b", lineHighId),
      );

      assert.equal(row.Intersects2D, 1);
      assert.approximately(row.Distance2D, 0, 1e-9);
      assert.equal(row.DWithin2D, 1);
      assert.equal(row.Intersects3D, 0);
      assert.approximately(row.Distance3D, 5.0, 1e-9);
      assert.equal(row.DWithin3DPass, 1);
      assert.equal(row.DWithin3DFail, 0);
    });

    it("computes ST_Length vs ST_3DLength, ST_Area with holes, and ST_Contains/ST_Within boundaries", () => {
      const lenRow = queryOne(
        `SELECT ST_Length(g.Geometry) AS Len2D, ST_3DLength(g.Geometry) AS Len3D
         FROM GeomVLib.ElementGeometry(:id) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", slopedLineId),
      );
      assert.approximately(lenRow.Len2D, 4.0, 1e-9);
      assert.approximately(lenRow.Len3D, 5.0, 1e-9);

      const polyRow = queryOne(
        `SELECT ST_Area(g.Geometry) AS Area,
                ST_Contains(g.Geometry, iModel_in_frame(ST_GeomFromText('POINT(162 2)'), g.FrameId)) AS ContainsInterior,
                ST_Within(iModel_in_frame(ST_GeomFromText('POINT(162 2)'), g.FrameId), g.Geometry)   AS WithinInterior,
                ST_Contains(g.Geometry, iModel_in_frame(ST_GeomFromText('POINT(165 5)'), g.FrameId)) AS ContainsHole,
                ST_Contains(g.Geometry, iModel_in_frame(ST_GeomFromText('POINT(160 5)'), g.FrameId)) AS ContainsBoundary,
                ST_Intersects(g.Geometry, iModel_in_frame(ST_GeomFromText('POINT(160 5)'), g.FrameId)) AS IntersectsBoundary
         FROM GeomVLib.ElementGeometry(:id) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", polygonWithHoleId),
      );
      assert.approximately(polyRow.Area, 96.0, 1e-6);
      assert.equal(polyRow.ContainsInterior, 1);
      assert.equal(polyRow.WithinInterior, 1);
      assert.equal(polyRow.ContainsHole, 0);
      assert.equal(polyRow.ContainsBoundary, 0);
      assert.equal(polyRow.IntersectsBoundary, 1);
    });

    it("propagates NULL and EMPTY properly and rejects mixed 2D/3D inputs in ST_3D*", () => {
      const row = queryOne(`
        SELECT ST_Distance(NULL, ST_GeomFromText('POINT(0 0)'))                               AS NullDist,
               ST_Distance(ST_GeomFromText('POINT EMPTY'), ST_GeomFromText('POINT(0 0)'))     AS EmptyDist,
               ST_3DDistance(ST_GeomFromText('POINT Z EMPTY'), ST_GeomFromText('POINT Z (1 2 3)')) AS Empty3DDist
        FROM BisCore.Subject
        LIMIT 1
        ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
      `);
      assert.isUndefined(row.NullDist);
      assert.isUndefined(row.EmptyDist);
      assert.isUndefined(row.Empty3DDist);

      // Mixing 2D and 3D in ST_3DDistance must error (no silent Z=0 lifting)
      expectQueryError(
        `SELECT ST_3DDistance(ST_GeomFromText('POINT(0 0)'), ST_GeomFromText('POINT Z (0 0 5)')) FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
    });
  });

  describe("Explicit conversion, footprint, and tessellation (no silent approximation)", () => {
    it("refuses implicit curve tessellation and succeeds with explicit iModel_to_ogc('linearize', tol)", () => {
      // Curved arc must not silently tessellate in ST_Length or iModel_to_ogc('exact')
      expectQueryError(
        `SELECT ST_Length(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", arcElemId),
      );
      expectQueryError(
        `SELECT iModel_to_ogc(g.Geometry, 'exact') FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", arcElemId),
      );

      // Explicit linearization with positive chordTolerance succeeds
      const row = queryOne(
        `SELECT ST_Length(iModel_to_ogc(g.Geometry, 'linearize', 0.005)) AS ArcLen
         FROM GeomVLib.ElementGeometry(:id) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", arcElemId),
      );
      assert.approximately(row.ArcLen, Math.PI * 10, 0.05);

      // Non-positive tolerance rejected
      expectQueryError(
        `SELECT iModel_to_ogc(g.Geometry, 'linearize', 0) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", arcElemId),
      );
    });

    it("projects 2D footprints with iModel_footprint and explicitly tessellates solids with iModel_tessellate", () => {
      const boxFoot = queryOne(
        `SELECT ST_Area(iModel_footprint(g.Geometry)) AS Area,
                ST_GeometryType(iModel_footprint(g.Geometry)) AS Type
         FROM GeomVLib.ElementGeometry(:id) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidBoxAId),
      );
      assert.approximately(boxFoot.Area, 4.0, 1e-6);
      assert.equal(boxFoot.Type, "ST_Polygon");

      // Curved cylinder requires explicit chordTolerance for footprint and tessellation
      const cylRow = queryOne(
        `SELECT ST_Area(iModel_footprint(g.Geometry, 0.01)) AS FootArea,
                iModel_is_solid(iModel_tessellate(g.Geometry, 0.01)) AS TessIsSolid,
                iModel_volume(iModel_tessellate(g.Geometry, 0.01)) AS TessVol
         FROM GeomVLib.ElementGeometry(:id) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidCylinderId),
      );
      assert.approximately(cylRow.FootArea, Math.PI, 0.05);
      assert.equal(cylRow.TessIsSolid, 1);
      assert.approximately(cylRow.TessVol, 4 * Math.PI, 0.15);

      // Footprint of a 1D line has zero area -> error
      expectQueryError(
        `SELECT iModel_footprint(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", lineLowId),
      );
    });
  });

  describe("Strict native engineering solid operations", () => {
    it("classifies valid closed solids vs open shells/lines via iModel_is_solid and computes exact volume/surface area", () => {
      const checkSolid = (id: Id64String) => queryOne(
        `SELECT iModel_is_solid(g.Geometry) AS IsSolid FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", id),
      ).IsSolid;

      assert.equal(checkSolid(solidBoxAId), 1);
      assert.equal(checkSolid(solidCylinderId), 1);
      assert.equal(checkSolid(closedPolyfaceId), 1);
      assert.equal(checkSolid(multiSolidId), 1);
      assert.equal(checkSolid(openBoxId), 0);
      assert.equal(checkSolid(openPolyfaceId), 0);
      assert.equal(checkSolid(lineLowId), 0);

      // Exact analytic Box, Cylinder, and closed Polyface volume & surface area
      const boxM = queryOne(
        `SELECT iModel_volume(g.Geometry) AS Vol, iModel_surface_area(g.Geometry) AS Area
         FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidBoxAId),
      );
      assert.approximately(boxM.Vol, 8.0, 1e-6);
      assert.approximately(boxM.Area, 24.0, 1e-6);

      const cylM = queryOne(
        `SELECT iModel_volume(g.Geometry) AS Vol, iModel_surface_area(g.Geometry) AS Area
         FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", solidCylinderId),
      );
      assert.approximately(cylM.Vol, 4 * Math.PI, 1e-4);
      assert.approximately(cylM.Area, 2 * Math.PI + 8 * Math.PI, 1e-4);

      const meshM = queryOne(
        `SELECT iModel_volume(g.Geometry) AS Vol, iModel_surface_area(g.Geometry) AS Area
         FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", closedPolyfaceId),
      );
      assert.approximately(meshM.Vol, 8.0, 1e-6);
      assert.approximately(meshM.Area, 24.0, 1e-6);

      // Strict volume rejections: open box, open mesh, multi-solid element, and 1D line
      expectQueryError(
        `SELECT iModel_volume(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", openBoxId),
      );
      expectQueryError(
        `SELECT iModel_volume(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", openPolyfaceId),
      );
      expectQueryError(
        `SELECT iModel_volume(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", multiSolidId),
      );
      expectQueryError(
        `SELECT iModel_volume(g.Geometry) FROM GeomVLib.ElementGeometry(:id) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("id", lineLowId),
      );
    });

    it("evaluates solid clash, touch, containment, and clearance via iModel_solid_*", () => {
      const pairCheck = (idB: Id64String, clearance: number) => queryOne(
        `SELECT iModel_solid_intersects(a.Geometry, b.Geometry)       AS Intersects,
                iModel_solid_distance(a.Geometry, b.Geometry)         AS Distance,
                iModel_solid_dwithin(a.Geometry, b.Geometry, :clear)  AS DWithin
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.ElementGeometry(:b) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", solidBoxAId).bindId("b", idB).bindDouble("clear", clearance),
      );

      // Overlapping boxes
      const overlap = pairCheck(solidBoxOverlapId, 0);
      assert.equal(overlap.Intersects, 1);
      assert.approximately(overlap.Distance, 0, 1e-6);
      assert.equal(overlap.DWithin, 1);

      // Face-touching boxes at x = 2
      const touch = pairCheck(solidBoxTouchId, 0);
      assert.equal(touch.Intersects, 1);
      assert.approximately(touch.Distance, 0, 1e-6);
      assert.equal(touch.DWithin, 1);

      // Strict containment: inner box [0.5..1.5]^3 inside [0..2]^3 has occupied distance = 0
      const contained = pairCheck(solidBoxContainedId, 0);
      assert.equal(contained.Intersects, 1);
      assert.approximately(contained.Distance, 0, 1e-6);
      assert.equal(contained.DWithin, 1);

      // Separated by 1.5 m along X
      const gapPass = pairCheck(solidBoxGapId, 1.5);
      assert.equal(gapPass.Intersects, 0);
      assert.approximately(gapPass.Distance, 1.5, 1e-6);
      assert.equal(gapPass.DWithin, 1);

      const gapFail = pairCheck(solidBoxGapId, 1.4);
      assert.equal(gapFail.DWithin, 0);

      // Curved SolidPrimitive (cylinder) refuses silent faceting in iModel_solid_distance;
      // succeeds once explicitly tessellated with iModel_tessellate(geom, chordTolerance).
      expectQueryError(
        `SELECT iModel_solid_distance(a.Geometry, b.Geometry)
         FROM GeomVLib.ElementGeometry(:cyl) a,
              GeomVLib.ElementGeometry(:box) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("cyl", solidCylinderId).bindId("box", solidBoxAId),
        /iModel_tessellate/i,
      );
      // Cylinder centered at x=20 with radius 1 -> x in [19, 21]; solidBoxA ends at x=2 -> exact gap = 17
      const tessGap = queryOne(
        `SELECT iModel_solid_distance(iModel_tessellate(a.Geometry, 0.01), b.Geometry) AS Dist
         FROM GeomVLib.ElementGeometry(:cyl) a,
              GeomVLib.ElementGeometry(:box) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("cyl", solidCylinderId).bindId("box", solidBoxAId),
      );
      assert.approximately(tessGap.Dist, 17.0, 0.02);
    });

    it("runs correlated spatial-index clash join (BBox broad-phase + exact solid distance)", () => {
      const rows = queryRows(
        `SELECT PipeId, SteelId, Gap
         FROM (
           SELECT a.ECInstanceId AS PipeId,
                  b.ECInstanceId AS SteelId,
                  iModel_solid_distance(ga.Geometry, gb.Geometry) AS Gap
           FROM BisCore.PhysicalElement a,
                GeomVLib.ElementGeometry(a.ECInstanceId) ga,
                GeomVLib.Candidates3d(ga.BBox, :clearance) c,
                BisCore.PhysicalElement b,
                GeomVLib.ElementGeometry(b.ECInstanceId) gb
           WHERE a.ECInstanceId = :pipeId
             AND c.ModelId = :modelAId
             AND b.ECInstanceId = c.ElementId
             AND b.Category.Id = :steelCat
         )
         WHERE Gap <= :clearance
         ORDER BY Gap, SteelId
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder()
          .bindId("pipeId", solidBoxAId)
          .bindId("modelAId", modelAId)
          .bindId("steelCat", catSteelId)
          .bindDouble("clearance", 1.5),
      );

      assert.equal(rows.length, 4);
      const bySteel = new Map<Id64String, number>(rows.map((r) => [r.SteelId as Id64String, r.Gap as number]));
      assert.approximately(requireDefined(bySteel.get(solidBoxOverlapId), "solidBoxOverlapId"), 0, 1e-6);
      assert.approximately(requireDefined(bySteel.get(solidBoxTouchId), "solidBoxTouchId"), 0, 1e-6);
      assert.approximately(requireDefined(bySteel.get(solidBoxContainedId), "solidBoxContainedId"), 0, 1e-6);
      assert.approximately(requireDefined(bySteel.get(solidBoxGapId), "solidBoxGapId"), 1.5, 1e-6);
      // ModelB box was excluded by c.ModelId pushdown
      assert.isFalse(bySteel.has(modelBBoxId));
    });
  });

  describe("Broad-phase Candidates3d / Candidates2d, R-tree matchers, and Nearest3d", () => {
    it("accepts bound Range3d and framed geometry in Candidates3d and pushes down ModelId", () => {
      const searchRange = Range3d.createXYZXYZ(-0.5, -0.5, -0.5, 2.5, 2.5, 2.5);
      const allHits = queryRows(
        `SELECT ElementId, ModelId, InSpatialIndex
         FROM GeomVLib.Candidates3d(:bbox, 0)
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindRange3d("bbox", searchRange),
      );
      const allIds = new Set(allHits.map((r) => r.ElementId as Id64String));
      assert.isTrue(allIds.has(solidBoxAId));
      assert.isTrue(allIds.has(modelBBoxId));

      // ModelId pushdown restricts candidates strictly to modelB
      const modelBHits = queryRows(
        `SELECT ElementId, ModelId
         FROM GeomVLib.Candidates3d(:bbox, 0)
         WHERE ModelId = :modelBId
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindRange3d("bbox", searchRange).bindId("modelBId", modelBId),
      );
      assert.deepEqual(modelBHits.map((r) => r.ElementId), [modelBBoxId]);

      // Negative distance rejected
      expectQueryError(
        `SELECT ElementId FROM GeomVLib.Candidates3d(:bbox, -1) ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindRange3d("bbox", searchRange),
      );
    });

    it("ignores Z separation in Candidates2d and iModel_spatial_overlap_aabb_xy", () => {
      // lineLow is at z=0, lineHigh crosses in XY at z=5
      const hits3d = queryRows(
        `SELECT c.ElementId
         FROM GeomVLib.ElementGeometry(:lowId) a,
              GeomVLib.Candidates3d(a.BBox, 0.5) c
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("lowId", lineLowId),
      );
      assert.isFalse(hits3d.some((r) => r.ElementId === lineHighId));

      const hits2d = queryRows(
        `SELECT c.ElementId
         FROM GeomVLib.ElementGeometry(:lowId) a,
              GeomVLib.Candidates2d(a.BBox, 0) c
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("lowId", lineLowId),
      );
      assert.isTrue(hits2d.some((r) => r.ElementId === lineHighId));

      // Direct BisCore.SpatialIndex MATCH iModel_spatial_overlap_aabb_xy
      const lowBox = Range3d.createXYZXYZ(100, 4, 0, 110, 6, 0);
      const rtreeXy = queryRows(
        `SELECT rt.ECInstanceId AS ElementId
         FROM BisCore.SpatialIndex rt
         WHERE rt.ECInstanceId MATCH iModel_spatial_overlap_aabb_xy(:bbox)
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindRange3d("bbox", lowBox),
      );
      const xyIds = new Set(rtreeXy.map((r) => r.ElementId as Id64String));
      assert.isTrue(xyIds.has(lineLowId));
      assert.isTrue(xyIds.has(lineHighId));
    });

    it("returns exact global nearest-k via Nearest3d with pre-limit filters and deterministic tie-breaking", () => {
      // Query restricted to modelB, excluding seed:
      // nearestOtherModelId (dist=1, in modelA) must be excluded BEFORE k=2;
      // nearestTie1Id and nearestTie2Id (both dist=5) must appear in ascending ElementId order.
      const rows = queryRows(
        `SELECT n.ElementId, n.ModelId, n.Distance
         FROM GeomVLib.ElementGeometry(:seedId) t,
              GeomVLib.Nearest3d(t.Geometry, 2, :seedId, :modelBId) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("seedId", nearestSeedId).bindId("modelBId", modelBId),
      );

      assert.equal(rows.length, 2);
      assert.approximately(rows[0].Distance, 5.0, 1e-6);
      assert.approximately(rows[1].Distance, 5.0, 1e-6);
      const expectedOrdered = [nearestTie1Id, nearestTie2Id].sort((a, b) => Number(BigInt(a) - BigInt(b)));
      assert.deepEqual(rows.map((r) => r.ElementId), expectedOrdered);
      assert.isFalse(rows.some((r) => r.ElementId === nearestOtherModelId || r.ElementId === nearestFarId));

      // Without model filter, nearestOtherModelId (dist=1) is #1
      const globalTop1 = queryOne(
        `SELECT n.ElementId, n.Distance
         FROM GeomVLib.ElementGeometry(:seedId) t,
              GeomVLib.Nearest3d(t.Geometry, 1, :seedId) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("seedId", nearestSeedId),
      );
      assert.equal(globalTop1.ElementId, nearestOtherModelId);
      assert.approximately(globalTop1.Distance, 1.0, 1e-6);

      // Nearest3d rejects unframed query geometry and 2D drawing frames
      expectQueryError(
        `SELECT ElementId FROM GeomVLib.Nearest3d(ST_GeomFromText('POINT Z (0 0 0)'), 1) ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
      expectQueryError(
        `SELECT n.ElementId
         FROM GeomVLib.ElementGeometry(:d1) t,
              GeomVLib.Nearest3d(t.Geometry, 1) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("d1", drawing1BoxAId),
      );
    });
  });

  describe("Coordinate frame isolation (spatial3d vs model2d vs unframed)", () => {
    it("isolates 2D drawings per model2d frame and rejects cross-frame or unframed-vs-framed comparisons", () => {
      // Same DrawingModel (drawingModel1) works seamlessly
      const sameSheet = queryOne(
        `SELECT a.FrameId AS FrameA,
                b.FrameId AS FrameB,
                a.CoordinateDimension AS Dim,
                ST_Intersects(a.Geometry, b.Geometry) AS Intersects,
                ST_Area(a.Geometry) AS AreaA
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.ElementGeometry(:b) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", drawing1BoxAId).bindId("b", drawing1BoxBId),
      );
      assert.equal(sameSheet.FrameA, sameSheet.FrameB);
      expect(sameSheet.FrameA as string).to.match(/^model2d:0x/);
      assert.equal(sameSheet.Dim, 2);
      assert.equal(sameSheet.Intersects, 1);
      assert.approximately(sameSheet.AreaA, 16.0, 1e-6);

      // Candidates2d inside drawingModel1 returns only drawingModel1 elements, not drawingModel2
      // (both from full a.Geometry and from framed cheap a.BBox)
      const sheet1Candidates = queryRows(
        `SELECT c.ElementId, c.ModelId, c.InSpatialIndex
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.Candidates2d(a.Geometry, 0) c
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", drawing1BoxAId),
      );
      assert.sameMembers(sheet1Candidates.map((r) => r.ElementId), [drawing1BoxAId, drawing1BoxBId]);
      assert.isFalse(sheet1Candidates.some((r) => r.ElementId === drawing2BoxId));
      assert.equal(sheet1Candidates[0].InSpatialIndex, 0);

      const sheet1BboxCandidates = queryRows(
        `SELECT c.ElementId, c.ModelId, c.InSpatialIndex
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.Candidates2d(a.BBox, 0) c
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", drawing1BoxAId),
      );
      assert.sameMembers(sheet1BboxCandidates.map((r) => r.ElementId), [drawing1BoxAId, drawing1BoxBId]);
      assert.isFalse(sheet1BboxCandidates.some((r) => r.ElementId === drawing2BoxId));
      assert.equal(sheet1BboxCandidates[0].InSpatialIndex, 0);

      // Candidates3d rejects a 2D drawing frame (both Geometry and framed BBox)
      expectQueryError(
        `SELECT c.ElementId
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.Candidates3d(a.Geometry, 0) c
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", drawing1BoxAId),
        /Candidates2d/i,
      );
      expectQueryError(
        `SELECT c.ElementId
         FROM GeomVLib.ElementGeometry(:a) a,
              GeomVLib.Candidates3d(a.BBox, 0) c
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("a", drawing1BoxAId),
        /Candidates2d/i,
      );

      // Comparing two different DrawingModels must error
      expectQueryError(
        `SELECT ST_Intersects(a.Geometry, b.Geometry)
         FROM GeomVLib.ElementGeometry(:d1) a,
              GeomVLib.ElementGeometry(:d2) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("d1", drawing1BoxAId).bindId("d2", drawing2BoxId),
        /frame/i,
      );

      // Comparing DrawingModel (model2d) vs spatial3d must error
      expectQueryError(
        `SELECT ST_Intersects(a.Geometry, b.Geometry)
         FROM GeomVLib.ElementGeometry(:d1) a,
              GeomVLib.ElementGeometry(:s3d) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("d1", drawing1BoxAId).bindId("s3d", polygonWithHoleId),
        /frame/i,
      );

      // Comparing unframed OGC literal against framed element without iModel_in_frame must error
      expectQueryError(
        `SELECT ST_Intersects(g.Geometry, ST_GeomFromText('POINT(1 1)'))
         FROM GeomVLib.ElementGeometry(:d1) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("d1", drawing1BoxAId),
        /iModel_in_frame/i,
      );

      // Associating with iModel_in_frame resolves it cleanly
      const framed = queryOne(
        `SELECT ST_Contains(g.Geometry, iModel_in_frame(ST_GeomFromText('POINT(2 2)'), g.FrameId)) AS Hit
         FROM GeomVLib.ElementGeometry(:d1) g
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("d1", drawing1BoxAId),
      );
      assert.equal(framed.Hit, 1);
    });
  });

  describe("Mixed-geometry Nearest3d, State Plane precision, predicates, and primary-conn errors", () => {
    it("propagates SQLite step errors through createQueryReader({ usePrimaryConn: true })", async () => {
      const reader = iModel.createQueryReader(
        `SELECT ST_GeomFromText('NOT_VALID_WKT') FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        undefined,
        { usePrimaryConn: true },
      );
      let caught: Error | undefined;
      try {
        await reader.toArray();
      } catch (err) {
        caught = err as Error;
      }
      assert.isDefined(caught, "Expected step error on usePrimaryConn: true");
      expect(caught!.message).to.match(/WKT|expected|token|geometry/i);
    });

    it("distinguishes partial overlap, containment, and clearance on workers and the primary connection", async () => {
      const sql = `SELECT iModel_3d_contains(a.Geometry,b.Geometry) AS Enclosed,
                          iModel_3d_within(b.Geometry,a.Geometry) AS InsideA,
                          iModel_3d_penetration_depth(a.Geometry,b.Geometry) AS Depth,
                          ST_3DLength(iModel_3d_closest_points(a.Geometry,b.Geometry)) AS Gap
                   FROM GeomVLib.ElementGeometry(:a) a, GeomVLib.ElementGeometry(:b) b
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      for (const [id, enclosed, depth, gap] of [
        [solidBoxContainedId, 1, 1.5, 0], [solidBoxOverlapId, 0, 1, 0],
        [solidBoxTouchId, 0, 0, 0], [solidBoxGapId, 0, 0, 1.5],
      ] as const) {
        const params = new QueryBinder().bindId("a", solidBoxAId).bindId("b", id);
        const primary = queryOne(sql, params);
        assert.equal(primary.Enclosed, enclosed);
        assert.equal(primary.InsideA, enclosed);
        assert.approximately(primary.Depth, depth, 1e-9);
        assert.approximately(primary.Gap, gap, 1e-9);
        const rows = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
        assert.deepEqual(rows, [primary]);
      }
      expectQueryError(sql, new QueryBinder().bindId("a", solidBoxAId).bindId("b", solidCylinderId));
    });

    it("supports explicit 5th chordTolerance in GeomVLib.Nearest3d over mixed solids/curves while keeping 4-arg strict", () => {
      // 4-arg Nearest3d still rejects solids strictly
      expectQueryError(
        `SELECT n.ElementId
         FROM GeomVLib.ElementGeometry(:boxId) t,
              GeomVLib.Nearest3d(t.Geometry, 2, :boxId, :modelAId) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("boxId", solidBoxAId).bindId("modelAId", modelAId),
      );

      // 5-arg Nearest3d with explicit chordTolerance works on solids/cylinders/curves in modelA
      const mixed = queryRows(
        `SELECT n.ElementId, n.Distance
         FROM GeomVLib.ElementGeometry(:boxId) t,
              GeomVLib.Nearest3d(t.Geometry, 4, :boxId, :modelAId, 0.01) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("boxId", solidBoxAId).bindId("modelAId", modelAId),
      );
      assert.isAtLeast(mixed.length, 3);
      // solidBoxA [0..2]^3 overlaps solidBoxOverlap, touches solidBoxTouch, and contains solidBoxContained -> distance 0
      assert.approximately(mixed[0].Distance, 0.0, 1e-6);

      // Invalid chordTolerance fails cleanly
      expectQueryError(
        `SELECT n.ElementId
         FROM GeomVLib.ElementGeometry(:boxId) t,
              GeomVLib.Nearest3d(t.Geometry, 1, :boxId, :modelAId, -0.1) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("boxId", solidBoxAId).bindId("modelAId", modelAId),
      );
    });

    it("preserves closed-solid tessellation and hole-preserving footprint at State Plane coordinates", () => {
      const spX = 1.25e6;
      const spY = 4.75e6;
      let spModelId: Id64String = "";
      let spHollowId: Id64String = "";
      let spNeighborId: Id64String = "";
      let spOverlapId: Id64String = "";
      let spSliverMeshId: Id64String = "";

      withEditTxn(iModel, "Insert State Plane hollow extrusion", (txn) => {
        spModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "StatePlaneModel");
        const outer = Loop.createPolygon([
          Point3d.create(spX, spY, 0),
          Point3d.create(spX + 10, spY, 0),
          Point3d.create(spX + 10, spY + 10, 0),
          Point3d.create(spX, spY + 10, 0),
          Point3d.create(spX, spY, 0),
        ]);
        // List CW inner hole first to exercise cap-orientation repair during tessellation.
        const holeCw = Loop.createPolygon([
          Point3d.create(spX + 3, spY + 3, 0),
          Point3d.create(spX + 3, spY + 7, 0),
          Point3d.create(spX + 7, spY + 7, 0),
          Point3d.create(spX + 7, spY + 3, 0),
          Point3d.create(spX + 3, spY + 3, 0),
        ]);
        const sweep = requireDefined(LinearSweep.create(ParityRegion.create(holeCw, outer), Vector3d.create(0, 0, 5), true), "StatePlaneSweep");
        const neighbor = requireDefined(Box.createRange(Range3d.createXYZXYZ(spX + 12, spY, 0, spX + 14, spY + 10, 5), true), "StatePlaneNeighbor");
        const overlapSlab = requireDefined(Box.createRange(Range3d.createXYZXYZ(spX + 5, spY, 1, spX + 12, spY + 10, 4), true), "StatePlaneOverlap");
        const sliverBuilder = PolyfaceBuilder.create();
        sliverBuilder.addPolygon([
          Point3d.create(spX, spY, 0),
          Point3d.create(spX + 1, spY + 1e-10, 0),
          Point3d.create(spX + 1, spY + 1e-10, 1),
          Point3d.create(spX, spY, 1),
        ]);
        sliverBuilder.addPolygon([
          Point3d.create(spX + 5, spY + 5, 2),
          Point3d.create(spX + 7, spY + 5, 2),
          Point3d.create(spX + 7, spY + 7, 2),
          Point3d.create(spX + 5, spY + 7, 2),
        ]);
        spHollowId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: spModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(sweep),
        } as PhysicalElementProps);
        spNeighborId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: spModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(neighbor),
        } as PhysicalElementProps);
        spOverlapId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: spModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(sweep, overlapSlab),
        } as PhysicalElementProps);
        spSliverMeshId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: spModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(sliverBuilder.claimPolyface()),
        } as PhysicalElementProps);
      });

      const res = queryOne(
        `SELECT iModel_is_solid(iModel_tessellate(a.Geometry, 0.01)) AS TessSolid,
                iModel_volume(iModel_tessellate(a.Geometry, 0.01)) AS TessVol,
                iModel_solid_distance(iModel_tessellate(a.Geometry, 0.01), b.Geometry) AS Dist,
                ST_Area(iModel_footprint(a.Geometry)) AS FootprintArea,
                ST_Area(iModel_footprint(c.Geometry)) AS OverlapArea,
                ST_Area(iModel_footprint(s.Geometry)) AS SliverArea
         FROM GeomVLib.ElementGeometry(:aId) a,
              GeomVLib.ElementGeometry(:bId) b,
              GeomVLib.ElementGeometry(:cId) c,
              GeomVLib.ElementGeometry(:sId) s
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder()
          .bindId("aId", spHollowId)
          .bindId("bId", spNeighborId)
          .bindId("cId", spOverlapId)
          .bindId("sId", spSliverMeshId),
      );
      assert.equal(res.TessSolid, 1);
      assert.approximately(res.TessVol, 420.0, 1e-4);
      assert.approximately(res.Dist, 2.0, 1e-6);
      assert.approximately(res.FootprintArea, 84.0, 1e-6);
      assert.approximately(res.OverlapArea, 112.0, 1e-6);
      assert.approximately(res.SliverArea, 4.0, 1e-6);
    });

    it("exposes iModel_is_ogc, iModel_entry_count, and iModel_can_footprint predicates", () => {
      const res = queryOne(
        `SELECT iModel_is_ogc(p.Geometry) AS PolyIsOgc,
                iModel_entry_count(p.Geometry) AS PolyCount,
                iModel_can_footprint(p.Geometry) AS PolyCanFp,
                iModel_is_ogc(b.Geometry) AS BoxIsOgc,
                iModel_entry_count(b.Geometry) AS BoxCount,
                iModel_can_footprint(b.Geometry) AS BoxCanFp,
                iModel_is_ogc(m.Geometry) AS MultiIsOgc,
                iModel_entry_count(m.Geometry) AS MultiCount,
                iModel_can_footprint(m.Geometry) AS MultiCanFp,
                iModel_is_ogc(l.Geometry) AS LineIsOgc,
                iModel_can_footprint(l.Geometry) AS LineCanFp
         FROM GeomVLib.ElementGeometry(:polyId) p,
              GeomVLib.ElementGeometry(:boxId) b,
              GeomVLib.ElementGeometry(:multiId) m,
              GeomVLib.ElementGeometry(:lineId) l
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder()
          .bindId("polyId", polygonWithHoleId)
          .bindId("boxId", solidBoxAId)
          .bindId("multiId", multiSolidId)
          .bindId("lineId", lineLowId),
      );
      assert.equal(res.PolyIsOgc, 1);
      assert.equal(res.PolyCount, 1);
      assert.equal(res.PolyCanFp, 1);
      assert.equal(res.BoxIsOgc, 0);
      assert.equal(res.BoxCount, 1);
      assert.equal(res.BoxCanFp, 1);
      assert.equal(res.MultiIsOgc, 0);
      assert.equal(res.MultiCount, 2);
      assert.equal(res.MultiCanFp, 1);
      assert.equal(res.LineIsOgc, 1);
      assert.equal(res.LineCanFp, 0);
    });

    it("prunes distant GeometryPart instances by part BBox in 5-arg Nearest3d without losing nearby parts", () => {
      let pruneModelId: Id64String = "";
      let queryBoxId: Id64String = "";
      let midBoxId: Id64String = "";
      let farOnlyPartHostId: Id64String = "";
      let nearAndFarPartHostId: Id64String = "";

      withEditTxn(iModel, "Insert multi-part Nearest3d pruning fixtures", (txn) => {
        pruneModelId = PhysicalModel.insert(txn, IModel.rootSubjectId, "PartPruneModel");
        const unitBox = requireDefined(Box.createRange(Range3d.createXYZXYZ(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5), true), "UnitBox");
        const mkPart = (name: string) => txn.insertElement({
          classFullName: GeometryPart.classFullName,
          model: IModel.dictionaryId,
          code: GeometryPart.createCode(iModel, IModel.dictionaryId, name),
          geom: geomOf(unitBox),
        } as GeometryPartProps);

        const farLeftPartId = mkPart("PruneFarLeft");
        const farRightPartId = mkPart("PruneFarRight");
        const closePartId = mkPart("PruneClose");

        queryBoxId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: pruneModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(-1, -1, -1, 1, 1, 1), true), "QueryBox")),
        } as PhysicalElementProps);

        midBoxId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: pruneModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(requireDefined(Box.createRange(Range3d.createXYZXYZ(3, -1, -1, 5, 1, 1), true), "MidBox")),
        } as PhysicalElementProps);

        // Wide-spanning element [-100..+100] with only far parts -> BBox overlaps query (lb=0), true dist = 98.5.
        const farHostBuilder = new GeometryStreamBuilder();
        farHostBuilder.appendGeometryPart3d(farLeftPartId, Point3d.create(-100, 0, 0));
        farHostBuilder.appendGeometryPart3d(farRightPartId, Point3d.create(100, 0, 0));
        farOnlyPartHostId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: pruneModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: farHostBuilder.geometryStream,
        } as PhysicalElementProps);

        // Wide-spanning element [-200..+200] with one close part at x=2 ([1.5..2.5]) -> true dist = 0.5.
        const mixedHostBuilder = new GeometryStreamBuilder();
        mixedHostBuilder.appendGeometryPart3d(farLeftPartId, Point3d.create(-200, 0, 0));
        mixedHostBuilder.appendGeometryPart3d(closePartId, Point3d.create(2, 0, 0));
        mixedHostBuilder.appendGeometryPart3d(farRightPartId, Point3d.create(200, 0, 0));
        nearAndFarPartHostId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: pruneModelId,
          category: catSteelId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: mixedHostBuilder.geometryStream,
        } as PhysicalElementProps);
      });

      const hits = queryRows(
        `SELECT n.ElementId, n.Distance
         FROM GeomVLib.ElementGeometry(:qId) t,
              GeomVLib.Nearest3d(t.Geometry, 2, :qId, :mId, 0.01) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("qId", queryBoxId).bindId("mId", pruneModelId),
      );

      assert.equal(hits.length, 2);
      assert.equal(hits[0].ElementId, nearAndFarPartHostId);
      assert.approximately(hits[0].Distance, 0.5, 1e-6);
      assert.equal(hits[1].ElementId, midBoxId);
      assert.approximately(hits[1].Distance, 2.0, 1e-6);
      assert.isFalse(hits.some((r) => r.ElementId === farOnlyPartHostId));
    });

    it("supports 2-arg iModel_is_solid modes, linear UnionRegion/BagOfCurves OGC, State Plane ST_Contains, and GeometryEntries pushdown", () => {
      let unionElemId: Id64String = "";
      let bagElemId: Id64String = "";

      withEditTxn(iModel, "Insert linear UnionRegion and BagOfCurves fixtures", (txn) => {
        const loop1 = Loop.createPolygon([
          Point3d.create(0, 0, 0), Point3d.create(2, 0, 0), Point3d.create(2, 3, 0), Point3d.create(0, 3, 0), Point3d.create(0, 0, 0),
        ]);
        const loop2 = Loop.createPolygon([
          Point3d.create(5, 0, 0), Point3d.create(7, 0, 0), Point3d.create(7, 4, 0), Point3d.create(5, 4, 0), Point3d.create(5, 0, 0),
        ]);
        const unionReg = UnionRegion.create(loop1, loop2);

        const bag = BagOfCurves.create(
          LineSegment3d.create(Point3d.create(0, 0, 0), Point3d.create(3, 4, 0)),
          Loop.createPolygon([
            Point3d.create(10, 0, 0), Point3d.create(12, 0, 0), Point3d.create(12, 2, 0), Point3d.create(10, 2, 0), Point3d.create(10, 0, 0),
          ]),
        );

        unionElemId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: modelAId,
          category: catCivilId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(unionReg),
        } as PhysicalElementProps);

        bagElemId = txn.insertElement({
          classFullName: PhysicalObject.classFullName,
          model: modelAId,
          category: catCivilId,
          code: Code.createEmpty(),
          placement: { origin: Point3d.createZero(), angles: YawPitchRollAngles.createDegrees(0, 0, 0) },
          geom: geomOf(bag),
        } as PhysicalElementProps);
      });

      const solidModes = queryOne(
        `SELECT iModel_is_solid(bx.Geometry, 'any') AS BoxAny,
                iModel_is_solid(bx.Geometry, 'exact') AS BoxExact,
                iModel_is_solid(bx.Geometry, 'volume') AS BoxVolume,
                iModel_is_solid(cy.Geometry, 'any') AS CylAny,
                iModel_is_solid(cy.Geometry, 'exact') AS CylExact,
                iModel_is_solid(cy.Geometry, 'volume') AS CylVolume,
                iModel_is_solid(ms.Geometry, 'any') AS MultiAny,
                iModel_is_solid(ms.Geometry, 'exact') AS MultiExact,
                iModel_is_solid(ms.Geometry, 'volume') AS MultiVolume
         FROM GeomVLib.ElementGeometry(:boxId) bx,
              GeomVLib.ElementGeometry(:cylId) cy,
              GeomVLib.ElementGeometry(:multiId) ms
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder()
          .bindId("boxId", solidBoxAId)
          .bindId("cylId", solidCylinderId)
          .bindId("multiId", multiSolidId),
      );
      assert.equal(solidModes.BoxAny, 1);
      assert.equal(solidModes.BoxExact, 1);
      assert.equal(solidModes.BoxVolume, 1);
      assert.equal(solidModes.CylAny, 1);
      assert.equal(solidModes.CylExact, 0);
      assert.equal(solidModes.CylVolume, 1);
      assert.equal(solidModes.MultiAny, 1);
      assert.equal(solidModes.MultiExact, 1);
      assert.equal(solidModes.MultiVolume, 0);

      const linearOgc = queryOne(
        `SELECT iModel_is_ogc(u.Geometry) AS UnionIsOgc,
                ST_GeometryType(u.Geometry) AS UnionType,
                ST_Area(u.Geometry) AS UnionArea,
                ST_Area(iModel_footprint(iModel_tessellate(u.Geometry, 0.05))) AS UnionTessArea,
                iModel_is_ogc(b.Geometry) AS BagIsOgc,
                ST_GeometryType(b.Geometry) AS BagType,
                ST_Area(b.Geometry) AS BagArea,
                ST_Length(b.Geometry) AS BagLen
         FROM GeomVLib.ElementGeometry(:uId) u,
              GeomVLib.ElementGeometry(:bId) b
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("uId", unionElemId).bindId("bId", bagElemId),
      );
      assert.equal(linearOgc.UnionIsOgc, 1);
      assert.equal(linearOgc.UnionType, "ST_MultiPolygon");
      assert.approximately(linearOgc.UnionArea, 14.0, 1e-9);
      assert.approximately(linearOgc.UnionTessArea, 14.0, 1e-6);
      assert.equal(linearOgc.BagIsOgc, 1);
      assert.equal(linearOgc.BagType, "ST_GeometryCollection");
      assert.approximately(linearOgc.BagArea, 4.0, 1e-9);
      assert.approximately(linearOgc.BagLen, 5.0, 1e-9);

      const statePlane = queryOne(
        `SELECT ST_Contains(
                  ST_GeomFromText('POLYGON ((2500000 5500000, 2500100 5500000, 2500100 5500100, 2500000 5500100, 2500000 5500000))'),
                  ST_GeomFromText('POLYGON ((2500010 5500010, 2500090 5500010, 2500090 5500090, 2500010 5500090, 2500010 5500010))')
                ) AS InsideContains,
                ST_Contains(
                  ST_GeomFromText('POLYGON ((2500000 5500000, 2500100 5500000, 2500100 5500100, 2500000 5500100, 2500000 5500000))'),
                  ST_GeomFromText('POLYGON ((2500090 5500010, 2500110 5500010, 2500110 5500090, 2500090 5500090, 2500090 5500010))')
                ) AS SpillOverContains
         FROM BisCore.Subject LIMIT 1
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
      assert.equal(statePlane.InsideContains, 1);
      assert.equal(statePlane.SpillOverContains, 0);

      const pushedRows = queryRows(
        `SELECT p.EntryPath, p.SubCategoryId
         FROM GeomVLib.GeometryEntries(:hostId) p
         WHERE p.SubCategoryId = :subCatId
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("hostId", partHostId).bindId("subCatId", partTrimSubCategoryId),
      );
      assert.isAtLeast(pushedRows.length, 1);
      for (const row of pushedRows) {
        assert.equal(row.SubCategoryId, partTrimSubCategoryId);
      }
    });
  });

  describe("P1 spatial analytics: ST_Centroid, Nearest2d, pre-limit filters, RayHits, and Corridor", () => {
    it("computes 2D/3D ST_Centroid on OGC geometries and footprints on primary and worker connections", async () => {
      const sql = `SELECT ST_AsText(ST_Centroid(g.Geometry)) AS HolePolyCenter,
                          ST_AsText(ST_Centroid(iModel_footprint(b.Geometry))) AS FootprintCenter,
                          ST_AsText(ST_Centroid(ST_GeomFromText('LINESTRING Z (0 0 0, 10 0 4)'))) AS Line3dCenter,
                          ST_IsEmpty(ST_Centroid(ST_GeomFromText('POLYGON EMPTY'))) AS EmptyCenter
                   FROM GeomVLib.ElementGeometry(:polyId) g,
                        GeomVLib.ElementGeometry(:boxId) b
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const params = new QueryBinder().bindId("polyId", polygonWithHoleId).bindId("boxId", solidBoxAId);
      const primary = queryOne(sql, params);
      assert.equal(primary.HolePolyCenter, "POINT(165 5)");
      assert.equal(primary.FootprintCenter, "POINT(1 1)");
      assert.equal(primary.Line3dCenter, "POINT(5 0)");
      assert.equal(primary.EmptyCenter, 1);

      const workerRows = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(workerRows, [primary]);

      // Non-OGC native solid without iModel_footprint/iModel_to_ogc must fail strictly
      expectQueryError(
        `SELECT ST_Centroid(g.Geometry) FROM GeomVLib.ElementGeometry(:boxId) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("boxId", solidBoxAId),
      );
    });

    it("supports Nearest2d in spatial3d and model2d frames plus pre-limit categoryId and classFilter", async () => {
      // Nearest2d in spatial3d ignores Z separation: lineLow (z=0) and lineHigh (z=5) cross in XY -> distance 0
      const xySql = `SELECT n.ElementId, n.Distance
                     FROM GeomVLib.ElementGeometry(:lowId) t,
                          GeomVLib.Nearest2d(t.Geometry, 2, :lowId, :modelAId, 0.05) n
                     ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const xyParams = new QueryBinder().bindId("lowId", lineLowId).bindId("modelAId", modelAId);
      const xyPrimary = queryRows(xySql, xyParams);
      assert.isAtLeast(xyPrimary.length, 1);
      assert.equal(xyPrimary[0].ElementId, lineHighId);
      assert.approximately(xyPrimary[0].Distance, 0.0, 1e-6);

      const xyWorker = await iModel.createQueryReader(xySql, xyParams, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(xyWorker, xyPrimary);

      // Nearest2d in model2d: searches only that drawing model
      const d2Rows = queryRows(
        `SELECT n.ElementId, n.ModelId, n.Distance
         FROM GeomVLib.ElementGeometry(:d1a) t,
              GeomVLib.Nearest2d(t.Geometry, 2, :d1a) n
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("d1a", drawing1BoxAId),
      );
      assert.equal(d2Rows.length, 1);
      assert.equal(d2Rows[0].ElementId, drawing1BoxBId);
      assert.equal(d2Rows[0].ModelId, drawingModel1Id);
      assert.approximately(d2Rows[0].Distance, 0.0, 1e-6);

      // Pre-limit categoryId + classFilter on Nearest3d: restricts to catPipingId before ranking k=1
      const filteredSql = `SELECT n.ElementId, n.Distance
                           FROM GeomVLib.Nearest3d(
                                  iModel_in_frame(ST_GeomFromText('POINT Z (1 1 1)'), 'spatial3d'),
                                  1, NULL, :modelAId, 0.05, :catPiping, 'BisCore:PhysicalElement'
                                ) n
                           ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const filteredParams = new QueryBinder().bindId("modelAId", modelAId).bindId("catPiping", catPipingId);
      const filtered = queryRows(filteredSql, filteredParams);
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].ElementId, solidBoxAId);
      assert.approximately(filtered[0].Distance, 0.0, 1e-6);

      const filteredWorker = await iModel.createQueryReader(filteredSql, filteredParams, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(filteredWorker, filtered);

      // Unknown classFilter fails cleanly
      expectQueryError(
        `SELECT ElementId
         FROM GeomVLib.Nearest3d(
           iModel_in_frame(ST_GeomFromText('POINT Z (1 1 1)'), 'spatial3d'),
           1, NULL, NULL, 0.05, NULL, 'BisCore:DoesNotExistClass'
         )
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
    });

    it("casts 3D rays via GeomVLib.RayHits with ordered hits, HitPoint, maxHits, and pre-filters", async () => {
      // Ray from (-5, 1, 1) to (10, 1, 1) hits solidBoxA [0..2]^3 at x=0 (dist=5),
      // solidBoxOverlap [1..3]^3 at x=1 (dist=6), solidBoxTouch [2..4]^3 at x=2 (dist=7),
      // solidBoxGap [3.5..4.5] at x=3.5 (dist=8.5).
      const sql = `SELECT ElementId, ModelId, Distance, Fraction,
                          ST_3DDistance(HitPoint, iModel_in_frame(ST_GeomFromText('POINT Z (0 1 1)'), 'spatial3d')) AS HitErr
                   FROM GeomVLib.RayHits(
                          iModel_in_frame(ST_GeomFromText('LINESTRING Z (-5 1 1, 10 1 1)'), 'spatial3d'),
                          0.05, 10, NULL, :modelAId
                        )
                   ORDER BY Distance, ElementId
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const params = new QueryBinder().bindId("modelAId", modelAId);
      const hits = queryRows(sql, params);
      assert.isAtLeast(hits.length, 4);
      assert.equal(hits[0].ElementId, solidBoxAId);
      assert.approximately(hits[0].Distance, 5.0, 1e-6);
      assert.approximately(hits[0].Fraction, 5.0 / 15.0, 1e-6);
      assert.approximately(hits[0].HitErr, 0.0, 1e-9);

      const workerHits = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(workerHits, hits);

      // maxHits = 1 stops at the closest hit (x=0, dist=5) and categoryId restricts to catSteelId
      const firstSteel = queryRows(
        `SELECT ElementId, Distance
         FROM GeomVLib.RayHits(
                iModel_in_frame(ST_GeomFromText('LINESTRING Z (-5 1 1, 10 1 1)'), 'spatial3d'),
                0.05, 1, NULL, :modelAId, :catSteel, 'BisCore:PhysicalElement'
              )
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("modelAId", modelAId).bindId("catSteel", catSteelId),
      );
      assert.equal(firstSteel.length, 1);
      assert.equal(firstSteel[0].ElementId, solidBoxContainedId);
      assert.approximately(firstSteel[0].Distance, 5.5, 1e-6);
    });

    it("queries cylindrical corridors along 3D paths via GeomVLib.Corridor with stationing and pre-filters", async () => {
      // Corridor along Y=1, Z=1 from X=0 to X=10 with radius 0.25 captures boxes around [0..4.5]
      const sql = `SELECT ElementId, ModelId, Station, Fraction, Distance
                   FROM GeomVLib.Corridor(
                          iModel_in_frame(ST_GeomFromText('LINESTRING Z (0 1 1, 10 1 1)'), 'spatial3d'),
                          0.25, 0.05, NULL, :modelAId
                        )
                   ORDER BY Station, Distance, ElementId
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const params = new QueryBinder().bindId("modelAId", modelAId);
      const hits = queryRows(sql, params);
      assert.isAtLeast(hits.length, 4);
      const byId = new Map<Id64String, any>(hits.map((h) => [h.ElementId as Id64String, h]));
      const gapHit = requireDefined(byId.get(solidBoxGapId), "solidBoxGapId");
      assert.approximately(gapHit.Distance, 0.0, 1e-6);
      assert.isAtLeast(gapHit.Station, 3.5 - 1e-6);
      assert.isAtMost(gapHit.Station, 4.5 + 1e-6);
      assert.approximately(gapHit.Fraction, gapHit.Station / 10.0, 1e-6);

      const workerHits = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(workerHits, hits);

      // excludeElementId + categoryId filter
      const steelOnly = queryRows(
        `SELECT ElementId
         FROM GeomVLib.Corridor(
                iModel_in_frame(ST_GeomFromText('LINESTRING Z (0 1 1, 10 1 1)'), 'spatial3d'),
                0.25, 0.05, :excludeId, :modelAId, :catSteel, 'BisCore:PhysicalElement'
              )
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("excludeId", solidBoxOverlapId).bindId("modelAId", modelAId).bindId("catSteel", catSteelId),
      );
      assert.isAtLeast(steelOnly.length, 3);
      assert.isFalse(steelOnly.some((r) => r.ElementId === solidBoxAId || r.ElementId === solidBoxOverlapId));
    });
  });

  describe("P2 spatial geometry: GeoJSON, ST_ConvexHull, linear referencing, 2D set ops, and ST_Buffer", () => {
    it("round-trips 2D/3D GeoJSON coordinates without reprojection on primary and workers", async () => {
      const sql = `SELECT ST_AsGeoJSON(ST_GeomFromText('POINT Z (1.25 2.5 3.75)')) AS Pt3dJson,
                          ST_SRID(ST_GeomFromGeoJSON('{"type":"Point","coordinates":[-73.9857,40.7484]}')) AS DefaultSrid,
                          ST_SRID(ST_GeomFromGeoJSON('{"type":"Point","coordinates":[10,20]}', 3857)) AS ExplicitSrid,
                          ST_AsText(ST_GeomFromGeoJSON(ST_AsGeoJSON(g.Geometry))) AS RoundTripPoly,
                          ST_Area(ST_GeomFromGeoJSON(ST_AsGeoJSON(g.Geometry))) AS RoundTripArea,
                          ST_AsGeoJSON(NULL) AS NullOut,
                          ST_GeomFromGeoJSON(NULL) AS NullIn
                   FROM GeomVLib.ElementGeometry(:polyId) g
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const params = new QueryBinder().bindId("polyId", polygonWithHoleId);
      const primary = queryOne(sql, params);
      assert.deepEqual(JSON.parse(primary.Pt3dJson), { type: "Point", coordinates: [1.25, 2.5, 3.75] });
      assert.equal(primary.DefaultSrid, 4326);
      assert.equal(primary.ExplicitSrid, 3857);
      assert.approximately(primary.RoundTripArea, 96.0, 1e-6);
      assert.isUndefined(primary.NullOut);
      assert.isUndefined(primary.NullIn);

      const workerRows = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(workerRows, [primary]);

      // Non-OGC native solid without iModel_footprint/iModel_to_ogc fails strictly, as does invalid GeoJSON
      expectQueryError(
        `SELECT ST_AsGeoJSON(g.Geometry) FROM GeomVLib.ElementGeometry(:boxId) g ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
        new QueryBinder().bindId("boxId", solidBoxAId),
      );
      expectQueryError(
        `SELECT ST_GeomFromGeoJSON('{"type":"Feature","geometry":null}') FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
    });

    it("computes 2D ST_ConvexHull and linear referencing (ST_LineLocatePoint / ST_LineInterpolatePoint)", async () => {
      const sql = `SELECT ST_Area(ST_ConvexHull(ST_GeomFromText('POLYGON((0 0, 4 0, 4 1, 1 1, 1 4, 0 4, 0 0))'))) AS LShapeHullArea,
                          ST_GeometryType(ST_ConvexHull(ST_GeomFromText('MULTIPOINT((0 0),(2 0),(4 0))'))) AS CollinearType,
                          ST_IsEmpty(ST_ConvexHull(ST_GeomFromText('POLYGON EMPTY'))) AS EmptyHull,
                          ST_SRID(ST_ConvexHull(ST_GeomFromText('MULTIPOINT((0 0),(1 0),(0 1))', 3857))) AS HullSrid,
                          ST_LineLocatePoint(l.Geometry, iModel_in_frame(ST_GeomFromText('POINT(122 5)'), 'spatial3d')) AS MidFrac,
                          ST_LineLocatePoint(
                            ST_GeomFromText('LINESTRING(0 0, 10 0, 10 10)'),
                            ST_GeomFromText('POINT(10 5)')
                          ) AS BendFrac,
                          ST_AsText(ST_LineInterpolatePoint(l.Geometry, 0.5)) AS MidPt3d
                   FROM GeomVLib.ElementGeometry(:lineId) l
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const params = new QueryBinder().bindId("lineId", slopedLineId);
      const primary = queryOne(sql, params);
      assert.approximately(primary.LShapeHullArea, 11.5, 1e-9);
      assert.equal(primary.CollinearType, "ST_LineString");
      assert.equal(primary.EmptyHull, 1);
      assert.equal(primary.HullSrid, 3857);
      assert.approximately(primary.MidFrac, 0.5, 1e-9);
      assert.approximately(primary.BendFrac, 0.75, 1e-9);
      assert.equal(primary.MidPt3d, "POINT Z (122 0 1.5)");

      const workerRows = await iModel.createQueryReader(sql, params, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(workerRows, [primary]);

      // Out-of-range fraction and MultiLineString inputs reject cleanly
      expectQueryError(
        `SELECT ST_LineInterpolatePoint(ST_GeomFromText('LINESTRING(0 0, 10 0)'), 1.5) FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
      expectQueryError(
        `SELECT ST_LineLocatePoint(ST_GeomFromText('MULTILINESTRING((0 0, 1 0),(2 0, 3 0))'), ST_GeomFromText('POINT(0.5 0)')) FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
      expectQueryError(
        `SELECT ST_LineInterpolatePoint(ST_GeomFromText('MULTILINESTRING((0 0, 1 0),(2 0, 3 0))'), 0.5) FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
    });

    it("evaluates 2D set operations (ST_Intersection, ST_Difference, ST_Union) and ST_Buffer on primary and workers", async () => {
      const sql = `SELECT ST_Area(ST_Intersection(
                            ST_GeomFromText('POLYGON((0 0, 2 0, 2 2, 0 2, 0 0))'),
                            ST_GeomFromText('POLYGON((1 1, 3 1, 3 3, 1 3, 1 1))')
                          )) AS InterArea,
                          ST_Area(ST_Difference(
                            ST_GeomFromText('POLYGON((0 0, 2 0, 2 2, 0 2, 0 0))'),
                            ST_GeomFromText('POLYGON((1 1, 3 1, 3 3, 1 3, 1 1))')
                          )) AS DiffArea,
                          ST_Area(ST_Union(
                            ST_GeomFromText('POLYGON((0 0, 2 0, 2 2, 0 2, 0 0))'),
                            ST_GeomFromText('POLYGON((1 1, 3 1, 3 3, 1 3, 1 1))')
                          )) AS UnionArea,
                          ST_IsEmpty(ST_Intersection(
                            ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))'),
                            ST_GeomFromText('POLYGON((5 5, 6 5, 6 6, 5 6, 5 5))')
                          )) AS DisjointEmpty,
                          ST_Length(ST_Intersection(
                            ST_GeomFromText('LINESTRING(-1 1, 3 1)'),
                            ST_GeomFromText('POLYGON((0 0, 2 0, 2 2, 0 2, 0 0))')
                          )) AS ClippedLineLen,
                          ST_Area(ST_Buffer(ST_GeomFromText('POINT(0 0)'), 2.0, 0.005)) AS CircleArea,
                          ST_Area(ST_Buffer(ST_GeomFromText('LINESTRING(0 0, 10 0)'), 1.0, 0.005)) AS StadiumArea,
                          ST_Area(ST_Buffer(ST_GeomFromText('POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))'), 1.0, 0.005)) AS ExpandedPolyArea,
                          ST_Area(ST_Buffer(ST_GeomFromText('POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))'), -2.0)) AS ErodedPolyArea,
                          ST_IsEmpty(ST_Buffer(ST_GeomFromText('POLYGON((0 0, 2 0, 2 2, 0 2, 0 0))'), -2.0)) AS OverErodedEmpty,
                          ST_Area(ST_Buffer(ST_GeomFromText('POLYGON((0 0, 10 0, 10 4, 4 4, 4 10, 0 10, 0 0))'), -1.0, 0.005)) AS LShapeErodedArea
                   FROM BisCore.Subject LIMIT 1
                   ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const primary = queryOne(sql);
      assert.approximately(primary.InterArea, 1.0, 1e-6);
      assert.approximately(primary.DiffArea, 3.0, 1e-6);
      assert.approximately(primary.UnionArea, 7.0, 1e-6);
      assert.equal(primary.DisjointEmpty, 1);
      assert.approximately(primary.ClippedLineLen, 2.0, 1e-6);
      assert.approximately(primary.CircleArea, 4.0 * Math.PI, 0.05);
      assert.approximately(primary.StadiumArea, 20.0 + Math.PI, 0.05);
      assert.approximately(primary.ExpandedPolyArea, 140.0 + Math.PI, 0.05);
      assert.approximately(primary.ErodedPolyArea, 36.0, 1e-6);
      assert.equal(primary.OverErodedEmpty, 1);
      assert.approximately(primary.LShapeErodedArea, 29.0 - Math.PI / 4.0, 0.02);

      const workerRows = await iModel.createQueryReader(sql, undefined, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(workerRows, [primary]);

      // Frame mismatch on set operations fails cleanly
      expectQueryError(
        `SELECT ST_Union(
           iModel_in_frame(ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))'), 'spatial3d'),
           ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))')
         ) FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
    });

    it("rejects ST_Transform to 'spatial3d' when an iModel has no GeographicCRS and lists all P2 capabilities", () => {
      expectQueryError(
        `SELECT ST_Transform(ST_GeomFromText('POINT(-73.9857 40.7484)', 4326), 'spatial3d')
         FROM BisCore.Subject LIMIT 1
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );

      const caps = queryRows(
        `SELECT Name, Kind, Status
         FROM GeomVLib.Capabilities('function')
         ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      );
      const byName = new Map<string, any>(caps.map((r) => [r.Name as string, r]));
      for (const fnName of [
        "ST_AsGeoJSON", "ST_GeomFromGeoJSON", "ST_ConvexHull",
        "ST_LineLocatePoint", "ST_LineInterpolatePoint",
        "ST_Intersection", "ST_Difference", "ST_Union",
        "ST_Buffer", "ST_Transform",
      ]) {
        const entry = byName.get(fnName);
        assert.isDefined(entry, `Expected ${fnName} in GeomVLib.Capabilities`);
        assert.equal(entry.Kind, "function");
        assert.equal(entry.Status, "experimental");
      }
    });
  });
});

describe("ECSQL ST_Transform CRS reprojection", () => {
  before(async () => {
    await TestUtils.shutdownBackend();
    await TestUtils.startBackend({ loadGcsWorkspaces: true });
  });

  after(async () => {
    await TestUtils.shutdownBackend();
    await TestUtils.startBackend();
  });

  it("reprojects between EPSG SRIDs and iModel 'spatial3d' GCS via ST_Transform on primary and workers", async () => {
    const gcsDbPath = IModelTestUtils.prepareOutputFile("GeometryQuery", "GeometryQueryGcsTransform.bim");
    const gcsDb = StandaloneDb.createEmpty(gcsDbPath, {
      rootSubject: { name: "GcsTransformTest" },
    });
    try {
      withEditTxn(gcsDb, "Set UTM84-18N GCS", (txn) => {
        gcsDb.setGeographicCoordinateSystem(new GeographicCRS({
          horizontalCRS: { id: "UTM84-18N" },
          verticalCRS: { id: "ELLIPSOID" },
        }));
        txn.updateIModelProps();
      });

      // 1. EPSG 4326 <-> 3857 round-trip (2D and 3D)
      const epsgSql = `SELECT ST_SRID(ST_Transform(ST_GeomFromText('POINT Z (-73.9857 40.7484 100)', 4326), 3857)) AS TargetSrid,
                              ST_Distance(
                                ST_Transform(ST_GeomFromText('POINT(-73.9857 40.7484)', 4326), 3857),
                                ST_GeomFromText('POINT(-8236050.45 4975301.25)', 3857)
                              ) AS ProjectionErrorMeters,
                              ST_Distance(
                                ST_GeomFromText('POINT(-73.9857 40.7484)', 4326),
                                ST_Transform(ST_Transform(ST_GeomFromText('POINT(-73.9857 40.7484)', 4326), 3857), 4326)
                              ) AS RoundTripErr,
                              ST_AsText(ST_Transform(ST_Transform(ST_GeomFromText('POINT Z (-73.9857 40.7484 42.5)', 4326), 3857), 4326)) AS RoundTripWkt
                       FROM BisCore.Subject LIMIT 1
                       ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const epsgPrimary = gcsDb.withQueryReader(
        epsgSql,
        (reader) => {
          assert.isTrue(reader.step());
          return reader.current.toRow();
        },
        undefined,
        { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      );
      assert.equal(epsgPrimary.TargetSrid, 3857);
      assert.isBelow(epsgPrimary.ProjectionErrorMeters, 0.01);
      assert.isBelow(epsgPrimary.RoundTripErr, 1e-8);
      assert.include(epsgPrimary.RoundTripWkt, "42.5");

      const epsgWorker = await gcsDb.createQueryReader(epsgSql, undefined, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(epsgWorker, [epsgPrimary]);

      // 2. Geo-referenced 'spatial3d' <-> EPSG:4326 round-trip on primary and ConcurrentQuery worker
      const gcsSql = `SELECT ST_SRID(ST_Transform(
                               iModel_in_frame(ST_GeomFromText('POINT Z (585628.0 4511322.0 25.0)'), 'spatial3d'),
                               4326
                             )) AS LonLatSrid,
                             ST_3DDistance(
                               iModel_in_frame(ST_GeomFromText('POINT Z (585628.0 4511322.0 25.0)'), 'spatial3d'),
                               ST_Transform(
                                 ST_Transform(
                                   iModel_in_frame(ST_GeomFromText('POINT Z (585628.0 4511322.0 25.0)'), 'spatial3d'),
                                   4326
                                 ),
                                 'spatial3d'
                               )
                             ) AS RoundTripMeters
                      FROM BisCore.Subject LIMIT 1
                      ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`;
      const gcsPrimary = gcsDb.withQueryReader(
        gcsSql,
        (reader) => {
          assert.isTrue(reader.step());
          return reader.current.toRow();
        },
        undefined,
        { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
      );
      assert.equal(gcsPrimary.LonLatSrid, 4326);
      assert.isBelow(gcsPrimary.RoundTripMeters, 1e-4);

      const gcsWorker = await gcsDb.createQueryReader(gcsSql, undefined, { rowFormat: QueryRowFormat.UseECSqlPropertyNames }).toArray();
      assert.deepEqual(gcsWorker, [gcsPrimary]);
    } finally {
      gcsDb.close();
    }
  });
});
