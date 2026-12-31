/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipMaskXYZRangePlanes, ClipShape, ClipVector, Point3d, Range3d, Vector3d } from "@itwin/core-geometry";
import { ColorDef, EmptyLocalization, Feature, GeometryClass, RenderMode } from "@itwin/core-common";
import { IModelConnection } from "../../../IModelConnection";
import { ScreenViewport } from "../../../Viewport";
import { DecorateContext } from "../../../ViewContext";
import { IModelApp } from "../../../IModelApp";
import { SpatialViewState } from "../../../SpatialViewState";
import { createBlankConnection } from "../../createBlankConnection";
import { BoxDecorator, TestDecorator } from "../../TestDecorators";
import { expectColors } from "../../ExpectColors";
import { FeatureSymbology, GraphicType, Pixel, ViewRect } from "../../../core-frontend";
import { createRenderPlanFromViewport } from "../../../internal/render/RenderPlan";
import { OffScreenTarget, OnScreenTarget } from "../../../internal/render/webgl/Target";

describe("Pickable graphic", () => {
  let imodel: IModelConnection;
  let viewport: ScreenViewport;

  const div = document.createElement("div");
  div.style.width = div.style.height = "20px";
  document.body.appendChild(div);

  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    imodel = createBlankConnection();
  });

  beforeEach(() => {
    const view = SpatialViewState.createBlank(imodel, new Point3d(), new Vector3d(1, 1, 1));
    view.viewFlags = view.viewFlags.copy({
      acsTriad: false,
      grid: false,
      lighting: false,
      renderMode: RenderMode.SmoothShade,
    });

    viewport = ScreenViewport.create(div, view);
  });

  afterEach(() => {
    viewport[Symbol.dispose]();
    TestDecorator.dropAll();
  });

  afterAll(async () => {
    await imodel.close();
    await IModelApp.shutdown();
    document.body.removeChild(div);
  });

  function expectIds(expected: string[]): void {
    viewport.renderFrame();

    const actual = new Set<string>();
    viewport.queryVisibleFeatures({ source: "screen" }, (features) => {
      for (const feature of features)
        actual.add(feature.elementId);
    });

    expect(actual.size).toEqual(expected.length);
    for (const id of expected)
      expect(actual.has(id)).toBe(true);
  }

  it("is pickable", () => {
    const dec = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x123", locateOnly: false } });
    expectColors(viewport, [dec.color, viewport.view.displayStyle.backgroundColor]);
    expect(dec.pickable).toBeDefined();
    expectIds([dec.pickable!.id]);
  });

  it("reuses CPU and FBO pick caches on unchanged frames, caches the featureId FBO, and invalidates on scene/exclusion changes", () => {
    const target = viewport.target as OnScreenTarget;
    const dec = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x789" } });
    viewport.renderFrame();
    const gl = target.renderSystem.context;
    const rect = viewport.viewRect;
    const bottom = rect.height;
    const subRect = new ViewRect(2, bottom - 8, 8, bottom - 1);
    const px = viewport.cssPixelsToDevicePixels(5);
    const py = viewport.cssPixelsToDevicePixels(bottom - 5);

    using drawSpy = vi.spyOn(target.compositor, "drawForReadPixels");
    using glReadSpy = vi.spyOn(gl, "readPixels");
    using createFboSpy = vi.spyOn(gl, "createFramebuffer");

    // 1. Initial Feature-only pick populates both FBO cache and CPU cache (and lazily creates featureId FBO once).
    let hitId: string | undefined;
    viewport.readPixels(rect, Pixel.Selector.Feature, (buf) => {
      const data = buf?.getPixel(px, py);
      hitId = data?.elementId;
      expect(data?.distanceFraction).toBe(-1);
    });
    expect(hitId).toBe(dec.pickable?.id);
    expect(drawSpy).toHaveBeenCalledTimes(1);
    expect(glReadSpy).toHaveBeenCalledTimes(1);

    // 2. Contained sub-rect Feature pick hits Level-1 CPU cache: 0 drawForReadPixels, 0 gl.readPixels!
    drawSpy.mockClear();
    glReadSpy.mockClear();
    viewport.readPixels(subRect, Pixel.Selector.Feature, (buf) => {
      expect(buf?.getPixel(px, py).elementId).toBe(dec.pickable?.id);
      // Pixels outside subRect must return empty even though backing buffer is larger.
      expect(buf?.getPixel(0, 0).elementId).toBeUndefined();
    });
    expect(drawSpy).toHaveBeenCalledTimes(0);
    expect(glReadSpy).toHaveBeenCalledTimes(0);

    // 3. GeometryAndDistance pick inside the same FBO region hits Level-2 GPU FBO cache: 0 drawForReadPixels!
    drawSpy.mockClear();
    glReadSpy.mockClear();
    viewport.readPixels(subRect, Pixel.Selector.All, (buf) => {
      const data = buf?.getPixel(px, py);
      expect(data?.elementId).toBe(dec.pickable?.id);
      expect(data?.type).not.toBe(Pixel.GeometryType.None);
      expect(data?.distanceFraction).toBeGreaterThanOrEqual(0);
    });
    expect(drawSpy).toHaveBeenCalledTimes(0);
    expect(glReadSpy).toHaveBeenCalledTimes(1); // Only depthAndOrder is missing; feature IDs already cover the sub-rect.

    // 4. Narrower Feature pick from cached All CPU buffer masks out distanceFraction with 0 GPU work.
    drawSpy.mockClear();
    glReadSpy.mockClear();
    viewport.readPixels(subRect, Pixel.Selector.Feature, (buf) => {
      const data = buf?.getPixel(px, py);
      expect(data?.elementId).toBe(dec.pickable?.id);
      expect(data?.distanceFraction).toBe(-1);
      expect(data?.type).toBe(Pixel.GeometryType.Unknown);
    });
    expect(drawSpy).toHaveBeenCalledTimes(0);
    expect(glReadSpy).toHaveBeenCalledTimes(0);

    // Reading depth for a sub-rect must not shrink the cached feature coverage.
    viewport.readPixels(rect, Pixel.Selector.Feature, (buf) => {
      expect(buf?.getPixel(px, py).elementId).toBe(dec.pickable?.id);
    });
    expect(glReadSpy).not.toHaveBeenCalled();

    // 5. Scene redraw invalidates cache; once reusable color FBO is warm, subsequent Feature picks reuse cached featureId FBO (0 createFramebuffer).
    viewport.invalidateScene();
    viewport.renderFrame();
    drawSpy.mockClear();
    viewport.readPixels(subRect, Pixel.Selector.Feature, (buf) => {
      expect(buf?.getPixel(px, py).elementId).toBe(dec.pickable?.id);
    });
    expect(drawSpy).toHaveBeenCalledTimes(1);

    viewport.invalidateScene();
    viewport.renderFrame();
    drawSpy.mockClear();
    createFboSpy.mockClear();
    viewport.readPixels(subRect, Pixel.Selector.Feature, (buf) => {
      expect(buf?.getPixel(px, py).elementId).toBe(dec.pickable?.id);
    });
    expect(drawSpy).toHaveBeenCalledTimes(1);
    expect(createFboSpy).toHaveBeenCalledTimes(0);

    // 6. Pick with excludedElements bypasses & invalidates cache.
    drawSpy.mockClear();
    viewport.readPixels({
      rect: subRect,
      selector: Pixel.Selector.Feature,
      excludedElements: ["0x789"],
      receiver: (buf) => {
        expect(buf?.getPixel(px, py).elementId).toBeUndefined();
      },
    });
    expect(drawSpy).toHaveBeenCalledTimes(1);
  });

  it("invalidates pick cache across camera, hilite, feature override, clip, non-locatable, and resize changes while preserving flash parity", () => {
    const target = viewport.target as OnScreenTarget;
    viewport.viewFlags = viewport.viewFlags.with("clipVolume", true);
    const id = "0x9ab";
    new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id } });
    viewport.renderFrame();

    const rect = viewport.viewRect;
    const bottom = rect.height;
    const px = viewport.cssPixelsToDevicePixels(5);
    const py = viewport.cssPixelsToDevicePixels(bottom - 5);

    const pickAll = (excludeNonLocatable = false): Pixel.Data | undefined => {
      let data: Pixel.Data | undefined;
      viewport.readPixels(rect, Pixel.Selector.All, (buf) => {
        data = buf?.getPixel(px, py);
      }, excludeNonLocatable);
      return data;
    };

    using drawSpy = vi.spyOn(target.compositor, "drawForReadPixels");

    // Populate pick cache and capture baseline pixel fields.
    const baseline = pickAll();
    expect(baseline?.elementId).toBe(id);
    expect(baseline?.type).toBe(Pixel.GeometryType.Surface);
    expect(baseline?.planarity).toBe(Pixel.Planarity.Planar);
    expect(baseline?.distanceFraction).toBeGreaterThanOrEqual(0);
    expect(drawSpy).toHaveBeenCalledTimes(1);

    // Flash + additional flashed IDs (#10152) must preserve exact pick parity without spurious redraws.
    drawSpy.mockClear();
    target.setFlashed({ id, iModel: imodel }, 1, new Set([id, "0x9ac"]));
    const flashed = pickAll();
    expect(flashed?.elementId).toBe(baseline?.elementId);
    expect(flashed?.distanceFraction).toBe(baseline?.distanceFraction);
    expect(flashed?.type).toBe(baseline?.type);
    expect(flashed?.planarity).toBe(baseline?.planarity);
    expect(drawSpy).toHaveBeenCalledTimes(0);
    target.setFlashed(undefined, 0);

    // Hilite invalidation must invalidate the pick cache and preserve pixel parity.
    drawSpy.mockClear();
    target.invalidateHilites();
    const afterHilite = pickAll();
    expect(drawSpy).toHaveBeenCalledTimes(1);
    expect(afterHilite?.elementId).toBe(baseline?.elementId);
    expect(afterHilite?.distanceFraction).toBe(baseline?.distanceFraction);
    expect(afterHilite?.type).toBe(baseline?.type);
    expect(afterHilite?.planarity).toBe(baseline?.planarity);

    // Feature override change must invalidate the pick cache.
    drawSpy.mockClear();
    const hideOverrides = new FeatureSymbology.Overrides(viewport);
    hideOverrides.setNeverDrawn(id);
    target.overrideFeatureSymbology(hideOverrides);
    expect(pickAll()?.elementId).toBeUndefined();
    expect(drawSpy).toHaveBeenCalledTimes(1);

    drawSpy.mockClear();
    target.overrideFeatureSymbology(new FeatureSymbology.Overrides(viewport));
    expect(pickAll()?.elementId).toBe(id);
    expect(drawSpy).toHaveBeenCalledTimes(1);

    // Camera / frustum change must invalidate the pick cache directly without waiting for drawFrame().
    const origOrigin = viewport.view.getOrigin().clone();
    drawSpy.mockClear();
    viewport.view.setOrigin(origOrigin.plusXYZ(100, 100, 0));
    viewport.synchWithView();
    target.changeFrustum(viewport.getFrustum(), target.planFraction, target.is3d);
    expect(pickAll()?.elementId).toBeUndefined();
    expect(drawSpy).toHaveBeenCalledTimes(1);

    drawSpy.mockClear();
    viewport.view.setOrigin(origOrigin);
    viewport.synchWithView();
    target.changeFrustum(viewport.getFrustum(), target.planFraction, target.is3d);
    expect(pickAll()?.elementId).toBe(id);
    expect(drawSpy).toHaveBeenCalledTimes(1);

    // Clip volume / render plan change must invalidate the pick cache directly without waiting for drawFrame().
    drawSpy.mockClear();
    const clip = ClipVector.createCapture([ClipShape.createBlock(Range3d.createXYZXYZ(10, 10, 10, 11, 11, 11), ClipMaskXYZRangePlanes.All)]);
    viewport.view.setViewClip(clip);
    viewport.synchWithView();
    target.changeRenderPlan(createRenderPlanFromViewport(viewport));
    expect(pickAll()?.elementId).toBeUndefined();
    expect(drawSpy).toHaveBeenCalledTimes(1);

    drawSpy.mockClear();
    viewport.view.setViewClip(undefined);
    viewport.synchWithView();
    target.changeRenderPlan(createRenderPlanFromViewport(viewport));
    expect(pickAll()?.elementId).toBe(id);
    expect(drawSpy).toHaveBeenCalledTimes(1);

    // Changing excludeNonLocatable must miss the cached entry and redraw.
    drawSpy.mockClear();
    expect(pickAll(true)?.elementId).toBe(id);
    expect(drawSpy).toHaveBeenCalledTimes(1);

    // On-screen resize must invalidate the pick cache.
    drawSpy.mockClear();
    target.onResized();
    expect(pickAll()?.elementId).toBe(id);
    expect(drawSpy).toHaveBeenCalledTimes(1);

    // OffScreenTarget.setViewRect must invalidate its pick cache via protected invalidatePickCache().
    using offScreen = new OffScreenTarget(new ViewRect(0, 0, 10, 10));
    const invalidateSpy = vi.spyOn(offScreen as unknown as { invalidatePickCache: () => void }, "invalidatePickCache");
    offScreen.setViewRect(new ViewRect(0, 0, 10, 10), true);
    expect(invalidateSpy).toHaveBeenCalledTimes(0);
    offScreen.setViewRect(new ViewRect(0, 0, 12, 12), true);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it("optionally draws only for pick", () => {
    const dec = new BoxDecorator({ viewport, color: ColorDef.blue, pickable: { id: "0x456", locateOnly: true } });
    expectColors(viewport, [viewport.view.displayStyle.backgroundColor]);
    expect(dec.pickable).toBeDefined();
    expectIds([dec.pickable!.id]);
  });

  it("can contain multiple features", () => {
    expect(viewport.viewFlags.constructions).toBe(false);
    const bgColor = viewport.view.displayStyle.backgroundColor;

    const leftId = "0x1";
    const rightId = "0x2";
    const leftColor = ColorDef.red;
    const rightColor = ColorDef.blue;

    class MultiFeatureDecorator extends TestDecorator {
      public decorate(context: DecorateContext): void {
        const builder = context.createGraphic({
          type: GraphicType.Scene,
          pickable: { id: leftId },
        });

        builder.setSymbology(leftColor, leftColor, 1);
        builder.addShape([new Point3d(0, 0, 0), new Point3d(0, 0.5, 0), new Point3d(0.5, 0.5, 0), new Point3d(0, 0, 0)]);

        builder.setSymbology(rightColor, rightColor, 1);
        builder.activateFeature(new Feature(rightId, undefined, GeometryClass.Construction));
        builder.addShape([new Point3d(0, 0, 0), new Point3d(0.5, 0, 0), new Point3d(0.5, 0.5, 0), new Point3d(0, 0, 0)]);

        context.addDecorationFromBuilder(builder);
      }
    }

    IModelApp.viewManager.addDecorator(new MultiFeatureDecorator());

    expectColors(viewport, [leftColor, bgColor]);
    expectIds([leftId]);

    viewport.viewFlags = viewport.viewFlags.with("constructions", true);
    expectColors(viewport, [leftColor, rightColor, bgColor]);
    expectIds([leftId, rightId]);

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    viewport.setNeverDrawn(new Set<string>([leftId]));
    expectColors(viewport, [rightColor, bgColor]);
    expectIds([rightId]);

    viewport.primaryIModelRef.neverDrawnElements.delete(leftId);
    expectColors(viewport, [leftColor, rightColor, bgColor]);
    expectIds([leftId, rightId]);

    viewport.primaryIModelRef.neverDrawnElements.add(rightId);
    expectColors(viewport, [leftColor, bgColor]);
    expectIds([leftId]);
  });
});
