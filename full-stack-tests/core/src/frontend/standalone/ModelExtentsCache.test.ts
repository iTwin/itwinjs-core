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

    async function insertModelWithLine(imodel: BriefcaseConnection): Promise<{ modelId: Id64String, elementId: Id64String }> {
      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictionaryId = await imodel.models.getDictionaryModel();
      const categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictionaryId, Guid.createValue(), { color: 0 });
      const elementId = await insertLineElement(imodel, modelId, categoryId);
      await saveBriefcaseChanges(imodel);
      return { modelId, elementId };
    }

    /** Move the element and wait until the frontend has been told that the model's geometry changed. */
    async function moveElement(imodel: BriefcaseConnection, elementId: Id64String, zTranslation: number): Promise<void> {
      const geometryChanged = new Promise<void>((resolve) => imodel.txns.onModelGeometryChanged.addOnce(() => resolve()));
      await transformElements(imodel, [elementId], Transform.createTranslationXYZ(0, 0, zTranslation));
      await saveBriefcaseChanges(imodel);
      await geometryChanged;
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
