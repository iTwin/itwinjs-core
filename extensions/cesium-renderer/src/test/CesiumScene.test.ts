/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BeEvent } from "@itwin/core-bentley";
import { BackgroundMapSettings } from "@itwin/core-common";
import { IModelApp, RenderTarget, Viewport } from "@itwin/core-frontend";
import { Cartesian3 } from "@cesium/core";
import { Primitive } from "@cesium/engine";
import { CesiumScene, getCesiumSceneForCanvas } from "../CesiumScene.js";
import { CesiumSystem } from "../System.js";

describe("CesiumScene", () => {
  let system: CesiumSystem;
  let canvas: HTMLCanvasElement;
  let target: RenderTarget;
  let scene: CesiumScene;

  beforeAll(async () => {
    await IModelApp.startup();
    system = CesiumSystem.create();
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  function createTarget(): void {
    canvas = document.createElement("canvas");
    canvas.style.width = "64px";
    canvas.style.height = "32px";
    document.body.appendChild(canvas);
    target = system.createTarget(canvas);
    scene = getCesiumSceneForCanvas(canvas)!;
  }

  afterEach(() => {
    target[Symbol.dispose]();
    document.body.removeChild(canvas);
  });

  it("clears decorations one bucket at a time", () => {
    createTarget();
    const position = new Cartesian3(1, 2, 3);
    const world = scene.getDecorations("world");
    const overlay = scene.getDecorations("worldOverlay");
    world.pointCollection.add({ position });
    world.polylineCollection.add({ positions: [position, position] });
    const primitive = world.primitivesCollection.add(new Primitive());
    overlay.pointCollection.add({ position });

    scene.clearDecorations("world");
    expect(world.pointCollection.length).toBe(0);
    expect(world.polylineCollection.length).toBe(0);
    expect(world.primitivesCollection.length).toBe(0);
    expect(primitive.isDestroyed()).toBe(true);
    expect(overlay.pointCollection.length).toBe(1);

    scene.clearDecorations();
    expect(overlay.pointCollection.length).toBe(0);
  });

  it("picks the primitive at a point in CSS pixels", () => {
    createTarget();
    const center = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 };
    expect(scene.pick(center)).toBeUndefined();

    const camera = scene.cesiumScene.camera;
    const position = Cartesian3.add(camera.positionWC, Cartesian3.multiplyByScalar(camera.directionWC, 1000, new Cartesian3()), new Cartesian3());
    const point = scene.getDecorations("world").pointCollection.add({ position, pixelSize: 10 });

    expect((scene.pick(center) as { primitive: unknown }).primitive).toBe(point);
    expect(scene.pick({ x: 1, y: 1 })).toBeUndefined();
  });

  it("resizes with the canvas", () => {
    createTarget();
    expect(target.updateViewRect()).toBe(false);

    canvas.style.width = "80px";
    expect(target.updateViewRect()).toBe(true);
    expect(target.viewRect.width).toBe(Math.floor(80 * window.devicePixelRatio));
    expect(target.updateViewRect()).toBe(false);
  });

  it("follows only its own viewport until disposed", () => {
    createTarget();
    const onViewChanged = new BeEvent<(vp: Viewport) => void>();
    const vp = { onViewChanged, iModel: {}, displayStyle: { settings: { backgroundMap: BackgroundMapSettings.fromJSON() } } } as unknown as Viewport;
    const syncCamera = vi.spyOn(scene, "syncCamera").mockImplementation(() => { });
    const setRedraw = vi.fn();

    target.onBeforeRender(vp, setRedraw);
    target.onBeforeRender(vp, setRedraw);
    expect(onViewChanged.numberOfListeners).toBe(1);
    expect(syncCamera).toHaveBeenCalledTimes(1);
    expect(setRedraw).toHaveBeenLastCalledWith(true);

    onViewChanged.raiseEvent(vp);
    expect(syncCamera).toHaveBeenCalledTimes(2);

    target[Symbol.dispose]();
    expect(onViewChanged.numberOfListeners).toBe(0);
  });

  it("hides the globe and leaves the camera alone for a view that is not spatial", () => {
    createTarget();
    const camera = scene.cesiumScene.camera;
    const position = camera.positionWC.clone();

    scene.syncCamera({ view: { isSpatialView: () => false } } as unknown as Viewport);
    expect(scene.cesiumScene.globe.show).toBe(false);
    expect(Cartesian3.equals(camera.positionWC, position)).toBe(true);
  });

  it("destroys the Cesium scene when the target is disposed", () => {
    createTarget();
    target.drawFrame();
    const removeListener = vi.spyOn(document, "removeEventListener");

    target[Symbol.dispose]();
    expect(scene.isDisposed).toBe(true);
    expect(scene.cesiumScene.isDestroyed()).toBe(true);
    expect(getCesiumSceneForCanvas(canvas)).toBeUndefined();
    expect(removeListener).toHaveBeenCalledWith("keydown", expect.any(Function));
    removeListener.mockRestore();
  });
});
