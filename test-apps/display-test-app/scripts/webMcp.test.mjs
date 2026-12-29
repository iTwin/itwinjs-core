/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { compareBenchmarkReports, formatComparisonMarkdown } from "./webmcp-driver.mjs";

const appRoot = new URL("../", import.meta.url);

/** @param {string} relPath */
function compileTs(relPath) {
  const source = readFileSync(new URL(relPath, appRoot), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

class MockViewRect {
  constructor(left = 0, top = 0, right = 0, bottom = 0) {
    this.left = left;
    this.top = top;
    this.right = right;
    this.bottom = bottom;
  }
  get width() { return Math.max(0, this.right - this.left); }
  get height() { return Math.max(0, this.bottom - this.top); }
  get isNull() { return this.right <= this.left || this.bottom <= this.top; }
  computeOverlap(other) {
    const left = Math.max(this.left, other.left);
    const top = Math.max(this.top, other.top);
    const right = Math.min(this.right, other.right);
    const bottom = Math.min(this.bottom, other.bottom);
    if (right <= left || bottom <= top)
      return undefined;
    return new MockViewRect(left, top, right, bottom);
  }
}

function makeConsumer() {
  return { totalBytes: 0, maxBytes: 0, count: 0 };
}

function makeRenderMemoryStats() {
  const buffers = {
    totalBytes: 0,
    count: 0,
    surfaces: makeConsumer(),
    visibleEdges: makeConsumer(),
    indexedEdges: makeConsumer(),
    silhouetteEdges: makeConsumer(),
    polylineEdges: makeConsumer(),
    polylines: makeConsumer(),
    pointStrings: makeConsumer(),
    pointClouds: makeConsumer(),
    instances: makeConsumer(),
    terrain: makeConsumer(),
    reality: makeConsumer(),
  };
  return {
    totalBytes: 0,
    buffers,
    textures: makeConsumer(),
    vertexTables: makeConsumer(),
    edgeTables: makeConsumer(),
    featureTables: makeConsumer(),
    thematicTextures: makeConsumer(),
    featureOverrides: makeConsumer(),
    clipVolumes: makeConsumer(),
    planarClassifiers: makeConsumer(),
    shadowMaps: makeConsumer(),
    textureAttachments: makeConsumer(),
    addTexture(n) {
      this.totalBytes += n;
      this.textures.totalBytes += n;
      this.textures.maxBytes = Math.max(this.textures.maxBytes, n);
      this.textures.count++;
    },
    addSurface(n) {
      this.totalBytes += n;
      this.buffers.totalBytes += n;
      this.buffers.count++;
      this.buffers.surfaces.totalBytes += n;
      this.buffers.surfaces.maxBytes = Math.max(this.buffers.surfaces.maxBytes, n);
      this.buffers.surfaces.count++;
    },
  };
}

const MockRenderMode = { Wireframe: 0, HiddenLine: 3, SolidFill: 4, SmoothShade: 6 };
const MockPixel = {
  Selector: { None: 0, Feature: 1, GeometryAndDistance: 2, All: 3 },
  GeometryType: { Unknown: 0, None: 1, Surface: 2, Linear: 3, Edge: 4, Silhouette: 5 },
};
const MockViewStatus = { Success: 0, InvalidTargetPoint: 1 };
const MockStandardViewId = { Top: 0, Bottom: 1, Left: 2, Right: 3, Front: 4, Back: 5, Iso: 6, RightIso: 7 };
const MockDock = { Left: 1, Right: 2, Top: 4, Bottom: 8, Full: 15 };

class MockPoint3d {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  clone() { return new MockPoint3d(this.x, this.y, this.z); }
}
class MockVector3d {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
}
class MockAngle {
  constructor(degrees) { this.degrees = degrees; this.radians = (degrees * Math.PI) / 180; }
  static createDegrees(d) { return new MockAngle(d); }
}

function makeViewFlags(init = {}) {
  const state = {
    renderMode: MockRenderMode.SmoothShade,
    visibleEdges: false,
    shadows: false,
    ...init,
  };
  return {
    ...state,
    withRenderMode(renderMode) { return makeViewFlags({ ...state, renderMode }); },
    with(key, val) { return makeViewFlags({ ...state, [key]: val }); },
  };
}

function makeHiliteIdSet() {
  const set = new Set();
  return {
    get size() { return set.size; },
    addIds(ids) { for (const id of ids) set.add(id); },
    deleteIds(ids) { for (const id of ids) set.delete(id); },
    clear() { set.clear(); },
    toId64Array() { return Array.from(set); },
    toArray() { return Array.from(set); },
  };
}

function createHarness(opts = {}) {
  /** @type {Array<{ tool: any, signal?: AbortSignal }>} */
  const registrations = [];
  /** @type {Set<() => void>} */
  const shutdownListeners = new Set();
  /** @type {Map<string, Set<() => void>>} */
  const windowListeners = new Map();
  /** @type {string[]} */
  const warnings = [];
  const viewports = opts.viewports ?? [];
  let selectedView = opts.selectedView ?? viewports[0];
  let resetStatsCalls = 0;

  const viewManager = {
    get selectedView() { return selectedView; },
    set selectedView(v) { selectedView = v; },
    hasViewport(vp) { return viewports.includes(vp); },
    [Symbol.iterator]() { return viewports[Symbol.iterator](); },
  };

  const tileAdminStats = opts.tileAdminStats ?? {
    numActiveRequests: 0,
    numPendingRequests: 0,
    totalCompletedRequests: 42,
    numCanceled: 1,
    totalFailedRequests: 0,
  };

  const IModelApp = {
    viewManager,
    tileAdmin: {
      get statistics() { return tileAdminStats; },
      resetStatistics() { ++resetStatsCalls; },
      getTilesForUser(vp) {
        return vp._tilesForUser ?? {
          selected: new Set(),
          ready: new Set(),
          external: { requested: 0, selected: 0, ready: 0 },
        };
      },
    },
    renderSystem: {
      debugControl: opts.debugControl,
      collectStatistics(stats) {
        stats.addTexture(opts.systemTextureBytes ?? 1024);
      },
    },
    onBeforeShutdown: {
      addListener(fn) {
        shutdownListeners.add(fn);
        return () => shutdownListeners.delete(fn);
      },
      raise() {
        for (const fn of Array.from(shutdownListeners))
          fn();
      },
    },
  };

  const DisplayTestApp = {
    surface: opts.surface ?? {
      findViewerByViewportId: () => undefined,
    },
  };

  const modelContext = opts.hasModelContext === false ? undefined : {
    async registerTool(tool, options) {
      if (opts.failOnToolName && tool.name === opts.failOnToolName)
        throw new Error(`register failed for ${tool.name}`);
      registrations.push({ tool, signal: options?.signal });
    },
  };

  const windowObj = {
    location: { search: opts.search ?? "" },
    addEventListener(type, fn) {
      if (!windowListeners.has(type))
        windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of Array.from(windowListeners.get(type) ?? []))
        fn();
    },
  };

  const syncedPairs = [];
  let syncDisconnects = 0;
  const connectViewportViews = (vps) => {
    syncedPairs.push(vps.map((v) => v.viewportId));
    return () => { ++syncDisconnects; };
  };

  const moduleCache = new Map();
  const docObj = {
    createElement(tag) {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext() { return { drawImage() {} }; },
          toDataURL() { return "data:image/png;base64,iVBORw0KGgo="; },
        };
      }
      throw new Error(`Unexpected createElement(${tag})`);
    },
  };
  if (opts.throwOnModelContext) {
    Object.defineProperty(docObj, "modelContext", {
      get() { throw new Error("SecurityError: document.modelContext cannot be used when document.domain is enabled."); },
    });
  } else {
    docObj.modelContext = modelContext;
  }

  const baseGlobals = {
    document: docObj,
    window: windowObj,
    AbortController,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    performance,
    console: { warn: (msg) => warnings.push(String(msg)), error: () => {} },
  };

  function loadModule(relPath) {
    if (moduleCache.has(relPath))
      return moduleCache.get(relPath);
    const modExports = {};
    moduleCache.set(relPath, modExports);
    runInNewContext(compileTs(relPath), {
      ...baseGlobals,
      exports: modExports,
      require(id) {
        if (id === "@itwin/core-bentley")
          return { Id64: { isValid: (v) => typeof v === "string" && v !== "0" && v !== "0x0" && v.length > 0 } };
        if (id === "@itwin/core-common") {
          return {
            RenderMode: MockRenderMode,
            RpcMarshaling: {
              serialize: (_, rows) => ({ objects: JSON.stringify(rows), data: [] }),
              deserialize: (_, value) => JSON.parse(value.objects),
            },
          };
        }
        if (id === "@itwin/core-geometry") {
          return {
            Angle: MockAngle,
            Geometry: { hypotenuseXY: (x, y) => Math.sqrt(x * x + y * y) },
            Point3d: MockPoint3d,
            Vector3d: MockVector3d,
          };
        }
        if (id === "@itwin/core-frontend") {
          return {
            IModelApp,
            Pixel: MockPixel,
            ViewRect: MockViewRect,
            DisclosedTileTreeSet: Set,
            RenderMemory: { Statistics: { create: makeRenderMemoryStats } },
            ViewStatus: MockViewStatus,
            StandardViewId: MockStandardViewId,
            connectViewportViews,
          };
        }
        if (id === "./App")
          return { DisplayTestApp };
        if (id === "./Window")
          return { Dock: MockDock };
        if (id.startsWith("./"))
          return loadModule(`src/frontend/${id.slice(2)}.ts`);
        throw new Error(`Unexpected require: ${id}`);
      },
    });
    return modExports;
  }

  const exports = loadModule("src/frontend/WebMcp.ts");

  return {
    mod: exports,
    registrations,
    warnings,
    IModelApp,
    window: windowObj,
    syncedPairs,
    get syncDisconnects() { return syncDisconnects; },
    get resetStatsCalls() { return resetStatsCalls; },
    getTool(name) {
      const entry = registrations.find((r) => r.tool.name === name && !r.signal?.aborted);
      assert.ok(entry, `Expected active tool '${name}'`);
      return entry.tool;
    },
    hasTool(name) {
      return registrations.some((r) => r.tool.name === name && !r.signal?.aborted);
    },
  };
}

