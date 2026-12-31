/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from "vitest";
import { CompressedId64Set, Guid, UnexpectedErrors } from "@itwin/core-bentley";
import { BatchType, type ChangesetIndexAndId, Frustum, FrustumPlanes, getPullChangesIpcChannel, getPushChangesIpcChannel, type IpcListener, type RemoveFunction } from "@itwin/core-common";
import { Range3d, Transform } from "@itwin/core-geometry";
import { BriefcaseConnection, GenericAbortSignal, LockService, LockServiceFactory } from "../BriefcaseConnection";
import { IModelApp } from "../IModelApp";
import { IpcApp } from "../IpcApp";
import { type DynamicIModelTile, IModelTileTree, type TileDrawArgs, TileLoadPriority, TileRequest } from "../tile/internal";
import { openBlankViewport } from "./openBlankViewport";

type AbortSignalListener = (this: GenericAbortSignal, ev: any) => any;

class MockAbortSignal implements GenericAbortSignal {
  public readonly listeners = new Set<AbortSignalListener>();

  public addEventListener(_type: "abort", listener: AbortSignalListener) {
    this.listeners.add(listener);
  }

  public removeEventListener(_type: "abort", listener: AbortSignalListener) {
    this.listeners.delete(listener);
  }

  public abort() {
    this.listeners.forEach((listener) => listener.bind(this)(undefined));
  }
}

const testIModelId = "22222222-2222-2222-2222-222222222222";
const testKey = "test-key";

let addListenerSpy: MockInstance<(channel: string, handler: IpcListener) => RemoveFunction>;

/** Opens a connection whose IPC functions are the supplied fakes. Supply `Guid.empty` as `iTwinId` for a briefcase with no timeline. */
async function openTestBriefcase(ipcFunctions: object, iTwinId = "11111111-1111-1111-1111-111111111111"): Promise<BriefcaseConnection> {
  vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({
    openBriefcase: vi.fn().mockResolvedValue({
      key: testKey,
      rootSubject: { name: "test" },
      iTwinId,
      iModelId: testIModelId,
      changeset: { index: 1, id: "original-changeset-id" },
    }),
    ...ipcFunctions,
  } as any);

  return BriefcaseConnection.openFile({ fileName: "test.bim" });
}

/** Finds the progress listener registered for `channel`. `openFile` also registers unrelated listeners, so this must match by channel. */
function findProgressListener(channel: string): IpcListener | undefined {
  const call = addListenerSpy.mock.calls.find(([listenedChannel]) => listenedChannel === channel);
  return call?.[1];
}

