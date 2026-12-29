/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert, dispose, expectDefined, Id64, Id64String } from "@itwin/core-bentley";
import { FeatureAppearanceProvider, PackedFeature, RenderFeatureTable } from "@itwin/core-common";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { WebGLDisposable } from "./Disposable";
import { LineCode } from "./LineCode";
import { GL } from "./GL";
import { UniformHandle } from "./UniformHandle";
import { EmphasisFlags, TextureUnit } from "./RenderFlags";
import { sync, SyncObserver } from "./Sync";
import { System } from "./System";
import { Hilites, Target } from "./Target";
import { Texture2DDataUpdater, Texture2DHandle, TextureHandle } from "./Texture";
import { BatchOptions } from "../../../common/render/BatchOptions";
import { DisplayParams } from "../../../common/internal/render/DisplayParams";
import { OvrFlags } from "../../../common/internal/render/OvrFlags";
import { computeDimensions } from "../../../common/internal/render/VertexTable";
import { IModelConnection } from "../../../IModelConnection";
import { hiliteVersions } from "../../HiliteChanges";
import type { BranchState } from "./BranchState";

export function isFeatureHilited(feature: PackedFeature, hilites: Hilites, isModelHilited: boolean): boolean {
  if (hilites.isEmpty)
    return false;

  if ("union" === hilites.modelSubCategoryMode)
    return isModelHilited || hilites.elements.hasPair(feature.elementId) || hilites.subcategories.hasPair(feature.subCategoryId);

  return hilites.elements.hasPair(feature.elementId) || (isModelHilited && hilites.subcategories.hasPair(feature.subCategoryId));
}

/** @internal */
export type FeatureOverridesCleanup = () => void;

/** The flashed features applicable to a batch's iModel. Additional flashed elements only exist alongside a primary flashed element. */
interface FlashedFeatures {
  readonly primary: Id64.Uint32Pair;
  readonly additional?: Id64.Uint32Set;
}

function isFeatureFlashed(elementId: Id64.Uint32Pair, flashed: FlashedFeatures): boolean {
  if (elementId.lower === flashed.primary.lower && elementId.upper === flashed.primary.upper)
    return true;

  return undefined !== flashed.additional && flashed.additional.hasPair(elementId);
}

const scratchPackedFeature = PackedFeature.createWithIndex();
const emptyPickExclusions = new Id64.Uint32Set();

/** @internal */
export class FeatureOverrides implements WebGLDisposable {
  public readonly target: Target;
  private readonly _options: BatchOptions;
  private readonly _iModel: IModelConnection;
  private _lut?: Texture2DHandle;
  private _lutData?: Uint8Array;
  private _mostRecentSymbologyOverrides?: FeatureSymbology.Overrides;
  private _lastFlashId?: Id64String;
  private readonly _additionalFlashedSyncObserver: SyncObserver = {};
  private readonly _hiliteSyncObserver: SyncObserver = {};
  private readonly _pickExclusionsSyncObserver: SyncObserver = {};
  private _anyOverridden = true;
  private _allHidden = true;
  private _anyTranslucent = true;
  private _anyViewIndependentTranslucent = true;
  private _anyOpaque = true;
  private _anyHilited = true;
  private _lutParams = new Float32Array(2);
  private _uniformSymbologyFlags: EmphasisFlags = EmphasisFlags.None;
  private _cleanup?: FeatureOverridesCleanup;

  public get anyOverridden() { return this._anyOverridden; }
  public get allHidden() { return this._allHidden; }
  public get anyTranslucent() { return this._anyTranslucent; }
  public get anyViewIndependentTranslucent() { return this._anyViewIndependentTranslucent; }
  public get anyOpaque() { return this._anyOpaque; }
  public get anyHilited() { return this._anyHilited; }

  /** For tests. */
  public get lutData(): Uint8Array | undefined { return this._lutData; }
  public get byteLength(): number { return undefined !== this._lut ? this._lut.bytesUsed : 0; }
  public get isUniform() { return 3 === this._lutParams[0] && 1 === this._lutParams[1]; }

