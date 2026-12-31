/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeDuration } from "@itwin/core-bentley";
import { Range3d, Transform } from "@itwin/core-geometry";
import { ImageSource, ImageSourceFormat, ServerTimeoutError } from "@itwin/core-common";
import { IModelConnection } from "../../IModelConnection";
import { IModelApp } from "../../IModelApp";
import { IpcApp } from "../../IpcApp";
import { Viewport } from "../../Viewport";
import { MockRender } from "../../internal/render/MockRender";
import { createBlankConnection } from "../createBlankConnection";
import {
  Tile, TileContent, TileContentDecodingStatistics, TileLoadPriority, TileLoadStatus, TileRequest, TileRequestChannel, TileRequestChannels, TileRequestChannelStatistics, TileTree,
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

  it("drops abandoned dynamic responses before decoding and immediately refills the active slot", async () => {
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
    expect(channel.numActive).toBe(1);
    expect(channel.numPending).toBe(0);
    await next.resolveBoth();
    next.expectStatus(TileLoadStatus.Ready);
    expect(channel.numActive).toBe(0);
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

  it("releases decoding bytes when an obsolete dynamic decode rejects without failing its replacement", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const tile = new TestTile(tree, channel, 1);
    const vp = mockViewport(imodel);
    requestTiles(vp, [tile]);
    await processOnce();
    tile.resolveRequest(new Uint8Array(128));
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(128);

    tile.request!.cancel();
    const replacement = tile.request = new TileRequest(tile, vp);
    tile.rejectRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    expect(tile.request).toBe(replacement);
    tile.expectStatus(TileLoadStatus.Queued);
    replacement.cancel();
  });

  it("preserves a replacement request across repeated cancellation when reselected before the old response arrives", async () => {
    const channel = IModelApp.tileAdmin.channels.elementGraphicsRpc;
    channel.concurrency = 2;
    const tree = new TestTree(imodel, channel, TileLoadPriority.Dynamic);
    const pendingRequests: Array<(response: TileRequest.Response) => void> = [];
    class MultiRequestTile extends TestTile {
      public override async requestContent(): Promise<TileRequest.Response> {
        this.requestContentCalled = true;
        return new Promise((resolve) => pendingRequests.push(resolve));
      }
    }

    const tile = new MultiRequestTile(tree, channel);
    const vp = mockViewport(imodel);

    requestTiles(vp, [tile]);
    await processOnce();
    const first = tile.request;
    expect(first).toBeDefined();
    expect(pendingRequests).toHaveLength(1);
    expect(channel.numActive).toBe(1);

    // Temporarily deselect: first request stays active while tile.request clears.
    requestTiles(vp, []);
    await processOnce();
    expect(tile.request).toBeUndefined();
    tile.expectStatus(TileLoadStatus.NotLoaded);
    expect(channel.numActive).toBe(1);

    // Reselect before the first response arrives: repeated cancellation of the old active request must not clear the replacement.
    requestTiles(vp, [tile]);
    await processOnce();
    const replacement = tile.request;
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(first);
    tile.expectStatus(TileLoadStatus.Queued);
    expect(pendingRequests).toHaveLength(2);
    expect(channel.numActive).toBe(2);

    // A subsequent process pass while still selected must keep the same replacement instead of creating a third request.
    requestTiles(vp, [tile]);
    await processOnce();
    expect(tile.request).toBe(replacement);
    expect(pendingRequests).toHaveLength(2);
    expect(channel.numActive).toBe(2);

    // Old response arrives first: discarded as obsolete without decoding or clearing the replacement.
    pendingRequests[0](new Uint8Array(1));
    await runMicroTasks();
    expect(tile.readContentCalled).toBe(false);
    expect(tile.request).toBe(replacement);
    tile.expectStatus(TileLoadStatus.Queued);
    expect(channel.numActive).toBe(1);

    // Replacement completes normally.
    pendingRequests[1](new Uint8Array(1));
    await runMicroTasks();
    expect(tile.awaitingRead).toBe(true);
    tile.resolveRead();
    await runMicroTasks();
    tile.expectStatus(TileLoadStatus.Ready);
    expect(tile.request).toBeUndefined();
    expect(channel.numActive).toBe(0);
  });

  it("does not forward dynamic element graphics cancellations to native IPC while preserving ordinary cancellations", async () => {
    const channel = new TileRequestChannels(4, false).elementGraphicsRpc;
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(IpcApp, "appFunctionIpc", "get").mockReturnValue({ ...IpcApp.appFunctionIpc, cancelElementGraphicsRequests: cancel });
    const vp = mockViewport(imodel);

    class DynamicPriorityTree extends TestTree {
      public dynamicPriority = true;
      public constructor(iModel: IModelConnection, ch: TileRequestChannel) {
        super(iModel, ch, TileLoadPriority.Primary);
      }
      public override get loadPriority(): TileLoadPriority {
        return this.dynamicPriority ? TileLoadPriority.Dynamic : super.loadPriority;
      }
    }

    const dynamicTree = new DynamicPriorityTree(imodel, channel);
    const [abandoned, unselected, reverted] = [0, 1, 2].map((priority) => new TestTile(dynamicTree, channel, priority));
    const ordinaryTree = new TestTree(imodel, channel, TileLoadPriority.Primary);
    const ordinary = new TestTile(ordinaryTree, channel, 7);

    const pending = [abandoned, unselected, reverted, ordinary].map(async (tile) => {
      const request = tile.request = new TileRequest(tile, vp);
      return request.dispatch(() => { });
    });

    abandoned[Symbol.dispose]();
    abandoned.request!.cancel();
    unselected.request!.cancel();
    dynamicTree.dynamicPriority = false;
    reverted[Symbol.dispose]();
    reverted.request!.cancel();

    channel.processCancellations();
    expect(cancel).not.toHaveBeenCalled();
    expect(channel.statistics.totalAbortedRequests).toBe(0);

    ordinary.request!.cancel();
    channel.processCancellations();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(imodel.key, [ordinary.contentId]);
    expect(channel.statistics.totalAbortedRequests).toBe(1);

    const ordinaryBeforeClose = new TestTile(ordinaryTree, channel, 8);
    const closingPending = (ordinaryBeforeClose.request = new TileRequest(ordinaryBeforeClose, vp)).dispatch(() => { });
    ordinaryBeforeClose.request.cancel();
    channel.onIModelClosed(imodel);
    channel.processCancellations();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(channel.statistics.totalAbortedRequests).toBe(1);

    for (const tile of [abandoned, unselected, reverted, ordinary, ordinaryBeforeClose])
      tile.resolveRequest("undefined");
    await Promise.all([...pending, closingPending]);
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

  it("tracks decodingBytes while tile decoding is in flight and releases idempotently", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const first = new TestTile(tree, channel, 1);
    const vp = mockViewport(imodel);
    requestTiles(vp, [first]);
    await processOnce();
    expect(first.awaitingRequest).toBe(true);

    first.resolveRequest(new Uint8Array(2048));
    await runMicroTasks();
    expect(first.awaitingRead).toBe(true);
    expect(channel.decodingBytes).toBe(2048);

    first.resolveRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    first.expectStatus(TileLoadStatus.Ready);

    const releaseFirst = channel.beginDecodingBytes(100);
    const releaseSecond = channel.beginDecodingBytes(50);
    expect(channel.decodingBytes).toBe(150);
    releaseFirst();
    releaseFirst();
    expect(channel.decodingBytes).toBe(50);
    releaseSecond();
    expect(channel.decodingBytes).toBe(0);
  });

  it("releases decodingBytes when tile decoding rejects", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const first = new TestTile(tree, channel, 1);
    const second = new TestTile(tree, channel, 2);
    const vp = mockViewport(imodel);
    requestTiles(vp, [first, second]);
    await processOnce();

    first.resolveRequest(new Uint8Array(2048));
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(2048);

    first.rejectRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    await processOnce();
    expect(second.awaitingRequest).toBe(true);
    await second.resolveBoth();
  });

  it("decodes and settles opaque { data } payloads without probing arbitrary byteLength getters", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const opaqueTile = new TestTile(tree, channel, 1);
    const throwingDataTile = new TestTile(tree, channel, 2);
    const wrappedBytesTile = new TestTile(tree, channel, 3);
    const imageTile = new TestTile(tree, channel, 4);
    const vp = mockViewport(imodel);

    let probedByteLength = false;
    requestTiles(vp, [opaqueTile]);
    await processOnce();
    opaqueTile.resolveRequest({
      data: {
        get byteLength(): number {
          probedByteLength = true;
          throw new Error("unexpected byteLength probe");
        },
      },
    });
    await runMicroTasks();
    expect(probedByteLength).toBe(false);
    expect(channel.decodingBytes).toBe(0);
    expect(opaqueTile.awaitingRead).toBe(true);
    opaqueTile.resolveRead();
    await runMicroTasks();
    opaqueTile.expectStatus(TileLoadStatus.Ready);
    expect(opaqueTile.request).toBeUndefined();

    requestTiles(vp, [throwingDataTile]);
    await processOnce();
    throwingDataTile.resolveRequest({
      get data(): unknown {
        throw new Error("unexpected data getter failure");
      },
    });
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    expect(throwingDataTile.awaitingRead).toBe(true);
    throwingDataTile.resolveRead();
    await runMicroTasks();
    throwingDataTile.expectStatus(TileLoadStatus.Ready);
    expect(throwingDataTile.request).toBeUndefined();

    requestTiles(vp, [wrappedBytesTile]);
    await processOnce();
    wrappedBytesTile.resolveRequest({ data: new Uint8Array(2048) });
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(2048);
    wrappedBytesTile.resolveRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    wrappedBytesTile.expectStatus(TileLoadStatus.Ready);

    requestTiles(vp, [imageTile]);
    await processOnce();
    imageTile.resolveRequest(new ImageSource(new Uint8Array(512), ImageSourceFormat.Png));
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(512);
    imageTile.resolveRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    imageTile.expectStatus(TileLoadStatus.Ready);
  });

  it("ignores overridden non-numeric or non-finite byteLength values without polluting decodingBytes", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const vp = mockViewport(imodel);

    const symbolTile = new TestTile(tree, channel, 1);
    requestTiles(vp, [symbolTile]);
    await processOnce();
    symbolTile.resolveRequest({ data: Object.defineProperty(new Uint8Array(1), "byteLength", { value: Symbol() }) });
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    expect(symbolTile.awaitingRead).toBe(true);
    symbolTile.resolveRead();
    await runMicroTasks();
    symbolTile.expectStatus(TileLoadStatus.Ready);
    expect(symbolTile.request).toBeUndefined();
    expect(channel.decodingBytes).toBe(0);

    const stringGetterTile = new TestTile(tree, channel, 2);
    let getterReads = 0;
    const stringLengthPayload = Object.defineProperty(new Uint8Array(1), "byteLength", {
      get: () => {
        ++getterReads;
        return "1024";
      },
    });
    requestTiles(vp, [stringGetterTile]);
    await processOnce();
    stringGetterTile.resolveRequest({ data: stringLengthPayload });
    await runMicroTasks();
    expect(getterReads).toBe(1);
    expect(channel.decodingBytes).toBe(0);
    expect(stringGetterTile.awaitingRead).toBe(true);
    stringGetterTile.resolveRead();
    await runMicroTasks();
    stringGetterTile.expectStatus(TileLoadStatus.Ready);
    expect(stringGetterTile.request).toBeUndefined();

    const nonFiniteTile = new TestTile(tree, channel, 3);
    requestTiles(vp, [nonFiniteTile]);
    await processOnce();
    nonFiniteTile.resolveRequest({ data: Object.defineProperty(new Uint8Array(1), "byteLength", { value: Number.POSITIVE_INFINITY }) });
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    expect(nonFiniteTile.awaitingRead).toBe(true);
    nonFiniteTile.resolveRead();
    await runMicroTasks();
    nonFiniteTile.expectStatus(TileLoadStatus.Ready);
    expect(nonFiniteTile.request).toBeUndefined();

    channel.beginDecodingBytes(Number.NaN)();
    channel.beginDecodingBytes(Number.POSITIVE_INFINITY)();
    channel.beginDecodingBytes(-10)();
    channel.beginDecodingBytes("1024" as unknown as number)();
    channel.beginDecodingBytes(Symbol() as unknown as number)();
    expect(channel.decodingBytes).toBe(0);

    const validTile = new TestTile(tree, channel, 4);
    requestTiles(vp, [validTile]);
    await processOnce();
    validTile.resolveRequest(new Uint8Array(256));
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(256);
    validTile.resolveRead();
    await runMicroTasks();
    expect(channel.decodingBytes).toBe(0);
    validTile.expectStatus(TileLoadStatus.Ready);
  });

  it("skips sorting pending queue when priorities are uniform", async () => {
    const channel = new LoggingChannel(1);
    const tree = new TestTree(imodel, channel);
    const tiles = [1, 2, 3, 4].map((id) => {
      const t = new TestTile(tree, channel, id);
      t.computeLoadPriority = () => 0;
      return t;
    });
    const vp = mockViewport(imodel);
    requestTiles(vp, tiles);
    using sortSpyA = vi.spyOn((channel as any)._pending, "sort");
    using sortSpyB = vi.spyOn((channel as any)._previouslyPending, "sort");
    IModelApp.tileAdmin.process();
    expect(sortSpyA).not.toHaveBeenCalled();
    expect(sortSpyB).not.toHaveBeenCalled();

    // Changing one tile's priority out of order triggers sort on the active queue.
    tiles[3].computeLoadPriority = () => -10;
    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    expect(sortSpyA).toHaveBeenCalledTimes(1);
    expect(sortSpyB).not.toHaveBeenCalled();

    // Re-running out-of-order priorities after swapPending proves sortSpyB observes the first-pass queue too.
    requestTiles(vp, tiles);
    IModelApp.tileAdmin.process();
    expect(sortSpyA).toHaveBeenCalledTimes(1);
    expect(sortSpyB).toHaveBeenCalledTimes(1);

    for (const t of tiles)
      if (t.isActive)
        await t.resolveBoth();
  });
});
