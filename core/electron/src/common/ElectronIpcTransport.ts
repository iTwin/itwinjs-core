/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { BentleyError, BentleyStatus, Logger, ProcessDetector } from "@itwin/core-bentley";
import {
  IModelError, iTwinChannel, RpcPushChannel, RpcPushConnection, RpcRequestFulfillment, RpcSerializedValue, SerializedRpcRequest,
} from "@itwin/core-common";
import { ElectronPushConnection, ElectronPushTransport } from "./ElectronPush.js";
import { ElectronRpcConfiguration } from "./ElectronRpcManager.js";
import { ElectronRpcProtocol } from "./ElectronRpcProtocol.js";

const OBJECTS_CHANNEL = iTwinChannel("rpc.objects");
const DATA_CHANNEL = iTwinChannel("rpc.data");
const INLINE_PAYLOAD_LIMIT = 64 * 1024;
const MAX_BATCH_MESSAGES = 16;
const MAX_BATCH_BYTES = 256 * 1024;

interface PartialPayload { id: string, index: number, data: Uint8Array }

/** @internal */
export interface IpcTransportMessage { id: string, parameters?: RpcSerializedValue, result?: RpcSerializedValue }

/** @internal */
export abstract class ElectronIpcTransport<TIn extends IpcTransportMessage = IpcTransportMessage, TOut extends IpcTransportMessage = IpcTransportMessage> {
  private _partials: Map<string, { message: TIn, received: number } | PartialPayload[]>;
  private _removeListeners: VoidFunction[] = [];
  protected _protocol: ElectronRpcProtocol;

  public get protocol() { return this._protocol; }

  public sendRequest(request: SerializedRpcRequest) {
    const value = this._extractValue(request);
    this._send(request, value);
  }

  public constructor(protocol: ElectronRpcProtocol) {
    this._protocol = protocol;
    this._partials = new Map();
    this._setupDataChannel();
    this._setupObjectsChannel();
    this.setupPush();
  }

  protected setupPush() { }

  private _setupDataChannel() {
    const removeListener = this.protocol.ipcSocket.addListener(DATA_CHANNEL, async (evt: any, chunk: PartialPayload) => {
      let pending = this._partials.get(chunk.id);
      if (!pending) {
        pending = [];
        this._partials.set(chunk.id, pending);
      }

      if (Array.isArray(pending)) {
        pending.push(chunk);
      } else {
        ++pending.received;

        const value = this._extractValue(pending.message);
        value.data[chunk.index] = chunk.data;

        if (pending.received === (value.chunks || 0)) {
          this.handleComplete(pending.message.id, evt);
        }
      }
    });
    this._removeListeners.push(removeListener);
  }

  private _setupObjectsChannel() {
    const removeListener = this.protocol.ipcSocket.addListener(OBJECTS_CHANNEL, async (evt: any, payload: TIn | TIn[]) => {
      if (Array.isArray(payload)) {
        for (const message of payload) {
          try {
            this._handleObjectsMessage(evt, message);
          } catch (err) {
            Logger.logError("ElectronIpcTransport", BentleyError.getErrorMessage(err));
          }
        }
      } else {
        this._handleObjectsMessage(evt, payload);
      }
    });
    this._removeListeners.push(removeListener);
  }

  private _handleObjectsMessage(evt: any, message: TIn) {
    const pending = this._partials.get(message.id);
    if (pending && !Array.isArray(pending)) {
      throw new IModelError(BentleyStatus.ERROR, `Message already received for id "${message.id}".`);
    }

    const value = this._extractValue(message);
    if (!pending && !(value.chunks || 0) && this.handleDirectMessage(message, evt))
      return;

    const partial = { message, received: 0 };
    this._partials.set(message.id, partial);

    if (pending && Array.isArray(pending)) {
      for (const chunk of pending) {
        ++partial.received;
        value.data[chunk.index] = chunk.data;
      }
    }

    if (partial.received === (value.chunks || 0)) {
      this.handleComplete(message.id, evt);
    }
  }

