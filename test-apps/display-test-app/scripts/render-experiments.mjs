/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
// Run after building DTA. All data, logs, and captures stay in a fresh temporary directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CategorySelector, DisplayStyle3d, IModelHost, ModelSelector, OrthographicViewDefinition, PhysicalModel, PhysicalObject, SpatialCategory, SpatialViewDefinition, StandaloneDb, withEditTxn } from "@itwin/core-backend";
import { Code, ColorDef, GeometryStreamBuilder, IModel, RenderMode, ViewFlags } from "@itwin/core-common";
import { Box, Point3d, Range3d, Sphere } from "@itwin/core-geometry";
import electron from "electron";
import { connectCdp } from "./webmcp-driver.mjs";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dta-render-"));
const house = process.argv.includes("--house");
const model = path.join(dir, house ? "JoesHouse.bim" : "layers.bim");
const layers = process.argv.includes("--stress") ? 64 : 16;
console.log("Results:", dir);

// Offset opaque and translucent layers to exercise depth rejection, blending, and picking.
async function createFixture() {
  await IModelHost.startup({ cacheDir: path.join(dir, "cache") });
  try {
    const db = StandaloneDb.createEmpty(model, { rootSubject: { name: "Rendering experiments" } });
    try {
      db.channels.addAllowedChannel("shared");
      withEditTxn(db, "Create layered geometry", (txn) => {
        const def = IModel.dictionaryId;
        const opaque = SpatialCategory.insert(txn, def, "Solid", { color: ColorDef.from(40, 125, 210).tbgr });
        const glass = SpatialCategory.insert(txn, def, "Glass", { color: ColorDef.from(240, 140, 10).tbgr, transp: 0.55 });
        const models = [];
        const builder = new GeometryStreamBuilder();
        builder.appendGeometry(Sphere.createCenterRadius(Point3d.create(0, 0, 0.45), 0.43));
        // A solid shelf creates a known occluder. Build near layers first.
        const shelf = new GeometryStreamBuilder();
        shelf.appendGeometry(Box.createRange(Range3d.createXYZXYZ(-1, -1, 0, 25, 25, 0.35), true));
        for (let i = layers - 1; i >= 0; --i) {
          const z = 16 * i / layers;
          const id = PhysicalModel.insert(txn, IModel.rootSubjectId, `Layer ${i}`);
          models.push(id);
          if (z === 12)
            txn.insertElement({ classFullName: PhysicalObject.classFullName, model: id, category: opaque, code: Code.createEmpty(), placement: { origin: [0, 0, z], angles: {} }, geom: shelf.geometryStream });
          for (let x = 0; x < 24; ++x) {
            for (let y = 0; y < 24; ++y) {
              txn.insertElement({ classFullName: PhysicalObject.classFullName, model: id, category: i % 4 === 3 ? glass : opaque, code: Code.createEmpty(),
                placement: { origin: [x + 0.1 * (i % 3), y, z], angles: {} }, geom: builder.geometryStream });
            }
          }
        }
        const range = Range3d.createXYZXYZ(-1, -1, -1, 25, 25, 17);
        txn.updateProjectExtents(range);
        const style = DisplayStyle3d.insert(txn, def, "Style", { viewFlags: new ViewFlags({ renderMode: RenderMode.SmoothShade, transparency: true, visibleEdges: false }) });
        const selector = ModelSelector.insert(txn, def, "Layers", models);
        const categories = CategorySelector.insert(txn, def, "Categories", [opaque, glass]);
        const view = OrthographicViewDefinition.create(db, def, "Layers", selector, categories, style, range);
        db.views.setDefaultViewId(txn.insertElement({ ...view.toJSON(), classFullName: SpatialViewDefinition.classFullName }));
      });
    } finally { db.close(); }
  } finally { await IModelHost.shutdown(); }
}

if (house)
  fs.copyFileSync(path.join(cwd, "test-models/JoesHouse.bim"), model);
else
  await createFixture();
