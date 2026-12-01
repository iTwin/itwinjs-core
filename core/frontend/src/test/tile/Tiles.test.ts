/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Range3d, Transform } from "@itwin/core-geometry";
import { IModelConnection } from "../../IModelConnection";
import { IModelApp } from "../../IModelApp";
import { MockRender } from "../../internal/render/MockRender";
import { RenderGraphic } from "../../render/RenderGraphic";
import { RenderMemory } from "../../render/RenderMemory";
import {
  Tile, TileContent, TileDrawArgs, TileLoadPriority, TileRequest, TileTree,
  TileTreeLoadStatus,
  TileTreeOwner,
  TileTreeSupplier,
} from "../../tile/internal";
import { createBlankConnection } from "../createBlankConnection";

describe("Tiles", () => {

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
    public get viewFlagOverrides() { return { }; }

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

  const createOnTileTreeLoadPromise: (treeOwner: TileTreeOwner) => Promise<void> =  async (treeOwner: TileTreeOwner)  => {
    return new Promise((resolve) => {
      IModelApp.tileAdmin.onTileTreeLoad.addListener((tileTreeOwner) => {
        if (treeOwner === tileTreeOwner)
          resolve();
      });
    });
  };

  class Supplier implements TileTreeSupplier {
    public compareTileTreeIds(lhs: TestTree, rhs: TestTree): number {
      return lhs.treeId - rhs.treeId;
    }

    public async createTileTree(tree: TestTree): Promise<TileTree | undefined> {
      return Promise.resolve(tree);
    }
  }

  const supplier = new Supplier();

  let imodel: IModelConnection;

  beforeEach(async () => {
    await MockRender.App.startup();
    IModelApp.stopEventLoop();
    imodel = createBlankConnection("imodel");
  });

  afterEach(async () => {
    await imodel.close();
    if (IModelApp.initialized)
      await MockRender.App.shutdown();
  });

  it("reloads tile trees that failed to load while offline once the browser is back online", async () => {
    let shouldFail = true;
    const failingSupplier: TileTreeSupplier = {
      retriesLoadWhenOnline: true,
      compareTileTreeIds: (lhs: TestTree, rhs: TestTree) => lhs.treeId - rhs.treeId,
      createTileTree: async (tree: TestTree) => {
        if (shouldFail)
          throw new Error("Failed to fetch");

        return tree;
      },
    };

    const treeFailedOnline = new TestTree(100, imodel);
    const treeFailedOffline = new TestTree(100, imodel);
    const ownerFailedOnline = imodel.tiles.getTileTreeOwner(treeFailedOnline, failingSupplier);
    const ownerFailedOffline = imodel.tiles.getTileTreeOwner(treeFailedOffline, failingSupplier);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    try {
      await ownerFailedOnline.loadTree();
      onLine.mockReturnValue(false);
      await ownerFailedOffline.loadTree();
      expect(ownerFailedOnline.loadStatus).toEqual(TileTreeLoadStatus.NotFound);
      expect(ownerFailedOffline.loadStatus).toEqual(TileTreeLoadStatus.NotFound);

      shouldFail = false;
      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      expect(ownerFailedOnline.loadStatus).toEqual(TileTreeLoadStatus.NotFound);
      expect(ownerFailedOffline.loadStatus).toEqual(TileTreeLoadStatus.NotLoaded);

      expect(await ownerFailedOffline.loadTree()).toBe(treeFailedOffline);
      expect(ownerFailedOffline.loadStatus).toEqual(TileTreeLoadStatus.Loaded);
    } finally {
      onLine.mockRestore();
    }
  });

  it("does not reload tile trees that failed while offline if their supplier does not retry them", async () => {
    let shouldFail = true;
    const nonRetryingSupplier: TileTreeSupplier = {
      compareTileTreeIds: (lhs: TestTree, rhs: TestTree) => lhs.treeId - rhs.treeId,
      createTileTree: async (tree: TestTree) => {
        if (shouldFail)
          throw new Error("Failed to fetch");

        return tree;
      },
    };

    const owner = imodel.tiles.getTileTreeOwner(new TestTree(100, imodel), nonRetryingSupplier);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      await owner.loadTree();
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotFound);

      shouldFail = false;
      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotFound);
      expect((IModelApp.tileAdmin as any)._retriesWhenOnline.size).toEqual(0);
    } finally {
      onLine.mockRestore();
    }
  });

  it("drops retries for an iModel that is closed before the browser is back online", async () => {
    const closedIModel = createBlankConnection("closed");
    const retryForClosed = vi.fn();
    const retryForOpen = vi.fn();
    IModelApp.tileAdmin.retryWhenOnline(closedIModel, {}, retryForClosed);
    IModelApp.tileAdmin.retryWhenOnline(imodel, {}, retryForOpen);

    await closedIModel.close();
    window.dispatchEvent(new Event("online"));
    expect(retryForClosed).not.toHaveBeenCalled();
    expect(retryForOpen).toHaveBeenCalledOnce();
  });

  it("ignores retries for an iModel that is already closed", async () => {
    const closedIModel = createBlankConnection("closed");
    await closedIModel.close();

    const retryForClosed = vi.fn();
    IModelApp.tileAdmin.retryWhenOnline(closedIModel, {}, retryForClosed);
    window.dispatchEvent(new Event("online"));
    expect(retryForClosed).not.toHaveBeenCalled();
  });

  it("does not reload a tile tree that the supplier returned while offline", async () => {
    const emptyTree = new TestTree(100, imodel);
    vi.spyOn(emptyTree.rootTile, "contentRange", "get").mockReturnValue(Range3d.createNull());
    const owner = imodel.tiles.getTileTreeOwner(emptyTree, supplier);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      await owner.loadTree();
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotFound);

      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotFound);
      expect(emptyTree.isDisposed).toBe(false);
    } finally {
      onLine.mockRestore();
    }
  });

  it("reloads a tile tree once more if the browser reconnected while it was loading", async () => {
    let rejectLoad!: (error: Error) => void;
    const deferredSupplier: TileTreeSupplier = {
      retriesLoadWhenOnline: true,
      compareTileTreeIds: (lhs: TestTree, rhs: TestTree) => lhs.treeId - rhs.treeId,
      createTileTree: async () => new Promise<TileTree | undefined>((_resolve, reject) => rejectLoad = reject),
    };

    const owner = imodel.tiles.getTileTreeOwner(new TestTree(100, imodel), deferredSupplier);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      const loading = owner.loadTree();
      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      rejectLoad(new Error("Failed to fetch"));
      await loading;
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotLoaded);

      const reloading = owner.loadTree();
      rejectLoad(new Error("Failed to fetch"));
      await reloading;
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotFound);
    } finally {
      onLine.mockRestore();
    }
  });

  it("releases the retries of tile tree owners that are reset before the browser is back online", async () => {
    const failingSupplier: TileTreeSupplier = {
      retriesLoadWhenOnline: true,
      compareTileTreeIds: (lhs: TestTree, rhs: TestTree) => lhs.treeId - rhs.treeId,
      createTileTree: async () => {
        throw new Error("Failed to fetch");
      },
    };

    const failedTreeId = new TestTree(100, imodel);
    const failedOwner = imodel.tiles.getTileTreeOwner(failedTreeId, failingSupplier);
    const loadedTree = new TestTree(100, imodel);
    const loadedOwner = imodel.tiles.getTileTreeOwner(loadedTree, supplier);
    const retryForTile = vi.fn();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      await failedOwner.loadTree();
      await loadedOwner.loadTree();
      // As registered by a map tile of the loaded tree that failed while offline.
      IModelApp.tileAdmin.retryWhenOnline(imodel, loadedTree, retryForTile);
      expect((IModelApp.tileAdmin as any)._retriesWhenOnline.get(imodel).size).toEqual(2);

      imodel.tiles.resetTileTreeOwner(failedTreeId, failingSupplier);
      imodel.tiles.resetTileTreeOwner(loadedTree, supplier);
      expect((IModelApp.tileAdmin as any)._retriesWhenOnline.size).toEqual(0);

      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      expect(retryForTile).not.toHaveBeenCalled();
    } finally {
      onLine.mockRestore();
    }
  });

  it("ignores tile tree failures that arrive after the tile admin shut down", async () => {
    let rejectLoad!: (error: Error) => void;
    const deferredSupplier: TileTreeSupplier = {
      retriesLoadWhenOnline: true,
      compareTileTreeIds: (lhs: TestTree, rhs: TestTree) => lhs.treeId - rhs.treeId,
      createTileTree: async () => new Promise<TileTree | undefined>((_resolve, reject) => rejectLoad = reject),
    };

    const owner = imodel.tiles.getTileTreeOwner(new TestTree(100, imodel), deferredSupplier);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      const loading = owner.loadTree();
      const tileAdmin = IModelApp.tileAdmin;
      await MockRender.App.shutdown();
      rejectLoad(new Error("Failed to fetch"));
      await loading;
      expect(owner.loadStatus).toEqual(TileTreeLoadStatus.NotFound);
      expect((tileAdmin as any)._retriesWhenOnline.size).toEqual(0);
    } finally {
      onLine.mockRestore();
    }
  });

  it("resetTileTreeOwner should remove the tiletree", async () => {

    const contentSize = 100;
    const tree1 = new TestTree(contentSize, imodel);
    const tree2 = new TestTree(contentSize, imodel);
    const treeOwner1 = imodel.tiles.getTileTreeOwner(tree1, supplier);
    const treeOwner2 = imodel.tiles.getTileTreeOwner(tree2, supplier);

    // We need to call 'TileTreeOwner.load()' in order check 'isDisposed' later on (i.e only loaded tiletree can be truly disposed)
    // Unfortunately 'TileTreeOwner.load()' doesn't return a promise this test can await.
    // To workaround this, we create our own Promise hooked to the 'onTileTreeLoad' event.
    const promises = [createOnTileTreeLoadPromise(treeOwner1), createOnTileTreeLoadPromise(treeOwner2)];

    treeOwner1.load();
    treeOwner2.load();
    await Promise.all(promises);

    let nbItems = 0;
    for ( const _item of imodel.tiles) {
      nbItems++;
    }
    expect(nbItems).toEqual(2);

    // Make sure the right tree is removed / disposed
    expect(tree1.isDisposed).toBe(false);
    expect(tree2.isDisposed).toBe(false);
    imodel.tiles.resetTileTreeOwner(tree1, supplier);
    expect(tree1.isDisposed).toBe(true);
    expect(tree2.isDisposed).toBe(false);

    nbItems = 0;
    for ( const item of imodel.tiles) {
      expect(item.id.id).toEqual(tree2.id);
      nbItems++;
    }
    expect(nbItems).toEqual(1);

    // Removing an invalid tree should be no-op
    imodel.tiles.resetTileTreeOwner(tree1, supplier);
    expect(nbItems).toEqual(1);
  });
});
