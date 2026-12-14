/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { IModelApp, ScreenViewport } from "@itwin/core-frontend";
import { DtaConfiguration } from "../common/DtaConfiguration";

export type WebMcpErrorCode =
  | "UNSUPPORTED"
  | "NO_VIEWPORT"
  | "VIEWPORT_NOT_FOUND"
  | "VIEWPORT_DISPOSED"
  | "INVALID_ARG"
  | "TIMEOUT"
  | "CANCELLED"
  | "READ_ONLY"
  | "NOT_DISPOSABLE"
  | "NOT_FOUND"
  | "UNSUPPORTED_VIEW"
  | "EXECUTION_FAILED";

export class WebMcpError extends Error {
  public readonly code: WebMcpErrorCode;

  public constructor(code: WebMcpErrorCode, detail: string) {
    super(`[${code}] ${detail}`);
    this.name = "WebMcpError";
    this.code = code;
  }
}

export interface WebMcpToolAnnotations {
  readOnlyHint?: boolean;
}

export interface WebMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: WebMcpToolAnnotations;
  execute: (args: Record<string, unknown>) => Promise<string> | string;
}

export interface WebMcpRegisterOptions {
  signal?: AbortSignal;
}

export interface WebMcpModelContext {
  registerTool: (tool: WebMcpToolDefinition, options?: WebMcpRegisterOptions) => Promise<void> | void;
  getTools?: () => Promise<readonly { name: string }[]> | readonly { name: string }[];
  executeTool?: (tool: unknown, args: Record<string, unknown>) => Promise<string> | string;
}

export interface WebMcpRegistration {
  readonly toolNames: readonly string[];
  readonly disposed: boolean;
  dispose(): void;
}

interface DocumentWithModelContext {
  modelContext?: WebMcpModelContext;
}

export function isWebMcpEnabled(configuration: DtaConfiguration, locationSearch?: string): boolean {
  if (true === configuration.enableWebMcp)
    return true;

  const search = locationSearch ?? (typeof window !== "undefined" ? window.location?.search : undefined);
  if (!search)
    return false;

  const value = new URLSearchParams(search).get("webmcp")?.trim().toLowerCase();
  return "1" === value || "true" === value;
}

export function asArgsObject(input: unknown): Record<string, unknown> {
  if (undefined === input || null === input)
    return {};
  if ("object" !== typeof input || Array.isArray(input))
    throw new WebMcpError("INVALID_ARG", "Tool arguments must be a JSON object.");
  return input as Record<string, unknown>;
}

export function expectAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key))
      throw new WebMcpError("INVALID_ARG", `Unexpected argument '${key}'.`);
  }
}

export function optionalInteger(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if ("number" !== typeof val || !Number.isInteger(val) || val < min || val > max)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be an integer between ${min} and ${max}.`);
  return val;
}

export function optionalNumber(obj: Record<string, unknown>, key: string, min?: number, max?: number): number | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if ("number" !== typeof val || !Number.isFinite(val))
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be a finite number.`);
  if (undefined !== min && val < min)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be >= ${min}.`);
  if (undefined !== max && val > max)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be <= ${max}.`);
  return val;
}

export function optionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if ("boolean" !== typeof val)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be a boolean.`);
  return val;
}

export function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if ("string" !== typeof val || 0 === val.trim().length)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be a non-empty string.`);
  return val;
}

export function requireString(obj: Record<string, unknown>, key: string): string {
  const val = optionalString(obj, key);
  if (undefined === val)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' is required.`);
  return val;
}

export function optionalVector3(obj: Record<string, unknown>, key: string): [number, number, number] | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if (!Array.isArray(val) || 3 !== val.length || val.some((n) => "number" !== typeof n || !Number.isFinite(n)))
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be a 3-element array of finite numbers.`);
  return [val[0] as number, val[1] as number, val[2] as number];
}

export function requireVector3(obj: Record<string, unknown>, key: string): [number, number, number] {
  const vec = optionalVector3(obj, key);
  if (undefined === vec)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' is required.`);
  return vec;
}

export function listViewports(): ScreenViewport[] {
  return Array.from(IModelApp.viewManager);
}

