/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { Cartographic } from "@itwin/core-common";
import {
  BlankConnection, CategorySelectorState, DisplayStyle3dState, IModelApp, IModelConnection, ModelSelectorState, OffScreenViewport, SpatialTileTreeReferences, SpatialViewState, TileTreeReference, ViewRect,
} from "@itwin/core-frontend";
import { Range3d } from "@itwin/core-geometry";
import { expect } from "chai";
import sinon from "sinon";
import { BatchedTileTree } from "../BatchedTileTree.js";
import { BatchedTileTreeReference } from "../BatchedTileTreeReference.js";
import { initializeFrontendTiles } from "../FrontendTiles.js";

const createDefaultSpatialTileTreeReferences = SpatialTileTreeReferences.create;

function createTileset(modelId: string): object {
  return {
    asset: { version: "1.0" },
    geometricError: 0,
    root: {
      boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
      geometricError: 0,
    },
    extensions: {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      BENTLEY_BatchedTileSet: {
        models: {
          [modelId]: {
            extents: {
              low: { x: 0, y: 0, z: 0 },
              high: { x: 1, y: 1, z: 1 },
            },
          },
        },
      },
    },
  };
}

async function getBatchedReferences(refs: Iterable<TileTreeReference>, count: number): Promise<BatchedTileTreeReference[]> {
  let actual: BatchedTileTreeReference[] = [];
  for (let attempt = 0; attempt < 50; attempt++) {
    actual = Array.from(refs).filter((ref): ref is BatchedTileTreeReference => ref instanceof BatchedTileTreeReference);
    if (actual.length === count)
      return actual;

    await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
  }

  expect(actual).to.have.lengthOf(count);
  return actual;
}

