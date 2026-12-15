/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Point3d, Range3d, Transform, Vector3d } from "@itwin/core-geometry";
import { IModelStatus } from "@itwin/core-bentley";
import { IModelError, IModelTileRpcInterface, RpcOperation, TileContentSource } from "@itwin/core-common";
import { IpcApp } from "../../IpcApp";
import { IModelConnection } from "../../IModelConnection";
import { IModelApp } from "../../IModelApp";
import { SpatialViewState } from "../../SpatialViewState";
import { ScreenViewport, Viewport } from "../../Viewport";
import { MockRender } from "../../internal/render/MockRender";
import { RenderGraphic } from "../../render/RenderGraphic";
import { RenderMemory } from "../../render/RenderMemory";
import { CesiumEndpointFailure, computeCesiumTokenTimeoutInterval, getCesiumAccessClient, getCesiumAccessTokenAndEndpointUrl, getCesiumOSMBuildingsUrl, getCesiumTerrainEndpointErrorDescription, getCesiumTerrainProvider, GpuMemoryLimit, GpuMemoryLimits, resolveCesiumTerrainEndpoint, Tile, TileAdmin, TileContent, TiledGraphicsProvider, TileDrawArgs, TileLoadPriority, TileRequest, TileTree, TileTreeOwner, TileTreeReference, TileTreeSupplier } from "../../tile/internal";
import { createBlankConnection } from "../createBlankConnection";
import { CesiumAccessClient, CesiumAssetEndpoint } from "../../CesiumAccessClient";

