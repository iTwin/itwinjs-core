/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { expectDefined, Id64String } from "@itwin/core-bentley";
import { Transform } from "@itwin/core-geometry";
import {
  BatchType, ClipStyle, ContourDisplay, FeatureAppearance, FeatureAppearanceProvider, GeometryClass, HiddenLine, RealityModelDisplaySettings, RenderMode, ViewFlagOverrides, ViewFlags,
} from "@itwin/core-common";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { ClipVolume } from "./ClipVolume";
import { Branch } from "./Graphic";
import { PlanarClassifier } from "./PlanarClassifier";
import { TextureDrape } from "./TextureDrape";
import { EdgeSettings } from "./EdgeSettings";
import { IModelDisplayReference } from "../../../IModelDisplayReference";
import { resolveIModelDisplayReference } from "../../ForeignIModelRef";

/** Supplies the symbology overrides for a branch's [GraphicBranch.symbologyOverridesSource]($frontend).
 * @internal
 */
export type SymbologyOverridesResolver = (source: IModelDisplayReference) => FeatureSymbology.Overrides;

/** Options used to construct a BranchState.
 * @internal
 */
export interface BranchStateOptions {
  readonly transform: Transform;
  viewFlags: ViewFlags;
  symbologyOverrides: FeatureSymbology.Overrides;
  clipVolume?: ClipVolume;
  readonly planarClassifier?: PlanarClassifier;
  readonly secondaryClassifiers?: PlanarClassifier[];
  readonly textureDrape?: TextureDrape;
  readonly edgeSettings: EdgeSettings;
  iModelRef?: IModelDisplayReference;
  /** Whether the graphics in this branch are 2d or 3d.
   * Sometimes we draw 3d orthographic views in the context of a 2d view (e.g., sheet view attachments).
   * Currently this only affects the logic for discarding surfaces (in 2d, we relay on display priority to enforce draw order between different elements;
   * in 3d we use the pick buffers.
   */
  is3d: boolean;
  frustumScale?: { x: number, y: number };
  readonly appearanceProvider?: FeatureAppearanceProvider;
  readonly realityModelDisplaySettings?: RealityModelDisplaySettings;
  forceViewCoords?: boolean;
  readonly viewAttachmentId?: Id64String;
  readonly inSectionDrawingAttachment?: boolean;
  groupNodeId?: number;
  /** If true, the view's [DisplayStyleSettings.clipStyle]($common) will be disabled for this branch.
   * No [ClipStyle.insideColor]($common), [ClipStyle.outsideColor]($common), or [ClipStyle.intersectionStyle]($common) will be applied.
   */
  disableClipStyle?: true;
  /** The clip style of the iModel display reference being drawn. If undefined, the target's [[RenderPlan.clipStyle]] applies. */
  readonly clipStyle?: ClipStyle;
  contourLine?: ContourDisplay;
  /** View flags required by an auxiliary render pass (e.g., solar shadows or planar classification), applied on top of any
   * view flag overrides supplied by iModel display references or branches. Inherited by child branches.
   */
  forcedViewFlags?: ViewFlagOverrides;
}

/**
 * Represents a branch node in the scene graph, with associated view flags and transform to be applied to
 * all sub-nodes of the branch.
 * @internal
 */
export class BranchState {
  private readonly _opts: BranchStateOptions;