  /** Subclasses may override to process complete unchunked messages without inserting into `_partials`. */
  protected handleDirectMessage(_message: TIn, _evt: any): boolean {
    return false;
  }

  private _extractValue(t: IpcTransportMessage): RpcSerializedValue {
    if (t.parameters) {
      return t.parameters;
    }

    if (t.result) {
      return t.result;
    }

    throw new IModelError(BentleyStatus.ERROR, "Unknown value type.");
  }

  private _send(message: IpcTransportMessage, value: RpcSerializedValue, evt?: any) {
    const chunks = value.data;
    // Receivers already accept inline data when no chunks are pending. Bound the entire backing store, not just the view.
    if (message.result && !value.chunks && chunks.length === 1) {
      const byteSize = chunks[0].buffer.byteLength + 2 * value.objects.length;
      if (byteSize <= INLINE_PAYLOAD_LIMIT)
        return this.sendInlineResponse(message, byteSize, evt);
    }

    if (chunks.length) {
      value.chunks = chunks.length;
      value.data = [];
    }

    this.performSend(OBJECTS_CHANNEL, message, evt);

    for (let index = 0; index !== chunks.length; ++index) {
      const chunk: PartialPayload = { id: message.id, index, data: chunks[index] };
      this.performSend(DATA_CHANNEL, chunk, evt);
    }
  }

  protected sendInlineResponse(message: IpcTransportMessage, _byteSize: number, evt: any) {
    this.performSend(OBJECTS_CHANNEL, message, evt);
  }

  protected performSend(channel: string, message: any, evt: any) {
    (evt ? evt.sender : this.protocol.ipcSocket).send(channel, message);
  }

  protected abstract handleComplete(id: string, evt: any): void;

  /** @internal */
  public sendResponse(message: TOut, evt: any) {
    const value = this._extractValue(message);
    this._send(message, value, evt);
  }

  protected loadMessage(id: string) {
    const partial = this._partials.get(id);
    if (!partial || Array.isArray(partial)) {
      throw new IModelError(BentleyStatus.ERROR, `Incomplete transmission for id "${id}".`);
    }

    this._partials.delete(id);
    return partial.message;
  }

  public cleanup() {
    this._removeListeners.forEach((removeListener) => removeListener());
  }
}

/** @internal */
export class FrontendIpcTransport extends ElectronIpcTransport<RpcRequestFulfillment> {
  private _pushTransport?: ElectronPushTransport;

  protected override setupPush() {
    const pushTransport = new ElectronPushTransport(this);
    this._pushTransport = pushTransport;
    RpcPushChannel.setup(pushTransport);
  }

  protected override handleDirectMessage(message: RpcRequestFulfillment): boolean {
    this._dispatchResponse(message);
    return true;
  }

  protected async handleComplete(id: string) {
    this._dispatchResponse(this.loadMessage(id));
  }

  private _dispatchResponse(message: RpcRequestFulfillment) {
    if (this._pushTransport && this._pushTransport.consume(message)) {
      return;
    }

    const protocol = this._protocol;
    const request = protocol.requests.get(message.id);
    // A response may arrive after shutdown has removed the request.
    if (!request)
      return;

    request.notifyResponse(message);
  }
}

/** @internal */
export class BackendIpcTransport extends ElectronIpcTransport<SerializedRpcRequest, RpcRequestFulfillment> {
  private _browserWindow: any;
  private readonly _inlineBatches = new Map<any, { messages: RpcRequestFulfillment[], bytes: number, scheduled: boolean }>();

  protected override setupPush() {
    RpcPushConnection.for = (channel, client) => new ElectronPushConnection(channel, client, this);
    RpcPushChannel.enabled = true;
  }

  protected override handleDirectMessage(message: SerializedRpcRequest, evt: any): boolean {
    void this._fulfillRequest(message, evt);
    return true;
  }

  protected async handleComplete(id: string, evt: any) {
    await this._fulfillRequest(this.loadMessage(id), evt);
  }

