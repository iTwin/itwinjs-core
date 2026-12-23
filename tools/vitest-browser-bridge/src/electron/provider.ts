/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import { defineBrowserProvider } from "@vitest/browser";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
  isProviderSessionMessage,
  type ProviderSessionConfiguration,
  SESSION_CONFIGURATION_ENV,
} from "./session-protocol.js";

/** Options for the Electron BrowserProvider.
 * @internal
 */
export interface ElectronProviderOptions {
  /** Absolute path to an optional backend initialization module. */
  readonly backendInitModule?: string;
  /** Absolute path to an optional consumer preload module. */
  readonly preloadModule?: string;
  /** Enable the Electron renderer's loopback debugging endpoint on this port. Disabled by default. */
  readonly remoteDebuggingPort?: number;
  /** Milliseconds to wait for the provider session to become ready. Use 0 to disable the timeout. */
  readonly startupTimeout?: number;
}

/** The part of Vitest's `TestProject` the provider reads. `createElectronBrowserProviderOption` passes
 * Vitest's own project here, so if Vitest renames or retypes these fields the package stops compiling
 * instead of drifting silently.
 */
interface ElectronProject {
  readonly config: {
    readonly root: string;
    readonly browser: {
      readonly headless?: boolean;
    };
  };
}

interface ElectronProcessOptions {
  readonly electronBinary?: string;
  readonly electronArgs?: readonly string[];
  readonly startupTimeout?: number;
  readonly closeTimeout?: number;
}

type ProcessTermination = readonly [
  code: number | null,
  signal: NodeJS.Signals | null,
  error?: Error,
];

const DEFAULT_STARTUP_TIMEOUT = 30_000;
const DEFAULT_CLOSE_TIMEOUT = 5_000;
const FORCE_KILL_TIMEOUT = 1_000;

function cleanupCacheDir(cacheDir: string): void {
  try {
    // On Windows, Chromium helpers can hold the profile open for a moment after the main process
    // exits. Retry instead of leaving the directory behind in %TEMP%.
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Teardown is best effort after the child process has gone away.
  }
}

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

// On Windows this terminates only the Electron main process. Chromium helpers exit when they lose
// their connection to it, but a process started by a backend init module would be left running.
// No current consumer starts one.
function signalChildProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      // Electron launches utility and renderer helpers. A detached process group lets provider
      // teardown terminate those children rather than leaving them behind as orphan processes.
      process.kill(-child.pid, signal);
    } catch {
      // The process group may already have exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The process may have exited between the group and direct kill calls.
  }
}

/** Resolve the Electron executable the provider launches: this package's own `electron` dependency,
 * the repository's `electron` catalog version. The package's main export is the executable path;
 * it downloads the binary on first use if it is missing.
 * @internal
 */
export function resolveElectronBinary(override?: string): string {
  if (override !== undefined)
    return override;

  const electronBinary: unknown = createRequire(import.meta.url)("electron");
  if (typeof electronBinary !== "string")
    throw new Error("The Electron package did not resolve to an executable path.");
  return electronBinary;
}

/** Windows reports native crashes as NTSTATUS exit codes such as 0xC0000005, which are only recognizable in hex. */
function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  const exitCode = code === null ? "none" : code > 255 ? `${code} (0x${code.toString(16).toUpperCase()})` : `${code}`;
  return `code=${exitCode}, signal=${signal ?? "none"}`;
}

class ElectronSession {
  private readonly _child: ChildProcess;
  private readonly _termination: Promise<ProcessTermination>;
  private _closePromise: Promise<void> | undefined;
  private _terminated = false;
  private readonly _sentSignals = new Set<NodeJS.Signals>();

