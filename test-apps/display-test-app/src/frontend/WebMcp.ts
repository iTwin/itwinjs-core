/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64 } from "@itwin/core-bentley";
import { RenderMode } from "@itwin/core-common";
import {
  configureRenderExperiments, DisclosedTileTreeSet, IModelApp, Pixel, readPixelsAsync, RenderMemory, ScreenViewport, TileTree, ViewRect,
} from "@itwin/core-frontend";
import { DtaConfiguration } from "../common/DtaConfiguration";
import { DisplayTestApp } from "./App";
import { createWebMcpBenchmarkTools } from "./WebMcpBenchmarks";
import { createWebMcpEditingTools } from "./WebMcpEditing";
import { createWebMcpNavigationTools } from "./WebMcpNavigation";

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

export interface SceneWaitResult {
  viewportId: number;
  status: "completed" | "timeout" | "disposed" | "cancelled" | "incomplete";
  elapsedMs: number;
  areAllTileTreesLoaded: boolean;
  numRequestedTiles: number;
  isDisposed: boolean;
}

interface DocumentWithModelContext {
  modelContext?: WebMcpModelContext;
  dtaWebMcpLastError?: { tool: string; message: string };
}

const DEFAULT_SCENE_TIMEOUT_MS = 30_000;
const MAX_SCENE_TIMEOUT_MS = 120_000;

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