  private updateUniformSymbologyFlags(): void {
    this._uniformSymbologyFlags = EmphasisFlags.None;
    if (!this.isUniform || !this._lutData)
      return;

    let flags = expectDefined(this._lutData[0]);
    if (0 !== (flags & OvrFlags.Flashed))
      this._uniformSymbologyFlags |= EmphasisFlags.Flashed;

    if (0 !== (flags & OvrFlags.NonLocatable))
      this._uniformSymbologyFlags |= EmphasisFlags.NonLocatable;

    if (!this._anyHilited)
      return;

    flags = expectDefined(this._lutData[1]) << 8;
    if (0 !== (flags & OvrFlags.Hilited))
      this._uniformSymbologyFlags |= EmphasisFlags.Hilite;

    if (0 !== (flags & OvrFlags.Emphasized))
      this._uniformSymbologyFlags |= EmphasisFlags.Emphasized;
  }

  public getUniformOverrides(): Uint8Array {
    assert(this.isUniform);
    return expectDefined(this._lutData);
  }

  private updateTexture(updater: Texture2DDataUpdater): void {
    // BatchUniforms never binds an override texture until a feature is overridden.
    if (this._lut) {
      this._lut.update(updater);
    } else if (this._anyOverridden) {
      this._lut = TextureHandle.createForData(this._lutParams[0], this._lutParams[1], updater.data, true, GL.Texture.WrapMode.ClampToEdge);
      this._lutData = this._lut?.dataBytes; // Undefined if the context was lost.
    } else {
      this._lutData = updater.data;
    }

    this.updateUniformSymbologyFlags();
  }

  private getFlashedFeatures(): FlashedFeatures | undefined {
    if (true === this._options.noFlash)
      return undefined;

    const flashedElem = this.target.flashedElem;
    if (flashedElem?.iModel !== this._iModel)
      return undefined;

    return { primary: flashedElem.idPair, additional: this.target.additionalFlashedIds };
  }

  private _initialize(provider: FeatureAppearanceProvider, map: RenderFeatureTable, ovrs: FeatureSymbology.Overrides, pickExcludes: Id64.Uint32Set, hilite: Hilites, flashed?: FlashedFeatures): void {
    const nFeatures = map.numFeatures;
    const dims = computeDimensions(nFeatures, 3, 0, System.instance.maxTextureSize);
    const width = dims.width;
    const height = dims.height;
    assert(width * height >= nFeatures);

    this._lutParams[0] = width;
    this._lutParams[1] = height;

    const updater = new Texture2DDataUpdater(new Uint8Array(width * height * 4));
    this.buildLookupTable(provider, updater, map, ovrs, pickExcludes, flashed, hilite);
    this.updateTexture(updater);
  }

  private _update(provider: FeatureAppearanceProvider, map: RenderFeatureTable, data: Uint8Array, pickExcludes: Id64.Uint32Set | undefined, flashed?: FlashedFeatures, hilites?: Hilites, ovrs?: FeatureSymbology.Overrides) {
    const updater = new Texture2DDataUpdater(data);

    if (undefined === ovrs) {
      this.updateFlashedAndHilited(updater, map, pickExcludes, flashed, hilites);
    } else {
      assert(undefined !== hilites);
      this.buildLookupTable(provider, updater, map, ovrs, pickExcludes, flashed, hilites);
    }

    this.updateTexture(updater);
  }

  private setTransparency(transparency: number, viewDependentTransparency: true | undefined, data: Texture2DDataUpdater, transparencyByteIndex: number, curFlags: OvrFlags): OvrFlags {
    // transparency in range [0, 1]...convert to byte and invert so 0=transparent...
    let alpha = 1.0 - transparency;
    alpha = Math.floor(0xff * alpha + 0.5);
    if ((0xff - alpha) < DisplayParams.minTransparency)
      alpha = 0xff;

    data.setByteAtIndex(transparencyByteIndex, alpha);
    if (0xff === alpha) {
      this._anyOpaque = true;
    } else {
      this._anyTranslucent = true;
      if (!viewDependentTransparency) {
        curFlags |= OvrFlags.ViewIndependentTransparency;
        this._anyViewIndependentTranslucent = true;
      }
    }

    return curFlags;
  }

