/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64String, Logger, OrderedId64Iterable } from "@itwin/core-bentley";
import { RenderSchedule } from "@itwin/core-common";
import {
    _backingView,
    _scheduleScriptReference,
  AnimationNodeId,
  AttachToViewportArgs, collectMaskRefs, createSpatialTileTreeReferences, DisplayStyleState, IModelConnection, SpatialIModelDisplayReference, SpatialTileTreeReferences,
  TileTreeLoadStatus, TileTreeOwner, TileTreeReference, Viewport,
} from "@itwin/core-frontend";
import { Range3d } from "@itwin/core-geometry";
import { BatchedModelGroups, isPrimaryIModelRef } from "./BatchedModelGroups.js";
import { BatchedModels } from "./BatchedModels.js";
import { BatchedTilesetSpec } from "./BatchedTilesetReader.js";
import { BatchedTileTreeReference, BatchedTileTreeReferenceArgs } from "./BatchedTileTreeReference.js";
import { getBatchedTileTreeOwner } from "./BatchedTileTreeSupplier.js";
import { ComputeSpatialTilesetBaseUrl } from "./FrontendTiles.js";
import { loggerCategory } from "./LoggerCategory.js";

// Obtains tiles pre-published by mesh export service.
class BatchedSpatialTileTreeReferences implements SpatialTileTreeReferences {
  private readonly _iModelRef: SpatialIModelDisplayReference;
  private readonly _models: BatchedModels;
  private readonly _groups: BatchedModelGroups;
  private readonly _spec: BatchedTilesetSpec;
  private _treeOwner: TileTreeOwner;
  private _refs: BatchedTileTreeReference[] = [];
  private _currentScript?: RenderSchedule.Script;
  private _onModelSelectorChanged?: () => void;
  /** Rebinds the primary reference's schedule script listener to the specified style, if not already bound to it. */
  private _bindDisplayStyle?: (style: DisplayStyleState) => void;
  /** Provides tile trees for models that are not included in the batched tile set. */
  private readonly _excludedRefs: SpatialTileTreeReferences;
  private _removeSceneInvalidationListener?: () => void;

  public constructor(spec: BatchedTilesetSpec, iModelRef: SpatialIModelDisplayReference) {
    this._iModelRef = iModelRef;
    this._models = new BatchedModels(iModelRef, spec.models);
    this._spec = spec;

    const script = iModelRef[_scheduleScriptReference]?.script;
    this._currentScript = script?.requiresBatching ? script : undefined;

    const includedModels = new Set(spec.models.keys());
    this._excludedRefs = createSpatialTileTreeReferences(iModelRef, includedModels);

    this._groups = new BatchedModelGroups(iModelRef, this._currentScript, includedModels, spec.models);
    this._treeOwner = this.getTreeOwner();
    this.loadRefs();

    this.listenForScriptChange();
  }

  private ensureLoaded(): void {
    if (!this._groups.update())
      return;

    this._treeOwner = this.getTreeOwner();
    this.loadRefs();
  }

  private getTreeOwner(): TileTreeOwner {
    return getBatchedTileTreeOwner(this._iModelRef.iModel, {
      spec: this._spec,
      script: this._currentScript,
      modelGroups: this._groups.guid,
    });
  }

  private listenForScriptChange(): void {
    // Scheduling is supported only for the primary reference - linked schedule scripts are deferred
    // (see LinkedSpatialIModelRef[_scheduleScriptReference]).
    const refs = this._iModelRef.parent;
    if (!isPrimaryIModelRef(this._iModelRef))
      return;

    const view = refs[_backingView];

    const onScriptChanged = (newScript: RenderSchedule.Script | undefined) => {
      if (!newScript?.requiresBatching)
        newScript = undefined;

      const currentScript = this._currentScript;
      this._currentScript = newScript;

      if (newScript !== currentScript)
        if (!newScript || !currentScript || !newScript.equals(currentScript))
          this._groups.setScript(newScript);
    };

    let boundStyle: DisplayStyleState = view.displayStyle;
    let rmListener = boundStyle.onScheduleScriptChanged.addListener((newScript) => onScriptChanged(newScript));
    this._bindDisplayStyle = (newStyle) => {
      if (newStyle === boundStyle)
        return;

      boundStyle = newStyle;
      rmListener();
      onScriptChanged(newStyle.scheduleScript);
      rmListener = newStyle.onScheduleScriptChanged.addListener((newScript) => onScriptChanged(newScript));
    };

    // The event is raised just before the new style is assigned - bind to the event argument, not view.displayStyle.
    view.onDisplayStyleChanged.addListener((newStyle) => this._bindDisplayStyle?.(newStyle));
  }

