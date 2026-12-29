/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { IpcWebSocketMessage, IpcWebSocketMessageType } from "../ipc/IpcWebSocket";
import { IpcWebSocketTransport } from "../ipc/IpcWebSocketTransport";

class Transport extends IpcWebSocketTransport {
  public send() { }
  public encode(sequence: number, ...data: unknown[]) {
    return this.serialize({ sequence, data, channel: "edit", type: IpcWebSocketMessageType.Send });
  }
  public receive: (frame: unknown, connection?: number) => Promise<IpcWebSocketMessage> = this.notifyIncoming.bind(this);
  public close(connection?: number) { this.notifyClose(connection); }
}

describe("IpcWebSocketTransport", () => {
  it("keeps JSON and binary parts separate across interleaved connections", async () => {
    const transport = new Transport();
    const bytes = new Uint8Array([1, 2]);
    const [header, first, second] = transport.encode(0, bytes, bytes);
    expect(await transport.receive(header)).toEqual(IpcWebSocketMessage.internal());
    const [json] = transport.encode(0, { id: "0x1", range: [1, 2, 3] });
    expect((await transport.receive(json, 2)).data).toEqual([{ id: "0x1", range: [1, 2, 3] }]);
    expect(await transport.receive(first)).toEqual(IpcWebSocketMessage.internal());
    expect((await transport.receive(second)).data).toEqual([bytes, bytes]);
  });

  it("delivers messages in sequence when a Blob delays an earlier message", async () => {
    const transport = new Transport();
    const [header, part] = transport.encode(0, new Float32Array([1, 2]));
    await transport.receive(header);
    const order: number[] = [];
    const receive = async (frame: unknown) => {
      const msg = await transport.receive(frame);
      if (!IpcWebSocketMessage.skip(msg))
        order.push(msg.sequence);
      return msg;
    };
    const [first, , , duplicate] = await Promise.all([
      receive(new Blob([part])), receive(transport.encode(2)[0]), receive(transport.encode(1)[0]), receive(transport.encode(2)[0]),
    ]);
    expect(first.data).toEqual([new Float32Array([1, 2])]);
    expect(order).toEqual([0, 1, 2]);
    expect(duplicate).toEqual(IpcWebSocketMessage.duplicate());
    expect(await transport.receive(transport.encode(0)[0])).toEqual(IpcWebSocketMessage.duplicate());
  });

  it("releases a backlog in order when the missing message arrives synchronously", async () => {
    const transport = new Transport();
    const order: number[] = [];
    const receive = async (sequence: number) => {
      const msg = await transport.receive(transport.encode(sequence)[0]);
      order.push(msg.sequence);
    };
    const burst = [3, 2, 1, 0].map(receive);
    await Promise.resolve();
    await Promise.all([...burst, receive(4)]);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it("drops pending messages on close and starts a new sequence", async () => {
    const transport = new Transport();
    const pending = transport.receive(transport.encode(1)[0]);
    transport.close();
    expect(await pending).toEqual(IpcWebSocketMessage.internal());
    expect((await transport.receive(transport.encode(0)[0])).sequence).toBe(0);
  });

  it("drops in-flight multipart Blob messages on close without affecting a reopened connection", async () => {
    let releaseUnwrap: ((buffer: ArrayBuffer) => void) | undefined;
    class DeferredTransport extends Transport {
      protected override unwrap(data: unknown) {
        if (data instanceof Blob) {
          return new Promise<ArrayBuffer>((resolve) => {
            releaseUnwrap = resolve;
          });
        }
        return super.unwrap(data);
      }
    }

    const transport = new DeferredTransport();
    const [header, part] = transport.encode(0, new Uint8Array([9, 8]));
    expect(await transport.receive(header, 1)).toEqual(IpcWebSocketMessage.internal());
    const inFlight = transport.receive(new Blob([part]), 1);
    const queued = transport.receive(transport.encode(1, "after")[0], 1);

    transport.close(1);
    expect(await queued).toEqual(IpcWebSocketMessage.internal());

    const reopened = await transport.receive(transport.encode(0, "fresh")[0], 1);
    expect(reopened.sequence).toBe(0);
    expect(reopened.data).toEqual(["fresh"]);

    releaseUnwrap?.(new Uint8Array([9, 8]).buffer);
    expect(await inFlight).toEqual(IpcWebSocketMessage.internal());
  });

  it("rejects malformed JSON and missing binary parts including escaped marker keys", async () => {
    const transport = new Transport();
    await expect(transport.receive("{not-json")).rejects.toThrow(SyntaxError);
    await expect(transport.receive(JSON.stringify(["{not-json", 0]))).rejects.toThrow(SyntaxError);

    // Multipart message with malformed inner JSON rejects once followers arrive.
    expect(await transport.receive(JSON.stringify(["{not-json", 1]), 3)).toEqual(IpcWebSocketMessage.internal());
    await expect(transport.receive(new Uint8Array([1]), 3)).rejects.toThrow(SyntaxError);

    // Missing binary part for DataView (type 9) rejects with and without Unicode-escaped "ipc" key.
    const missingPartMsg = JSON.stringify({ type: IpcWebSocketMessageType.Send, channel: "edit", sequence: 0, data: [{ ipc: "binary", type: 9, index: 0 }] });
    await expect(transport.receive(JSON.stringify([missingPartMsg, 0]), 4)).rejects.toThrow(TypeError);

    const escapedMarkerMsg = '{"type":0,"channel":"edit","sequence":0,"data":[{"ip\\u0063":"binary","type":9,"index":0}]}';
    await expect(transport.receive(JSON.stringify([escapedMarkerMsg, 0]), 5)).rejects.toThrow(TypeError);
  });
});
