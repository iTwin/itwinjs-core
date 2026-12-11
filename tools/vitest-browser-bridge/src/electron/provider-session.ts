/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  ipcMain,
  session,
  type Session,
} from "electron";
import * as path from "node:path";
import { clearBackendCallbacks } from "../callbacks/backend.js";
import { installElectronCallbackHandler } from "../callbacks/electron.js";
import {
  isSessionShutdownMessage,
  parseProviderSessionConfiguration,
  type ProviderSessionConfiguration,
  type ProviderSessionMessage,
  SESSION_CONFIGURATION_ENV,
} from "./session-protocol.js";

/** Create the security-sensitive BrowserWindow options used by every provider session.
 * @internal
 */
export function createProviderWindowOptions(preload: string | undefined, headless: boolean): BrowserWindowConstructorOptions {
  return {
    show: !headless,
    webPreferences: {
      ...(preload === undefined ? {} : { preload }),
      contextIsolation: true,
      nodeIntegration: false,
      // Vitest runs the tester in a same-origin iframe. The consumer preload is needed in that
      // iframe, while node integration remains disabled in both page worlds.
      nodeIntegrationInSubFrames: true,
      // Match production ElectronHost: preloads may only require Electron, so a test fails if a preload
      // starts depending on Node.
      sandbox: true,
      // A hidden (never shown) window never presents compositor frames. Once the page shows any canvas,
      // Chromium then drops requestAnimationFrame to about 1 Hz, which stalls iTwin.js's render loop and
      // tile loading. Offscreen rendering paints into a bitmap instead of the hidden window and keeps
      // frames at the normal rate. A visible (debug) window renders normally.
      offscreen: headless,
    },
  };
}

async function loadBackendInit(modulePath: string | undefined): Promise<void> {
  if (modulePath === undefined)
    return;

  // Backend init modules are compiled by the consuming package and intentionally run in the
  // Electron main process, not in the Vitest renderer and not through a production RPC layer.
  await require(modulePath);
}

function sendToProvider(message: ProviderSessionMessage): void {
  try {
    process.send?.(message, () => {});
  } catch {
    // The provider may already have disconnected while Electron was shutting down.
  }
}

function exitProviderProcess(exitCode: number): void {
  if (!process.connected) {
    // runProviderSession completed cleanup, and no parent remains to terminate Electron's helpers.
    process.kill(process.platform === "win32" ? process.pid : -process.pid, "SIGKILL");
    return;
  }
  process.disconnect();
  app.exit(exitCode);
}

/** Run one provider-owned Electron main process. This function never collects or executes tests.
 * @internal
 */
