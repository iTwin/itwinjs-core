/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { deepStrictEqual } from "node:assert/strict";
import { BeDuration } from "@itwin/core-bentley";
import { IpcListener, IpcSocket } from "@itwin/core-common";
import { ElectronRpcProtocol } from "../../common/ElectronRpcProtocol";
import { BackendIpcTransport, ElectronIpcTransport, FrontendIpcTransport } from "../../common/ElectronIpcTransport";
import type { TestSuite } from "./ElectronBackendTests";

const OBJECTS_CHANNEL = "itwin.rpc.objects";

export const electronIpcTransportTestSuite: TestSuite = {
  title: "ElectronIpcTransport tests.",
  tests: [
    {
      title: "Should ignore a response after its request was removed during shutdown.",
      func: testLateResponseAfterShutdown,
    },
    {
      title: "Deliver a small binary response in one message, keeping large and multipart responses split.",
      func: testBinaryResponses,
    },
    {
      title: "Combine ready inline responses per sender in bounded microtask envelopes and complete unchunked messages directly.",
      func: testBatchedInlineResponses,
    },
  ],
};

async function testBinaryResponses() {
  const listeners = new Map<string, IpcListener>();
  const channels: string[] = [];
  const socket: IpcSocket = {
    addListener: (channel, listener) => {
      listeners.set(channel, listener);
      return () => listeners.delete(channel);
    },
    removeListener: (channel) => listeners.delete(channel),
    send: (channel, message) => {
      channels.push(channel);
      listeners.get(channel)!(new Event("ipc"), structuredClone(message));
    },
  };

  const received: Uint8Array[][] = [];
  class Loopback extends ElectronIpcTransport {
    protected handleComplete(id: string) {
      received.push(this.loadMessage(id).result!.data);
    }
  }

  const protocol: Pick<ElectronRpcProtocol, "ipcSocket"> = { ipcSocket: socket };
  const transport = new Loopback(protocol as ElectronRpcProtocol);
  const data = new Uint8Array([1, 2, 3]);
  const large = new Uint8Array(64 * 1024 + 1);
  const check = (chunks: Uint8Array[], extraMessages: number) => {
    channels.length = 0;
    transport.sendResponse({ id: "response", result: { objects: "", data: chunks } }, undefined);
    deepStrictEqual(received.shift(), chunks);
    deepStrictEqual(channels, [OBJECTS_CHANNEL, ...Array(extraMessages).fill("itwin.rpc.data")]);
  };

  check([], 0);
  check([data], 0);
  check([large], 1);
  check([large.subarray(0, 1)], 1);
  check([data, data], 2);
  transport.cleanup();
}

async function testLateResponseAfterShutdown() {
  const listeners = new Map<string, IpcListener>();
  const socket: IpcSocket = {
    send: () => undefined,
    addListener: (channel, listener) => {
      listeners.set(channel, listener);
      return () => listeners.delete(channel);
    },
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener)
        listeners.delete(channel);
    },
  };
  // A real ElectronRpcProtocol would register itself as the module-wide transport singleton. The
  // transport only reads these two members, so a stub of exactly that surface keeps the test isolated.
  const protocol: Pick<ElectronRpcProtocol, "ipcSocket" | "requests"> = { ipcSocket: socket, requests: new Map() };
  new FrontendIpcTransport(protocol as ElectronRpcProtocol);
  const objectsListener = listeners.get(OBJECTS_CHANNEL);
  if (!objectsListener)
    throw new Error(`No listener registered for ${OBJECTS_CHANNEL}`);

  const response = {
    id: "late-response",
    interfaceName: "test",
    result: { data: [] },
    rawResult: undefined,
    status: 0,
  };

  // The transport dispatches the response without awaiting it, so a failure surfaces as an unhandled
  // rejection rather than propagating out of the listener.
  const rejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    // The request map is empty, as it is after ElectronApp.shutdown() disposes requests.
    objectsListener(new Event("ipc"), response);
    await BeDuration.wait(1); // give Node a turn to report an unhandled rejection
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }

  deepStrictEqual(rejections, []);
}

