/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Cartographic, ColorDef } from "@itwin/core-common";
import { BlankConnection, CanvasDecoration, Decorations, GraphicType, IModelApp, ScreenViewport, SpatialViewState } from "@itwin/core-frontend";
import { AngleSweep, Arc3d, Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { BoundingSphere, Cartesian3 } from "@cesium/core";
import { Primitive } from "@cesium/engine";
import { getCesiumSceneForCanvas, getEcefLocation } from "../CesiumScene.js";
import { collectDecorationEntries } from "../Graphic.js";
import { createCesiumRenderSystem } from "../System.js";
import { createCesiumViewManager } from "../ViewManager.js";

describe("Decorations drawn by Cesium", () => {
  let iModel: BlankConnection;
  let div: HTMLDivElement;
  let vp: ScreenViewport;

  beforeAll(async () => {
    await IModelApp.startup({ renderSys: createCesiumRenderSystem(), viewManager: createCesiumViewManager() });
    iModel = BlankConnection.create({
      name: "cesium-renderer-test",
      location: Cartographic.fromDegrees({ longitude: -75.686694, latitude: 40.065757, height: 0 }),
      extents: new Range3d(-100, -100, -100, 100, 100, 100),
    });

    div = document.createElement("div");
    div.style.position = "relative";
    div.style.width = "200px";
    div.style.height = "100px";
    document.body.appendChild(div);
    vp = ScreenViewport.create(div, SpatialViewState.createBlank(iModel, new Point3d(-50, -50, -50), new Point3d(100, 100, 100)));
    vp.renderFrame();
  });

  afterAll(async () => {
    vp[Symbol.dispose]();
    document.body.removeChild(div);
    await iModel.close();
    await IModelApp.shutdown();
  });

  function draw(decorations: Decorations): void {
    vp.target.changeDecorations(decorations);
    vp.target.onBeforeRender(vp, () => { });
    vp.target.drawFrame();
  }

  it("captures geometry in world coordinates, with the builder's placement, fill and outline", () => {
    const builder = IModelApp.renderSystem.createGraphic({ type: GraphicType.WorldOverlay, viewport: vp, placement: Transform.createTranslationXYZ(10, 20, 30) });
    builder.setSymbology(ColorDef.red, ColorDef.blue, 3);
    builder.addLineString([new Point3d(0, 0, 0), new Point3d(1, 0, 0)]);
    builder.addArc(Arc3d.createXY(Point3d.createZero(), 1, AngleSweep.create360()), true, true);
    builder.setBlankingFill(ColorDef.green);
    builder.addShape([new Point3d(0, 0, 0), new Point3d(1, 0, 0), new Point3d(1, 1, 0), new Point3d(0, 0, 0)]);

    const entries = collectDecorationEntries(IModelApp.renderSystem.createGraphicList([builder.finish()]));
    expect(entries.map((entry) => entry.kind)).toEqual(["line", "mesh", "line", "mesh"]);

    const [line, disc, outline, shape] = entries;
    expect(line.points[1].isAlmostEqualXYZ(11, 20, 30)).toBe(true);
    expect(line.color).toBe(ColorDef.red);
    expect("line" === line.kind && line.width).toBe(3);
    expect(disc.color).toBe(ColorDef.blue);
    expect(outline.color).toBe(ColorDef.red);
    expect(Range3d.createArray(disc.points).center.isAlmostEqualXYZ(10, 20, 30)).toBe(true);

    // Blanking fill uses one color, so the shape has no outline.
    expect(shape.color).toBe(ColorDef.green);
  });

  it("draws a graphic where iTwin.js places it, keeps it while it remains, and removes it when it is gone", () => {
    const collections = getCesiumSceneForCanvas(vp.canvas)!.getDecorations("worldOverlay");
    const createLine = () => {
      const builder = IModelApp.renderSystem.createGraphic({ type: GraphicType.WorldOverlay, viewport: vp });
      builder.setSymbology(ColorDef.red, ColorDef.red, 2);
      builder.addLineString([new Point3d(-10, 0, 0), new Point3d(10, 0, 0)]);
      builder.addPointString([new Point3d(0, 0, 5)]);
      return builder.finish();
    };

    const first = createLine();
    const decorations = new Decorations();
    decorations.worldOverlay = [first];
    draw(decorations);
    expect(collections.primitivesCollection.length).toBe(1);
    expect(collections.pointCollection.length).toBe(1);

    const primitive = collections.primitivesCollection.get(0) as Primitive;
    const origin = getEcefLocation(iModel).getTransform().multiplyPoint3d(Point3d.createZero());
    const bounds = (primitive as unknown as { _boundingSpheres: BoundingSphere[] })._boundingSpheres[0]; // eslint-disable-line @typescript-eslint/naming-convention
    expect(Cartesian3.distance(bounds.center, new Cartesian3(origin.x, origin.y, origin.z))).toBeLessThan(0.01);
    expect(bounds.radius).toBeCloseTo(10, 1);

    // An overlay is drawn on top of everything.
    expect(primitive.appearance.renderState.depthTest.enabled).toBe(false);
    expect(collections.pointCollection.get(0).disableDepthTestDistance).toBe(Number.POSITIVE_INFINITY);

    const second = createLine();
    const more = new Decorations();
    more.worldOverlay = [first, second];
    draw(more);
    expect(collections.primitivesCollection.length).toBe(2);
    expect(collections.primitivesCollection.get(0)).toBe(primitive);

    const fewer = new Decorations();
    fewer.worldOverlay = [second];
    draw(fewer);
    expect(collections.primitivesCollection.length).toBe(1);
    expect(collections.pointCollection.length).toBe(1);
    expect(primitive.isDestroyed()).toBe(true);

    draw(new Decorations());
    expect(collections.primitivesCollection.length).toBe(0);
    expect(collections.pointCollection.length).toBe(0);
  });

  it("draws canvas decorations on a canvas over Cesium's, and finds the one under a point", () => {
    const drawBelow = vi.fn();
    const drawAbove = vi.fn();
    const below: CanvasDecoration = { position: { x: 20, y: 30 }, drawDecoration: drawBelow, pick: () => true };
    const above: CanvasDecoration = { drawDecoration: drawAbove, pick: (pt) => pt.x > 50 };
    const decorations = new Decorations();
    decorations.canvasDecorations = [below, above];
    draw(decorations);

    const overlay = vp.canvas.nextElementSibling as HTMLCanvasElement;
    expect(overlay.tagName).toBe("CANVAS");
    expect(overlay.width).toBe(vp.canvas.width);
    expect(overlay.style.pointerEvents).toBe("none");
    expect(drawBelow).toHaveBeenCalledOnce();
    expect(drawAbove).toHaveBeenCalledOnce();

    expect(vp.target.pickOverlayDecoration({ x: 60, y: 0 })).toBe(above);
    expect(vp.target.pickOverlayDecoration({ x: 10, y: 0 })).toBe(below);

    draw(new Decorations());
    expect(vp.target.pickOverlayDecoration({ x: 60, y: 0 })).toBeUndefined();
  });
});
