/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { Logger } from "@itwin/core-bentley";
import { Cartographic } from "@itwin/core-common";
import { BlankConnection, IModelApp, RenderGraphic, SceneContext, SpatialTileTreeReferences, SpatialViewState, TileTreeReference } from "@itwin/core-frontend";
import { Range3d } from "@itwin/core-geometry";
import { expect } from "chai";
import sinon from "sinon";
import { CreateTilesetGraphicArgs, initializeFrontendTiles } from "../FrontendTiles.js";

const createDefaultSpatialTileTreeReferences = SpatialTileTreeReferences.create;

describe("FrontendTilesOptions.createTilesetGraphic", () => {
  const baseUrl = new URL("https://tiles.test/plant/?sig=abc");
  const tilesetUrl = "https://tiles.test/plant/tileset.json?sig=abc";
  // No BENTLEY_BatchedTileSet extension: tilesets in this format do not have one.
  const tileset = { asset: { version: "1.1" }, geometricError: 0, root: { boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] }, geometricError: 0 } };
  let iModel: BlankConnection;
  let fetchStub: sinon.SinonStub;

  before(async () => IModelApp.startup({ tileAdmin: { decodeImdlInWorker: false } }));
  after(async () => IModelApp.shutdown());

  beforeEach(() => {
    iModel = BlankConnection.create({
      name: "tileset-graphic",
      location: Cartographic.fromDegrees({ longitude: 0, latitude: 0, height: 0 }),
      extents: new Range3d(0, 0, 0, 1, 1, 1),
    });
    fetchStub = sinon.stub(window, "fetch").callsFake(async () => new Response(JSON.stringify(tileset), { headers: { "Content-Type": "application/json" } }));
  });

  afterEach(async () => {
    sinon.restore();
    SpatialTileTreeReferences.create = createDefaultSpatialTileTreeReferences;
    await iModel.close();
  });

  function createView(): SpatialViewState {
    return SpatialViewState.createBlank(iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
  }

  // Wait for the view's references to resolve from the placeholder that stands in while the tileset is obtained.
  async function waitForRefs(view: SpatialViewState): Promise<TileTreeReference[]> {
    for (let attempt = 0; attempt < 50; attempt++) {
      const refs = Array.from(view.iModelRefs.primary.tileTreeRefs);
      if (refs.every((ref) => ref.isLoadingComplete))
        return refs;

      await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
    }

    throw new Error("Tile tree references did not resolve");
  }

  it("requires computeSpatialTilesetBaseUrl", () => {
    const create = SpatialTileTreeReferences.create;
    expect(() => initializeFrontendTiles({ createTilesetGraphic: () => undefined })).to.throw();
    expect(SpatialTileTreeReferences.create).to.equal(create);
  });

  it("adds the supplied graphic for the tileset to the scene", async () => {
    const graphic = IModelApp.renderSystem.createGraphicList([]);
    const tilesetRange = new Range3d(1, 2, 3, 4, 5, 6);
    sinon.stub(graphic, "unionRange").callsFake((range: Range3d) => range.extendRange(tilesetRange));
    const createTilesetGraphic = sinon.stub<[CreateTilesetGraphicArgs], RenderGraphic>().returns(graphic);
    initializeFrontendTiles({ createTilesetGraphic, computeSpatialTilesetBaseUrl: async () => baseUrl });

    const view = createView();
    expect(Array.from(view.iModelRefs.primary.tileTreeRefs).every((ref) => ref.isLoadingComplete)).to.be.false;
    const refs = await waitForRefs(view);
    expect(refs.length).to.equal(1);

    const output: RenderGraphic[] = [];
    refs[0].addToScene({ outputGraphic: (g: RenderGraphic) => output.push(g) } as unknown as SceneContext);
    expect(output).to.deep.equal([graphic]);

    const fitRange = Range3d.createNull();
    refs[0].unionFitRange(fitRange);
    expect(fitRange.isAlmostEqual(tilesetRange)).to.be.true;

    expect(createTilesetGraphic.calledOnce).to.be.true;
    const args = createTilesetGraphic.firstCall.args[0];
    expect(args.url.toString()).to.equal(tilesetUrl);
    expect(args.json).to.deep.equal(tileset);
    expect(args.iModel).to.equal(iModel);

    // A second view of the same iModel shares the graphic; the tileset is not looked up again.
    const output2: RenderGraphic[] = [];
    (await waitForRefs(createView()))[0].addToScene({ outputGraphic: (g: RenderGraphic) => output2.push(g) } as unknown as SceneContext);
    expect(output2).to.deep.equal([graphic]);
    expect(createTilesetGraphic.calledOnce).to.be.true;
    expect(fetchStub.calledOnceWithExactly(tilesetUrl)).to.be.true;
  });

  it("falls back to default tiles if no graphic is supplied for the tileset", async () => {
    const logError = sinon.stub(Logger, "logError");
    initializeFrontendTiles({ createTilesetGraphic: () => undefined, computeSpatialTilesetBaseUrl: async () => baseUrl });

    const view = createView();
    const expected = Array.from(createDefaultSpatialTileTreeReferences(view.iModelRefs.primary)).length;
    expect((await waitForRefs(view)).length).to.equal(expected);
    expect(logError.calledOnce).to.be.true;
  });

  it("draws nothing for an iModel with no tileset if nopFallback is set", async () => {
    const createTilesetGraphic = sinon.spy();
    initializeFrontendTiles({ createTilesetGraphic, nopFallback: true, computeSpatialTilesetBaseUrl: async () => undefined });

    expect((await waitForRefs(createView())).length).to.equal(0);
    expect(createTilesetGraphic.called).to.be.false;
    expect(fetchStub.called).to.be.false;
  });
});
