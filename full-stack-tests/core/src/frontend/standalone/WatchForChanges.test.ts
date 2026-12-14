/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { Guid, Id64, OpenMode, ProcessDetector } from "@itwin/core-bentley";
import { ColorDef, ElementAlignedBox3d, PackedFeature, RenderFeatureTable } from "@itwin/core-common";
import { Point3d, Transform } from "@itwin/core-geometry";
import {
  BriefcaseConnection, GeometricModelState, IModelApp, RenderGraphic, TileTree, ViewCreator3d,
} from "@itwin/core-frontend";
import { MockRender } from "@itwin/core-frontend/lib/cjs/internal/test-support";
import { addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, deleteElements, initializeEditTools, insertLineStringElement, makeModelCode, saveBriefcaseChanges, transformElements } from "../Editing";
import { TestUtility } from "../TestUtility";

class System extends MockRender.System {
  public readonly batchElementIds = new Set<string>();

  public static get() {
    expect(IModelApp.renderSystem).toBeInstanceOf(System);
    return IModelApp.renderSystem as System;
  }

  public override createBatch(graphic: RenderGraphic, features: RenderFeatureTable, range: ElementAlignedBox3d) {
    this.batchElementIds.clear();

    const packedFeature = PackedFeature.createWithIndex();
    for (const feature of features.iterable(packedFeature))
      this.batchElementIds.add(Id64.fromUint32PairObject(feature.elementId));

    return super.createBatch(graphic, features, range);
  }
}

