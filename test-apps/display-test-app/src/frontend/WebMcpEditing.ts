/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { DbOpcode, Id64 } from "@itwin/core-bentley";
import { Code, GeometricElementProps, ModelGeometryChanges, PlacementProps } from "@itwin/core-common";
import { IModelJson, LineString3d, Point3d, Range3d, Transform, YawPitchRollAngles } from "@itwin/core-geometry";
import { BriefcaseConnection, IModelApp, Pixel, ScreenViewport, ViewRect } from "@itwin/core-frontend";
import { editorBuiltInCmdIds } from "@itwin/editor-common";
import { basicManipulationIpc, EditTools } from "@itwin/editor-frontend";
import { DtaConfiguration } from "../common/DtaConfiguration";
import { transformElements } from "./EditingTools";
import { setTitle } from "./Title";
import {
  asArgsObject, expectAllowedKeys, optionalBoolean, optionalEnum, optionalInteger, optionalNumber,
  optionalString, optionalVector3, requireString, requireVector3, resolveViewport, SceneWaitResult,
  waitForSceneBounded, WebMcpError, WebMcpToolDefinition,
} from "./WebMcp";
import { summarizeSamples } from "./WebMcpBenchmarks";

const MAX_SEED_COUNT = 5000;
const MAX_MOVE_ELEMENTS = 50_000;
const MAX_VERIFY_ELEMENTS = 5000;
const MAX_ITERATIONS = 100;
const MAX_TIMEOUT_MS = 300_000;
const EDIT_SCOPE_ACTIONS = ["status", "enter", "exit"] as const;

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

interface GeometryChangeWaitResult {
  status: "received" | "timeout" | "cancelled" | "skipped";
  elapsedMs: number;
  missingCount: number;
}

interface PendingGeometryChangeWait {
  wait(timeoutMs?: number): Promise<GeometryChangeWaitResult>;
  dispose(): void;
}

