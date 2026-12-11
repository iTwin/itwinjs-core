/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Logger } from "@itwin/core-bentley";
import { BackgroundMapProps, Cartographic, ColorDef } from "@itwin/core-common";
import { BlankConnection, CoordSystem, IModelApp, IModelConnection, ScreenViewport, SpatialViewState, StandardViewId } from "@itwin/core-frontend";
import { Angle, AxisIndex, Geometry, Matrix3d, Point3d, Range3d, Vector3d } from "@itwin/core-geometry";
import { Cartesian2, Cartesian3 } from "@cesium/core";
import { CustomHeightmapTerrainProvider, EllipsoidTerrainProvider } from "@cesium/engine";
import { getCesiumSceneForCanvas, getEcefLocation, terrainSource } from "../CesiumScene.js";
import { createCesiumRenderSystem } from "../System.js";
import { createCesiumViewManager } from "../ViewManager.js";

describe("ScreenViewport rendered by Cesium", () => {
  let iModel: BlankConnection;

  beforeAll(async () => {
    await IModelApp.startup({ renderSys: createCesiumRenderSystem(), viewManager: createCesiumViewManager() });
    iModel = BlankConnection.create({
      name: "cesium-renderer-test",
      location: Cartographic.fromDegrees({ longitude: -75.686694, latitude: 40.065757, height: 0 }),
      extents: new Range3d(-100, -100, -100, 100, 100, 100),
    });
  });

  afterAll(async () => {
    await iModel.close();
    await IModelApp.shutdown();
  });

  function createViewportDiv(width: number, height: number): HTMLDivElement {
    const div = document.createElement("div");
    div.style.position = "relative"; // the viewport's canvas fills its nearest positioned ancestor.
    div.style.width = `${width}px`;
    div.style.height = `${height}px`;
    document.body.appendChild(div);
    return div;
  }

  it("draws and moves the Cesium camera as the viewport renders, then cleans up", () => {
    const div = createViewportDiv(64, 32);

    const view = SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100));
    const vp = ScreenViewport.create(div, view);
    const canvas = vp.canvas;
    const scene = getCesiumSceneForCanvas(canvas)!;
    const render = vi.spyOn(scene, "render");
    const camera = scene.cesiumScene.camera;
    const initialPosition = camera.positionWC.clone();

    vp.renderFrame();
    expect(render).toHaveBeenCalledOnce();
    const position = camera.positionWC.clone();
    expect(Cartesian3.equals(position, initialPosition)).toBe(false);
    const ecefOrigin = iModel.ecefLocation!.origin;
    expect(Cartesian3.distance(position, new Cartesian3(ecefOrigin.x, ecefOrigin.y, ecefOrigin.z))).toBeLessThan(1000);

    // Nothing changed, but Cesium still draws.
    vp.renderFrame();
    expect(render).toHaveBeenCalledTimes(2);

    vp.scroll({ x: 10, y: 0 }, { animateFrustumChange: false });
    vp.renderFrame();
    expect(Cartesian3.equals(camera.positionWC, position)).toBe(false);

    vp[Symbol.dispose]();
    expect(scene.isDisposed).toBe(true);
    expect(getCesiumSceneForCanvas(canvas)).toBeUndefined();
    document.body.removeChild(div);
  });

  // The largest distance, in pixels, between where iTwin.js and Cesium each draw points spread across the view.
  function measureProjectionError(vp: ScreenViewport, depth = 0): number {
    const scene = getCesiumSceneForCanvas(vp.canvas)!.cesiumScene;
    const toEcef = getEcefLocation(vp.iModel).getTransform();
    const view = vp.view;
    const rotation = view.getRotation();
    const extents = view.getExtents();
    const target = view.is3d() && view.isCameraOn ? view.getTargetPoint() : vp.npcToWorld({ x: 0.5, y: 0.5, z: 0.5 });

    let maxError = 0;
    for (const [x, y] of [[0, 0], [-0.3, 0.25], [0.35, -0.3], [-0.4, -0.35], [0.42, 0.4]]) {
      const world = target.plusScaled(rotation.rowX(), x * extents.x).plusScaled(rotation.rowY(), y * extents.y).plusScaled(rotation.rowZ(), depth);
      const expected = vp.worldToView(world);
      const ecef = toEcef.multiplyPoint3d(world);
      const actual = scene.cartesianToCanvasCoordinates(new Cartesian3(ecef.x, ecef.y, ecef.z));
      maxError = Math.max(maxError, actual ? Geometry.hypotenuseXY(actual.x - expected.x, actual.y - expected.y) : Number.POSITIVE_INFINITY);
    }

    return maxError;
  }

  for (const cameraOn of [false, true]) {
    for (const [width, height] of [[200, 100], [100, 200]]) {
      it(`draws where iTwin.js does in a ${width}x${height} ${cameraOn ? "perspective" : "orthographic"} view`, () => {
        const div = createViewportDiv(width, height);

        const view = SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100));
        view.setStandardRotation(StandardViewId.Iso);
        const vp = ScreenViewport.create(div, view);
        if (cameraOn)
          vp.turnCameraOn();

        // The Cesium camera follows changes to the view at the end of each frame.
        vp.renderFrame();
        vp.renderFrame();
        expect(vp.canvas.clientWidth).toBe(width);
        expect(vp.canvas.clientHeight).toBe(height);
        expect(vp.view.is3d() && vp.view.isCameraOn).toBe(cameraOn);
        expect(measureProjectionError(vp)).toBeLessThan(0.5);

        vp.zoom(undefined, 0.5, { animateFrustumChange: false });
        vp.renderFrame();
        expect(measureProjectionError(vp)).toBeLessThan(0.5);

        vp[Symbol.dispose]();
        document.body.removeChild(div);
      });
    }
  }
  it("draws where iTwin.js does when the view looks almost straight down", () => {
    const div = createViewportDiv(200, 100);
    const view = SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100));
    const vp = ScreenViewport.create(div, view);
    vp.turnCameraOn();

    // A top view, twisted about the vertical and tilted slightly away from it.
    for (const [twist, tilt] of [[30, 1], [120, 0.5], [-70, 2], [200, 0.2]]) {
      const rotation = Matrix3d.createRotationAroundAxisIndex(AxisIndex.X, Angle.createDegrees(tilt))
        .multiplyMatrixMatrix(Matrix3d.createRotationAroundAxisIndex(AxisIndex.Z, Angle.createDegrees(twist)));
      vp.view.setRotationAboutPoint(rotation, vp.view.getTargetPoint());
      vp.synchWithView({ animateFrustumChange: false });
      vp.renderFrame();
      expect(measureProjectionError(vp), `twist ${twist}, tilt ${tilt}`).toBeLessThan(0.5);
    }

    vp[Symbol.dispose]();
    document.body.removeChild(div);
  });
  it("draws points at any depth where iTwin.js does when the iModel's ECEF transform scales its axes unequally", async () => {
    const toEcef = iModel.ecefLocation!.getTransform();
    const scaled = BlankConnection.create({
      name: "cesium-renderer-test-scaled",
      location: {
        origin: toEcef.origin.toJSON(),
        orientation: iModel.ecefLocation!.orientation.toJSON(),
        xVector: toEcef.matrix.columnX().scale(0.999).toJSON(),
        yVector: toEcef.matrix.columnY().scale(0.999).toJSON(),
      },
      extents: new Range3d(-100, -100, -100, 100, 100, 100),
    });

    const div = createViewportDiv(200, 100);
    const view = SpatialViewState.createBlank(scaled, new Point3d(-5, -5, -5), new Point3d(10, 10, 10));
    view.setStandardRotation(StandardViewId.Iso);
    const vp = ScreenViewport.create(div, view);
    vp.renderFrame();
    vp.renderFrame();
    expect(vp.view.is3d() && vp.view.isCameraOn).toBe(false);
    for (const depth of [-500, 0, 500])
      expect(measureProjectionError(vp, depth), `depth ${depth}`).toBeLessThan(0.5);

    vp[Symbol.dispose]();
    document.body.removeChild(div);
    await scaled.close();
  });
  it("keeps an orthographic view's contents and the ground in front of the camera when looking toward the horizon", () => {
    const div = createViewportDiv(200, 100);
    const view = SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100));
    const vp = ScreenViewport.create(div, view);

    // Look from the south-west, a few degrees above the horizon. Rows are screen right, screen up, and toward the viewer.
    const towardViewer = Vector3d.createSpherical(1, Angle.createDegrees(215), Angle.createDegrees(6));
    const screenRight = Vector3d.unitZ().unitCrossProduct(towardViewer)!;
    vp.view.setRotationAboutPoint(Matrix3d.createRows(screenRight, towardViewer.crossProduct(screenRight), towardViewer), Point3d.createZero());
    vp.synchWithView({ animateFrustumChange: false });
    vp.zoom(Point3d.createZero(), 0.25, { animateFrustumChange: false });
    vp.renderFrame();
    expect(vp.view.is3d() && vp.view.isCameraOn).toBe(false);
    expect(measureProjectionError(vp)).toBeLessThan(0.5);

    const camera = getCesiumSceneForCanvas(vp.canvas)!.cesiumScene.camera;
    const distanceInFront = (ecef: Cartesian3) => Cartesian3.dot(Cartesian3.subtract(ecef, camera.positionWC, new Cartesian3()), camera.directionWC);

    // The volume iTwin.js draws, which it extends to enclose the iModel.
    const toEcef = getEcefLocation(iModel).getTransform();
    for (const corner of vp.getFrustum(CoordSystem.World, true).points) {
      const ecef = toEcef.multiplyPoint3d(corner);
      expect(distanceInFront(new Cartesian3(ecef.x, ecef.y, ecef.z))).toBeGreaterThan(0);
    }

    // The ground seen at the bottom of the view, which is nearer the viewer than the iModel is.
    const ground = camera.pickEllipsoid(new Cartesian2(100, 99));
    expect(ground).toBeDefined();
    const groundInView = vp.worldToView(toEcef.multiplyInversePoint3d(Point3d.create(ground!.x, ground!.y, ground!.z))!);
    expect(groundInView.x).toBeCloseTo(100, 0);
    expect(groundInView.y).toBeCloseTo(99, 0);

    vp[Symbol.dispose]();
    document.body.removeChild(div);
  });
});

