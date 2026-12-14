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

  const viewManager = {
    get selectedView() { return selectedView; },
    set selectedView(v) { selectedView = v; },
    hasViewport(vp) { return viewports.includes(vp); },
    [Symbol.iterator]() { return viewports[Symbol.iterator](); },
  };

  const IModelApp = {
    viewManager,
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

  const exports = {};
  runInNewContext(compileTs("src/frontend/WebMcp.ts"), {
    exports,
    require(id) {
      if (id === "@itwin/core-frontend")
        return { IModelApp };
      throw new Error(`Unexpected require: ${id}`);
    },
    document: { modelContext },
    window: windowObj,
    AbortController,
    URLSearchParams,
    console: { warn: (msg) => warnings.push(String(msg)) },
  });

  return {
    mod: exports,
    registrations,
    warnings,
    IModelApp,
    window: windowObj,
    getTool(name) {
      const entry = registrations.find((r) => r.tool.name === name && !r.signal?.aborted);
      assert.ok(entry, `Expected active tool '${name}'`);
      return entry.tool;
    },
  };
}

function makeViewport(id, overrides = {}) {
  return {
    viewportId: id,
    view: { id: `0x${id}`, code: { value: `View ${id}` } },
    iModel: { isReadonly: true, name: "JoesHouse.bim" },
    areAllTileTreesLoaded: true,
    numRequestedTiles: 0,
    isDisposed: false,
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

test("WebMCP degrades cleanly when document.modelContext is absent", async () => {
  const h = createHarness({ hasModelContext: false });
  const reg = await h.mod.registerWebMcpTools({ enableWebMcp: true });
  assert.equal(reg, undefined);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /document\.modelContext/);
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

  const hFail = createHarness({ failOnToolName: "dta_view_status" });
  await assert.rejects(() => hFail.mod.registerWebMcpTools({ enableWebMcp: true }), /register failed/);
  assert.equal(hFail.mod.getActiveWebMcpRegistration(), undefined);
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
  assert.equal(all.readOnly, true);

  const single = JSON.parse(await tool.execute({ viewportId: 1 }));
  assert.equal(single.viewport.viewportId, 1);

  await assert.rejects(() => tool.execute({ viewportId: 99 }), /\[VIEWPORT_NOT_FOUND\]/);
  await assert.rejects(() => tool.execute({ viewportId: 2 }), /\[VIEWPORT_DISPOSED\]/);
  await assert.rejects(() => tool.execute({ extra: true }), /\[INVALID_ARG\]/);
});
