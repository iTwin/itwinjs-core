/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from "vitest";
import { type MockMobileFrontendHost, setupMockMobileFrontend } from "../frontend/MockMobileFrontend";

const connecting = 0;
const open = 1;

class FakeSocket extends EventTarget {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- the name is WebSocket's
  public readonly OPEN = open;
  public constructor(public readyState: number) { super(); }
}

function startSetup(socket: FakeSocket) {
  const calls: string[] = [];
  const host: MockMobileFrontendHost = {
    requestRpcToken: async () => { calls.push("requestRpcToken"); return "token"; },
    setLocationHash: (hash) => calls.push(`setLocationHash ${hash}`),
    initializeClient: () => { calls.push("initializeClient"); return socket; },
  };

  let finished = false;
  const setup = setupMockMobileFrontend(7020, host).then(() => { finished = true; });
  return { calls, setup, isFinished: () => finished };
}

/** Let everything that does not depend on the socket run to completion. */
async function settle() {
  for (let i = 0; i < 3; ++i)
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Mock mobile frontend setup", () => {
  it("publishes the port and token before initializing the client", async () => {
    const { calls, setup } = startSetup(new FakeSocket(open));
    await setup;
    expect(calls).toEqual(["requestRpcToken", "setLocationHash port=7020&rpcToken=token", "initializeClient"]);
  });

  it("finishes without waiting when the socket is already open", async () => {
    const socket = new FakeSocket(open);
    const { setup, isFinished } = startSetup(socket);
    await settle();
    expect(isFinished()).toBe(true);
    await setup;
  });

  it("does not finish until a connecting socket opens", async () => {
    const socket = new FakeSocket(connecting);
    const { calls, setup, isFinished } = startSetup(socket);

    await settle();
    expect(calls).toContain("initializeClient");
    expect(isFinished()).toBe(false);

    socket.readyState = open;
    socket.dispatchEvent(new Event("open"));
    await setup;
    expect(isFinished()).toBe(true);
  });

  it("fails when the socket fails to connect", async () => {
    const socket = new FakeSocket(connecting);
    const { calls, setup } = startSetup(socket);
    await settle();
    expect(calls).toContain("initializeClient");

    socket.dispatchEvent(new Event("error"));
    await expect(setup).rejects.toThrow("The mobile RPC socket failed to connect.");
  });

  it("fails when the socket closes before it connects", async () => {
    const socket = new FakeSocket(connecting);
    const { calls, setup } = startSetup(socket);
    await settle();
    expect(calls).toContain("initializeClient");

    socket.dispatchEvent(new Event("close"));
    await expect(setup).rejects.toThrow("The mobile RPC socket closed before it connected.");
  });
});
