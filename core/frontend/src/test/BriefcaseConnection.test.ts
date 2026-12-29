/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from "vitest";
import { CompressedId64Set, DbOpcode, Guid } from "@itwin/core-bentley";
import {
  BatchType, type ChangesetIndexAndId, getPullChangesIpcChannel, getPushChangesIpcChannel, type IpcListener, type ModelGeometryChanges, type RemoveFunction,
} from "@itwin/core-common";
import { Range3d, Transform } from "@itwin/core-geometry";
import { BriefcaseConnection, GenericAbortSignal, LockService, LockServiceFactory } from "../BriefcaseConnection";
import { IModelApp } from "../IModelApp";
import { IpcApp } from "../IpcApp";
import { IModelTileTree, TileLoadPriority } from "../tile/internal";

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

  describe("graphical editing notifications", () => {
    let connection: BriefcaseConnection;
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1).toJSON();
    const inserted = (...ids: string[]) => ({ ids: CompressedId64Set.compressIds(ids), ranges: ids.map(() => range) });

    beforeEach(async () => {
      connection = await openTestBriefcase({
        toggleGraphicalEditingScope: async (_key: string, enter: boolean) => enter,
        closeIModel: vi.fn(),
      });
    });

    afterEach(async () => connection.close());

    it("does not decode model ranges again for scene invalidation", async () => {
      const scope = await connection.enterEditingScope();
      const model = { id: "0x10", guid: Guid.createValue(), range, inserted: inserted("0x1") };
      using decode = vi.spyOn(Range3d, "fromJSON");
      scope.notifyGeometryChanged([model]);
      expect(decode).toHaveBeenCalledTimes(2); // One model and one element.
      await scope.exit();
    });

    it("iterates the latest change per ID in string order when older elements are edited later", async () => {
      const scope = await connection.enterEditingScope();
      const model = { id: "0x20", guid: Guid.createValue(), range };
      scope.notifyGeometryChanged([{ ...model, inserted: inserted("0x2", "0x10") }]);
      const changes = scope.getGeometryChangesForModel(model.id)!;
      expect(Array.from(changes, (change) => change.id)).toEqual(["0x10", "0x2"]);
      scope.notifyGeometryChanged([{ ...model, updated: inserted("0x1", "0x10"), deleted: CompressedId64Set.compressIds(["0x2"]) }]);
      expect(Array.from(changes, ({ id, type }) => [id, type])).toEqual([
        ["0x1", DbOpcode.Update], ["0x10", DbOpcode.Update], ["0x2", DbOpcode.Delete],
      ]);
      await scope.exit();
    });

    it("updates accumulated model metadata once per nonempty change and yields fresh notification ranges", async () => {
      const scope = await connection.enterEditingScope();
      const model = { id: "0x10", guid: Guid.createValue(), range };
      scope.notifyGeometryChanged([{ ...model, inserted: inserted("0x1") }]);
      const original = Array.from(scope.getGeometryChanges())[0];
      const clone = vi.spyOn(Range3d.prototype, "clone");
      const events: Array<Iterable<ModelGeometryChanges>> = [];
      scope.onGeometryChanges.addListener((changes) => events.push(changes));
      const changedRange = Range3d.createXYZXYZ(0, 0, 0, 2, 2, 2);
      const guid = Guid.createValue();
      scope.notifyGeometryChanged([{ id: model.id, guid, range: changedRange.toJSON(), inserted: inserted("0x2", "0x3") }]);
      scope.notifyGeometryChanged([model, { ...model, id: "0x20" }]);

      const [accumulated] = scope.getGeometryChanges();
      expect(accumulated.range).toBe(original.range);
      expect(accumulated.range).toEqual(changedRange);
      expect(accumulated.geometryGuid).toBe(guid);
      expect(clone.mock.calls.filter(([target]) => target === original.range)).toHaveLength(1);
      expect(scope.getGeometryChangesForModel("0x20")).toBeUndefined();
      expect(Array.from(accumulated.elements, (change) => change.id)).toEqual(["0x1", "0x2", "0x3"]);

      const [first] = events[0];
      first.range.setNull();
      const [element] = first.elements;
      if ("range" in element)
        element.range.setNull();

      const [again] = events[0];
      expect(again.range).toEqual(changedRange);
      expect(Array.from(again.elements, (change) => change.id)).toEqual(["0x2", "0x3"]);
      expect(Array.from(first.elements)[0]).toMatchObject({ range: Range3d.fromJSON(range) });
      expect(Array.from(events[1], (change) => change.id)).toEqual(["0x10", "0x20"]);
    });

    it("routes only the first matching delta to each tree across nested notifications", async () => {
      const scope = await connection.enterEditingScope();
      function createTree(modelId: string) {
        return new IModelTileTree({
          id: modelId, modelId, iModel: connection, location: Transform.createIdentity(), priority: TileLoadPriority.Primary, tileScreenSize: 512,
          options: { allowInstancing: true, edges: false, batchType: BatchType.Primary, is3d: true, timeline: undefined },
          rootTile: { contentId: "", range, maximumSize: 512, isLeaf: true },
        }, { edges: false, type: BatchType.Primary });
      }

      const first = createTree("0x10");
      const model = { id: first.modelId, guid: Guid.createValue(), range };
      const decode = vi.spyOn(Range3d, "fromJSON");
      scope.onGeometryChanges.addOnce(() => {
        scope.notifyGeometryChanged([{ ...model, id: "0x20", inserted: inserted("0x1") }]);
        // Only count decoding by the remaining tree listeners for the outer notification.
        decode.mockClear();
      });
      const nested = createTree("0x20");
      const last = createTree("0x30");
      const unrelated = { ...model, id: "0x40", range: Range3d.createXYZXYZ(0, 0, 0, 5, 5, 5).toJSON() };
      try {
        scope.notifyGeometryChanged([unrelated, model, { ...model, inserted: inserted("0x2") }, { ...model, id: last.modelId, inserted: inserted("0x3") }]);
        expect(decode).not.toHaveBeenCalledWith(unrelated.range);
        expect(first.tileState).toBe("dynamic");
        expect(first.dynamicElements).toEqual([]);
        expect(nested.dynamicElements).toEqual(["0x1"]);
        expect(last.dynamicElements).toEqual(["0x3"]);

        scope.notifyGeometryChanged([{ ...model, inserted: inserted("0x4") }]);
        expect(first.dynamicElements).toEqual(["0x4"]);
        await scope.exit();
        expect(last.tileState).toBe("static");
        expect(scope.onGeometryChanges.numberOfListeners).toBe(0);
      } finally {
        for (const tree of [first, nested, last])
          tree[Symbol.dispose]();
      }
    });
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
});