function makeViewport(id, overrides = {}) {
  const dpr = overrides.dpr ?? 1;
  const viewRect = overrides.viewRect ?? new MockViewRect(0, 0, 800, 600);
  const hilited = { elements: makeHiliteIdSet() };
  const iModel = overrides.iModel ?? {
    isReadonly: true,
    name: "JoesHouse.bim",
    hilited,
    async *createQueryReader() {
      yield ["0x101"];
      yield ["0x102"];
      yield ["0x103"];
    },
    views: {
      async getViewList({ wantPrivate }) {
        const list = [{ id: "0x10", name: "Main", class: "BisCore:SpatialViewDefinition" }];
        if (wantPrivate)
          list.push({ id: "0x11", name: "PrivateView", class: "BisCore:SpatialViewDefinition" });
        return list;
      },
      async load(viewId) {
        return {
          id: viewId,
          code: { value: viewId === "0x10" ? "Main" : "PrivateView" },
          classFullName: "BisCore:SpatialViewDefinition",
          is3d: () => true,
          clone() { return { ...this }; },
        };
      },
    },
    tiles: {
      forEachTreeOwner(cb) {
        cb({ tileTree: { collectStatistics: (s) => s.addSurface(4096) } });
      },
    },
  };

  let eye = new MockPoint3d(0, 0, 10);
  let target = new MockPoint3d(0, 0, 0);
  let lensAngle = MockAngle.createDegrees(50);
  const frameStatsListeners = new Set();
  let frameTimer;
  let continuousRendering = false;
  let frameSeq = 0;

  return {
    viewportId: id,
    view: {
      id: `0x${id}`,
      code: { value: `View ${id}` },
      classFullName: "BisCore:SpatialViewDefinition",
      is3d: () => overrides.is3d ?? true,
      iModel,
      camera: { getLensAngle: () => lensAngle },
      getEyePoint: () => eye,
      getTargetPoint: () => target,
      getFocusDistance: () => Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z),
      lookAt(args) {
        if (args.eyePoint.x === args.targetPoint.x && args.eyePoint.y === args.targetPoint.y && args.eyePoint.z === args.targetPoint.z)
          return MockViewStatus.InvalidTargetPoint;
        eye = args.eyePoint;
        target = args.targetPoint;
        if (args.lensAngle)
          lensAngle = args.lensAngle;
        return MockViewStatus.Success;
      },
      computeFitRange() {
        return { low: new MockPoint3d(-10, -20, -5), high: new MockPoint3d(10, 20, 5) };
      },
      setStandardRotation(stdId) {
        this.lastStandardRotation = stdId;
      },
      clone() { return this; },
    },
    viewFlags: makeViewFlags(),
    viewRect,
    isCameraOn: true,
    get continuousRendering() { return continuousRendering; },
    set continuousRendering(val) {
      continuousRendering = val;
      if (val && !frameTimer && overrides.autoEmitFrames) {
        frameTimer = setInterval(() => {
          ++frameSeq;
          const stats = {
            frameId: frameSeq,
            totalSceneTime: 1.5,
            animationTime: 0,
            setupViewTime: 0.3,
            createChangeSceneTime: 0.4,
            validateRenderPlanTime: 0.2,
            decorationsTime: 0.1,
            onBeforeRenderTime: 0.1,
            totalFrameTime: overrides.frameTime?.(frameSeq) ?? 4.5,
            opaqueTime: 3.0,
            onRenderOpaqueTime: 0,
            translucentTime: 0.5,
            overlaysTime: 0.2,
            shadowsTime: 0.3,
            classifiersTime: 0,
            screenspaceEffectsTime: 0.2,
            backgroundTime: 0.3,
          };
          for (const fn of Array.from(frameStatsListeners))
            fn(stats);
          overrides.onFrameEmitted?.(frameSeq);
        }, 2);
      } else if (!val && frameTimer) {
        clearInterval(frameTimer);
        frameTimer = undefined;
      }
    },
    onFrameStats: {
      addListener(fn) {
        frameStatsListeners.add(fn);
        return () => frameStatsListeners.delete(fn);
      },
      get numberOfListeners() { return frameStatsListeners.size; },
    },
    iModel,
    areAllTileTreesLoaded: true,
    numRequestedTiles: 0,
    isDisposed: false,
    synchCount: 0,
    lastZoom: undefined,
    changeView(v) { this.view = v; },
    synchWithView() { ++this.synchCount; },
    zoomToVolume(range, opts) { this.lastZoom = { range, opts }; },
    readImageToCanvas() {
      return {
        width: viewRect.width,
        height: viewRect.height,
        toDataURL() { return "data:image/png;base64,iVBORw0KGgo="; },
      };
    },
    cssPixelsToDevicePixels(v) { return Math.round(v * dpr); },
    async waitForSceneCompletion() {},
    collectStatistics(s) { s.addSurface(2048); },
    discloseTileTrees(set) { set.add({ id: "tree1" }); },
    target: { collectStatistics(s) { s.addTexture(512); } },
    readPixels(_rect, _sel, receiver) {
      if (overrides.pixelLookup)
        receiver({ getPixel: overrides.pixelLookup });
      else
        receiver(undefined);
    },
    ...overrides,
  };
}

