/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64 } from "@itwin/core-bentley";
import { RenderMode } from "@itwin/core-common";
import { Geometry, Point3d, Vector3d } from "@itwin/core-geometry";
import { FrameStats, IModelApp, RenderMemory, ScreenViewport, ViewStatus } from "@itwin/core-frontend";
import {
  asArgsObject, expectAllowedKeys, optionalInteger, requireString, resolveViewport,
  waitForSceneBounded, WebMcpError, WebMcpToolDefinition,
} from "./WebMcp";

const MAX_FRAMES = 1000;
const MAX_WARMUP = 200;
const MAX_BENCHMARK_TIMEOUT_MS = 300_000;
const DEFAULT_MEASURE_TIMEOUT_MS = 60_000;
const DEFAULT_BENCHMARK_TIMEOUT_MS = 120_000;
const WORKLOADS = ["steady_frames", "camera_orbit", "render_modes", "highlight_sweep"] as const;
type BenchmarkWorkload = typeof WORKLOADS[number];

export interface SampleSummary {
  count: number;
  min: number;
  max: number;
  mean: number;
  median: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface FrameMeasurementResult {
  viewportId: number;
  framesRequested: number;
  framesMeasured: number;
  warmupFrames: number;
  status: "completed" | "timeout" | "disposed" | "cancelled";
  elapsedMs: number;
  fps: number;
  wallFrameMs: SampleSummary;
  totalCpuMs: SampleSummary;
  totalFrameTimeMs: SampleSummary;
  totalSceneTimeMs: SampleSummary;
  breakdown: {
    opaqueMs: SampleSummary;
    translucentMs: SampleSummary;
    overlaysMs: SampleSummary;
    shadowsMs: SampleSummary;
    createChangeSceneMs: SampleSummary;
    setupViewMs: SampleSummary;
    validateRenderPlanMs: SampleSummary;
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function percentile(sorted: readonly number[], p: number): number {
  if (0 === sorted.length)
    return 0;
  if (1 === sorted.length)
    return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi)
    return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
}

export function summarizeSamples(samples: readonly number[]): SampleSummary {
  const count = samples.length;
  if (0 === count) {
    return { count: 0, min: 0, max: 0, mean: 0, median: 0, p50: 0, p95: 0, p99: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted)
    sum += v;
  const p50 = round3(percentile(sorted, 50));
  return {
    count,
    min: round3(sorted[0]),
    max: round3(sorted[count - 1]),
    mean: round3(sum / count),
    median: p50,
    p50,
    p95: round3(percentile(sorted, 95)),
    p99: round3(percentile(sorted, 99)),
  };
}

export async function measureViewportFrames(
  vp: ScreenViewport,
  opts: { frames: number; warmupFrames: number; timeoutMs: number; signal?: AbortSignal },
): Promise<FrameMeasurementResult> {
  const { frames, warmupFrames, timeoutMs, signal } = opts;
  const wallSamples: number[] = [];
  const totalCpuSamples: number[] = [];
  const totalFrameSamples: number[] = [];
  const totalSceneSamples: number[] = [];
  const opaqueSamples: number[] = [];
  const translucentSamples: number[] = [];
  const overlaysSamples: number[] = [];
  const shadowsSamples: number[] = [];
  const createChangeSceneSamples: number[] = [];
  const setupViewSamples: number[] = [];
  const validateRenderPlanSamples: number[] = [];

  const prevContinuous = vp.continuousRendering;
  const startWall = performance.now();
  let seenFrames = 0;
  let lastFrameAt: number | undefined;

  const buildResult = (status: FrameMeasurementResult["status"]): FrameMeasurementResult => {
    const elapsedMs = round3(performance.now() - startWall);
    const wallSummary = summarizeSamples(wallSamples);
    const fps = wallSummary.mean > 0 ? round3(1000 / wallSummary.mean) : 0;
    return {
      viewportId: vp.viewportId,
      framesRequested: frames,
      framesMeasured: totalFrameSamples.length,
      warmupFrames,
      status,
      elapsedMs,
      fps,
      wallFrameMs: wallSummary,
      totalCpuMs: summarizeSamples(totalCpuSamples),
      totalFrameTimeMs: summarizeSamples(totalFrameSamples),
      totalSceneTimeMs: summarizeSamples(totalSceneSamples),
      breakdown: {
        opaqueMs: summarizeSamples(opaqueSamples),
        translucentMs: summarizeSamples(translucentSamples),
        overlaysMs: summarizeSamples(overlaysSamples),
        shadowsMs: summarizeSamples(shadowsSamples),
        createChangeSceneMs: summarizeSamples(createChangeSceneSamples),
        setupViewMs: summarizeSamples(setupViewSamples),
        validateRenderPlanMs: summarizeSamples(validateRenderPlanSamples),
      },
    };
  };

  if (signal?.aborted)
    return buildResult("cancelled");
  if (vp.isDisposed || !IModelApp.viewManager.hasViewport(vp))
    return buildResult("disposed");

  let removeListener: VoidFunction | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: VoidFunction | undefined;

  try {
    vp.continuousRendering = true;

    const status = await new Promise<FrameMeasurementResult["status"]>((resolve) => {
      let settled = false;
      const finish = (s: FrameMeasurementResult["status"]) => {
        if (settled)
          return;
        settled = true;
        resolve(s);
      };

      timer = setTimeout(() => finish("timeout"), timeoutMs);
      if (signal) {
        onAbort = () => finish("cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
      }

      removeListener = vp.onFrameStats.addListener((stats: Readonly<FrameStats>) => {
        if (vp.isDisposed || !IModelApp.viewManager.hasViewport(vp)) {
          finish("disposed");
          return;
        }
        const now = performance.now();
        ++seenFrames;
        if (seenFrames <= warmupFrames) {
          lastFrameAt = now;
          return;
        }
        if (undefined !== lastFrameAt)
          wallSamples.push(now - lastFrameAt);
        lastFrameAt = now;

        totalFrameSamples.push(stats.totalFrameTime);
        totalSceneSamples.push(stats.totalSceneTime);
        totalCpuSamples.push(stats.totalFrameTime + stats.totalSceneTime);
        opaqueSamples.push(stats.opaqueTime);
        translucentSamples.push(stats.translucentTime);
        overlaysSamples.push(stats.overlaysTime);
        shadowsSamples.push(stats.shadowsTime);
        createChangeSceneSamples.push(stats.createChangeSceneTime);
        setupViewSamples.push(stats.setupViewTime);
        validateRenderPlanSamples.push(stats.validateRenderPlanTime);

        if (totalFrameSamples.length >= frames)
          finish("completed");
      });
    });

    return buildResult(status);
  } finally {
    removeListener?.();
    if (undefined !== timer)
      clearTimeout(timer);
    if (signal && onAbort)
      signal.removeEventListener("abort", onAbort);
    if (!vp.isDisposed)
      vp.continuousRendering = prevContinuous;
  }
}

function collectViewportGpuBytes(vp: ScreenViewport): { totalBytes: number; buffersBytes: number } {
  const stats = RenderMemory.Statistics.create();
  IModelApp.renderSystem.collectStatistics(stats);
  vp.target.collectStatistics(stats);
  vp.collectStatistics(stats);
  return { totalBytes: stats.totalBytes, buffersBytes: stats.buffers.totalBytes };
}

function optionalIdArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  const val = obj[key];
  if (undefined === val)
    return undefined;
  if (!Array.isArray(val) || val.some((item) => "string" !== typeof item || !Id64.isValid(item)))
    throw new WebMcpError("INVALID_ARG", `Argument '${key}' must be an array of valid Id64 strings.`);
  return val as string[];
}

async function querySampleElementIds(vp: ScreenViewport, limit: number): Promise<string[]> {
  const ids: string[] = [];
  const reader = vp.iModel.createQueryReader(`SELECT ECInstanceId FROM bis.GeometricElement3d LIMIT ${limit}`);
  for await (const row of reader) {
    const id = row[0];
    if ("string" === typeof id && Id64.isValid(id))
      ids.push(id);
  }
  return ids;
}

export function createWebMcpBenchmarkTools(lifecycleSignal?: AbortSignal): WebMcpToolDefinition[] {
  return [
    {
      name: "dta_measure_frames",
      description: "Measure a fixed number of rendered frames using continuous rendering and FrameStats.",
      inputSchema: {
        type: "object",
        properties: {
          frames: { type: "integer", minimum: 1, maximum: MAX_FRAMES, description: "Number of frames to measure (default 60)." },
          warmupFrames: { type: "integer", minimum: 0, maximum: MAX_WARMUP, description: "Warmup frames discarded before sampling (default 10)." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          timeoutMs: { type: "integer", minimum: 100, maximum: MAX_BENCHMARK_TIMEOUT_MS, description: "Timeout in ms (default 60000)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["frames", "warmupFrames", "viewportId", "timeoutMs"]);
        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const frames = optionalInteger(args, "frames", 1, MAX_FRAMES) ?? 60;
        const warmupFrames = optionalInteger(args, "warmupFrames", 0, MAX_WARMUP) ?? 10;
        const timeoutMs = optionalInteger(args, "timeoutMs", 100, MAX_BENCHMARK_TIMEOUT_MS) ?? DEFAULT_MEASURE_TIMEOUT_MS;
        const result = await measureViewportFrames(vp, { frames, warmupFrames, timeoutMs, signal: lifecycleSignal });
        return JSON.stringify(result);
      },
    },
    {
      name: "dta_run_benchmark",
      description: "Run a predefined repeatable performance workload ('steady_frames', 'camera_orbit', 'render_modes', or 'highlight_sweep') and return a structured report.",
      inputSchema: {
        type: "object",
        properties: {
          workload: { type: "string", enum: [...WORKLOADS], description: "Predefined benchmark workload to execute." },
          viewportId: { type: "integer", minimum: 1, description: "Optional viewport ID." },
          frames: { type: "integer", minimum: 1, maximum: MAX_FRAMES, description: "Frames measured per phase (default 60)." },
          warmupFrames: { type: "integer", minimum: 0, maximum: MAX_WARMUP, description: "Warmup frames per phase (default 10)." },
          steps: { type: "integer", minimum: 1, maximum: 120, description: "Iteration count for camera_orbit or highlight_sweep (default 12)." },
          elementIds: { type: "array", items: { type: "string" }, description: "Optional element IDs for highlight_sweep." },
          timeoutMs: { type: "integer", minimum: 100, maximum: MAX_BENCHMARK_TIMEOUT_MS, description: "Per-phase timeout in ms (default 120000)." },
        },
        required: ["workload"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (rawArgs) => {
        const args = asArgsObject(rawArgs);
        expectAllowedKeys(args, ["workload", "viewportId", "frames", "warmupFrames", "steps", "elementIds", "timeoutMs"]);
        const workloadName = requireString(args, "workload");
        if (!WORKLOADS.includes(workloadName as BenchmarkWorkload))
          throw new WebMcpError("INVALID_ARG", `Argument 'workload' must be one of: ${WORKLOADS.join(", ")}.`);
        const workload = workloadName as BenchmarkWorkload;

        const vp = resolveViewport(optionalInteger(args, "viewportId", 1, Number.MAX_SAFE_INTEGER));
        const frames = optionalInteger(args, "frames", 1, MAX_FRAMES) ?? 60;
        const warmupFrames = optionalInteger(args, "warmupFrames", 0, MAX_WARMUP) ?? 10;
        const steps = optionalInteger(args, "steps", 1, 120) ?? 12;
        const requestedIds = optionalIdArray(args, "elementIds");
        const timeoutMs = optionalInteger(args, "timeoutMs", 100, MAX_BENCHMARK_TIMEOUT_MS) ?? DEFAULT_BENCHMARK_TIMEOUT_MS;

        const savedView = vp.view.clone();
        const savedViewFlags = vp.viewFlags;
        const savedHilited = vp.iModel.hilited.elements.toId64Array();
        const tileBefore = { ...IModelApp.tileAdmin.statistics };
        const benchStart = performance.now();

        let primaryMeasurement: FrameMeasurementResult | undefined;
        let details: Record<string, unknown> = {};

        try {
          await waitForSceneBounded(vp, Math.min(timeoutMs, 30_000), lifecycleSignal);

          switch (workload) {
            case "steady_frames": {
              primaryMeasurement = await measureViewportFrames(vp, { frames, warmupFrames, timeoutMs, signal: lifecycleSignal });
              details = { measurement: primaryMeasurement };
              break;
            }
            case "camera_orbit": {
              if (!vp.view.is3d())
                throw new WebMcpError("UNSUPPORTED_VIEW", `Workload 'camera_orbit' requires a 3D view.`);
              const view3d = vp.view;
              const startEye = view3d.getEyePoint();
              const target = view3d.getTargetPoint();
              const offsetX = startEye.x - target.x;
              const offsetY = startEye.y - target.y;
              const offsetZ = startEye.z - target.z;
              const radius = Geometry.hypotenuseXY(offsetX, offsetY) || Math.max(10, Math.abs(offsetZ));
              const baseAngle = Math.atan2(offsetY, offsetX);
              const perStepFrames = Math.max(1, Math.min(frames, 10));
              const stepResults: Array<{ step: number; angleDeg: number; fps: number; cpuMeanMs: number; wallP50Ms: number }> = [];
              const aggWall: number[] = [];
              const aggCpu: number[] = [];
              const aggFrame: number[] = [];
              const aggScene: number[] = [];

              for (let i = 0; i < steps; ++i) {
                const angle = baseAngle + ((2 * Math.PI * (i + 1)) / steps);
                const eye = new Point3d(target.x + radius * Math.cos(angle), target.y + radius * Math.sin(angle), startEye.z);
                const status = view3d.lookAt({ eyePoint: eye, targetPoint: target, upVector: new Vector3d(0, 0, 1) });
                if (ViewStatus.Success === status)
                  vp.synchWithView({ animateFrustumChange: false });

                const m = await measureViewportFrames(vp, { frames: perStepFrames, warmupFrames: 0, timeoutMs, signal: lifecycleSignal });
                stepResults.push({
                  step: i,
                  angleDeg: round3(((i + 1) * 360) / steps),
                  fps: m.fps,
                  cpuMeanMs: m.totalCpuMs.mean,
                  wallP50Ms: m.wallFrameMs.p50,
                });
                if (m.wallFrameMs.count > 0)
                  aggWall.push(m.wallFrameMs.mean);
                if (m.totalCpuMs.count > 0)
                  aggCpu.push(m.totalCpuMs.mean);
                if (m.totalFrameTimeMs.count > 0)
                  aggFrame.push(m.totalFrameTimeMs.mean);
                if (m.totalSceneTimeMs.count > 0)
                  aggScene.push(m.totalSceneTimeMs.mean);
                if ("completed" !== m.status)
                  break;
              }

              const wallSummary = summarizeSamples(aggWall);
              primaryMeasurement = {
                viewportId: vp.viewportId,
                framesRequested: steps * perStepFrames,
                framesMeasured: stepResults.length * perStepFrames,
                warmupFrames: 0,
                status: stepResults.length === steps ? "completed" : "timeout",
                elapsedMs: round3(performance.now() - benchStart),
                fps: wallSummary.mean > 0 ? round3(1000 / wallSummary.mean) : 0,
                wallFrameMs: wallSummary,
                totalCpuMs: summarizeSamples(aggCpu),
                totalFrameTimeMs: summarizeSamples(aggFrame),
                totalSceneTimeMs: summarizeSamples(aggScene),
                breakdown: {
                  opaqueMs: summarizeSamples([]),
                  translucentMs: summarizeSamples([]),
                  overlaysMs: summarizeSamples([]),
                  shadowsMs: summarizeSamples([]),
                  createChangeSceneMs: summarizeSamples([]),
                  setupViewMs: summarizeSamples([]),
                  validateRenderPlanMs: summarizeSamples([]),
                },
              };
              details = { steps: stepResults };
              break;
            }
            case "render_modes": {
              const modes: Array<{ name: string; mode: RenderMode }> = [
                { name: "wireframe", mode: RenderMode.Wireframe },
                { name: "hiddenLine", mode: RenderMode.HiddenLine },
                { name: "solidFill", mode: RenderMode.SolidFill },
                { name: "smoothShade", mode: RenderMode.SmoothShade },
              ];
              const byMode: Record<string, FrameMeasurementResult> = {};
              const aggWall: number[] = [];
              const aggCpu: number[] = [];
              const aggFrame: number[] = [];
              const aggScene: number[] = [];

              for (const entry of modes) {
                vp.viewFlags = savedViewFlags.withRenderMode(entry.mode);
                await waitForSceneBounded(vp, Math.min(timeoutMs, 30_000), lifecycleSignal);
                const m = await measureViewportFrames(vp, { frames, warmupFrames, timeoutMs, signal: lifecycleSignal });
                byMode[entry.name] = m;
                if (m.wallFrameMs.count > 0)
                  aggWall.push(m.wallFrameMs.mean);
                if (m.totalCpuMs.count > 0)
                  aggCpu.push(m.totalCpuMs.mean);
                if (m.totalFrameTimeMs.count > 0)
                  aggFrame.push(m.totalFrameTimeMs.mean);
                if (m.totalSceneTimeMs.count > 0)
                  aggScene.push(m.totalSceneTimeMs.mean);
              }

              const wallSummary = summarizeSamples(aggWall);
              primaryMeasurement = {
                viewportId: vp.viewportId,
                framesRequested: frames * modes.length,
                framesMeasured: Object.values(byMode).reduce((sum, m) => sum + m.framesMeasured, 0),
                warmupFrames,
                status: Object.values(byMode).every((m) => "completed" === m.status) ? "completed" : "timeout",
                elapsedMs: round3(performance.now() - benchStart),
                fps: wallSummary.mean > 0 ? round3(1000 / wallSummary.mean) : 0,
                wallFrameMs: wallSummary,
                totalCpuMs: summarizeSamples(aggCpu),
                totalFrameTimeMs: summarizeSamples(aggFrame),
                totalSceneTimeMs: summarizeSamples(aggScene),
                breakdown: byMode.smoothShade.breakdown,
              };
              details = { modes: byMode };
              break;
            }
            case "highlight_sweep": {
              const ids = requestedIds ?? await querySampleElementIds(vp, 256);
              const perStepFrames = Math.max(1, Math.min(frames, 10));
              const aggWall: number[] = [];
              const aggCpu: number[] = [];
              const aggFrame: number[] = [];
              const aggScene: number[] = [];
              let completedSteps = 0;

              for (let i = 0; i < steps; ++i) {
                if (0 === i % 2) {
                  vp.iModel.hilited.elements.clear();
                  if (ids.length > 0)
                    vp.iModel.hilited.elements.addIds(ids);
                } else {
                  vp.iModel.hilited.elements.clear();
                }
                const m = await measureViewportFrames(vp, { frames: perStepFrames, warmupFrames: 0, timeoutMs, signal: lifecycleSignal });
                if (m.wallFrameMs.count > 0)
                  aggWall.push(m.wallFrameMs.mean);
                if (m.totalCpuMs.count > 0)
                  aggCpu.push(m.totalCpuMs.mean);
                if (m.totalFrameTimeMs.count > 0)
                  aggFrame.push(m.totalFrameTimeMs.mean);
                if (m.totalSceneTimeMs.count > 0)
                  aggScene.push(m.totalSceneTimeMs.mean);
                if ("completed" !== m.status)
                  break;
                ++completedSteps;
              }

              const wallSummary = summarizeSamples(aggWall);
              primaryMeasurement = {
                viewportId: vp.viewportId,
                framesRequested: steps * perStepFrames,
                framesMeasured: completedSteps * perStepFrames,
                warmupFrames: 0,
                status: completedSteps === steps ? "completed" : "timeout",
                elapsedMs: round3(performance.now() - benchStart),
                fps: wallSummary.mean > 0 ? round3(1000 / wallSummary.mean) : 0,
                wallFrameMs: wallSummary,
                totalCpuMs: summarizeSamples(aggCpu),
                totalFrameTimeMs: summarizeSamples(aggFrame),
                totalSceneTimeMs: summarizeSamples(aggScene),
                breakdown: {
                  opaqueMs: summarizeSamples([]),
                  translucentMs: summarizeSamples([]),
                  overlaysMs: summarizeSamples([]),
                  shadowsMs: summarizeSamples([]),
                  createChangeSceneMs: summarizeSamples([]),
                  setupViewMs: summarizeSamples([]),
                  validateRenderPlanMs: summarizeSamples([]),
                },
              };
              details = { elementCount: ids.length, completedSteps, steps };
              break;
            }
          }
        } finally {
          if (!vp.isDisposed) {
            vp.changeView(savedView);
            vp.viewFlags = savedViewFlags;
            vp.iModel.hilited.elements.clear();
            if (savedHilited.length > 0)
              vp.iModel.hilited.elements.addIds(savedHilited);
          }
        }

        const tileAfter = { ...IModelApp.tileAdmin.statistics };
        const gpu = collectViewportGpuBytes(vp);
        const totalElapsedMs = round3(performance.now() - benchStart);
        const tileDelta = {
          completedRequestsDelta: (tileAfter.totalCompletedRequests ?? 0) - (tileBefore.totalCompletedRequests ?? 0),
          canceledRequestsDelta: (tileAfter.numCanceled ?? 0) - (tileBefore.numCanceled ?? 0),
          failedRequestsDelta: (tileAfter.totalFailedRequests ?? 0) - (tileBefore.totalFailedRequests ?? 0),
        };

        return JSON.stringify({
          schemaVersion: 1,
          workload,
          timestamp: new Date().toISOString(),
          iModelName: vp.iModel.name,
          viewportId: vp.viewportId,
          viewportSize: { width: vp.viewRect.width, height: vp.viewRect.height },
          elapsedMs: totalElapsedMs,
          status: primaryMeasurement?.status ?? "completed",
          metrics: {
            fps: primaryMeasurement?.fps ?? 0,
            wallFrameP50Ms: primaryMeasurement?.wallFrameMs.p50 ?? 0,
            wallFrameP95Ms: primaryMeasurement?.wallFrameMs.p95 ?? 0,
            cpuMeanMs: primaryMeasurement?.totalCpuMs.mean ?? 0,
            cpuP95Ms: primaryMeasurement?.totalCpuMs.p95 ?? 0,
            sceneMeanMs: primaryMeasurement?.totalSceneTimeMs.mean ?? 0,
            frameMeanMs: primaryMeasurement?.totalFrameTimeMs.mean ?? 0,
            gpuMemoryBytes: gpu.totalBytes,
            gpuBuffersBytes: gpu.buffersBytes,
            tileCompletedDelta: tileDelta.completedRequestsDelta,
          },
          tileDelta,
          gpuMemory: gpu,
          details,
        });
      },
    },
  ];
}
