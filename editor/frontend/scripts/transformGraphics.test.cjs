/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { DisplayStyle3dSettings, PlanProjectionSettings } = require("@itwin/core-common");
const { IpcApp } = require("@itwin/core-frontend");
const { Transform } = require("@itwin/core-geometry");
const { TransformGraphicsProvider } = require("../lib/cjs/TransformElementsTool");

test("cleanup cancels outstanding preview IDs once", async (t) => {
  const cancel = t.mock.fn(async () => {});
  const ipc = IpcApp.appFunctionIpc;
  t.after(() => { IpcApp.appFunctionIpc = ipc; });
  IpcApp.appFunctionIpc = { cancelElementGraphicsRequests: cancel };
  const provider = new TransformGraphicsProvider({ key: "model" }, "drag");
  provider.pending.set("0x1", "drag-0-0x1").set("0x2", "drag-0-0x2");
  await provider.cleanupGraphics();
  await provider.cleanupGraphics();
  assert.deepEqual(cancel.mock.calls.map((call) => call.arguments), [["model", ["drag-0-0x1", "drag-0-0x2"]]]);
});

test("transform previews preserve branch order and refresh overlay settings each frame", () => {
  const settings = new DisplayStyle3dSettings({});
  const view = { is3d: () => true, displayStyle: { settings } };
  const provider = new TransformGraphicsProvider({}, "drag");
  const ids = ["0x1", "0x1", undefined, "0x2", "0x1", "0"];
  provider.data.push(...ids.map((modelId, i) => ({ modelId, graphic: { i } })));
  const transform = Transform.createIdentity();
  const draw = () => {
    const output = [];
    provider.addGraphics(transform, {
      viewport: { view },
      createBranch(branch, placement) {
        assert.equal(placement, transform);
        return branch.entries.map((entry) => entry.i);
      },
      addGraphic: (entries) => output.push(["normal", ...entries]),
      addOverlay: (entries) => output.push(["overlay", ...entries]),
    });
    return output;
  };
  const normal = [["normal", 0, 1, 2, 3, 4, 5]];
  assert.deepEqual(draw(), normal);
  const overlay = PlanProjectionSettings.fromJSON({ overlay: true });
  settings.setPlanProjectionSettings("0x1", overlay);
  settings.setPlanProjectionSettings("0", overlay);
  assert.deepEqual(draw(), [["overlay", 0, 1, 4], ["normal", 2, 3, 5]]);
  settings.setPlanProjectionSettings("0x1", undefined);
  settings.setPlanProjectionSettings("0x2", overlay);
  assert.deepEqual(draw(), [["overlay", 3], ["normal", 0, 1, 2, 4, 5]]);
  view.is3d = () => false;
  assert.deepEqual(draw(), normal);
});