describe("Batched schedule scripts", () => {
  before(async () => IModelApp.startup({ tileAdmin: { decodeImdlInWorker: false } }));
  after(async () => IModelApp.shutdown());

  it("applies the script to the primary batched tree but not linked iModels", async () => {
    const primaryIModel = BlankConnection.create({
      name: "primary",
      location: Cartographic.fromDegrees({ longitude: 0, latitude: 0, height: 0 }),
      extents: new Range3d(0, 0, 0, 1, 1, 1),
    });
    const linkedIModel = BlankConnection.create({
      name: "linked",
      location: Cartographic.fromDegrees({ longitude: 0, latitude: 0, height: 0 }),
      extents: new Range3d(0, 0, 0, 1, 1, 1),
    });
    const primaryUrl = new URL("https://tiles.test/scheduled/");
    const linkedUrl = new URL("https://tiles.test/static/");
    const tilesets = new Map([
      [`${primaryUrl}tileset.json`, createTileset("0x1")],
      [`${linkedUrl}tileset.json`, createTileset("0x2")],
    ]);

    sinon.stub(window, "fetch").callsFake(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.href;
      const tileset = tilesets.get(url);
      if (!tileset)
        throw new Error(`Unexpected tileset request: ${url}`);

      return new Response(JSON.stringify(tileset), { headers: { "Content-Type": "application/json" } });
    });

    let view: SpatialViewState | undefined;
    let linkedRef: ReturnType<SpatialViewState["iModelRefs"]["link"]> | undefined;
    try {
      SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
      initializeFrontendTiles({
        computeSpatialTilesetBaseUrl: async (iModel: IModelConnection) => {
          if (iModel === primaryIModel)
            return primaryUrl;
          if (iModel === linkedIModel)
            return linkedUrl;
          throw new Error("Unexpected iModel");
        },
      });

      const emptyProps = {} as any;
      const displayStyle = new DisplayStyle3dState(emptyProps, primaryIModel);
      displayStyle.settings.scheduleScriptProps = [{
        modelId: "0x1",
        elementTimelines: [{
          batchId: 1,
          elementIds: [],
          transformTimeline: [
            { time: 0, value: { transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] } },
            { time: 10, value: { transform: [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0]] } },
          ],
        }],
      }];
      const script = displayStyle.scheduleScript;
      expect(script?.requiresBatching).to.equal(true);
      expect(script?.getTransform("0x1", 1, 0)?.origin.x).to.equal(0);
      expect(script?.getTransform("0x1", 1, 10)?.origin.x).to.equal(10);

      view = new SpatialViewState(
        emptyProps,
        primaryIModel,
        new CategorySelectorState(emptyProps, primaryIModel),
        displayStyle,
        new ModelSelectorState(emptyProps, primaryIModel),
      );
      view.setOrigin({ x: 0, y: 0, z: 0 });
      view.setExtents({ x: 1, y: 1, z: 1 });
      linkedRef = view.iModelRefs.link({ iModel: linkedIModel });

      const [primaryRefs, linkedRefs] = await Promise.all([
        getBatchedReferences(view.iModelRefs.primary.tileTreeRefs, 2),
        getBatchedReferences(linkedRef.tileTreeRefs, 1),
      ]);
      const [primaryTree, linkedTree] = await Promise.all([
        primaryRefs[0].treeOwner.loadTree(),
        linkedRefs[0].treeOwner.loadTree(),
      ]);

      expect(primaryTree).to.be.instanceOf(BatchedTileTree);
      expect(linkedTree).to.be.instanceOf(BatchedTileTree);
      expect((primaryTree as BatchedTileTree).scheduleScript).to.equal(script);
      expect((linkedTree as BatchedTileTree).scheduleScript).to.be.undefined;

      const getPrimaryTransforms = () => primaryRefs.map((ref) => ref.getLocation()?.origin.x);
      expect(getPrimaryTransforms()).to.deep.equal([0, 0]);

      displayStyle.settings.timePoint = 10;
      expect(getPrimaryTransforms()).to.deep.equal([0, 10]);
      expect(linkedRefs[0].getLocation()?.origin.x).to.equal(0);

      // Replacing the script after the references have loaded must rebuild the groups and animated references.
      displayStyle.settings.scheduleScriptProps = [{
        modelId: "0x1",
        elementTimelines: [{
          batchId: 1,
          elementIds: [],
          transformTimeline: [
            { time: 0, value: { transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] } },
            { time: 10, value: { transform: [[1, 0, 0, 20], [0, 1, 0, 0], [0, 0, 1, 0]] } },
          ],
        }],
      }];
      const replacedScript = displayStyle.scheduleScript;
      expect(replacedScript?.requiresBatching).to.equal(true);
      expect(replacedScript).not.to.equal(script);

      const replacedRefs = await getBatchedReferences(view.iModelRefs.primary.tileTreeRefs, 2);
      const replacedTree = await replacedRefs[0].treeOwner.loadTree();
      expect((replacedTree as BatchedTileTree).scheduleScript).to.equal(replacedScript);
      expect(replacedRefs.map((ref) => ref.getLocation()?.origin.x)).to.deep.equal([0, 20]);

      // Clearing the script after the references have loaded must drop the animated references.
      displayStyle.settings.scheduleScriptProps = undefined;
      const clearedRefs = await getBatchedReferences(view.iModelRefs.primary.tileTreeRefs, 1);
      const clearedTree = await clearedRefs[0].treeOwner.loadTree();
      expect((clearedTree as BatchedTileTree).scheduleScript).to.be.undefined;
      expect(clearedRefs[0].getLocation()?.origin.x).to.equal(0);
    } finally {
      sinon.restore();
      SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
      if (view && linkedRef)
        view.iModelRefs.unlink(linkedRef);
      primaryIModel.closeSync();
      linkedIModel.closeSync();
    }
  });

  it("applies a script loaded after a view is created on a connection whose tileset is already cached", async () => {
    const iModel = BlankConnection.create({
      name: "warm",
      location: Cartographic.fromDegrees({ longitude: 0, latitude: 0, height: 0 }),
      extents: new Range3d(0, 0, 0, 1, 1, 1),
    });
    const baseUrl = new URL("https://tiles.test/warm/");
    sinon.stub(window, "fetch").callsFake(async () => new Response(JSON.stringify(createTileset("0x1")), { headers: { "Content-Type": "application/json" } }));

    try {
      SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
      initializeFrontendTiles({ computeSpatialTilesetBaseUrl: async () => baseUrl });

      const emptyProps = {} as any;
      const createView = () => new SpatialViewState(
        emptyProps,
        iModel,
        new CategorySelectorState(emptyProps, iModel),
        new DisplayStyle3dState(emptyProps, iModel),
        new ModelSelectorState(emptyProps, iModel),
      );

      // Warm the connection's tileset spec so that subsequent views create their batched references synchronously.
      await getBatchedReferences(createView().iModelRefs.primary.tileTreeRefs, 1);

      // Mimic reopening a saved view: its references exist before ViewState.load supplies the saved schedule script.
      const view = createView();
      await getBatchedReferences(view.iModelRefs.primary.tileTreeRefs, 1);
      view.displayStyle.settings.scheduleScriptProps = [{
        modelId: "0x1",
        elementTimelines: [{
          batchId: 1,
          elementIds: [],
          transformTimeline: [
            { time: 0, value: { transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] } },
            { time: 10, value: { transform: [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0]] } },
          ],
        }],
      }];
      const script = view.displayStyle.scheduleScript;
      expect(script?.requiresBatching).to.equal(true);

      const refs = await getBatchedReferences(view.iModelRefs.primary.tileTreeRefs, 2);
      const tree = await refs[0].treeOwner.loadTree();
      expect((tree as BatchedTileTree).scheduleScript).to.equal(script);
    } finally {
      sinon.restore();
      SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
      iModel.closeSync();
    }
  });

  it("applies the script of a display style replaced while the view was detached, when the tileset is already cached", async () => {
    const iModel = BlankConnection.create({
      name: "warm",
      location: Cartographic.fromDegrees({ longitude: 0, latitude: 0, height: 0 }),
      extents: new Range3d(0, 0, 0, 1, 1, 1),
    });
    sinon.stub(window, "fetch").callsFake(async () => new Response(JSON.stringify(createTileset("0x1")), { headers: { "Content-Type": "application/json" } }));

    try {
      SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
      initializeFrontendTiles({ computeSpatialTilesetBaseUrl: async () => new URL("https://tiles.test/warm/") });
      const createBlank = () => SpatialViewState.createBlank(iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });

      // Warm the connection's tileset spec so that the next view creates its batched references synchronously.
      await getBatchedReferences(createBlank().iModelRefs.primary.tileTreeRefs, 1);
      const view = createBlank();

      // The view raises no onDisplayStyleChanged event while detached.
      const style = new DisplayStyle3dState({} as any, iModel);
      style.settings.scheduleScriptProps = [{
        modelId: "0x1",
        elementTimelines: [{
          batchId: 1,
          elementIds: [],
          transformTimeline: [
            { time: 0, value: { transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] } },
            { time: 10, value: { transform: [[1, 0, 0, 10], [0, 1, 0, 0], [0, 0, 1, 0]] } },
          ],
        }],
      }];
      view.displayStyle = style;

      using viewport = OffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, 32, 32) });
      expect(viewport.view).to.equal(view);
      const refs = await getBatchedReferences(view.iModelRefs.primary.tileTreeRefs, 2);
      const tree = await refs[0].treeOwner.loadTree();
      expect((tree as BatchedTileTree).scheduleScript).to.equal(style.scheduleScript);
    } finally {
      sinon.restore();
      SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
      iModel.closeSync();
    }
  });
});