  private loadRefs(): void {
    for (const ref of this._refs)
      ref.detachLayerListeners();
    this._refs.length = 0;
    const groups = this._groups.groups;
    const view = this._iModelRef.parent[_backingView];
    const args: BatchedTileTreeReferenceArgs = {
      models: this._models,
      groups,
      treeOwner: this._treeOwner,
      getCurrentTimePoint: () => this._currentScript ? (view.displayStyle.settings.timePoint ?? this._currentScript.duration.low) : 0,
      getBackgroundBase: () => view.displayStyle.settings?.mapImagery.backgroundBase,
      getBackgroundLayers: () => view.displayStyle.settings?.mapImagery.backgroundLayers,
      iModelRef: this._iModelRef,
    };

    for (let i = 0; i < groups.length; i++) {
      const timeline = groups[i].timeline;
      this._refs.push(new BatchedTileTreeReference(args, i, timeline ? AnimationNodeId.Untransformed : undefined));
      if (timeline) {
        for (const nodeId of timeline.transformBatchIds)
          this._refs.push(new BatchedTileTreeReference(args, i, nodeId));
      }
    }
  }

  public *[Symbol.iterator](): Iterator<TileTreeReference> {
    this.ensureLoaded();
    for (const ref of this._refs)
      yield ref;

    for (const ref of this._excludedRefs)
      yield ref;
  }

  public update(): void {
    this._excludedRefs.update();
    this._models.setViewedModels(this._iModelRef.viewedModels);
    if (this._onModelSelectorChanged)
      this._onModelSelectorChanged();
  }

  public attachToViewport(args: AttachToViewportArgs): void {
    // The view raises onDisplayStyleChanged only while attached - catch up on a style replaced while detached.
    const style = this._iModelRef.parent[_backingView].displayStyle;
    this._bindDisplayStyle?.(style);
    this._groups.bindDisplayStyle(style);

    this._onModelSelectorChanged = () => args.invalidateSymbologyOverrides();
    this._excludedRefs.attachToViewport(args);
    this._removeSceneInvalidationListener = args.onSceneInvalidated.addListener(() => this._groups.invalidateTransforms());
  }

  public detachFromViewport(): void {
    for (const ref of this._refs)
      ref.detachLayerListeners();

    this._onModelSelectorChanged = undefined;
    this._excludedRefs.detachFromViewport();

    if (this._removeSceneInvalidationListener) {
      this._removeSceneInvalidationListener();
      this._removeSceneInvalidationListener = undefined;
    }
  }

  // Collects the TileTreeReferences for the models that need to be drawn to create the planar clip mask.
  // For every model used by the mask (modelIds), extend the maskRange by that model's range.
  public collectMaskRefs(modelIds: OrderedId64Iterable, maskTreeRefs: TileTreeReference[], maskRange: Range3d): void {
    // Use V1 tiles for masking - producing the mask from batched tiles can significantly impact performance.
    return collectMaskRefs(this._iModelRef, modelIds, undefined, maskTreeRefs, maskRange);
  }

  // Returns a list of the models that are NOT in the planar clip mask.
  public getModelsNotInMask(_maskModels: OrderedId64Iterable | undefined, _useVisible: boolean): Id64String[] | undefined {
    return undefined;
  }

  // _view.models
  public setDeactivated(): void {
    // Used for debugging. Unimplemented here.
  }
}

// A placeholder used by [[ProxySpatialTileTreeReferences]] until asynchronous loading completes.
// It provides a TileTreeOwner that never loads a tile tree.
// This ensures that [ViewState.areAllTileTreesLoaded]($frontend) will not return `true` while we are loading.
class ProxyTileTreeReference extends TileTreeReference {
  private readonly _treeOwner: TileTreeOwner;

  public constructor(iModel: IModelConnection) {
    super();
    this._treeOwner = {
      iModel,
      tileTree: undefined,
      loadStatus: TileTreeLoadStatus.NotLoaded,
      load: () => undefined,
      [Symbol.dispose]: () => { },
      loadTree: async () => Promise.resolve(undefined),
    };
  }

  public override get treeOwner() {
    return this._treeOwner;
  }

  // eslint-disable-next-line @typescript-eslint/naming-convention
  public override get _isLoadingComplete() {
    return false;
  }
}

// Serves as a placeholder while we asynchronously obtain the base URL for a pre-published tileset (or asynchronously determine
// that no such tileset exists).
/** @internal */
export class ProxySpatialTileTreeReferences implements SpatialTileTreeReferences {
  // Once async loading completes, all methods will be forwarded to this implementation.
  private _impl?: SpatialTileTreeReferences;
  private readonly _proxyRef: ProxyTileTreeReference;
  // Retained if attachToViewport is called while we are still loading; and reset if detachFromViewport is called while loading.
  private _attachArgs?: AttachToViewportArgs;

  /** @param getRefs Resolves to the implementation to forward to. Must not reject. */
  public constructor(iModel: IModelConnection, getRefs: Promise<SpatialTileTreeReferences>) {
    this._proxyRef = new ProxyTileTreeReference(iModel);
    void getRefs.then((refs) => this.setTreeRefs(refs));
  }

  private setTreeRefs(refs: SpatialTileTreeReferences): void {
    this._impl = refs;
    if (this._attachArgs) {
      this._impl.attachToViewport(this._attachArgs);
      this._attachArgs.invalidateSymbologyOverrides();
      // Force scene invalidation after replacing Proxy with real BatchedTileTree
      this._attachArgs.invalidateScene();
      this._attachArgs = undefined;
    }
  }