  private async _fulfillRequest(message: SerializedRpcRequest, evt: any) {
    let response: RpcRequestFulfillment;
    try {
      const protocol = this._protocol;
      response = await protocol.fulfill(message);
    } catch (err) {
      response = await RpcRequestFulfillment.forUnknownError(message, err);
    }

    const raw = response.rawResult;
    response.rawResult = undefined; // Otherwise, it will be serialized in IPC layer and large responses will then crash the app
    this.sendResponse(response, evt);
    response.rawResult = raw;
  }

  protected override sendInlineResponse(message: IpcTransportMessage, byteSize: number, evt: any) {
    const sender = evt?.sender;
    if (!sender) {
      this.performSend(OBJECTS_CHANNEL, message, evt);
      return;
    }

    let batch = this._inlineBatches.get(sender);
    if (batch && batch.messages.length > 0 && batch.bytes + byteSize > MAX_BATCH_BYTES) {
      this._flushInlineBatch(sender);
      batch = undefined;
    }
    if (!batch) {
      batch = { messages: [], bytes: 0, scheduled: false };
      this._inlineBatches.set(sender, batch);
    }

    // Shallow-copy with rawResult omitted so restoring response.rawResult after sendResponse never leaks into deferred sends.
    batch.messages.push({ ...(message as RpcRequestFulfillment), rawResult: undefined });
    batch.bytes += byteSize;

    if (batch.messages.length >= MAX_BATCH_MESSAGES || batch.bytes >= MAX_BATCH_BYTES) {
      this._flushInlineBatch(sender);
    } else if (!batch.scheduled) {
      batch.scheduled = true;
      queueMicrotask(() => this._flushInlineBatch(sender));
    }
  }

  private _flushInlineBatch(sender: any) {
    const batch = this._inlineBatches.get(sender);
    if (!batch)
      return;

    this._inlineBatches.delete(sender);
    if (0 === batch.messages.length || sender.isDestroyed?.())
      return;

    try {
      sender.send(OBJECTS_CHANNEL, 1 === batch.messages.length ? batch.messages[0] : batch.messages);
    } catch (err) {
      if (sender.isDestroyed?.())
        return;
      Logger.logError("ElectronIpcTransport", BentleyError.getErrorMessage(err));
      // One uncloneable response must not strand unrelated requests in the same envelope.
      if (batch.messages.length > 1) {
        for (const message of batch.messages) {
          try {
            sender.send(OBJECTS_CHANNEL, message);
          } catch (sendError) {
            Logger.logError("ElectronIpcTransport", BentleyError.getErrorMessage(sendError));
          }
        }
      }
    }
  }

  public override cleanup() {
    this._inlineBatches.clear();
    super.cleanup();
  }

  protected override performSend(channel: string, message: any, evt: any) {
    if (evt) {
      if (evt.sender)
        this._flushInlineBatch(evt.sender);
      return super.performSend(channel, message, evt);
    }

    this._requireBrowserWindow();
    const target = ElectronRpcConfiguration.targetWindowId;
    const windows = target ? [this._browserWindow.fromId(target)] : this._browserWindow.getAllWindows();
    windows.forEach((window: any) => {
      this._flushInlineBatch(window.webContents);
      window.webContents.send(channel, message);
    });
  }

  private _requireBrowserWindow() {
    if (this._browserWindow) {
      return;
    }

    try { // Wrapping require in a try/catch signals to webpack that this is only an optional dependency
      this._browserWindow = require("electron").BrowserWindow; // eslint-disable-line @typescript-eslint/no-require-imports
    } catch (err) {
      throw new IModelError(BentleyStatus.ERROR, `Error requiring electron`, () => BentleyError.getErrorProps(err));
    }
  }
}

let transport: ElectronIpcTransport | undefined;

/** @internal */
export function initializeIpc(protocol: ElectronRpcProtocol) {
  if (transport && transport.protocol !== protocol) {
    transport.cleanup();
    transport = undefined;
  }

  if (undefined === transport)
    transport = ProcessDetector.isElectronAppFrontend ? new FrontendIpcTransport(protocol) : new BackendIpcTransport(protocol);

  return transport;
}
