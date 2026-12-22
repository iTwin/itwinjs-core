/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeDuration } from "@itwin/core-bentley";
import { Range3d, Transform } from "@itwin/core-geometry";
import { ServerTimeoutError } from "@itwin/core-common";
import { IModelConnection } from "../../IModelConnection";
import { IModelApp } from "../../IModelApp";
import { Viewport } from "../../Viewport";
import { MockRender } from "../../internal/render/MockRender";
import { createBlankConnection } from "../createBlankConnection";
import {
  Tile, TileContent, TileContentDecodingStatistics, TileLoadPriority, TileLoadStatus, TileRequest, TileRequestChannel, TileRequestChannelStatistics, TileTree,
} from "../../tile/internal";

async function runMicroTasks(): Promise<void> {
  return BeDuration.wait(1);
}

class TestTile extends Tile {
  public priority;
  public requestChannel: TileRequestChannel;
  public requestContentCalled = false;
  public readContentCalled = false;
  private _resolveRequest?: (response: TileRequest.Response) => void;
  private _rejectRequest?: (error: Error) => void;
  private _resolveRead?: (content: TileContent) => void;
  private _rejectRead?: (error: Error) => void;
  public empty?: boolean;
  public displayable?: boolean;
  public retriesWhenOnline = false;

  public constructor(tree: TestTree, channel: TileRequestChannel, priority = 0) {
    super({
      contentId: priority.toString(),
      range: new Range3d(0, 0, 0, 1, 1, 1),
      maximumSize: 42,
    }, tree);

    this.requestChannel = channel;
    this.priority = priority;
  }

  public expectStatus(expected: TileLoadStatus) {
    expect(this.loadStatus).toEqual(expected);
  }

  public get awaitingRequest() {
    return undefined !== this._resolveRequest;
  }

  public get awaitingRead() {
    return undefined !== this._resolveRead;
  }

  public get isActive() {
    if (!(this.channel instanceof LoggingChannel))
      throw new Error("Only logging channels expose active tiles");

    return this.channel.isActive(this);
  }

  public override get isDisplayable(): boolean {
    return this.displayable ?? super.isDisplayable;
  }

  public override get isEmpty(): boolean {
    return this.empty ?? super.isEmpty;
  }

  public override get retriesLoadWhenOnline(): boolean {
    return this.retriesWhenOnline;
  }

  protected _loadChildren(resolve: (children: Tile[] | undefined) => void): void {
    resolve(undefined);
  }

  public get channel() {
    return this.requestChannel;
  }

  public override computeLoadPriority() {
    return this.priority;
  }

  public async requestContent(): Promise<TileRequest.Response> {
    this.requestContentCalled = true;
    expect(this._resolveRequest).toBeUndefined();
    expect(this._rejectRequest).toBeUndefined();
    return new Promise((resolve, reject) => {
      this._resolveRequest = resolve;
      this._rejectRequest = reject;
    });
  }