const child = spawn(electron, ["./lib/backend/DtaElectronMain.js", `--user-data-dir=${dir}/profile`, "--remote-debugging-port=0"], {
  cwd, env: { ...process.env, NODE_ENV: "production", IMJS_STANDALONE_FILENAME: model, IMJS_NO_DEV_TOOLS: "1", IMJS_NO_ELECTRON_AUTH: "1", IMJS_ENABLE_WEBMCP: "1", IMJS_DISABLE_INSTANCING: "1", IMJS_WINDOW_SIZE: "1280,900" },
  stdio: ["ignore", "pipe", "pipe"],
});
const output = fs.createWriteStream(path.join(dir, "electron.log"));
child.stdout.pipe(output, { end: false });
child.stderr.pipe(output, { end: false });
let client;
const stop = () => { client?.close(); child.kill(); };
const timer = setTimeout(() => { stop(); process.exit(1); }, 240000);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  const port = await Promise.race([
    new Promise((resolve) => child.stderr.on("data", (line) => {
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(line.toString());
      if (match) resolve(Number(match[1]));
    })),
    once(child, "exit").then(() => { throw new Error("DTA closed during startup"); }),
  ]);
  client = await connectCdp({ port, timeoutMs: 30000 });
  await client.waitForWebMcpTools(14, 30000);
  const tool = (name, args = {}) => client.callWebMcpTool(`dta_${name}`, args);
  const camera = { eye: [12, 10, 46], target: [12, 12, 8], up: [0, 1, 0], lensAngleDegrees: 49 };
  if (!house)
    await tool("set_camera", camera);
  const settle = async () => assert.equal((await tool("wait_for_scene", { timeoutMs: 30000 })).status, "completed");
  await settle();
  const report = { view: await tool("view_status"), trials: {}, picks: [] };
  const save = () => fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify(report, null, 2));
  const configure = (options) => tool("render_experiments", { action: "set", ...options });
  const status = () => tool("render_experiments");
  const capture = async (name) => {
    const result = await tool("capture_image", { waitForScene: false, omitCanvasDecorations: true });
    const png = Buffer.from(result.dataUrl.split(",")[1], "base64");
    fs.writeFileSync(path.join(dir, `${name}.png`), png);
    return png;
  };
  const measure = async (frames) => {
    const result = await tool("measure_frames", { frames, warmupFrames: 5, gpu: true });
    assert.equal(result.status, "completed");
    return result;
  };
  const base = await configure({});
  await measure(16);
  await settle();
  let reference;
  const passes = Object.entries({ depth: { depthPrepass: true }, queries: { occlusion: true }, combined: { depthPrepass: true, occlusion: true }, oit: { nativeOitClear: true } });
  if (process.argv.includes("--reverse"))
    passes.reverse();
  const steady = [["baseline", {}], ...passes, ["control", {}]];
  if (!house)
    steady.push(["budget", { tileBudgetMiB: layers }]);
  for (const [name, opts] of steady) {
    await configure(opts);
    await settle();
    await measure(12);
    const measurement = await measure(48);
    const counters = await status();
    const image = await capture(name);
    reference ??= image;
    const identical = image.equals(reference);
    report.trials[name] = { measurement, counters, identical, memory: await tool("gpu_memory") };
    save();
    console.log(name, { fps: measurement.fps, medianGpuMs: measurement.gpu?.Total?.p50, identical, ...counters });
  }
  await configure({});
  await settle();
  const motion = { orbit: {}, lod: { motionLod: true }, resolution: { motionResolution: true }, adaptive: { motionLod: true, motionResolution: true } };
  for (const [name, opts] of Object.entries(house ? {} : motion)) {
    await configure(opts);
    const run = await tool("run_benchmark", { workload: "camera_orbit", steps: 20, frames: 2 });
    assert.equal(run.status, "completed");
    await tool("set_camera", camera);
    await delay(400);
    await settle();
    const counters = await status();
    const identical = (await capture(name)).equals(reference);
    report.trials[name] = { run, counters, identical };
    save();
    console.log(name, run.metrics.fps, { identical, ...counters });
    assert.equal(counters.tileSizeModifier, base.tileSizeModifier);
    assert.equal(counters.dpr, base.dpr);
  }
  await configure({});
  for (let y = 1; y <= 3; y++) {
    for (let x = 1; x <= 5; x++) {
      const args = { x: x / 6, y: y / 4, coordinateSpace: "normalized" };
      const read = (asyncRead) => tool("pick_element", { ...args, asyncRead });
      const first = (x + y) % 2 === 0;
      const a = await read(first);
      const b = await read(!first);
      const { submitMs: syncMs, elapsedMs: syncElapsedMs, ...sync } = first ? b : a;
      const { submitMs, elapsedMs, ...data } = first ? a : b;
      assert.deepEqual(data, sync);
      report.picks.push({ ...args, hit: sync.hit, syncMs, syncElapsedMs, submitMs, elapsedMs });
    }
  }
  save();
  assert.ok(report.picks.some((p) => p.hit));
  console.log("Matched picks:", report.picks.length);
  if (!house) {
    assert.ok(report.trials.depth.counters.prepasses > 0);
    assert.ok(report.trials.queries.counters.resolved > 0);
    assert.ok(report.trials.oit.counters.oitClears > 0);
    assert.ok(report.trials.budget.counters.budgetLevel > 0);
    assert.ok(report.trials.lod.counters.maxLod > base.tileSizeModifier);
    assert.ok(report.trials.resolution.counters.minDpr < base.dpr);
  }
  for (const [name, trial] of Object.entries(report.trials))
    if (name !== "budget") assert.ok(trial.identical, `${name}: pixels changed`);
} finally {
  clearTimeout(timer);
  stop();
}
