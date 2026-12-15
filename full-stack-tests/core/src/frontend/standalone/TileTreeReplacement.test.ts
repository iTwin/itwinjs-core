/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect, vi } from "vitest";
import { Guid, Id64String, OpenMode } from "@itwin/core-bentley";
import { Arc3d, Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { Code, GeometryStreamBuilder, PhysicalElementProps } from "@itwin/core-common";
import { BriefcaseConnection, IModelApp, SpatialViewState, StandardViewId, Tile, TileTree, ViewRect } from "@itwin/core-frontend";
import {
  addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, initializeEditTools,
  insertLineElement, makeLineSegment, makeModelCode, saveBriefcaseChanges, transformElements,
} from "../Editing";
import { TestUtility } from "../TestUtility";
import { readUniqueElements, ScreenTestViewport, testOnScreenViewport } from "../TestViewport";

describe("Tile tree replacement", () => {
  const viewSize = 300;
  const spacing = 1;
  let imodel: BriefcaseConnection;
  let filePath: string;

  beforeAll(async () => {
    await TestUtility.startFrontend(undefined, undefined, true);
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

  /** Inserts a row of lines, each `spacing * 0.6` long, starting at `origin`. */
  async function insertLines(count: number) {
    const modelCode = await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue());
    const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, modelCode);
    const dictionaryId = await imodel.models.getDictionaryModel();
    const categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictionaryId, Guid.createValue(), { color: 0x00ffff });

    const origin = imodel.projectExtents.center;
    const ids: Id64String[] = [];
    for (let i = 0; i < count; i++) {
      const start = origin.plusXYZ(i * spacing);
      ids.push(await insertLineElement(imodel, modelId, categoryId, makeLineSegment(start, start.plusXYZ(spacing * 0.6))));
    }

    await saveBriefcaseChanges(imodel);
    const range = Range3d.createXYZXYZ(origin.x - spacing, origin.y - spacing, origin.z - 1, origin.x + count * spacing, origin.y + spacing, origin.z + 1);
    return { modelId, categoryId, ids, origin, range };
  }

  async function withView(lines: Awaited<ReturnType<typeof insertLines>>, func: (vp: ScreenTestViewport) => Promise<void>): Promise<void> {
    const views = await imodel.views.getViewList({ wantPrivate: true });
    await testOnScreenViewport(views[0].id, imodel, viewSize, viewSize, async (vp) => {
      const view = vp.view as SpatialViewState;
      await imodel.models.load([lines.modelId]);
      view.modelSelector.models.clear();
      view.modelSelector.addModels(lines.modelId);
      view.categorySelector.addCategories(lines.categoryId);
      vp.view.setStandardRotation(StandardViewId.Top);
      vp.zoomToVolume(lines.range);
      await vp.waitForAllTilesToRender();
      await func(vp);
    });
  }

  /** True if the line `index`, moved by `dy` along Y, is drawn at that position. */
  function isLineDrawnAt(vp: ScreenTestViewport, lines: Awaited<ReturnType<typeof insertLines>>, index: number, dy: number): boolean {
    const mid = vp.worldToView(lines.origin.plusXYZ(index * spacing + spacing * 0.3, dy));
    const x = Math.round(mid.x);
    const y = Math.round(mid.y);
    return readUniqueElements(vp, new ViewRect(x - 2, y - 2, x + 3, y + 3)).includes(lines.ids[index]);
  }

  /** Records the elements drawn in each frame until every tile is loaded. */
  async function recordFrames(vp: ScreenTestViewport, inspect?: () => void): Promise<Id64String[][]> {
    const frames: Id64String[][] = [];
    do {
      await vp.drawFrame();
      frames.push(readUniqueElements(vp));
      inspect?.();
    } while (!vp.areAllTilesLoaded && frames.length < 500);

    return frames;
  }

  it("keeps the model's elements drawn while its tile tree reloads after the editing scope exits", async () => {
    const lines = await insertLines(4);
    await withView(lines, async (vp) => {
      const dy = spacing * 0.25;
      const scope = await imodel.enterEditingScope();
      await transformElements(imodel, [lines.ids[0]], Transform.createTranslation(new Point3d(0, dy, 0)));
      await saveBriefcaseChanges(imodel);
      await vp.waitForAllTilesToRender();
      expect(isLineDrawnAt(vp, lines, 0, dy)).toBe(true);

      await scope.exit();
      const movedLineAtNewPosition: boolean[] = [];
      const movedLineAtOldPosition: boolean[] = [];
      const frames = await recordFrames(vp, () => {
        movedLineAtNewPosition.push(isLineDrawnAt(vp, lines, 0, dy));
        movedLineAtOldPosition.push(isLineDrawnAt(vp, lines, 0, 0));
      });

      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect(movedLineAtNewPosition.every((x) => x)).toBe(true);
      expect(movedLineAtOldPosition.some((x) => x)).toBe(false);
    });
  });

  it("keeps the model's elements drawn when the editing scope is exited and entered again", async () => {
    const lines = await insertLines(4);
    await withView(lines, async (vp) => {
      const dy = spacing * 0.25;
      let scope = await imodel.enterEditingScope();
      await transformElements(imodel, [lines.ids[0]], Transform.createTranslation(new Point3d(0, dy, 0)));
      await saveBriefcaseChanges(imodel);
      await vp.waitForAllTilesToRender();

      await scope.exit();
      scope = await imodel.enterEditingScope();
      const movedLineAtNewPosition: boolean[] = [];
      const movedLineAtOldPosition: boolean[] = [];
      const frames = await recordFrames(vp, () => {
        movedLineAtNewPosition.push(isLineDrawnAt(vp, lines, 0, dy));
        movedLineAtOldPosition.push(isLineDrawnAt(vp, lines, 0, 0));
      });

      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect(movedLineAtNewPosition.every((x) => x)).toBe(true);
      expect(movedLineAtOldPosition.some((x) => x)).toBe(false);

      // An edit in the new scope is drawn by the new tree.
      await transformElements(imodel, [lines.ids[1]], Transform.createTranslation(new Point3d(0, dy, 0)));
      await saveBriefcaseChanges(imodel);
      await vp.waitForAllTilesToRender();
      expect(isLineDrawnAt(vp, lines, 0, dy)).toBe(true);
      expect(isLineDrawnAt(vp, lines, 1, dy)).toBe(true);
      expect(isLineDrawnAt(vp, lines, 1, 0)).toBe(false);
      await scope.exit();
    });
  });

  it("keeps the model's elements drawn while its tile tree reloads after changes are saved outside an editing scope", async () => {
    const lines = await insertLines(4);
    await withView(lines, async (vp) => {
      const treesReplaced = new Promise<void>((resolve) => imodel.onBufferedModelChanges.addOnce(() => resolve()));
      await transformElements(imodel, [lines.ids[0]], Transform.createTranslation(new Point3d(0, spacing * 0.25, 0)));
      await saveBriefcaseChanges(imodel);
      await treesReplaced;

      const movedLineAtOldPosition: boolean[] = [];
      const frames = await recordFrames(vp, () => movedLineAtOldPosition.push(isLineDrawnAt(vp, lines, 0, 0)));
      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect(isLineDrawnAt(vp, lines, 0, spacing * 0.25)).toBe(true);
      expect(movedLineAtOldPosition[movedLineAtOldPosition.length - 1]).toBe(false);
    });
  });

  it("keeps the model's elements drawn when a second change arrives while its tile tree reloads", async () => {
    const lines = await insertLines(4);
    await withView(lines, async (vp) => {
      const dy = spacing * 0.25;
      for (const index of [0, 1]) {
        const treesReplaced = new Promise<void>((resolve) => imodel.onBufferedModelChanges.addOnce(() => resolve()));
        await transformElements(imodel, [lines.ids[index]], Transform.createTranslation(new Point3d(0, dy, 0)));
        await saveBriefcaseChanges(imodel);
        await treesReplaced;
        await vp.drawFrame();
        expect([...readUniqueElements(vp)].sort()).toEqual([...lines.ids].sort());

        // The second change must arrive while the tree is still reloading.
        if (0 === index)
          expect(vp.areAllTilesLoaded).toBe(false);
      }

      const frames = await recordFrames(vp);
      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect([0, 1].map((index) => isLineDrawnAt(vp, lines, index, dy))).toEqual([true, true]);
      expect([0, 1].map((index) => isLineDrawnAt(vp, lines, index, 0))).toEqual([false, false]);
    });
  });

  it("does not request tiles of the replaced tree", async () => {
    const lines = await insertLines(1);

    // Circles are faceted to the tile's tolerance, so a closer view needs finer tiles.
    const center = lines.origin.plusXYZ(0, 3 * spacing);
    for (const radius of [1, 2]) {
      const builder = new GeometryStreamBuilder();
      builder.appendGeometry(Arc3d.createXY(center, radius * spacing));
      const props: PhysicalElementProps = {
        classFullName: "Generic:PhysicalObject", model: lines.modelId, category: lines.categoryId, code: Code.createEmpty(),
        placement: { origin: [0, 0, 0], angles: {} }, geom: builder.geometryStream,
      };
      await coreFullStackTestCommandIpc.insertElement(imodel.key, props);
    }

    await saveBriefcaseChanges(imodel);
    await withView(lines, async (vp) => {
      vp.zoomToVolume(Range3d.createXYZXYZ(center.x - 3, center.y - 3, center.z - 1, center.x + 3, center.y + 3, center.z + 1));
      await vp.waitForAllTilesToRender();
      const replacedTree = Array.from(vp.getTileTreeRefs())[0].treeOwner.tileTree as TileTree;

      // Hold the new tree's properties so that the replaced tree is drawn for a while.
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
        await transformElements(imodel, [lines.ids[0]], Transform.createTranslation(new Point3d(0, spacing * 0.25, 0)));
        await saveBriefcaseChanges(imodel);
        await treesReplaced;

        // A closer view needs tiles that the replaced tree has not loaded.
        vp.zoom(center.plusXYZ(spacing, 0), 0.05);
        for (let i = 0; i < 10; i++)
          await vp.drawFrame();

        expect(requested.filter((tile) => tile.tree === replacedTree)).toEqual([]);
        expect(readUniqueElements(vp).length).toBeGreaterThan(0);
      } finally {
        release();
        vi.restoreAllMocks();
      }

      await vp.waitForAllTilesToRender();
      expect(readUniqueElements(vp).length).toBeGreaterThan(0);
    });
  });

  it("stops drawing a model that is deleted", async () => {
    const lines = await insertLines(4);
    await withView(lines, async (vp) => {
      expect(readUniqueElements(vp).length).toBe(4);

      // The view still includes the model, so its tile tree is replaced by one that cannot load.
      const treesReplaced = new Promise<void>((resolve) => imodel.onBufferedModelChanges.addOnce(() => resolve()));
      await coreFullStackTestCommandIpc.deleteModel(imodel.key, lines.modelId);
      await saveBriefcaseChanges(imodel);
      await treesReplaced;

      await vp.waitForAllTilesToRender();
      for (let i = 0; i < 5; i++)
        await vp.drawFrame();

      expect(readUniqueElements(vp)).toEqual([]);
    });
  });
});
