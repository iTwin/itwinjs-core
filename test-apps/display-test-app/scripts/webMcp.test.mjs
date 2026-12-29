/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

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

  const moduleCache = new Map();
  const docObj = {};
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
        if (id === "@itwin/core-common")
          return { RenderMode: MockRenderMode };
        if (id === "@itwin/core-frontend") {
          return {
            IModelApp,
            Pixel: MockPixel,
            ViewRect: MockViewRect,
            DisclosedTileTreeSet: Set,
            RenderMemory: { Statistics: { create: makeRenderMemoryStats } },
          };
        }
        if (id === "./App")
          return { DisplayTestApp };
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
    views: {
      async getViewList({ wantPrivate }) {
        const list = [{ id: "0x10", name: "Main", class: "BisCore:SpatialViewDefinition" }];
        if (wantPrivate)
          list.push({ id: "0x11", name: "PrivateView", class: "BisCore:SpatialViewDefinition" });
        return list;
      },
    },
    tiles: {
      forEachTreeOwner(cb) {
        cb({ tileTree: { collectStatistics: (s) => s.addSurface(4096) } });
      },
    },
  };

  return {
    viewportId: id,
    view: {
      id: `0x${id}`,
      code: { value: `View ${id}` },
      classFullName: "BisCore:SpatialViewDefinition",
      is3d: () => overrides.is3d ?? true,
      iModel,
    },
    viewFlags: makeViewFlags(),
    viewRect,
    isCameraOn: true,
    continuousRendering: false,
    iModel,
    areAllTileTreesLoaded: true,
    numRequestedTiles: 0,
    isDisposed: false,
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
