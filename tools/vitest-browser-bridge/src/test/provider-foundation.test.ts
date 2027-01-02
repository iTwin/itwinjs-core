/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createElectronBrowserProviderOption, ElectronBrowserProvider, resolveElectronBinary } from "../electron/provider.js";
import { createProviderWindowOptions } from "../electron/provider-session.js";

vi.mock("node:child_process", { spy: true });

const packageRoot = process.cwd();
const failureFixture = path.join(packageRoot, "src/test/fixtures/failure-and-wait.cjs");
const readyFixture = path.join(packageRoot, "src/test/fixtures/ready-and-wait.cjs");
const readyThenExitFixture = path.join(packageRoot, "src/test/fixtures/ready-then-exit.cjs");
const fakeProject = {
  config: {
    root: packageRoot,
    browser: { headless: true },
  },
};

function createProvider(electronArgs: string[], startupTimeout = 2_000, closeTimeout = 2_000): ElectronBrowserProvider {
  return new ElectronBrowserProvider(
    fakeProject,
    {},
    path.join(packageRoot, "does-not-need-to-exist.js"),
    {
      electronBinary: process.execPath,
      electronArgs,
      startupTimeout,
      closeTimeout,
    },
  );
}

describe("Electron provider foundation", () => {
  it("keeps context isolation and the sandbox enabled for iframe preloads", () => {
    const options = createProviderWindowOptions("/tmp/consumer-preload.cjs", true);
    expect(options.show).toBe(false);
    expect(options.webPreferences).toMatchObject({
      preload: "/tmp/consumer-preload.cjs",
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true,
      sandbox: true,
    });
  });

  it("renders offscreen only when headless", () => {
    // A hidden window throttles requestAnimationFrame to about 1 Hz once a canvas is shown; offscreen rendering avoids it.
    expect(createProviderWindowOptions(undefined, true).webPreferences?.offscreen).toBe(true);
    const visible = createProviderWindowOptions(undefined, false);
    expect(visible.show).toBe(true);
    expect(visible.webPreferences?.offscreen).toBe(false);
  });

  it("creates a Vitest 4 provider with parallelism disabled", () => {
    const option = createElectronBrowserProviderOption({}, "/tmp/provider-session.js");
    expect(option.name).toBe("electron");
    expect(option.supportedBrowser).toEqual(["electron"]);
    const provider = option.providerFactory(fakeProject as Parameters<typeof option.providerFactory>[0]);
    expect(provider.supportsParallelism).toBe(false);
    expect(provider.getCommandsContext("session")).toEqual({});
  });

  it("launches the Electron executable from the bridge's own dependency", () => {
    // The bridge package depends on Electron; consumers do not need to supply it.
    const bridgeElectron: unknown = createRequire(path.join(packageRoot, "package.json"))("electron");
    expect(typeof bridgeElectron).toBe("string");
    expect(resolveElectronBinary()).toBe(bridgeElectron);
    expect(fs.existsSync(resolveElectronBinary())).toBe(true);
    expect(resolveElectronBinary("/custom/electron")).toBe("/custom/electron");
  });

  it.each([
    { port: undefined, args: [] },
    { port: 9223, args: ["--remote-debugging-port=9223"] },
  ])("enables renderer debugging only when a port is configured: $port", async ({ port, args }) => {
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => { throw new Error("spawn intercepted"); });
    try {
      const option = createElectronBrowserProviderOption({ remoteDebuggingPort: port }, "/tmp/provider-session.js");
      const provider = option.providerFactory(fakeProject as Parameters<typeof option.providerFactory>[0]);
      await expect(provider.openPage("inspector", "http://127.0.0.1:1", { parallel: false }))
        .rejects.toThrow("spawn intercepted");
      expect(spawn.mock.calls[0][1]).toEqual([...args, "/tmp/provider-session.js"]);
    } finally {
      spawn.mockRestore();
    }
  });

  it("reports an Electron process that exits before the session is ready", async () => {
    const provider = createProvider(["--version"]);
    await expect(provider.openPage("early-exit", "http://127.0.0.1:1", { parallel: false }))
      .rejects.toThrow(/exited before ready/);
    await provider.close();
  });

  it("handles an IPC disconnect while cleaning up a failed session", async () => {
    const provider = createProvider([failureFixture]);
    await expect(provider.openPage("startup-failure", "http://127.0.0.1:1", { parallel: false }))
      .rejects.toThrow("fixture startup failure");
    await provider.close();
  });

  it("terminates the provider-owned process during teardown", async () => {
    const provider = createProvider([readyFixture]);
    await provider.openPage("teardown", "http://127.0.0.1:1", { parallel: false });
    await provider.close();
    await provider.close();
  });

  it("allows debugger startup without a readiness timeout", async () => {
    const provider = createProvider([readyFixture], 0);
    try {
      await provider.openPage("debug-startup", "http://127.0.0.1:1", { parallel: false });
    } finally {
      await provider.close();
    }
  });

  it("does not finish opening after teardown starts", async () => {
    const provider = createProvider([readyFixture]);
    const opening = provider.openPage("cancel-startup", "http://127.0.0.1:1", { parallel: false });
    const openingExpectation = expect(opening).rejects.toThrow("BrowserProvider is closing");

    await provider.close();
    await openingExpectation;
  });

  it("rejects parallel sessions instead of silently sharding them", async () => {
    const provider = createProvider([readyFixture]);
    await expect(provider.openPage("parallel", "http://127.0.0.1:1", { parallel: true }))
      .rejects.toThrow("does not support parallel sessions");
    await provider.close();
  });
});

