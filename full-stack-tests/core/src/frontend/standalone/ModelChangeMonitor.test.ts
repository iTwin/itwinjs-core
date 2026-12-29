/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { Guid, OpenMode, ProcessDetector } from "@itwin/core-bentley";
import { Transform } from "@itwin/core-geometry";
import { BriefcaseConnection, GeometricModelState } from "@itwin/core-frontend";
import { addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, initializeEditTools, insertLineElement, makeModelCode, saveBriefcaseChanges, transformElements } from "../Editing";
import { TestUtility } from "../TestUtility";

if (!ProcessDetector.isMobileAppFrontend) {
  describe("Model change monitoring", () => {
    let imodel: BriefcaseConnection;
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

    beforeEach(async () => {
      imodel = await BriefcaseConnection.openStandalone(filePath, OpenMode.ReadWrite);
      await addAllowedChannel(imodel, "shared");
    });

    afterEach(async () => {
      await imodel.close();
    });

    async function getBufferedChanges(func: () => Promise<void>): Promise<Set<string>> {
      const promise = new Promise<Set<string>>((resolve) => {
        imodel.onBufferedModelChanges.addOnce((modelIds) => {
          resolve(modelIds);
        });
      });

      await func();
      return promise;
    }

    describe("updates state", () => {
      let model: GeometricModelState;
      let elemId: string;

      beforeEach(async () => {
        const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
        const dictId = await imodel.models.getDictionaryModel();
        const categoryId = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictId, Guid.createValue(), { color: 0 });
        elemId = await insertLineElement(imodel, modelId, categoryId);

        // Make sure the event produced by saveChanges doesn't pollute our tests.
        await getBufferedChanges(async () => saveBriefcaseChanges(imodel));

        await imodel.models.load(modelId);
        model = imodel.models.getLoaded(modelId) as GeometricModelState;
        expect(model).toBeInstanceOf(GeometricModelState);
      });

      let zTranslation = 0;
      async function moveElement(): Promise<void> {
        const transform = Transform.createTranslationXYZ(0, 0, ++zTranslation);
        await transformElements(imodel, [elemId], transform);
        await saveBriefcaseChanges(imodel);
      }

      it("at transaction boundaries outside of a graphical editing scope", async () => {
        const prevGuid = model.geometryGuid;
        expect(prevGuid).not.toBeUndefined();

        let modelIds = await getBufferedChanges(async () => moveElement());
        expect(modelIds.size).toBe(1);
        expect(modelIds.has(model.id)).toBe(true);

        expect(imodel.models.getLoaded(model.id)).toBe(model);
        expect(model.geometryGuid).not.toBeUndefined();
        const newGuid = model.geometryGuid!;
        expect(newGuid).not.toBe(prevGuid);

        modelIds = await getBufferedChanges(async () => {
          await imodel.txns.reverseSingleTxn();
        });
        expect(modelIds.size).toBe(1);
        expect(modelIds.has(model.id)).toBe(true);
        expect(model.geometryGuid).toBe(prevGuid);

        modelIds = await getBufferedChanges(async () => {
          await imodel.txns.reinstateTxn();
        });
        expect(modelIds.size).toBe(1);
        expect(modelIds.has(model.id)).toBe(true);
        expect(model.geometryGuid).toBe(newGuid);
      });

      it("after exiting a graphical editing scope", async () => {
        let numBufferedChanges = 0;
        imodel.onBufferedModelChanges.addListener(() => ++numBufferedChanges);

        const prevGuid = model.geometryGuid;
        expect(prevGuid).not.toBeUndefined();

        const scope = await imodel.enterEditingScope();
        await moveElement();
        expect(model.geometryGuid).toBe(prevGuid);

        await imodel.txns.reverseSingleTxn();
        expect(model.geometryGuid).toBe(prevGuid);

        await imodel.txns.reinstateTxn();
        expect(model.geometryGuid).toBe(prevGuid);

        expect(numBufferedChanges).toBe(0);

        const modelIds = await getBufferedChanges(async () => scope.exit());
        expect(numBufferedChanges).toBe(1);
        expect(modelIds.size).toBe(1);
        expect(modelIds.has(model.id)).toBe(true);
        expect(model.geometryGuid).not.toBe(prevGuid);
        expect(model.geometryGuid).not.toBeUndefined();
      });
    });
  });
}





