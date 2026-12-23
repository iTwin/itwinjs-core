/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Cartographic, GeometryClass } from "@itwin/core-common";
import { BlankConnection, IModelApp, Pixel, ScreenViewport, SpatialViewState, StandardViewId, ViewRect } from "@itwin/core-frontend";
import { Point3d, Range3d } from "@itwin/core-geometry";
import { Cartesian2, Cartesian3 } from "@cesium/core";
import { CesiumPickRegionHit, CesiumScene, getCesiumSceneForCanvas, getEcefLocation } from "../CesiumScene.js";
import { createCesiumRenderSystem } from "../System.js";
import { createCesiumViewManager } from "../ViewManager.js";

describe("Reading pixels from a viewport rendered by Cesium", () => {
  let iModel: BlankConnection;
  let div: HTMLDivElement;
  let vp: ScreenViewport;
  let scene: CesiumScene;
  const tileset = {};

  beforeAll(async () => {
    await IModelApp.startup({ renderSys: createCesiumRenderSystem(), viewManager: createCesiumViewManager() });
    iModel = BlankConnection.create({
      name: "cesium-read-pixels-test",
      location: Cartographic.fromDegrees({ longitude: -75.686694, latitude: 40.065757, height: 0 }),
      extents: new Range3d(-100, -100, -100, 100, 100, 100),
    });
  });

  afterAll(async () => {
    await iModel.close();
    await IModelApp.shutdown();
  });

  afterEach(() => {
    vp[Symbol.dispose]();
    document.body.removeChild(div);
    vi.restoreAllMocks();
  });

  function openViewport(cameraOn: boolean): void {
    div = document.createElement("div");
    div.style.position = "relative";
    div.style.width = "200px";
    div.style.height = "100px";
    document.body.appendChild(div);

    const view = SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100));
    view.setStandardRotation(StandardViewId.Iso);
    vp = ScreenViewport.create(div, view);
    if (cameraOn)
      vp.turnCameraOn();

    vp.renderFrame();
    scene = getCesiumSceneForCanvas(vp.canvas)!;
    vi.spyOn(scene, "getTilesetSpec").mockImplementation((primitive) => primitive === tileset ? { url: "", iModel } : undefined);
  }

  function makeFeature(element: bigint) {
    return { primitive: tileset, getProperty: (name: string) => ({ element, model: BigInt(0x1c), subcategory: BigInt(0x49), geometryClass: "Primary" } as Record<string, unknown>)[name] };
  }

  /** A hit at `pixel`, at the depth of `world`. Returns it and the point on the pixel's ray at that depth. */
  function makeHit(object: unknown, pixel: { x: number, y: number }, world: Point3d, isEdge = false) {
    const onRay = vp.viewToWorld({ x: pixel.x + 0.5, y: pixel.y + 0.5, z: vp.worldToView(world).z });
    const ecef = getEcefLocation(iModel).getTransform().multiplyPoint3d(onRay);
    const hit: CesiumPickRegionHit = { object, isEdge, windowPosition: new Cartesian2(pixel.x + 0.5, pixel.y + 0.5), position: new Cartesian3(ecef.x, ecef.y, ecef.z) };
    return { hit, onRay };
  }

  /** Have the scene report `hits`, leaving out those whose object is excluded. */
  function drawHits(hits: CesiumPickRegionHit[]) {
    return vi.spyOn(scene, "pickRegion").mockImplementation((_point, _width, _height, exclude = []) => hits.filter((hit) => !exclude.includes(hit.object as object)));
  }

  function readPixels(center: { x: number, y: number }, radius: number, excludedElements?: Array<[string, typeof vp.iModelRefs.primary]>) {
    const hits: Array<{ x: number, y: number, data: Pixel.Data, world?: Point3d }> = [];
    let received = false;
    vp.readPixels({
      rect: new ViewRect(center.x - radius, center.y - radius, center.x + radius + 1, center.y + radius + 1),
      excludedElements,
      receiver: (pixels) => {
        received = undefined !== pixels;
        for (let x = center.x - radius; pixels && x <= center.x + radius; x++) {
          for (let y = center.y - radius; y <= center.y + radius; y++) {
            const data = pixels.getPixel(x, y);
            if (data.feature)
              hits.push({ x, y, data, world: vp.getPixelDataWorldPoint({ pixels, x, y }) });
          }
        }
      },
    });

    return { received, hits };
  }

  for (const cameraOn of [false, true]) {
    it(`reports each element and where it was drawn in ${cameraOn ? "a perspective" : "an orthographic"} view from one read`, () => {
      openViewport(cameraOn);
      const near = makeHit(makeFeature(BigInt(0x123)), { x: 120, y: 40 }, new Point3d(10, 20, 5));
      const far = makeHit(makeFeature(BigInt(0x456)), { x: 115, y: 44 }, new Point3d(-10, 0, -5), true);
      const pickRegion = drawHits([near.hit, far.hit]);

      const { received, hits } = readPixels({ x: 117, y: 42 }, 7);
      expect(received).toBe(true);
      expect(pickRegion).toHaveBeenCalledTimes(1);
      expect(pickRegion).toHaveBeenCalledWith({ x: 117, y: 42 }, 15, 15, []);
      expect(hits.map((hit) => [hit.x, hit.y, hit.data.elementId, hit.data.type])).toEqual([
        [115, 44, "0x456", Pixel.GeometryType.Edge],
        [120, 40, "0x123", Pixel.GeometryType.Surface],
      ]);

      const data = hits[1].data;
      expect(data.modelId).toBe("0x1c");
      expect(data.subCategoryId).toBe("0x49");
      expect(data.geometryClass).toBe(GeometryClass.Primary);
      expect(data.feature!.iModelRef).toBe(vp.iModelRefs.primary);

      // Viewport converts each pixel's distance back to the point that was drawn.
      expect(hits[1].world!.distance(near.onRay)).toBeLessThan(1e-5);
      expect(hits[0].world!.distance(far.onRay)).toBeLessThan(1e-5);
    });
  }

  it("reports nothing where nothing was drawn, or only something that is not an iModel's element", () => {
    openViewport(false);
    drawHits([]);
    expect(readPixels({ x: 60, y: 60 }, 7)).toEqual({ received: true, hits: [] });

    drawHits([makeHit({ primitive: {}, id: "a decoration" }, { x: 60, y: 60 }, Point3d.createZero()).hit]);
    expect(readPixels({ x: 60, y: 60 }, 7)).toEqual({ received: true, hits: [] });
  });

  it("reads again without excluded elements to report what is behind them", () => {
    openViewport(false);
    const front = makeFeature(BigInt(0x123));
    const behind = makeFeature(BigInt(0x456));
    const pickRegion = drawHits([makeHit(front, { x: 120, y: 40 }, new Point3d(0, 0, 10)).hit, makeHit(behind, { x: 121, y: 40 }, Point3d.createZero()).hit]);

    expect(readPixels({ x: 120, y: 40 }, 3).hits.length).toBe(2);
    expect(pickRegion).toHaveBeenCalledTimes(1);

    pickRegion.mockClear();
    const { hits } = readPixels({ x: 120, y: 40 }, 3, [["0x123", vp.iModelRefs.primary]]);
    expect(hits.map((hit) => hit.data.elementId)).toEqual(["0x456"]);
    expect(pickRegion).toHaveBeenCalledTimes(2);
    expect(pickRegion.mock.calls[1][3]).toEqual([front]);
  });

  it("reports an unknown depth when Cesium supplies no position", () => {
    openViewport(false);
    const { hit } = makeHit(makeFeature(BigInt(0x123)), { x: 120, y: 40 }, Point3d.createZero());
    hit.position = undefined;
    drawHits([hit]);
    const { hits } = readPixels({ x: 120, y: 40 }, 3);
    expect(hits[0].data.distanceFraction).toBe(-1);
    expect(hits[0].world).toBeUndefined();
  });

  it("reports failure when Cesium can't read a region", () => {
    openViewport(false);
    vi.spyOn(scene, "pickRegion").mockReturnValue(undefined);
    expect(readPixels({ x: 120, y: 40 }, 3).received).toBe(false);
  });
});