/** Subscribes to editing-scope geometry changes before saveChanges so waitForSceneCompletion cannot resolve on a pre-edit frame. */
function prepareGeometryChangeWait(
  iModel: BriefcaseConnection,
  expectedIds: readonly string[],
  signal?: AbortSignal,
  onReceived?: () => void,
): PendingGeometryChangeWait {
  const onGeometryChanges = iModel.editingScope?.onGeometryChanges;
  if (!onGeometryChanges || 0 === expectedIds.length) {
    return {
      wait: async () => ({ status: "skipped", elapsedMs: 0, missingCount: 0 }),
      dispose: () => {},
    };
  }

  const remaining = new Set(expectedIds);
  let settled = false;
  let notifyDone: (() => void) | undefined;
  let removeListener: (() => void) | undefined;

  const cleanup = () => {
    if (removeListener) {
      removeListener();
      removeListener = undefined;
    }
  };

  removeListener = onGeometryChanges.addListener((changes: Iterable<ModelGeometryChanges>) => {
    for (const modelChanges of changes) {
      for (const elem of modelChanges.elements)
        remaining.delete(elem.id);
    }
    if (0 === remaining.size) {
      settled = true;
      cleanup();
      onReceived?.();
      notifyDone?.();
    }
  });

  return {
    dispose: cleanup,
    wait: async (timeoutMs = 30_000): Promise<GeometryChangeWaitResult> => {
      const start = performance.now();
      if (settled || 0 === remaining.size) {
        cleanup();
        return { status: "received", elapsedMs: 0, missingCount: 0 };
      }
      if (signal?.aborted) {
        cleanup();
        return { status: "cancelled", elapsedMs: 0, missingCount: remaining.size };
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const outcome = await new Promise<"received" | "timeout" | "cancelled">((resolve) => {
        notifyDone = () => resolve("received");
        timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
        if (signal) {
          onAbort = () => resolve("cancelled");
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }).finally(() => {
        notifyDone = undefined;
        if (undefined !== timer)
          clearTimeout(timer);
        if (signal && onAbort)
          signal.removeEventListener("abort", onAbort);
        cleanup();
      });

      return {
        status: outcome,
        elapsedMs: round3(performance.now() - start),
        missingCount: remaining.size,
      };
    },
  };
}

function sampleElementIds(elementIds: readonly string[], maxSamples: number): string[] {
  if (elementIds.length <= maxSamples)
    return [...elementIds];
  const samples: string[] = [];
  for (let i = 0; i < maxSamples; ++i) {
    const idx = Math.floor((i * (elementIds.length - 1)) / (maxSamples - 1));
    samples.push(elementIds[idx]);
  }
  return samples;
}

async function queryElementOrigins(
  iModel: BriefcaseConnection,
  elementIds: readonly string[],
): Promise<Map<string, [number, number, number] | null>> {
  const found = new Map<string, [number, number, number] | null>();
  const chunkSize = 200;
  for (let offset = 0; offset < elementIds.length; offset += chunkSize) {
    const chunk = elementIds.slice(offset, offset + chunkSize);
    // Every element ID was validated with Id64.isValid by callers.
    const inList = chunk.join(",");
    const sql = `SELECT ECInstanceId, Origin.X, Origin.Y, Origin.Z FROM bis.GeometricElement3d WHERE ECInstanceId IN (${inList})`;
    for await (const row of iModel.createQueryReader(sql)) {
      const id = row[0] as string;
      const ox = row[1];
      const oy = row[2];
      const oz = row[3];
      const origin: [number, number, number] | null =
        ("number" === typeof ox && "number" === typeof oy && "number" === typeof oz) ? [ox, oy, oz] : null;
      found.set(id, origin);
    }
  }
  return found;
}

function rectContainsElement(vp: ScreenViewport, queryRect: ViewRect, expectedId: string): { pickedId: string | null; matched: boolean } {
  let pickedId: string | null = null;
  let matched = false;
  vp.readPixels(queryRect, Pixel.Selector.Feature, (pixels) => {
    if (!pixels)
      return;
    const left = vp.cssPixelsToDevicePixels(queryRect.left);
    const right = vp.cssPixelsToDevicePixels(queryRect.right);
    const top = vp.cssPixelsToDevicePixels(queryRect.top);
    const bottom = vp.cssPixelsToDevicePixels(queryRect.bottom);
    for (let px = left; px < right && !matched; ++px) {
      for (let py = top; py < bottom && !matched; ++py) {
        const data = pixels.getPixel(px, py);
        if (data.elementId && Id64.isValid(data.elementId)) {
          pickedId = pickedId ?? data.elementId;
          if (data.elementId === expectedId) {
            pickedId = expectedId;
            matched = true;
          }
        }
      }
    }
  });
  return { pickedId, matched };
}

function verifyMovedSamplesOnFrame(
  vp: ScreenViewport,
  samples: ReadonlyArray<{ id: string; oldOrigin: [number, number, number]; newOrigin: [number, number, number] }>,
): { inView: number; matched: number; staleHits: number; ok: boolean } {
  const rect = vp.viewRect;
  let inView = 0;
  let matched = 0;
  let staleHits = 0;

  for (const sample of samples) {
    const newViewPt = vp.worldToView(new Point3d(sample.newOrigin[0], sample.newOrigin[1], sample.newOrigin[2]));
    const newX = Math.floor(newViewPt.x);
    const newY = Math.floor(newViewPt.y);
    const newRect = new ViewRect(newX - 4, newY - 4, newX + 5, newY + 5).computeOverlap(rect);
    if (!newRect || newRect.isNull)
      continue;

    ++inView;
    if (rectContainsElement(vp, newRect, sample.id).matched)
      ++matched;

    const oldViewPt = vp.worldToView(new Point3d(sample.oldOrigin[0], sample.oldOrigin[1], sample.oldOrigin[2]));
    const oldX = Math.floor(oldViewPt.x);
    const oldY = Math.floor(oldViewPt.y);
    const oldRect = new ViewRect(oldX - 3, oldY - 3, oldX + 4, oldY + 4).computeOverlap(rect);
    if (oldRect && !oldRect.isNull && !oldRect.computeOverlap(newRect)) {
      if (rectContainsElement(vp, oldRect, sample.id).matched)
        ++staleHits;
    }
  }

  return { inView, matched, staleHits, ok: inView > 0 && matched === inView && 0 === staleHits };
}

// A retained graphic can still hit a nearby new position while its replacement is loading.
function hasPendingEditGraphics(vp: ScreenViewport): boolean {
  const admin = IModelApp.tileAdmin;
  for (const tile of admin.getRequestsForUser(vp) ?? [])
    if (tile.channel === admin.channels.elementGraphicsRpc)
      return true;
  return false;
}

async function waitForNextRender(vp: ScreenViewport, timeoutMs: number, invalidate: boolean, signal?: AbortSignal): Promise<boolean> {
  if (vp.isDisposed || signal?.aborted || timeoutMs <= 0)
    return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let removeOnRender: (() => void) | undefined;
  return new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(1, timeoutMs));
    if (signal) {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
    }
    removeOnRender = vp.onRender.addListener(() => resolve(true));
    if (invalidate)
      vp.invalidateScene();
  }).finally(() => {
    if (undefined !== timer)
      clearTimeout(timer);
    if (signal && onAbort)
      signal.removeEventListener("abort", onAbort);
    removeOnRender?.();
  });
}

