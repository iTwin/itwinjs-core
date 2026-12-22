/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import { assert, base64StringToUint8Array, IModelStatus } from "@itwin/core-bentley";
import { ImageSource } from "@itwin/core-common";
import { IModelApp } from "../IModelApp";
import { Viewport } from "../Viewport";
import { ReadonlyTileUserSet, Tile, TileContent, TileLoadPriority, TileLoadStatus, TileRequestChannel, TileTree, TileUser } from "./internal";

/** Represents a pending or active request to load the contents of a [[Tile]]. The request coordinates with the [[Tile.requestContent]] to obtain the raw content and
 * [[Tile.readContent]] to convert the result into a [[RenderGraphic]]. TileRequests are created internally as needed; it is never necessary or useful for external code to create them.
 * @public
 * @extensions
 */
export class TileRequest {
  /** The requested tile. While the request is pending or active, `tile.request` points back to this TileRequest. */
  public readonly tile: Tile;
  /** The channel via which the request will be executed. */
  public readonly channel: TileRequestChannel;
  /** The set of [[TileUser]]s that are awaiting the result of this request. When this becomes empty, the request is canceled because no user cares about it.
   * @internal
   */
  public users: ReadonlyTileUserSet;
  private _state: TileRequest.State;
  private _reconnectCountAtDispatch = 0;
  private _dynamicGraphics = false;
  private _cloudRead?: { changeset: string; contentId: string };
  /** Determines the order in which pending requests are pulled off the queue to become active. A tile with a lower priority value takes precedence over one with a higher value. */
  public priority = 0;

  /** Constructor */
  public constructor(tile: Tile, user: TileUser) {
    this._state = TileRequest.State.Queued;
    this.tile = tile;
    this.channel = tile.channel;
    this.users = IModelApp.tileAdmin.getTileUserSetForRequest(user);
  }

  /** The set of [[Viewport]]s that are awaiting the result of this request. When this becomes empty, the request is canceled because no user cares about it. */
  public get viewports(): Iterable<Viewport> {
    return TileUser.viewportsFromUsers(this.users);
  }

  /** The request's current state. */
  public get state(): TileRequest.State { return this._state; }

  /** True if the request has been enqueued but not yet dispatched. */
  public get isQueued() { return TileRequest.State.Queued === this._state; }

  /** True if the request has been canceled. */
  public get isCanceled(): boolean {
    // If iModel was closed, cancel immediately
    if (this.tile.iModel.tiles.isDisposed)
      return true;

    // After we've received the raw tile data, always finish processing it - otherwise tile may end up in limbo (and producing tile content should be faster than re-requesting raw data).
    if (TileRequest.State.Loading === this._state)
      return false;

    // If no user cares about this tile any more, we're canceled.
    return this.users.isEmpty;
  }

  /** The tile tree to which the requested [[Tile]] belongs. */
  public get tree(): TileTree { return this.tile.tree; }

  /** Indicate that the specified user is awaiting the result of this request.
   * @internal
   */
  public addUser(user: TileUser): void {
    this.users = IModelApp.tileAdmin.getTileUserSetForRequest(user, this.users);
  }

  private get _isObsolete(): boolean {
    if (this._cloudRead) {
      // A cache request may outlive the selection. Never deliver its result to a replacement tile or version.
      return this.tile.request !== this || this.tree.isDisposed || this.tile.iModel.tiles.isDisposed || this.tile.loadStatus === TileLoadStatus.Abandoned
        || this.tile.iModel.changeset.id !== this._cloudRead.changeset || this.tile.contentId !== this._cloudRead.contentId;
    }

    if (!this._dynamicGraphics)
      return false;

    // A temporarily unselected tile can still use its response. An abandoned or replaced one cannot.
    const status = this.tile.loadStatus;
    return status === TileLoadStatus.Abandoned || (this.tile.request !== this && status !== TileLoadStatus.NotLoaded);
  }

  private discardObsolete(content?: TileContent): boolean {
    if (!this._isObsolete)
      return false;

    if (this.tile.request === this)
      this.notifyAndClear();
    this._state = TileRequest.State.Failed;
    content?.graphic?.[Symbol.dispose]();
    return true;
  }

  /** Transition the request from "queued" to "active", kicking off a series of asynchronous operations usually beginning with an http request, and -
   * if the request is not subsequently canceled - resulting in either a successfully-loaded Tile, or a failed ("not found") Tile.
   * @internal
   */
  public async dispatch(onHttpResponse: () => void): Promise<void> {
    if (this.isCanceled)
      return;

    assert(this._state === TileRequest.State.Queued);
    this._state = TileRequest.State.Dispatched;
    // The tree can revert to static priority before this request completes.
    this._dynamicGraphics = this.channel === IModelApp.tileAdmin.channels.elementGraphicsRpc && this.tree.loadPriority === TileLoadPriority.Dynamic;
    if (this.channel === IModelApp.tileAdmin.channels.iModelChannels.cloudStorage)
      this._cloudRead = { changeset: this.tile.iModel.changeset.id, contentId: this.tile.contentId };
    this._reconnectCountAtDispatch = IModelApp.tileAdmin.reconnectCount;
    let response;
    try {
      response = await this.channel.requestContent(this.tile, () => this.isCanceled);
      if (this._cloudRead && this.discardObsolete())
        return;

      // Set this now, so our `isCanceled` check can see it.
      this._state = TileRequest.State.Loading;
    } catch (err: any) {
      if (this.discardObsolete())
        return;

      if (err.errorNumber && err.errorNumber === IModelStatus.ServerTimeout) {
        // Invalidate scene - if tile is re-selected, it will be re-requested.
        this.notifyAndClear();
        this._state = TileRequest.State.Failed;
        this.channel.recordTimeout();
      } else {
        // Unknown error - not retryable
        this.setFailed();
      }
      return;
    } finally {
      onHttpResponse();
    }

    if (this.isCanceled)
      return;

    if (undefined === response && this.channel.onNoContent(this)) {
      // Invalidate scene - if tile is re-selected, it will be re-requested - presumably via a different channel.
      this.notifyAndClear();
      this._state = TileRequest.State.Failed;
      return;
    }

    return this.handleResponse(response);
  }

