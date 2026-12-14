/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dispose } from "@itwin/core-bentley";
import { Transform } from "@itwin/core-geometry";
import { EmptyLocalization, FeatureAppearanceProvider, HiddenLine, RenderMode, ViewFlagOverrides } from "@itwin/core-common";
import { IModelApp } from "../../../IModelApp";
import { ViewRect } from "../../../common/ViewRect";
import { createEmptyRenderPlan } from "../../../internal/render/RenderPlan";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { DepthBias, GraphicBranch } from "../../../render/GraphicBranch";
import { Scene } from "../../../render/Scene";
import { Branch } from "../../../internal/render/webgl/Graphic";
import { Target } from "../../../internal/render/webgl/Target";
import { RenderPass } from "../../../internal/render/webgl/RenderFlags";
import { IModelDisplayReference } from "../../../IModelDisplayReference";
import { SpatialViewState } from "../../../SpatialViewState";
import { IModelConnection } from "../../../IModelConnection";
import { createBlankConnection } from "../../createBlankConnection";

describe("BranchState", () => {
  let primaryIModel: IModelConnection;
  let linkedIModel: IModelConnection;
  let secondLinkedIModel: IModelConnection;

  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    primaryIModel = createBlankConnection("primary");
    linkedIModel = createBlankConnection("linked");
    secondLinkedIModel = createBlankConnection("second-linked");
  });

  afterAll(async () => {
    await secondLinkedIModel.close();
    await linkedIModel.close();
    await primaryIModel.close();
    await IModelApp.shutdown();
  });

  function makeTarget(): Target {
    const target = IModelApp.renderSystem.createOffscreenTarget(new ViewRect(0, 0, 100, 50)) as Target;
    const plan = { ...createEmptyRenderPlan() };
    plan.viewFlags = plan.viewFlags.override({ renderMode: RenderMode.SmoothShade, transparency: true });
    target.changeRenderPlan(plan);
    return target;
  }

  function makeBranch(iModelRef: IModelDisplayReference | undefined, viewFlagOverrides?: ViewFlagOverrides, hline?: HiddenLine.Settings): Branch {
    const branch = new GraphicBranch();
    if (viewFlagOverrides)
      branch.setViewFlagOverrides(viewFlagOverrides);

    const graphic = IModelApp.renderSystem.createGraphicBranch(branch, Transform.identity, { iModelRef, hline });
    expect(graphic).toBeInstanceOf(Branch);
    return graphic as Branch;
  }

  it("applies each reference's view flag and hidden-line overrides at its rendering boundary", () => {
    const view = SpatialViewState.createBlank(primaryIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    const refs = view.iModelRefs;
    const hiddenLineRef = refs.link({
      iModel: linkedIModel,
      overrides: {
        viewFlags: { renderMode: RenderMode.HiddenLine },
        hiddenLineSettings: HiddenLine.Settings.fromJSON({ visible: { width: 3 } }),
      },
    });
    const wireframeRef = refs.link({
      iModel: secondLinkedIModel,
      overrides: { viewFlags: { renderMode: RenderMode.Wireframe } },
    });

    const target = makeTarget();
    try {
      const viewEdgeSettings = target.currentBranch.edgeSettings;
      expect(target.currentBranch.viewFlags.renderMode).toBe(RenderMode.SmoothShade);

      // The primary reference has no overrides - its branches inherit the view's state.
      target.pushBranch(makeBranch(refs.primary));
      expect(target.currentBranch.viewFlags.renderMode).toBe(RenderMode.SmoothShade);
      expect(target.currentBranch.edgeSettings).toBe(viewEdgeSettings);
      target.popBranch();

      // A linked reference's overrides apply to its branches...
      target.pushBranch(makeBranch(hiddenLineRef));
      let state = target.currentBranch;
      expect(state.viewFlags.renderMode).toBe(RenderMode.HiddenLine);
      expect(state.edgeSettings.getWeight(RenderPass.OpaqueGeneral, state.viewFlags)).toBe(3);
      target.popBranch();

      // ...and are restored when the branch is popped.
      state = target.currentBranch;
      expect(state.viewFlags.renderMode).toBe(RenderMode.SmoothShade);
      expect(state.edgeSettings).toBe(viewEdgeSettings);

      // Two references with different modes and styles each get their own state, including at nested boundaries.
      target.pushBranch(makeBranch(wireframeRef));
      expect(target.currentBranch.viewFlags.renderMode).toBe(RenderMode.Wireframe);
      expect(target.currentBranch.edgeSettings).toBe(viewEdgeSettings);

      target.pushBranch(makeBranch(hiddenLineRef));
      state = target.currentBranch;
      expect(state.viewFlags.renderMode).toBe(RenderMode.HiddenLine);
      expect(state.edgeSettings.getWeight(RenderPass.OpaqueGeneral, state.viewFlags)).toBe(3);
      target.popBranch();

      expect(target.currentBranch.viewFlags.renderMode).toBe(RenderMode.Wireframe);
      target.popBranch();

      refs.unlink(hiddenLineRef);
      refs.unlink(wireframeRef);
    } finally {
      dispose(target);
    }
  });

  it("applies the branch's own overrides on top of the reference's defaults", () => {
    const view = SpatialViewState.createBlank(primaryIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    const refs = view.iModelRefs;
    const linkedRef = refs.link({
      iModel: linkedIModel,
      overrides: {
        viewFlags: { renderMode: RenderMode.HiddenLine },
        hiddenLineSettings: HiddenLine.Settings.fromJSON({ visible: { width: 3 } }),
      },
    });

    const target = makeTarget();
    try {
      // Model/section overrides supplied by the branch itself take precedence over the reference's defaults.
      const sectionHline = HiddenLine.Settings.fromJSON({ visible: { width: 5 } });
      target.pushBranch(makeBranch(linkedRef, { renderMode: RenderMode.SolidFill }, sectionHline));
      const state = target.currentBranch;
      expect(state.viewFlags.renderMode).toBe(RenderMode.SolidFill);
      expect(state.edgeSettings.getWeight(RenderPass.OpaqueGeneral, state.viewFlags)).toBe(5);
      target.popBranch();

      refs.unlink(linkedRef);
    } finally {
      dispose(target);
    }
  });

  it("resolves a branch's symbology overrides from its source reference when drawn", () => {
    const view = SpatialViewState.createBlank(primaryIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    const refs = view.iModelRefs;
    const linkedRef = refs.link({ iModel: linkedIModel });

    const target = makeTarget();
    try {
      target.changePrimaryIModelRef(refs.primary);
      const rootOverrides = new FeatureSymbology.Overrides();
      target.overrideFeatureSymbology(rootOverrides);

      const provider: FeatureAppearanceProvider = { getFeatureAppearance: (ovrs, ...args) => ovrs.getAppearance(...args) };
      const pushSourced = (source: IModelDisplayReference | undefined, overrides?: FeatureSymbology.Overrides) => {
        const branch = new GraphicBranch();
        branch.symbologyOverridesSource = source;
        branch.symbologyOverrides = overrides;
        target.pushBranch(IModelApp.renderSystem.createGraphicBranch(branch, Transform.identity, { iModelRef: source ?? refs.primary }) as Branch);
      };

      target.pushBranch(IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { iModelRef: refs.primary, appearanceProvider: provider }) as Branch);

      // A linked reference's overrides replace the enclosing branch's, along with its appearance provider.
      pushSourced(linkedRef);
      const linkedOverrides = target.currentFeatureSymbologyOverrides;
      expect(linkedOverrides).toBe(linkedRef.getSymbologyOverrides());
      expect(target.currentBranch.appearanceProvider).toBeUndefined();
      target.popBranch();

      // Every branch in the scene shares one snapshot until the scene changes.
      linkedRef.invalidateSymbologyOverrides();
      pushSourced(linkedRef);
      expect(target.currentFeatureSymbologyOverrides).toBe(linkedOverrides);
      target.popBranch();
      target.changeScene(new Scene());
      pushSourced(linkedRef);
      expect(target.currentFeatureSymbologyOverrides).not.toBe(linkedOverrides);
      expect(target.currentFeatureSymbologyOverrides).toBe(linkedRef.getSymbologyOverrides());
      target.popBranch();

      // The primary's overrides are the target's own, so its branches keep the enclosing appearance provider.
      pushSourced(refs.primary);
      expect(target.currentFeatureSymbologyOverrides).toBe(rootOverrides);
      expect(target.currentBranch.appearanceProvider).toBe(provider);
      target.popBranch();

      // Overrides supplied by the branch itself take precedence.
      const explicit = new FeatureSymbology.Overrides();
      pushSourced(linkedRef, explicit);
      expect(target.currentFeatureSymbologyOverrides).toBe(explicit);
      target.popBranch();

      target.popBranch();
      refs.unlink(linkedRef);
    } finally {
      dispose(target);
    }
  });

  it("composes reference overrides with the previous state rather than replacing it", () => {
    const view = SpatialViewState.createBlank(primaryIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    const refs = view.iModelRefs;
    const linkedRef = refs.link({
      iModel: linkedIModel,
      overrides: { viewFlags: { renderMode: RenderMode.HiddenLine } },
    });

    const target = makeTarget();
    try {
      // Simulate a baseline established by an enclosing pass or branch - e.g., transparency forced off.
      target.pushBranch(makeBranch(undefined, { transparency: false }));
      expect(target.currentBranch.viewFlags.transparency).toBe(false);

      // Crossing a reference boundary applies only the flags the reference explicitly overrides.
      target.pushBranch(makeBranch(linkedRef));
      expect(target.currentBranch.viewFlags.renderMode).toBe(RenderMode.HiddenLine);
      expect(target.currentBranch.viewFlags.transparency).toBe(false);

      target.popBranch();
      target.popBranch();

      refs.unlink(linkedRef);
    } finally {
      dispose(target);
    }
  });

  it("propagates and inherits depthBias across nested branches", () => {
    const target = makeTarget();
    try {
      expect(target.currentBranch.depthBias).toBeUndefined();

      const outer = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { depthBias: { pixels: 3, maxMeters: 1.5, slopeScale: 2, direction: { x: 0, y: 0, z: 1 } } }) as Branch;
      const inherited = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity) as Branch;
      const overridden = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { depthBias: 4 }) as Branch;

      target.pushBranch(outer);
      expect(target.currentBranch.depthBias).toEqual({ pixels: 3, maxMeters: 1.5, slopeScale: 2, direction: { x: 0, y: 0, z: 1 } });

      target.pushBranch(inherited);
      expect(target.currentBranch.depthBias).toEqual({ pixels: 3, maxMeters: 1.5, slopeScale: 2, direction: { x: 0, y: 0, z: 1 } });
      target.popBranch();

      target.pushBranch(overridden);
      expect(target.currentBranch.depthBias).toEqual({ pixels: 4 });
      target.popBranch();

      const provider = DepthBias.createAdaptive({ basePixels: 4, minMeters: 0.35, maxMeters: 1.5, direction: { x: 0, y: 0, z: 1 } });
      const adaptive = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { depthBias: provider }) as Branch;
      target.pushBranch(adaptive);
      expect(target.currentBranch.depthBias).toBe(provider);
      target.popBranch();

      target.popBranch();
      expect(target.currentBranch.depthBias).toBeUndefined();
    } finally {
      dispose(target);
    }
  });

  it("DepthBias.createAdaptive adapts pixels, slopeScale, and maxMeters to zoom and tilt", () => {
    const provider = DepthBias.createAdaptive({ basePixels: 4, minMeters: 0.35, maxMeters: 1.75, direction: { x: 0, y: 0, z: 1 } });

    const topDownMed = { ...provider({ viewZ: { x: 0, y: 0, z: 1 }, isPerspective: true, getPixelSizeAtPoint: () => 0.1 })! };
    expect(topDownMed.pixels).toBe(4);
    expect(topDownMed.slopeScale).toBe(0.5);
    expect(topDownMed.maxMeters).toBeGreaterThanOrEqual(0.35);
    expect(topDownMed.maxMeters).toBeLessThanOrEqual(1.75);
    expect(topDownMed.direction).toEqual({ x: 0, y: 0, z: 1 });

    const obliqueClose = { ...provider({ viewZ: { x: 0, y: -0.8944, z: 0.4472 }, isPerspective: true, getPixelSizeAtPoint: () => 0.02 })! };
    expect(obliqueClose.pixels).toBeGreaterThan(topDownMed.pixels);
    expect(obliqueClose.slopeScale).toBeGreaterThan(topDownMed.slopeScale!);
    expect(obliqueClose.maxMeters).toBe(0.35);

    const farZoom = { ...provider({ viewZ: { x: 0, y: 0, z: 1 }, isPerspective: true, getPixelSizeAtPoint: () => 0.8 })! };
    expect(farZoom.maxMeters).toBe(1.75);
  });

  it("DepthBias.fromChordTolerance and DepthBias.fromTile calibrate bias to tile LOD chord error", () => {
    const fineTile = DepthBias.fromTile({ radius: 10.24, maximumSize: 512 }, 0.015, { direction: { x: 0, y: 0, z: 1 } });
    // chordTolerance = 0.02m, chordPixels = 1.333 -> pixels ~= 4.0, maxMeters clamped to min 0.35
    expect(fineTile.pixels).toBeCloseTo(4.0, 1);
    expect(fineTile.maxMeters).toBe(0.35);
    expect(fineTile.slopeScale).toBe(1.0);
    expect(fineTile.direction).toEqual({ x: 0, y: 0, z: 1 });

    // Coarser parent tile temporarily shown while higher-LOD children stream in (chordTol = 0.40m, pixelSize = 0.10m)
    const coarseParent = DepthBias.fromChordTolerance({ chordTolerance: 0.40, pixelSize: 0.10 });
    expect(coarseParent.pixels).toBeCloseTo(8.0, 1);
    expect(coarseParent.maxMeters).toBeCloseTo(1.2, 2);

    // Very coarse far-zoom tile caps maxMeters at 1.75m
    const veryCoarse = DepthBias.fromChordTolerance({ chordTolerance: 2.0, pixelSize: 1.5 });
    expect(veryCoarse.maxMeters).toBe(1.75);
  });

  it("propagates and inherits cullWhenOccluded across nested branches", () => {
    const target = makeTarget();
    try {
      expect(target.currentBranch.cullWhenOccluded).toBeUndefined();

      const outer = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { cullWhenOccluded: true }) as Branch;
      const inherited = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity) as Branch;
      const explicit = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { cullWhenOccluded: { anchor: { x: 1, y: 2, z: 3 } } }) as Branch;
      const disabled = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { cullWhenOccluded: false }) as Branch;

      target.pushBranch(outer);
      expect(target.currentBranch.cullWhenOccluded).toEqual(true);

      target.pushBranch(inherited);
      expect(target.currentBranch.cullWhenOccluded).toEqual(true);
      target.popBranch();

      target.pushBranch(explicit);
      expect(target.currentBranch.cullWhenOccluded).toEqual({ anchor: { x: 1, y: 2, z: 3 } });
      target.popBranch();

      target.pushBranch(disabled);
      expect(target.currentBranch.cullWhenOccluded).toEqual(false);
      target.popBranch();

      target.popBranch();
      expect(target.currentBranch.cullWhenOccluded).toBeUndefined();
    } finally {
      dispose(target);
    }
  });
});