  private buildLookupTable(
    provider: FeatureAppearanceProvider,
    data: Texture2DDataUpdater,
    map: RenderFeatureTable,
    ovr: FeatureSymbology.Overrides,
    pickExclude: Id64.Uint32Set | undefined,
    flashed: FlashedFeatures | undefined,
    hilites: Hilites
  ) {
    const allowHilite = true !== this._options.noHilite;
    const allowEmphasis = true !== this._options.noEmphasis;

    let isModelHilited = false;
    const prevModelId = { lower: -1, upper: -1 };

    this._anyOpaque = this._anyTranslucent = this._anyViewIndependentTranslucent = this._anyHilited = false;

    let nHidden = 0;
    let nOverridden = 0;

    // NB: We currently use 3 RGBA values per feature as follows:
    //  [0]
    //      RG = override flags (see OvrFlags enum)
    //      B = line code
    //      A = line weight (if we need an extra byte in future, could combine code+weight into a single byte).
    //  [1]
    //      RGB = rgb
    //      A = alpha
    //  [2]
    //      RGB = line rgb
    //      A = line alpha
    for (const feature of map.iterable(scratchPackedFeature)) {
      const i = feature.index;
      const dataIndex = i * 4 * 3;

      if (prevModelId.lower !== feature.modelId.lower || prevModelId.upper !== feature.modelId.upper) {
        prevModelId.lower = feature.modelId.lower;
        prevModelId.upper = feature.modelId.upper;
        isModelHilited = allowHilite && hilites.models.hasPair(feature.modelId);
      }

      const app = provider.getFeatureAppearance(
        ovr,
        feature.elementId.lower, feature.elementId.upper,
        feature.subCategoryId.lower, feature.subCategoryId.upper,
        feature.geometryClass,
        feature.modelId.lower, feature.modelId.upper,
        map.type, feature.animationNodeId);

      // NB: If the appearance is fully transparent, then:
      //  - For normal ("primary") models, getAppearance() returns undefined.
      //  - For classifier models, getAppearance() returns the appearance, and classification shader will discard fully-transparent classified pixels.
      // (The latter is how we clip the classified model using the classifiers).
      if (undefined === app) {
        // The feature is not visible. We don't care about any of the other overrides, because we're not going to render it.
        data.setOvrFlagsAtIndex(dataIndex, OvrFlags.Visibility);
        nHidden++;
        nOverridden++;
        continue;
      }

      let flags = app.nonLocatable ? OvrFlags.NonLocatable : OvrFlags.None;
      if (allowHilite && isFeatureHilited(feature, hilites, isModelHilited)) {
        flags |= OvrFlags.Hilited;
        this._anyHilited = true;
      }

      if (allowEmphasis && app.emphasized) {
        flags |= OvrFlags.Emphasized;
        this._anyHilited = true;
      }

      if (app.overridesRgb && app.rgb) {
        flags |= OvrFlags.Rgb;
        const rgb = app.rgb;
        data.setByteAtIndex(dataIndex + 4, rgb.r);
        data.setByteAtIndex(dataIndex + 5, rgb.g);
        data.setByteAtIndex(dataIndex + 6, rgb.b);
      }

      if (undefined !== app.transparency) {
        flags |= OvrFlags.Alpha;
        flags = this.setTransparency(app.transparency, app.viewDependentTransparency, data, dataIndex + 7, flags);
      }

      const lineRgb = app.getLineRgb();
      if (lineRgb) {
        flags |= OvrFlags.LineRgb;
        data.setByteAtIndex(dataIndex + 8, lineRgb.r);
        data.setByteAtIndex(dataIndex + 9, lineRgb.g);
        data.setByteAtIndex(dataIndex + 10, lineRgb.b);
      }

      const lineTransp = app.getLineTransparency();
      if (undefined !== lineTransp) {
        flags |= OvrFlags.LineAlpha;
        flags = this.setTransparency(lineTransp, app.viewDependentTransparency, data, dataIndex + 11, flags);
      }

      if (app.overridesWeight && app.weight) {
        flags |= OvrFlags.Weight;
        let weight = app.weight;
        weight = Math.min(31, weight);
        weight = Math.max(1, weight);
        data.setByteAtIndex(dataIndex + 3, weight);
      }

      if (app.overridesLinePixels && app.linePixels) {
        flags |= OvrFlags.LineCode;
        const lineCode = LineCode.valueFromLinePixels(app.linePixels);
        data.setByteAtIndex(dataIndex + 2, lineCode);
      }

      if (app.ignoresMaterial)
        flags |= OvrFlags.IgnoreMaterial;

      if (flashed && isFeatureFlashed(feature.elementId, flashed))
        flags |= OvrFlags.Flashed;

      if (pickExclude?.hasPair(feature.elementId)) {
        flags |= OvrFlags.InvisibleDuringPick;
        ++nHidden;
      }

      data.setOvrFlagsAtIndex(dataIndex, flags);
      if (OvrFlags.None !== flags)
        nOverridden++;
    }

    this._allHidden = (nHidden === map.numFeatures);
    this._anyOverridden = (nOverridden > 0);
  }