  /** Cancels this request. This leaves the associated Tile's state untouched.
   * @internal
   */
  public cancel(): void {
    this.notifyAndClear();
    if (TileRequest.State.Dispatched === this._state)
      this.channel.onActiveRequestCanceled(this);

    this._state = TileRequest.State.Failed;
  }

  /** Invalidates the scene of each [[TileUser]] interested in this request - typically because the request succeeded, failed, or was canceled. */
  private notify(): void {
    this.users.forEach((user) => {
      if (user.onRequestStateChanged)
        user.onRequestStateChanged(this);
    });
  }

  /** Invalidates the scene of each [[TileUser]] interested in this request and clears the set of interested users. */
  private notifyAndClear(): void {
    this.notify();
    this.users = IModelApp.tileAdmin.emptyTileUserSet;
    this.tile.request = undefined;
  }

  private setFailed() {
    this.notifyAndClear();
    this._state = TileRequest.State.Failed;
    this.channel.recordFailure();

    const tile = this.tile;
    const tileAdmin = IModelApp.tileAdmin;
    if (!tile.retriesLoadWhenOnline) {
      tile.setNotFound();
      return;
    }

    if (tileAdmin.isOffline) {
      // Retrying immediately would fail again and redraw in a loop, so wait until the network is back.
      tile.setNotFound();
      tileAdmin.retryWhenOnline(tile.tree.iModel, tile.tree, () => tile.resetNotFound());
    } else if (tileAdmin.reconnectCount === this._reconnectCountAtDispatch) {
      tile.setNotFound();
    }

    // Otherwise the browser reconnected while this request was pending, so leave the tile to be requested once more.
  }

  /** Invoked when the raw tile content becomes available, to convert it into a tile graphic. */
  private async handleResponse(response: TileRequest.Response): Promise<void> {
    let content: TileContent | undefined;
    let data: TileRequest.ResponseData | undefined;
    if (undefined !== response) {
      if (typeof response === "string")
        data = base64StringToUint8Array(response);
      else if (response instanceof Uint8Array || response instanceof ImageSource)
        data = response;
      else if (response instanceof ArrayBuffer)
        data = new Uint8Array(response);
      else if (typeof response === "object") {
        if ("content" in response)
          content = response.content;
        else if ("data" in response)
          data = response;
      }
    }

    if (this.discardObsolete(content))
      return;

    if (!content && !data) {
      this.setFailed();
      return;
    }

    const responseBytes = data instanceof Uint8Array
      ? data.byteLength
      : data instanceof ImageSource
        ? (typeof data.data === "string" ? data.data.length : data.data.byteLength)
        : data && "data" in data
          ? (typeof data.data === "string" ? data.data.length : data.data.byteLength)
          : 0;
    const releaseDecodingBytes = !content && responseBytes > 0 ? this.channel.beginDecodingBytes(responseBytes) : undefined;
    try {
      const start = Date.now();
      if (!content) {
        assert(undefined !== data);
        content = await this.tile.readContent(data, IModelApp.renderSystem, () => this.isCanceled || this._isObsolete);
        if (this.discardObsolete(content) || this.isCanceled)
          return;
      }

      this._state = TileRequest.State.Completed;
      this.tile.setContent(content);
      this.notifyAndClear();
      this.channel.recordCompletion(this.tile, content, Date.now() - start);
    } catch {
      if (!this.discardObsolete())
        this.setFailed();
    } finally {
      releaseDecodingBytes?.();
    }
  }
}

/** @public */
export namespace TileRequest {
  /** The type of a raw response to a request for tile content. Processed upon receipt into a [[TileRequest.Response]] type.
   * [[Tile.requestContent]] produces a response of this type; it is then converted to a [[Tile.ResponseData]] from which [[Tile.readContent]]
   * can produce a [[RenderGraphic]].
   * @public
   */
  export type Response = Uint8Array | ArrayBuffer | string | ImageSource | { content: TileContent } | { data: any } | undefined;

  /** The input to [[Tile.readContent]], to be converted into a [[RenderGraphic]].
   * @public
   */
  export type ResponseData = Uint8Array | ImageSource | { data: any };

  /** The states through which a [[TileRequest]] proceeds. During the first 3 states, the [[Tile]]'s `request` member is defined,
   * and its [[Tile.LoadStatus]] is computed based on the state of its request.
   *@ public
   */
  export enum State {
    /** Initial state. Request is pending but not yet dispatched. */
    Queued,
    /** Follows `Queued` when request begins to be actively processed. */
    Dispatched,
    /** Follows `Dispatched` when the response to the request is being converted into tile graphics. */
    Loading,
    /** Follows `Loading` when tile graphic has successfully been produced. */
    Completed,
    /** Follows any state in which an error prevents progression, or during which the request was canceled. */
    Failed,
  }
}