/** Stands in for the Electron process, so that a test decides exactly how the process ends. */
class FakeElectronProcess extends EventEmitter {
  /** No process id: the provider then signals only this object, and never a real process group. */
  public readonly pid = undefined;
  public connected = true;
  public readonly messages: unknown[] = [];
  public readonly signals: NodeJS.Signals[] = [];
  /** How the process reacts to a shutdown message or to a signal from the provider. */
  public onShutdown: (() => void) | undefined;
  public onSignal: ((signal: NodeJS.Signals) => void) | undefined;

  public send(message: unknown, callback?: (error: Error | null) => void): boolean {
    this.messages.push(message);
    callback?.(null);
    queueMicrotask(() => this.onShutdown?.());
    return true;
  }

  public kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    queueMicrotask(() => this.onSignal?.(signal));
    return true;
  }

  public end(code: number | null, signal: NodeJS.Signals | null): void {
    this.connected = false;
    this.emit("close", code, signal);
  }
}

describe("Electron provider exit reporting", () => {
  let consoleError: MockInstance<typeof console.error>;
  let spawn: MockInstance<typeof childProcess.spawn> | undefined;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    spawn?.mockRestore();
    spawn = undefined;
  });

  function unexpectedExitReports(): unknown[][] {
    return consoleError.mock.calls.filter((args) => typeof args[0] === "string" && args[0].includes("exited unexpectedly"));
  }

  /** Open a session whose Electron process is the fake, and wait until the session is ready. */
  async function openWithFakeProcess(sessionId: string): Promise<{ provider: ElectronBrowserProvider, electron: FakeElectronProcess }> {
    const electron = new FakeElectronProcess();
    spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => electron as unknown as childProcess.ChildProcess);
    const provider = createProvider([]);
    const opening = provider.openPage(sessionId, "http://127.0.0.1:1", { parallel: false });
    await vi.waitFor(() => expect(electron.listenerCount("message")).toBe(1));
    electron.emit("message", { type: "ready", sessionId });
    await opening;
    return { provider, electron };
  }

  it.each([
    { name: "a signal the provider did not send", code: null, signal: "SIGSEGV" as const, expected: "code=none, signal=SIGSEGV" },
    { name: "a termination signal the provider did not send", code: null, signal: "SIGTERM" as const, expected: "code=none, signal=SIGTERM" },
    { name: "a non-zero exit code", code: 1, signal: null, expected: "code=1, signal=none" },
    // Windows reports a native crash as an NTSTATUS exit code, which is only recognizable in hex.
    { name: "a Windows access violation", code: 0xC0000005, signal: null, expected: "code=3221225477 (0xC0000005), signal=none" },
  ])("reports an Electron process that ends with $name", async ({ code, signal, expected }) => {
    const { provider, electron } = await openWithFakeProcess("crashed-session");

    electron.end(code, signal);

    expect(unexpectedExitReports()).toEqual([[`[vitest-browser-bridge:crashed-session] Electron process exited unexpectedly: ${expected}`]]);
    await provider.close();
    expect(unexpectedExitReports()).toHaveLength(1);
    expect(electron.messages).toEqual([]);
    expect(electron.signals).toEqual([]);
  });

  it("does not report a process that exits cleanly when asked to shut down", async () => {
    const { provider, electron } = await openWithFakeProcess("shutdown-session");
    electron.onShutdown = () => electron.end(0, null);

    await provider.close();

    expect(electron.messages).toEqual([{ type: "shutdown" }]);
    expect(unexpectedExitReports()).toEqual([]);
  });

  it("does not report a process ended by a signal the provider sent", async () => {
    const { provider, electron } = await openWithFakeProcess("terminated-session");
    // Without an IPC channel the provider cannot ask for a shutdown, so it terminates the process itself.
    electron.connected = false;
    electron.onSignal = (signal) => electron.end(null, signal);

    await provider.close();

    expect(electron.signals).toEqual(["SIGTERM"]);
    expect(unexpectedExitReports()).toEqual([]);
  });

  it("reports a real process that exits with an error after the session is ready", async () => {
    const provider = createProvider([readyThenExitFixture]);
    try {
      await provider.openPage("real-crash", "http://127.0.0.1:1", { parallel: false });
      await vi.waitFor(() => expect(unexpectedExitReports()).toEqual([["[vitest-browser-bridge:real-crash] Electron process exited unexpectedly: code=3, signal=none"]]));
    } finally {
      await provider.close();
    }
  });

  it("does not report a real process that the provider shuts down", async () => {
    const provider = createProvider([readyFixture]);
    await provider.openPage("real-teardown", "http://127.0.0.1:1", { parallel: false });
    await provider.close();
    expect(unexpectedExitReports()).toEqual([]);
  });
});