  public get transform() { return this._opts.transform; }
  public get viewFlags() { return this._opts.viewFlags; }
  public set viewFlags(vf: ViewFlags) { this._opts.viewFlags = vf.normalize(); }
  public get clipVolume() { return this._opts.clipVolume; }
  public get forceViewCoords(): boolean { return true === this._opts.forceViewCoords; }
  public get planarClassifier() { return this._opts.planarClassifier; }
  public get textureDrape() { return this._opts.textureDrape; }
  public get edgeSettings() { return this._opts.edgeSettings; }
  public get iModelRef() { return this._opts.iModelRef; }
  public set iModelRef(ref: IModelDisplayReference | undefined) { this._opts.iModelRef = ref; }
  public get is3d() { return this._opts.is3d; }
  public get frustumScale() { return expectDefined(this._opts.frustumScale); }
  public get appearanceProvider() { return this._opts.appearanceProvider; }
  public get secondaryClassifiers() { return this._opts.secondaryClassifiers; }
  public get realityModelDisplaySettings() { return this._opts.realityModelDisplaySettings; }
  public get viewAttachmentId() { return this._opts.viewAttachmentId; }
  public get inSectionDrawingAttachment() { return this._opts.inSectionDrawingAttachment; }
  public get groupNodeId() { return this._opts.groupNodeId; }
  public get disableClipStyle() { return this._opts.disableClipStyle; }
  public get clipStyle() { return this._opts.clipStyle; }
  public get contourLine() { return this._opts.contourLine; }
  public get forcedViewFlags() { return this._opts.forcedViewFlags; }

  public get symbologyOverrides() {
    return this._opts.symbologyOverrides;
  }
  public set symbologyOverrides(ovrs: FeatureSymbology.Overrides) {
    this._opts.symbologyOverrides = ovrs;
  }

  public changeRenderPlan(viewFlags: ViewFlags, is3d: boolean, hline: HiddenLine.Settings | undefined, contour?: ContourDisplay, forcedViewFlags?: ViewFlagOverrides): void {
    this.viewFlags = viewFlags;
    this._opts.is3d = is3d;
    this.edgeSettings.init(hline);
    this._opts.contourLine = contour;
    this._opts.forcedViewFlags = forcedViewFlags;
  }

