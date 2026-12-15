/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect, vi } from "vitest";
import { CompressedId64Set, Guid, Id64String, OpenMode } from "@itwin/core-bentley";
import { Arc3d, Loop, Point3d, Range3d, Transform } from "@itwin/core-geometry";
import {
  BackgroundMapSettings, Code, ColorDef, GeometryStreamBuilder, PhysicalElementProps, PlanarClipMaskMode, PlanarClipMaskProps, RenderMode,
} from "@itwin/core-common";
import { BriefcaseConnection, IModelApp, StandardViewId, Tile, TileTree, ViewCreator3d } from "@itwin/core-frontend";
import {
  addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, initializeEditTools,
  insertLineElement, makeLineSegment, makeModelCode, saveBriefcaseChanges, transformElements,
} from "../Editing";
import { TestUtility } from "../TestUtility";
import { ScreenTestViewport, testOnScreenViewport } from "../TestViewport";

describe("Planar clip mask tile tree replacement", () => {
  let imodel: BriefcaseConnection;
  let filePath: string;

  beforeAll(async () => {
    await TestUtility.startFrontend({ ...TestUtility.iModelAppOptions, renderSys: { dpiAwareViewports: false } }, undefined, true);
    await initializeEditTools();
  });

  afterAll(async () => TestUtility.shutdownFrontend());

  beforeEach(async () => {
    filePath = await copyBackendTestAsset("planprojection.bim");
    imodel = await BriefcaseConnection.openStandalone(filePath, OpenMode.ReadWrite);
    await addAllowedChannel(imodel, "shared");
  });

  afterEach(async () => {
    await imodel.close();
    await coreFullStackTestIpc.deleteTempBimCopy(filePath);
  });

  /** Inserts a 2 m square in one model, to mask the background map, and a short line in another. */
  async function insertMaskingSquare() {
    const dictionaryId = await imodel.models.getDictionaryModel();
    const categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictionaryId, Guid.createValue(), { color: 0x00ff00 });
    const shownModelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue()));
    const maskModelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue()));

    const origin = imodel.projectExtents.center;
    origin.z = 0;
    await insertLineElement(imodel, shownModelId, categoryId, makeLineSegment(origin.plusXYZ(-5, -5), origin.plusXYZ(-4.9, -5)));

    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([x, y]) => Point3d.create(x, y));
    const builder = new GeometryStreamBuilder();
    builder.appendGeometry(Loop.createPolygon(corners));
    const props: PhysicalElementProps = {
      classFullName: "Generic:PhysicalObject", model: maskModelId, category: categoryId, code: Code.createEmpty(),
      placement: { origin, angles: {} }, geom: builder.geometryStream,
    };

    const squareId = await coreFullStackTestCommandIpc.insertElement(imodel.key, props);
    await saveBriefcaseChanges(imodel);
    return { categoryId, shownModelId, maskModelId, squareId, origin };
  }

  async function withMaskedMap(planarClipMask: (maskModelId: Id64String) => PlanarClipMaskProps, func: (vp: ScreenTestViewport, square: Awaited<ReturnType<typeof insertMaskingSquare>>, isMapMaskedAt: (x: number) => boolean) => Promise<void>): Promise<void> {
    const square = await insertMaskingSquare();
    const view = await new ViewCreator3d(imodel).createDefaultView({ cameraOn: false, skyboxOn: false, standardViewId: StandardViewId.Top, useSeedView: false }, [square.shownModelId, square.maskModelId]);
    view.categorySelector.categories.clear();
    view.categorySelector.categories.add(square.categoryId);
    view.displayStyle.backgroundColor = ColorDef.black;

    await testOnScreenViewport(view, imodel, 100, 100, async (vp) => {
      vp.displayStyle.backgroundMapBase = ColorDef.red;
      vp.viewFlags = vp.viewFlags.copy({ backgroundMap: true, lighting: false, renderMode: RenderMode.SmoothShade });
      vp.backgroundMapSettings = BackgroundMapSettings.fromJSON({ planarClipMask: planarClipMask(square.maskModelId), useDepthBuffer: true, groundBias: 10 });
      vp.zoomToVolume(Range3d.create(square.origin.plusXYZ(-6, -6, -1), square.origin.plusXYZ(6, 6, 1)));
      await vp.waitForAllTilesToRender();

      // The map is red where it is drawn.
      const isMapMaskedAt = (x: number) => {
        const pt = vp.worldToView(square.origin.plusXYZ(x, 0));
        return !vp.readColor(Math.floor(pt.x), Math.floor(pt.y)).equalsColorDef(ColorDef.red);
      };

      await func(vp, square, isMapMaskedAt);
    });
  }

  /** Moves the square 0.25 m along X and records, in each frame until every tile is loaded, whether the map is masked inside the square. */
  async function moveSquareAndRecordFrames(vp: ScreenTestViewport, squareId: Id64String, isMapMaskedAt: (x: number) => boolean, inEditingScope: boolean): Promise<boolean[]> {
    const scope = inEditingScope ? await imodel.enterEditingScope() : undefined;
    await transformElements(imodel, [squareId], Transform.createTranslationXYZ(0.25, 0, 0));
    await saveBriefcaseChanges(imodel);
    if (scope) {
      await vp.waitForAllTilesToRender();
      expect(isMapMaskedAt(-0.5)).toBe(true);
      await scope.exit();
    }

    const frames: boolean[] = [];
    do {
      await vp.drawFrame();
      frames.push(isMapMaskedAt(-0.5));
    } while (!vp.areAllTilesLoaded && frames.length < 500);

    return frames;
  }

  it("does not request tiles of the mask model's replaced tile tree", async () => {
    const dictionaryId = await imodel.models.getDictionaryModel();
    const categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictionaryId, Guid.createValue(), { color: 0x00ff00 });
    const shownModelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue()));
    const maskModelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue()));
    const origin = imodel.projectExtents.center;
    origin.z = 0;
    await insertLineElement(imodel, shownModelId, categoryId, makeLineSegment(origin.plusXYZ(-5, -5), origin.plusXYZ(-4.9, -5)));

    // Circles are faceted to the tile's tolerance, so a closer view needs finer tiles.
    const circleIds: Id64String[] = [];
    for (const radius of [1, 2]) {
      const builder = new GeometryStreamBuilder();
      builder.appendGeometry(Arc3d.createXY(Point3d.createZero(), radius));
      const props: PhysicalElementProps = {
        classFullName: "Generic:PhysicalObject", model: maskModelId, category: categoryId, code: Code.createEmpty(),
        placement: { origin, angles: {} }, geom: builder.geometryStream,
      };
      circleIds.push(await coreFullStackTestCommandIpc.insertElement(imodel.key, props));
    }

    await saveBriefcaseChanges(imodel);

    // The view does not display the mask model, so only the mask draws its tile tree.
    const view = await new ViewCreator3d(imodel).createDefaultView({ cameraOn: false, skyboxOn: false, standardViewId: StandardViewId.Top, useSeedView: false }, [shownModelId]);
    view.categorySelector.categories.clear();
    view.categorySelector.categories.add(categoryId);
    await testOnScreenViewport(view, imodel, 100, 100, async (vp) => {
      vp.displayStyle.backgroundMapBase = ColorDef.red;
      vp.viewFlags = vp.viewFlags.copy({ backgroundMap: true, lighting: false, renderMode: RenderMode.SmoothShade });
      vp.backgroundMapSettings = BackgroundMapSettings.fromJSON({ planarClipMask: { mode: PlanarClipMaskMode.Models, modelIds: CompressedId64Set.compressArray([maskModelId]) } });
      vp.zoomToVolume(Range3d.create(origin.plusXYZ(-3, -3, -1), origin.plusXYZ(3, 3, 1)));
      await vp.waitForAllTilesToRender();

      const replacedTrees = new Set<TileTree>();
      for (const entry of imodel.tiles)
        if ((entry.id as { modelId?: Id64String }).modelId === maskModelId && entry.owner.tileTree)
          replacedTrees.add(entry.owner.tileTree);

      expect(replacedTrees.size).toBeGreaterThan(0);

      // Hold the new trees' properties so that the replaced trees are drawn for a while.
      let release = () => { };
      const held = new Promise<void>((resolve) => release = resolve);
      const requestProps = IModelApp.tileAdmin.requestTileTreeProps.bind(IModelApp.tileAdmin);
      vi.spyOn(IModelApp.tileAdmin, "requestTileTreeProps").mockImplementation(async (iModel, treeId) => {
        await held;
        return requestProps(iModel, treeId);
      });

      const requested: Tile[] = [];
      const requestTiles = IModelApp.tileAdmin.requestTiles.bind(IModelApp.tileAdmin);
      vi.spyOn(IModelApp.tileAdmin, "requestTiles").mockImplementation((user, tiles) => {
        requested.push(...tiles);
        requestTiles(user, tiles);
      });

      try {
        const treesReplaced = new Promise<void>((resolve) => imodel.onBufferedModelChanges.addOnce(() => resolve()));
        await transformElements(imodel, [circleIds[0]], Transform.createTranslationXYZ(0.1, 0, 0));
        await saveBriefcaseChanges(imodel);
        await treesReplaced;

        // A closer view needs tiles that the replaced trees have not loaded.
        vp.zoom(origin.plusXYZ(2, 0), 0.05);
        for (let i = 0; i < 10; i++)
          await vp.drawFrame();

        expect(requested.filter((tile) => replacedTrees.has(tile.tree))).toEqual([]);
      } finally {
        release();
        vi.restoreAllMocks();
      }
    });
  });

  const masks: Array<[string, (maskModelId: Id64String) => PlanarClipMaskProps]> = [
    ["models", (maskModelId) => ({ mode: PlanarClipMaskMode.Models, modelIds: CompressedId64Set.compressArray([maskModelId]) })],
    ["priority", () => ({ mode: PlanarClipMaskMode.Priority })],
  ];

  for (const [maskName, planarClipMask] of masks) {
    for (const inEditingScope of [false, true]) {
      it(`keeps the map masked in each frame while the mask model's tile tree reloads (${maskName} mask, ${inEditingScope ? "editing scope exits" : "changes saved"})`, async () => {
        await withMaskedMap(planarClipMask, async (vp, square, isMapMaskedAt) => {
          expect(isMapMaskedAt(-0.5)).toBe(true);

          const frames = await moveSquareAndRecordFrames(vp, square.squareId, isMapMaskedAt, inEditingScope);
          expect(frames.every((masked) => masked)).toBe(true);

          // The square no longer covers x = -0.9.
          await vp.waitForAllTilesToRender();
          expect(isMapMaskedAt(-0.5)).toBe(true);
          expect(isMapMaskedAt(-0.9)).toBe(false);
        });
      });
    }
  }
});