test("WebMCP is disabled by default and opts in via config or query param", async () => {
  const h1 = createHarness();
  assert.equal(await h1.mod.registerWebMcpTools({}), undefined);
  assert.equal(h1.registrations.length, 0);

  const h2 = createHarness({ search: "?webmcp=1" });
  const reg2 = await h2.mod.registerWebMcpTools({});
  assert.ok(reg2);
  assert.ok(reg2.toolNames.includes("dta_view_status"));
  reg2.dispose();

  const h3 = createHarness({ search: "?webmcp=0" });
  assert.equal(await h3.mod.registerWebMcpTools({}), undefined);
});

test("DtaConfiguration.getConfig enables WebMCP only for truthy IMJS_ENABLE_WEBMCP values", () => {
  const compiled = compileTs("src/common/DtaConfiguration.ts");
  const loadConfig = (env) => {
    const configExports = {};
    runInNewContext(compiled, {
      exports: configExports,
      process: { env },
      require(id) {
        if (id === "@itwin/core-bentley")
          return { ProcessDetector: { isMobileAppBackend: false } };
        throw new Error(`Unexpected require: ${id}`);
      },
    });
    return configExports.getConfig();
  };

  assert.equal(loadConfig({}).enableWebMcp, undefined);
  for (const falsy of ["", "0", "false", "FALSE"])
    assert.equal(loadConfig({ IMJS_ENABLE_WEBMCP: falsy }).enableWebMcp, undefined);
  for (const truthy of ["1", "true", "yes"])
    assert.equal(loadConfig({ IMJS_ENABLE_WEBMCP: truthy }).enableWebMcp, true);
});