export async function runProviderSession(environment: ProviderSessionConfiguration): Promise<number> {
  // Linux/Xvfb agents need explicit software WebGL opt-in, as in the former Certa harness.
  if (process.platform === "linux") {
    app.commandLine.appendSwitch("enable-unsafe-swiftshader");
    // Under Xvfb, the first GPU process fails to initialize and Chromium relaunches it on SwiftShader. A WebGL
    // context created before that relaunch is lost, which closes the tester page. Starting on SwiftShader
    // avoids the race, as Certa did. A visible (debug) window keeps the real GPU.
    if (environment.headless)
      app.commandLine.appendSwitch("use-angle", "swiftshader");
  }

  // Isolate Electron profile state in the provider-created per-session temporary directory.
  app.setPath("userData", path.join(environment.cacheDir, "electron-user-data"));

  let browserSession: Session | undefined;
  let bridgePreloadId: string | undefined;
  let disposeCallbacks: (() => void) | undefined;
  let window: BrowserWindow | undefined;
  let exitCode = 0;
  let settled = false;
  let ready = false;
  let startupPreloadError: Error | undefined;
  let resolveShutdown: () => void;
  const shutdown = new Promise<void>((resolve) => {
    resolveShutdown = resolve;
  });
  const completesBeforeShutdown = async (work: Promise<unknown>): Promise<boolean> => Promise.race([
    work.then(() => true),
    shutdown.then(() => false),
  ]);

  const finish = (code: number) => {
    if (settled)
      return;
    exitCode = code;
    settled = true;
    resolveShutdown();
  };
  const onSignal = () => finish(0);
  const onProviderDisconnect = () => finish(0);
  const onProviderMessage = (message: unknown) => {
    if (isSessionShutdownMessage(message))
      finish(0);
  };
  const onWindowClosed = () => {
    if (settled)
      return;
    console.error(`[vitest-browser-bridge:${environment.sessionId}] provider window closed unexpectedly.`);
    finish(1);
  };
  const onRenderGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
    console.error(`[vitest-browser-bridge:${environment.sessionId}] renderer exited: ${details.reason}`);
    finish(1);
  };
  const onPreloadError = (_event: Electron.Event, preloadPath: string, error: Error) => {
    const failure = new Error(`Preload ${preloadPath} threw: ${error.message}`, { cause: error });
    if (!ready) {
      // A throwing preload does not reject loadURL, so startup checks this before reporting ready.
      startupPreloadError ??= failure;
      return;
    }
    // Preloads also run when Vitest reloads its tester iframe, after the session is ready.
    console.error(`[vitest-browser-bridge:${environment.sessionId}] ${failure.message}`);
    finish(1);
  };

  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("disconnect", onProviderDisconnect);
  process.on("message", onProviderMessage);
  if (!process.connected)
    finish(0);

  try {
    if (!await completesBeforeShutdown(app.whenReady()))
      return exitCode;

    clearBackendCallbacks();
    if (!await completesBeforeShutdown(loadBackendInit(environment.backendInitModule)))
      return exitCode;

    browserSession = session.defaultSession;
    bridgePreloadId = browserSession.registerPreloadScript({
      type: "frame",
      filePath: path.join(__dirname, "bridge-preload.js"),
    });

    window = new BrowserWindow(createProviderWindowOptions(environment.preloadModule, environment.headless));
    disposeCallbacks = installElectronCallbackHandler(ipcMain, window.webContents.id);
    window.once("closed", onWindowClosed);
    window.webContents.once("render-process-gone", onRenderGone);
    window.webContents.on("preload-error", onPreloadError);

    if (!await completesBeforeShutdown(window.loadURL(environment.url)))
      return exitCode;
    if (startupPreloadError !== undefined)
      throw startupPreloadError;

    ready = true;
    sendToProvider({ type: "ready", sessionId: environment.sessionId });
    await shutdown;
    return exitCode;
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    process.off("disconnect", onProviderDisconnect);
    process.off("message", onProviderMessage);
    disposeCallbacks?.();
    if (window !== undefined) {
      window.off("closed", onWindowClosed);
      window.webContents.off("render-process-gone", onRenderGone);
      window.webContents.off("preload-error", onPreloadError);
      if (!window.isDestroyed())
        window.destroy();
    }
    if (browserSession !== undefined && bridgePreloadId !== undefined)
      browserSession.unregisterPreloadScript(bridgePreloadId);
    clearBackendCallbacks();
  }
}

async function startProviderSession(): Promise<void> {
  let environment: ProviderSessionConfiguration | undefined;
  try {
    environment = parseProviderSessionConfiguration(process.env[SESSION_CONFIGURATION_ENV]);
    const exitCode = await runProviderSession(environment);
    exitProviderProcess(exitCode);
  } catch (error) {
    if (environment !== undefined) {
      sendToProvider({
        type: "failure",
        sessionId: environment.sessionId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    console.error("Electron provider session failed:", error);
    exitProviderProcess(1);
  }
}

// Electron evaluates the application entry with `require.main` set to its own bootstrap module,
// so process.type is the reliable distinction from Node-side unit-test imports.
if (process.type === "browser")
  void startProviderSession();
