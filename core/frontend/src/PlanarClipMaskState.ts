/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Views
 */

import { Id64String } from "@itwin/core-bentley";
import { FeatureAppearance, PlanarClipMaskMode, PlanarClipMaskPriority, PlanarClipMaskProps, PlanarClipMaskSettings } from "@itwin/core-common";
import { FeatureSymbology } from "./render/FeatureSymbology";
import { DisclosedTileTreeSet, TileTreeReference } from "./tile/internal";
import { SceneContext } from "./ViewContext";
import { Range3d } from "@itwin/core-geometry";
import { _treeRefs } from "./common/internal/Symbols";
import { IModelDisplayReference } from "./IModelDisplayReference";

/** The State of Planar Clip Mask applied to a reality model or background map.
 * Handles loading models and their associated tiles for models that are used by masks but may not be otherwise loaded or displayed.
 * @beta
 */
export class PlanarClipMaskState {
  public readonly settings: PlanarClipMaskSettings;
  private _tileTreeRefs?: TileTreeReference[];
  private _allLoaded = false;
  private _usingViewportOverrides = false;
  private _overridesModelVisibility = false;
  private _maskRange: Range3d = Range3d.createNull();

  private constructor(settings: PlanarClipMaskSettings) {
    this.settings = settings;
  }

  public static create(settings: PlanarClipMaskSettings): PlanarClipMaskState {
    return new PlanarClipMaskState(settings);
  }

  public static fromJSON(props: PlanarClipMaskProps): PlanarClipMaskState {
    return this.create(PlanarClipMaskSettings.fromJSON(props));
  }

  public get usingViewportOverrides(): boolean { return this._usingViewportOverrides; };

  /** @internal */
  public get overridesModelVisibility(): boolean { return this._overridesModelVisibility; }

  public discloseTileTrees(trees: DisclosedTileTreeSet): void {
    if (this._tileTreeRefs)
      this._tileTreeRefs.forEach((treeRef) => treeRef.discloseTileTrees(trees));
  }

  // Returns the TileTreeReferences for the models that need to be drawn to create the planar clip mask, and extend the maskRange if needed.
  public getTileTrees(context: SceneContext, classifiedModelId: Id64String, maskRange: Range3d): TileTreeReference[] | undefined {
    return this.getTileTreesAndContexts(context, classifiedModelId, maskRange)?.map((entry) => entry.treeRef);
  }

  /** Like [[getTileTrees]], but pairs each tile tree with a context for the iModel display reference that displays it.
   * In priority mode, the trees may belong to any reference in the view, not just that of `context`.
   * @internal
   */
  public getTileTreesAndContexts(context: SceneContext, classifiedModelId: Id64String, maskRange: Range3d): Array<{ treeRef: TileTreeReference, context: SceneContext }> | undefined {
    if (this.settings.mode === PlanarClipMaskMode.Priority) {
      // For priority mode we simply want refs for all viewed models in every iModel reference if the priority is higher than the mask priority.
      // For this case, we don't need a maskRange so leave it as null.
      const viewTrees: Array<{ treeRef: TileTreeReference, context: SceneContext }> = [];
      const thisPriority = this.settings.priority === undefined ? PlanarClipMaskPriority.RealityModel : this.settings.priority;
      const addTrees = (treeRefs: Iterable<TileTreeReference>, iModelRef: IModelDisplayReference) => {
        let treeContext: SceneContext | undefined;
        for (const treeRef of treeRefs) {
          const tree = treeRef.treeOwner.load();
          const sameClassifiedModel = tree?.modelId === classifiedModelId && treeRef.treeOwner.iModel === context.iModelRef.iModel;
          if (tree && !sameClassifiedModel && treeRef.planarClipMaskPriority > thisPriority) {
            treeContext ??= iModelRef === context.iModelRef ? context : new SceneContext({ viewport: context.viewport, frustum: context.frustum, iModelRef });
            viewTrees.push({ treeRef, context: treeContext });
          }
        }
      };

      const refs = context.viewport.iModelRefs;
      addTrees(context.viewport.getTileTreeRefs(), refs.primary);
      if (refs.isSpatial)
        for (const linked of refs.linked)
          addTrees(linked.tileTreeRefs, linked);

      return viewTrees;
    }

    // For all other modes we need to let the tree refs in the view state decide which refs need to be drawn
    // since batched tiles cannot turn on/off individual models just by their tile tree refs.
    // Keep calling this until loaded so that the range is valid.
    if (!this._allLoaded) {
      this._tileTreeRefs = new Array<TileTreeReference>();
      if (this.settings.modelIds && context.iModelRef.isSpatial()) {
        context.iModelRef[_treeRefs].collectMaskRefs(this.settings.modelIds, this._tileTreeRefs, maskRange);
      }
      this._allLoaded = this._tileTreeRefs.every((treeRef) => treeRef.treeOwner.load() !== undefined);
      maskRange.clone(this._maskRange);
    } else  // If already loaded, just set the maskRange to the saved maskRange.
      this._maskRange.clone(maskRange);

    return this._allLoaded ? this._tileTreeRefs?.map((treeRef) => ({ treeRef, context })) : undefined;
  }