test("WebMCP read-only build omits Track A and editing tools and unavailable SDK APIs", async () => {
  const source = readFileSync(new URL("src/frontend/WebMcp.ts", appRoot), "utf8");
  assert.doesNotMatch(source, /\bconfigureRenderExperiments\b/);
  assert.doesNotMatch(source, /\breadPixelsAsync\b/);
  assert.doesNotMatch(source, /\bWebMcpEditing\b/);

  const h = createHarness();
  const reg = await h.mod.registerWebMcpTools({ enableWebMcp: true });
  assert.ok(reg);
  assert.equal(reg.toolNames.length, 16);
  assert.equal(h.hasTool("dta_render_experiments"), false);
  assert.equal(h.hasTool("dta_edit_scope"), false);
  assert.equal(h.hasTool("dta_edit_seed_elements"), false);
  assert.equal(h.hasTool("dta_edit_move_elements"), false);
  assert.equal(h.hasTool("dta_edit_check_changes"), false);
  assert.equal(h.hasTool("dta_edit_verify_elements"), false);
  reg.dispose();
});

test("WebMCP degrades cleanly when document.modelContext is absent or throws SecurityError", async () => {
  const h = createHarness({ hasModelContext: false });
  const reg = await h.mod.registerWebMcpTools({ enableWebMcp: true });
  assert.equal(reg, undefined);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /document\.modelContext/);

  const hSec = createHarness({ throwOnModelContext: true });
  const regSec = await hSec.mod.registerWebMcpTools({ enableWebMcp: true });
  assert.equal(regSec, undefined);
  assert.equal(hSec.warnings.length, 1);
  assert.match(hSec.warnings[0], /SecurityError/);
});