describe("BriefcaseConnection", () => {
  beforeEach(async () => {
    await IModelApp.startup();

    addListenerSpy = vi.spyOn(IpcApp, "addListener").mockReturnValue(() => {});
    vi.spyOn(IpcApp, "removeListener").mockReturnValue(undefined);
  });

  afterEach(async () => {
    await IModelApp.shutdown();
    vi.restoreAllMocks();
  });

  it("locks property is properly initiliazed", async () => {
    const fakeBriefcaseProps = {
      key: testKey,
      rootSubject: { name: "test" },
      iTwinId: "00000000-0000-0000-0000-000000000000",
      iModelId: "00000000-0000-0000-0000-000000000000",
    };

    vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({
      openBriefcase: vi.fn().mockResolvedValue(fakeBriefcaseProps),
    } as any);

    const mockLockService: LockService = {
      getExclusiveForeignLocks: vi.fn(),
      getSharedForeignLocks: vi.fn(),
      checkElementLockAvailability: vi.fn(),
    };
    const lockServiceFactory: LockServiceFactory = vi.fn().mockResolvedValue(mockLockService);

    const connection = await BriefcaseConnection.openFile({ fileName: "test.bim" }, lockServiceFactory);

    expect(lockServiceFactory).toHaveBeenCalledExactlyOnceWith(connection);
    expect(connection.locks).toBe(mockLockService);
  });

  describe("close", () => {
    it("shares cleanup with concurrent calls and calls from onExiting and onClose", async () => {
      const closeIModel = vi.fn().mockResolvedValue(undefined);
      const toggleGraphicalEditingScope = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const connection = await openTestBriefcase({ closeIModel, toggleGraphicalEditingScope });
      const scope = await connection.enterEditingScope();
      let reentrant: Promise<void> | undefined;
      scope.onExiting.addListener(() => { reentrant = connection.close(); });
      let closeFromListener: Promise<void> | undefined;
      const onClose = vi.fn(() => { closeFromListener = connection.close(); });
      connection.onClose.addListener(onClose);

      expect(connection.isClosing).toBe(false);
      const closing = connection.close();
      expect(connection.isClosing).toBe(true);
      expect(connection.isClosed).toBe(false);
      expect(connection.close()).toBe(closing);
      await closing;

      expect(reentrant).toBe(closing);
      expect(closeFromListener).toBe(closing);
      expect(connection.isClosing).toBe(false);
      expect(connection.isClosed).toBe(true);
      await connection.close();
      expect(onClose).toHaveBeenCalledOnce();
      expect(closeIModel).toHaveBeenCalledExactlyOnceWith(testKey);
    });

    it("clears the editing scope when it is disposed during exit", async () => {
      const toggleGraphicalEditingScope = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const connection = await openTestBriefcase({ closeIModel: vi.fn(), toggleGraphicalEditingScope });
      const scope = await connection.enterEditingScope();

      const closing = connection.close();
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Legacy disposal clears the onExited listener before exit completes.
      scope.dispose();
      await closing;

      expect(connection.editingScope).toBeUndefined();
    });

    it("starts exiting the editing scope before another caller can exit it", async () => {
      const closeIModel = vi.fn().mockResolvedValue(undefined);
      const toggleGraphicalEditingScope = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const connection = await openTestBriefcase({ closeIModel, toggleGraphicalEditingScope });
      const scope = await connection.enterEditingScope();

      const [closing, exiting] = await Promise.allSettled([connection.close(), scope.exit()]);
      expect(closing.status).toBe("fulfilled");
      expect(exiting.status).toBe("rejected");
      expect(closeIModel).toHaveBeenCalledExactlyOnceWith(testKey);
    });

    it("shares a backend failure even after the frontend has closed", async () => {
      let rejectClose!: (error: Error) => void;
      const closeIModel = vi.fn().mockReturnValue(new Promise<void>((_, reject) => rejectClose = reject));
      const connection = await openTestBriefcase({ closeIModel });
      const closing = connection.close();
      await vi.waitFor(() => expect(closeIModel).toHaveBeenCalledOnce());
      expect(connection.isClosing).toBe(true);
      expect(connection.isClosed).toBe(true);
      const second = connection.close();
      const error = new Error("backend close failed");
      rejectClose(error);

      // At the first microtask where a fresh close can succeed, the original rejection must already be settled.
      for (let i = 0; i < 10 && connection.isClosing; i++)
        await Promise.resolve();

      expect(connection.isClosing).toBe(false);
      await expect(Promise.race([closing, connection.close()])).rejects.toBe(error);
      await expect(closing).rejects.toBe(error);
      await expect(second).rejects.toBe(error);
      await connection.close();
      expect(closeIModel).toHaveBeenCalledOnce();
    });

    it("retries closing after the backend fails to exit the editing scope", async () => {
      const error = new Error("failed to exit editing scope");
      const closeIModel = vi.fn().mockResolvedValue(undefined);
      const toggleGraphicalEditingScope = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(error).mockResolvedValueOnce(false);
      const connection = await openTestBriefcase({ closeIModel, toggleGraphicalEditingScope });
      const scope = await connection.enterEditingScope();
      const listenerCount = connection.txns.onModelsChanged.numberOfListeners;
      const onExited = vi.fn();
      scope.onExited.addListener(onExited);

      await expect(connection.close()).rejects.toBe(error);
      expect(connection.isClosing).toBe(false);
      expect(connection.isClosed).toBe(false);
      expect(connection.editingScope).toBe(scope);
      expect(scope.isDisposed).toBe(false);
      expect(connection.txns.onModelsChanged.numberOfListeners).toBe(listenerCount);
      expect(onExited).not.toHaveBeenCalled();
      expect(closeIModel).not.toHaveBeenCalled();
      await connection.close();
      expect(connection.editingScope).toBeUndefined();
      expect(scope.isDisposed).toBe(true);
      expect(onExited).toHaveBeenCalledOnce();
      expect(toggleGraphicalEditingScope).toHaveBeenLastCalledWith(testKey, false);
      expect(closeIModel).toHaveBeenCalledOnce();
    });
  });

  describe("pullChanges", () => {
    it("updates changeset and fires onChangesetChanged", async () => {
      const originalChangeset: ChangesetIndexAndId = { index: 1, id: "original-changeset-id" };
      const pulledChangeset: ChangesetIndexAndId = { index: 3, id: "pulled-changeset-id" };

      const fakeBriefcaseProps = {
        key: testKey,
        rootSubject: { name: "test" },
        iTwinId: "11111111-1111-1111-1111-111111111111",
        iModelId: "00000000-0000-0000-0000-000000000000",
        changeset: originalChangeset,
      };

      vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({
        openBriefcase: vi.fn().mockResolvedValue(fakeBriefcaseProps),
        pullChanges: vi.fn().mockResolvedValue(pulledChangeset),
      } as any);

      const connection = await BriefcaseConnection.openFile({ fileName: "test.bim" });

      expect(connection.changeset.index).toBe(originalChangeset.index);
      expect(connection.changeset.id).toBe(originalChangeset.id);

      const changesetChangedListener = vi.fn();
      const removeListener = connection.onChangesetChanged.addListener(changesetChangedListener);

      try {
        await connection.pullChanges();

        expect(connection.changeset.index).toBe(pulledChangeset.index);
        expect(connection.changeset.id).toBe(pulledChangeset.id);
        expect(changesetChangedListener).toHaveBeenCalledOnce();
        expect(changesetChangedListener).toHaveBeenCalledWith(originalChangeset);
      } finally {
        removeListener();
      }
    });

    it("forwards progress and cancellation options over IPC", async () => {
      const pullChanges = vi.fn().mockResolvedValue({ index: 3, id: "pulled-changeset-id" });
      const connection = await openTestBriefcase({ pullChanges, cancelPullChangesRequest: vi.fn() });

      await connection.pullChanges(5, {
        downloadProgressCallback: vi.fn(),
        progressInterval: 100,
        abortSignal: new MockAbortSignal(),
      });

      expect(pullChanges).toHaveBeenCalledWith("test-key", 5, {
        reportProgress: true,
        progressInterval: 100,
        enableCancellation: true,
      });
    });

    it("does not report progress or enable cancellation when no options are supplied", async () => {
      const pullChanges = vi.fn().mockResolvedValue({ index: 3, id: "pulled-changeset-id" });
      const connection = await openTestBriefcase({ pullChanges });

      await connection.pullChanges();

      expect(pullChanges).toHaveBeenCalledWith("test-key", undefined, {
        reportProgress: false,
        progressInterval: undefined,
        enableCancellation: false,
      });
      expect(findProgressListener(getPullChangesIpcChannel(testKey))).toBeUndefined();
    });

    it("relays progress events from the pull channel to the callback", async () => {
      let completePull!: (changeset: ChangesetIndexAndId) => void;
      const pullChanges = vi.fn().mockReturnValue(new Promise<ChangesetIndexAndId>((resolve) => completePull = resolve));
      const connection = await openTestBriefcase({ pullChanges });

      const downloadProgressCallback = vi.fn();
      const pullPromise = connection.pullChanges(undefined, { downloadProgressCallback });

      const progressListener = findProgressListener(getPullChangesIpcChannel(testKey));
      expect(progressListener).toBeDefined();

      progressListener!({} as Event, { loaded: 50, total: 100 });
      expect(downloadProgressCallback).toHaveBeenCalledWith({ loaded: 50, total: 100 });

      completePull({ index: 3, id: "pulled-changeset-id" });
      await pullPromise;
    });

    it("cancels the pull when the abort signal fires", async () => {
      let completePull!: (changeset: ChangesetIndexAndId) => void;
      const pullChanges = vi.fn().mockReturnValue(new Promise<ChangesetIndexAndId>((resolve) => completePull = resolve));
      const cancelPullChangesRequest = vi.fn().mockResolvedValue(undefined);
      const connection = await openTestBriefcase({ pullChanges, cancelPullChangesRequest });

      const abortSignal = new MockAbortSignal();
      const pullPromise = connection.pullChanges(undefined, { abortSignal });

      abortSignal.abort();
      expect(cancelPullChangesRequest).toHaveBeenCalledWith("test-key");

      completePull({ index: 3, id: "pulled-changeset-id" });
      await pullPromise;
    });

    it("removes listeners once the pull completes", async () => {
      const removeProgressListener = vi.fn();
      addListenerSpy.mockReturnValue(removeProgressListener);

      const pullChanges = vi.fn().mockResolvedValue({ index: 3, id: "pulled-changeset-id" });
      const connection = await openTestBriefcase({ pullChanges, cancelPullChangesRequest: vi.fn() });

      const abortSignal = new MockAbortSignal();
      await connection.pullChanges(undefined, { downloadProgressCallback: vi.fn(), abortSignal });

      expect(removeProgressListener).toHaveBeenCalled();
      expect(abortSignal.listeners.size).toBe(0);
    });

    it("removes listeners when the pull fails", async () => {
      const removeProgressListener = vi.fn();
      addListenerSpy.mockReturnValue(removeProgressListener);

      const pullChanges = vi.fn().mockRejectedValue(new Error("pull failed"));
      const connection = await openTestBriefcase({ pullChanges, cancelPullChangesRequest: vi.fn() });

      const abortSignal = new MockAbortSignal();
      await expect(connection.pullChanges(undefined, { downloadProgressCallback: vi.fn(), abortSignal })).rejects.toThrow("pull failed");

      expect(removeProgressListener).toHaveBeenCalled();
      expect(abortSignal.listeners.size).toBe(0);
    });

    it("registers no listeners when the briefcase has no timeline", async () => {
      const pullChanges = vi.fn();
      const connection = await openTestBriefcase({ pullChanges, cancelPullChangesRequest: vi.fn() }, Guid.empty);

      const abortSignal = new MockAbortSignal();
      await expect(connection.pullChanges(undefined, { downloadProgressCallback: vi.fn(), abortSignal })).rejects.toThrow("iModel has no timeline");

      expect(pullChanges).not.toHaveBeenCalled();
      expect(findProgressListener(getPullChangesIpcChannel(testKey))).toBeUndefined();
      expect(abortSignal.listeners.size).toBe(0);
    });
  });

  describe("pushChanges", () => {
    it("updates changeset and fires onChangesetChanged", async () => {
      const originalChangeset: ChangesetIndexAndId = { index: 1, id: "original-changeset-id" };
      const pushedChangeset: ChangesetIndexAndId = { index: 5, id: "pushed-changeset-id" };

      const fakeBriefcaseProps = {
        key: testKey,
        rootSubject: { name: "test" },
        iTwinId: "11111111-1111-1111-1111-111111111111",
        iModelId: "00000000-0000-0000-0000-000000000000",
        changeset: originalChangeset,
      };

      vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({
        openBriefcase: vi.fn().mockResolvedValue(fakeBriefcaseProps),
        pushChanges: vi.fn().mockResolvedValue(pushedChangeset),
      } as any);

      const connection = await BriefcaseConnection.openFile({ fileName: "test.bim" });

      expect(connection.changeset.index).toBe(originalChangeset.index);
      expect(connection.changeset.id).toBe(originalChangeset.id);

      const changesetChangedListener = vi.fn();
      const removeListener = connection.onChangesetChanged.addListener(changesetChangedListener);

      try {
        const result = await connection.pushChanges("test push");

        expect(result).toEqual(pushedChangeset);
        expect(connection.changeset.index).toBe(pushedChangeset.index);
        expect(connection.changeset.id).toBe(pushedChangeset.id);
        expect(changesetChangedListener).toHaveBeenCalledOnce();
        expect(changesetChangedListener).toHaveBeenCalledWith(originalChangeset);
      } finally {
        removeListener();
      }
    });

    it("forwards progress and cancellation options over IPC", async () => {
      const pushChanges = vi.fn().mockResolvedValue({ index: 5, id: "pushed-changeset-id" });
      const connection = await openTestBriefcase({ pushChanges, cancelPushChangesRequest: vi.fn() });

      await connection.pushChanges("test push", {
        downloadProgressCallback: vi.fn(),
        downloadProgressInterval: 100,
        abortSignal: new MockAbortSignal(),
      });

      expect(pushChanges).toHaveBeenCalledWith("test-key", "test push", {
        reportDownloadProgress: true,
        downloadProgressInterval: 100,
        enableCancellation: true,
      });
    });

    it("does not report progress or enable cancellation when no options are supplied", async () => {
      const pushChanges = vi.fn().mockResolvedValue({ index: 5, id: "pushed-changeset-id" });
      const connection = await openTestBriefcase({ pushChanges });

      await connection.pushChanges("test push");

      expect(pushChanges).toHaveBeenCalledWith("test-key", "test push", {
        reportDownloadProgress: false,
        downloadProgressInterval: undefined,
        enableCancellation: false,
      });
      expect(findProgressListener(getPushChangesIpcChannel(testKey))).toBeUndefined();
    });

    it("relays progress events from the push channel to the callback", async () => {
      let completePush!: (changeset: ChangesetIndexAndId) => void;
      const pushChanges = vi.fn().mockReturnValue(new Promise<ChangesetIndexAndId>((resolve) => completePush = resolve));
      const connection = await openTestBriefcase({ pushChanges });

      const downloadProgressCallback = vi.fn();
      const pushPromise = connection.pushChanges("test push", { downloadProgressCallback });

      const progressListener = findProgressListener(getPushChangesIpcChannel(testKey));
      expect(progressListener).toBeDefined();
      // The pull channel is used to report a pull's progress - a push must not listen on it.
      expect(findProgressListener(getPullChangesIpcChannel(testKey))).toBeUndefined();

      progressListener!({} as Event, { loaded: 50, total: 100 });
      expect(downloadProgressCallback).toHaveBeenCalledWith({ loaded: 50, total: 100 });

      completePush({ index: 5, id: "pushed-changeset-id" });
      await pushPromise;
    });

    it("cancels the push when the abort signal fires", async () => {
      let completePush!: (changeset: ChangesetIndexAndId) => void;
      const pushChanges = vi.fn().mockReturnValue(new Promise<ChangesetIndexAndId>((resolve) => completePush = resolve));
      const cancelPushChangesRequest = vi.fn().mockResolvedValue(undefined);
      const connection = await openTestBriefcase({ pushChanges, cancelPushChangesRequest });

      const abortSignal = new MockAbortSignal();
      const pushPromise = connection.pushChanges("test push", { abortSignal });

      abortSignal.abort();
      expect(cancelPushChangesRequest).toHaveBeenCalledWith("test-key");

      completePush({ index: 5, id: "pushed-changeset-id" });
      await pushPromise;
    });

    it("removes listeners once the push completes", async () => {
      const removeProgressListener = vi.fn();
      addListenerSpy.mockReturnValue(removeProgressListener);

      const pushChanges = vi.fn().mockResolvedValue({ index: 5, id: "pushed-changeset-id" });
      const connection = await openTestBriefcase({ pushChanges, cancelPushChangesRequest: vi.fn() });

      const abortSignal = new MockAbortSignal();
      await connection.pushChanges("test push", { downloadProgressCallback: vi.fn(), abortSignal });

      expect(removeProgressListener).toHaveBeenCalled();
      expect(abortSignal.listeners.size).toBe(0);
    });

    it("removes listeners when the push fails", async () => {
      const removeProgressListener = vi.fn();
      addListenerSpy.mockReturnValue(removeProgressListener);

      const pushChanges = vi.fn().mockRejectedValue(new Error("push failed"));
      const connection = await openTestBriefcase({ pushChanges, cancelPushChangesRequest: vi.fn() });

      const abortSignal = new MockAbortSignal();
      await expect(connection.pushChanges("test push", { downloadProgressCallback: vi.fn(), abortSignal })).rejects.toThrow("push failed");

      expect(removeProgressListener).toHaveBeenCalled();
      expect(abortSignal.listeners.size).toBe(0);
    });

    it("registers no listeners when the briefcase has no timeline", async () => {
      const pushChanges = vi.fn();
      const connection = await openTestBriefcase({ pushChanges, cancelPushChangesRequest: vi.fn() }, Guid.empty);

      const abortSignal = new MockAbortSignal();
      await expect(connection.pushChanges("description", { downloadProgressCallback: vi.fn(), abortSignal })).rejects.toThrow("iModel has no timeline");

      expect(pushChanges).not.toHaveBeenCalled();
      expect(findProgressListener(getPushChangesIpcChannel(testKey))).toBeUndefined();
      expect(abortSignal.listeners.size).toBe(0);
    });
  });

  describe("txns.onChangesDiscarded", () => {
    const discardedChangeset: ChangesetIndexAndId = { index: 1, id: "original-changeset-id" };

    it("is raised when the backend sends notifyChangesDiscarded", async () => {
      const connection = await openTestBriefcase({});
      const txnListener = findProgressListener(connection.txns.channelName);
      expect(txnListener).toBeDefined();

      const onDiscarded = vi.fn();
      connection.txns.onChangesDiscarded.addListener(onDiscarded);
      txnListener?.({} as any, "notifyChangesDiscarded", discardedChangeset);

      expect(onDiscarded).toHaveBeenCalledOnce();
      expect(onDiscarded).toHaveBeenCalledWith(discardedChangeset);
    });

    it("has its listeners cleared when txns is disposed", async () => {
      const connection = await openTestBriefcase({});
      connection.txns.onChangesDiscarded.addListener(vi.fn());
      expect(connection.txns.onChangesDiscarded.numberOfListeners).toBe(1);

      connection.txns[Symbol.dispose]();
      expect(connection.txns.onChangesDiscarded.numberOfListeners).toBe(0);
    });
  });

  describe("dynamic scene invalidation", () => {
    it("does not throw from TileAdmin.invalidateTileScenes on content-less root and dynamic tiles and defers active dynamic graphics", async () => {
      const connection = await openTestBriefcase({
        toggleGraphicalEditingScope: async (_key: string, enter: boolean) => enter,
        closeIModel: vi.fn(),
      });
      const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1).toJSON();
      const inserted = (...ids: string[]) => ({ ids: CompressedId64Set.compressIds(ids), ranges: ids.map(() => range) });
      const scope = await connection.enterEditingScope();
      using tree = new IModelTileTree({
        id: "0x10", modelId: "0x10", iModel: connection, location: Transform.createIdentity(), priority: TileLoadPriority.Primary, tileScreenSize: 512,
        options: { allowInstancing: true, edges: false, batchType: BatchType.Primary, is3d: true, timeline: undefined },
        rootTile: { contentId: "", range, maximumSize: 512, isLeaf: true },
      }, { edges: false, type: BatchType.Primary });
      using vp = openBlankViewport();
      const admin = IModelApp.tileAdmin;
      const unexpected = vi.spyOn(UnexpectedErrors, "handle");
      try {
        vp.renderFrame();
        admin.markTileUsed(tree.rootTile.usageMarker, vp);
        expect(vp.sceneValid).toBe(true);

        // Content-less IModelTileTree.RootTile must invalidate without invoking throwing tile.channel.
        admin.onTileLoad.raiseEvent(tree.rootTile);
        admin.onTileChildrenLoad.raiseEvent(tree.rootTile);
        expect(unexpected).not.toHaveBeenCalled();
        expect(vp.sceneValid).toBe(false);

        // Dynamic RootTile and ElementTile constructors raise onTileChildrenLoad and onTileLoad; neither may throw.
        vp.renderFrame();
        admin.markTileUsed(tree.rootTile.usageMarker, vp);
        expect(vp.sceneValid).toBe(true);
        const model = { id: tree.modelId, guid: Guid.createValue(), range };
        scope.notifyGeometryChanged([{ ...model, inserted: inserted("0x1", "0x2", "0x3") }]);
        expect(unexpected).not.toHaveBeenCalled();
        expect(vp.sceneValid).toBe(false);

        // A dynamic GraphicsTile completing while elementGraphicsRpc has active/pending work defers scene invalidation.
        const dynamicBranch = tree.rootTile.children![1] as DynamicIModelTile;
        const missing: TileRequest["tile"][] = [];
        dynamicBranch.selectTiles([], {
          location: Transform.createIdentity(),
          frustumPlanes: FrustumPlanes.fromFrustum(Frustum.fromRange(Range3d.createXYZXYZ(-10, -10, -10, 10, 10, 10))),
          markUsed: vi.fn(),
          insertMissing: (t: TileRequest["tile"]) => missing.push(t),
          getPixelSizeInMetersAtClosestPoint: () => 1,
        } as unknown as TileDrawArgs);
        expect(missing.length).toBe(3);

        const dynChannel = admin.channels.elementGraphicsRpc;
        const req = new TileRequest(missing[0], vp);
        missing[0].request = req;
        const pendingSpy = vi.spyOn(dynChannel, "numPending", "get").mockReturnValue(2);
        const scheduleSpy = vi.spyOn(vp, "scheduleDynamicSceneInvalidation");
        try {
          vp.renderFrame();
          admin.markTileUsed(tree.rootTile.usageMarker, vp);
          expect(vp.sceneValid).toBe(true);
          admin.onTileLoad.raiseEvent(missing[0]);
          expect(unexpected).not.toHaveBeenCalled();
          expect(scheduleSpy).toHaveBeenCalledTimes(1);
          expect(vp.sceneValid).toBe(true);
        } finally {
          missing[0].request = undefined;
          pendingSpy.mockRestore();
          scheduleSpy.mockRestore();
        }
      } finally {
        unexpected.mockRestore();
        await scope.exit();
        await connection.close();
      }
    });
  });
});
