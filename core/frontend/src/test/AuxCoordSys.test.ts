/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ColorDef, EmptyLocalization } from "@itwin/core-common";
import { ACSDisplayOptions, AuxCoordSystemState } from "../AuxCoordSys";
import { DecorationsCache } from "../DecorationsCache";
import { IModelApp } from "../IModelApp";
import { Branch, GraphicOwner } from "../internal/render/webgl/Graphic";
import { Decorations } from "../render/Decorations";
import { StandardViewId } from "../StandardView";
import { DecorateContext } from "../ViewContext";
import { ScreenViewport } from "../Viewport";
import { openBlankViewport } from "./openBlankViewport";

describe("AuxCoordSystemState.display", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());
  afterEach(() => vi.restoreAllMocks());

  const active = ACSDisplayOptions.Active | ACSDisplayOptions.CheckVisible;

  function draw(viewport: ScreenViewport, output: Decorations) {
    viewport.view.auxiliaryCoordinateSystem.display(DecorateContext.create({ viewport, output }), active);
    const graphic = output.worldOverlay!.at(-1) as Branch;
    expect(graphic.isPickable).toBe(false);
    expect(graphic.branch.ownsEntries).toBe(false);
    const owner = graphic.branch.entries[0];
    expect(owner).toBeInstanceOf(GraphicOwner);
    return { graphic, owner: owner as GraphicOwner };
  }

  it("translates the clamped origin on pan and keeps replaced graphics alive until the last decoration is released", () => {
    using vp = openBlankViewport({ width: 256, height: 256 });
    const acs = vp.view.auxiliaryCoordinateSystem;
    acs.setOrigin({ x: -1, y: -1, z: 0.5 });
    const origin = acs.getOrigin();
    expect(AuxCoordSystemState.isOriginInView(origin, vp, true)).toBe(false);
    using first = new Decorations();
    const initial = draw(vp, first);
    const dispose = vi.spyOn(initial.owner, "disposeGraphic");

    vp.scroll({ x: 0, y: 16 });
    const adjusted = acs.getOrigin();
    expect(AuxCoordSystemState.isOriginInView(adjusted, vp, true)).toBe(false);
    expect(adjusted.isExactEqual(origin)).toBe(false);
    using second = new Decorations();
    const panned = draw(vp, second);
    expect(panned.owner).toBe(initial.owner);
    expect(panned.graphic).not.toBe(initial.graphic);
    expect(panned.graphic.localToWorldTransform.multiplyPoint3d(origin).isAlmostEqual(adjusted)).toBe(true);

    vp.displayStyle.backgroundColor = ColorDef.red;
    using third = new Decorations();
    const replacement = draw(vp, third);
    expect(replacement.owner).not.toBe(initial.owner);
    const disposeReplacement = vi.spyOn(replacement.owner, "disposeGraphic");
    first[Symbol.dispose]();
    expect(dispose).not.toHaveBeenCalled();
    second[Symbol.dispose]();
    expect(dispose).toHaveBeenCalledOnce();
    third[Symbol.dispose]();
    expect(disposeReplacement).not.toHaveBeenCalled();
    vp[Symbol.dispose]();
    expect(disposeReplacement).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("keeps identical active axes independent between viewports", () => {
    using first = openBlankViewport();
    using second = openBlankViewport();
    using output1 = new Decorations();
    using output2 = new Decorations();
    const a = draw(first, output1);
    const b = draw(second, output2);
    expect(a.owner).not.toBe(b.owner);
    const dispose = vi.spyOn(a.owner, "disposeGraphic");
    first[Symbol.dispose]();
    expect(dispose).not.toHaveBeenCalled();
    output1[Symbol.dispose]();
    expect(dispose).toHaveBeenCalledOnce();
    expect(draw(second, output2).owner).toBe(b.owner);
  });

  it("rebuilds for a changed stroke tolerance, aspect skew or view rotation", () => {
    using vp = openBlankViewport();
    using output = new Decorations();
    const initial = draw(vp, output);
    vi.spyOn(vp.target, "adjustPixelSizeForLOD").mockImplementation((size) => size * 3);
    const lod = draw(vp, output);
    expect(lod.owner).not.toBe(initial.owner);
    vp.view.setAspectRatioSkew(2);
    const skewed = draw(vp, output);
    expect(skewed.owner).not.toBe(lod.owner);
    vp.view.setStandardRotation(StandardViewId.Iso);
    vp.synchWithView();
    expect(draw(vp, output).owner).not.toBe(skewed.owner);
  });

  it("does not cache dynamics, inactive systems, custom contexts or perspective views", () => {
    using viewport = openBlankViewport();
    using output = new Decorations();
    const context = DecorateContext.create({ viewport, output });
    const createOwner = vi.spyOn(context.renderSystem, "createGraphicOwner");
    const acs = viewport.view.auxiliaryCoordinateSystem;
    acs.display(context, ACSDisplayOptions.Active | ACSDisplayOptions.Dynamics);
    AuxCoordSystemState.createNew("", viewport.iModel).display(context, active);
    class CustomContext extends DecorateContext { }
    acs.display(new CustomContext(viewport, output, new DecorationsCache()), active);
    vi.spyOn(viewport, "isCameraOn", "get").mockReturnValue(true);
    acs.display(context, active);
    expect(output.worldOverlay).toHaveLength(4);
    expect(createOwner).not.toHaveBeenCalled();
  });
});
