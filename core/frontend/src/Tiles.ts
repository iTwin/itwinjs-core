/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module IModelConnection
 */

import { BeTimePoint, Dictionary, dispose, Id64Array, Id64String, IModelStatus } from "@itwin/core-bentley";
import { IModelApp } from "./IModelApp";
import { IModelConnection } from "./IModelConnection";
import { TileTree, TileTreeLoadStatus, TileTreeOwner, TileTreeSupplier } from "./tile/internal";

class TreeOwner implements TileTreeOwner {
  private _tileTree?: TileTree;
  private _previousTileTree?: TileTree;
  private _loadGeneration = 0;
  private _loadStatus: TileTreeLoadStatus = TileTreeLoadStatus.NotLoaded;
  private readonly _supplier: TileTreeSupplier;
  private readonly _iModel: IModelConnection;

  public readonly id: any;

  public get tileTree(): TileTree | undefined { return this._tileTree; }
  public get previousTileTree(): TileTree | undefined { return this._previousTileTree; }
  public get loadStatus(): TileTreeLoadStatus { return this._loadStatus; }
  public get iModel(): IModelConnection { return this._iModel; }

  public constructor(id: any, supplier: TileTreeSupplier, iModel: IModelConnection) {
    this.id = id;
    this._supplier = supplier;
    this._iModel = iModel;
  }

  public load(): TileTree | undefined {
    this._load(); // eslint-disable-line @typescript-eslint/no-floating-promises
    return this.tileTree;
  }

  public async loadTree(): Promise<TileTree | undefined> {
    await this._load();
    return this.tileTree;
  }

  /** Soft-invalidate: retain the current loaded TileTree as a read-only fallback until replacement tiles are ready. */
  public invalidate(): void {
    IModelApp.tileAdmin.releaseRetriesWhenOnline(this._iModel, this);
    if (this._tileTree && !this._tileTree.isDisposed) {
      this.retirePreviousTileTree();
      this._previousTileTree = this._tileTree;
      this._tileTree = undefined;
    } else if (this._tileTree) {
      IModelApp.tileAdmin.releaseRetriesWhenOnline(this._iModel, this._tileTree);
      this._tileTree = dispose(this._tileTree);
    }

    ++this._loadGeneration;
    this._loadStatus = TileTreeLoadStatus.NotLoaded;
  }

  public retirePreviousTileTree(): void {
    if (!this._previousTileTree)
      return;

    IModelApp.tileAdmin.releaseRetriesWhenOnline(this._iModel, this._previousTileTree);
    this._previousTileTree = dispose(this._previousTileTree);
  }

  public [Symbol.dispose](): void {
    ++this._loadGeneration;
    IModelApp.tileAdmin.releaseRetriesWhenOnline(this._iModel, this);
    if (this._tileTree)
      IModelApp.tileAdmin.releaseRetriesWhenOnline(this._iModel, this._tileTree);

    this.retirePreviousTileTree();
    this._tileTree = dispose(this._tileTree);
    this._loadStatus = TileTreeLoadStatus.NotLoaded;
  }

  private async _load(): Promise<void> {
    if (TileTreeLoadStatus.NotLoaded !== this.loadStatus)
      return;

    this._loadStatus = TileTreeLoadStatus.Loading;
    const generation = this._loadGeneration;
    const tileAdmin = IModelApp.tileAdmin;
    const reconnectCountAtStart = tileAdmin.reconnectCount;
    let tree: TileTree | undefined;
    let newStatus: TileTreeLoadStatus;
    let supplierFailed = false;
    try {
      tree = await this._supplier.createTileTree(this.id, this._iModel);
      newStatus = undefined !== tree && !tree.rootTile.contentRange.isNull ? TileTreeLoadStatus.Loaded : TileTreeLoadStatus.NotFound;
    } catch (err: any) {
      supplierFailed = !(err.errorNumber && err.errorNumber === IModelStatus.ServerTimeout);
      newStatus = supplierFailed ? TileTreeLoadStatus.NotFound : TileTreeLoadStatus.NotLoaded;
    }

    if (generation !== this._loadGeneration || TileTreeLoadStatus.Loading !== this._loadStatus) {
      dispose(tree);
      return;
    }

    const retriesWhenOnline = supplierFailed && true === this._supplier.retriesLoadWhenOnline;
    // The browser reconnected while the supplier was loading, so load the tree once more.
    if (retriesWhenOnline && !tileAdmin.isOffline && tileAdmin.reconnectCount !== reconnectCountAtStart)
      newStatus = TileTreeLoadStatus.NotLoaded;

    this._tileTree = tree;
    this._loadStatus = newStatus;
    if (TileTreeLoadStatus.NotFound === newStatus)
      this.retirePreviousTileTree();

    if (retriesWhenOnline && tileAdmin.isOffline)
      tileAdmin.retryWhenOnline(this._iModel, this, () => this.resetNotFound());

    tileAdmin.onTileTreeLoad.raiseEvent(this);
  }

