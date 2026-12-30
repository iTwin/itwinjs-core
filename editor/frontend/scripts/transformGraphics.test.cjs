/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { BeEvent } = require("@itwin/core-bentley");
const { DisplayStyle3dSettings, PlanProjectionSettings } = require("@itwin/core-common");
const { IpcApp } = require("@itwin/core-frontend");
const { Transform } = require("@itwin/core-geometry");
const { TransformElementsToolBase, TransformGraphicsProvider } = require("../lib/cjs/TransformElementsTool");

for (const invalidate of [false, true]) {
  test(`retain partial previews across a selection change (commit during cancel: ${invalidate})`, async (t) => {
    const events = ["onCommit", "onChangesApplied", "onChangesDiscarded", "onElementsChanged", "onModelsChanged", "onModelGeometryChanged"];
    const txns = Object.fromEntries(events.map((name) => [name, new BeEvent()]));
    const props = Promise.withResolvers();
    const cancel = Promise.withResolvers();
    const iModel = { isBriefcaseConnection: () => true, isOpen: true, txns, elements: { getProps: () => props.promise } };
    const tool = Object.create(TransformElementsToolBase.prototype, {
      iModel: { value: iModel }, toolId: { value: "drag" },
      agenda: { value: { elements: ["0x1", "0x2", "0x3"], getElementIds() { return this.elements; } } },
    });
    const ipc = IpcApp.appFunctionIpc;
    t.after(() => { IpcApp.appFunctionIpc = ipc; });
    IpcApp.appFunctionIpc = { cancelElementGraphicsRequests: () => cancel.promise };
    await tool.createAgendaGraphics(false);
    const provider = tool._graphicsProvider;
    const owner = { disposeGraphic: t.mock.fn() };
    provider.data.push({ id: "0x1", graphic: owner });
    provider.pending.set("0x2", "drag-0-0x2");
    const request = t.mock.method(provider, "createGraphics", () => {});
    const late = t.mock.method(provider, "loadGraphic", () => assert.fail("obsolete property response"));
    tool.agenda.elements = ["0x1", "0x3", "0x4"];
    const swap = tool.createAgendaGraphics(true);
    assert.equal(provider.data[0]?.graphic, owner);
    assert.equal(request.mock.callCount(), 0);
    props.resolve([{ id: "0x2" }]);
    if (invalidate)
      txns.onCommit.raiseEvent();
    cancel.resolve();
    await swap;
    assert.equal(late.mock.callCount(), 0);
    assert.deepEqual(request.mock.calls.map((call) => call.arguments[0]), [invalidate ? tool.agenda.elements : ["0x3", "0x4"]]);
    assert.equal(owner.disposeGraphic.mock.callCount(), invalidate ? 1 : 0);
    await tool.clearAgendaGraphics();
    assert.equal(owner.disposeGraphic.mock.callCount(), 1);
    assert.equal(txns.onCommit.numberOfListeners, 0);
  });
}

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