  public constructor(
    projectRoot: string,
    sessionEntryPath: string,
    private readonly _configuration: ProviderSessionConfiguration,
    private readonly _processOptions: ElectronProcessOptions,
  ) {
    this._child = spawn(
      resolveElectronBinary(_processOptions.electronBinary),
      [...(_processOptions.electronArgs ?? []), sessionEntryPath],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          [SESSION_CONFIGURATION_ENV]: JSON.stringify(_configuration),
        },
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        detached: process.platform !== "win32",
      },
    );

    this._termination = new Promise<ProcessTermination>((resolve) => {
      let processError: Error | undefined;
      this._child.once("error", (error) => processError = error);
      this._child.once("close", (code, signal) => {
        this._terminated = true;
        // A crash in the Electron main process only shows up as a closed tester page, so record how the process ended.
        // Vitest may already be closing the session by then, so go by the exit status: a signal this session
        // did not send, or a non-zero exit code.
        if ((signal !== null && !this._sentSignals.has(signal)) || (code !== null && code !== 0))
          console.error(`[vitest-browser-bridge:${_configuration.sessionId}] Electron process exited unexpectedly: ${describeExit(code, signal)}`);
        cleanupCacheDir(_configuration.cacheDir);
        resolve([code, signal, processError]);
      });
    });
  }

  public async start(timeoutMs: number): Promise<void> {
    let resolveReady: (() => void) | undefined;
    let rejectReady: ((error: Error) => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const onMessage = (message: unknown) => {
      if (!isProviderSessionMessage(message) || message.sessionId !== this._configuration.sessionId)
        return;
      if (message.type === "ready")
        resolveReady?.();
      else
        rejectReady?.(new Error(`Electron provider session ${this._configuration.sessionId} failed: ${message.message}`));
    };

    this._child.on("message", onMessage);
    try {
      await Promise.race([
        ready,
        this._termination.then(([code, signal, processError]): never => {
          if (processError !== undefined)
            throw new Error(`Electron provider session ${this._configuration.sessionId} failed before ready: ${processError.message}`, { cause: processError });
          throw new Error(`Electron provider session ${this._configuration.sessionId} exited before ready: code=${code ?? "none"}, signal=${signal ?? "none"}`);
        }),
        new Promise<never>((_resolve, reject) => {
          if (timeoutMs > 0) {
            timeout = setTimeout(() => reject(new Error(
              `Timed out after ${timeoutMs}ms waiting for Electron provider session ${this._configuration.sessionId} to load ${this._configuration.url}`,
            )), timeoutMs);
          }
        }),
      ]);
    } finally {
      this._child.off("message", onMessage);
      if (timeout !== undefined)
        clearTimeout(timeout);
    }
  }

  public async close(): Promise<void> {
    this._closePromise ??= this._close();
    try {
      await this._closePromise;
    } catch (error) {
      this._closePromise = undefined;
      throw error;
    }
  }

  private async _waitForTermination(timeoutMs: number): Promise<boolean> {
    if (this._terminated)
      return true;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this._termination.then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timeout !== undefined)
        clearTimeout(timeout);
    }
  }

  private _signal(signal: NodeJS.Signals): void {
    this._sentSignals.add(signal);
    signalChildProcess(this._child, signal);
  }

  private async _close(): Promise<void> {
    if (this._terminated)
      return;

    try {
      if (this._child.connected) {
        this._child.send({ type: "shutdown" }, (error) => {
          if (error !== null && !this._terminated)
            this._signal("SIGTERM");
        });
      } else
        this._signal("SIGTERM");
    } catch {
      this._signal("SIGTERM");
    }

    if (await this._waitForTermination(this._processOptions.closeTimeout ?? DEFAULT_CLOSE_TIMEOUT))
      return;

    this._signal("SIGTERM");
    if (await this._waitForTermination(FORCE_KILL_TIMEOUT))
      return;

    this._signal("SIGKILL");
    if (!await this._waitForTermination(FORCE_KILL_TIMEOUT))
      throw new Error(`Electron provider process ${this._child.pid ?? "unknown"} did not exit after SIGKILL.`);
  }
}

