/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { Guid, Id64String, OpenMode, ProcessDetector } from "@itwin/core-bentley";
import { Cartographic } from "@itwin/core-common";
import { Range3d, Transform } from "@itwin/core-geometry";
import { BlankConnection, BriefcaseConnection } from "@itwin/core-frontend";
import { addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, initializeEditTools, insertLineElement, makeModelCode, saveBriefcaseChanges, transformElements } from "../Editing";
import { TestUtility } from "../TestUtility";

if (!ProcessDetector.isMobileAppFrontend) {
  describe("Model extents of a briefcase", () => {
    let filePath: string;

    beforeAll(async () => {
      await TestUtility.startFrontend(undefined, undefined, true);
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

    function openUnrelatedIModel(): BlankConnection {
      return BlankConnection.create({ name: "unrelated", location: Cartographic.fromDegrees({ longitude: 0, latitude: 0, height: 0 }), extents: new Range3d(0, 0, 0, 1, 1, 1) });
    }

    /** Make a change to a model's geometry, save it, and wait until the frontend has been told about it, so that the
     * notification cannot be mistaken for the one produced by a later change.
     */
    async function afterGeometryChange<T>(imodel: BriefcaseConnection, change: () => Promise<T>): Promise<T> {
      const geometryChanged = new Promise<void>((resolve) => imodel.txns.onModelGeometryChanged.addOnce(() => resolve()));
      const result = await change();
      await saveBriefcaseChanges(imodel);
      await geometryChanged;
      return result;
    }

    async function insertModelWithLine(imodel: BriefcaseConnection): Promise<{ modelId: Id64String, elementId: Id64String }> {
      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictionaryId = await imodel.models.getDictionaryModel();
      const categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictionaryId, Guid.createValue(), { color: 0 });
      const elementId = await afterGeometryChange(imodel, async () => insertLineElement(imodel, modelId, categoryId));
      return { modelId, elementId };
    }

    async function moveElement(imodel: BriefcaseConnection, elementId: Id64String, zTranslation: number): Promise<void> {
      await afterGeometryChange(imodel, async () => transformElements(imodel, [elementId], Transform.createTranslationXYZ(0, 0, zTranslation)));
    }

    async function queryZHigh(imodel: BriefcaseConnection, modelId: Id64String): Promise<number> {
      const [result] = await imodel.models.queryExtents(modelId);
      return Range3d.fromJSON(result.extents).high.z;
    }

    // Each case differs in what happens to other iModels while the briefcase is open. None of it should matter.
    const cases: Array<{ name: string, openBefore: boolean, openAfter: boolean }> = [
      { name: "are requeried after the model's geometry changes", openBefore: false, openAfter: false },
      { name: "are requeried after the model's geometry changes and an iModel opened earlier is closed", openBefore: true, openAfter: false },
      { name: "are requeried after the model's geometry changes and another iModel is opened and closed", openBefore: false, openAfter: true },
    ];

    it("are requeried when asked for by a listener added as soon as the briefcase is open", async () => {
      const imodel = await BriefcaseConnection.openStandalone(filePath, OpenMode.ReadWrite);
      try {
        // An application that reacts to a geometry change by asking for the new extents. It subscribes before anything
        // has asked for extents, so only the briefcase itself can have put the cache's invalidation ahead of it.
        const zHighSeenByListener = new Map<Id64String, Promise<number>>();
        imodel.txns.onModelGeometryChanged.addListener((changes) => {
          for (const change of changes)
            zHighSeenByListener.set(change.id, queryZHigh(imodel, change.id));
        });

        await addAllowedChannel(imodel, "shared");
        const { modelId, elementId } = await insertModelWithLine(imodel);
        const zHigh = await queryZHigh(imodel, modelId); // cached from here on, if it was not already
        await Promise.all(zHighSeenByListener.values());
        zHighSeenByListener.clear();

        await moveElement(imodel, elementId, 5);

        expect(zHighSeenByListener.has(modelId)).toBe(true);
        expect(await zHighSeenByListener.get(modelId)).toBeCloseTo(zHigh + 5);
      } finally {
        await imodel.close();
      }
    });

    for (const { name, openBefore, openAfter } of cases) {
      it(name, async () => {
        const openedBefore = openBefore ? openUnrelatedIModel() : undefined;
        const imodel = await BriefcaseConnection.openStandalone(filePath, OpenMode.ReadWrite);
        try {
          await addAllowedChannel(imodel, "shared");
          const { modelId, elementId } = await insertModelWithLine(imodel);
          const zHigh = await queryZHigh(imodel, modelId);

          await openedBefore?.close();
          if (openAfter)
            await openUnrelatedIModel().close();

          await moveElement(imodel, elementId, 5);
          expect(await queryZHigh(imodel, modelId)).toBeCloseTo(zHigh + 5);

          // The extents queried after the change are cached in turn, and invalidated by the next change.
          await moveElement(imodel, elementId, 5);
          expect(await queryZHigh(imodel, modelId)).toBeCloseTo(zHigh + 10);
        } finally {
          await imodel.close();
        }

        // Nothing is left listening for geometry changes once the briefcase is closed.
        expect(imodel.txns.onModelGeometryChanged.numberOfListeners).toBe(0);
      });
    }
  });
}
