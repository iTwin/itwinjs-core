/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module IpcSocket
 */

import { IpcWebSocketMessage } from "./IpcWebSocket";

function isBuffer(val: any): boolean {
  return val && typeof (val.constructor) !== "undefined" && typeof (val.constructor.isBuffer) === "function" && val.constructor.isBuffer(val);
}

interface Marker { ipc: "binary", type: number, index: number }
const types = [Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, DataView];

type Deliver = (message: IpcWebSocketMessage) => void;

/** A Blob can finish decoding after later messages on the same socket. */
class Incoming {
  public partial?: { json: string, followers: number, parts: any[] };
  private _next = 0;
  private readonly _pending = new Map<number, { message: IpcWebSocketMessage, deliver: Deliver }>();
  private _closed = false;

  public accept(message: IpcWebSocketMessage, deliver: Deliver) {
    const { sequence } = message;
    if (this._closed)
      return deliver(IpcWebSocketMessage.internal());

    if (sequence < this._next || this._pending.has(sequence))
      return deliver(IpcWebSocketMessage.duplicate());

    if (sequence !== this._next) {
      this._pending.set(sequence, { message, deliver });
      return;
    }

    deliver(message);
    // Let the caller subscribe to this message before releasing the backlog.
    ++this._next;
    if (this._pending.has(this._next))
      queueMicrotask(() => this.flush());
  }

  private flush() {
    while (this._pending.size) {
      const next = this._pending.get(this._next);
      if (!next)
        break;

      this._pending.delete(this._next);
      next.deliver(next.message);
      ++this._next;
    }
  }

  public close() {
    this._closed = true;
    for (const entry of this._pending.values())
      entry.deliver(IpcWebSocketMessage.internal());

    this._pending.clear();
  }
}

/** @internal */
export abstract class IpcWebSocketTransport {
  private readonly _incoming = new Map<any, Incoming>();

  public abstract send(message: IpcWebSocketMessage): void;

  protected unwrap(data: any) {
    return (typeof (Blob) !== "undefined" && data instanceof Blob) ? data.arrayBuffer() : data;
  }

  // An async wrapper can let later frames overtake queued promises during adoption.
  // eslint-disable-next-line @typescript-eslint/promise-function-async
  protected notifyIncoming(data: any, connection: any): Promise<IpcWebSocketMessage> {
    return new Promise((resolve, reject) => {
      let incoming = this._incoming.get(connection);
      if (!incoming) {
        incoming = new Incoming();
        this._incoming.set(connection, incoming);
      }

      const partial = incoming.partial;
      if (!partial) {
        const [json, followers] = JSON.parse(data);
        if (!followers)
          return incoming.accept(parseMessage(json, []), resolve);

        incoming.partial = { json, followers, parts: [] };
        return resolve(IpcWebSocketMessage.internal());
      }

      if (partial.parts.push(data) < partial.followers)
        return resolve(IpcWebSocketMessage.internal());

      incoming.partial = undefined;
      Promise.all(partial.parts.map((part) => this.unwrap(part)))
        .then((parts) => incoming.accept(parseMessage(partial.json, parts), resolve))
        .catch(reject);
    });
  }

  protected serialize(data: IpcWebSocketMessage): any[] {
    const parts: any[] = [];
    const objects = JSON.stringify(data, (_key, value) => {
      if (!ArrayBuffer.isView(value) && !isBuffer(value))
        return value;

      const type = isBuffer(value) ? 0 : types.indexOf(value.constructor);
      return { ipc: "binary", type, index: parts.push(value) - 1 } satisfies Marker;
    });
    return [JSON.stringify([objects, parts.length]), ...parts];
  }

  protected notifyClose(connection: any) {
    this._incoming.get(connection)?.close();
    this._incoming.delete(connection);
  }
}

function parseMessage(json: string, parts: any[]): IpcWebSocketMessage {
  // Retain marker handling even for escaped keys and messages with missing parts.
  if (!parts.length && !json.includes('"ipc"') && !json.includes("\\u"))
    return JSON.parse(json);

  return JSON.parse(json, (_key, value) => {
    if (value?.ipc !== "binary" || !Object.prototype.hasOwnProperty.call(value, "ipc"))
      return value;

    const marker: Marker = value;
    return new types[marker.type](parts[marker.index]);
  });
}