  public update(): void {
    this._impl?.update();
  }

  public attachToViewport(args: AttachToViewportArgs): void {
    if (this._impl)
      this._impl.attachToViewport(args);
    else
      this._attachArgs = args;
  }

  public detachFromViewport(): void {
    if (this._impl)
      this._impl.detachFromViewport();
    else
      this._attachArgs = undefined;
  }

  public setDeactivated(): void { }

  public *[Symbol.iterator](): Iterator<TileTreeReference> {
    if (this._impl) {
      for (const ref of this._impl)
        yield ref;
    } else {
      yield this._proxyRef;
    }
  }

  public collectMaskRefs(modelIds: OrderedId64Iterable, maskTreeRefs: TileTreeReference[], maskRange: Range3d): void {
    this._impl?.collectMaskRefs(modelIds, maskTreeRefs, maskRange);
  }

  public getModelsNotInMask(maskModels: OrderedId64Iterable | undefined, useVisible: boolean): Id64String[] | undefined {
    if (this._impl)
      return this._impl.getModelsNotInMask(maskModels, useVisible);
    else
      return undefined;
  }
}

const iModelToTilesetSpec = new Map<IModelConnection, BatchedTilesetSpec | null | Promise<BatchedTilesetSpec | null>>();

/** Fetch the tileset.json published for an iModel, if any.
 * @internal
 */
export async function fetchTilesetJson(iModel: IModelConnection, computeBaseUrl: ComputeSpatialTilesetBaseUrl): Promise<{ baseUrl: URL, url: URL, json: unknown } | undefined> {
  const baseUrl = await computeBaseUrl(iModel);
  if (undefined === baseUrl)
    return undefined;

  const url = new URL("tileset.json", baseUrl);
  url.search = baseUrl.search;
  const response = await fetch(url.toString());
  return { baseUrl, url, json: await response.json() };
}

async function fetchTilesetSpec(iModel: IModelConnection, computeBaseUrl: ComputeSpatialTilesetBaseUrl): Promise<BatchedTilesetSpec | null> {
  try {
    const tileset = await fetchTilesetJson(iModel, computeBaseUrl);
    return tileset ? BatchedTilesetSpec.create(tileset.baseUrl, tileset.json) : null;
  } catch (err) {
    Logger.logError(loggerCategory, err);
    return null;
  }
}

/** The references to use for an iModel that has no usable published tileset: none if `nopFallback`, else those of the default tile generation.
 * @internal
 */
export function createFallbackTileTreeReferences(iModelRef: SpatialIModelDisplayReference, nopFallback: boolean): SpatialTileTreeReferences {
  return nopFallback ? new EmptySpatialTileTreeReferences() : createSpatialTileTreeReferences(iModelRef);
}

class EmptySpatialTileTreeReferences implements SpatialTileTreeReferences {
  public update(): void {}

  public setDeactivated(_modelIds: string | string[] | undefined, _deactivated: boolean | undefined, _refs: "all" | "animated" | "primary" | "section" | number[]): void {}

  public attachToViewport(_args: Viewport): void {}

  public detachFromViewport(): void {}

  public collectMaskRefs(_modelIds: OrderedId64Iterable, _maskTreeRefs: TileTreeReference[]): void {};

  public getModelsNotInMask(_maskModels: OrderedId64Iterable | undefined, _useVisible: boolean): string[] | undefined {
    return undefined;
  }

  public *[Symbol.iterator](): Iterator<TileTreeReference> {}
}

/** @internal */
export function createBatchedSpatialTileTreeReferences(iModelRef: SpatialIModelDisplayReference, computeBaseUrl: ComputeSpatialTilesetBaseUrl, nopFallback: boolean = false): SpatialTileTreeReferences {
  const iModel = iModelRef.iModel;
  let entry = iModelToTilesetSpec.get(iModel);
  if (undefined === entry) {
    const promise = entry = fetchTilesetSpec(iModel, computeBaseUrl);
    iModelToTilesetSpec.set(iModel, entry);
    iModel.onClose.addOnce(() => iModelToTilesetSpec.delete(iModel));

    promise.then((spec: BatchedTilesetSpec | null) => {
      if (iModelToTilesetSpec.has(iModel))
        iModelToTilesetSpec.set(iModel, spec);
    }).catch(() => {
      if (iModelToTilesetSpec.has(iModel))
        iModelToTilesetSpec.set(iModel, null);
    });
  }

  // If no tileset could be obtained for this iModel, use an empty tile tree if requested, else default tile generation.
  const createRefs = (spec: BatchedTilesetSpec | null) => spec ? new BatchedSpatialTileTreeReferences(spec, iModelRef) : createFallbackTileTreeReferences(iModelRef, nopFallback);
  if (entry instanceof Promise)
    return new ProxySpatialTileTreeReferences(iModel, entry.then(createRefs).catch(() => createFallbackTileTreeReferences(iModelRef, nopFallback)));

  return createRefs(entry);
}

