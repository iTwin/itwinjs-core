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
import { GraphicBranch } from "../../../render/GraphicBranch";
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

  it("applies flags forced by an auxiliary pass on top of reference and branch overrides", () => {
    const view = SpatialViewState.createBlank(primaryIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    const refs = view.iModelRefs;
    const linkedRef = refs.link({
      iModel: linkedIModel,
      overrides: { viewFlags: { renderMode: RenderMode.Wireframe, transparency: true, clipVolume: false } },
    });

    const target = makeTarget();
    try {
      // Simulate a pass like the solar shadow map, which requires smooth shading without transparency.
      const forced = { renderMode: RenderMode.SmoothShade, transparency: false };
      target.uniforms.branch.changeRenderPlan(target.currentViewFlags.copy(forced), target.plan.is3d, undefined, undefined, forced);

      // The reference's overrides apply only to flags the pass doesn't require.
      target.pushBranch(makeBranch(linkedRef));
      let vf = target.currentBranch.viewFlags;
      expect(vf.renderMode).toBe(RenderMode.SmoothShade);
      expect(vf.transparency).toBe(false);
      expect(vf.clipVolume).toBe(false);

      // Likewise for a branch's own overrides.
      target.pushBranch(makeBranch(undefined, { transparency: true, lighting: true }));
      vf = target.currentBranch.viewFlags;
      expect(vf.transparency).toBe(false);
      expect(vf.lighting).toBe(true);

      target.popBranch();
      target.popBranch();

      // Restoring the render plan after the pass drops the forced flags.
      target.changeRenderPlan(target.plan);
      target.pushBranch(makeBranch(linkedRef));
      vf = target.currentBranch.viewFlags;
      expect(vf.renderMode).toBe(RenderMode.Wireframe);
      expect(vf.transparency).toBe(true);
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
});
