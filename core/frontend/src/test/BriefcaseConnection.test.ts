/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from "vitest";
import { CompressedId64Set, DbOpcode, Guid, UnexpectedErrors } from "@itwin/core-bentley";
import {
  BatchType, type ChangesetIndexAndId, Frustum, FrustumPlanes, getPullChangesIpcChannel, getPushChangesIpcChannel, type IpcListener, type ModelGeometryChanges, type RemoveFunction,
} from "@itwin/core-common";
import { ClipMaskXYZRangePlanes, ClipShape, ClipVector, Range3d, Transform } from "@itwin/core-geometry";
import { BriefcaseConnection, GenericAbortSignal, LockService, LockServiceFactory } from "../BriefcaseConnection";
import { IModelApp } from "../IModelApp";
import { IpcApp } from "../IpcApp";
import { createPrimaryTileTreeReference, type DynamicIModelTile, IModelTileTree, type TileDrawArgs, TileLoadPriority, TileRequest, TileRequestChannels } from "../tile/internal";
import { PhysicalModelState } from "../ModelState";
import { SpatialViewState } from "../SpatialViewState";
import { getPreviousTileTree, retirePreviousTileTree } from "../Tiles";
import { MockRender } from "../internal/render/MockRender";
import { GraphicBranch } from "../render/GraphicBranch";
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

    function createTree(modelId: string) {
      return new IModelTileTree({
        id: modelId, modelId, iModel: connection, location: Transform.createIdentity(), priority: TileLoadPriority.Primary, tileScreenSize: 512,
        options: { allowInstancing: true, edges: false, batchType: BatchType.Primary, is3d: true, timeline: undefined },
        rootTile: { contentId: "", range, maximumSize: 512, isLeaf: true },
      }, { edges: false, type: BatchType.Primary });
    }

    it("keeps inserted and moved graphics visible through editing scope exit until the replacement tree is ready", async () => {
      const model = new PhysicalModelState({ id: "0x10", classFullName: "BisCore:PhysicalModel", modeledElement: { id: "0x10" } }, connection);
      const view = SpatialViewState.createBlank(connection, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
      const ref = createPrimaryTileTreeReference(view.iModelRefs.primary, model);
      const owner = ref.treeOwner;
      const tree = createTree(model.id);
      const { supplier } = [...connection.tiles].find((entry) => entry.owner === owner)!;
      using _load = vi.spyOn(supplier, "createTileTree").mockResolvedValue(tree);
      expect(await owner.loadTree()).toBe(tree);
      tree.staticBranch.setContent({ graphic: new MockRender.Graphic(), isLeaf: true });
      const scope = await connection.enterEditingScope();
      const change = { id: model.id, guid: Guid.createValue(), range };
      scope.notifyGeometryChanged([{ ...change, inserted: inserted("0x1"), updated: inserted("0x2"), deleted: CompressedId64Set.compressIds(["0x3"]) }]);
      connection.txns.onModelGeometryChanged.raiseEvent([change]);

      using vp = openBlankViewport();
      const missing = new Set<TileRequest["tile"]>();
      const graphics = new GraphicBranch();
      const createGraphicBranch = vi.fn(() => new MockRender.Graphic());
      const args = {
        context: { viewport: vp, createGraphicBranch, viewFlags: vp.viewFlags, renderSystem: IModelApp.renderSystem },
        location: Transform.createIdentity(), frustumPlanes: FrustumPlanes.createEmpty(), graphics,
        readyTiles: new Set(), touchedTiles: new Set(), markUsed: vi.fn(), markReady: vi.fn(),
        insertMissing: (tile: TileRequest["tile"]) => missing.add(tile), getPixelSizeInMetersAtClosestPoint: () => 1,
        processSelectedTiles: vi.fn(), drawGraphics: vi.fn(), addAppearanceProvider: vi.fn(), getPixelSize: () => 1, pixelSizeScaleFactor: 1, tileSizeModifier: 1,
      } as unknown as TileDrawArgs;
      const dynamic = tree.rootTile.children![1] as DynamicIModelTile;
      dynamic.selectTiles([], args);
      expect(missing.size).toBe(2);
      const edits = [...missing].map((tile) => {
        const graphic = new MockRender.Graphic();
        tile.setContent({ graphic, isLeaf: true });
        return graphic;
      });
      missing.clear();
      tree.draw(args);
      expect(graphics.entries[1]).toBe(edits[0]);
      expect(graphics.entries[2]).toBe(edits[1]);
      graphics.clear();
      createGraphicBranch.mockClear();

      const exiting = scope.exit();
      expect(tree.rootTile.children).toHaveLength(2);
      await exiting;
      expect(getPreviousTileTree(owner)).toBe(tree);
      tree.drawReadyStaticTiles(args);
      expect(graphics.entries).toHaveLength(3);
      expect(graphics.entries[1]).toBe(edits[0]);
      expect(graphics.entries[2]).toBe(edits[1]);
      expect(createGraphicBranch).toHaveBeenCalledWith(expect.anything(), expect.anything(), { appearanceProvider: dynamic.appearanceProvider });
      expect(tree.hiddenElements.sort()).toEqual(["0x2", "0x3"]);
      expect(missing.size).toBe(0);
      retirePreviousTileTree(owner);
      expect(tree.isDisposed).toBe(true);
      expect(dynamic.children).toBeUndefined();
    });

    it("retains an independent spatial scene but refreshes a user of the tree or a custom provider", () => {
      using tree = createTree("0x10");
      using vp = openBlankViewport();
      const admin = IModelApp.tileAdmin;
      vp.renderFrame();
      expect(vp.sceneValid).toBe(true);
      admin.onTileLoad.raiseEvent(tree.staticBranch);
      admin.onTileChildrenLoad.raiseEvent(tree.staticBranch);
      expect(vp.sceneValid).toBe(true);

      admin.markTileUsed(tree.rootTile.usageMarker, vp);
      admin.onTileLoad.raiseEvent(tree.staticBranch);
      expect(vp.sceneValid).toBe(false);
      vp.addTiledGraphicsProvider({ forEachTileTreeRef: () => {} });
      vp.renderFrame();
      expect(vp.sceneValid).toBe(true);
      admin.onTileChildrenLoad.raiseEvent(tree.staticBranch);
      expect(vp.sceneValid).toBe(false);
    });

    it("invalidates a linked model even before its tree has been marked used", async () => {
      using tree = createTree("0x10");
      using vp = openBlankViewport();
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected a spatial viewport");

      vp.renderFrame();
      using load = vi.spyOn(connection.models, "load");
      load.mockResolvedValue(undefined);
      const linked = refs.link({ iModel: connection, viewedModels: [tree.modelId] });
      await vi.waitFor(() => expect(linked.isLoadingComplete).toBe(true));
      vp.setValidScene();
      IModelApp.tileAdmin.onTileLoad.raiseEvent(tree.staticBranch);
      expect(vp.sceneValid).toBe(false);
      refs.unlink(linked);
    });

    it("does not throw from TileAdmin.invalidateTileScenes on content-less root and dynamic tiles and defers active dynamic graphics", async () => {
      const scope = await connection.enterEditingScope();
      using tree = createTree("0x10");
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
      }
    });

    it("cancels only superseded dynamic graphics by their dispatched IDs across two edits", async () => {
      const scope = await connection.enterEditingScope();
      using tree = createTree("0x10");
      using vp = openBlankViewport();
      const admin = IModelApp.tileAdmin;
      const ipcChannel = new TileRequestChannels(14, false).elementGraphicsRpc;
      const cancel = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({ ...IpcApp.appFunctionIpc, cancelElementGraphicsRequests: cancel });
      vi.spyOn(admin.channels.elementGraphicsRpc, "onActiveRequestCanceled").mockImplementation((request) => ipcChannel.onActiveRequestCanceled(request));
      let release!: () => void;
      const held = new Promise<undefined>((resolve) => { release = () => resolve(undefined); });
      const dispatch = vi.spyOn(admin, "requestElementGraphics").mockReturnValue(held);
      const model = { id: tree.modelId, guid: Guid.createValue(), range };
      const ids = Array.from({ length: 14 }, (_, i) => `0x${(i + 1).toString(16)}`);
      scope.notifyGeometryChanged([{ ...model, inserted: inserted(...ids) }]);
      const branch = tree.rootTile.children![1] as DynamicIModelTile;
      const select = () => {
        const missing: TileRequest["tile"][] = [];
        branch.selectTiles([], {
          location: Transform.createIdentity(), frustumPlanes: FrustumPlanes.fromFrustum(Frustum.fromRange(Range3d.createXYZXYZ(-1, -1, -1, 2, 2, 2))),
          markUsed: () => {}, insertMissing: (tile: TileRequest["tile"]) => missing.push(tile), getPixelSizeInMetersAtClosestPoint: () => 1,
        } as unknown as TileDrawArgs);
        return missing;
      };
      const requests = select().map((tile) => tile.request = new TileRequest(tile, vp));
      expect(requests).toHaveLength(14);
      const pending = requests.map(async (request) => request.dispatch(() => {}));
      const sent = dispatch.mock.calls.map(([, props]) => props.id);
      expect(new Set(sent).size).toBe(14);
      scope.notifyGeometryChanged([{ ...model, updated: inserted(...ids.slice(0, 13)) }]);
      for (const request of requests)
        request.cancel();
      const replacement = select()[0];
      expect(replacement.contentId).toBe(requests[0].tile.contentId);
      expect(replacement).not.toBe(requests[0].tile);
      let finish!: () => void;
      dispatch.mockReturnValueOnce(new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
      const current = replacement.request = new TileRequest(replacement, vp);
      const fresh = current.dispatch(() => {});
      expect(sent).not.toContain(dispatch.mock.calls[14][1].id);
      ipcChannel.processCancellations();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(connection.key, sent.slice(0, 13));
      release();
      await Promise.all(pending);
      expect(replacement.request).toBe(current);
      expect(replacement.isNotFound).toBe(false);
      finish();
      await fresh;
      await scope.exit();
    });

    it("extends dynamic bounds for interior moves and shrinks them when extremes move or disappear", async () => {
      const scope = await connection.enterEditingScope();
      using tree = createTree("0x10");
      const model = { id: tree.modelId, guid: Guid.createValue(), range };
      const box = (x: number) => Range3d.createXYZXYZ(x, x, x, x + 1, x + 1, x + 1).toJSON();
      scope.notifyGeometryChanged([{ ...model, inserted: { ...inserted("0x1", "0x2", "0x3"), ranges: [box(-5), box(0), box(5)] } }]);
      const bounds = tree.rootTile.children![1].range;
      const extend = vi.spyOn(bounds, "extendRange");
      const move = (id: string, x: number) => scope.notifyGeometryChanged([{ ...model, updated: { ...inserted(id), ranges: [box(x)] } }]);
      move("0x2", 2);
      expect(extend).toHaveBeenCalledTimes(1);
      expect(bounds).toEqual(Range3d.createXYZXYZ(-5, -5, -5, 6, 6, 6));
      move("0x2", 9);
      expect(bounds.high.x).toBe(10);
      move("0x1", 4);
      expect(bounds.low.y).toBe(4);
      scope.notifyGeometryChanged([{ ...model, deleted: CompressedId64Set.compressIds(["0x2"]) }]);
      expect(bounds.high.z).toBe(6);
      expect(tree.rootTile.range.high.z).toBe(6);
      await scope.exit();
    });

    it("culls dynamic groups in world coordinates but tests partial, clipped and unknown ranges individually", async () => {
      const scope = await connection.enterEditingScope();
      using tree = createTree("0x10");
      const model = { id: tree.modelId, guid: Guid.createValue(), range };
      const ids = Array.from({ length: 16 }, (_, i) => `0x${(i + 1).toString(16)}`);
      scope.notifyGeometryChanged([{ ...model, inserted: inserted(...ids) }]);
      const branch = tree.rootTile.children![1] as DynamicIModelTile;
      const view = Range3d.createXYZXYZ(9, -1, -1, 12, 2, 2);
      const frustumPlanes = FrustumPlanes.fromFrustum(Frustum.fromRange(view));
      const test = vi.spyOn(frustumPlanes, "computeFrustumContainment");
      const insertMissing = vi.fn();
      const select = (x: number, intersectionClip?: ClipVector) => {
        test.mockClear();
        insertMissing.mockClear();
        branch.selectTiles([], {
          location: Transform.createTranslationXYZ(x, 0, 0), frustumPlanes, intersectionClip,
          markUsed: vi.fn(), insertMissing, getPixelSizeInMetersAtClosestPoint: () => 1,
        } as unknown as TileDrawArgs);
        return insertMissing.mock.calls.length;
      };
      expect(select(0)).toBe(0);
      expect(test).toHaveBeenCalledTimes(1);
      expect(select(10)).toBe(16);
      expect(test).toHaveBeenCalledTimes(1);
      const clip = ClipVector.create([ClipShape.createBlock(view, ClipMaskXYZRangePlanes.All)]);
      expect(select(10, clip)).toBe(0);

      const update = (box: Range3d) => scope.notifyGeometryChanged([{ ...model, updated: { ...inserted(ids[0]), ranges: [box.toJSON()] } }]);
      update(Range3d.createXYZXYZ(10, 0, 0, 11, 1, 1));
      expect(select(0)).toBe(1);
      update(Range3d.createNull());
      using planes = vi.spyOn(frustumPlanes, "planes", "get");
      select(0);
      expect(test).toHaveBeenCalledTimes(1); // Only the null range requires the general test.
      expect(planes).toHaveBeenCalledTimes(15); // Each remaining translated box was tested separately.
      update(Range3d.fromJSON(range));
      expect(select(0)).toBe(0);
      expect(test).toHaveBeenCalledTimes(1);
      await scope.exit();
    });

    it("skips offscreen element groups and refreshes their bounds after moves, inserts and deletes", async () => {
      const scope = await connection.enterEditingScope();
      using tree = createTree("0x10");
      const model = { id: tree.modelId, guid: Guid.createValue(), range };
      const ids = Array.from({ length: 256 }, (_, i) => `0x${(i + 256).toString(16)}`);
      const box = (x: number) => Range3d.createXYZXYZ(x, 0, 0, x + 1, 1, 1).toJSON();
      // Interleave positions so grouping adjacent IDs would fail to reject any block.
      const position = (i: number) => (i * 107) % ids.length;
      scope.notifyGeometryChanged([{ ...model, inserted: { ...inserted(...ids), ranges: ids.map((_, i) => box(position(i) * 2)) } }]);
      const branch = tree.rootTile.children![1] as DynamicIModelTile;
      const frustumPlanes = FrustumPlanes.fromFrustum(Frustum.fromRange(Range3d.createXYZXYZ(125, -1, -1, 132, 2, 2)));
      using tests = vi.spyOn(frustumPlanes, "computeFrustumContainment");
      const select = () => {
        const requested: string[] = [];
        branch.selectTiles([], {
          location: Transform.createTranslationXYZ(1, 0, 0), frustumPlanes,
          markUsed: () => {},
          insertMissing: (tile: { parent: { contentId: string } }) => requested.push(tile.parent.contentId),
          getPixelSizeInMetersAtClosestPoint: () => 1,
        } as unknown as TileDrawArgs);
        return requested;
      };
      const visible = ids.filter((_, i) => position(i) >= 62 && position(i) <= 65);
      expect(select()).toEqual(visible);
      expect(tests.mock.calls.length).toBeLessThan(ids.length / 2);
      scope.notifyGeometryChanged([{ ...model, updated: { ...inserted(ids[0], visible[0]), ranges: [box(128), box(0)] } }]);
      expect(select()).toEqual([ids[0], ...visible.slice(1)]);
      scope.notifyGeometryChanged([{ ...model, inserted: { ...inserted("0x1000"), ranges: [box(130)] } }]);
      expect(select()).toEqual([ids[0], "0x1000", ...visible.slice(1)]);
      scope.notifyGeometryChanged([{ ...model, deleted: CompressedId64Set.compressIds([ids[0]]) }]);
      expect(select()).toEqual(["0x1000", ...visible.slice(1)]);
      await scope.exit();
    });

    it("routes only the first matching delta to each tree across nested notifications", async () => {
      const scope = await connection.enterEditingScope();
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
