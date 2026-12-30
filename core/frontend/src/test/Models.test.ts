/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { describe, expect, it, Mock, vi } from "vitest";
import { BriefcaseConnection } from "../BriefcaseConnection";
import { _attachToBriefcase } from "../common/internal/Symbols";
import { IModelConnection } from "../IModelConnection";
import { BeEvent, IModelStatus } from "@itwin/core-bentley";
import { Range3d, Range3dProps } from "@itwin/core-geometry";
import { ModelExtentsProps } from "@itwin/core-common";

/* eslint-disable @typescript-eslint/dot-notation */

describe("IModelConnection.Models", () => {
  describe("queryExtents", () => {
    const bbox = Object.fromEntries(
      new Array(48).fill(0).map((value, index) => [index, value])
    );

    const extents = Range3d.fromArrayBuffer((new Uint8Array(Object.values(bbox))).buffer);

    const changedBbox = { ...bbox, 0: 1 };
    const changedExtents = Range3d.fromArrayBuffer((new Uint8Array(Object.values(changedBbox))).buffer);

    it("should get an extent from the cache", async () => {
      const modelId = "0x1";
      const fakeValue = {
        /* eslint-disable @typescript-eslint/naming-convention */
        ECInstanceId: modelId,
        bbox,
        /* eslint-enable @typescript-eslint/naming-convention */
      }

      const nextSpy = vi.fn()
        .mockResolvedValueOnce({ done: false, value: fakeValue })
        .mockResolvedValueOnce({ done: true });

      const ecsqlReaderFake = createEcsqlFake(nextSpy);

      const createQueryReaderMock = vi.fn()
        .mockReturnValueOnce(ecsqlReaderFake);

      const iModelConnectionFake = createIModelConnectionFake(createQueryReaderMock);

      const models = new IModelConnection.Models(iModelConnectionFake);

      expect(models["_loadedExtents"]).to.be.empty;

      const firstResult = await models.queryExtents(modelId);
      expect(firstResult).to.not.be.empty;
      expectExtent(firstResult[0], modelId, extents);
      expect(models["_loadedExtents"].size).to.be.equal(1);
      expect(nextSpy).toHaveBeenCalledTimes(2);

      const secondResult = await models.queryExtents(modelId);
      expect(secondResult).to.not.be.empty;
      expectExtent(secondResult[0], modelId, extents);
      expect(nextSpy).toHaveBeenCalledTimes(2);
    });

    it("should remove extents from cache that have been modified", async () => {
      const modelIds = ["0x1", "0x2", "0x3"]
      const fakeValues = [{
        /* eslint-disable @typescript-eslint/naming-convention */
        ECInstanceId: modelIds[0],
        bbox,
      }, {
        ECInstanceId: modelIds[1],
        bbox,
      }, {
        ECInstanceId: modelIds[2],
        bbox,
        /* eslint-enable @typescript-eslint/naming-convention */
      }];

      let callCount = 0;
      const nextSpy = vi.fn(async () => {
        if (callCount < fakeValues.length) {
          return { done: false, value: fakeValues[callCount++] };
        }
        return { done: true };
      });

      const ecsqlReaderFake = createEcsqlFake(nextSpy);

      const createQueryReaderMock = vi.fn()
        .mockReturnValueOnce(ecsqlReaderFake);

      const onModelGeometryChanged = new BeEvent<(changes: { id: string }[]) => void>();

      const iModelConnectionFake = {
        isBriefcaseConnection: () => true,
        createQueryReader: createQueryReaderMock,
        isOpen: true,
        txns: {
          onModelGeometryChanged,
        },
      } as unknown as IModelConnection;

      const models = new IModelConnection.Models(iModelConnectionFake);
      models[_attachToBriefcase](iModelConnectionFake as BriefcaseConnection); // as opening a briefcase does
      expect(models["_loadedExtents"]).to.be.empty;

      const firstResult = await models.queryExtents(modelIds);
      expect(firstResult).to.not.be.empty;
      expectExtent(firstResult[0], modelIds[0], extents);
      expectExtent(firstResult[1], modelIds[1], extents);
      expectExtent(firstResult[2], modelIds[2], extents);
      expect(models["_loadedExtents"].size).to.be.equal(modelIds.length);
      expect(nextSpy).toHaveBeenCalledTimes(modelIds.length + 1);

      const secondResult = await models.queryExtents(modelIds);
      expect(secondResult).to.not.be.empty;
      expectExtent(secondResult[0], modelIds[0], extents);
      expectExtent(secondResult[1], modelIds[1], extents);
      expectExtent(secondResult[2], modelIds[2], extents);
      expect(nextSpy).toHaveBeenCalledTimes(modelIds.length + 1);
      expect(onModelGeometryChanged.numberOfListeners).to.be.equal(1);

      onModelGeometryChanged.raiseEvent([{ id: modelIds[0] }, { id: modelIds[1] }]);
      expect(models["_loadedExtents"].size).to.be.equal(1);
      expect(models["_loadedExtents"].get(modelIds[2])).to.not.be.undefined;
    });

    it("should keep removing modified extents from cache while other iModels are opened and closed", async () => {
      const modelId = "0x1";
      const nextSpy = vi.fn()
        // eslint-disable-next-line @typescript-eslint/naming-convention
        .mockResolvedValueOnce({ done: false, value: { ECInstanceId: modelId, bbox } })
        .mockResolvedValueOnce({ done: true });
      const { iModelConnectionFake, onModelGeometryChanged } = createBriefcaseConnectionFake(vi.fn().mockReturnValueOnce(createEcsqlFake(nextSpy)));
      const otherIModel = createIModelConnectionFake();

      const models = openBriefcaseFake(iModelConnectionFake);
      await models.queryExtents(modelId);
      expect(models["_loadedExtents"].size).to.be.equal(1);
      expect(onModelGeometryChanged.numberOfListeners).to.be.equal(1);

      IModelConnection.onClose.raiseEvent(otherIModel);
      expect(onModelGeometryChanged.numberOfListeners).to.be.equal(1);

      IModelConnection.onOpen.raiseEvent(otherIModel);
      expect(onModelGeometryChanged.numberOfListeners).to.be.equal(1);

      onModelGeometryChanged.raiseEvent([{ id: modelId }]);
      expect(models["_loadedExtents"]).to.be.empty;
    });

    it("should not give stale extents to a listener added once the briefcase is open", async () => {
      const modelId = "0x1";
      const nextSpy = vi.fn()
        /* eslint-disable @typescript-eslint/naming-convention */
        .mockResolvedValueOnce({ done: false, value: { ECInstanceId: modelId, bbox } })
        .mockResolvedValueOnce({ done: true })
        .mockResolvedValueOnce({ done: false, value: { ECInstanceId: modelId, bbox: changedBbox } })
        .mockResolvedValueOnce({ done: true });
        /* eslint-enable @typescript-eslint/naming-convention */
      const createQueryReaderMock = vi.fn().mockReturnValue(createEcsqlFake(nextSpy));
      const { iModelConnectionFake, onModelGeometryChanged } = createBriefcaseConnectionFake(createQueryReaderMock);
      const models = openBriefcaseFake(iModelConnectionFake);

      // An application reacts to a geometry change by asking for the new extents. It subscribes before it has ever
      // asked for extents, so nothing it did could have put the cache's own listener ahead of this one.
      let extentsSeenByListener: Promise<ModelExtentsProps[]> | undefined;
      onModelGeometryChanged.addListener(() => {
        extentsSeenByListener = models.queryExtents(modelId);
      });

      expectExtent((await models.queryExtents(modelId))[0], modelId, extents);
      expect(createQueryReaderMock).toHaveBeenCalledTimes(1);

      onModelGeometryChanged.raiseEvent([{ id: modelId }]);

      expect(extentsSeenByListener).toBeDefined();
      expectExtent((await extentsSeenByListener!)[0], modelId, changedExtents);
      expect(createQueryReaderMock).toHaveBeenCalledTimes(2);
    });

    it("should not listen to the events raised for every iModel", async () => {
      const numOnOpenListeners = IModelConnection.onOpen.numberOfListeners;
      const numOnCloseListeners = IModelConnection.onClose.numberOfListeners;

      const { iModelConnectionFake } = createBriefcaseConnectionFake(vi.fn().mockReturnValue(createEcsqlFake(vi.fn().mockResolvedValue({ done: true }))));
      const models = openBriefcaseFake(iModelConnectionFake);
      await models.queryExtents("0x1");

      expect(IModelConnection.onOpen.numberOfListeners).to.be.equal(numOnOpenListeners);
      expect(IModelConnection.onClose.numberOfListeners).to.be.equal(numOnCloseListeners);
    });

    it("should not cache extents with invalid Id64", async () => {
      const modelIds = "ivalidId64";

      const iModelConnectionFake = createIModelConnectionFake()

      const models = new IModelConnection.Models(iModelConnectionFake);

      expect(models["_loadedExtents"]).to.be.empty;

      const result = await models.queryExtents(modelIds);
      expect(result).to.not.be.empty;
      expectExtent(result[0], "0", Range3d.createNull(), IModelStatus.InvalidId);
      expect(models["_loadedExtents"]).to.be.empty;
    });

    it("should cache extents of geometric models without elements", async () => {
      const modelId = "0x1";

      const extentsQueryNextSpy = vi.fn()
        .mockResolvedValueOnce({ done: true });

      const extentsEcsqlReaderFake = createEcsqlFake(extentsQueryNextSpy);

      const fakeValue = {
        /* eslint-disable @typescript-eslint/naming-convention */
        ECInstanceId: modelId,
        isGeometricModel: true,
        /* eslint-enable @typescript-eslint/naming-convention */
      }

      const modelExistenceQueryNextSpy = vi.fn()
        .mockResolvedValueOnce({ done: false, value: fakeValue })
        .mockResolvedValueOnce({ done: true });

      const modelExistenceEcsqlReaderFake = createEcsqlFake(modelExistenceQueryNextSpy);

      const createQueryReaderMock = vi.fn()
        .mockReturnValueOnce(extentsEcsqlReaderFake)
        .mockReturnValueOnce(modelExistenceEcsqlReaderFake);

      const iModelConnectionFake = createIModelConnectionFake(createQueryReaderMock);

      const models = new IModelConnection.Models(iModelConnectionFake);

      expect(models["_loadedExtents"]).to.be.empty;

      const firstResult = await models.queryExtents(modelId);
      expect(firstResult).to.not.be.empty;
      expectExtent(firstResult[0], modelId, Range3d.createNull(), IModelStatus.Success);
      expect(models["_loadedExtents"].size).to.be.equal(1);
      expect(extentsQueryNextSpy).toHaveBeenCalledTimes(1);
      expect(modelExistenceQueryNextSpy).toHaveBeenCalledTimes(2);

      const secondResult = await models.queryExtents(modelId);
      expect(secondResult).to.not.be.empty;
      expectExtent(secondResult[0], modelId, Range3d.createNull(), IModelStatus.Success);
      expect(extentsQueryNextSpy).toHaveBeenCalledTimes(1);
      expect(modelExistenceQueryNextSpy).toHaveBeenCalledTimes(2);
    });

    it("should cache extents of non geometric models", async () => {
      const modelId = "0x1";

      const extentsQueryNextSpy = vi.fn()
        .mockResolvedValueOnce({ done: true });

      const extentsEcsqlReaderFake = createEcsqlFake(extentsQueryNextSpy);

      const fakeValue = {
        /* eslint-disable @typescript-eslint/naming-convention */
        ECInstanceId: modelId,
        isGeometricModel: false,
        /* eslint-enable @typescript-eslint/naming-convention */
      }

      const modelExistenceQueryNextSpy = vi.fn()
        .mockResolvedValueOnce({ done: false, value: fakeValue })
        .mockResolvedValueOnce({ done: true });

      const modelExistenceEcsqlReaderFake = createEcsqlFake(modelExistenceQueryNextSpy);

      const createQueryReaderMock = vi.fn()
        .mockReturnValueOnce(extentsEcsqlReaderFake)
        .mockReturnValueOnce(modelExistenceEcsqlReaderFake);

      const iModelConnectionFake = createIModelConnectionFake(createQueryReaderMock);

      const models = new IModelConnection.Models(iModelConnectionFake);

      expect(models["_loadedExtents"]).to.be.empty;

      const firstResult = await models.queryExtents(modelId);
      expect(firstResult).to.not.be.empty;
      expectExtent(firstResult[0], modelId, Range3d.createNull(), IModelStatus.WrongModel);
      expect(models["_loadedExtents"].size).to.be.equal(1);
      expect(extentsQueryNextSpy).toHaveBeenCalledTimes(1);
      expect(modelExistenceQueryNextSpy).toHaveBeenCalledTimes(2);

      const secondResult = await models.queryExtents(modelId);
      expect(secondResult).to.not.be.empty;
      expectExtent(secondResult[0], modelId, Range3d.createNull(), IModelStatus.WrongModel);
      expect(extentsQueryNextSpy).toHaveBeenCalledTimes(1);
      expect(modelExistenceQueryNextSpy).toHaveBeenCalledTimes(2);
    });

    it("should cache extents of not found geometric models", async () => {
      const modelId = "0x1";

      const extentsQueryNextSpy = vi.fn()
        .mockResolvedValueOnce({ done: true });

      const extentsQueryEcsqlReaderFake = createEcsqlFake(extentsQueryNextSpy);

      const modelExistenceQueryNextSpy = vi.fn()
        .mockResolvedValueOnce({ done: true });

      const modelExistenceEcsqlReaderFake = createEcsqlFake(modelExistenceQueryNextSpy);

      const createQueryReaderMock = vi.fn()
        .mockReturnValueOnce(extentsQueryEcsqlReaderFake)
        .mockReturnValueOnce(modelExistenceEcsqlReaderFake);

      const iModelConnectionFake = createIModelConnectionFake(createQueryReaderMock);

      const models = new IModelConnection.Models(iModelConnectionFake);

      expect(models["_loadedExtents"]).to.be.empty;

      const firstResult = await models.queryExtents(modelId);
      expect(firstResult).to.not.be.empty;
      expectExtent(firstResult[0], modelId, Range3d.createNull(), IModelStatus.NotFound);
      expect(models["_loadedExtents"].size).to.be.equal(1);
      expect(extentsQueryNextSpy).toHaveBeenCalledTimes(1);
      expect(modelExistenceQueryNextSpy).toHaveBeenCalledTimes(1);

      const secondResult = await models.queryExtents(modelId);
      expect(secondResult).to.not.be.empty;
      expectExtent(secondResult[0], modelId, Range3d.createNull(), IModelStatus.NotFound);
      expect(extentsQueryNextSpy).toHaveBeenCalledTimes(1);
      expect(modelExistenceQueryNextSpy).toHaveBeenCalledTimes(1);
    });

    function createEcsqlFake(nextFake: Mock) {
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: nextFake,
      };
    }

    function createIModelConnectionFake(createQueryReaderMock?: Mock, isBriefcaseConnection = false): IModelConnection {
      return {
        isBriefcaseConnection: () => isBriefcaseConnection,
        createQueryReader: createQueryReaderMock,
        isOpen: true,
      } as unknown as IModelConnection;
    }

    function createBriefcaseConnectionFake(createQueryReaderMock: Mock) {
      const onModelGeometryChanged = new BeEvent<(changes: { id: string }[]) => void>();
      const iModelConnectionFake = {
        isBriefcaseConnection: () => true,
        createQueryReader: createQueryReaderMock,
        isOpen: true,
        txns: { onModelGeometryChanged },
      } as unknown as IModelConnection;

      return { iModelConnectionFake, onModelGeometryChanged };
    }

    /** Create the fake's models the way opening a briefcase does. */
    function openBriefcaseFake(iModelConnectionFake: IModelConnection): IModelConnection.Models {
      const models = new IModelConnection.Models(iModelConnectionFake);
      models[_attachToBriefcase](iModelConnectionFake as BriefcaseConnection);
      IModelConnection.onOpen.raiseEvent(iModelConnectionFake);
      return models;
    }

    function expectExtent(extent: ModelExtentsProps, expectedId: string, expectedExtents: Range3dProps, expectedStatus = IModelStatus.Success) {
      expect(extent.id).to.be.equal(expectedId);
      expect(extent.status).to.be.equal(expectedStatus);
      expect(extent.extents).to.be.deep.equal(expectedExtents);
    }
  });
});