test("WebMCP cleans up registrations on shutdown, unload, and partial failure", async () => {
  const h = createHarness();
  const reg = await h.mod.registerWebMcpTools({ enableWebMcp: true });
  assert.ok(reg);
  assert.equal(h.registrations[0].signal.aborted, false);

  h.IModelApp.onBeforeShutdown.raise();
  assert.equal(reg.disposed, true);
  assert.equal(h.registrations[0].signal.aborted, true);

  const reg2 = await h.mod.registerWebMcpTools({ enableWebMcp: true });
  assert.ok(reg2);
  h.window.dispatch("pagehide");
  assert.equal(reg2.disposed, true);

  const hFail = createHarness({ failOnToolName: "dta_tile_stats" });
  await assert.rejects(() => hFail.mod.registerWebMcpTools({ enableWebMcp: true }), /register failed/);
  assert.equal(hFail.mod.getActiveWebMcpRegistration(), undefined);
  assert.equal(hFail.registrations[0].signal.aborted, true);
});

test("dta_view_status handles zero, single, targeted, missing, and disposed viewports", async () => {
  const empty = createHarness();
  await empty.mod.registerWebMcpTools({ enableWebMcp: true });
  const emptyResult = JSON.parse(await empty.getTool("dta_view_status").execute({}));
  assert.equal(emptyResult.count, 0);
  assert.equal(emptyResult.hasView, false);
  assert.equal(emptyResult.selectedViewportId, null);

  const vp1 = makeViewport(1);
  const vp2 = makeViewport(2, { isDisposed: true });
  const h = createHarness({ viewports: [vp1, vp2], selectedView: vp1 });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_view_status");

  const all = JSON.parse(await tool.execute({}));
  assert.equal(all.count, 2);
  assert.equal(all.selectedViewportId, 1);
  assert.equal(all.viewports[0].renderMode, "smoothShade");
  assert.equal(all.viewports[0].width, 800);

  const single = JSON.parse(await tool.execute({ viewportId: 1 }));
  assert.equal(single.viewport.viewportId, 1);

  await assert.rejects(() => tool.execute({ viewportId: 99 }), /\[VIEWPORT_NOT_FOUND\]/);
  await assert.rejects(() => tool.execute({ viewportId: 2 }), /\[VIEWPORT_DISPOSED\]/);
  await assert.rejects(() => tool.execute({ extra: true }), /\[INVALID_ARG\]/);
});

test("dta_list_views returns public and private views", async () => {
  const vp = makeViewport(1);
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });

  const res = JSON.parse(await h.getTool("dta_list_views").execute({}));
  assert.equal(res.viewportId, 1);
  assert.equal(res.count, 2);
  assert.deepEqual(res.views.map((v) => [v.name, v.isPrivate]), [["Main", false], ["PrivateView", true]]);
});

test("dta_wait_for_scene distinguishes completed, timeout, disposed, incomplete, and cancelled", async () => {
  const vpDone = makeViewport(1);
  const vpSlow = makeViewport(2, { waitForSceneCompletion: () => new Promise(() => {}) });
  const vpClosing = makeViewport(3, {
    async waitForSceneCompletion() {
      vpClosing.isDisposed = true;
    },
  });
  const vpIncomplete = makeViewport(4, { numRequestedTiles: 3 });

  const h = createHarness({ viewports: [vpDone, vpSlow, vpClosing, vpIncomplete], selectedView: vpDone });
  const reg = await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_wait_for_scene");

  const done = JSON.parse(await tool.execute({ viewportId: 1, timeoutMs: 500 }));
  assert.equal(done.status, "completed");

  const timedOut = JSON.parse(await tool.execute({ viewportId: 2, timeoutMs: 25 }));
  assert.equal(timedOut.status, "timeout");

  const disposed = JSON.parse(await tool.execute({ viewportId: 3, timeoutMs: 500 }));
  assert.equal(disposed.status, "disposed");

  const incomplete = JSON.parse(await tool.execute({ viewportId: 4, timeoutMs: 500 }));
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.numRequestedTiles, 3);

  const pending = tool.execute({ viewportId: 2, timeoutMs: 5000 });
  reg.dispose();
  const cancelled = JSON.parse(await pending);
  assert.equal(cancelled.status, "cancelled");
});

test("dta_tile_stats and dta_gpu_memory collect structured diagnostics", async () => {
  const vp = makeViewport(1, {
    _tilesForUser: {
      selected: new Set([{ tree: "t1", collectStatistics: (s) => s.addSurface(128) }]),
      ready: new Set(["r1", "r2"]),
      external: { requested: 0, selected: 0, ready: 0 },
    },
  });
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });

  const tileStats = JSON.parse(await h.getTool("dta_tile_stats").execute({ reset: true }));
  assert.equal(tileStats.tileAdmin.totalCompletedRequests, 42);
  assert.equal(tileStats.viewports[0].selectedTiles, 1);
  assert.equal(tileStats.viewports[0].readyTiles, 2);
  assert.equal(tileStats.resetApplied, true);
  assert.equal(h.resetStatsCalls, 1);

  const gpuAll = JSON.parse(await h.getTool("dta_gpu_memory").execute({ scope: "all" }));
  assert.equal(gpuAll.totalBytes, 1024 + 512 + 4096);
  assert.equal(gpuAll.numTileTrees, 1);

  const gpuSelected = JSON.parse(await h.getTool("dta_gpu_memory").execute({ scope: "selectedTiles" }));
  assert.equal(gpuSelected.totalBytes, 128);
  assert.equal(gpuSelected.buffers.surfaces.totalBytes, 128);
});

