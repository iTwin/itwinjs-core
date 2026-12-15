/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Point3d, Vector3d } from "@itwin/core-geometry";
import { ColorDef, EmptyLocalization, Feature, GeometryClass, RenderMode } from "@itwin/core-common";
import { IModelConnection } from "../../../IModelConnection";
import { ScreenViewport } from "../../../Viewport";
import { DecorateContext } from "../../../ViewContext";
import { IModelApp } from "../../../IModelApp";
import { SpatialViewState } from "../../../SpatialViewState";
import { createBlankConnection } from "../../createBlankConnection";
import { BoxDecorator, TestDecorator } from "../../TestDecorators";
import { expectColors } from "../../ExpectColors";
import { GraphicType, Pixel, ViewRect } from "../../../core-frontend";
import { OnScreenTarget } from "../../../internal/render/webgl/Target";
import { RenderMemory } from "../../../render/RenderMemory";
import { readPixelsAsync } from "../../../internal/render/webgl/AsyncPixelRead";
import { configureRenderExperiments } from "../../../internal/render/RenderExperiments";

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

  it("uses byte attachments for opaque picks and reuses the pair after transparency is enabled", () => {
    const target = viewport.target as OnScreenTarget;
    viewport.antialiasSamples = 1;
    viewport.viewFlags = viewport.viewFlags.with("transparency", true);
    const box = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x123" } });
    const attachments = () => {
      const stats = new RenderMemory.Statistics();
      target.compositor.collectStatistics(stats);
      return stats.textureAttachments;
    };
    expectIds(["0x123"]);
    const opaque = attachments();
    expect(opaque.maxBytes).toBeLessThanOrEqual(4 * target.viewRect.width * target.viewRect.height);
    box.color = ColorDef.red.withTransparency(128);
    viewport.invalidateScene();
    expectIds(["0x123"]);
    const translucent = attachments();
    expect(translucent.count).toBe(opaque.count);
    expect(translucent.totalBytes).toBeGreaterThanOrEqual(opaque.totalBytes);
    box.color = ColorDef.red;
    viewport.invalidateScene();
    expectIds(["0x123"]);
    expect(attachments().totalBytes).toBe(translucent.totalBytes);
    viewport.antialiasSamples = 4;
    expectIds(["0x123"]);
    viewport.antialiasSamples = 1;
    expectIds(["0x123"]);
    expect(attachments().totalBytes).toBe(translucent.totalBytes);

    viewport.viewFlags = viewport.viewFlags.with("transparency", false);
    expectIds(["0x123"]);
    expect(attachments().totalBytes).toBe(opaque.totalBytes);
    viewport.viewFlags = viewport.viewFlags.with("transparency", true);
    box.color = ColorDef.red.withTransparency(128);
    expectIds(["0x123"]);
    expect(attachments().totalBytes).toBe(translucent.totalBytes);
  });

  it("restricts small picks to device pixels and restores the scissor even on a draw failure", () => {
    const target = viewport.target as OnScreenTarget;
    target.devicePixelRatioOverride = 2;
    const dec = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x123" } });
    viewport.renderFrame();
    const gl = target.renderSystem.context;
    const previous = gl.getParameter(gl.SCISSOR_BOX) as Int32Array;
    const bottom = viewport.viewRect.height;
    const rect = new ViewRect(2, bottom - 8, 8, bottom - 1);
    const device = (v: number) => viewport.cssPixelsToDevicePixels(v);
    const pick = () => viewport.readPixels(rect, Pixel.Selector.All, (buffer) => {
      expect(buffer?.getPixel(device(5), device(bottom - 5)).elementId).toBe(dec.pickable?.id);
    });
    using scissor = vi.spyOn(gl, "scissor");
    pick();
    expect(scissor).toHaveBeenCalledWith(device(rect.left), target.viewRect.height - device(rect.bottom), device(rect.right) - device(rect.left), device(rect.bottom) - device(rect.top));
    expect(gl.isEnabled(gl.SCISSOR_TEST)).toBe(false);
    expect(gl.getParameter(gl.SCISSOR_BOX)).toEqual(previous);

    scissor.mockClear();
    viewport.readPixels(viewport.viewRect, Pixel.Selector.All, (buffer) => expect(buffer).toBeDefined());
    using effects = vi.spyOn(target.renderSystem.screenSpaceEffects, "shouldApply");
    effects.mockReturnValueOnce(true);
    pick();
    expect(scissor).not.toHaveBeenCalled();
    using draw = vi.spyOn(target.compositor, "drawForReadPixels");
    draw.mockImplementationOnce(() => { throw new Error("pick draw failed"); });
    expect(pick).toThrow("pick draw failed");
    expect(gl.isEnabled(gl.SCISSOR_TEST)).toBe(false);
    expect(gl.getParameter(gl.SCISSOR_BOX)).toEqual(previous);
    expect(target.isReadPixelsInProgress).toBe(false);
    pick();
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

  it("keeps pending GPU readbacks out of synchronous picks and releases buffers on cancellation", async () => {
    const dec = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x321" } });
    viewport.renderFrame();
    const gl = (viewport.target as OnScreenTarget).renderSystem.context;
    using deleted = vi.spyOn(gl, "deleteBuffer");
    const rect = viewport.viewRect;
    const x = viewport.cssPixelsToDevicePixels(5);
    const y = viewport.cssPixelsToDevicePixels(rect.height - 5);
    const pending = readPixelsAsync(viewport, rect, Pixel.Selector.All, false);
    expect(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)).toBeNull();
    viewport.readPixels(rect, Pixel.Selector.Feature, (buffer) => expect(buffer?.getPixel(x, y).elementId).toBe(dec.pickable?.id));
    const data = (await pending)?.getPixel(x, y);
    expect(data?.elementId).toBe(dec.pickable?.id);
    expect(data?.distanceFraction).toBeGreaterThanOrEqual(0);
    expect(deleted).toHaveBeenCalledTimes(2);
    const abort = new AbortController();
    using wait = vi.spyOn(gl, "clientWaitSync").mockReturnValue(gl.TIMEOUT_EXPIRED);
    const cancelled = readPixelsAsync(viewport, rect, Pixel.Selector.Feature, false, abort.signal);
    abort.abort();
    expect(await cancelled).toBeUndefined();
    expect(wait).toHaveBeenCalled();
    expect(deleted).toHaveBeenCalledTimes(3);
    expect(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING)).toBeNull();
  });

  it("uses native attachment clears only for enabled translucent draws", () => {
    const box = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x123" } });
    viewport.viewFlags = viewport.viewFlags.with("transparency", true);
    configureRenderExperiments(viewport, { nativeOitClear: true });
    viewport.renderFrame();
    expect(configureRenderExperiments(viewport).oitClears).toBe(0);
    box.color = ColorDef.red.withTransparency(128);
    viewport.invalidateScene();
    viewport.renderFrame();
    expect(configureRenderExperiments(viewport).oitClears).toBe(1);
    const image = viewport.readImageToCanvas({})?.toDataURL();
    expect(image).toBeDefined();
    configureRenderExperiments(viewport, {});
    viewport.renderFrame();
    expect(viewport.readImageToCanvas({})?.toDataURL()).toEqual(image);
  });

  it("only prepares the composite inputs used by the current frame", () => {
    const id = "0x123";
    const box = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id } });
    const target = viewport.target as OnScreenTarget;
    using record = vi.spyOn(target, "beginPerfMetricRecord");
    const passes = () => {
      record.mockClear();
      viewport.invalidateScene();
      viewport.renderFrame();
      return record.mock.calls.map(([label]) => label).filter((label) => label === "Render Translucent" || label === "Render Hilite");
    };
    viewport.viewFlags = viewport.viewFlags.with("transparency", true);
    imodel.hilited.elements.addId(id);
    try {
      expect(passes()).toEqual(["Render Hilite"]);
      box.color = ColorDef.red.withTransparency(128);
      expect(passes()).toEqual(["Render Translucent", "Render Hilite"]);
      imodel.hilited.elements.clear();
      expect(passes()).toEqual(["Render Translucent"]);
      box.color = ColorDef.red;
      expect(passes()).toEqual([]);
    } finally {
      imodel.hilited.elements.clear();
    }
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
