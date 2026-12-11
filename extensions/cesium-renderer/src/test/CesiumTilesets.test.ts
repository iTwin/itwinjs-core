/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Logger } from "@itwin/core-bentley";
import { Cartographic } from "@itwin/core-common";
import { BlankConnection, IModelApp, IModelConnection, RenderSystem, Scene, ScreenViewport, SpatialViewState } from "@itwin/core-frontend";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { Cesium3DTileset } from "@cesium/engine";
import { CesiumScene, getCesiumSceneForCanvas } from "../CesiumScene.js";
import { CesiumTilesetGraphic, CesiumTilesetSpec, computeTilesetRange } from "../CesiumTilesetGraphic.js";
import { createCesiumRenderSystem, createCesiumTilesetGraphic } from "../System.js";
import { createCesiumViewManager } from "../ViewManager.js";

const unitBox = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];

function makeTilesetJson(transform?: number[]) {
  return { asset: { version: "1.1" }, geometricError: 0, root: { boundingVolume: { box: unitBox }, geometricError: 0, transform } };
}

function makeSpec(): CesiumTilesetSpec {
  return { url: `data:application/json;base64,${btoa(JSON.stringify(makeTilesetJson()))}` };
}

/** 3D Tiles stores matrices in column-major order. */
function toColumnMajor(tf: Transform): number[] {
  const m = tf.matrix;
  const o = tf.origin;
  return [m.at(0, 0), m.at(1, 0), m.at(2, 0), 0, m.at(0, 1), m.at(1, 1), m.at(2, 1), 0, m.at(0, 2), m.at(1, 2), m.at(2, 2), 0, o.x, o.y, o.z, 1];
}