test("dta_pick_element supports CSS/normalized HiDPI sync reads and rejects asyncRead: true", async () => {
  const vp = makeViewport(1, {
    dpr: 2,
    viewRect: new MockViewRect(0, 0, 100, 100),
    pixelLookup(devX, devY) {
      if (devX === 100 && devY === 100) {
        return {
          elementId: "0x200",
          subCategoryId: "0x30",
          modelId: "0x20",
          geometryClass: 0,
          type: MockPixel.GeometryType.Surface,
          distanceFraction: 0.42,
          tileId: "tile-7",
        };
      }
      return { type: MockPixel.GeometryType.None, distanceFraction: -1 };
    },
  });
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_pick_element");

  const hit = JSON.parse(await tool.execute({ x: 50, y: 50, radius: 1 }));
  assert.equal(hit.hit, true);
  assert.equal(hit.elementId, "0x200");
  assert.equal(hit.geometryType, "surface");
  assert.equal(hit.distanceFraction, 0.42);
  assert.equal(hit.submitMs, undefined);

  const syncExplicit = JSON.parse(await tool.execute({ x: 50, y: 50, radius: 1, asyncRead: false }));
  assert.equal(syncExplicit.hit, true);
  assert.equal(typeof syncExplicit.submitMs, "number");
  assert.equal(typeof syncExplicit.elapsedMs, "number");

  const normHit = JSON.parse(await tool.execute({ x: 0.505, y: 0.505, coordinateSpace: "normalized", radius: 1 }));
  assert.equal(normHit.hit, true);
  assert.equal(normHit.elementId, "0x200");

  const miss = JSON.parse(await tool.execute({ x: 5, y: 5, radius: 1 }));
  assert.equal(miss.hit, false);
  assert.equal(miss.elementId, null);

  await assert.rejects(() => tool.execute({ x: 50, y: 50, asyncRead: true }), /\[UNSUPPORTED\]/);
  await assert.rejects(() => tool.execute({ x: 200, y: 10 }), /\[INVALID_ARG\]/);
  await assert.rejects(() => tool.execute({ x: 1.5, y: 0.5, coordinateSpace: "normalized" }), /\[INVALID_ARG\]/);
});

test("dta_open_view switches view by name or id and reports missing view", async () => {
  const vp = makeViewport(1);
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_open_view");

  const opened = JSON.parse(await tool.execute({ viewName: "main" }));
  assert.equal(opened.viewId, "0x10");
  assert.equal(opened.viewName, "Main");
  assert.equal(opened.sceneWait.status, "completed");

  const byId = JSON.parse(await tool.execute({ viewId: "0x11", waitForScene: false }));
  assert.equal(byId.viewId, "0x11");
  assert.equal(byId.sceneWait, null);

  await assert.rejects(() => tool.execute({ viewName: "Missing" }), /\[NOT_FOUND\]/);
  await assert.rejects(() => tool.execute({}), /\[INVALID_ARG\]/);
});

test("dta_clone_view clones, docks, syncs, and disconnects on dispose", async () => {
  const vp1 = makeViewport(1);
  const viewports = [vp1];
  let dockedTo;
  const surface = {
    findViewerByViewportId(id) {
      if (id !== 1)
        return undefined;
      return {
        viewport: vp1,
        clone() {
          const vp2 = makeViewport(2);
          return { viewport: vp2, dock(d) { dockedTo = d; } };
        },
      };
    },
    addViewer(viewer) { viewports.push(viewer.viewport); },
  };
  const h = createHarness({ viewports, selectedView: vp1, surface });
  const reg = await h.mod.registerWebMcpTools({ enableWebMcp: true });

  const res = JSON.parse(await h.getTool("dta_clone_view").execute({ dock: "right", sync: true }));
  assert.equal(res.sourceViewportId, 1);
  assert.equal(res.clonedViewportId, 2);
  assert.equal(res.count, 2);
  assert.equal(dockedTo, MockDock.Right);
  assert.deepEqual(JSON.parse(JSON.stringify(h.syncedPairs)), [[1, 2]]);

  reg.dispose();
  assert.equal(h.syncDisconnects, 1);
});

