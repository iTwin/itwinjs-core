/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createElectronBrowserProviderOption, ElectronBrowserProvider, resolveElectronBinary } from "../electron/provider.js";
import { createProviderWindowOptions } from "../electron/provider-session.js";

vi.mock("node:child_process", { spy: true });

const packageRoot = process.cwd();
const failureFixture = path.join(packageRoot, "src/test/fixtures/failure-and-wait.cjs");
const readyFixture = path.join(packageRoot, "src/test/fixtures/ready-and-wait.cjs");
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
    expect(visible.webPreferences?.offscreen).toBeUndefined();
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