  // NB: If hilites is undefined, it means that the hilited set has not changed.
  private updateFlashedAndHilited(data: Texture2DDataUpdater, map: RenderFeatureTable, pickExcludes: Id64.Uint32Set | undefined, flashed?: FlashedFeatures, hilites?: Hilites) {
    if (!hilites || true === this._options.noHilite) {
      this.updateFlashed(data, map, pickExcludes, flashed);
      return;
    }

    const intersect = "intersection" === hilites.modelSubCategoryMode;

    this._anyOverridden = this._anyHilited = false;
    this._allHidden = true;
    for (const feature of map.iterable(scratchPackedFeature)) {
      const dataIndex = feature.index * 4 * 3;
      const oldFlags = data.getOvrFlagsAtIndex(dataIndex);
      if (OvrFlags.None !== (oldFlags & OvrFlags.Visibility)) {
        // If it's invisible, none of the other flags matter. We can't flash it and don't want to hilite it.
        this._anyOverridden = true;
        continue;
      }

      const isModelHilited = hilites.models.hasPair(feature.modelId);
      let isHilited = isModelHilited && !intersect;
      if (!isHilited)
        isHilited = hilites.elements.hasPair(feature.elementId);

      if (!isHilited)
        if (isModelHilited || !intersect)
          isHilited = hilites.subcategories.hasPair(feature.subCategoryId);

      const isFlashed = undefined !== flashed && isFeatureFlashed(feature.elementId, flashed);
      let newFlags = isFlashed ? (oldFlags | OvrFlags.Flashed) : (oldFlags & ~OvrFlags.Flashed);
      newFlags = isHilited ? (newFlags | OvrFlags.Hilited) : (newFlags & ~OvrFlags.Hilited);
      if (pickExcludes) {
        newFlags = pickExcludes.hasPair(feature.elementId) ? (newFlags | OvrFlags.InvisibleDuringPick) : (newFlags & ~OvrFlags.InvisibleDuringPick);
      }

      data.setOvrFlagsAtIndex(dataIndex, newFlags);
      this.updateVisibility(newFlags);
      this._anyHilited = this._anyHilited || isHilited || OvrFlags.None !== (newFlags & OvrFlags.Emphasized);
    }
  }

  // Permanently hidden features have already been skipped by the caller.
  private updateVisibility(flags: OvrFlags): void {
    if (OvrFlags.None !== flags)
      this._anyOverridden = true;

    if (!(flags & OvrFlags.InvisibleDuringPick))
      this._allHidden = false;
  }

  private updateFlashed(data: Texture2DDataUpdater, map: RenderFeatureTable, pickExcludes: Id64.Uint32Set | undefined, flashed?: FlashedFeatures): void {
    if (true === this._options.noFlash && !pickExcludes)
      return;

    this._anyOverridden = false;
    this._allHidden = true;
    const elemId = { lower: 0, upper: 0 };
    for (let i = 0; i < map.numFeatures; i++) {
      const dataIndex = i * 4 * 3;
      const oldFlags = data.getOvrFlagsAtIndex(dataIndex);
      if (OvrFlags.None !== (oldFlags & OvrFlags.Visibility)) {
        // If it's invisible, none of the other flags matter and we can't flash it.
        this._anyOverridden = true;
        continue;
      }

      let isFlashed = false;
      let thisElemId: Id64.Uint32Pair | undefined;
      if (flashed) {
        thisElemId = map.getElementIdPair(i, elemId);
        isFlashed = isFeatureFlashed(thisElemId, flashed);
      }

      let newFlags = isFlashed ? (oldFlags | OvrFlags.Flashed) : (oldFlags & ~OvrFlags.Flashed);
      if (pickExcludes) {
        if (!thisElemId) {
          thisElemId = map.getElementIdPair(i, elemId);
        }

        newFlags = pickExcludes.hasPair(thisElemId) ? (newFlags | OvrFlags.InvisibleDuringPick) : (newFlags & ~OvrFlags.InvisibleDuringPick);
      }

      data.setOvrFlagsAtIndex(dataIndex, newFlags);
      this.updateVisibility(newFlags);
    }
  }

  private constructor(iModel: IModelConnection, target: Target, options: BatchOptions, cleanup: FeatureOverridesCleanup | undefined) {
    this.target = target;
    this._iModel = iModel;
    this._options = options;
    this._cleanup = cleanup;
  }

