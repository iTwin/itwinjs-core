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

  it("caches the featureId FBO across feature picks", () => {
    const target = viewport.target as OnScreenTarget;
    const dec = new BoxDecorator({ viewport, color: ColorDef.red, pickable: { id: "0x789" } });
    viewport.renderFrame();
    const gl = target.renderSystem.context;
    const bottom = viewport.viewRect.height;
    const subRect = new ViewRect(2, bottom - 8, 8, bottom - 1);
    const px = viewport.cssPixelsToDevicePixels(5);
    const py = viewport.cssPixelsToDevicePixels(bottom - 5);

    // Warm the reusable read-pixel color FBO and lazily create the cached featureId FBO.
    viewport.readPixels(subRect, Pixel.Selector.Feature, (buf) => {
      expect(buf?.getPixel(px, py).elementId).toBe(dec.pickable?.id);
    });

    using createFboSpy = vi.spyOn(gl, "createFramebuffer");
    viewport.readPixels(subRect, Pixel.Selector.Feature, (buf) => {
      expect(buf?.getPixel(px, py).elementId).toBe(dec.pickable?.id);
    });
    expect(createFboSpy).toHaveBeenCalledTimes(0);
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