  private resetNotFound(): void {
    if (TileTreeLoadStatus.NotFound !== this._loadStatus)
      return;

    this._loadStatus = TileTreeLoadStatus.NotLoaded;
  }
}

/** Provides access to [[TileTree]]s associated with an [[IModelConnection]].
 * The tile trees are accessed indirectly via their corresponding [[TileTreeOwner]]s.
 * Loaded tile trees will be discarded after the iModel is closed, after a period of disuse, or when the contents of a [[GeometricModelState]] they represent
 * change.
 * @see [[IModelConnection.tiles]].
 * @public
 * @extensions
 */
export class Tiles implements Iterable<{ supplier: TileTreeSupplier, id: any, owner: TileTreeOwner }> {
  private _iModel: IModelConnection;
  private readonly _treesBySupplier = new Map<TileTreeSupplier, Dictionary<any, TreeOwner>>();
  private _disposed = false;

  /** @internal */
  public get isDisposed() { return this._disposed; }

  /** @internal */
  constructor(iModel: IModelConnection) {
    this._iModel = iModel;

    iModel.onEcefLocationChanged.addListener(() => {
      for (const supplier of this._treesBySupplier.keys()) {
        if (supplier.isEcefDependent)
          this.dropSupplier(supplier);
      }
    });

    // When project extents change, purge tile trees for spatial models.
    iModel.onProjectExtentsChanged.addListener(async () => {
      if (!iModel.isBriefcaseConnection() || !iModel.editingScope)
        await this.purgeModelTrees(this.getSpatialModels());
    });
  }

  /** @internal */
  public [Symbol.dispose](): void {
    this.reset();
    this._disposed = true;
  }

  /** Intended strictly for tests.
   * @internal
   */
  public reset(): void {
    for (const supplier of this._treesBySupplier)
      supplier[1].forEach((_key, value) => value[Symbol.dispose]());

    this._treesBySupplier.clear();
  }

  /** @internal */
  public async purgeTileTrees(modelIds: Id64Array | undefined): Promise<void> {
    return IModelApp.tileAdmin.purgeTileTrees(this._iModel, modelIds);
  }

  private getModelsAnimatedByScheduleScript(scriptSourceElementId: Id64String): Set<Id64String> {
    const modelIds = new Set<Id64String>();
    for (const supplier of this._treesBySupplier.keys())
      if (supplier.addModelsAnimatedByScript)
        supplier.addModelsAnimatedByScript(modelIds, scriptSourceElementId, this.getTreeOwnersForSupplier(supplier));

    return modelIds;
  }

  /** Update the [[Tile]]s for any [[TileTree]]s that use the [RenderSchedule.Script]($common) hosted by the specified
   * [RenderTimeline]($backend) or [DisplayStyle]($backend) element. This method should be invoked after
   * the host element is updated in the database with a new script, so that any [[Viewport]]s displaying tiles produced
   * based on the previous version of the script are updated to use the new version of the script.
   * @param scriptSourceElementId The Id of the RenderTimeline or DisplayStyle element that hosts the script.
   * @public
   */
  public async updateForScheduleScript(scriptSourceElementId: Id64String): Promise<void> {
    return this.purgeModelTrees(this.getModelsAnimatedByScheduleScript(scriptSourceElementId));
  }

  private async purgeModelTrees(modelIds: Set<Id64String>): Promise<void> {
    if (0 === modelIds.size)
      return;

    const ids = Array.from(modelIds);
    await this.purgeTileTrees(ids);
    IModelApp.viewManager.refreshForModifiedModels(ids);
  }

  private getSpatialModels(): Set<Id64String> {
    const modelIds = new Set<Id64String>();
    for (const supplier of this._treesBySupplier.keys())
      if (supplier.addSpatialModels)
        supplier.addSpatialModels(modelIds, this.getTreeOwnersForSupplier(supplier));

    return modelIds;
  }

