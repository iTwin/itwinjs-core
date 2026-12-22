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
  public close() { this.notifyClose(undefined); }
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
});