describe("The globe", () => {
  let iModel: BlankConnection;
  let div: HTMLDivElement;
  let vp: ScreenViewport;
  const worldTerrain = new EllipsoidTerrainProvider();

  beforeAll(async () => {
    await IModelApp.startup({ renderSys: createCesiumRenderSystem(), viewManager: createCesiumViewManager() });
    iModel = BlankConnection.create({
      name: "cesium-globe-test",
      location: Cartographic.fromDegrees({ longitude: -80.118557, latitude: 26.100651, height: -28 }),
      extents: new Range3d(-100, -100, -25, 100, 100, 35),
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

  function openViewport(backgroundMap: BackgroundMapProps) {
    div = document.createElement("div");
    div.style.position = "relative";
    div.style.width = "200px";
    div.style.height = "100px";
    document.body.appendChild(div);

    const view = SpatialViewState.createBlank(iModel, new Point3d(-100, -100, -25), new Point3d(200, 200, 60));
    view.displayStyle.changeBackgroundMapProps(backgroundMap);
    vp = ScreenViewport.create(div, view);
    return getCesiumSceneForCanvas(vp.canvas)!.cesiumScene.globe;
  }

  it("leaves the view's background color wherever nothing is drawn", () => {
    openViewport({});
    const scene = getCesiumSceneForCanvas(vp.canvas)!.cesiumScene;
    vp.displayStyle.backgroundColor = ColorDef.from(10, 20, 30);
    vp.renderFrame();
    expect(scene.backgroundColor.toBytes()).toEqual([10, 20, 30, 255]);

    vp.displayStyle.backgroundColor = ColorDef.from(200, 100, 50);
    vp.renderFrame();
    expect(scene.backgroundColor.toBytes()).toEqual([200, 100, 50, 255]);
  });

  it("is drawn only while the view's background map is turned on", () => {
    const globe = openViewport({});
    expect(vp.viewFlags.backgroundMap).toBe(false);
    vp.renderFrame();
    expect(globe.show).toBe(false);

    vp.viewFlags = vp.viewFlags.with("backgroundMap", true);
    vp.renderFrame();
    expect(globe.show).toBe(true);

    vp.viewFlags = vp.viewFlags.with("backgroundMap", false);
    vp.renderFrame();
    expect(globe.show).toBe(false);
  });

  it("is smooth, at the map's ground bias, and never hides the model when the view's terrain is off", () => {
    const createWorldTerrain = vi.spyOn(terrainSource, "createWorldTerrain").mockResolvedValue(worldTerrain);
    const globe = openViewport({ groundBias: -27.5 });
    vp.renderFrame();

    const terrain = globe.terrainProvider as CustomHeightmapTerrainProvider;
    expect(terrain).toBeInstanceOf(CustomHeightmapTerrainProvider);
    const heights = (terrain as unknown as { _callback: () => Float32Array })._callback(); // eslint-disable-line @typescript-eslint/naming-convention
    expect(Array.from(new Set(heights))).toEqual([-27.5]);
    expect(globe.depthTestAgainstTerrain).toBe(false);

    // Unchanged from frame to frame.
    vp.renderFrame();
    expect(globe.terrainProvider).toBe(terrain);

    vp.changeBackgroundMapProps({ groundBias: 0, useDepthBuffer: true });
    vp.renderFrame();
    expect(globe.terrainProvider).toBeInstanceOf(EllipsoidTerrainProvider);
    expect(globe.depthTestAgainstTerrain).toBe(true);
    expect(createWorldTerrain).not.toHaveBeenCalled();
  });

  it("has terrain, which can hide the model, when the view's terrain is on", async () => {
    const createWorldTerrain = vi.spyOn(terrainSource, "createWorldTerrain").mockResolvedValue(worldTerrain);
    const globe = openViewport({ applyTerrain: true });
    vp.renderFrame();
    vp.renderFrame();
    await vi.waitFor(() => expect(globe.terrainProvider).toBe(worldTerrain));
    expect(createWorldTerrain).toHaveBeenCalledOnce();
    expect(globe.depthTestAgainstTerrain).toBe(true);

    // Turning terrain off again while it is being requested leaves the globe smooth.
    createWorldTerrain.mockClear();
    vp.changeBackgroundMapProps({ applyTerrain: false });
    vp.renderFrame();
    vp.changeBackgroundMapProps({ applyTerrain: true });
    vp.renderFrame();
    vp.changeBackgroundMapProps({ applyTerrain: false });
    vp.renderFrame();
    await createWorldTerrain.mock.results[0].value;
    expect(globe.terrainProvider).toBeInstanceOf(EllipsoidTerrainProvider);
    expect(globe.terrainProvider).not.toBe(worldTerrain);
  });

  it("stays as it was if terrain cannot be loaded", async () => {
    const logError = vi.spyOn(Logger, "logError").mockImplementation(() => { });
    vi.spyOn(terrainSource, "createWorldTerrain").mockRejectedValue(new Error("invalid token"));
    const globe = openViewport({ applyTerrain: true });
    const before = globe.terrainProvider;
    vp.renderFrame();
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("Failed to load terrain")));
    expect(globe.terrainProvider).toBe(before);
  });
});

describe("getEcefLocation", () => {
  it("places the center of a non-geolocated iModel's extents at 0 latitude, 0 longitude", () => {
    const iModel = { ecefLocation: undefined, projectExtents: new Range3d(380, 100, 0, 420, 140, 40) } as unknown as IModelConnection;
    const location = getEcefLocation(iModel);
    expect(getEcefLocation(iModel)).toBe(location);

    const toEcef = location.getTransform();
    const center = toEcef.multiplyPoint3d(new Point3d(400, 120, 20));
    expect(center.x).toBeCloseTo(6378137, 3);
    expect(center.y).toBeCloseTo(0, 3);
    expect(center.z).toBeCloseTo(0, 3);

    // East, north, up.
    expect(toEcef.multiplyVector(Vector3d.unitX()).isAlmostEqual(Vector3d.unitY(), 1e-5)).toBe(true);
    expect(toEcef.multiplyVector(Vector3d.unitY()).isAlmostEqual(Vector3d.unitZ(), 1e-5)).toBe(true);
    expect(toEcef.multiplyVector(Vector3d.unitZ()).isAlmostEqual(Vector3d.unitX(), 1e-5)).toBe(true);
  });

  it("uses a geolocated iModel's own location", () => {
    const ecefLocation = { origin: new Point3d(1, 2, 3) };
    expect(getEcefLocation({ ecefLocation } as unknown as IModelConnection)).toBe(ecefLocation);
  });
});