  public async readContent(): Promise<TileContent> {
    this.readContentCalled = true;
    expect(this._resolveRead).toBeUndefined();
    expect(this._rejectRead).toBeUndefined();
    return new Promise((resolve, reject) => {
      this._resolveRead = resolve;
      this._rejectRead = reject;
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
  public resolveRequest(response: TileRequest.Response | "undefined" = new Uint8Array(1)): void {
    if ("undefined" === response)
      response = undefined; // passing `undefined` to resolveRequest uses the default arg instead...

    expect(this._resolveRequest).toBeDefined();
    this._resolveRequest!(response);
    this.clearPromises();
  }

  public rejectRequest(error: Error = new Error("requestContent")): void {
    expect(this._rejectRequest).toBeDefined();
    this._rejectRequest!(error);
    this.clearPromises();
  }

  public resolveRead(content: TileContent = {}): void {
    expect(this._resolveRead).toBeDefined();
    this._resolveRead!(content);
    this.clearPromises();
  }

  public async resolveBoth(): Promise<void> {
    this.resolveRequest();
    await runMicroTasks();
    this.resolveRead();
    await runMicroTasks();
  }

  public rejectRead(error: Error = new Error("readContent")): void {
    expect(this._rejectRead).toBeDefined();
    this._rejectRead!(error);
    this.clearPromises();
  }

  private clearPromises(): void {
    this._resolveRequest = undefined;
    this._rejectRequest = undefined;
    this._resolveRead = undefined;
    this._rejectRead = undefined;
  }
}

class TestTree extends TileTree {
  private readonly _rootTile: TestTile;

  public constructor(iModel: IModelConnection, channel: TileRequestChannel, priority = TileLoadPriority.Primary) {
    super({
      iModel,
      id: "test",
      modelId: "0",
      location: Transform.createIdentity(),
      priority,
    });

    this._rootTile = new TestTile(this, channel);
  }

  public get rootTile(): TestTile { return this._rootTile; }
  public get is3d() { return true; }
  public get maxDepth() { return undefined; }
  public get viewFlagOverrides() { return {}; }
  protected _selectTiles(): Tile[] { return []; }
  public draw() { }
  public prune() { }
}

function mockViewport(iModel: IModelConnection, viewportId = 1): Viewport {
  return {
    viewportId,
    iModel,
    invalidateScene: () => { },
  } as Viewport;
}

function requestTiles(vp: Viewport, tiles: TestTile[]): void {
  IModelApp.tileAdmin.clearTilesForUser(vp);
  IModelApp.tileAdmin.clearUsageForUser(vp);
  IModelApp.tileAdmin.requestTiles(vp, new Set<Tile>(tiles));
}

async function processOnce(): Promise<void> {
  IModelApp.tileAdmin.process();
  return runMicroTasks();
}

class LoggingChannel extends TileRequestChannel {
  public readonly calledFunctions: string[] = [];

  public constructor(maxActive: number, name = "test") {
    super(name, maxActive);
    IModelApp.tileAdmin.channels.add(this);
  }

  protected log(functionName: string) {
    this.calledFunctions.push(functionName);
  }

  public clear() {
    this.calledFunctions.length = 0;
  }

  public expect(functionNames: string[]) {
    expect(this.calledFunctions).toEqual(functionNames);
  }

  public expectRequests(active: number, pending: number) {
    expect(this.numActive).toEqual(active);
    expect(this.numPending).toEqual(pending);
  }

  public get active(): Set<TileRequest> {
    return this._active;
  }

  public isActive(tile: Tile): boolean {
    for (const active of this.active)
      if (active.tile === tile)
        return true;

    return false;
  }

  public override recordCompletion(tile: Tile, content: TileContent, elapsedMS: number): void {
    this.log("recordCompletion");
    super.recordCompletion(tile, content, elapsedMS);
  }

  public override recordTimeout() {
    this.log("recordTimeout");
    super.recordTimeout();
  }

  public override recordFailure() {
    this.log("recordFailure");
    super.recordFailure();
  }

  public override swapPending() {
    this.log("swapPending");
    super.swapPending();
  }

  public override append(request: TileRequest) {
    this.log("append");
    super.append(request);
  }

  public override process() {
    this.log("process");
    super.process();
  }

  protected override dispatch(request: TileRequest) {
    this.log("dispatch");
    super.dispatch(request);
  }

  public override cancelAndClearAll() {
    this.log("cancelAndClearAll");
    super.cancelAndClearAll();
  }

  public override onNoContent(request: TileRequest): boolean {
    this.log("onNoContent");
    return super.onNoContent(request);
  }

  public override onActiveRequestCanceled(request: TileRequest): void {
    this.log("onActiveRequestCanceled");
    super.onActiveRequestCanceled(request);
  }

  public override onIModelClosed(iModel: IModelConnection) {
    this.log("onIModelClosed");
    super.onIModelClosed(iModel);
  }

  protected override dropActiveRequest(request: TileRequest) {
    this.log("dropActiveRequest");
    super.dropActiveRequest(request);
  }

  protected override cancel(request: TileRequest) {
    this.log("cancel");
    super.cancel(request);
  }

  public override async requestContent(tile: Tile, isCanceled: () => boolean): Promise<TileRequest.Response> {
    this.log("requestContent");
    return super.requestContent(tile, isCanceled);
  }

  public override processCancellations() {
    this.log("processCancellations");
    super.processCancellations();
  }
}

describe("TileRequestChannel", () => {
  let imodel: IModelConnection;

  beforeEach(async () => {
    await MockRender.App.startup();
    imodel = createBlankConnection();
  });

  afterEach(async () => {
    await imodel.close();
    if (IModelApp.initialized)
      await MockRender.App.shutdown();
  });

  it("completes one request", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const vp = mockViewport(imodel);

    tree.rootTile.expectStatus(TileLoadStatus.NotLoaded);
    channel.expectRequests(0, 0);
    requestTiles(vp, [tree.rootTile]);
    tree.rootTile.expectStatus(TileLoadStatus.NotLoaded);
    channel.expectRequests(0, 0);
    channel.expect([]);

    IModelApp.tileAdmin.process();
    tree.rootTile.expectStatus(TileLoadStatus.Queued);
    channel.expect(["swapPending", "append", "process", "processCancellations", "dispatch", "requestContent"]);
    channel.expectRequests(1, 0);

    channel.clear();
    tree.rootTile.resolveRequest();
    await processOnce();
    channel.expect(["swapPending", "process", "processCancellations", "dropActiveRequest"]);
    channel.expectRequests(0, 0);
    tree.rootTile.expectStatus(TileLoadStatus.Loading);

    channel.clear();
    tree.rootTile.resolveRead();
    await processOnce();
    channel.expect(["swapPending", "process", "processCancellations", "recordCompletion"]);
    channel.expectRequests(0, 0);
    tree.rootTile.expectStatus(TileLoadStatus.Ready);
  });

  function mockCache() {
    const channel = IModelApp.tileAdmin.channels.iModelChannels.cloudStorage;
    vi.spyOn(channel, "requestContent").mockImplementation(async (tile) => (tile as TestTile).requestContent());
    return channel;
  }

  it("rejoins an in-flight cache read without consuming another slot or losing the returning user", async () => {
    const cache = mockCache();
    cache.concurrency = 1;
    const tree = new TestTree(imodel, cache);
    const tile = tree.rootTile;
    const next = new TestTile(tree, cache, 1);
    const vp = mockViewport(imodel);
    const notify = vi.fn();
    vp.onRequestStateChanged = notify;
    requestTiles(vp, [tile, next]);
    await processOnce();
    const request = tile.request;
    expect(tile.awaitingRequest).toBe(true);
    for (let i = 0; i < 3; ++i) {
      requestTiles(vp, []);
      await processOnce();
      expect(next.request).toBeUndefined();
      expect(request?.users.isEmpty).toBe(true);
      requestTiles(vp, [tile, next]);
      await processOnce();
      expect(tile.request).toBe(request);
      expect(cache.numActive).toBe(1);
      expect(cache.numPending).toBe(1);
    }
    expect(cache.statistics.totalDispatchedRequests).toBe(1);
    await tile.resolveBoth();
    expect(notify).toHaveBeenCalledWith(request);
    expect(tile.isReady).toBe(true);
    await processOnce();
    expect(next.awaitingRequest).toBe(true);
    expect(cache.statistics.totalDispatchedRequests).toBe(2);
    await next.resolveBoth();
  });

  it.each(["abandon", "changeset", "cancel"])("drops an obsolete cache response: %s", async (reason) => {
    const cache = mockCache();
    const tile = new TestTree(imodel, cache).rootTile;
    const vp = mockViewport(imodel);
    requestTiles(vp, [tile]);
    await processOnce();
    if (reason === "abandon")
      tile[Symbol.dispose]();
    else if (reason === "changeset")
      Object.defineProperty(imodel, "changeset", { value: { id: "later" }, configurable: true });
    else
      tile.request!.cancel();

    tile.resolveRequest();
    await runMicroTasks();
    expect(tile.awaitingRead).toBe(false);
    expect(tile.request).toBeUndefined();
    expect(tile.isReady).toBe(false);
    expect(cache.numActive).toBe(0);
  });

  it("disposes cache graphics if the tree is abandoned during decode", async () => {
    const cache = mockCache();
    const tree = new TestTree(imodel, cache);
    const tile = tree.rootTile;
    requestTiles(mockViewport(imodel), [tile]);
    await processOnce();
    tile.resolveRequest();
    await runMicroTasks();
    expect(tile.awaitingRead).toBe(true);
    tree[Symbol.dispose]();
    const graphic = new MockRender.Graphic();
    const dispose = vi.spyOn(graphic, Symbol.dispose);
    tile.resolveRead({ graphic });
    await runMicroTasks();
    expect(dispose).toHaveBeenCalledOnce();
    expect(tile.request).toBeUndefined();
    expect(cache.decodingBytes).toBe(0);
  });

  it("refills one wave of primary cache hits after decode, not on response", async () => {
    const channel = mockCache();
    channel.concurrency = 2;
    const tree = new TestTree(imodel, channel);
    const tiles = [0, 1, 2, 3, 4].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(mockViewport(imodel), [...tiles].reverse());
    await processOnce();
    tiles[0].resolveRequest();
    tiles[1].resolveRequest();
    await runMicroTasks();
    expect(channel.numActive).toBe(0);
    expect(tiles[2].requestContentCalled).toBe(false);
    tiles[1].resolveRead();
    await runMicroTasks();
    expect(tiles[2].awaitingRequest).toBe(true);
    expect(tiles[3].requestContentCalled).toBe(false);
    tiles[0].resolveRead();
    await runMicroTasks();
    expect(channel.numActive).toBe(2);
    await tiles[2].resolveBoth();
    await tiles[3].resolveBoth();
    expect(tiles[4].requestContentCalled).toBe(false);
    await processOnce();
    await tiles[4].resolveBoth();
  });

  it("refills primary RPCs after decoding but never chains a third wave", async () => {
    const rpc = IModelApp.tileAdmin.channels.iModelChannels.rpc;
    rpc.concurrency = 1;
    const tree = new TestTree(imodel, rpc);
    const [first, second, third] = [0, 1, 2].map((priority) => new TestTile(tree, rpc, priority));
    requestTiles(mockViewport(imodel), [third, second, first]);
    await processOnce();
    first.resolveRequest();
    await runMicroTasks();
    expect(second.requestContentCalled).toBe(false);
    first.resolveRead();
    await runMicroTasks();
    expect(second.awaitingRequest).toBe(true);
    await second.resolveBoth();
    expect(third.requestContentCalled).toBe(false);
    await processOnce();
    await third.resolveBoth();
  });

  it("does not refill an RPC while a cache decode still consumes the shared budget", async () => {
    const cache = mockCache();
    const rpc = IModelApp.tileAdmin.channels.iModelChannels.rpc;
    rpc.concurrency = 1;
    const tree = new TestTree(imodel, rpc);
    const cached = new TestTile(tree, cache);
    const first = new TestTile(tree, rpc, 1);
    const second = new TestTile(tree, rpc, 2);
    requestTiles(mockViewport(imodel), [first, second, cached]);
    await processOnce();
    cached.resolveRequest();
    await first.resolveBoth();
    expect(cached.awaitingRead).toBe(true);
    expect(second.requestContentCalled).toBe(false);
    cached.resolveRead();
    await processOnce();
    await second.resolveBoth();
  });

  it("releases the shared budget when a cache decode fails", async () => {
    const cache = mockCache();
    const rpc = IModelApp.tileAdmin.channels.iModelChannels.rpc;
    rpc.concurrency = 1;
    const tree = new TestTree(imodel, rpc);
    const cached = new TestTile(tree, cache);
    const first = new TestTile(tree, rpc, 1);
    const second = new TestTile(tree, rpc, 2);
    requestTiles(mockViewport(imodel), [first, second, cached]);
    await processOnce();
    cached.resolveRequest();
    await runMicroTasks();
    cached.rejectRead();
    await first.resolveBoth();
    expect(second.awaitingRequest).toBe(true);
    await second.resolveBoth();
  });

  it("reserves decoder capacity for pending cache work before refilling an RPC", async () => {
    const cache = mockCache();
    const rpc = IModelApp.tileAdmin.channels.iModelChannels.rpc;
    cache.concurrency = 0;
    rpc.concurrency = 1;
    const tree = new TestTree(imodel, rpc);
    const cached = new TestTile(tree, cache);
    const first = new TestTile(tree, rpc, 1);
    const second = new TestTile(tree, rpc, 2);
    requestTiles(mockViewport(imodel), [first, second, cached]);
    await processOnce();
    await first.resolveBoth();
    expect(cache.numPending).toBe(1);
    expect(second.requestContentCalled).toBe(false);
    cache.concurrency = 1;
    await processOnce();
    await Promise.all([cached.resolveBoth(), second.resolveBoth()]);
  });

  it("leaves cache misses and lower-priority work for the next frame", async () => {
    const cache = mockCache();
    const { rpc } = IModelApp.tileAdmin.channels.iModelChannels;
    cache.concurrency = 1;
    using miss = vi.spyOn(cache, "onNoContent");
    miss.mockImplementation((request) => {
      (request.tile as TestTile).requestChannel = rpc;
      return true;
    });
    const tree = new TestTree(imodel, cache);
    const [first, second] = [0, 1].map((priority) => new TestTile(tree, cache, priority));
    const context = new TestTree(imodel, cache, TileLoadPriority.Context).rootTile;
    const vp = mockViewport(imodel);
    requestTiles(vp, [context, first, second]);
    await processOnce();
    first.resolveRequest("undefined");
    await runMicroTasks();
    expect(first.channel).toBe(rpc);
    expect(second.requestContentCalled).toBe(false);
    requestTiles(vp, [context, second]);
    await processOnce();
    await second.resolveBoth();
    expect(context.requestContentCalled).toBe(false);
    await processOnce();
    await context.resolveBoth();
  });

  it("counts an unfinished refill against the next frame's limit", async () => {
    const channel = mockCache();
    channel.concurrency = 1;
    const tree = new TestTree(imodel, channel);
    const [first, refill, last] = [0, 1, 2].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(mockViewport(imodel), [first, refill, last]);
    await processOnce();
    await first.resolveBoth();
    refill.resolveRequest();
    await runMicroTasks();
    expect(refill.awaitingRead).toBe(true);
    expect(channel.numActive).toBe(0);
    await processOnce();
    expect(last.requestContentCalled).toBe(false);
    refill.resolveRead();
    await runMicroTasks();
    expect(last.requestContentCalled).toBe(false);
    await processOnce();
    await last.resolveBoth();
  });

  it("does not block a new selection on a speculative decode", async () => {
    const channel = mockCache();
    channel.concurrency = 1;
    const tree = new TestTree(imodel, channel);
    const vp = mockViewport(imodel);
    const [first, old, next] = [0, 1, 2].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(vp, [first, old]);
    await processOnce();
    await first.resolveBoth();
    old.resolveRequest();
    await runMicroTasks();
    requestTiles(vp, [next]);
    await processOnce();
    expect(next.awaitingRequest).toBe(true);
    old.resolveRead();
    await next.resolveBoth();
  });

  it("does not refill an obsolete selection or use a previous frame's decode", async () => {
    const channel = mockCache();
    channel.concurrency = 1;
    const tree = new TestTree(imodel, channel);
    const vp = mockViewport(imodel);
    const [first, old, next, last] = [0, 1, 2, 3].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(vp, [first, old]);
    await processOnce();
    IModelApp.tileAdmin.requestTiles(vp, new Set([next, last]));
    await first.resolveBoth();
    expect(old.requestContentCalled).toBe(false);
    await processOnce();
    next.resolveRequest();
    await runMicroTasks();
    channel.concurrency = 0;
    await processOnce();
    channel.concurrency = 1;
    next.resolveRead();
    await runMicroTasks();
    expect(last.requestContentCalled).toBe(false);
    await processOnce();
    await last.resolveBoth();
  });

  it("refills dynamic element requests on response without waiting for the next frame or decode", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    channel.concurrency = 1;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const [first, second, third] = [0, 1, 2].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(mockViewport(imodel), [third, first, second]);
    await processOnce();
    expect(first.awaitingRequest).toBe(true);
    expect(channel.numPending).toBe(2);

    first.resolveRequest();
    await runMicroTasks();
    expect(first.awaitingRead).toBe(true);
    expect(second.awaitingRequest).toBe(true);
    expect(third.requestContentCalled).toBe(false);
    expect(channel.numActive).toBe(1);
    first.resolveRead();
    second.rejectRequest();
    await runMicroTasks();
    expect(third.awaitingRequest).toBe(true);
    await third.resolveBoth();
    expect(channel.numActive).toBe(0);
    expect(channel.numPending).toBe(0);
  });

  it("refills other channels while the dynamic queue is draining", async () => {
    const dynamic = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    dynamic.concurrency = 1;
    const other = new LoggingChannel(1);
    const edits = new TestTree(imodel, dynamic, TileLoadPriority.Dynamic);
    const tree = new TestTree(imodel, other);
    const [a, b] = [0, 1].map((i) => new TestTile(edits, dynamic, i));
    const [first, second] = [0, 1].map((i) => new TestTile(tree, other, i));
    requestTiles(mockViewport(imodel), [a, b, first, second]);
    await processOnce();
    await first.resolveBoth();
    await processOnce();
    expect(dynamic.numPending).toBe(1);
    expect(second.awaitingRequest).toBe(true);
    await second.resolveBoth();
    await a.resolveBoth();
    await b.resolveBoth();
  });

  it("skips superseded and abandoned elements when a request slot opens", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    channel.concurrency = 1;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const [first, canceled, abandoned, last] = [0, 1, 2, 3].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(mockViewport(imodel), [first, canceled, abandoned, last]);
    await processOnce();
    canceled.request!.cancel();
    abandoned[Symbol.dispose]();
    await first.resolveBoth();
    expect(canceled.requestContentCalled).toBe(false);
    expect(abandoned.requestContentCalled).toBe(false);
    expect(last.awaitingRequest).toBe(true);
    await last.resolveBoth();
    expect(channel.numActive).toBe(0);
    expect(channel.numPending).toBe(0);
  });

  it("drops abandoned dynamic responses before decoding and refills the channel", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    channel.concurrency = 1;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const [old, next] = [0, 1].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(mockViewport(imodel), [old, next]);
    await processOnce();
    old[Symbol.dispose]();
    old.resolveRequest();
    await runMicroTasks();
    expect(old.readContentCalled).toBe(false);
    expect(old.request).toBeUndefined();
    old.expectStatus(TileLoadStatus.Abandoned);
    expect(next.awaitingRequest).toBe(true);
    await next.resolveBoth();
    next.expectStatus(TileLoadStatus.Ready);
  });