for (const watchForChanges of [false, true]) {
  describe(`watchForChanges (${watchForChanges})`, () => {
    if (ProcessDetector.isMobileAppFrontend)
      return;

    let rwConn: BriefcaseConnection;
    let roConn: BriefcaseConnection;
    let modelId: string;
    let categoryId: string;
    let elemId: string;
    let projCenter: Point3d;
    let filePath: string;

    beforeAll(async () => {
      const mockRender = true;
      const enableWebEdit = true;
      TestUtility.systemFactory = () => new System();
      await TestUtility.startFrontend(undefined, mockRender, enableWebEdit);
      await initializeEditTools();
      filePath = await copyBackendTestAsset("planprojection.bim");
    });

    afterAll(async () => {
      try {
        if (filePath)
          await coreFullStackTestIpc.deleteTempBimCopy(filePath);
      } finally {
        await TestUtility.shutdownFrontend();
      }
    });

    beforeEach(async () => {
      // Populate the iModel with some initial geometry.
      rwConn = await BriefcaseConnection.openStandalone(filePath, OpenMode.ReadWrite);
      await addAllowedChannel(rwConn, "shared");
      modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(rwConn.key, (await makeModelCode(rwConn, rwConn.models.repositoryModelId, Guid.createValue())));
      const dictId = await rwConn.models.getDictionaryModel();
      categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(rwConn.key, dictId, Guid.createValue(), { color: 0 });

      projCenter = rwConn.projectExtents.center;
      projCenter.x = Math.round(projCenter.x);
      projCenter.y = Math.round(projCenter.y);
      projCenter.z = Math.round(projCenter.z);

      const point = projCenter.clone();
      elemId = await insertLineStringElement(rwConn, { model: modelId, category: categoryId, color: ColorDef.green, points: [point, new Point3d(point.x, point.y + 2, point.z)] });
      expect(Id64.isValid(elemId)).toBe(true);
      await saveBriefcaseChanges(rwConn);

      // Open a second, read-only connection that will monitor for changes made via the read-write connection.
      roConn = watchForChanges ? (await BriefcaseConnection.openFile({
        fileName: filePath,
        key: Guid.createValue(),
        readonly: true,
        watchForChanges: true,
      })) : rwConn;
    });

    afterEach(async () => {
      await roConn.close();
      await rwConn.close();
    });

    async function expectModelChanges(func: () => Promise<void>): Promise<void> {
      const promise = Promise.race([
        // Wait for onBufferedModelChanges to be triggered
        new Promise<void>((resolve, reject) => {
          roConn.onBufferedModelChanges.addOnce((modelIds) => {
            try {
              expect(modelIds.size).toBe(1);
              expect(modelIds.has(modelId)).toBe(true);
              resolve();
            } catch (error: any) {
              reject(new Error(error));
            }
          });
        }),
        // Time out to prevent the tests from hanging
        new Promise<void>((_resolve, reject) => {
          setTimeout(() => reject(new Error("Timeout: onBufferedModelChanges did not fire within the specified time")), 120 * 1000); // 2 min
        }),
      ]);

      await func();
      return promise;
    }

    let xTranslation = 0;
    async function moveElement(): Promise<void> {
      const transform = Transform.createTranslationXYZ(++xTranslation, 0, 0);
      await transformElements(rwConn, [elemId], transform);
      await saveBriefcaseChanges(rwConn);
    }

    async function getModel(iModel: BriefcaseConnection): Promise<GeometricModelState> {
      await iModel.models.load(modelId);
      const model = iModel.models.getLoaded(modelId) as GeometricModelState;
      expect(model).toBeInstanceOf(GeometricModelState);
      return model;
    }

    async function expectElementsInTile(tree: TileTree, expectedElementIds: string[]): Promise<void> {
      // IModelTileTree.rootTile is-a RootTile that has no content of its own.
      expect(tree.rootTile.children!.length).toBe(1);
      const tile = (tree.rootTile.children!)[0];

      const data = await tile.requestContent(() => false) as Uint8Array;
      expect(data).toBeInstanceOf(Uint8Array);
      const content = await tile.readContent(data, IModelApp.renderSystem, () => false);
      expect(content.graphic).not.toBeUndefined();

      expect(Array.from(System.get().batchElementIds).sort()).toEqual(expectedElementIds.sort());
    }

    it("purges and recreates tile trees when model geometry changes", async () => {
      const viewCreator = new ViewCreator3d(roConn);
      const view = await viewCreator.createDefaultView(undefined, [modelId]);

      const model = await getModel(roConn);
      let prevGuid = model.geometryGuid;
      const ref = model.createTileTreeReference(view.iModelRefs.primary);
      let prevTree = (await ref.treeOwner.loadTree())!;
      expect(prevTree).not.toBeUndefined();

      await expectModelChanges(async () => moveElement());
      expect(model.geometryGuid).not.toBe(prevGuid);

      let newTree = (await ref.treeOwner.loadTree())!;
      expect(newTree).not.toBeUndefined();
      expect(newTree).not.toBe(prevTree);
      expect(newTree.isDisposed).toBe(false);
      // The previous tree is kept so that views can draw it until the new tree is ready.
      expect(prevTree.isDisposed).toBe(false);

      expect(newTree.range.isAlmostEqual(prevTree.range)).toBe(true);
      expect(newTree.iModelTransform.isAlmostEqual(prevTree.iModelTransform)).toBe(false);
      expect(newTree.iModelTransform.origin.x).toBe(prevTree.iModelTransform.origin.x + 1);
      expect(newTree.iModelTransform.origin.x).toBe(prevTree.iModelTransform.origin.x + 1);
      expect(newTree.iModelTransform.origin.y).toBe(prevTree.iModelTransform.origin.y);
      expect(newTree.iModelTransform.origin.z).toBe(prevTree.iModelTransform.origin.z);

      await expectElementsInTile(newTree, [elemId]);

      prevGuid = model.geometryGuid;
      prevTree = newTree;
      const elemId2 = await insertLineStringElement(rwConn, { model: modelId, category: categoryId, color: ColorDef.red, points: [projCenter.clone(), projCenter.plus({ x: 2, y: 0, z: 0 })] });
      await expectModelChanges(async () => saveBriefcaseChanges(rwConn));

      expect(model.geometryGuid).not.toBe(prevGuid);
      newTree = (await ref.treeOwner.loadTree())!;
      expect(newTree).not.toBe(prevTree);
      expect(newTree.range.isAlmostEqual(prevTree.range)).toBe(false);

      await expectElementsInTile(newTree, [elemId, elemId2]);

      prevGuid = model.geometryGuid;
      prevTree = newTree;
      await expectModelChanges(async () => {
        await deleteElements(rwConn, [elemId]);
        await saveBriefcaseChanges(rwConn);
      });

      expect(model.geometryGuid).not.toBe(prevGuid);
      newTree = (await ref.treeOwner.loadTree())!;
      expect(newTree).not.toBe(prevTree);
      expect(newTree.range.isAlmostEqual(prevTree.range)).toBe(false);

      await expectElementsInTile(newTree, [elemId2]);
    });
  });
}





