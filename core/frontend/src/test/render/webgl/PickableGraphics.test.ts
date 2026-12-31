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
import { GraphicType } from "../../../core-frontend";
import { System } from "../../../internal/render/webgl/System";
import { OnScreenTarget } from "../../../internal/render/webgl/Target";
import { RenderMemory } from "../../../render/RenderMemory";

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

  it("releases and restores float OIT attachments across SmoothShade, HiddenLine, resize, MSAA, and disposal without GL errors", () => {
    const gl = System.instance.context;
    const expectNoGlError = () => {
      expect(gl.getError()).toBe(gl.NO_ERROR);
    };
    const target = viewport.target as OnScreenTarget;
    const attachments = () => {
      const stats = new RenderMemory.Statistics();
      target.compositor.collectStatistics(stats);
      return stats.textureAttachments;
    };

    const bgColor = viewport.view.displayStyle.backgroundColor;
    const box = new BoxDecorator({ viewport, color: ColorDef.red.withTransparency(128), pickable: { id: "0x123" } });

    viewport.antialiasSamples = 1;
    viewport.viewFlags = viewport.viewFlags.withRenderMode(RenderMode.SmoothShade).with("transparency", true);
    viewport.renderFrame();
    expectNoGlError();
    const smoothTranslucent = attachments();
    expectIds(["0x123"]);
    expectNoGlError();

    // HiddenLine normalizes transparency to false, releasing the float OIT pair cleanly.
    // Opaque planar rendering lazily allocates only the smaller RGBA8 pick-copy pair.
    viewport.viewFlags = viewport.viewFlags.withRenderMode(RenderMode.HiddenLine);
    viewport.renderFrame();
    expectNoGlError();
    const hiddenLine = attachments();
    expect(hiddenLine.maxBytes).toBeLessThanOrEqual(4 * target.viewRect.width * target.viewRect.height);
    expect(hiddenLine.totalBytes).toBeLessThanOrEqual(smoothTranslucent.totalBytes);
    expectIds(["0x123"]);
    expectNoGlError();
    expect(attachments().totalBytes).toBe(hiddenLine.totalBytes);

    // Return to SmoothShade with transparency and verify restoration with MSAA and resize.
    viewport.viewFlags = viewport.viewFlags.withRenderMode(RenderMode.SmoothShade).with("transparency", true);
    viewport.renderFrame();
    expectNoGlError();
    expect(attachments().totalBytes).toBe(smoothTranslucent.totalBytes);
    expectIds(["0x123"]);

    viewport.antialiasSamples = 4;
    viewport.renderFrame();
    expectNoGlError();
    expectIds(["0x123"]);
    viewport.antialiasSamples = 1;
    viewport.renderFrame();
    expectNoGlError();
    expect(attachments().totalBytes).toBe(smoothTranslucent.totalBytes);

    // Ambient occlusion retains float OIT while active across MSAA toggles and releases it when both AO and transparency are disabled.
    viewport.viewFlags = viewport.viewFlags.with("ambientOcclusion", true).with("transparency", false);
    viewport.antialiasSamples = 4;
    viewport.renderFrame();
    expectNoGlError();
    viewport.antialiasSamples = 1;
    viewport.renderFrame();
    expectNoGlError();
    expect(attachments().totalBytes).toBeGreaterThanOrEqual(smoothTranslucent.totalBytes);
    viewport.viewFlags = viewport.viewFlags.with("ambientOcclusion", false).with("transparency", false);
    viewport.renderFrame();
    expectNoGlError();
    expect(attachments().maxBytes).toBeLessThanOrEqual(4 * target.viewRect.width * target.viewRect.height);

    // Resize the viewport and verify attachments reallocate cleanly with no stale pixels or GL errors.
    viewport.viewFlags = viewport.viewFlags.with("transparency", true);
    div.style.width = div.style.height = "32px";
    try {
      viewport.renderFrame();
      expectNoGlError();
      expectIds(["0x123"]);
      const resizedColors = viewport.readImageBuffer({ size: { x: 32, y: 32 } });
      expect(resizedColors).toBeDefined();
      expectNoGlError();
    } finally {
      div.style.width = div.style.height = "20px";
    }

    // Verify rendered colors match expected opaque/background colors after switching back to opaque (no stale translucent pixels).
    box.color = ColorDef.green;
    viewport.invalidateScene();
    expectColors(viewport, [ColorDef.green, bgColor]);
    expectNoGlError();

    // Dispose and recreate the viewport, verifying full release and clean re-initialization.
    const view = viewport.view.clone();
    viewport[Symbol.dispose]();
    expect(target.compositor.isDisposed).toBe(true);
    expect(attachments().count).toBe(0);
    viewport = ScreenViewport.create(div, view);
    viewport.antialiasSamples = 1;
    viewport.renderFrame();
    expectNoGlError();
    expectIds(["0x123"]);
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