  it("still finishes a temporarily unselected dynamic tile without a replacement", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const tile = new TestTile(tree, channel);
    requestTiles(mockViewport(imodel), [tile]);
    await processOnce();
    tile.request!.cancel();
    await tile.resolveBoth();
    tile.expectStatus(TileLoadStatus.Ready);
  });

  it("disposes obsolete decoded graphics without overwriting a replacement or reviving an abandoned tile", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const vp = mockViewport(imodel);
    const [abandoned, replaced, failed] = [0, 1, 2].map((priority) => new TestTile(tree, channel, priority));
    requestTiles(vp, [abandoned, replaced, failed]);
    await processOnce();
    abandoned.resolveRequest();
    replaced.resolveRequest();
    await runMicroTasks();
    abandoned[Symbol.dispose]();
    failed[Symbol.dispose]();
    failed.rejectRequest();
    replaced.request!.cancel();
    const replacement = replaced.request = new TileRequest(replaced, vp);
    const graphics = [new MockRender.Graphic(), new MockRender.Graphic()];
    const disposals = graphics.map((graphic) => vi.spyOn(graphic, "dispose"));
    abandoned.resolveRead({ graphic: graphics[0] });
    replaced.resolveRead({ graphic: graphics[1] });
    await runMicroTasks();
    for (const disposal of disposals)
      expect(disposal).toHaveBeenCalledTimes(1);
    expect(replaced.request).toBe(replacement);
    replaced.expectStatus(TileLoadStatus.Queued);
    abandoned.expectStatus(TileLoadStatus.Abandoned);
    failed.expectStatus(TileLoadStatus.Abandoned);
    expect(channel.numActive).toBe(0);
    replacement.cancel();
  });

  it("leaves ordinary element requests on the frame scheduler and respects a reduced concurrency limit", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    channel.concurrency = 2;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const first = new TestTile(tree, channel, 0);
    const second = new TestTile(tree, channel, 1);
    const next = new TestTile(tree, channel, 2);
    const other = new TestTile(new TestTree(imodel, channel), channel);
    const vp = mockViewport(imodel);
    requestTiles(vp, [first, second, next, other]);
    await processOnce();
    channel.concurrency = 1;
    await first.resolveBoth();
    expect(next.requestContentCalled).toBe(false);
    await second.resolveBoth();
    expect(next.awaitingRequest).toBe(true);
    await next.resolveBoth();
    expect(other.requestContentCalled).toBe(false);
    requestTiles(vp, [other]);
    await processOnce();
    await other.resolveBoth();
    expect(channel.numActive).toBe(0);
  });

  it("observes limits on max active requests", async () => {
    const channel = new LoggingChannel(2);
    const tree = new TestTree(imodel, channel);
    const tiles = [0, 1, 2, 3, 4].map((x) => new TestTile(tree, channel, x));
    const vp = mockViewport(imodel);

    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    tiles.forEach((x) => x.expectStatus(TileLoadStatus.Queued));
    channel.expectRequests(2, 3);

    tiles[0].resolveRequest();
    await processOnce();
    tiles.forEach((x) => x.expectStatus(x === tiles[0] ? TileLoadStatus.Loading : TileLoadStatus.Queued));
    channel.expectRequests(1, 3);

    tiles[0].resolveRead();
    await processOnce();
    tiles.forEach((x) => x.expectStatus(x === tiles[0] ? TileLoadStatus.Ready : TileLoadStatus.Queued));
    channel.expectRequests(2, 2);

    tiles[1].rejectRequest();
    await processOnce();
    tiles[1].expectStatus(TileLoadStatus.NotFound);
    tiles.slice(2).forEach((x) => x.expectStatus(TileLoadStatus.Queued));
    channel.expectRequests(1, 2);

    tiles.push(new TestTile(tree, channel, 5));
    requestTiles(vp, tiles);
    await processOnce();
    channel.expectRequests(2, 2);

    tiles[2].resolveRequest();
    tiles[3].resolveRequest();
    await processOnce();
    channel.expectRequests(0, 2);
    tiles.slice(2, 4).forEach((x) => x.expectStatus(TileLoadStatus.Loading));
    tiles.slice(4).forEach((x) => x.expectStatus(TileLoadStatus.Queued));

    tiles[2].resolveRead();
    tiles[3].resolveRead();
    await processOnce();
    channel.expectRequests(2, 0);
    tiles.slice(2, 4).forEach((x) => x.expectStatus(TileLoadStatus.Ready));
    tiles.slice(4).forEach((x) => x.expectStatus(TileLoadStatus.Queued));

    tiles[4].rejectRequest();
    tiles[5].rejectRequest();
    await processOnce();
    channel.expectRequests(0, 0);
    tiles.slice(4).forEach((x) => x.expectStatus(TileLoadStatus.NotFound));
  });

  it("dispatches requests in order by priority", async () => {
    const channel = new LoggingChannel(1);
    const tr0 = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const tr1 = new TestTree(imodel, channel, TileLoadPriority.Terrain);

    const t00 = new TestTile(tr0, channel, 0);
    const t04 = new TestTile(tr0, channel, 4);
    const t10 = new TestTile(tr1, channel, 0);
    const t14 = new TestTile(tr1, channel, 4);

    const vp = mockViewport(imodel);
    requestTiles(vp, [t10, t04, t00, t14]);

    async function waitFor(tile: TestTile) {
      await processOnce();
      expect(channel.numActive).toEqual(1);
      expect(tile.isActive).toBe(true);
      tile.expectStatus(TileLoadStatus.Queued);
      tile.resolveRequest();
      await processOnce();
      tile.expectStatus(TileLoadStatus.Loading);
      tile.resolveRead();
      await processOnce();
      tile.expectStatus(TileLoadStatus.Ready);
    }

    await processOnce();
    channel.expectRequests(1, 3);
    await waitFor(t00);
    channel.expectRequests(1, 2);
    await waitFor(t04);
    channel.expectRequests(1, 1);
    await waitFor(t10);

    // t14 is now the actively-loading tile. Enqueue some additional ones. The priorities only apply to the queue, not the active set.
    channel.expectRequests(1, 0);
    expect(t14.isActive).toBe(true);

    const t15 = new TestTile(tr1, channel, 5);
    const t03 = new TestTile(tr0, channel, 3);
    const t12 = new TestTile(tr1, channel, 2);
    requestTiles(vp, [t14, t15, t03, t12]);

    await processOnce();
    channel.expectRequests(1, 3);
    await waitFor(t14);
    channel.expectRequests(1, 2);
    await waitFor(t03);
    channel.expectRequests(1, 1);
    await waitFor(t12);
    channel.expectRequests(1, 0);
    await waitFor(t15);
    channel.expectRequests(0, 0);
  });

  it("cancels requests", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const tiles = [0, 1, 2, 3].map((x) => new TestTile(tree, channel, x));

    const vp = mockViewport(imodel);
    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    channel.expectRequests(1, 3);
    expect(tiles[0].awaitingRequest).toBe(true);

    // Cancel all of the requests
    requestTiles(vp, []);
    IModelApp.tileAdmin.process();

    // Canceled active requests are not removed until the promise resolves or rejects.
    channel.expectRequests(1, 0);
    expect(tiles[0].awaitingRequest).toBe(true);
    expect(tiles[0].isActive).toBe(true);

    tiles[0].rejectRequest();
    await processOnce();
    expect(tiles[0].awaitingRead).toBe(false);
    tiles[0].expectStatus(TileLoadStatus.NotFound);
    tiles[0] = new TestTile(tree, channel, 0); // reset to an unloaded tile
    channel.expectRequests(0, 0);
    tiles.forEach((x) => x.expectStatus(TileLoadStatus.NotLoaded));

    requestTiles(vp, tiles);
    await processOnce();
    expect(tiles[0].isActive).toBe(true);

    requestTiles(vp, tiles.slice(1, 3));
    tiles[0].rejectRequest();
    await processOnce();
    channel.expectRequests(0, 2);
    tiles[0].expectStatus(TileLoadStatus.NotFound);
    await processOnce();
    channel.expectRequests(1, 1);
    expect(tiles[1].isActive).toBe(true);

    // Cancel all requests.
    requestTiles(vp, []);
    IModelApp.tileAdmin.process();
    channel.expectRequests(1, 0);
    expect(tiles[1].isActive).toBe(true);
    expect(tiles[1].awaitingRequest).toBe(true);

    tiles[1].resolveRequest();
    await processOnce();
    channel.expectRequests(0, 0);
    expect(tiles[1].awaitingRequest).toBe(false);
    // If we've already received a response, we process it even if request was canceled.
    expect(tiles[1].awaitingRead).toBe(true);

    tiles[1].resolveRead();
    await processOnce();
    tiles[1].expectStatus(TileLoadStatus.Ready);
    tiles.slice(2).forEach((x) => x.expectStatus(TileLoadStatus.NotLoaded));
  });

  it("changes max active requests", async () => {
    const channel = new LoggingChannel(3);
    const tree = new TestTree(imodel, channel);
    const tiles = [0, 1, 2, 3, 4].map((x) => new TestTile(tree, channel, x));

    const vp = mockViewport(imodel);
    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    channel.expectRequests(3, 2);

    channel.concurrency = 1;
    await processOnce();
    channel.expectRequests(3, 2);

    tiles[0].rejectRequest();
    await processOnce();
    channel.expectRequests(2, 2);

    tiles[1].resolveRequest();
    await processOnce();
    tiles[1].resolveRead();
    await processOnce();
    channel.expectRequests(1, 2);

    tiles[2].rejectRequest();
    await processOnce();
    channel.expectRequests(0, 2);
    IModelApp.tileAdmin.process();
    channel.expectRequests(1, 1);

    tiles[3].rejectRequest();
    await processOnce();
    channel.expectRequests(0, 1);
    IModelApp.tileAdmin.process();
    channel.expectRequests(1, 0);

    const tile = new TestTile(tree, channel, 5);
    requestTiles(vp, [tiles[4], tile]);
    IModelApp.tileAdmin.process();
    channel.expectRequests(1, 1);

    tiles[4].resolveRequest();
    await processOnce();
    tiles[4].resolveRead();
    await processOnce();
    channel.expectRequests(1, 0);

    tile.rejectRequest();
    await processOnce();
    channel.expectRequests(0, 0);
  });

  // A canceled active request is not removed from the active set until its promise is settled.
  // It is included in `statistics.numCanceled` for every call to `process` during which it is active and canceled.
  // However, onActiveRequestCanceled is only called once - when the request is initially canceled.
  it("calls onActiveRequestCanceled only once per cancellation", async () => {
    class Channel extends LoggingChannel {
      public numActiveCanceled = 0;
      public numProcessed = 0;

      public override onActiveRequestCanceled() {
        ++this.numActiveCanceled;
      }

      public override processCancellations() {
        this.numProcessed += this.statistics.numCanceled;
      }
    }

    const channel = new Channel(2);
    const tree = new TestTree(imodel, channel);
    const tile = tree.rootTile;
    const tiles = [tile];
    const vp = mockViewport(imodel);

    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    expect(tile.isActive).toBe(true);
    expect(channel.numActiveCanceled).toEqual(0);
    expect(channel.numProcessed).toEqual(0);
    expect(channel.statistics.numCanceled).toEqual(0);

    for (let i = 1; i < 4; i++) {
      requestTiles(vp, []);
      IModelApp.tileAdmin.process();
      expect(tile.isActive).toBe(true);
      expect(channel.numActiveCanceled).toEqual(1);
      expect(channel.statistics.numCanceled).toEqual(1);
      expect(channel.numProcessed).toEqual(i);
    }

    await tile.resolveBoth();
    IModelApp.tileAdmin.process();
    expect(tile.isActive).toBe(false);
    expect(channel.numActiveCanceled).toEqual(1);
    expect(channel.statistics.numCanceled).toEqual(0);
    tile.expectStatus(TileLoadStatus.Ready);
  });

  it("can retry on server timeout", async () => {
    const channel = new LoggingChannel(10);
    const tree = new TestTree(imodel, channel);
    const t1 = new TestTile(tree, channel, 1);
    const t2 = new TestTile(tree, channel, 2);

    const vp = mockViewport(imodel);
    requestTiles(vp, [t1, t2]);
    IModelApp.tileAdmin.process();
    channel.expectRequests(2, 0);

    t1.rejectRequest(new Error("Not a server timeout"));
    t2.rejectRequest(new ServerTimeoutError("Server timeout"));
    await processOnce();
    channel.expectRequests(0, 0);
    t1.expectStatus(TileLoadStatus.NotFound);
    t2.expectStatus(TileLoadStatus.NotLoaded);

    requestTiles(vp, [t1, t2]);
    IModelApp.tileAdmin.process();
    channel.expectRequests(1, 0);
    expect(t1.isActive).toBe(false);
    expect(t2.isActive).toBe(true);

    await t2.resolveBoth();
    channel.expectRequests(0, 0);
    expect(t2.isActive).toBe(false);
    t2.expectStatus(TileLoadStatus.Ready);
  });

  it("retries tiles that failed while offline once the browser is back online", async () => {
    const channel = new LoggingChannel(10);
    const tree = new TestTree(imodel, channel);
    const failedOnline = new TestTile(tree, channel, 1);
    const failedOffline = new TestTile(tree, channel, 2);
    failedOnline.retriesWhenOnline = failedOffline.retriesWhenOnline = true;
    const vp = mockViewport(imodel);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    try {
      requestTiles(vp, [failedOnline]);
      IModelApp.tileAdmin.process();
      failedOnline.rejectRequest();
      await processOnce();
      failedOnline.expectStatus(TileLoadStatus.NotFound);

      onLine.mockReturnValue(false);
      requestTiles(vp, [failedOffline]);
      IModelApp.tileAdmin.process();
      // Map imagery providers return no content when the fetch fails.
      failedOffline.resolveRequest("undefined");
      await processOnce();
      failedOffline.expectStatus(TileLoadStatus.NotFound);

      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      failedOnline.expectStatus(TileLoadStatus.NotFound);
      failedOffline.expectStatus(TileLoadStatus.NotLoaded);

      requestTiles(vp, [failedOffline]);
      IModelApp.tileAdmin.process();
      await failedOffline.resolveBoth();
      failedOffline.expectStatus(TileLoadStatus.Ready);
    } finally {
      onLine.mockRestore();
    }
  });

  it("keeps tiles that do not retry when online not found after the browser is back online", async () => {
    const channel = new LoggingChannel(10);
    const tree = new TestTree(imodel, channel);
    const tile = new TestTile(tree, channel);
    const vp = mockViewport(imodel);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      requestTiles(vp, [tile]);
      IModelApp.tileAdmin.process();
      tile.resolveRequest("undefined");
      await processOnce();
      tile.expectStatus(TileLoadStatus.NotFound);

      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      tile.expectStatus(TileLoadStatus.NotFound);
    } finally {
      onLine.mockRestore();
    }
  });

  it("requests a tile once more if the browser reconnected while its request was pending", async () => {
    const channel = new LoggingChannel(10);
    const tree = new TestTree(imodel, channel);
    const tile = new TestTile(tree, channel);
    tile.retriesWhenOnline = true;
    const vp = mockViewport(imodel);
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);

    try {
      requestTiles(vp, [tile]);
      IModelApp.tileAdmin.process();
      onLine.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      tile.resolveRequest("undefined");
      await processOnce();
      tile.expectStatus(TileLoadStatus.NotLoaded);

      requestTiles(vp, [tile]);
      IModelApp.tileAdmin.process();
      tile.rejectRequest();
      await processOnce();
      tile.expectStatus(TileLoadStatus.NotFound);
    } finally {
      onLine.mockRestore();
    }
  });

  it("records statistics", async () => {
    const channel = new LoggingChannel(4);

    function expectStats(expected: Partial<TileRequestChannelStatistics>) {
      const stats = channel.statistics;
      for (const propName in expected) { // eslint-disable-line guard-for-in
        const key = propName as keyof TileRequestChannelStatistics;
        expect(stats[key]).toEqual(expected[key]);
      }
    }

    const vp = mockViewport(imodel);
    const tree = new TestTree(imodel, channel);
    const tiles = [0, 1, 2, 3, 4, 5, 6].map((x) => {
      const tile = new TestTile(tree, channel, x);
      tile.empty = false;
      tile.displayable = true;
      return tile;
    });

    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    expectStats({ numActiveRequests: 4, numPendingRequests: 3, totalDispatchedRequests: 4 });

    requestTiles(vp, []);
    IModelApp.tileAdmin.process();
    expectStats({ numActiveRequests: 4, numPendingRequests: 0, numCanceled: 7 });

    tiles[0].rejectRequest(new ServerTimeoutError("oh no!"));
    await runMicroTasks();
    expectStats({ numActiveRequests: 3, numPendingRequests: 0, totalCompletedRequests: 0, totalFailedRequests: 0, totalTimedOutRequests: 1 });

    await tiles[1].resolveBoth();
    expectStats({ numActiveRequests: 2, numPendingRequests: 0, totalCompletedRequests: 1 });

    tiles[2].rejectRequest();
    await runMicroTasks();
    expectStats({ numActiveRequests: 1, numPendingRequests: 0, totalFailedRequests: 1 });

    tiles[3].resolveRequest();
    await runMicroTasks();
    tiles[3].rejectRead();
    await runMicroTasks();
    expectStats({ numActiveRequests: 0, numPendingRequests: 0, totalFailedRequests: 2 });

    expectStats({ totalUndisplayableTiles: 0, totalEmptyTiles: 0 });
    tiles[4].empty = true;
    tiles[5].displayable = false;
    tiles[6].empty = true;
    tiles[6].displayable = false;
    requestTiles(vp, tiles.slice(4));
    IModelApp.tileAdmin.process();
    expectStats({ numActiveRequests: 3, numPendingRequests: 0 });

    await Promise.all(tiles.slice(4).map(async (x) => x.resolveBoth()));
    expectStats({ numActiveRequests: 0, numPendingRequests: 0, totalEmptyTiles: 2, totalUndisplayableTiles: 1 });

    IModelApp.tileAdmin.process();
    expectStats({
      numPendingRequests: 0,
      numActiveRequests: 0,
      numCanceled: 0,
      totalCompletedRequests: 4,
      totalFailedRequests: 2,
      totalTimedOutRequests: 1,
      totalEmptyTiles: 2,
      totalUndisplayableTiles: 1,
      totalCacheMisses: 0,
      totalDispatchedRequests: 7,
      totalAbortedRequests: 0,
    });
  });

  it("can retry using a different channel", async () => {
    const channel2 = new LoggingChannel(10, "channel 2");
    class Channel1 extends LoggingChannel {
      public constructor() {
        super(10, "channel 1");
      }

      public override onNoContent(req: TileRequest): boolean {
        expect(req.channel).toEqual(this);
        (req.tile as TestTile).requestChannel = channel2;
        return true;
      }
    }

    const channel1 = new Channel1();
    const tree = new TestTree(imodel, channel1);
    const tiles = [0, 1, 2, 3].map((x) => new TestTile(tree, channel1, x));

    const vp = mockViewport(imodel);
    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    channel1.expectRequests(4, 0);
    channel2.expectRequests(0, 0);
    tiles.forEach((x) => expect(x.channel).toEqual(channel1));

    tiles[0].rejectRequest();
    tiles[1].resolveRequest();
    tiles[2].resolveRequest("undefined");
    tiles[3].resolveRequest("undefined");
    await processOnce();
    tiles.slice(0, 2).forEach((x) => expect(x.channel).toEqual(channel1));
    tiles.slice(2).forEach((x) => expect(x.channel).toEqual(channel2));
    channel1.expectRequests(0, 0);
    channel2.expectRequests(0, 0);

    requestTiles(vp, tiles.slice(1));
    IModelApp.tileAdmin.process();
    channel1.expectRequests(0, 0);
    channel2.expectRequests(2, 0);
    expect(tiles[1].awaitingRead).toBe(true);
    expect(tiles[2].awaitingRequest).toBe(true);
    expect(tiles[3].awaitingRequest).toBe(true);

    tiles[2].resolveRequest();
    tiles[3].resolveRequest();
    await processOnce();
    tiles.slice(1).forEach((x) => expect(x.awaitingRead).toBe(true));

    tiles[1].resolveRead();
    tiles[2].resolveRead();
    tiles[3].rejectRead();
    await processOnce();
    channel1.expectRequests(0, 0);
    channel2.expectRequests(0, 0);
    expect(tiles.map((x) => x.loadStatus)).toEqual([TileLoadStatus.NotFound, TileLoadStatus.Ready, TileLoadStatus.Ready, TileLoadStatus.NotFound]);
  });

  it("records decoding time statistics", () => {
    const channel = new TileRequestChannel("test", 100);
    const tile = { isEmpty: false, isUndisplayable: false } as unknown as Tile;
    const content = { };

    const expectStats = (expected: TileContentDecodingStatistics) => {
      const actual = channel.statistics.decoding;
      expect(actual.total).toEqual(expected.total);
      expect(actual.mean).toEqual(expected.mean);
      expect(actual.min).toEqual(expected.min);
      expect(actual.max).toEqual(expected.max);
    };

    expectStats({ total: 0, mean: 0, min: Number.MAX_SAFE_INTEGER, max: Number.MIN_SAFE_INTEGER });
    channel.recordCompletion(tile, content, 20);
    expectStats({ total: 20, mean: 20, min: 20, max: 20 });
    channel.recordCompletion(tile, content, 10);
    expectStats({ total: 30, mean: 15, min: 10, max: 20 });
    channel.recordCompletion(tile, content, 30);
    expectStats({ total: 60, mean: 20, min: 10, max: 30 });
  });

  it("skips sorting pending queue when priorities are uniform and coalesces dynamic invalidations", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const tiles = [1, 2, 3, 4].map((id) => {
      const t = new TestTile(tree, channel, id);
      t.computeLoadPriority = () => 0;
      return t;
    });
    const vp = mockViewport(imodel);
    requestTiles(vp, tiles);
    const sortSpy = vi.spyOn((channel as any)._pending, "sort");
    IModelApp.tileAdmin.process();
    expect(sortSpy).not.toHaveBeenCalled();

    // Changing one tile's priority out of order triggers sort.
    tiles[3].computeLoadPriority = () => -10;
    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    expect(sortSpy).toHaveBeenCalledTimes(1);
    sortSpy.mockRestore();

    for (const t of tiles)
      if (t.isActive)
        await t.resolveBoth();
  });

  it("throttles new dispatches when in-flight tile decoding bytes exceed maxDecodingBytes", async () => {
    const channel = new LoggingChannel(1);
    channel.maxDecodingBytes = 1024;
    const tree = new TestTree(imodel, channel);
    const first = new TestTile(tree, channel, 1);
    const second = new TestTile(tree, channel, 2);
    const vp = mockViewport(imodel);
    requestTiles(vp, [first, second]);
    await processOnce();
    expect(first.awaitingRequest).toBe(true);

    // Resolve first tile's network response with a 2048-byte payload (> 1024 byte budget) and hold it in readContent.
    first.resolveRequest(new Uint8Array(2048));
    await runMicroTasks();
    expect(first.awaitingRead).toBe(true);
    expect(channel.decodingBytes).toBe(2048);

    // Next process() must NOT dispatch second while first is consuming >= maxDecodingBytes.
    await processOnce();
    expect(second.requestContentCalled).toBe(false);

    // Finishing first decode releases the byte budget so second dispatches cleanly.
    first.resolveRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    await processOnce();
    expect(second.awaitingRequest).toBe(true);
    await second.resolveBoth();
  });
});