export function assertViewportAlive(vp: ScreenViewport): void {
  if (vp.isDisposed || !IModelApp.viewManager.hasViewport(vp))
    throw new WebMcpError("VIEWPORT_DISPOSED", `Viewport ${vp.viewportId} is disposed or detached.`);
}

export function resolveViewport(viewportId?: number): ScreenViewport {
  const manager = IModelApp.viewManager;
  if (undefined !== viewportId) {
    for (const candidate of manager) {
      if (candidate.viewportId === viewportId) {
        assertViewportAlive(candidate);
        return candidate;
      }
    }
    throw new WebMcpError("VIEWPORT_NOT_FOUND", `No open viewport with id ${viewportId}.`);
  }

  const vp = manager.selectedView;
  if (!vp)
    throw new WebMcpError("NO_VIEWPORT", "No viewport is currently selected.");

  assertViewportAlive(vp);
  return vp;
}

function summarizeViewport(vp: ScreenViewport) {
  return {
    viewportId: vp.viewportId,
    viewName: vp.view.code.value,
    viewId: vp.view.id,
    readOnly: vp.iModel.isReadonly,
    iModelName: vp.iModel.name,
    areAllTileTreesLoaded: vp.areAllTileTreesLoaded,
    numRequestedTiles: vp.numRequestedTiles,
    isDisposed: vp.isDisposed,
  };
}

export function createWebMcpToolDefinitions(): WebMcpToolDefinition[] {
  return [
    {
      name: "dta_view_status",
      description: "Report open DTA viewports, selected viewport ID, read-only status, and tile loading state.",
      inputSchema: {
        type: "object",
        properties: {
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID to inspect." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["viewportId"]);
        const viewportId = optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER);
        const selected = IModelApp.viewManager.selectedView;
        if (undefined !== viewportId) {
          const vp = resolveViewport(viewportId);
          return JSON.stringify({
            selectedViewportId: selected?.viewportId ?? null,
            count: listViewports().length,
            viewport: summarizeViewport(vp),
          });
        }

        const viewports = listViewports().map(summarizeViewport);
        return JSON.stringify({
          selectedViewportId: selected?.viewportId ?? null,
          count: viewports.length,
          hasView: viewports.length > 0,
          readOnly: selected?.iModel.isReadonly ?? null,
          viewports,
        });
      },
    },
  ];
}

let activeRegistration: WebMcpRegistration | undefined;

export function getActiveWebMcpRegistration(): WebMcpRegistration | undefined {
  return activeRegistration;
}

export async function registerWebMcpTools(configuration: DtaConfiguration): Promise<WebMcpRegistration | undefined> {
  if (!isWebMcpEnabled(configuration))
    return undefined;

  const api = (typeof document !== "undefined" ? (document as unknown as DocumentWithModelContext).modelContext : undefined);
  if (!api || "function" !== typeof api.registerTool) {
    console.warn("DTA WebMCP enabled, but document.modelContext.registerTool is unavailable in this host."); // eslint-disable-line no-console
    return undefined;
  }

  activeRegistration?.dispose();

  const controller = new AbortController();
  const tools = createWebMcpToolDefinitions();
  const registeredNames: string[] = [];

  try {
    for (const tool of tools) {
      await api.registerTool(tool, { signal: controller.signal });
      registeredNames.push(tool.name);
    }
  } catch (err) {
    controller.abort();
    throw err;
  }

  let disposed = false;
  const onUnload = () => registration.dispose();
  const removeShutdown = IModelApp.onBeforeShutdown.addListener(() => registration.dispose());
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
  }

  const registration: WebMcpRegistration = {
    get toolNames() { return registeredNames; },
    get disposed() { return disposed; },
    dispose() {
      if (disposed)
        return;
      disposed = true;
      controller.abort();
      removeShutdown();
      if (typeof window !== "undefined") {
        window.removeEventListener("beforeunload", onUnload);
        window.removeEventListener("pagehide", onUnload);
      }
      if (activeRegistration === registration)
        activeRegistration = undefined;
    },
  };

  activeRegistration = registration;
  return registration;
}