describe("TileAdmin", () => {
  it("falls back to RPC for older IPC handlers but propagates real tile errors", async () => {
    const admin = new TileAdmin(false, undefined);
    const content = new Uint8Array([1]);
    const client = { generateTileContent: vi.fn().mockResolvedValue(TileContentSource.Backend), retrieveTileContent: vi.fn().mockResolvedValue(content) };
    const requestTileContent = vi.fn().mockRejectedValueOnce(new IModelError(IModelStatus.NoContent, "not implemented for this tile"))
      .mockRejectedValueOnce(new IModelError(IModelStatus.FunctionNotFound, "Method not found on IpcHandler"));
    using _lookup = vi.spyOn(RpcOperation, "lookup").mockReturnValue({ policy: {} } as RpcOperation);
    using _rpc = vi.spyOn(IModelTileRpcInterface, "getClient").mockReturnValue(client as unknown as IModelTileRpcInterface);
    using _ipc = vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({ requestTileContent } as unknown as typeof IpcApp.appFunctionIpc);
    using _valid = vi.spyOn(IpcApp, "isValid", "get").mockReturnValue(true);
    const tile = { contentId: "tile", iModelTree: { id: "tree", iModel: { getRpcProps: () => ({ key: "local" }) } } } as Parameters<TileAdmin["generateTileContent"]>[0];
    try {
      await expect(admin.generateTileContent(tile)).rejects.toMatchObject({ errorNumber: IModelStatus.NoContent });
      await expect(admin.generateTileContent(tile)).resolves.toBe(content);
      await expect(admin.generateTileContent(tile)).resolves.toBe(content);
      expect(requestTileContent).toHaveBeenCalledTimes(2);
      expect(client.generateTileContent).toHaveBeenCalledTimes(2);
    } finally {
      admin.onShutDown();
    }
  });

  it("batches concurrent element graphics IPC requests, isolates per-item errors, and falls back to RPC on FunctionNotFound", async () => {
    const admin = new TileAdmin(false, undefined);
    const bytesA = new Uint8Array([10]);
    const bytesB = new Uint8Array([20]);
    const bytesRpc = new Uint8Array([30]);
    const client = {
      generateTileContent: vi.fn(),
      requestElementGraphics: vi.fn().mockResolvedValue(bytesRpc),
    };
    const requestElementGraphicsBatch = vi.fn()
      .mockResolvedValueOnce([bytesA, { error: "Element Id 0x2 not found", errorNumber: IModelStatus.BadRequest }, bytesB])
      .mockRejectedValueOnce(new IModelError(IModelStatus.FunctionNotFound, "Method not found on IpcHandler"));
    using _lookup = vi.spyOn(RpcOperation, "lookup").mockReturnValue({ policy: {} } as RpcOperation);
    using _rpc = vi.spyOn(IModelTileRpcInterface, "getClient").mockReturnValue(client as unknown as IModelTileRpcInterface);
    using _ipc = vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({ requestElementGraphicsBatch } as unknown as typeof IpcApp.appFunctionIpc);
    using _valid = vi.spyOn(IpcApp, "isValid", "get").mockReturnValue(true);
    const imodel = { getRpcProps: () => ({ key: "local" }) } as unknown as IModelConnection;
    const req = (id: string) => ({ id, elementId: id, toleranceLog10: -2 });
    try {
      const [r1, r2, r3] = await Promise.allSettled([
        admin.requestElementGraphics(imodel, req("0x1")),
        admin.requestElementGraphics(imodel, req("0x2")),
        admin.requestElementGraphics(imodel, req("0x3")),
      ]);
      expect(requestElementGraphicsBatch).toHaveBeenCalledTimes(1);
      expect(requestElementGraphicsBatch.mock.calls[0][1]).toHaveLength(3);
      expect(r1).toEqual({ status: "fulfilled", value: bytesA });
      expect(r2.status).toBe("rejected");
      expect(r3).toEqual({ status: "fulfilled", value: bytesB });

      // Older IPC backend without requestElementGraphicsBatch falls back to RPC and disables batching.
      await expect(admin.requestElementGraphics(imodel, req("0x4"))).resolves.toBe(bytesRpc);
      await expect(admin.requestElementGraphics(imodel, req("0x5"))).resolves.toBe(bytesRpc);
      expect(requestElementGraphicsBatch).toHaveBeenCalledTimes(2);
      expect(client.requestElementGraphics).toHaveBeenCalledTimes(2);
    } finally {
      admin.onShutDown();
    }
  });

  it("rejects every queued request if the iModel closes before IPC fallback", async () => {
    const admin = new TileAdmin(false, undefined);
    const closed = new IModelError(IModelStatus.BadRequest, "iModel is closed");
    const getRpcProps = vi.fn().mockReturnValueOnce({ key: "local" }).mockImplementation(() => { throw closed; });
    const iModel = { getRpcProps } as unknown as IModelConnection;
    const requestElementGraphicsBatch = vi.fn().mockRejectedValue(new IModelError(IModelStatus.FunctionNotFound, "Missing method"));
    using _lookup = vi.spyOn(RpcOperation, "lookup").mockReturnValue({ policy: {} } as RpcOperation);
    using _rpc = vi.spyOn(IModelTileRpcInterface, "getClient").mockReturnValue({ requestElementGraphics: vi.fn() } as unknown as IModelTileRpcInterface);
    using _ipc = vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({ requestElementGraphicsBatch } as unknown as typeof IpcApp.appFunctionIpc);
    using _valid = vi.spyOn(IpcApp, "isValid", "get").mockReturnValue(true);
    try {
      const requests = ["0x1", "0x2"].map(async (id) => admin.requestElementGraphics(iModel, { id, elementId: id, toleranceLog10: -2 }));
      expect(await Promise.allSettled(requests)).toEqual(requests.map(() => ({ status: "rejected", reason: closed })));
      expect(requestElementGraphicsBatch).toHaveBeenCalledTimes(1);
    } finally {
      admin.onShutDown();
    }
  });

  describe("memory limit configuration", () => {
    function expectLimits(admin: TileAdmin, limit: GpuMemoryLimit, maxBytes: number | undefined): void {
      expect(admin.gpuMemoryLimit).toEqual(limit);
      expect(admin.maxTotalTileContentBytes).toEqual(maxBytes);
    }

    function expectAdmin(isMobile: boolean, limits: GpuMemoryLimit | GpuMemoryLimits | undefined, expectedLimit: GpuMemoryLimit, expectedMaxBytes: number | undefined): TileAdmin {
      const admin = new TileAdmin(isMobile, undefined, undefined !== limits ? { gpuMemoryLimits: limits } : undefined);
      expectLimits(admin, expectedLimit, expectedMaxBytes);
      return admin;
    }

    const mobileLimits = TileAdmin.mobileGpuMemoryLimits;
    const desktopLimits = TileAdmin.nonMobileGpuMemoryLimits;
    const desktopUndefinedLimit = TileAdmin.nonMobileUndefinedGpuMemoryLimit;
    const keys: Array<"relaxed" | "default" | "aggressive"> = ["relaxed", "default", "aggressive"];

    it("defaults to 'default' on mobile", () => {
      expectAdmin(true, undefined, "default", mobileLimits.default);
    });

    it("defaults to desktopUndefinedLimit on desktop", () => {
      expectAdmin(false, undefined, desktopUndefinedLimit, desktopUndefinedLimit);
    });

    it("can be specified at initialization", () => {
      for (const isMobile of [true, false]) {
        const limits = isMobile ? mobileLimits : desktopLimits;
        for (const key of keys)
          expectAdmin(isMobile, key, key, limits[key]);

        expectAdmin(isMobile, "none", "none", undefined);

        for (const numBytes of [0, 1024, 1024 * 1024, 1024 * 1024 * 1024 * 4])
          expectAdmin(isMobile, numBytes, numBytes, numBytes);
      }
    });

    it("can be changed after initialization", () => {
      for (const isMobile of [true, false]) {
        const limits = isMobile ? mobileLimits : desktopLimits;
        const admin = expectAdmin(isMobile, "default", "default", limits.default);

        for (const key of keys) {
          admin.gpuMemoryLimit = key;
          expectLimits(admin, key, limits[key]);
        }

        admin.gpuMemoryLimit = "none";
        expectLimits(admin, "none", undefined);

        for (const numBytes of [0, 1024, 1024 * 1024, 1024 * 1024 * 1024 * 4]) {
          admin.gpuMemoryLimit = numBytes;
          expectLimits(admin, numBytes, numBytes);
        }
      }
    });

    it("cannot be less than zero bytes", () => {
      expectAdmin(false, -100, 0, 0);
    });

    it("defaults to 'none' for invalid input", () => {
      expectAdmin(false, "invalid" as unknown as GpuMemoryLimit, "none", undefined);
    });

    it("uses different number of bytes on mobile vs desktop", () => {
      const limits = { mobile: 1234, nonMobile: 5678 };
      expectAdmin(false, limits, 5678, 5678);
      expectAdmin(true, limits, 1234, 1234);
    });
  });

  describe("enforces memory limits", () => {
    class TestGraphic extends RenderGraphic {
      public constructor(private _size: number) {
        super();
      }

      public dispose() {
        this._size = 0;
      }

      public collectStatistics(stats: RenderMemory.Statistics) {
        if (this._size > 0)
          stats.addTexture(this._size);
      }

      public unionRange() { }
    }

    class TestTile extends Tile {
      private readonly _contentSize: number;
      public retainMemory = false;
      public visible = true;

      public constructor(tileTree: TileTree, contentSize: number, retainMemory = false) {
        super({
          contentId: contentSize.toString(),
          range: new Range3d(0, 0, 0, 1, 1, 1),
          maximumSize: 42,
        }, tileTree);

        this._contentSize = contentSize;
        this.retainMemory = retainMemory;

        if (contentSize === 0)
          this.setIsReady();
      }

      protected _loadChildren(resolve: (children: Tile[] | undefined) => void): void {
        resolve(undefined);
      }

      public get channel() {
        return IModelApp.tileAdmin.channels.getForHttp("test-tile");
      }

      public async requestContent(): Promise<TileRequest.Response> {
        return Promise.resolve("content");
      }

      public async readContent(): Promise<TileContent> {
        return { graphic: new TestGraphic(this._contentSize), isLeaf: true };
      }

      public override freeMemory(): void {
        if (!this.retainMemory)
          super.freeMemory();
      }

      public computeBytesUsed(): number {
        const stats = new RenderMemory.Statistics();
        this.collectStatistics(stats);
        return stats.totalBytes;
      }
    }

    class TestTree extends TileTree {
      private static _nextId = 0;
      public readonly treeId: number;
      public readonly contentSize: number;
      private readonly _rootTile: TestTile;

      public constructor(contentSize: number, iModel: IModelConnection, retainMemory = false) {
        super({
          iModel,
          id: (++TestTree._nextId).toString(),
          modelId: "0",
          location: Transform.createIdentity(),
          priority: TileLoadPriority.Primary,
        });

        this.treeId = TestTree._nextId;
        this.contentSize = contentSize;
        this._rootTile = new TestTile(this, contentSize, retainMemory);
      }

      public get rootTile(): TestTile { return this._rootTile; }
      public get is3d() { return true; }
      public get maxDepth() { return undefined; }
      public get viewFlagOverrides() { return {}; }

      protected _selectTiles(args: TileDrawArgs): Tile[] {
        const tiles = [];
        const tile = this.rootTile;
        if (tile.visible) {
          if (tile.isReady)
            tiles.push(tile);
          else
            args.insertMissing(tile);
        }

        return tiles;
      }

      public draw(args: TileDrawArgs) {
        const tiles = this.selectTiles(args);
        for (const tile of tiles)
          tile.drawGraphics(args);

        args.drawGraphics();
      }

      public prune() { }
    }

    class Supplier implements TileTreeSupplier {
      public compareTileTreeIds(lhs: TestTree, rhs: TestTree): number {
        return lhs.treeId - rhs.treeId;
      }

      public async createTileTree(tree: TestTree): Promise<TileTree | undefined> {
        return Promise.resolve(tree);
      }
    }

    const supplier = new Supplier();

    class TestRef extends TileTreeReference {
      private readonly _owner: TileTreeOwner;

      public constructor(tree: TestTree) {
        super();
        this._owner = tree.iModel.tiles.getTileTreeOwner(tree, supplier);
      }

      public get treeOwner() { return this._owner; }
    }

    class Provider implements TiledGraphicsProvider {
      public readonly refs: TileTreeReference[] = [];

      public forEachTileTreeRef(_vp: Viewport, func: (ref: TileTreeReference) => void): void {
        for (const ref of this.refs)
          func(ref);
      }

      public getReferences() { return this.refs; }

      public async loadAllTrees(): Promise<void> {
        let allLoaded = true;
        for (const ref of this.refs) {
          if (undefined === ref.treeOwner.load()) {
            allLoaded = false;
            break;
          }
        }

        if (allLoaded)
          return;

        await new Promise<void>((resolve: any) => setTimeout(resolve, 10));
        return this.loadAllTrees();
      }
    }

    function isLinked(tile: Tile): boolean {
      return undefined !== tile.previous || undefined !== tile.next;
    }

    let imodel1: IModelConnection;
    let imodel2: IModelConnection;

    beforeEach(async () => {
      await MockRender.App.startup();
      IModelApp.stopEventLoop();
      imodel1 = createBlankConnection("imodel1");
      imodel2 = createBlankConnection("imodel2");
    });

    afterEach(async () => {
      await imodel1.close();
      await imodel2.close();
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    const viewDiv = document.createElement("div");
    viewDiv.style.width = viewDiv.style.height = "100px";
    document.body.appendChild(viewDiv);

    function createViewport(imodel: IModelConnection): Viewport {
      const view = SpatialViewState.createBlank(imodel, new Point3d(), new Vector3d(1, 1, 1));
      return ScreenViewport.create(viewDiv, view);
    }

    async function render(...viewports: Viewport[]): Promise<void> {
      const loadTrees = new Array<Promise<void>>();
      for (const viewport of viewports) {
        for (const p of viewport.tiledGraphicsProviders) {
          loadTrees.push((p as Provider).loadAllTrees());
        }
      }

      await Promise.all(loadTrees);

      const loadTiles = async (): Promise<void> => {
        for (const viewport of viewports) {
          viewport.invalidateScene();
          viewport.renderFrame();
        }

        IModelApp.tileAdmin.process();

        for (const viewport of viewports) {
          if (viewport.numRequestedTiles > 0) {
            await new Promise<void>((resolve: any) => setTimeout(resolve, 10));
            return loadTiles();
          }
        }
      };

      return loadTiles();
    }

    function expectSelectedTiles(viewport: Viewport, tiles: Tile[]): void {
      const selected = IModelApp.tileAdmin.getTilesForUser(viewport)?.selected;
      if (selected) {
        for (const tile of tiles)
          expect(selected.has(tile)).toBe(true);
      } else {
        expect(tiles.length).toEqual(0);
      }
    }

    function addTilesToViewport(viewport: Viewport, ...contentSizes: number[]): TestTile[] {
      const tiles = [];
      const provider = new Provider();
      viewport.addTiledGraphicsProvider(provider);

      for (const contentSize of contentSizes) {
        const tree = new TestTree(contentSize, viewport.iModel);
        tiles.push(tree.rootTile);
        provider.refs.push(new TestRef(tree));
      }

      return tiles;
    }

    it("updates LRU list as tile contents are loaded and unloaded", async () => {
      const trees = [];
      const provider = new Provider();
      for (let i = 0; i < 5; i++) {
        trees[i] = new TestTree(i, imodel1);
        provider.refs.push(new TestRef(trees[i]));
      }

      const tiles = trees.map((x) => x.rootTile);
      for (const tile of tiles) {
        expect(tile.isReady).toEqual((tile.tree as TestTree).contentSize === 0);
        expect(tile.hasGraphics).toBe(false);
        expect(isLinked(tile)).toBe(false);
      }

      const viewport = createViewport(imodel1);
      viewport.addTiledGraphicsProvider(provider);
      await render(viewport);

      expectSelectedTiles(viewport, tiles);
      const admin = IModelApp.tileAdmin;
      expect(admin.totalTileContentBytes).toEqual(1 + 2 + 3 + 4);

      for (let i = 0; i < 5; i++) {
        const tile = tiles[i];
        const expectGraphics = 0 !== i;
        expect(tile.isReady).toBe(true);
        expect(tile.hasGraphics).toEqual(expectGraphics);
        expect(isLinked(tile)).toEqual(expectGraphics);
      }

      tiles[1].visible = tiles[4].visible = false;
      await render(viewport);

      expectSelectedTiles(viewport, [tiles[0], tiles[2], tiles[3]]);
      expect(admin.totalTileContentBytes).toEqual(1 + 2 + 3 + 4);
      admin.freeMemory();
      expect(admin.totalTileContentBytes).toEqual(1 + 2 + 3 + 4);

      admin.gpuMemoryLimit = 0;
      admin.freeMemory();
      expect(admin.totalTileContentBytes).toEqual(2 + 3);

      tiles[2].freeMemory();
      expect(isLinked(tiles[2])).toBe(false);
      expect(admin.totalTileContentBytes).toEqual(3);

      trees[3][Symbol.dispose]();
      expect(isLinked(tiles[3])).toBe(false);
      expect(admin.totalTileContentBytes).toEqual(0);
    });

    it("disposes of non-selected tiles' contents to satisfy memory limit", async () => {
      const admin = IModelApp.tileAdmin;
      admin.gpuMemoryLimit = 0;

      const viewport = createViewport(imodel1);
      const tiles = addTilesToViewport(viewport, 1, 10, 100, 1000, 10000);

      await render(viewport);

      expectSelectedTiles(viewport, tiles);
      expect(admin.totalTileContentBytes).toEqual(11111);
      admin.freeMemory();
      expect(admin.totalTileContentBytes).toEqual(11111);

      tiles[0].visible = tiles[4].visible = false;
      await render(viewport);
      expectSelectedTiles(viewport, [tiles[1], tiles[2], tiles[3]]);
      expect(admin.totalTileContentBytes).toEqual(1110);

      tiles[2].visible = tiles[3].visible = false;
      await render(viewport);
      expectSelectedTiles(viewport, [tiles[1]]);
      expect(admin.totalTileContentBytes).toEqual(10);

      tiles[1].visible = false;
      await render(viewport);
      expectSelectedTiles(viewport, []);
      expect(admin.totalTileContentBytes).toEqual(0);

      expect(tiles.some((x) => x.computeBytesUsed() > 0)).toBe(false);
    });

    it("frees only enough memory to satisfy memory limit", async () => {
      const admin = IModelApp.tileAdmin;
      admin.gpuMemoryLimit = 200;

      const viewport = createViewport(imodel1);
      const tiles = addTilesToViewport(viewport, 99, 99, 99);
      await render(viewport);

      expectSelectedTiles(viewport, tiles);
      expect(admin.totalTileContentBytes).toEqual(99 * 3);

      for (const tile of tiles)
        tile.visible = false;

      await render(viewport);
      expectSelectedTiles(viewport, []);
      expect(admin.totalTileContentBytes).toEqual(99 * 2);

      admin.gpuMemoryLimit = 100;
      await render(viewport);
      expect(admin.totalTileContentBytes).toEqual(99);

      admin.gpuMemoryLimit = 98;
      await render(viewport);
      expect(admin.totalTileContentBytes).toEqual(0);
    });

    it("does not free selected tiles to satisfy memory limit", async () => {
      const admin = IModelApp.tileAdmin;
      admin.gpuMemoryLimit = 0;

      const viewport = createViewport(imodel1);
      const tiles = addTilesToViewport(viewport, 1, 2, 3);

      await render(viewport);
      expectSelectedTiles(viewport, tiles);
      expect(admin.totalTileContentBytes).toEqual(1 + 2 + 3);
      admin.freeMemory();
      expect(admin.totalTileContentBytes).toEqual(1 + 2 + 3);
      expect(tiles.some((x) => x.computeBytesUsed() <= 0)).toBe(false);
    });

    it("retains tiles that decline to dispose their content", async () => {
      const admin = IModelApp.tileAdmin;
      admin.gpuMemoryLimit = 0;
      const viewport = createViewport(imodel1);
      const tiles = addTilesToViewport(viewport, 1, 10, 100);
      for (const tile of tiles)
        tile.retainMemory = true;

      await render(viewport);
      expectSelectedTiles(viewport, tiles);
      expect(admin.totalTileContentBytes).toEqual(111);

      for (const tile of tiles)
        tile.visible = false;

      await render(viewport);
      expectSelectedTiles(viewport, []);
      expect(admin.totalTileContentBytes).toEqual(111);
      expect(tiles.some((x) => !isLinked(x))).toBe(false);

      tiles[0].retainMemory = tiles[2].retainMemory = false;
      await render(viewport);
      expect(admin.totalTileContentBytes).toEqual(10);
      expect(isLinked(tiles[0])).toBe(false);
      expect(tiles[0].computeBytesUsed()).toEqual(0);
      expect(isLinked(tiles[2])).toBe(false);
      expect(tiles[2].computeBytesUsed()).toEqual(0);
      expect(isLinked(tiles[1])).toBe(true);
      expect(tiles[1].computeBytesUsed()).toEqual(10);

      tiles[1].retainMemory = false;
      await render(viewport);
      expect(admin.totalTileContentBytes).toEqual(0);
    });

    it("manages memory across multiple viewports", async () => {
      const admin = IModelApp.tileAdmin;
      admin.gpuMemoryLimit = 0;
      const trees = [new TestTree(1, imodel1), new TestTree(10, imodel1), new TestTree(100, imodel1)];
      const tiles = trees.map((x) => x.rootTile);

      const vp1 = createViewport(imodel1);
      const p1 = new Provider();
      p1.refs.push(new TestRef(trees[0]));
      p1.refs.push(new TestRef(trees[1]));
      vp1.addTiledGraphicsProvider(p1);

      const vp2 = createViewport(imodel2);
      const p2 = new Provider();
      p2.refs.push(new TestRef(trees[1]));
      p2.refs.push(new TestRef(trees[2]));
      vp2.addTiledGraphicsProvider(p2);

      await render(vp1);
      await render(vp2);

      expectSelectedTiles(vp1, [tiles[0], tiles[1]]);
      expectSelectedTiles(vp2, [tiles[1], tiles[2]]);
      expect(admin.totalTileContentBytes).toEqual(111);

      for (const tile of tiles)
        tile.visible = false;

      await render(vp1);
      expectSelectedTiles(vp1, []);
      expectSelectedTiles(vp2, [tiles[1], tiles[2]]);
      expect(admin.totalTileContentBytes).toEqual(110);
      expect(isLinked(tiles[0])).toBe(false);
      expect(isLinked(tiles[1])).toBe(true);
      expect(isLinked(tiles[2])).toBe(true);

      await render(vp2);
      expectSelectedTiles(vp2, []);
      expect(admin.totalTileContentBytes).toEqual(0);
      expect(isLinked(tiles[1])).toBe(false);
      expect(isLinked(tiles[2])).toBe(false);
    });

    it("removes tiles when viewport is disposed of", async () => {
      const admin = IModelApp.tileAdmin;
      admin.gpuMemoryLimit = 0;
      const vp1 = createViewport(imodel1);
      const vp2 = createViewport(imodel2);
      const tile1 = addTilesToViewport(vp1, 1)[0];
      const tile2 = addTilesToViewport(vp2, 10)[0];
      await render(vp1);
      await render(vp2);

      expect(isLinked(tile1)).toBe(true);
      expect(isLinked(tile2)).toBe(true);
      expect(admin.totalTileContentBytes).toEqual(11);

      // Disposing the viewport marks all previously-selected tiles as no longer selected by it - but they remain in the LRU list.
      vp1[Symbol.dispose]();
      expect(isLinked(tile1)).toBe(true);
      expect(isLinked(tile2)).toBe(true);
      expect(admin.totalTileContentBytes).toEqual(11);
      admin.process();
      expect(isLinked(tile1)).toBe(false);
      expect(isLinked(tile2)).toBe(true);
      expect(admin.totalTileContentBytes).toEqual(10);

      vp2[Symbol.dispose]();
      expect(isLinked(tile2)).toBe(true);
      expect(admin.totalTileContentBytes).toEqual(10);
      admin.process();
      expect(isLinked(tile2)).toBe(false);
      expect(admin.totalTileContentBytes).toEqual(0);
    });

    it("removes all tiles when iModel is closed", async () => {
      const vp1 = createViewport(imodel1);
      const vp2 = createViewport(imodel2);
      const tile1 = addTilesToViewport(vp1, 1)[0];
      const tile2 = addTilesToViewport(vp2, 10)[0];
      await render(vp1);
      await render(vp2);

      expect(isLinked(tile1)).toBe(true);
      expect(isLinked(tile2)).toBe(true);
      expect(IModelApp.tileAdmin.totalTileContentBytes).toEqual(11);

      await imodel1.close();
      expect(isLinked(tile1)).toBe(false);
      expect(isLinked(tile2)).toBe(true);
      expect(IModelApp.tileAdmin.totalTileContentBytes).toEqual(10);

      await imodel2.close();
      expect(isLinked(tile2)).toBe(false);
      expect(IModelApp.tileAdmin.totalTileContentBytes).toEqual(0);
    });

    it("removes all tiles when IModelApp is shut down", async () => {
      const viewport = createViewport(imodel1);
      const tile = addTilesToViewport(viewport, 100)[0];
      await render(viewport);
      expect(IModelApp.tileAdmin.totalTileContentBytes).toEqual(100);
      expect(isLinked(tile)).toBe(true);

      await MockRender.App.shutdown();
      expect(IModelApp.tileAdmin.totalTileContentBytes).toEqual(0);
      expect(isLinked(tile)).toBe(false);
    });
  });

  describe("canAccessCesium", () => {
    const mockCesiumAccess: CesiumAccessClient = {
      async getAssetEndpoint(_assetId: string): Promise<CesiumAssetEndpoint> {
        return { accessToken: "token", url: "https://example.com/" };
      },
    };

    it("returns false when neither cesiumIonKey nor cesiumAccess is configured", () => {
      const admin = new TileAdmin(false, undefined, undefined);
      expect(admin.canAccessCesium).toBe(false);
    });

    it("returns true when cesiumIonKey is configured", () => {
      const admin = new TileAdmin(false, undefined, { cesiumIonKey: "my-ion-key" });
      expect(admin.canAccessCesium).toBe(true);
    });

    it("returns true when cesiumAccess is configured", () => {
      const admin = new TileAdmin(false, undefined, { cesiumAccess: mockCesiumAccess });
      expect(admin.canAccessCesium).toBe(true);
    });

    it("returns true when both cesiumIonKey and cesiumAccess are configured", () => {
      const admin = new TileAdmin(false, undefined, { cesiumIonKey: "my-ion-key", cesiumAccess: mockCesiumAccess });
      expect(admin.canAccessCesium).toBe(true);
    });
  });

  describe("getCesiumAccessClient", () => {
    afterEach(async () => {
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    it("returns a default client fallback when only cesiumIonKey is configured", async () => {
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key" } });
      // getCesiumAccessClient returns cesiumAccess ?? new CesiumIonClient() internally.
      // With no cesiumAccess registered, it must hand back a usable fallback client (not undefined).
      expect(IModelApp.tileAdmin.cesiumAccess).toBeUndefined();
      const client = getCesiumAccessClient();
      expect(client).toBeDefined();
      // The fallback must implement the CesiumAccessClient contract.
      expect(typeof client.getAssetEndpoint).toBe("function");
    });

    it("returns the registered cesiumAccess client when configured", async () => {
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(_assetId: string): Promise<CesiumAssetEndpoint> {
          return { accessToken: "token", url: "https://example.com" };
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumAccess: mockAccess } });
      expect(getCesiumAccessClient()).toBe(mockAccess);
    });

    it("cesiumAccess takes precedence over cesiumIonKey when both are configured", async () => {
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(_assetId: string): Promise<CesiumAssetEndpoint> {
          return { accessToken: "token", url: "https://example.com" };
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key", cesiumAccess: mockAccess } });
      // getCesiumAccessClient() must return the registered client, not a CesiumIonClient fallback
      expect(getCesiumAccessClient()).toBe(mockAccess);
    });
  });

  describe("getCesiumOSMBuildingsUrl", () => {
    afterEach(async () => {
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    it("returns undefined when no Cesium access is configured", async () => {
      await MockRender.App.startup({ tileAdmin: {} });
      expect(getCesiumOSMBuildingsUrl()).toBeUndefined();
    });

    it("returns a keyless URL when only cesiumIonKey is configured", async () => {
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key" } });
      const url = getCesiumOSMBuildingsUrl();
      expect(url).toBeDefined();
      // URL is always keyless — key is resolved internally by CesiumIonClient at fetch time
      expect(url).toMatch(/^\$CesiumIonAsset=\d+:$/);
    });

    it("returns a keyless URL when cesiumAccess is configured", async () => {
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(_assetId: string): Promise<CesiumAssetEndpoint> {
          return { accessToken: "token", url: "https://example.com/" };
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumAccess: mockAccess } });
      const url = getCesiumOSMBuildingsUrl();
      expect(url).toBeDefined();
      // keyless: ends with colon and empty key
      expect(url).toMatch(/^\$CesiumIonAsset=\d+:$/);
    });
  });

  describe("computeCesiumTokenTimeoutInterval", () => {
    const defaultMs = 30 * 60 * 1000;
    const minMs = 60 * 1000;

    it("falls back to the default interval when expiry is unknown", () => {
      expect(computeCesiumTokenTimeoutInterval(undefined).milliseconds).toEqual(defaultMs);
    });

    it("falls back to the default interval when expiry is an invalid Date", () => {
      // An invalid Date's getTime() is NaN; without a guard this would disable refresh entirely.
      expect(computeCesiumTokenTimeoutInterval(new Date("not-a-date")).milliseconds).toEqual(defaultMs);
    });

    it("clamps an already-expired token to the minimum interval", () => {
      expect(computeCesiumTokenTimeoutInterval(new Date(Date.now() - 60_000)).milliseconds).toEqual(minMs);
    });

    it("clamps a near-immediate expiry to the minimum interval", () => {
      // Without clamping this would re-resolve the endpoint on essentially every tile read.
      expect(computeCesiumTokenTimeoutInterval(new Date(Date.now() + 100)).milliseconds).toEqual(minMs);
    });

    it("honors a valid future expiry", () => {
      const tenMinutes = 10 * 60 * 1000;
      const result = computeCesiumTokenTimeoutInterval(new Date(Date.now() + tenMinutes)).milliseconds;
      // Allow a small tolerance for the elapsed time between Date.now() calls.
      expect(result).toBeGreaterThan(tenMinutes - 5_000);
      expect(result).toBeLessThanOrEqual(tenMinutes);
    });
  });

  describe("getCesiumTerrainProvider", () => {
    afterEach(async () => {
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    const terrainOpts = { exaggeration: 1, wantSkirts: false, wantNormals: false };

    it("returns undefined when the access client cannot resolve an endpoint", async () => {
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(): Promise<CesiumAssetEndpoint | undefined> {
          return undefined;
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumAccess: mockAccess } });
      expect(await getCesiumTerrainProvider(terrainOpts)).toBeUndefined();
    });
  });

  describe("getCesiumTerrainEndpointErrorDescription", () => {
    afterEach(async () => {
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    it("maps each failure to its localized message", async () => {
      await MockRender.App.startup();
      const expected: Array<[CesiumEndpointFailure, string]> = [
        ["missingKey", "MissingCesiumToken"],
        ["rejected", "InvalidCesiumToken"],
        ["unavailable", "TerrainServiceUnavailable"],
      ];
      for (const [failure, key] of expected)
        expect(getCesiumTerrainEndpointErrorDescription(failure)).toEqual(IModelApp.localization.getLocalizedString(`iModelJs:BackgroundMap.${key}`));
    });
  });

  describe("resolveCesiumTerrainEndpoint", () => {
    afterEach(async () => {
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    it("reports a missing key when no Cesium access is configured", async () => {
      await MockRender.App.startup({ tileAdmin: {} });
      expect(await resolveCesiumTerrainEndpoint("1")).toEqual({ failure: "missingKey" });
    });

    it("reports the service as unavailable when a custom access client fails", async () => {
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(): Promise<CesiumAssetEndpoint | undefined> {
          return undefined;
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key", cesiumAccess: mockAccess } });
      expect(await resolveCesiumTerrainEndpoint("1")).toEqual({ failure: "unavailable" });
    });

    it("reports the service as unavailable when a custom access client throws", async () => {
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(): Promise<CesiumAssetEndpoint | undefined> {
          throw new TypeError("Failed to fetch");
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumAccess: mockAccess } });
      expect(await resolveCesiumTerrainEndpoint("1")).toEqual({ failure: "unavailable" });
    });

    it("returns the endpoint from a custom access client", async () => {
      const endpoint: CesiumAssetEndpoint = { accessToken: "tok", url: "https://example.com/" };
      const mockAccess: CesiumAccessClient = {
        async getAssetEndpoint(): Promise<CesiumAssetEndpoint | undefined> {
          return endpoint;
        },
      };
      await MockRender.App.startup({ tileAdmin: { cesiumAccess: mockAccess } });
      expect(await resolveCesiumTerrainEndpoint("1")).toEqual({ endpoint });
    });
  });

  describe("getCesiumAccessTokenAndEndpointUrl", () => {
    afterEach(async () => {
      vi.restoreAllMocks();
      if (IModelApp.initialized)
        await MockRender.App.shutdown();
    });

    it("reports a missing key when no Cesium Ion key is configured", async () => {
      await MockRender.App.startup({ tileAdmin: {} });
      expect(await getCesiumAccessTokenAndEndpointUrl("1")).toEqual({ failure: "missingKey" });
    });

    it("reports the service as unavailable when the network request fails", async () => {
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key" } });
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
      expect(await getCesiumAccessTokenAndEndpointUrl("1")).toEqual({ failure: "unavailable" });
    });

    for (const status of [401, 403, 404]) {
      it(`reports a rejected key for HTTP ${status}`, async () => {
        await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "bad-key" } });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status }));
        expect(await getCesiumAccessTokenAndEndpointUrl("1")).toEqual({ failure: "rejected" });
      });
    }

    for (const body of [{}, { url: null, accessToken: "tok" }, { url: "", accessToken: "tok" }, { url: "https://example.com/", accessToken: "" }, { url: "https://example.com/" }]) {
      it(`reports the service as unavailable for malformed response ${JSON.stringify(body)}`, async () => {
        await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key" } });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
        expect(await getCesiumAccessTokenAndEndpointUrl("1")).toEqual({ failure: "unavailable" });
      });
    }

    it("reports the service as unavailable for a server error", async () => {
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key" } });
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
      expect(await getCesiumAccessTokenAndEndpointUrl("1")).toEqual({ failure: "unavailable" });
    });

    it("returns the token and url on success", async () => {
      await MockRender.App.startup({ tileAdmin: { cesiumIonKey: "my-ion-key" } });
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ accessToken: "tok", url: "https://example.com/" }), { status: 200 }));
      expect(await getCesiumAccessTokenAndEndpointUrl("1")).toEqual({ endpoint: { accessToken: "tok", url: "https://example.com/" } });
    });
  });
});
