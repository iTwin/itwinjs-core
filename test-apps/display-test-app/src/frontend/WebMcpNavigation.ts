/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64 } from "@itwin/core-bentley";
import { RenderMode } from "@itwin/core-common";
import { Angle, Point3d, Vector3d } from "@itwin/core-geometry";
import { connectViewportViews, MarginPercent, StandardViewId, ViewState, ViewStatus } from "@itwin/core-frontend";
import { DisplayTestApp } from "./App";
import { Dock } from "./Window";
import {
  asArgsObject, expectAllowedKeys, listViewports, optionalBoolean, optionalEnum, optionalInteger, optionalNumber,
  optionalString, optionalVector3, renderModeName, requireString, requireVector3, resolveViewport, SceneWaitResult,
  waitForSceneBounded, WebMcpError, WebMcpToolDefinition,
} from "./WebMcp";

const MAX_SCENE_TIMEOUT_MS = 120_000;
const DOCK_VALUES = ["none", "left", "right", "top", "bottom", "full"] as const;
const STANDARD_VIEW_VALUES = ["top", "bottom", "left", "right", "front", "back", "iso", "rightIso"] as const;
const RENDER_MODE_VALUES = ["wireframe", "hiddenLine", "solidFill", "smoothShade"] as const;
const HIGHLIGHT_MODES = ["replace", "add", "remove", "clear"] as const;

function parseRenderMode(name: typeof RENDER_MODE_VALUES[number]): RenderMode {
  switch (name) {
    case "wireframe": return RenderMode.Wireframe;
    case "hiddenLine": return RenderMode.HiddenLine;
    case "solidFill": return RenderMode.SolidFill;
    case "smoothShade": return RenderMode.SmoothShade;
  }
}

function parseStandardView(name: typeof STANDARD_VIEW_VALUES[number]): StandardViewId {
  switch (name) {
    case "top": return StandardViewId.Top;
    case "bottom": return StandardViewId.Bottom;
    case "left": return StandardViewId.Left;
    case "right": return StandardViewId.Right;
    case "front": return StandardViewId.Front;
    case "back": return StandardViewId.Back;
    case "iso": return StandardViewId.Iso;
    case "rightIso": return StandardViewId.RightIso;
  }
}

function parseDock(name: typeof DOCK_VALUES[number]): Dock | undefined {
  switch (name) {
    case "left": return Dock.Left;
    case "right": return Dock.Right;
    case "top": return Dock.Top;
    case "bottom": return Dock.Bottom;
    case "full": return Dock.Full;
    case "none": return undefined;
  }
}

function optionalIdArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if (!Array.isArray(val) || val.some((item) => "string" !== typeof item || !Id64.isValid(item)))
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be an array of valid Id64 strings.`);
  return val as string[];
}

function estimateBase64Bytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  if (-1 === comma)
    return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith("==") ? 2 : (b64.endsWith("=") ? 1 : 0);
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function createWebMcpNavigationTools(lifecycleSignal?: AbortSignal): WebMcpToolDefinition[] {
  const activeDisconnects: VoidFunction[] = [];
  if (lifecycleSignal) {
    lifecycleSignal.addEventListener("abort", () => {
      for (const disconnect of activeDisconnects.splice(0))
        disconnect();
    }, { once: true });
  }

  return [
    {
      name: "dta_open_view",
      description: "Switch the active or specified viewport to a persistent view by viewId or viewName.",
      inputSchema: {
        type: "object",
        properties: {
          viewId: { type: "string", description: "Persistent view element Id64." },
          viewName: { type: "string", description: "Persistent view name (exact match, or unique case-insensitive match)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion after switching (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["viewId", "viewName", "viewportId", "waitForScene", "timeoutMs"]);
        const viewId = optionalString(args, "viewId");
        const viewName = optionalString(args, "viewName");
        if (undefined === viewId && undefined === viewName)
          throw new WebMcpError("INVALID_ARG", "Specify either 'viewId' or 'viewName'.");

        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS);

        const viewer = DisplayTestApp.surface?.findViewerByViewportId?.(vp.viewportId);
        let targetId = viewId;
        if (undefined === targetId && undefined !== viewName) {
          const specs = viewer?.views
            ? Array.from(viewer.views).map((s) => ({ id: s.id, name: s.name }))
            : await vp.iModel.views.getViewList({ wantPrivate: true });
          const exact = specs.find((s) => s.name === viewName);
          if (exact) {
            targetId = exact.id;
          } else {
            const lower = viewName.toLowerCase();
            const ciMatches = specs.filter((s) => s.name.toLowerCase() === lower);
            if (1 === ciMatches.length)
              targetId = ciMatches[0].id;
            else if (ciMatches.length > 1)
              throw new WebMcpError("INVALID_ARG", `Multiple views match '${viewName}'; specify 'viewId'.`);
          }
          if (undefined === targetId)
            throw new WebMcpError("NOT_FOUND", `No view named '${viewName}' found.`);
        }

        let viewState: ViewState;
        if (viewer?.views) {
          viewState = await viewer.views.getView(targetId!, vp.iModel);
        } else {
          viewState = await vp.iModel.views.load(targetId!);
        }

        if (viewer)
          await viewer.setView(viewState.clone());
        else
          vp.changeView(viewState);

        let sceneWait: SceneWaitResult | null = null;
        if (waitForScene)
          sceneWait = await waitForSceneBounded(vp, timeoutMs, lifecycleSignal);

        return JSON.stringify({
          viewportId: vp.viewportId,
          viewId: vp.view.id,
          viewName: vp.view.code.value,
          sceneWait,
        });
      },
    },
    {
      name: "dta_clone_view",
      description: "Clone an open DTA viewport, optionally docking and synchronizing it with the source viewport.",
      inputSchema: {
        type: "object",
        properties: {
          viewportId: { type: "integer", minimum: 1, description: "Optional source viewport ID." },
          dock: { type: "string", enum: [...DOCK_VALUES], description: "Optional dock position for the cloned window." },
          sync: { type: "boolean", description: "Synchronize camera and view state with the source viewport (default false)." },
          waitForScene: { type: "boolean", description: "Wait for both viewports to finish loading (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["viewportId", "dock", "sync", "waitForScene", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const dockName = optionalEnum(args, "dock", DOCK_VALUES) ?? "none";
        const sync = optionalBoolean(args, "sync") ?? false;
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS);

        const surface = DisplayTestApp.surface;
        const sourceViewer = surface?.findViewerByViewportId?.(vp.viewportId);
        if (!sourceViewer)
          throw new WebMcpError("EXECUTION_FAILED", `No DTA Viewer window found for viewport ${vp.viewportId}.`);

        const clonedViewer = sourceViewer.clone();
        surface.addViewer(clonedViewer);

        const dockPos = parseDock(dockName);
        if (undefined !== dockPos)
          clonedViewer.dock(dockPos);

        if (sync)
          activeDisconnects.push(connectViewportViews([vp, clonedViewer.viewport]));

        let sourceWait: SceneWaitResult | null = null;
        let clonedWait: SceneWaitResult | null = null;
        if (waitForScene) {
          [sourceWait, clonedWait] = await Promise.all([
            waitForSceneBounded(vp, timeoutMs, lifecycleSignal),
            waitForSceneBounded(clonedViewer.viewport, timeoutMs, lifecycleSignal),
          ]);
        }

        return JSON.stringify({
          sourceViewportId: vp.viewportId,
          clonedViewportId: clonedViewer.viewport.viewportId,
          count: listViewports().length,
          docked: dockName,
          synced: sync,
          sourceWait,
          clonedWait,
        });
      },
    },
    {
      name: "dta_set_camera",
      description: "Apply a reproducible 3D camera position (eye, target, up, optional lensAngleDegrees) to a viewport.",
      inputSchema: {
        type: "object",
        properties: {
          eye: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Camera eye position [x, y, z]." },
          target: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Camera target point [x, y, z]." },
          up: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Camera up vector [x, y, z] (default [0, 0, 1])." },
          lensAngleDegrees: { type: "number", minimum: 1, maximum: 170, description: "Optional perspective lens angle in degrees." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        required: ["eye", "target"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["eye", "target", "up", "lensAngleDegrees", "viewportId", "waitForScene", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        if (!vp.view.is3d())
          throw new WebMcpError("UNSUPPORTED_VIEW", `Viewport ${vp.viewportId} is not a 3D view.`);

        const eye = requireVector3(args, "eye");
        const target = requireVector3(args, "target");
        const up = optionalVector3(args, "up") ?? [0, 0, 1];
        const lensAngleDegrees = optionalNumber(args, "lensAngleDegrees", 1, 170);
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS);

        const view3d = vp.view;
        const status = view3d.lookAt({
          eyePoint: new Point3d(eye[0], eye[1], eye[2]),
          targetPoint: new Point3d(target[0], target[1], target[2]),
          upVector: new Vector3d(up[0], up[1], up[2]),
          lensAngle: undefined !== lensAngleDegrees ? Angle.createDegrees(lensAngleDegrees) : undefined,
        });

        if (ViewStatus.Success !== status)
          throw new WebMcpError("INVALID_ARG", `lookAt rejected camera parameters with ViewStatus ${status}.`);

        vp.synchWithView({ animateFrustumChange: false });

        let sceneWait: SceneWaitResult | null = null;
        if (waitForScene)
          sceneWait = await waitForSceneBounded(vp, timeoutMs, lifecycleSignal);

        const actualEye = view3d.getEyePoint();
        const actualTarget = view3d.getTargetPoint();
        return JSON.stringify({
          viewportId: vp.viewportId,
          eye: [actualEye.x, actualEye.y, actualEye.z],
          target: [actualTarget.x, actualTarget.y, actualTarget.z],
          up,
          lensAngleDegrees: view3d.camera.getLensAngle().degrees,
          focusDistance: view3d.getFocusDistance(),
          sceneWait,
        });
      },
    },
    {
      name: "dta_fit_view",
      description: "Fit visible geometry in a viewport, optionally rotating to a standard orientation.",
      inputSchema: {
        type: "object",
        properties: {
          standardView: { type: "string", enum: [...STANDARD_VIEW_VALUES], description: "Optional standard view orientation." },
          marginPercent: { type: "number", minimum: 0, maximum: 0.49, description: "Uniform margin fraction (0..0.49)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["standardView", "marginPercent", "viewportId", "waitForScene", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const standardViewName = optionalEnum(args, "standardView", STANDARD_VIEW_VALUES);
        const margin = optionalNumber(args, "marginPercent", 0, 0.49);
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS);

        if (standardViewName)
          vp.view.setStandardRotation(parseStandardView(standardViewName));

        const range = vp.view.computeFitRange();
        const marginPercent: MarginPercent | undefined = undefined !== margin
          ? { left: margin, right: margin, top: margin, bottom: margin }
          : undefined;
        vp.zoomToVolume(range, {
          animateFrustumChange: false,
          marginPercent,
        });

        let sceneWait: SceneWaitResult | null = null;
        if (waitForScene)
          sceneWait = await waitForSceneBounded(vp, timeoutMs, lifecycleSignal);

        return JSON.stringify({
          viewportId: vp.viewportId,
          standardView: standardViewName ?? null,
          range: {
            low: [range.low.x, range.low.y, range.low.z],
            high: [range.high.x, range.high.y, range.high.z],
          },
          sceneWait,
        });
      },
    },
    {
      name: "dta_set_render_mode",
      description: "Change the viewport's RenderMode and optional visibleEdges/shadows flags.",
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: [...RENDER_MODE_VALUES], description: "Target render mode." },
          visibleEdges: { type: "boolean", description: "Optional visibleEdges ViewFlag." },
          shadows: { type: "boolean", description: "Optional shadows ViewFlag." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        required: ["mode"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["mode", "visibleEdges", "shadows", "viewportId", "waitForScene", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const modeName = requireString(args, "mode");
        if (!RENDER_MODE_VALUES.includes(modeName as typeof RENDER_MODE_VALUES[number]))
          throw new WebMcpError("INVALID_ARG", `Argument 'mode' must be one of: ${RENDER_MODE_VALUES.join(", ")}.`);
        const visibleEdges = optionalBoolean(args, "visibleEdges");
        const shadows = optionalBoolean(args, "shadows");
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS);

        let flags = vp.viewFlags.withRenderMode(parseRenderMode(modeName as typeof RENDER_MODE_VALUES[number]));
        if (undefined !== visibleEdges)
          flags = flags.with("visibleEdges", visibleEdges);
        if (undefined !== shadows)
          flags = flags.with("shadows", shadows);
        vp.viewFlags = flags;

        let sceneWait: SceneWaitResult | null = null;
        if (waitForScene)
          sceneWait = await waitForSceneBounded(vp, timeoutMs, lifecycleSignal);

        return JSON.stringify({
          viewportId: vp.viewportId,
          renderMode: renderModeName(vp.viewFlags.renderMode),
          visibleEdges: vp.viewFlags.visibleEdges,
          shadows: vp.viewFlags.shadows,
          sceneWait,
        });
      },
    },
    {
      name: "dta_set_highlight",
      description: "Replace, add, remove, or clear highlighted element IDs in the viewport's iModel.",
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: [...HIGHLIGHT_MODES], description: "Highlight update operation (default 'replace')." },
          elementIds: { type: "array", items: { type: "string" }, description: "Element Id64 strings (required unless mode is 'clear')." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["mode", "elementIds", "viewportId"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const mode = optionalEnum(args, "mode", HIGHLIGHT_MODES) ?? "replace";
        const elementIds = optionalIdArray(args, "elementIds");

        if ("clear" !== mode && undefined === elementIds)
          throw new WebMcpError("INVALID_ARG", `Argument 'elementIds' is required when mode is '${mode}'.`);

        const hilited = vp.iModel.hilited.elements;
        switch (mode) {
          case "clear":
            hilited.clear();
            break;
          case "replace":
            hilited.clear();
            if (elementIds && elementIds.length > 0)
              hilited.addIds(elementIds);
            break;
          case "add":
            if (elementIds && elementIds.length > 0)
              hilited.addIds(elementIds);
            break;
          case "remove":
            if (elementIds && elementIds.length > 0)
              hilited.deleteIds(elementIds);
            break;
        }

        return JSON.stringify({
          viewportId: vp.viewportId,
          mode,
          highlightedCount: hilited.size,
        });
      },
    },
    {
      name: "dta_capture_image",
      description: "Capture a viewport PNG data URL, optionally resized and after waiting for scene completion.",
      inputSchema: {
        type: "object",
        properties: {
          width: { type: "integer", minimum: 16, maximum: 4096, description: "Optional output width in pixels." },
          height: { type: "integer", minimum: 16, maximum: 4096, description: "Optional output height in pixels." },
          omitCanvasDecorations: { type: "boolean", description: "Exclude canvas decorations (default false)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          waitForScene: { type: "boolean", description: "Wait for scene completion before capture (default true)." },
          timeoutMs: { type: "integer", minimum: 1, maximum: MAX_SCENE_TIMEOUT_MS, description: "Scene wait timeout in ms (default 30000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["width", "height", "omitCanvasDecorations", "viewportId", "waitForScene", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const reqWidth = optionalInteger(args, "width", 16, 4096);
        const reqHeight = optionalInteger(args, "height", 16, 4096);
        const omitCanvasDecorations = optionalBoolean(args, "omitCanvasDecorations") ?? false;
        const waitForScene = optionalBoolean(args, "waitForScene") ?? true;
        const timeoutMs = optionalInteger(args, "timeoutMs", 1, MAX_SCENE_TIMEOUT_MS);

        let sceneWait: SceneWaitResult | null = null;
        if (waitForScene)
          sceneWait = await waitForSceneBounded(vp, timeoutMs, lifecycleSignal);

        const sourceCanvas = vp.readImageToCanvas({ omitCanvasDecorations });
        if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0)
          throw new WebMcpError("EXECUTION_FAILED", `Failed to read image from viewport ${vp.viewportId}.`);

        let outputCanvas = sourceCanvas;
        const targetWidth = reqWidth ?? sourceCanvas.width;
        const targetHeight = reqHeight ?? sourceCanvas.height;
        if (targetWidth !== sourceCanvas.width || targetHeight !== sourceCanvas.height) {
          const resized = document.createElement("canvas");
          resized.width = targetWidth;
          resized.height = targetHeight;
          const ctx = resized.getContext("2d");
          if (!ctx)
            throw new WebMcpError("EXECUTION_FAILED", "Failed to create 2D canvas context for resizing.");
          ctx.drawImage(sourceCanvas, 0, 0, targetWidth, targetHeight);
          outputCanvas = resized;
        }

        const dataUrl = outputCanvas.toDataURL("image/png");
        if (!dataUrl || !dataUrl.startsWith("data:image/png"))
          throw new WebMcpError("EXECUTION_FAILED", "Failed to encode viewport image as PNG.");

        return JSON.stringify({
          viewportId: vp.viewportId,
          width: outputCanvas.width,
          height: outputCanvas.height,
          mimeType: "image/png",
          byteLength: estimateBase64Bytes(dataUrl),
          dataUrl,
          sceneWait,
        });
      },
    },
  ];
}