const DISPOSABLE_BASENAME_REGEX = /^[^./_-][^/]*[-_.]disposable\.(?:bim|ibim|imodel)$/i;
const MACOS_TMP_ROOT_REGEX = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/t\/.+$/;
const WINDOWS_USER_TEMP_ROOT_REGEX = /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp\/.+$/;
const WINDOWS_SYSTEM_TEMP_ROOT_REGEX = /^[a-z]:\/windows\/temp\/.+$/;

interface NormalizedAbsolutePath {
  normalized: string;
  lower: string;
  segments: string[];
  basename: string;
}

function normalizeAbsolutePath(filePath: string): NormalizedAbsolutePath | undefined {
  if (!filePath || filePath !== filePath.trim() || filePath.includes("\0"))
    return undefined;

  const raw = filePath.replace(/\\/g, "/");
  // Reject UNC/network paths, relative paths, drive-relative paths, and directory paths.
  if (raw.startsWith("//") || raw.endsWith("/"))
    return undefined;

  const isPosixAbsolute = raw.startsWith("/");
  const isWindowsAbsolute = /^[a-zA-Z]:\//.test(raw);
  if (!isPosixAbsolute && !isWindowsAbsolute)
    return undefined;

  const normalized = raw.replace(/\/+/g, "/");
  const remainder = isPosixAbsolute ? normalized.slice(1) : normalized.slice(3);
  const segments = remainder.split("/");
  if (0 === segments.length || segments.some((seg) => "" === seg || "." === seg || ".." === seg))
    return undefined;

  return {
    normalized,
    lower: normalized.toLowerCase(),
    segments,
    basename: segments[segments.length - 1],
  };
}

function isInRecognizedTempRoot(lowerNormalizedPath: string): boolean {
  return (
    lowerNormalizedPath.startsWith("/tmp/") ||
    lowerNormalizedPath.startsWith("/private/tmp/") ||
    MACOS_TMP_ROOT_REGEX.test(lowerNormalizedPath) ||
    WINDOWS_USER_TEMP_ROOT_REGEX.test(lowerNormalizedPath) ||
    WINDOWS_SYSTEM_TEMP_ROOT_REGEX.test(lowerNormalizedPath)
  );
}

function matchesExplicitAllowModel(parsed: NormalizedAbsolutePath, allowModel?: string): boolean {
  const trimmed = allowModel?.trim();
  if (!trimmed || trimmed.includes("\0"))
    return false;

  if (!trimmed.includes("/") && !trimmed.includes("\\")) {
    if ("." === trimmed || ".." === trimmed || "*" === trimmed)
      return false;
    return parsed.basename === trimmed;
  }

  const normalizedAllow = normalizeAbsolutePath(trimmed);
  if (!normalizedAllow)
    return false;

  return /^[a-z]:\//.test(parsed.lower)
    ? normalizedAllow.lower === parsed.lower
    : normalizedAllow.normalized === parsed.normalized;
}

/**
 * Returns true only for normalized absolute paths that affirmatively identify a disposable copy.
 * Rejects empty, relative, traversal, ambiguous, and `test-models` paths unconditionally.
 */
export function isDisposableIModelPath(iModelPath: string, allowModel?: string): boolean {
  const parsed = normalizeAbsolutePath(iModelPath);
  if (!parsed)
    return false;

  // Never allow editing shared repository fixtures inside any `test-models` directory.
  if (parsed.segments.slice(0, -1).some((seg) => "test-models" === seg.toLowerCase()))
    return false;

  if (matchesExplicitAllowModel(parsed, allowModel))
    return true;

  if (isInRecognizedTempRoot(parsed.lower))
    return true;

  return DISPOSABLE_BASENAME_REGEX.test(parsed.basename);
}