async function testBatchedInlineResponses() {
  const listeners = new Map<string, IpcListener>();
  const socket: IpcSocket = {
    send: () => undefined,
    addListener: (channel, listener) => {
      listeners.set(channel, listener);
      return () => listeners.delete(channel);
    },
    removeListener: (channel) => listeners.delete(channel),
  };

  const sentA: Array<{ channel: string, payload: any }> = [];
  const sentB: Array<{ channel: string, payload: any }> = [];
  const senderA = { send: (channel: string, payload: any) => sentA.push({ channel, payload }) };
  const senderB = { send: (channel: string, payload: any) => sentB.push({ channel, payload }) };

  const backend = new BackendIpcTransport({ ipcSocket: socket } as unknown as ElectronRpcProtocol);
  const makeResp = (id: string, byte: number) => ({
    id,
    interfaceName: "test",
    result: { objects: "", data: [new Uint8Array([byte])] },
    rawResult: { shouldNotLeak: true } as unknown,
    status: 200,
  });

  // Queue 3 responses to senderA and 1 to senderB in the same turn.
  for (let i = 0; i < 3; ++i) {
    const r = makeResp(`a-${i}`, i + 1);
    const raw = r.rawResult;
    r.rawResult = undefined;
    backend.sendResponse(r, { sender: senderA });
    r.rawResult = raw;
  }
  const rb = makeResp("b-0", 9);
  rb.rawResult = undefined;
  backend.sendResponse(rb, { sender: senderB });

  // Wait one microtask flush.
  await Promise.resolve();
  deepStrictEqual(sentA.length, 1);
  deepStrictEqual(Array.isArray(sentA[0].payload), true);
  deepStrictEqual(sentA[0].payload.length, 3);
  deepStrictEqual(sentA[0].payload[0].rawResult, undefined);

  // Single response to senderB is sent directly (not wrapped in an array).
  deepStrictEqual(sentB.length, 1);
  deepStrictEqual(Array.isArray(sentB[0].payload), false);
  deepStrictEqual(sentB[0].payload.id, "b-0");

  // Feed the batched array into FrontendIpcTransport and verify all 3 requests resolve directly without _partials entries.
  const frontListeners = new Map<string, IpcListener>();
  const frontSocket: IpcSocket = {
    send: () => undefined,
    addListener: (channel, listener) => {
      frontListeners.set(channel, listener);
      return () => frontListeners.delete(channel);
    },
    removeListener: (channel) => frontListeners.delete(channel),
  };
  const resolved: string[] = [];
  const requests = new Map<string, { notifyResponse: (r: any) => void }>();
  for (let i = 0; i < 3; ++i)
    requests.set(`a-${i}`, { notifyResponse: (r) => resolved.push(r.id) });

  const frontend = new FrontendIpcTransport({ ipcSocket: frontSocket, requests } as unknown as ElectronRpcProtocol);
  const envelope = structuredClone(sentA[0].payload);
  envelope.splice(1, 0, { id: "malformed" });
  frontListeners.get(OBJECTS_CHANNEL)!(new Event("ipc"), envelope);
  deepStrictEqual(resolved, ["a-0", "a-1", "a-2"]);
  deepStrictEqual((frontend as any)._partials.size, 0);

  const delivered: string[] = [];
  const sender = { send: (_channel: string, message: { id: string }) => {
    if (Array.isArray(message) || message.id === "bad")
      throw new Error("Cannot clone response");
    delivered.push(message.id);
  } };
  for (const id of ["bad", "good"])
    backend.sendResponse({ ...makeResp(id, 1), rawResult: undefined }, { sender });
  await Promise.resolve();
  deepStrictEqual(delivered, ["good"]);

  backend.cleanup();
  frontend.cleanup();
}