  /** Create a BranchState from a Branch. Any properties not explicitly specified by the new Branch are inherited from the previous BranchState. */
  public static fromBranch(prev: BranchState, branch: Branch, resolveSymbologyOverrides?: SymbologyOverridesResolver): BranchState {
    // Resolve the deprecated GraphicBranchOptions.iModel / transformFromIModel attribution now that the view's iModel
    // references are accessible through the previous state's reference. The legacy fields were inherited independently:
    // a child branch could supply only transformFromIModel, inheriting the parent's iModel - so an explicit legacy
    // transform resolves against the child's explicit legacy iModel, falling back to the inherited reference's iModel.
    let branchIModelRef = branch.iModelRef;
    if (!branchIModelRef && prev.iModelRef) {
      const legacyIModel = branch.legacyIModel ?? (branch.legacyTransformFromIModel ? prev.iModelRef.iModel : undefined);
      if (legacyIModel && (legacyIModel !== prev.iModelRef.iModel || branch.legacyTransformFromIModel))
        branchIModelRef = resolveIModelDisplayReference(prev.iModelRef.parent, legacyIModel, branch.legacyTransformFromIModel);
    }

    // At the boundary of an iModel display reference, apply the reference's view flag and hidden-line overrides as
    // defaults beneath the branch's own (e.g., per-model or section-cut) overrides. Like the branch's overrides, the
    // reference's overrides compose with the previous state. Flags required by an auxiliary pass are reapplied last.
    const refViewFlags = branchIModelRef?.overrides.viewFlags;
    const baseViewFlags = refViewFlags ? prev.viewFlags.override(refViewFlags) : prev.viewFlags;
    const forcedViewFlags = prev.forcedViewFlags;
    const branchViewFlags = branch.branch.getViewFlags(baseViewFlags);
    const refHiddenLine = branchIModelRef?.isSpatial() ? branchIModelRef.overrides.hiddenLineSettings : undefined;

    // Overrides supplied by the branch replace the enclosing branch's; otherwise its source reference's overrides are looked up now.
    const ownOverrides = branch.branch.symbologyOverrides;
    const source = ownOverrides ? undefined : branch.branch.symbologyOverridesSource;
    const sourceOverrides = source ? resolveSymbologyOverrides?.(source) : undefined;
    const replacesOverrides = undefined !== ownOverrides || (undefined !== sourceOverrides && sourceOverrides !== prev.symbologyOverrides);
    return new BranchState({
      viewFlags: forcedViewFlags ? branchViewFlags.override(forcedViewFlags) : branchViewFlags,
      forcedViewFlags,
      transform: prev.transform.multiplyTransformTransform(branch.localToWorldTransform),
      symbologyOverrides: ownOverrides ?? sourceOverrides ?? prev.symbologyOverrides,
      iModelRef: branchIModelRef ?? prev.iModelRef,
      planarClassifier: (undefined !== branch.planarClassifier && undefined !== branch.planarClassifier.texture) ? branch.planarClassifier : prev.planarClassifier,
      textureDrape: branch.textureDrape ?? prev.textureDrape,
      clipVolume: branch.clips,
      forceViewCoords: prev.forceViewCoords,
      edgeSettings: branch.edgeSettings ?? (refHiddenLine ? EdgeSettings.create(refHiddenLine) : prev.edgeSettings),
      is3d: branch.frustum?.is3d ?? prev.is3d,
      frustumScale: branch.frustum?.scale ?? prev.frustumScale,
      secondaryClassifiers: branch.secondaryClassifiers ?? prev.secondaryClassifiers,
      // The branch can augment the symbology overrides. If it doesn't want to, allow its parent to do so, unless this branch supplies its own symbology overrides.
      appearanceProvider: branch.appearanceProvider ?? (replacesOverrides ? undefined : prev.appearanceProvider),
      realityModelDisplaySettings: branch.branch.realityModelDisplaySettings ?? prev.realityModelDisplaySettings,
      viewAttachmentId: branch.viewAttachmentId ?? prev.viewAttachmentId,
      inSectionDrawingAttachment: branch.inSectionDrawingAttachment ?? prev.inSectionDrawingAttachment,
      groupNodeId: branch.branch.groupNodeId ?? prev.groupNodeId,
      disableClipStyle: branch.disableClipStyle ?? prev.disableClipStyle,
      clipStyle: branchIModelRef?.activeClipStyle ?? prev.clipStyle,
      contourLine: branch.contourLine ?? (branchIModelRef?.isSpatial() ? branchIModelRef.activeContours : prev.contourLine),
    });
  }

  public getFeatureAppearance(overrides: FeatureSymbology.Overrides, elemLo: number, elemHi: number, subcatLo: number, subcatHi: number, geomClass: GeometryClass, modelLo: number, modelHi: number, type: BatchType, animationNodeId: number): FeatureAppearance | undefined {
    if (this._opts.appearanceProvider)
      return this._opts.appearanceProvider.getFeatureAppearance(overrides, elemLo, elemHi, subcatLo, subcatHi, geomClass, modelLo, modelHi, type, animationNodeId);

    return overrides.getAppearance(elemLo, elemHi, subcatLo, subcatHi, geomClass, modelLo, modelHi, type, animationNodeId);
  }

  public static createForDecorations(): BranchState {
    const viewFlags = new ViewFlags({ renderMode: RenderMode.SmoothShade, lighting: false, whiteOnWhiteReversal: false });
    const symbologyOverrides = new FeatureSymbology.Overrides();
    symbologyOverrides.ignoreSubCategory = true;
    return new BranchState({
      viewFlags,
      transform: Transform.createIdentity(),
      symbologyOverrides,
      edgeSettings: EdgeSettings.create(undefined),
      is3d: true,
    });
  }

  public withViewCoords(): BranchState {
    return new BranchState({ ...this._opts, forceViewCoords: true });
  }

  public constructor(opts: BranchStateOptions) {
    if (!opts.frustumScale)
      opts.frustumScale = { x: 1, y: 1 };

    this._opts = opts;
    this._opts.viewFlags = this._opts.viewFlags.normalize();
  }
}