test("dta_set_camera and dta_fit_view control 3D camera and reject invalid inputs", async () => {
  const vp3d = makeViewport(1);
  const vp2d = makeViewport(2, { is3d: false });
  const h = createHarness({ viewports: [vp3d, vp2d], selectedView: vp3d });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });

  const camTool = h.getTool("dta_set_camera");
  const camRes = JSON.parse(await camTool.execute({ eye: [10, 20, 30], target: [0, 0, 0], lensAngleDegrees: 60 }));
  assert.deepEqual(camRes.eye, [10, 20, 30]);
  assert.deepEqual(camRes.target, [0, 0, 0]);
  assert.equal(camRes.lensAngleDegrees, 60);
  assert.equal(vp3d.synchCount, 1);

  await assert.rejects(() => camTool.execute({ eye: [0, 0, 0], target: [0, 0, 0] }), /\[INVALID_ARG\]/);
  await assert.rejects(() => camTool.execute({ viewportId: 2, eye: [1, 2, 3], target: [0, 0, 0] }), /\[UNSUPPORTED_VIEW\]/);

  const fitRes = JSON.parse(await h.getTool("dta_fit_view").execute({ standardView: "iso", marginPercent: 0.1 }));
  assert.equal(fitRes.standardView, "iso");
  assert.equal(vp3d.view.lastStandardRotation, MockStandardViewId.Iso);
  assert.deepEqual(JSON.parse(JSON.stringify(vp3d.lastZoom.opts.marginPercent)), { left: 0.1, right: 0.1, top: 0.1, bottom: 0.1 });
});

test("dta_set_render_mode, dta_set_highlight, and dta_capture_image work end-to-end", async () => {
  const vp = makeViewport(1);
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });

  const rm = JSON.parse(await h.getTool("dta_set_render_mode").execute({ mode: "wireframe", visibleEdges: true, shadows: false }));
  assert.equal(rm.renderMode, "wireframe");
  assert.equal(rm.visibleEdges, true);

  const hl = h.getTool("dta_set_highlight");
  assert.equal(JSON.parse(await hl.execute({ elementIds: ["0x10", "0x20"] })).highlightedCount, 2);
  assert.equal(JSON.parse(await hl.execute({ mode: "add", elementIds: ["0x30"] })).highlightedCount, 3);
  assert.equal(JSON.parse(await hl.execute({ mode: "remove", elementIds: ["0x20"] })).highlightedCount, 2);
  assert.equal(JSON.parse(await hl.execute({ mode: "clear" })).highlightedCount, 0);

  const img = JSON.parse(await h.getTool("dta_capture_image").execute({ width: 320, height: 240 }));
  assert.equal(img.width, 320);
  assert.equal(img.height, 240);
  assert.equal(img.mimeType, "image/png");
  assert.ok(img.byteLength > 0);
  assert.ok(img.dataUrl.startsWith("data:image/png;base64,"));
});

test("dta_measure_frames collects FrameStats, supports GPU timers, and restores continuousRendering", async () => {
  const vp = makeViewport(1, { autoEmitFrames: true });
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_measure_frames");

  const res = JSON.parse(await tool.execute({ frames: 5, warmupFrames: 2, timeoutMs: 2000 }));
  assert.equal(res.status, "completed");
  assert.equal(res.framesMeasured, 5);
  assert.equal(res.totalCpuMs.mean, 6);
  assert.equal(res.totalFrameTimeMs.p50, 4.5);
  assert.equal(res.totalSceneTimeMs.p95, 1.5);
  assert.ok(res.fps > 0);
  assert.equal(vp.continuousRendering, false);
  assert.equal(vp.onFrameStats.numberOfListeners, 0);

  const unsupportedGpu = JSON.parse(await tool.execute({ frames: 2, warmupFrames: 0, gpu: true }));
  assert.equal(unsupportedGpu.gpu, null);

  const debugControl = { isGLTimerSupported: true, resultsCallback: undefined };
  const vpGpu = makeViewport(1, {
    autoEmitFrames: true,
    onFrameEmitted(seq) {
      debugControl.resultsCallback?.({
        label: "Total",
        nanoseconds: seq * 1_000_000,
        children: [{ label: "Render Opaque", nanoseconds: 500_000 }],
      });
    },
  });
  const hGpu = createHarness({ viewports: [vpGpu], debugControl });
  await hGpu.mod.registerWebMcpTools({ enableWebMcp: true });
  const gpuRes = JSON.parse(await hGpu.getTool("dta_measure_frames").execute({ frames: 3, warmupFrames: 1, gpu: true, timeoutMs: 2000 }));
  assert.equal(gpuRes.gpu.Total.count, 3);
  assert.equal(gpuRes.gpu.Total.min, 2);
  assert.equal(gpuRes.gpu["Render Opaque"].mean, 0.5);
  assert.equal(debugControl.resultsCallback, undefined);

  debugControl.resultsCallback = () => {};
  await assert.rejects(
    () => hGpu.getTool("dta_measure_frames").execute({ frames: 2, warmupFrames: 0, gpu: true }),
    /\[EXECUTION_FAILED\]/,
  );
  debugControl.resultsCallback = undefined;

  const hMulti = createHarness({ viewports: [makeViewport(1), makeViewport(2)], debugControl });
  await hMulti.mod.registerWebMcpTools({ enableWebMcp: true });
  await assert.rejects(
    () => hMulti.getTool("dta_measure_frames").execute({ frames: 2, warmupFrames: 0, gpu: true }),
    /\[EXECUTION_FAILED\]/,
  );
});