  /** Obtain the owner of a TileTree.
   * The `id` is unique within all tile trees associated with `supplier`; its specific structure is an implementation detail known only to the supplier.
   * A [[TileTreeReference]] uses this method to obtain the tile tree to which it refers.
   */
  public getTileTreeOwner(id: any, supplier: TileTreeSupplier): TileTreeOwner {
    let trees = this._treesBySupplier.get(supplier);
    if (undefined === trees) {
      trees = new Dictionary<any, TreeOwner>((lhs, rhs) => supplier.compareTileTreeIds(lhs, rhs));
      this._treesBySupplier.set(supplier, trees);
    }

    let tree = trees.get(id);
    if (undefined === tree) {
      tree = new TreeOwner(id, supplier, this._iModel);
      trees.set(id, tree);
    }

    return tree;
  }

  /** Remove tile tree matching the provided tile tree supplier/id
   * @internal
   */
  public resetTileTreeOwner(id: any, supplier: TileTreeSupplier) {
    const trees = this._treesBySupplier.get(supplier);
    const tree = trees?.get(id);
    if (tree) {
      tree[Symbol.dispose]();
      trees?.delete(id);
    }
  }

  /** Disposes of all [[TileTree]]s belonging to `supplier` and removes `supplier` from the set of known tile tree suppliers. */
  public dropSupplier(supplier: TileTreeSupplier): void {
    const trees = this._treesBySupplier.get(supplier);
    if (undefined === trees)
      return;

    trees.forEach((_key, value) => value[Symbol.dispose]());
    this._treesBySupplier.delete(supplier);
  }

  /** Invokes a function on each extant TileTreeOwner. */
  public forEachTreeOwner(func: (owner: TileTreeOwner) => void): void {
    for (const dict of this._treesBySupplier.values())
      dict.forEach((_key, value) => func(value));
  }

  /** Iterate over all of the TileTreeOwners. */
  public *[Symbol.iterator](): Iterator<{ supplier: TileTreeSupplier, id: any, owner: TileTreeOwner }> {
    for (const [supplier, dict] of this._treesBySupplier) {
      for (const entry of dict)
        yield { supplier, id: entry.key, owner: entry.value };
    }
  }

  /** Obtain the TileTreeOwners supplied by the specified supplier. */
  public getTreeOwnersForSupplier(supplier: TileTreeSupplier): Iterable<{ id: any, owner: TileTreeOwner }> {
    function* iterator(trees: Dictionary<any, TreeOwner> | undefined) {
      if (trees)
        for (const entry of trees)
          yield { id: entry.key, owner: entry.value };
    }

    return {
      [Symbol.iterator]: () => iterator(this._treesBySupplier.get(supplier)),
    };
  }

  /** Unload any tile trees which have not been drawn since at least the specified time, excluding any of the specified TileTrees.
   * @internal
   */
  public purge(olderThan: BeTimePoint, exclude?: Set<TileTree>): void {
    // NB: It would be nice to be able to detect completely useless leftover Owners or Suppliers, but we can't know if any TileTreeReferences exist pointing to a given Owner.
    for (const entry of this._treesBySupplier) {
      const dict = entry[1];
      dict.forEach((_treeId, owner) => {
        const prev = owner.previousTileTree;
        if (undefined !== prev && prev.lastSelectedTime.milliseconds < olderThan.milliseconds)
          if (undefined === exclude || !exclude.has(prev))
            owner.retirePreviousTileTree();

        const tree = owner.tileTree;
        if (undefined !== tree && tree.lastSelectedTime.milliseconds < olderThan.milliseconds)
          if (undefined === exclude || !exclude.has(tree))
            owner[Symbol.dispose]();
      });
    }
  }
}

/** @internal */
export function invalidateTileTreeOwner(owner: TileTreeOwner): void {
  if (owner instanceof TreeOwner)
    owner.invalidate();
  else
    owner[Symbol.dispose]();
}

/** @internal */
export function getPreviousTileTree(owner: TileTreeOwner): TileTree | undefined {
  return owner instanceof TreeOwner ? owner.previousTileTree : undefined;
}

/** @internal */
export function retirePreviousTileTree(owner: TileTreeOwner): void {
  if (owner instanceof TreeOwner)
    owner.retirePreviousTileTree();
}