  public static createFromTarget(iModel: IModelConnection, target: Target, options: BatchOptions, cleanup: FeatureOverridesCleanup | undefined) {
    return new FeatureOverrides(iModel, target, options, cleanup);
  }

  public get isDisposed(): boolean { return undefined === this._lutData; }

  public [Symbol.dispose]() {
    this._lut = dispose(this._lut);
    this._lutData = undefined;
    if (this._cleanup) {
      this._cleanup();
      this._cleanup = undefined;
    }
  }

  private getPickExclusions(state: BranchState): Id64.Uint32Set {
    return (state.iModelRef && this.target.getPickExclusions(state.iModelRef)) ?? emptyPickExclusions;
  }

  /** Initializes the lookup table from the symbology overrides, iModel reference, and appearance provider of `state` - the
   * branch state under which the batch is drawn or, during command collection, the state of the collecting branch stack.
   */
  public initFromMap(map: RenderFeatureTable, state: BranchState, forImmediateUpdate = false) {
    assert(0 < map.numFeatures);
    this._lut = dispose(this._lut);
    this._lutData = undefined;

    // Snapshot before invoking the provider so the immediate update sees any changes it makes.
    const flashed = this.getFlashedFeatures();
    const flashedId = this._iModel === this.target.flashedElem?.iModel ? this.target.flashedElem.id : undefined;
    this._mostRecentSymbologyOverrides = state.symbologyOverrides;
    this._lastFlashId = flashedId;
    sync(this.target.additionalFlashedSyncTarget, this._additionalFlashedSyncObserver);
    if (forImmediateUpdate) {
      sync(this.target.hiliteSyncTarget, this._hiliteSyncObserver);
      sync(this.target.pickExclusionsSyncTarget, this._pickExclusionsSyncObserver);
    } else {
      // Direct callers can change hilites before the first update without invalidating the target.
      this._hiliteSyncObserver.syncToken = this._pickExclusionsSyncObserver.syncToken = undefined;
    }

    const hilites = this._iModel.hilited;
    const version = hiliteVersions.get(hilites);
    this._initialize(state, map, state.symbologyOverrides, this.getPickExclusions(state), hilites, flashed);
    if (version !== hiliteVersions.get(hilites))
      this._hiliteSyncObserver.syncToken = undefined;
  }

  /** Updates the lookup table for `state`. See [[initFromMap]]. */
  public update(features: RenderFeatureTable, state: BranchState) {
    const ovrs = state.symbologyOverrides;
    const ovrsUpdated = ovrs !== this._mostRecentSymbologyOverrides;

    const flashedId = this._iModel === this.target.flashedElem?.iModel ? this.target.flashedElem.id : undefined;
    // Additional flashed elements only apply when the primary flashed element is in this iModel; if it moves elsewhere, flashedId changes.
    const additionalFlashedUpdated = !sync(this.target.additionalFlashedSyncTarget, this._additionalFlashedSyncObserver) && undefined !== flashedId;

    const hiliteUpdated = !sync(this.target.hiliteSyncTarget, this._hiliteSyncObserver);
    const pickExcludesUpdated = !sync(this.target.pickExclusionsSyncTarget, this._pickExclusionsSyncObserver);

    const flashUpdated = true !== this._options.noFlash && (flashedId !== this._lastFlashId || additionalFlashedUpdated);
    if (ovrsUpdated || hiliteUpdated || flashUpdated || pickExcludesUpdated) {
      this._mostRecentSymbologyOverrides = ovrs;
      if (this._lutData) {
        this._update(
          state,
          features,
          this._lutData,
          ovrsUpdated || pickExcludesUpdated ? this.getPickExclusions(state) : undefined,
          this.getFlashedFeatures(),
          ovrsUpdated || hiliteUpdated ? this._iModel.hilited : undefined,
          ovrsUpdated ? ovrs : undefined,
        );
      }

      this._lastFlashId = flashedId;
    }
  }

  public bindLUTParams(uniform: UniformHandle): void {
    uniform.setUniform2fv(this._lutParams);
  }

  public bindLUT(uniform: UniformHandle): void {
    if (this._lut)
      this._lut.bindSampler(uniform, TextureUnit.FeatureSymbology);
  }

  public bindUniformSymbologyFlags(uniform: UniformHandle): void {
    uniform.setUniform1f(this._uniformSymbologyFlags);
  }
}