test("zero-warmup samples include the first frame and orbit p95 includes slow transitions", async () => {
  const vp = makeViewport(1, { autoEmitFrames: true, frameTime: (i) => i % 3 === 1 ? 34.5 : 4.5 });
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const run = h.getTool("dta_run_benchmark");
  const steady = JSON.parse(await run.execute({ workload: "steady_frames", frames: 3, warmupFrames: 0 }));
  assert.equal(steady.details.measurement.wallFrameMs.count, 3);
  const orbit = JSON.parse(await run.execute({ workload: "camera_orbit", frames: 3, steps: 3, warmupFrames: 0 }));
  assert.equal(orbit.metrics.cpuMeanMs, 16);
  assert.equal(orbit.metrics.cpuP95Ms, 36);
});

test("dta_run_benchmark runs all four workloads and restores view state", async () => {
  const vp = makeViewport(1, { autoEmitFrames: true });
  vp.iModel.hilited.elements.addIds(["0x999"]);
  const origRenderMode = vp.viewFlags.renderMode;
  const h = createHarness({ viewports: [vp] });
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_run_benchmark");

  for (const workload of ["steady_frames", "camera_orbit", "render_modes", "highlight_sweep"]) {
    const res = JSON.parse(await tool.execute({ workload, frames: 3, warmupFrames: 1, steps: 3, timeoutMs: 3000 }));
    assert.equal(res.schemaVersion, 1);
    assert.equal(res.workload, workload);
    assert.equal(res.status, "completed");
    assert.equal(res.metrics.cpuMeanMs, 6);
    assert.ok(res.metrics.gpuMemoryBytes > 0);
    assert.equal(vp.viewFlags.renderMode, origRenderMode);
    assert.deepEqual(vp.iModel.hilited.elements.toId64Array(), ["0x999"]);
    assert.equal(vp.continuousRendering, false);
  }
});

test("dta_benchmark_rpc checks bounded round trips without a viewport and excludes warmup", async () => {
  const h = createHarness();
  await h.mod.registerWebMcpTools({ enableWebMcp: true });
  const tool = h.getTool("dta_benchmark_rpc");
  const result = JSON.parse(await tool.execute({ count: 16, iterations: 3 }));
  assert.equal(result.count, 16);
  assert.equal(result.encodeMs.count, 3);
  assert.equal(result.decodeMs.count, 3);
  assert.ok(result.jsonBytes > 16);
  for (const args of [{ count: 10001 }, { iterations: 0 }, { payload: "custom" }])
    await assert.rejects(() => tool.execute(args), /\[INVALID_ARG\]/);
});

test("compareBenchmarkReports detects regressions, improvements, and formats Markdown", () => {
  const baseline = {
    schemaVersion: 1,
    workload: "steady_frames",
    iModelName: "JoesHouse.bim",
    metrics: {
      fps: 60,
      wallFrameP50Ms: 16.6,
      wallFrameP95Ms: 18.0,
      cpuMeanMs: 5.0,
      cpuP95Ms: 6.0,
      sceneMeanMs: 1.0,
      frameMeanMs: 4.0,
      gpuMemoryBytes: 1_000_000,
      tileCompletedDelta: 0,
    },
  };

  const withinThreshold = {
    ...baseline,
    metrics: { ...baseline.metrics, fps: 58.5, cpuMeanMs: 5.2, gpuMemoryBytes: 1_040_000 },
  };
  const passRes = compareBenchmarkReports(baseline, withinThreshold, { thresholdPct: 5 });
  assert.equal(passRes.passed, true);
  assert.equal(passRes.regressions.length, 0);

  const regressed = {
    ...baseline,
    metrics: { ...baseline.metrics, fps: 50, cpuMeanMs: 6.5, gpuMemoryBytes: 850_000 },
  };
  const failRes = compareBenchmarkReports(baseline, regressed, { thresholdPct: 5 });
  assert.equal(failRes.passed, false);
  assert.deepEqual(failRes.regressions.map((r) => r.key), ["fps", "cpuMeanMs"]);
  const gpuRow = failRes.rows.find((r) => r.key === "gpuMemoryBytes");
  assert.equal(gpuRow.status, "improved");

  const md = formatComparisonMarkdown(failRes);
  assert.match(md, /FAIL \(2 regression\(s\) > 5%\)/);
  assert.match(md, /\| FPS \(fps\)/);

  assert.throws(
    () => compareBenchmarkReports(baseline, { ...baseline, workload: "camera_orbit" }),
    /Workload mismatch/,
  );
});