  // Returns any potential FeatureSymbology overrides for drawing the planar clip mask.
  public getPlanarClipMaskSymbologyOverrides(context: SceneContext, featureSymbologySource: FeatureSymbology.Source): FeatureSymbology.Overrides | undefined {
    this._usingViewportOverrides = this._overridesModelVisibility = false;
    // First obtain a list of models that will need to be turned off for drawing the planar clip mask (only used for batched tile trees).
    const overrideModels = context.iModelRef.isSpatial()
      ? context.iModelRef[_treeRefs].getModelsNotInMask(this.settings.modelIds, PlanarClipMaskMode.Priority === this.settings.mode)
      : undefined;

    const noSubCategoryOrElementIds = !this.settings.subCategoryOrElementIds;
    if (noSubCategoryOrElementIds && !overrideModels)
      return undefined;

    const ovrBasedOnContext = PlanarClipMaskMode.Priority === this.settings.mode || PlanarClipMaskMode.Models === this.settings.mode || noSubCategoryOrElementIds;
    const useReferenceOverrides = undefined !== overrideModels && ovrBasedOnContext;
    const overrides = FeatureSymbology.Overrides.withSource(featureSymbologySource);
    if (useReferenceOverrides)
      overrides.initFromIModelDisplayReference(context.iModelRef);

    if (overrideModels) {
      this._overridesModelVisibility = true;
      // overrideModels is used for batched models.  For those, we need to create model overrides to turn off models that are
      // not wanted in the mask (using transparency) no matter what mask mode is being used.
      const appOff = FeatureAppearance.fromTransparency(1.0);
      // For Priority or Models mode, we need to start with the current overrides and modify them
      if (ovrBasedOnContext) {
        this._usingViewportOverrides = true; // Set flag to use listener since context may change afterwards.
        overrides.addInvisibleElementOverridesToNeverDrawn();  // need this for fully trans element overrides to not participate in mask
        overrideModels.forEach((modelId: string) => {
          overrides.override({ modelId, appearance: appOff, onConflict: "replace" });
        });
        return overrides;
      }
      // Otherwise, we just start with a default overrides and modify it.
      overrideModels.forEach((modelId: string) => {
        overrides.override({ modelId, appearance: appOff, onConflict: "replace" });
      });
    }

    // Add overrides to turn things on or off based on the subcategories or elements in the mask settings.
    switch (this.settings.mode) {
      case PlanarClipMaskMode.IncludeElements: {
        overrides.setAlwaysDrawnSet(this.settings.subCategoryOrElementIds ?? [], true);
        return overrides;
      }
      case PlanarClipMaskMode.ExcludeElements: {
        overrides.ignoreSubCategory = true;
        overrides.setNeverDrawnSet(this.settings.subCategoryOrElementIds ?? []);
        return overrides;
      }
      case PlanarClipMaskMode.IncludeSubCategories: {
        for (const subCategoryId of this.settings.subCategoryOrElementIds ?? [])
          overrides.setVisibleSubCategory(subCategoryId);
        return overrides;
      }
    }

    return undefined;
  }
}