export function requireNumber(obj: Record<string, unknown>, key: string, min?: number, max?: number): number {
  const val = optionalNumber(obj, key, min, max);
  if (undefined === val)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' is required.`);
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

export function optionalEnum<T extends string>(obj: Record<string, unknown>, key: string, values: readonly T[]): T | undefined {
  const val = optionalString(obj, key);
  if (undefined === val)
    return undefined;
  if (!values.includes(val as T))
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be one of: ${values.join(", ")}.`);
  return val as T;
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

export function renderModeName(mode: RenderMode): string {
  switch (mode) {
    case RenderMode.Wireframe: return "wireframe";
    case RenderMode.HiddenLine: return "hiddenLine";
    case RenderMode.SolidFill: return "solidFill";
    case RenderMode.SmoothShade: return "smoothShade";
    default: return String(mode);
  }
}

function geometryTypeName(type: Pixel.GeometryType): string {
  switch (type) {
    case Pixel.GeometryType.None: return "none";
    case Pixel.GeometryType.Surface: return "surface";
    case Pixel.GeometryType.Linear: return "linear";
    case Pixel.GeometryType.Edge: return "edge";
    case Pixel.GeometryType.Silhouette: return "silhouette";
    default: return "unknown";
  }
}

function summarizeViewport(vp: ScreenViewport) {
  const tiles = IModelApp.tileAdmin?.getTilesForUser?.(vp);
  const viewRect = vp.viewRect;
  return {
    viewportId: vp.viewportId,
    viewName: vp.view.code.value,
    viewId: vp.view.id,
    viewClass: vp.view.classFullName ?? null,
    is3d: typeof vp.view.is3d === "function" ? vp.view.is3d() : false,
    isCameraOn: Boolean(vp.isCameraOn),
    renderMode: vp.viewFlags ? renderModeName(vp.viewFlags.renderMode) : null,
    readOnly: vp.iModel.isReadonly,
    iModelName: vp.iModel.name,
    width: viewRect?.width ?? 0,
    height: viewRect?.height ?? 0,
    areAllTileTreesLoaded: vp.areAllTileTreesLoaded,
    numRequestedTiles: vp.numRequestedTiles,
    numSelectedTiles: tiles?.selected.size ?? 0,
    numReadyTiles: tiles?.ready.size ?? 0,
    continuousRendering: Boolean(vp.continuousRendering),
    isDisposed: vp.isDisposed,
  };
}

export async function waitForSceneBounded(vp: ScreenViewport, timeoutMs = DEFAULT_SCENE_TIMEOUT_MS, signal?: AbortSignal): Promise<SceneWaitResult> {
  const start = performance.now();
  const build = (status: SceneWaitResult["status"]): SceneWaitResult => ({
    viewportId: vp.viewportId,
    status,
    elapsedMs: Math.round((performance.now() - start) * 100) / 100,
    areAllTileTreesLoaded: vp.areAllTileTreesLoaded,
    numRequestedTiles: vp.numRequestedTiles,
    isDisposed: vp.isDisposed || !IModelApp.viewManager.hasViewport(vp),
  });

  if (signal?.aborted)
    return build("cancelled");
  if (vp.isDisposed || !IModelApp.viewManager.hasViewport(vp))
    return build("disposed");

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const outcome = await new Promise<"done" | "timeout" | "cancelled">((resolve, reject) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    if (signal) {
      onAbort = () => resolve("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    vp.waitForSceneCompletion().then(
      () => resolve("done"),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  }).finally(() => {
    if (undefined !== timer)
      clearTimeout(timer);
    if (signal && onAbort)
      signal.removeEventListener("abort", onAbort);
  });

  if ("cancelled" === outcome)
    return build("cancelled");
  if ("timeout" === outcome)
    return build("timeout");
  if (vp.isDisposed || !IModelApp.viewManager.hasViewport(vp))
    return build("disposed");
  if (!vp.areAllTileTreesLoaded || 0 !== vp.numRequestedTiles)
    return build("incomplete");
  return build("completed");
}

function summarizeConsumer(consumer: RenderMemory.Consumers) {
  return {
    totalBytes: consumer.totalBytes,
    maxBytes: consumer.maxBytes,
    count: consumer.count,
  };
}

const GPU_MEMORY_SCOPES = ["all", "viewport", "viewedTileTrees", "selectedTiles", "allTileTrees", "renderTarget", "system"] as const;
type GpuMemoryScope = typeof GPU_MEMORY_SCOPES[number];

function collectGpuMemory(scope: GpuMemoryScope, vp: ScreenViewport | undefined) {
  const stats = RenderMemory.Statistics.create();
  let numTileTrees = 0;

  const collectViewedTileTrees = (viewport: ScreenViewport) => {
    viewport.collectStatistics(stats);
    const trees = new DisclosedTileTreeSet();
    viewport.discloseTileTrees(trees);
    return trees.size;
  };

  const collectAllTileTrees = (viewport: ScreenViewport) => {
    let count = 0;
    viewport.view.iModel.tiles.forEachTreeOwner((owner) => {
      const tree = owner.tileTree;
      if (undefined !== tree) {
        tree.collectStatistics(stats);
        ++count;
      }
    });
    return count;
  };

  switch (scope) {
    case "system":
      IModelApp.renderSystem.collectStatistics(stats);
      break;
    case "viewedTileTrees":
      numTileTrees = collectViewedTileTrees(vp!);
      break;
    case "selectedTiles": {
      const trees = new Set<TileTree>();
      const selected = IModelApp.tileAdmin.getTilesForUser(vp!)?.selected;
      if (selected) {
        for (const tile of selected) {
          trees.add(tile.tree);
          tile.collectStatistics(stats);
        }
      }
      numTileTrees = trees.size;
      break;
    }
    case "allTileTrees":
      numTileTrees = collectAllTileTrees(vp!);
      break;
    case "renderTarget":
      vp!.target.collectStatistics(stats);
      break;
    case "viewport":
      vp!.target.collectStatistics(stats);
      numTileTrees = collectViewedTileTrees(vp!);
      break;
    case "all": {
      IModelApp.renderSystem.collectStatistics(stats);
      const seenIModels = new Set<object>();
      for (const candidate of IModelApp.viewManager) {
        candidate.target.collectStatistics(stats);
        if (!seenIModels.has(candidate.view.iModel)) {
          seenIModels.add(candidate.view.iModel);
          numTileTrees += collectAllTileTrees(candidate);
        }
      }
      break;
    }
  }

  return {
    scope,
    viewportId: vp?.viewportId ?? null,
    numTileTrees,
    totalBytes: stats.totalBytes,
    buffers: {
      totalBytes: stats.buffers.totalBytes,
      count: stats.buffers.count,
      surfaces: summarizeConsumer(stats.buffers.surfaces),
      visibleEdges: summarizeConsumer(stats.buffers.visibleEdges),
      indexedEdges: summarizeConsumer(stats.buffers.indexedEdges),
      silhouetteEdges: summarizeConsumer(stats.buffers.silhouetteEdges),
      polylineEdges: summarizeConsumer(stats.buffers.polylineEdges),
      polylines: summarizeConsumer(stats.buffers.polylines),
      pointStrings: summarizeConsumer(stats.buffers.pointStrings),
      pointClouds: summarizeConsumer(stats.buffers.pointClouds),
      instances: summarizeConsumer(stats.buffers.instances),
      terrain: summarizeConsumer(stats.buffers.terrain),
      reality: summarizeConsumer(stats.buffers.reality),
    },
    consumers: {
      textures: summarizeConsumer(stats.textures),
      vertexTables: summarizeConsumer(stats.vertexTables),
      edgeTables: summarizeConsumer(stats.edgeTables),
      featureTables: summarizeConsumer(stats.featureTables),
      thematicTextures: summarizeConsumer(stats.thematicTextures),
      featureOverrides: summarizeConsumer(stats.featureOverrides),
      clipVolumes: summarizeConsumer(stats.clipVolumes),
      planarClassifiers: summarizeConsumer(stats.planarClassifiers),
      shadowMaps: summarizeConsumer(stats.shadowMaps),
      textureAttachments: summarizeConsumer(stats.textureAttachments),
    },
  };
}

function summarizeViewportTiles(vp: ScreenViewport) {
  const tiles = IModelApp.tileAdmin.getTilesForUser(vp);
  let loadedTileTrees = 0;
  let totalTileTrees = 0;
  vp.iModel.tiles.forEachTreeOwner((owner) => {
    ++totalTileTrees;
    if (undefined !== owner.tileTree)
      ++loadedTileTrees;
  });

  return {
    viewportId: vp.viewportId,
    areAllTileTreesLoaded: vp.areAllTileTreesLoaded,
    numRequestedTiles: vp.numRequestedTiles,
    selectedTiles: tiles?.selected.size ?? 0,
    readyTiles: tiles?.ready.size ?? 0,
    external: tiles?.external ?? { requested: 0, selected: 0, ready: 0 },
    loadedTileTrees,
    totalTileTrees,
  };
}

export function createWebMcpToolDefinitions(
  configuration: DtaConfiguration = {},
  lifecycleSignal?: AbortSignal,
): WebMcpToolDefinition[] {
  return [
    {
      name: "dta_view_status",
      description: "Report open DTA viewports, selected viewport ID, view metadata, read-only status, and tile loading state.",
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
    {
      name: "dta_list_views",
      description: "Enumerate available persistent views in the active or specified viewport's iModel.",
      inputSchema: {
        type: "object",
        properties: {
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["viewportId"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const viewer = DisplayTestApp.surface?.findViewerByViewportId?.(vp.viewportId);
        let views: Array<{ id: string; name: string; class: string; isPrivate: boolean }>;
        let defaultViewId: string | null = null;

        if (viewer?.views) {
          defaultViewId = viewer.views.defaultViewId;
          views = Array.from(viewer.views).map((spec) => ({
            id: spec.id,
            name: spec.name,
            class: spec.class,
            isPrivate: spec.isPrivate,
          }));
        } else {
          const publicSpecs = await vp.iModel.views.getViewList({ wantPrivate: false });
          const publicIds = new Set(publicSpecs.map((s) => s.id));
          const allSpecs = await vp.iModel.views.getViewList({ wantPrivate: true });
          views = allSpecs.map((spec) => ({
            id: spec.id,
            name: spec.name,
            class: spec.class,
            isPrivate: !publicIds.has(spec.id),
          }));
        }

        return JSON.stringify({
          viewportId: vp.viewportId,
          currentViewId: vp.view.id,
          currentViewName: vp.view.code.value,
          defaultViewId,
          count: views.length,
          views,
        });
      },
    },
    {
      name: "dta_wait_for_scene",
      description: "Wait for a viewport's tile trees and tiles to finish loading within a bounded timeout.",
      inputSchema: {
        type: "object",
        properties: {
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Maximum wait in milliseconds (default 30000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["viewportId", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS) ?? DEFAULT_SCENE_TIMEOUT_MS;
        const result = await waitForSceneBounded(vp, timeoutMs, lifecycleSignal);
        return JSON.stringify(result);
      },
    },
    {
      name: "dta_tile_stats",
      description: "Retrieve global TileAdmin request/decoding statistics and per-viewport tile counts.",
      inputSchema: {
        type: "object",
        properties: {
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID to filter viewport stats." },
          reset: { type: "boolean", description: "If true, reset cumulative TileAdmin statistics after reading." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["viewportId", "reset"]);
        const viewportId = optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER);
        const reset = optionalBoolean(args, "reset") ?? false;
        const targets = undefined !== viewportId ? [resolveViewport(viewportId)] : listViewports();
        const statistics = { ...IModelApp.tileAdmin.statistics };
        const viewports = targets.map(summarizeViewportTiles);
        if (reset)
          IModelApp.tileAdmin.resetStatistics();

        return JSON.stringify({
          tileAdmin: statistics,
          viewports,
          resetApplied: reset,
        });
      },
    },
    {
      name: "dta_gpu_memory",
      description: "Collect estimated GPU buffer and texture memory usage from RenderMemory.Statistics.",
      inputSchema: {
        type: "object",
        properties: {
          scope: {
            type: "string",
            enum: [...GPU_MEMORY_SCOPES],
            description: "Memory collection scope (default 'all').",
          },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID (used for viewport-scoped queries)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["scope", "viewportId"]);
        const scope = optionalEnum(args, "scope", GPU_MEMORY_SCOPES) ?? "all";
        const viewportId = optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER);
        const needsViewport = "all" !== scope && "system" !== scope;
        const vp = needsViewport || undefined !== viewportId ? resolveViewport(viewportId) : IModelApp.viewManager.selectedView;
        return JSON.stringify(collectGpuMemory(scope, vp));
      },
    },
    {
      name: "dta_render_experiments",
      description: "Inspect, replace, or reset per-viewport experimental rendering settings. Budget is a soft target for tile geometry, not total GPU memory.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["status", "set", "reset"] },
          viewportId: { type: "integer", minimum: 1 },
          motionLod: { type: "boolean" },
          motionResolution: { type: "boolean" },
          tileBudgetMiB: { type: "integer", minimum: 1, maximum: 32768 },
          depthPrepass: { type: "boolean" },
          occlusion: { type: "boolean", description: "Experimental visibility reuse for static redraws only." },
          nativeOitClear: { type: "boolean" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: (rawArgs) => {
        const args = asArgsObject(rawArgs);
        const action = optionalEnum(args, "action", ["status", "set", "reset"] as const) ?? "status";
        const flags = ["motionLod", "motionResolution", "depthPrepass", "occlusion", "nativeOitClear"] as const;
        expectAllowedKeys(args, ["action", "viewportId", ...(action === "set" ? [...flags, "tileBudgetMiB"] : [])]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const budget = optionalInteger(args, "tileBudgetMiB", 1, 32768);
        const options = action === "status" ? undefined : {
          ...Object.fromEntries(flags.map((key) => [key, optionalBoolean(args, key)])),
          tileBudget: budget && budget * 1024 * 1024,
        };
        return JSON.stringify(configureRenderExperiments(vp, options, lifecycleSignal));
      },
    },
    {
      name: "dta_pick_element",
      description: "Read rendered pixel feature data at CSS or normalized viewport coordinates to verify element identity.",
      inputSchema: {
        type: "object",
        properties: {
          x: { type: "number", description: "Horizontal coordinate (CSS pixels, or 0..1 when coordinateSpace is 'normalized')." },
          y: { type: "number", description: "Vertical coordinate (CSS pixels, or 0..1 when coordinateSpace is 'normalized')." },
          coordinateSpace: { type: "string", enum: ["css", "normalized"], description: "Coordinate system (default 'css')." },
          radius: { type: "integer", minimum: 0, maximum: 32, description: "Search radius in CSS pixels around (x, y) (default 2)." },
          excludeNonLocatable: { type: "boolean", description: "Exclude non-locatable geometry (default false)." },
          asyncRead: { type: "boolean", description: "Use an asynchronous GPU readback of this frame (default false)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
        },
        required: ["x", "y"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["x", "y", "coordinateSpace", "radius", "excludeNonLocatable", "viewportId", "asyncRead"]);
        const asyncRead = optionalBoolean(args, "asyncRead");
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const space = optionalEnum(args, "coordinateSpace", ["css", "normalized"] as const) ?? "css";
        const rawX = requireNumber(args, "x");
        const rawY = requireNumber(args, "y");
        const radius = optionalInteger(args, "radius", 0, 32) ?? 2;
        const excludeNonLocatable = optionalBoolean(args, "excludeNonLocatable") ?? false;

        const rect = vp.viewRect;
        if (rect.width <= 0 || rect.height <= 0)
          throw new WebMcpError("EXECUTION_FAILED", `Viewport ${vp.viewportId} has empty dimensions.`);

        let cssX: number;
        let cssY: number;
        if ("normalized" === space) {
          if (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1)
            throw new WebMcpError("INVALID_ARG", "Normalized coordinates must be between 0 and 1.");
          cssX = Math.floor(rect.left + rawX * Math.max(0, rect.width - 1));
          cssY = Math.floor(rect.top + rawY * Math.max(0, rect.height - 1));
        } else {
          if (rawX < rect.left || rawX >= rect.right || rawY < rect.top || rawY >= rect.bottom)
            throw new WebMcpError("INVALID_ARG", `CSS coordinates (${rawX}, ${rawY}) are outside viewport bounds (${rect.width}x${rect.height}).`);
          cssX = Math.floor(rawX);
          cssY = Math.floor(rawY);
        }

        const queryRect = new ViewRect(cssX - radius, cssY - radius, cssX + radius + 1, cssY + radius + 1).computeOverlap(rect);
        if (!queryRect || queryRect.isNull)
          throw new WebMcpError("INVALID_ARG", "Computed pick rectangle is outside viewport bounds.");

        let bestPixel: Pixel.Data | undefined;
        let bestDistSq = Number.POSITIVE_INFINITY;
        const centerDevX = vp.cssPixelsToDevicePixels(cssX);
        const centerDevY = vp.cssPixelsToDevicePixels(cssY);

        const left = vp.cssPixelsToDevicePixels(queryRect.left);
        const right = vp.cssPixelsToDevicePixels(queryRect.right);
        const top = vp.cssPixelsToDevicePixels(queryRect.top);
        const bottom = vp.cssPixelsToDevicePixels(queryRect.bottom);
        const inspect = (pixels?: Pixel.Buffer) => {
          if (!pixels)
            return;
          for (let px = left; px < right; ++px) {
            for (let py = top; py < bottom; ++py) {
              const data = pixels.getPixel(px, py);
              const hasElement = undefined !== data.elementId && Id64.isValid(data.elementId);
              const hasGeom = Pixel.GeometryType.None !== data.type && Pixel.GeometryType.Unknown !== data.type;
              if (!hasElement && !hasGeom)
                continue;
              const dx = px - centerDevX;
              const dy = py - centerDevY;
              const distSq = dx * dx + dy * dy + (hasElement ? 0 : 1_000_000);
              if (distSq < bestDistSq) {
                bestDistSq = distSq;
                bestPixel = data;
              }
            }
          }
        };
        const started = performance.now();
        let submitMs: number | undefined;
        if (asyncRead) {
          const pending = readPixelsAsync(vp, queryRect, Pixel.Selector.All, excludeNonLocatable, lifecycleSignal);
          submitMs = performance.now() - started;
          const pixels = await pending;
          if (!pixels)
            throw new WebMcpError("EXECUTION_FAILED", "Asynchronous pixel read failed or was cancelled.");
          inspect(pixels);
        } else {
          vp.readPixels(queryRect, Pixel.Selector.All, inspect, excludeNonLocatable);
          submitMs = performance.now() - started;
        }

        const hit = undefined !== bestPixel;
        return JSON.stringify({
          viewportId: vp.viewportId,
          cssX,
          cssY,
          coordinateSpace: space,
          hit,
          ...(undefined !== asyncRead ? { submitMs, elapsedMs: performance.now() - started } : {}),
          elementId: bestPixel?.elementId ?? null,
          subCategoryId: bestPixel?.subCategoryId ?? null,
          modelId: bestPixel?.modelId ?? null,
          geometryClass: bestPixel?.geometryClass ?? null,
          geometryType: bestPixel ? geometryTypeName(bestPixel.type) : "none",
          distanceFraction: bestPixel?.distanceFraction ?? -1,
          tileId: bestPixel?.tileId ?? null,
        });
      },
    },
    ...createWebMcpNavigationTools(lifecycleSignal),
    ...createWebMcpBenchmarkTools(lifecycleSignal),
    ...createWebMcpEditingTools(configuration, lifecycleSignal),
  ];
}

let activeRegistration: WebMcpRegistration | undefined;

export function getActiveWebMcpRegistration(): WebMcpRegistration | undefined {
  return activeRegistration;
}

export async function registerWebMcpTools(configuration: DtaConfiguration): Promise<WebMcpRegistration | undefined> {
  if (!isWebMcpEnabled(configuration))
    return undefined;

  let api: WebMcpModelContext | undefined;
  try {
    api = (typeof document !== "undefined" ? (document as unknown as DocumentWithModelContext).modelContext : undefined);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`DTA WebMCP enabled, but accessing document.modelContext failed: ${message}`); // eslint-disable-line no-console
    return undefined;
  }

  if (!api || "function" !== typeof api.registerTool) {
    console.warn("DTA WebMCP enabled, but document.modelContext.registerTool is unavailable in this host."); // eslint-disable-line no-console
    return undefined;
  }

  activeRegistration?.dispose();

  const controller = new AbortController();
  const tools = createWebMcpToolDefinitions(configuration, controller.signal);
  const registeredNames: string[] = [];

  try {
    for (const tool of tools) {
      const wrappedTool: WebMcpToolDefinition = {
        ...tool,
        execute: async (args) => {
          const doc = document as unknown as DocumentWithModelContext;
          doc.dtaWebMcpLastError = undefined;
          try {
            return await tool.execute(args);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            doc.dtaWebMcpLastError = { tool: tool.name, message };
            console.error(`[DTA WebMCP] ${tool.name} failed: ${message}`); // eslint-disable-line no-console
            throw err;
          }
        },
      };
      await api.registerTool(wrappedTool, { signal: controller.signal });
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
