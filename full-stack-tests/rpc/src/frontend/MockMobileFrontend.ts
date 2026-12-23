/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

// This module is also loaded by the Node unit tests, so it must not import browser-only packages or use the global WebSocket.

/** The parts of a WebSocket needed to wait for it to connect. */
export type ConnectingSocket = Pick<WebSocket, "readyState" | "OPEN" | "addEventListener">;

/** What setting up the mock mobile frontend needs from the page it runs in. */
export interface MockMobileFrontendHost {
  /** Ask the backend for the token that authenticates the mobile socket. */
  requestRpcToken(): Promise<string>;
  /** Publish the mobile backend's port and token where the mobile RPC protocol reads them. */
  setLocationHash(hash: string): void;
  /** Initialize the mobile RPC client, which opens its socket, and return that socket. */
  initializeClient(): ConnectingSocket;
}

/** Connect the page to the mock mobile backend listening on `port`, and wait for the connection to be usable. */
export async function setupMockMobileFrontend(port: number, host: MockMobileFrontendHost): Promise<void> {
  const rpcToken = await host.requestRpcToken();
  host.setLocationHash(`port=${port}&rpcToken=${rpcToken}`);
  const socket = host.initializeClient();

  // Every test file runs in a new page, which opens its own socket to the mobile backend. Until that socket has
  // connected, the backend still holds the previous page's socket, which is closed, and cannot send to this page.
  await waitUntilOpen(socket);
}

/** Resolve once `socket` is open. Reject if it fails to connect or closes first. */
export async function waitUntilOpen(socket: ConnectingSocket): Promise<void> {
  if (socket.readyState === socket.OPEN)
    return;

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("The mobile RPC socket failed to connect.")), { once: true });
    socket.addEventListener("close", () => reject(new Error("The mobile RPC socket closed before it connected.")), { once: true });
  });
}