function requireEditableDisposableViewport(
  configuration: DtaConfiguration,
  viewportId?: number,
): { vp: ScreenViewport; iModel: BriefcaseConnection } {
  if (true !== configuration.enableWebMcpEditing)
    throw new WebMcpError("READ_ONLY", "WebMCP editing tools require IMJS_ENABLE_WEBMCP_EDITING.");

  const vp = resolveViewport(viewportId);
  const iModel = vp.iModel;
  if (!iModel.isBriefcaseConnection() || iModel.isReadonly)
    throw new WebMcpError("READ_ONLY", "Editing requires a read-write standalone/briefcase iModel (set IMJS_READ_WRITE=1).");

  const iModelPath = iModel.key;
  if (!isDisposableIModelPath(iModelPath, configuration.webMcpEditingAllowModel)) {
    throw new WebMcpError(
      "NOT_DISPOSABLE",
      `Refusing to edit non-disposable iModel '${iModelPath || iModel.name}'. Copy the BIM to a recognized temporary directory, suffix its filename with '-disposable', '_disposable', or '.disposable', or set IMJS_WEBMCP_EDITING_ALLOW_MODEL.`,
    );
  }

  return { vp, iModel };
}

function requireIdArray(obj: Record<string, unknown>, key: string, maxItems: number): string[] {
  const val = obj[key];
  if (!Array.isArray(val) || 0 === val.length || val.length > maxItems)
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be a non-empty array of at most ${maxItems} Id64 strings.`);
  if (val.some((item) => "string" !== typeof item || !Id64.isValid(item)))
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' contains an invalid Id64 string.`);
  return val as string[];
}

async function resolveModelAndCategory(
  vp: ScreenViewport,
  iModel: BriefcaseConnection,
  requestedModelId?: string,
  requestedCategoryId?: string,
): Promise<{ modelId: string; categoryId: string }> {
  let modelId = requestedModelId ?? iModel.editorToolSettings.model;
  if (!modelId) {
    if (vp.view.isSpatialView()) {
      for (const m of vp.view.modelSelector.models) {
        modelId = m;
        break;
      }
    }
    if (!modelId) {
      for await (const row of iModel.createQueryReader("SELECT ECInstanceId FROM bis.PhysicalModel LIMIT 1")) {
        modelId = row[0] as string;
        break;
      }
    }
    if (!modelId)
      throw new WebMcpError("NOT_FOUND", "No spatial/physical model found for element insertion.");
    iModel.editorToolSettings.model = modelId;
  }

  let categoryId = requestedCategoryId ?? iModel.editorToolSettings.category;
  if (!categoryId) {
    for await (const row of iModel.createQueryReader("SELECT ECInstanceId FROM bis.SpatialCategory LIMIT 1")) {
      categoryId = row[0] as string;
      break;
    }
    if (!categoryId)
      throw new WebMcpError("NOT_FOUND", "No spatial category found for element insertion.");
    iModel.editorToolSettings.category = categoryId;
  }

  return { modelId, categoryId };
}

