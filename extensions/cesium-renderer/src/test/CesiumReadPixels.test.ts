/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Cartographic, GeometryClass } from "@itwin/core-common";
import { BlankConnection, IModelApp, Pixel, ScreenViewport, SpatialViewState, StandardViewId, ViewRect } from "@itwin/core-frontend";
import { Point3d, Range3d } from "@itwin/core-geometry";
import { Cartesian3 } from "@cesium/core";
import { CesiumScene, getCesiumSceneForCanvas, getEcefLocation } from "../CesiumScene.js";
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

  /** Have the scene report a tileset feature drawn at one pixel, at the depth of `world`. Returns where that puts it. */
  function drawFeature(pixel: { x: number, y: number }, world: Point3d, element = BigInt(0x123)) {
    const feature = { show: true, primitive: tileset, getProperty: (name: string) => ({ element, model: BigInt(0x1c), subcategory: BigInt(0x49), geometryClass: "Primary" } as Record<string, unknown>)[name] };
    vi.spyOn(scene, "pick").mockImplementation((point, width = 1, height = 1) => {
      const inRange = Math.abs(Math.floor(point.x) - pixel.x) <= (width - 1) / 2 && Math.abs(Math.floor(point.y) - pixel.y) <= (height - 1) / 2;
      return inRange && feature.show ? feature : undefined;
    });

    const onRay = vp.viewToWorld({ x: pixel.x + 0.5, y: pixel.y + 0.5, z: vp.worldToView(world).z });
    const ecef = getEcefLocation(iModel).getTransform().multiplyPoint3d(onRay);
    const pickPosition = vi.spyOn(scene, "pickPosition").mockReturnValue(new Cartesian3(ecef.x, ecef.y, ecef.z));
    return { feature, onRay, pickPosition };
  }

  function readPixels(center: { x: number, y: number }, radius: number, excludedElements?: Array<[string, typeof vp.iModelRefs.primary]>) {
    const hits: Array<{ x: number, y: number, data: Pixel.Data, world?: Point3d }> = [];
    let received = false;
    vp.readPixels({
      rect: new ViewRect(center.x - radius, center.y - radius, center.x + radius, center.y + radius),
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
    it(`reports the element and where it was drawn in ${cameraOn ? "a perspective" : "an orthographic"} view`, () => {
      openViewport(cameraOn);
      const { onRay, pickPosition } = drawFeature({ x: 120, y: 40 }, new Point3d(10, 20, 5));

      // The feature is 3 pixels right and 2 up from the center of the area read.
      const { received, hits } = readPixels({ x: 117, y: 42 }, 7);
      expect(received).toBe(true);
      expect(hits.length).toBe(1);
      expect(hits[0].x).toBe(120);
      expect(hits[0].y).toBe(40);
      expect(pickPosition).toHaveBeenCalledWith({ x: 120, y: 40, value: expect.anything() });

      const data = hits[0].data;
      expect(data.elementId).toBe("0x123");
      expect(data.modelId).toBe("0x1c");
      expect(data.subCategoryId).toBe("0x49");
      expect(data.geometryClass).toBe(GeometryClass.Primary);
      expect(data.feature!.iModelRef).toBe(vp.iModelRefs.primary);
      expect(data.type).toBe(Pixel.GeometryType.Surface);

      // Viewport converts the pixel's distance back to the point that was drawn.
      expect(hits[0].world!.distance(onRay)).toBeLessThan(1e-5);
    });
  }

  it("reports nothing where nothing was drawn, or only something that is not an iModel's element", () => {
    openViewport(false);
    drawFeature({ x: 120, y: 40 }, Point3d.createZero());
    expect(readPixels({ x: 60, y: 60 }, 7)).toEqual({ received: true, hits: [] });

    vi.spyOn(scene, "pick").mockReturnValue({ primitive: {}, id: "a decoration" });
    expect(readPixels({ x: 120, y: 40 }, 7)).toEqual({ received: true, hits: [] });
  });

  it("looks past excluded elements, then shows them again", () => {
    openViewport(false);
    const { feature } = drawFeature({ x: 120, y: 40 }, Point3d.createZero());
    expect(readPixels({ x: 120, y: 40 }, 3, [["0x999", vp.iModelRefs.primary]]).hits.length).toBe(1);
    expect(readPixels({ x: 120, y: 40 }, 3, [["0x123", vp.iModelRefs.primary]]).hits.length).toBe(0);
    expect(feature.show).toBe(true);
    expect(readPixels({ x: 120, y: 40 }, 3).hits.length).toBe(1);
  });

  it("places the hit midway through the view if the depth is unknown", () => {
    openViewport(false);
    const { pickPosition } = drawFeature({ x: 120, y: 40 }, Point3d.createZero());
    pickPosition.mockReturnValue(undefined);
    const { hits } = readPixels({ x: 120, y: 40 }, 3);
    expect(hits[0].data.distanceFraction).toBe(0.5);
    expect(vp.worldToView(hits[0].world!).x).toBeCloseTo(120.5, 6);
  });
});
