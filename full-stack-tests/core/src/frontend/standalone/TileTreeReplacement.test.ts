/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { Guid, Id64String, OpenMode, ProcessDetector } from "@itwin/core-bentley";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { BriefcaseConnection, SpatialViewState, StandardViewId, ViewRect } from "@itwin/core-frontend";
import {
  addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, initializeEditTools,
  insertLineElement, makeLineSegment, makeModelCode, saveBriefcaseChanges, transformElements,
} from "../Editing";
import { TestUtility } from "../TestUtility";
import { readUniqueElements, ScreenTestViewport, testOnScreenViewport } from "../TestViewport";

describe("Tile tree replacement", () => {
  if (!ProcessDetector.isElectronAppFrontend)
    return;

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
      const frames = await recordFrames(vp, () => movedLineAtNewPosition.push(isLineDrawnAt(vp, lines, 0, dy)));

      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect(movedLineAtNewPosition.every((x) => x)).toBe(true);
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
      const frames = await recordFrames(vp, () => movedLineAtNewPosition.push(isLineDrawnAt(vp, lines, 0, dy)));
      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect(movedLineAtNewPosition.every((x) => x)).toBe(true);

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

      const frames = await recordFrames(vp);
      for (const frame of frames)
        expect([...frame].sort()).toEqual([...lines.ids].sort());

      expect(isLineDrawnAt(vp, lines, 0, spacing * 0.25)).toBe(true);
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