/** A Vitest 4 BrowserProvider that owns only Electron process and window lifecycle.
 * @internal
 */
export class ElectronBrowserProvider {
  public readonly name = "electron";
  public readonly supportsParallelism = false;

  private _session: ElectronSession | undefined;
  private _opening: Promise<void> | undefined;
  private _closing = false;

  public constructor(
    private readonly _project: ElectronProject,
    private readonly _options: ElectronProviderOptions,
    private readonly _sessionEntryPath: string,
    private readonly _processOptions: ElectronProcessOptions = {},
  ) {}

  public getCommandsContext(_sessionId: string): Record<string, unknown> {
    // This foundation deliberately exposes no locator, input, screenshot, or custom command API.
    return {};
  }

  public async openPage(sessionId: string, url: string, { parallel }: { parallel: boolean }): Promise<void> {
    if (parallel)
      throw new Error("The Electron BrowserProvider does not support parallel sessions.");
    if (this._closing)
      throw new Error("The Electron BrowserProvider is already closed.");
    if (this._opening !== undefined)
      throw new Error("The Electron BrowserProvider is already opening a session.");

    const opening = this._openPage(sessionId, url);
    this._opening = opening;
    try {
      await opening;
    } finally {
      if (this._opening === opening)
        this._opening = undefined;
    }
  }

  public async close(): Promise<void> {
    this._closing = true;
    const opening = this._opening;
    await this._closeCurrentSession();
    await opening?.catch(() => {});
  }

  private async _openPage(sessionId: string, url: string): Promise<void> {
    // Vitest opens one page per browser worker and runs every test file in it, so with parallelism
    // disabled this starts one Electron process per test run. A second call replaces the session.
    if (this._session !== undefined)
      await this._closeCurrentSession();
    if (this._closing)
      throw new Error("The Electron BrowserProvider is already closed.");

    const projectRoot = this._project.config.root;
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), `vitest-browser-bridge-${safeSessionId(sessionId)}-`));
    const configuration: ProviderSessionConfiguration = {
      url,
      sessionId,
      cacheDir,
      headless: this._project.config.browser.headless !== false,
      ...(this._options.backendInitModule === undefined ? {} : { backendInitModule: this._options.backendInitModule }),
      ...(this._options.preloadModule === undefined ? {} : { preloadModule: this._options.preloadModule }),
    };

    let session: ElectronSession;
    try {
      session = new ElectronSession(projectRoot, this._sessionEntryPath, configuration, this._processOptions);
    } catch (error) {
      cleanupCacheDir(cacheDir);
      throw error;
    }
    this._session = session;

    try {
      await session.start(this._processOptions.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT);
      if (this._closing)
        throw new Error("The Electron BrowserProvider is closing.");
    } catch (error) {
      try {
        await this._closeCurrentSession();
      } catch (cleanupError) {
        console.error(`Failed to terminate Electron provider session ${sessionId}:`, cleanupError);
      }
      if (this._closing)
        throw new Error("The Electron BrowserProvider is closing.", { cause: error });
      throw error;
    }
  }

  private async _closeCurrentSession(): Promise<void> {
    const session = this._session;
    if (session === undefined)
      return;

    await session.close();
    if (this._session === session)
      this._session = undefined;
  }
}

/** Create the provider option consumed by Vitest 4's `browser.provider` configuration.
 * @internal
 */
export function createElectronBrowserProviderOption(
  options: ElectronProviderOptions,
  sessionEntryPath: string,
): ReturnType<typeof defineBrowserProvider> {
  return defineBrowserProvider<ElectronProviderOptions>({
    name: "electron",
    supportedBrowser: ["electron"],
    options,
    providerFactory: (project) => new ElectronBrowserProvider(project, options, sessionEntryPath, {
      electronArgs: options.remoteDebuggingPort === undefined ? [] : [`--remote-debugging-port=${options.remoteDebuggingPort}`],
      startupTimeout: options.startupTimeout,
    }),
  });
}
