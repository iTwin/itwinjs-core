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
    {
      title: "Flush inline response batches eagerly at limits and drop pending batches on destroyed senders or cleanup.",
      func: testInlineBatchLimitsAndLifecycle,
    },
    {
      title: "Flush inline response batches before exceeding MAX_BATCH_BYTES with non-divisor sizes.",
      func: testInlineBatchByteLimitCrossing,
    },
    {
      title: "Flush pending inline responses before non-batched responses to preserve BASE ordering and error isolation.",
      func: testMixedResponseOrderingAndErrorIsolation,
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
  const check = (chunks: Uint8Array[], extraMessages: number, objects = "") => {
    channels.length = 0;
    transport.sendResponse({ id: "response", result: { objects, data: chunks } }, undefined);
    deepStrictEqual(received.shift(), chunks);
    deepStrictEqual(channels, [OBJECTS_CHANNEL, ...Array(extraMessages).fill("itwin.rpc.data")]);
  };

  check([], 0);
  check([data], 0);
  check([new Uint8Array(64 * 1024)], 0);
  check([large], 1);
  check([large.subarray(0, 1)], 1);
  check([data], 1, "x".repeat(32 * 1024));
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

async function testInlineBatchLimitsAndLifecycle() {
  const socket: IpcSocket = {
    send: () => undefined,
    addListener: () => () => undefined,
    removeListener: () => undefined,
  };
  const backend = new BackendIpcTransport({ ipcSocket: socket } as unknown as ElectronRpcProtocol);
  const makeResp = (id: string, byteLength: number) => ({
    id,
    interfaceName: "test",
    result: { objects: "", data: [new Uint8Array(byteLength)] },
    rawResult: undefined,
    status: 200,
  });

  // Eager flush at MAX_BATCH_MESSAGES (16) before microtask; 17th flushes on microtask.
  const countSent: any[] = [];
  const countSender = { send: (_channel: string, payload: any) => countSent.push(payload) };
  for (let i = 0; i < 15; ++i)
    backend.sendResponse(makeResp(`m-${i}`, 1), { sender: countSender });
  deepStrictEqual(countSent.length, 0);
  backend.sendResponse(makeResp("m-15", 1), { sender: countSender });
  deepStrictEqual(countSent.length, 1);
  deepStrictEqual(Array.isArray(countSent[0]), true);
  deepStrictEqual(countSent[0].length, 16);
  backend.sendResponse(makeResp("m-16", 1), { sender: countSender });
  deepStrictEqual(countSent.length, 1);
  await Promise.resolve();
  deepStrictEqual(countSent.length, 2);
  deepStrictEqual(Array.isArray(countSent[1]), false);
  deepStrictEqual(countSent[1].id, "m-16");

  // Eager flush at MAX_BATCH_BYTES (256 KiB): 4 x 64 KiB inline payloads flush synchronously on the 4th.
  const bytesSent: any[] = [];
  const bytesSender = { send: (_channel: string, payload: any) => bytesSent.push(payload) };
  for (let i = 0; i < 3; ++i)
    backend.sendResponse(makeResp(`b-${i}`, 64 * 1024), { sender: bytesSender });
  deepStrictEqual(bytesSent.length, 0);
  backend.sendResponse(makeResp("b-3", 64 * 1024), { sender: bytesSender });
  deepStrictEqual(bytesSent.length, 1);
  deepStrictEqual(Array.isArray(bytesSent[0]), true);
  deepStrictEqual(bytesSent[0].length, 4);

  // Destroyed sender before flush skips sending completely.
  let destroyedSends = 0;
  const destroyedSender = {
    isDestroyed: () => true,
    send: () => { ++destroyedSends; },
  };
  backend.sendResponse(makeResp("d-0", 1), { sender: destroyedSender });
  backend.sendResponse(makeResp("d-1", 1), { sender: destroyedSender });
  await Promise.resolve();
  deepStrictEqual(destroyedSends, 0);

  // Sender destroyed mid-send does not attempt per-message retries.
  let midDestroy = false;
  let midDestroySends = 0;
  const midDestroySender = {
    isDestroyed: () => midDestroy,
    send: () => {
      ++midDestroySends;
      midDestroy = true;
      throw new Error("Object has been destroyed");
    },
  };
  backend.sendResponse(makeResp("md-0", 1), { sender: midDestroySender });
  backend.sendResponse(makeResp("md-1", 1), { sender: midDestroySender });
  await Promise.resolve();
  deepStrictEqual(midDestroySends, 1);

  // cleanup() clears queued batches so scheduled microtasks do not send.
  let afterCleanupSends = 0;
  const cleanupSender = { send: () => { ++afterCleanupSends; } };
  backend.sendResponse(makeResp("c-0", 1), { sender: cleanupSender });
  backend.cleanup();
  await Promise.resolve();
  deepStrictEqual(afterCleanupSends, 0);
}

async function testInlineBatchByteLimitCrossing() {
  const socket: IpcSocket = {
    send: () => undefined,
    addListener: () => () => undefined,
    removeListener: () => undefined,
  };
  const backend = new BackendIpcTransport({ ipcSocket: socket } as unknown as ElectronRpcProtocol);
  const makeResp = (id: string, byteLength: number, objects = "") => ({
    id,
    interfaceName: "test",
    result: { objects, data: [new Uint8Array(byteLength)] },
    rawResult: undefined,
    status: 200,
  });
  const envelopeMessages = (payload: any) => (Array.isArray(payload) ? payload : [payload]);
  const envelopeIds = (payload: any) => envelopeMessages(payload).map((m: any) => m.id);
  const envelopeBytes = (payload: any) => envelopeMessages(payload).reduce(
    (sum: number, m: any) => sum + m.result.data[0].buffer.byteLength + 2 * m.result.objects.length,
    0,
  );

  // 5 x 60 KiB responses must flush the first 4 (240 KiB) before queuing the 5th (60 KiB).
  const crossSent: any[] = [];
  const crossSender = { send: (_channel: string, payload: any) => crossSent.push(payload) };
  for (let i = 0; i < 4; ++i)
    backend.sendResponse(makeResp(`c-${i}`, 60 * 1024), { sender: crossSender });
  deepStrictEqual(crossSent.length, 0);
  backend.sendResponse(makeResp("c-4", 60 * 1024), { sender: crossSender });
  deepStrictEqual(crossSent.length, 1);
  deepStrictEqual(Array.isArray(crossSent[0]), true);
  deepStrictEqual(envelopeIds(crossSent[0]), ["c-0", "c-1", "c-2", "c-3"]);
  deepStrictEqual(envelopeBytes(crossSent[0]), 240 * 1024);
  await Promise.resolve();
  deepStrictEqual(crossSent.length, 2);
  deepStrictEqual(Array.isArray(crossSent[1]), false);
  deepStrictEqual(envelopeIds(crossSent[1]), ["c-4"]);
  deepStrictEqual(envelopeBytes(crossSent[1]), 60 * 1024);

  // Non-divisor sizes landing exactly on MAX_BATCH_BYTES (4 x 60 KiB + 16 KiB = 256 KiB) still flush eagerly in one envelope.
  const exactSent: any[] = [];
  const exactSender = { send: (_channel: string, payload: any) => exactSent.push(payload) };
  for (let i = 0; i < 4; ++i)
    backend.sendResponse(makeResp(`e-${i}`, 60 * 1024), { sender: exactSender });
  deepStrictEqual(exactSent.length, 0);
  backend.sendResponse(makeResp("e-4", 16 * 1024), { sender: exactSender });
  deepStrictEqual(exactSent.length, 1);
  deepStrictEqual(Array.isArray(exactSent[0]), true);
  deepStrictEqual(envelopeIds(exactSent[0]), ["e-0", "e-1", "e-2", "e-3", "e-4"]);
  deepStrictEqual(envelopeBytes(exactSent[0]), 256 * 1024);

  // Serialized objects accounting (2 bytes/char) pushing 2 bytes over MAX_BATCH_BYTES triggers pre-flush.
  const objSent: any[] = [];
  const objSender = { send: (_channel: string, payload: any) => objSent.push(payload) };
  for (let i = 0; i < 4; ++i)
    backend.sendResponse(makeResp(`o-${i}`, 60 * 1024), { sender: objSender });
  backend.sendResponse(makeResp("o-4", 16 * 1024, "x"), { sender: objSender });
  deepStrictEqual(objSent.length, 1);
  deepStrictEqual(envelopeIds(objSent[0]), ["o-0", "o-1", "o-2", "o-3"]);
  deepStrictEqual(envelopeBytes(objSent[0]), 240 * 1024);
  await Promise.resolve();
  deepStrictEqual(objSent.length, 2);
  deepStrictEqual(envelopeIds(objSent[1]), ["o-4"]);
  deepStrictEqual(envelopeBytes(objSent[1]), 16 * 1024 + 2);

  // Error isolation is preserved when pre-flushing a batch containing an uncloneable response.
  const delivered: string[] = [];
  const errSender = {
    send: (_channel: string, payload: any) => {
      if (Array.isArray(payload) || payload.id === "bad-0")
        throw new Error("Cannot clone response");
      delivered.push(payload.id);
    },
  };
  backend.sendResponse(makeResp("bad-0", 60 * 1024), { sender: errSender });
  for (let i = 1; i < 4; ++i)
    backend.sendResponse(makeResp(`ok-${i}`, 60 * 1024), { sender: errSender });
  backend.sendResponse(makeResp("ok-4", 60 * 1024), { sender: errSender });
  deepStrictEqual(delivered, ["ok-1", "ok-2", "ok-3"]);
  await Promise.resolve();
  deepStrictEqual(delivered, ["ok-1", "ok-2", "ok-3", "ok-4"]);

  backend.cleanup();
}

async function testMixedResponseOrderingAndErrorIsolation() {
  const backendSocket: IpcSocket = {
    send: () => undefined,
    addListener: () => () => undefined,
    removeListener: () => undefined,
  };
  const backend = new BackendIpcTransport({ ipcSocket: backendSocket } as unknown as ElectronRpcProtocol);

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
  const expectedIds = ["r-0", "r-1", "r-2", "r-3", "r-4", "r-5", "r-6", "r-7", "r-8"];
  for (const id of expectedIds)
    requests.set(id, { notifyResponse: (r) => resolved.push(r.id) });
  const frontend = new FrontendIpcTransport({ ipcSocket: frontSocket, requests } as unknown as ElectronRpcProtocol);

  const senderA = {
    send: (channel: string, payload: any) => {
      frontListeners.get(channel)!(new Event("ipc"), structuredClone(payload));
    },
  };
  const sentB: any[] = [];
  const senderB = { send: (_channel: string, payload: any) => sentB.push(payload) };

  const makeInline = (id: string, byte = 1) => ({
    id,
    interfaceName: "test",
    result: { objects: "", data: [new Uint8Array([byte])] },
    rawResult: undefined,
    status: 200,
  });
  const makeJson = (id: string) => ({
    id,
    interfaceName: "test",
    result: { objects: '{"ok":true}', data: [] },
    rawResult: undefined,
    status: 200,
  });
  const makeMultipart = (id: string) => ({
    id,
    interfaceName: "test",
    result: { objects: "", data: [new Uint8Array([1]), new Uint8Array([2])] },
    rawResult: undefined,
    status: 200,
  });
  const makeLarge = (id: string) => ({
    id,
    interfaceName: "test",
    result: { objects: "", data: [new Uint8Array(64 * 1024 + 1)] },
    rawResult: undefined,
    status: 200,
  });

  // Queue an unrelated inline response on senderB to verify senderA flushes do not disturb senderB.
  backend.sendResponse(makeInline("b-0"), { sender: senderB });

  // Interleave inline binary responses with JSON-only, multipart, and large responses on senderA.
  backend.sendResponse(makeInline("r-0"), { sender: senderA });
  backend.sendResponse(makeInline("r-1"), { sender: senderA });
  backend.sendResponse(makeJson("r-2"), { sender: senderA });
  backend.sendResponse(makeInline("r-3"), { sender: senderA });
  backend.sendResponse(makeMultipart("r-4"), { sender: senderA });
  backend.sendResponse(makeInline("r-5"), { sender: senderA });
  backend.sendResponse(makeLarge("r-6"), { sender: senderA });
  backend.sendResponse(makeInline("r-7"), { sender: senderA });
  backend.sendResponse(makeInline("r-8"), { sender: senderA });

  // Non-batched sends flushed preceding senderA inline responses synchronously without flushing senderB.
  deepStrictEqual(sentB.length, 0);
  deepStrictEqual(resolved, ["r-0", "r-1", "r-2", "r-3", "r-4", "r-5", "r-6"]);

  await Promise.resolve();
  deepStrictEqual(resolved, expectedIds);
  deepStrictEqual((frontend as any)._partials.size, 0);
  deepStrictEqual(sentB.length, 1);
  deepStrictEqual(Array.isArray(sentB[0]), false);
  deepStrictEqual(sentB[0].id, "b-0");

  // Error isolation: an uncloneable queued inline response must not strand siblings or the following non-batched response.
  const delivered: string[] = [];
  const errSender = {
    send: (_channel: string, payload: any) => {
      if (Array.isArray(payload) || payload.id === "bad" || payload.id === "bad-only")
        throw new Error("Cannot clone response");
      delivered.push(payload.id);
    },
  };
  backend.sendResponse(makeInline("bad"), { sender: errSender });
  backend.sendResponse(makeInline("good"), { sender: errSender });
  backend.sendResponse(makeJson("json-after"), { sender: errSender });
  deepStrictEqual(delivered, ["good", "json-after"]);

  backend.sendResponse(makeInline("bad-only"), { sender: errSender });
  backend.sendResponse(makeJson("json-after-single"), { sender: errSender });
  deepStrictEqual(delivered, ["good", "json-after", "json-after-single"]);

  // Broadcast/push sends (evt = undefined) also flush pending inline responses for matching webContents.
  const pushSent: string[] = [];
  const pushSender = {
    send: (_channel: string, payload: any) => {
      for (const msg of Array.isArray(payload) ? payload : [payload])
        pushSent.push(msg.id);
    },
  };
  (backend as any)._browserWindow = {
    getAllWindows: () => [{ webContents: pushSender }],
    fromId: () => ({ webContents: pushSender }),
  };
  backend.sendResponse(makeInline("p-inline"), { sender: pushSender });
  backend.sendResponse(makeJson("p-broadcast"), undefined);
  deepStrictEqual(pushSent, ["p-inline", "p-broadcast"]);

  backend.cleanup();
  frontend.cleanup();
}