describe("Cesium tilesets", () => {
  let iModel: BlankConnection;
  const divs: HTMLDivElement[] = [];
  const viewports: ScreenViewport[] = [];

  beforeAll(async () => {
    await IModelApp.startup({ renderSys: createCesiumRenderSystem(), viewManager: createCesiumViewManager() });
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  afterEach(async () => {
    viewports.splice(0).forEach((vp) => vp[Symbol.dispose]());
    divs.splice(0).forEach((div) => document.body.removeChild(div));
    await iModel?.close();
    vi.restoreAllMocks();
  });

  function openIModel(): BlankConnection {
    return iModel = BlankConnection.create({
      name: "cesium-tilesets-test",
      location: Cartographic.fromDegrees({ longitude: -75.686694, latitude: 40.065757, height: 0 }),
      extents: new Range3d(-100, -100, -100, 100, 100, 100),
    });
  }

  function openViewport(): { vp: ScreenViewport, scene: CesiumScene } {
    const div = document.createElement("div");
    div.style.position = "relative";
    div.style.width = "64px";
    div.style.height = "32px";
    document.body.appendChild(div);
    divs.push(div);

    const vp = ScreenViewport.create(div, SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100)));
    viewports.push(vp);
    return { vp, scene: getCesiumSceneForCanvas(vp.canvas)! };
  }

  describe("CesiumScene.changeTilesets", () => {
    it("loads tilesets that enter the scene and destroys those that leave", async () => {
      openIModel();
      const { scene } = openViewport();
      const addTileset = vi.spyOn(scene, "addTileset");
      const spec = makeSpec();

      scene.changeTilesets([spec]);
      scene.changeTilesets([spec]);
      await vi.waitFor(() => expect(addTileset).toHaveBeenCalledOnce());
      const tileset = addTileset.mock.calls[0][0];
      expect(tileset).toBeInstanceOf(Cesium3DTileset);

      scene.changeTilesets([spec, makeSpec()]);
      await vi.waitFor(() => expect(addTileset).toHaveBeenCalledTimes(2));
      expect(tileset.isDestroyed()).toBe(false);

      scene.changeTilesets([]);
      expect(tileset.isDestroyed()).toBe(true);
      expect(addTileset.mock.calls[1][0].isDestroyed()).toBe(true);
    });

    it("discards a tileset that leaves the scene while loading", async () => {
      openIModel();
      const { scene } = openViewport();
      const addTileset = vi.spyOn(scene, "addTileset");
      const fromUrl = vi.spyOn(Cesium3DTileset, "fromUrl");

      scene.changeTilesets([makeSpec()]);
      scene.changeTilesets([]);
      const tileset = await fromUrl.mock.results[0].value as Cesium3DTileset;
      await vi.waitFor(() => expect(tileset.isDestroyed()).toBe(true));
      expect(addTileset).not.toHaveBeenCalled();
    });

    it("reports a tileset that fails to load, once", async () => {
      openIModel();
      const { scene } = openViewport();
      const logError = vi.spyOn(Logger, "logError").mockImplementation(() => { });
      const fromUrl = vi.spyOn(Cesium3DTileset, "fromUrl").mockRejectedValue(new Error("no such tileset"));
      const spec = makeSpec();

      scene.changeTilesets([spec]);
      await vi.waitFor(() => expect(logError).toHaveBeenCalledOnce());
      scene.changeTilesets([spec]);
      expect(fromUrl).toHaveBeenCalledOnce();
    });
  });

  it("changeScene draws the tilesets whose placeholder graphics are in the scene", () => {
    openIModel();
    const { vp, scene } = openViewport();
    const changeTilesets = vi.spyOn(scene, "changeTilesets").mockImplementation(() => { });
    const background = new CesiumTilesetGraphic(makeSpec());
    const foreground = new CesiumTilesetGraphic(makeSpec());

    const frontendScene = new Scene();
    frontendScene.background.push(background);
    frontendScene.foreground.push(IModelApp.renderSystem.createGraphicList([]), foreground);
    vp.target.changeScene(frontendScene);
    expect(changeTilesets).toHaveBeenLastCalledWith([background.spec, foreground.spec]);

    vp.target.changeScene(new Scene());
    expect(changeTilesets).toHaveBeenLastCalledWith([]);
  });

  describe("computeTilesetRange", () => {
    const projectExtents = new Range3d(-1000, -1000, -1000, 1000, 1000, 1000);
    const toEcef = Transform.createTranslationXYZ(4e6, 1e6, 4.5e6);
    const makeIModel = (extents = projectExtents) => ({ ecefLocation: { getTransform: () => toEcef }, projectExtents: extents }) as unknown as IModelConnection;

    it("converts the root tile's box to spatial coordinates", () => {
      const rootToEcef = toEcef.multiplyTransformTransform(Transform.createTranslationXYZ(10, 20, 30));
      const range = computeTilesetRange(makeTilesetJson(toColumnMajor(rootToEcef)), makeIModel());
      expect(range.isAlmostEqual(new Range3d(9, 19, 29, 11, 21, 31))).toBe(true);
    });

    it("converts the root tile's sphere to spatial coordinates", () => {
      const json = { root: { boundingVolume: { sphere: [4e6, 1e6, 4.5e6, 5] } } };
      expect(computeTilesetRange(json, makeIModel()).isAlmostEqual(new Range3d(-5, -5, -5, 5, 5, 5))).toBe(true);
    });

    it("limits the range to project extents that overlap it", () => {
      const json = makeTilesetJson(toColumnMajor(toEcef));
      expect(computeTilesetRange(json, makeIModel(new Range3d(-0.5, -0.5, -0.5, 100, 100, 100))).isAlmostEqual(new Range3d(-0.5, -0.5, -0.5, 1, 1, 1))).toBe(true);
      expect(computeTilesetRange(json, makeIModel(new Range3d(50, 50, 50, 100, 100, 100))).isAlmostEqual(new Range3d(-1, -1, -1, 1, 1, 1))).toBe(true);
    });

    it("is null if the root tile has no usable volume", () => {
      expect(computeTilesetRange({}, makeIModel()).isNull).toBe(true);
      expect(computeTilesetRange({ root: { boundingVolume: {} } }, makeIModel()).isNull).toBe(true);
    });
  });

  describe("createCesiumTilesetGraphic", () => {
    const url = new URL("https://example.invalid/tiles/tileset.json?sig=abc");

    it("supplies a placeholder with the tileset's URL and range", () => {
      openIModel();
      const rootToEcef = iModel.ecefLocation!.getTransform().multiplyTransformTransform(Transform.createTranslationXYZ(10, 20, 30));
      const graphic = createCesiumTilesetGraphic({ url, json: makeTilesetJson(toColumnMajor(rootToEcef)), iModel });

      expect(graphic).toBeInstanceOf(CesiumTilesetGraphic);
      expect((graphic as CesiumTilesetGraphic).spec.url).toBe(url.toString());
      const range = Range3d.createNull();
      graphic!.unionRange(range);
      expect(range.isAlmostEqual(new Range3d(9, 19, 29, 11, 21, 31))).toBe(true);
    });

    it("rejects a tileset that is not 3D Tiles", () => {
      openIModel();
      const logError = vi.spyOn(Logger, "logError").mockImplementation(() => { });
      expect(createCesiumTilesetGraphic({ url, json: { ...makeTilesetJson(), asset: { version: "00250000" } }, iModel })).toBeUndefined();
      expect(createCesiumTilesetGraphic({ url, json: null, iModel })).toBeUndefined();
      expect(logError).toHaveBeenCalledTimes(2);
    });

    it("requires the Cesium render system", () => {
      openIModel();
      const logError = vi.spyOn(Logger, "logError").mockImplementation(() => { });
      vi.spyOn(IModelApp, "renderSystem", "get").mockReturnValue({} as RenderSystem);
      expect(createCesiumTilesetGraphic({ url, json: makeTilesetJson(), iModel })).toBeUndefined();
      expect(logError).toHaveBeenCalledOnce();
    });
  });
});