export function createWebMcpEditingTools(
  configuration: DtaConfiguration,
  lifecycleSignal?: AbortSignal,
): WebMcpToolDefinition[] {
  if (true !== configuration.enableWebMcpEditing)
    return [];

  return [
    {
      name: "dta_edit_scope",
      description: "Inspect, enter, or exit GraphicalEditingScope on an explicitly approved disposable read-write iModel.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: [...EDIT_SCOPE_ACTIONS], description: "Action: 'status', 'enter', or 'exit'." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
        },
        required: ["action"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["action", "viewportId"]);
        const action = optionalEnum(args, "action", EDIT_SCOPE_ACTIONS) ?? requireString(args, "action") as typeof EDIT_SCOPE_ACTIONS[number];
        const { vp, iModel } = requireEditableDisposableViewport(
          configuration,
          optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER),
        );

        if ("enter" === action && !iModel.editingScope) {
          await iModel.enterEditingScope();
          setTitle(iModel);
        } else if ("exit" === action && iModel.editingScope) {
          await iModel.editingScope.exit();
          setTitle(iModel);
        }

        return JSON.stringify({
          viewportId: vp.viewportId,
          action,
          inEditingScope: Boolean(iModel.editingScope),
          iModelKey: iModel.key,
        });
      },
    },
    {
      name: "dta_edit_seed_elements",
      description: "Seed deterministic editable Generic:PhysicalObject elements on a disposable read-write iModel.",
      inputSchema: {
        type: "object",
        properties: {
          count: { type: "integer", minimum: 1, maximum: MAX_SEED_COUNT, description: "Number of elements to insert (default 10)." },
          spacing: { type: "number", minimum: 0.1, maximum: 1000, description: "Grid spacing in meters (default 2)." },
          size: { type: "number", minimum: 0.05, maximum: 100, description: "Element square side length in meters (default 0.5)." },
          origin: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Optional grid origin [x, y, z]." },
          modelId: { type: "string", description: "Optional target spatial model Id64." },
          categoryId: { type: "string", description: "Optional target spatial category Id64." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion after save (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["count", "spacing", "size", "origin", "modelId", "categoryId", "viewportId", "waitForScene", "timeoutMs"]);
        const { vp, iModel } = requireEditableDisposableViewport(
          configuration,
          optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER),
        );

        const count = optionalInteger(args, "count", 1, MAX_SEED_COUNT) ?? 10;
        const spacing = optionalNumber(args, "spacing", 0.1, 1000) ?? 2;
        const size = optionalNumber(args, "size", 0.05, 100) ?? 0.5;
        const originArg = optionalVector3(args, "origin");
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_TIMEOUT_MS);

        let enteredEditingScope = false;
        if (!iModel.editingScope) {
          await iModel.enterEditingScope();
          setTitle(iModel);
          enteredEditingScope = true;
        }

        const { modelId, categoryId } = await resolveModelAndCategory(
          vp,
          iModel,
          optionalString(args, "modelId"),
          optionalString(args, "categoryId"),
        );

        const baseOrigin = originArg
          ? new Point3d(originArg[0], originArg[1], originArg[2])
          : iModel.projectExtents.center.clone();
        const cols = Math.ceil(Math.sqrt(count));
        const half = size / 2;
        const loop = LineString3d.create([
          new Point3d(-half, -half, 0),
          new Point3d(half, -half, 0),
          new Point3d(half, half, 0),
          new Point3d(-half, half, 0),
          new Point3d(-half, -half, 0),
        ]);
        const geomJson = IModelJson.Writer.toIModelJson(loop);
        if (!geomJson)
          throw new WebMcpError("EXECUTION_FAILED", "Failed to serialize seed geometry.");

        const totalStart = performance.now();
        await EditTools.startCommand<string>({ commandId: editorBuiltInCmdIds.cmdBasicManipulation, iModelKey: iModel.key });

        const rows = Math.ceil(count / cols);
        const seedRange = Range3d.createXYZXYZ(
          baseOrigin.x - half,
          baseOrigin.y - half,
          baseOrigin.z - half,
          baseOrigin.x + (cols - 1) * spacing + half,
          baseOrigin.y + (rows - 1) * spacing + half,
          baseOrigin.z + half,
        );
        if (!iModel.projectExtents.containsRange(seedRange)) {
          const extents = iModel.projectExtents.clone();
          extents.extendRange(seedRange);
          await basicManipulationIpc.updateProjectExtents(extents.toJSON());
          iModel.projectExtents = extents;
        }

        const insertStart = performance.now();
        const elementIds: string[] = [];
        for (let i = 0; i < count; ++i) {
          const col = i % cols;
          const row = Math.floor(i / cols);
          const placement: PlacementProps = {
            origin: new Point3d(baseOrigin.x + col * spacing, baseOrigin.y + row * spacing, baseOrigin.z),
            angles: new YawPitchRollAngles(),
          };
          const props: GeometricElementProps = {
            classFullName: "Generic:PhysicalObject",
            model: modelId,
            category: categoryId,
            code: Code.createEmpty(),
            placement,
            geom: [geomJson],
          };
          const id = await basicManipulationIpc.insertGeometricElement(props);
          elementIds.push(id);
        }
        const insertMs = round3(performance.now() - insertStart);

        const saveStart = performance.now();
        const geomWait = waitForScene ? prepareGeometryChangeWait(iModel, elementIds, lifecycleSignal) : undefined;
        try {
          await basicManipulationIpc.saveChanges("WebMCP seed elements");
        } catch (err) {
          geomWait?.dispose();
          throw err;
        }
        const saveMs = round3(performance.now() - saveStart);

        let geometryChangeWaitMs = 0;
        let sceneWait: SceneWaitResult | null = null;
        let sceneWaitMs = 0;
        if (waitForScene) {
          const waitStart = performance.now();
          const budget = timeoutMs ?? 30_000;
          const geomResult = await geomWait!.wait(budget);
          geometryChangeWaitMs = geomResult.elapsedMs;
          const remainingBudget = Math.max(1, budget - (performance.now() - waitStart));
          sceneWait = await waitForSceneBounded(vp, remainingBudget, lifecycleSignal);
          sceneWaitMs = round3(performance.now() - waitStart);
        }

        return JSON.stringify({
          viewportId: vp.viewportId,
          modelId,
          categoryId,
          enteredEditingScope,
          count: elementIds.length,
          elementIds,
          insertMs,
          saveMs,
          geometryChangeWaitMs,
          sceneWaitMs,
          totalMs: round3(performance.now() - totalStart),
          sceneWait,
        });
      },
    },
    {
      name: "dta_edit_move_elements",
      description: "Translate editable elements on a disposable read-write iModel across one or more iterations, measuring save-to-frame latency and tile request deltas.",
      inputSchema: {
        type: "object",
        properties: {
          elementIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_MOVE_ELEMENTS, description: "Element Id64 strings to translate." },
          delta: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Translation offset [dx, dy, dz] per iteration." },
          iterations: { type: "integer", minimum: 1, maximum: MAX_ITERATIONS, description: "Number of repeated translate+save cycles (default 1)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion after each save (default true)." },
          verifyFrame: { type: "boolean", description: "Check moved feature IDs and disjoint old positions (default false). With waitForScene:false, observe natural renders without requesting a redraw." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS, description: "Per-iteration scene wait timeout in ms (default 30000)." },
        },
        required: ["elementIds", "delta"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["elementIds", "delta", "iterations", "viewportId", "waitForScene", "verifyFrame", "timeoutMs"]);
        const { vp, iModel } = requireEditableDisposableViewport(
          configuration,
          optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER),
        );

        const elementIds = requireIdArray(args, "elementIds", MAX_MOVE_ELEMENTS);
        const delta = requireVector3(args, "delta");
        const iterations = optionalInteger(args, "iterations", 1, MAX_ITERATIONS) ?? 1;
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const verifyFrame = optionalBoolean(args, "verifyFrame") ?? false;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_TIMEOUT_MS);

        if (!iModel.editingScope) {
          await iModel.enterEditingScope();
          setTitle(iModel);
        }

        const hasNonZeroDelta = 0 !== delta[0] || 0 !== delta[1] || 0 !== delta[2];
        const sampleOrigins = verifyFrame
          ? await queryElementOrigins(iModel, sampleElementIds(elementIds, 16))
          : undefined;
        const trackedSamples: Array<{ id: string; origin: [number, number, number] }> = [];
        if (sampleOrigins) {
          for (const [id, origin] of sampleOrigins.entries()) {
            if (origin)
              trackedSamples.push({ id, origin: [...origin] });
          }
        }

        const tileBefore = { ...IModelApp.tileAdmin.statistics };
        const transform = Transform.createTranslationXYZ(delta[0], delta[1], delta[2]);
        const perIteration: Array<{
          iteration: number;
          transformMs: number;
          saveMs: number;
          geometryChangeWaitMs: number;
          sceneWaitMs: number;
          firstCorrectFrameMs?: number;
          extraFrames?: number;
          frameVerified?: boolean;
          staleHits?: number;
          totalMs: number;
          sceneStatus: string | null;
        }> = [];
        const saveSamples: number[] = [];
        const saveToFrameSamples: number[] = [];
        const firstCorrectFrameSamples: number[] = [];
        const geometryChangeWaitSamples: number[] = [];
        const totalSamples: number[] = [];
        let verifiedIterations = 0;
        let failedVerifyIterations = 0;
        let totalStaleHits = 0;
        let totalExtraFrames = 0;

        for (let i = 0; i < iterations; ++i) {
          lifecycleSignal?.throwIfAborted();
          const iterStart = performance.now();
          await transformElements(iModel, elementIds, transform);
          const afterTransform = performance.now();
          const observe = verifyFrame && !waitForScene;
          const budget = timeoutMs ?? 30_000;
          let geometryChangeWaitMs = 0;
          let sceneWait: SceneWaitResult | null = null;
          let sceneWaitMs = 0;
          let afterSave: number;
          let renderedAt: number | undefined;
          let geometryReady = !hasNonZeroDelta;
          const geomWait = (waitForScene || observe) && hasNonZeroDelta
            ? prepareGeometryChangeWait(iModel, elementIds, lifecycleSignal, () => { geometryReady = true; })
            : undefined;
          // Geometry and a natural draw can both precede the save acknowledgement.
          const removeRender = observe ? vp.onRender.addListener(() => {
            if (geometryReady)
              renderedAt = performance.now();
          }) : undefined;
          try {
            await basicManipulationIpc.saveChanges(`WebMCP move ${i + 1}`);
            afterSave = performance.now();
            if (geomWait)
              geometryChangeWaitMs = (await geomWait.wait(budget)).elapsedMs;
          } finally {
            removeRender?.();
            geomWait?.dispose();
          }
          if (waitForScene) {
            const remainingBudget = Math.max(1, budget - (performance.now() - afterSave));
            sceneWait = await waitForSceneBounded(vp, remainingBudget, lifecycleSignal);
            sceneWaitMs = round3(performance.now() - afterSave);
          }

          let firstCorrectFrameMs: number | undefined;
          let extraFrames: number | undefined;
          let frameVerified: boolean | undefined;
          let staleHits: number | undefined;
          let verifiedAt: number | undefined;
          if (verifyFrame) {
            const iterSamples = trackedSamples.map((s) => {
              const oldOrigin: [number, number, number] = [s.origin[0], s.origin[1], s.origin[2]];
              const newOrigin: [number, number, number] = [s.origin[0] + delta[0], s.origin[1] + delta[1], s.origin[2] + delta[2]];
              s.origin = newOrigin;
              return { id: s.id, oldOrigin, newOrigin };
            });
            let frames = 0;
            frameVerified = false;
            staleHits = 0;
            if (waitForScene)
              renderedAt = performance.now();
            while ((waitForScene || geometryReady) && !vp.isDisposed && !lifecycleSignal?.aborted) {
              if (renderedAt === undefined) {
                if (!await waitForNextRender(vp, budget - (performance.now() - afterSave), waitForScene, lifecycleSignal))
                  break;
                renderedAt = performance.now();
              }
              ++frames;
              if (waitForScene || !hasPendingEditGraphics(vp)) {
                const check = verifyMovedSamplesOnFrame(vp, iterSamples);
                staleHits = check.staleHits;
                if (check.ok) {
                  verifiedAt = Math.max(afterSave, renderedAt);
                  frameVerified = true;
                  break;
                }
                if (0 === check.inView)
                  break;
              }
              renderedAt = undefined;
            }
            extraFrames = Math.max(0, frames - 1);
            totalStaleHits += staleHits;
            totalExtraFrames += extraFrames;
            if (frameVerified && verifiedAt !== undefined) {
              firstCorrectFrameMs = round3(verifiedAt - afterSave);
              if (observe)
                sceneWaitMs = firstCorrectFrameMs;
              firstCorrectFrameSamples.push(firstCorrectFrameMs);
              ++verifiedIterations;
            } else {
              ++failedVerifyIterations;
            }
          }

          const transformMs = round3(afterTransform - iterStart);
          const saveMs = round3(afterSave - afterTransform);
          const totalMs = round3((verifiedAt ?? performance.now()) - iterStart);
          saveSamples.push(saveMs);
          geometryChangeWaitSamples.push(geometryChangeWaitMs);
          if (!observe || frameVerified)
            saveToFrameSamples.push(round3(saveMs + sceneWaitMs));
          totalSamples.push(totalMs);

          perIteration.push({
            iteration: i + 1,
            transformMs,
            saveMs,
            geometryChangeWaitMs,
            sceneWaitMs,
            ...(verifyFrame ? { firstCorrectFrameMs, extraFrames, frameVerified, staleHits } : {}),
            totalMs,
            sceneStatus: observe ? (frameVerified ? "observed" : "unverified") : sceneWait?.status ?? null,
          });
        }

        const tileAfter = { ...IModelApp.tileAdmin.statistics };
        const tileDelta = {
          completedRequestsDelta: (tileAfter.totalCompletedRequests ?? 0) - (tileBefore.totalCompletedRequests ?? 0),
          canceledRequestsDelta: (tileAfter.numCanceled ?? 0) - (tileBefore.numCanceled ?? 0),
          failedRequestsDelta: (tileAfter.totalFailedRequests ?? 0) - (tileBefore.totalFailedRequests ?? 0),
        };

        return JSON.stringify({
          viewportId: vp.viewportId,
          elementCount: elementIds.length,
          delta,
          iterations,
          saveMs: summarizeSamples(saveSamples),
          geometryChangeWaitMs: summarizeSamples(geometryChangeWaitSamples),
          saveToFrameMs: summarizeSamples(saveToFrameSamples),
          ...(verifyFrame ? {
            firstCorrectFrameMs: summarizeSamples(firstCorrectFrameSamples),
            frameVerification: {
              sampleCount: trackedSamples.length,
              verifiedIterations,
              failedIterations: failedVerifyIterations,
              totalStaleHits,
              totalExtraFrames,
            },
          } : {}),
          totalMs: summarizeSamples(totalSamples),
          tileDelta,
          perIteration,
        });
      },
    },
    {
      name: "dta_edit_check_changes",
      description: "Check IDs against accumulated geometry changes in the active editing scope, not just the last save or visible pixels.",
      inputSchema: {
        type: "object",
        properties: {
          elementIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_MOVE_ELEMENTS },
          viewportId: { type: "integer", minimum: 1 },
        },
        required: ["elementIds"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["elementIds", "viewportId"]);
        const { vp, iModel } = requireEditableDisposableViewport(configuration, optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const scope = iModel.editingScope;
        if (!scope)
          throw new WebMcpError("NOT_FOUND", "Enter an editing scope before checking geometry changes.");

        const missing = new Set(requireIdArray(args, "elementIds", MAX_MOVE_ELEMENTS));
        const requested = missing.size;
        let inserted = 0;
        let updated = 0;
        let deleted = 0;
        for (const model of scope.getGeometryChanges()) {
          for (const change of model.elements) {
            if (!missing.delete(change.id))
              continue;

            switch (change.type) {
              case DbOpcode.Insert: ++inserted; break;
              case DbOpcode.Update: ++updated; break;
              case DbOpcode.Delete: ++deleted; break;
            }
          }
        }
        return JSON.stringify({ viewportId: vp.viewportId, requested, inserted, updated, deleted, missingCount: missing.size, missingSample: sampleElementIds([...missing], 25) });
      },
    },
    {
      name: "dta_edit_verify_elements",
      description: "Verify element existence, current placement origins, and optional screen pickability on a disposable read-write iModel.",
      inputSchema: {
        type: "object",
        properties: {
          elementIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_VERIFY_ELEMENTS, description: "Element Id64 strings to verify." },
          checkSelectable: { type: "boolean", description: "Project each element's origin into the viewport and check readPixels hit (checks up to 25 elements; default false)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
        },
        required: ["elementIds"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["elementIds", "checkSelectable", "viewportId"]);
        const { vp, iModel } = requireEditableDisposableViewport(
          configuration,
          optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER),
        );

        const elementIds = requireIdArray(args, "elementIds", MAX_VERIFY_ELEMENTS);
        const checkSelectable = optionalBoolean(args, "checkSelectable") ?? false;

        const found = await queryElementOrigins(iModel, elementIds);

        const missingIds = elementIds.filter((id) => !found.has(id));
        let pickChecks: Array<{ id: string; inView: boolean; pickedId: string | null; matched: boolean }> | undefined;

        if (checkSelectable) {
          pickChecks = [];
          const rect = vp.viewRect;
          const sampleIds = elementIds.filter((id) => found.has(id)).slice(0, 25);
          for (const id of sampleIds) {
            const origin = found.get(id);
            if (!origin) {
              pickChecks.push({ id, inView: false, pickedId: null, matched: false });
              continue;
            }
            const viewPt = vp.worldToView(new Point3d(origin[0], origin[1], origin[2]));
            const cssX = Math.floor(viewPt.x);
            const cssY = Math.floor(viewPt.y);
            const queryRect = new ViewRect(cssX - 4, cssY - 4, cssX + 5, cssY + 5).computeOverlap(rect);
            if (!queryRect || queryRect.isNull) {
              pickChecks.push({ id, inView: false, pickedId: null, matched: false });
              continue;
            }

            const { pickedId, matched } = rectContainsElement(vp, queryRect, id);
            pickChecks.push({ id, inView: true, pickedId, matched });
          }
        }

        return JSON.stringify({
          viewportId: vp.viewportId,
          requestedCount: elementIds.length,
          foundCount: found.size,
          missingIds,
          elements: elementIds
            .filter((id) => found.has(id))
            .map((id) => ({ id, origin: found.get(id) ?? null })),
          pickChecks: pickChecks ?? null,
        });
      },
    },
  ];
}
