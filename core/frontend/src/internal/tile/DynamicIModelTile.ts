/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import {
  assert, BeTimePoint, ByteStream, compareStrings, DbOpcode, Id64, Id64Array, Id64String, partitionArray, SortedArray,
} from "@itwin/core-bentley";
import { Range3d, Transform, TransformProps } from "@itwin/core-geometry";
import {
  BatchType, ElementGeometryChange, ElementGraphicsRequestProps, FeatureAppearance, FeatureAppearanceProvider, FeatureAppearanceSource, Frustum, FrustumPlanes, GeometryClass, TileFormat,
} from "@itwin/core-common";
import { RenderSystem } from "../../render/RenderSystem";
import { dynamicBatchSize, dynamicBatchSupport } from "../render/DynamicBatchSupport";
import { IModelApp } from "../../IModelApp";
import { Viewport } from "../../Viewport";
import { ViewingSpace } from "../../ViewingSpace";
import {
  IModelTileTree, readImdlContent, RootIModelTile, Tile, TileContent, TileDrawArgs, TileParams, TileRequest, TileRequestChannel, TileTree,
} from "../../tile/internal";

/** The root tile for the branch of an [[IModelTileTree]] containing dynamically-generated graphics for individual elements:
 * either elements modified during the current [[GraphicalEditingScope]], or elements animated by a schedule script.
 * Not intended for direct consumption - exported for use by [[IModelTileTree]].
 */
export abstract class DynamicIModelTile extends Tile {
  protected constructor(params: TileParams, tree: TileTree) {
    super(params, tree);
  }

  public static create(root: RootIModelTile, elements: Iterable<ElementGeometryChange>, absolutePositionThreshold: number): DynamicIModelTile {
    return new RootTile(root, elements, absolutePositionThreshold);
  }

  /** Updates the tiles when elements are modified during the editing scope. */
  public abstract handleGeometryChanges(changes: Iterable<ElementGeometryChange>): void;

  /** Overrides symbology of the *static* [[IModelTile]]s to hide elements that have been deleted or modified. */
  public abstract get appearanceProvider(): FeatureAppearanceProvider;

  /** Exposed strictly for tests. */
  public abstract get hiddenElements(): Id64Array;

  /** Strictly for tests. */
  public abstract get dynamicElements(): Id64Array;

  /** True if the most recent selectTiles call enqueued missing dynamic element graphics. */
  public abstract get hasPendingSelection(): boolean;

  /** Select tiles for display, requesting content for tiles as necessary. */
  public abstract selectTiles(selected: Tile[], args: TileDrawArgs): void;

  /** Discard tiles that have not been used since the specified time point. */
  public abstract pruneChildren(olderThan: BeTimePoint): void;
}

/** The child tiles of the root tile, representing inserted or modified elements and sorted by element Id. */
class ElementTiles extends SortedArray<ElementTile> {
  public constructor() {
    super((lhs, rhs) => compareStrings(lhs.contentId, rhs.contentId));
  }

  public get array(): ElementTile[] {
    return this._array;
  }
}

const scratchFrustum = new Frustum();
const scratchSingleSelected: Tile[] = [];

interface SelectionCache {
  viewingSpace: ViewingSpace;
  location: Transform;
  lodScale: number;
  selectedByElement: Map<ElementTile, GraphicsTile>;
  slotByElement: Map<ElementTile, number>;
  cachedSelected: GraphicsTile[];
  dirty: Set<ElementTile>;
  deleted: Set<ElementTile>;
  unsettled: Set<ElementTile>;
  listDirty: boolean;
  removeDisposeListener: () => void;
}

function classifyRange(range: Range3d, args: TileDrawArgs): FrustumPlanes.Containment {
  const box = Frustum.fromRange(range, scratchFrustum);
  box.multiply(args.location);
  return args.frustumPlanes.computeFrustumContainment(box);
}

// Bucket by center along the widest spread, but traverse in element order for drawing and requests.
class ElementBlocks {
  private readonly _blocks: Array<{ range: Range3d, visibility: FrustumPlanes.Containment }>;
  private readonly _membership: Uint32Array;

  public constructor(children: ElementTile[]) {
    const centers = Range3d.createNull();
    for (const child of children)
      centers.extendPoint(child.center);

    const diagonal = centers.diagonal();
    const axis = diagonal.indexOfMaxAbs();
    const low = centers.low.at(axis);
    const span = diagonal.at(axis);
    const count = span > 0 && Number.isFinite(span) ? Math.floor(children.length / 16) : 1;
    this._blocks = Array.from({ length: count }, () => ({ range: Range3d.createNull(), visibility: FrustumPlanes.Containment.Outside }));
    this._membership = new Uint32Array(children.length);
    for (let i = 0; i < children.length; ++i) {
      const child = children[i];
      const fraction = count > 1 ? (child.center.at(axis) - low) / span : 0;
      const block = Math.min(count - 1, Math.floor(fraction * count));
      this._membership[i] = block;
      this._blocks[block].range.extendRange(child.range);
    }
  }

  public select(
    children: ElementTile[],
    selected: Tile[],
    args: TileDrawArgs,
    unclipped: boolean,
    pending?: Set<ElementTile>,
    onChild?: (child: ElementTile, tile: GraphicsTile | undefined, settled: boolean) => void,
  ): boolean {
    for (const block of this._blocks)
      if (!block.range.isNull)
        block.visibility = classifyRange(block.range, args);

    let anyPendingUnsettled = false;
    for (let i = 0; i < children.length; ++i) {
      const visibility = this._blocks[this._membership[i]].visibility;
      if (visibility !== FrustumPlanes.Containment.Outside) {
        const child = children[i];
        const prevLen = selected.length;
        const settled = child.selectTiles(selected, args, unclipped && visibility === FrustumPlanes.Containment.Inside, pending?.has(child) ?? false);
        if (!settled)
          anyPendingUnsettled = true;
        if (onChild)
          onChild(child, selected.length > prevLen ? selected[prevLen] as GraphicsTile : undefined, settled);
      }
    }
    return anyPendingUnsettled;
  }
}

interface PendingBatch {
  /** ElementTiles modified or inserted in this batch whose fresh graphics are staged until commit. */
  pendingElements: Set<ElementTile>;
  /** Static element Ids (first-edited or deleted in a mixed txn) kept visible until commit. */
  pendingHide: Id64.Uint32Set;
  /** Loaded dynamic graphics from deleted elements in a mixed delete+insert/update txn kept visible until commit. */
  pendingDeletedGraphics: GraphicsTile[];
  /** Timestamp of the first uncommitted edit in this batch (caps total staleness across rapid edits). */
  firstEditMs: number;
  /** Deadline after which we force-commit so a stalled request cannot hold stale graphics indefinitely. */
  deadlineMs: number;
}

const pendingBatchTimeoutMs = 1500;
const pendingBatchMaxStalenessMs = 15_000;

/** The root tile. Each of its children represent a newly-inserted or modified element. */
class RootTile extends DynamicIModelTile implements FeatureAppearanceProvider {
  private readonly _hiddenElements: Id64.Uint32Set;
  public readonly transformToTree: Transform;
  public readonly iModelTransformJson: TransformProps;
  /** The maximum world-space coordinate magnitude, in meters, at which element graphics use absolute float32 positions.
   * At or beyond it, per-element `rtcCenter` centering is used to preserve precision. Threaded down to each [[GraphicsTile]].
   */
  public readonly absolutePositionThreshold: number;
  private readonly _elements: ElementTiles;
  private _hasUnknownRange = false;
  private _blocks?: ElementBlocks;
  private _pendingBatch?: PendingBatch;
  private readonly _selectionCaches = new Map<Viewport, SelectionCache>();

  private get _imodelRoot() { return this.parent as RootIModelTile; }

  private get _elementChildren(): ElementTile[] {
    assert(undefined !== this.children);
    assert(this.children === this._elements.array);
    return this._elements.array;
  }

  public constructor(parent: RootIModelTile, elements: Iterable<ElementGeometryChange>, absolutePositionThreshold: number) {
    const params: TileParams = {
      parent,
      isLeaf: false,
      contentId: "dynamic",
      range: Range3d.createNull(),
      maximumSize: parent.tileScreenSize,
    };

    super(params, parent.tree);

    this._hiddenElements = new Id64.Uint32Set();
    this.absolutePositionThreshold = absolutePositionThreshold;

    const inverseTransform = parent.tree.iModelTransform.inverse();
    assert(undefined !== inverseTransform);
    this.transformToTree = inverseTransform;
    this.iModelTransformJson = parent.tree.iModelTransform.toJSON();

    this._elements = new ElementTiles();
    this.loadChildren(); // initially empty.
    assert(undefined !== this.children);

    this.setIsReady();
    this.handleGeometryChanges(elements);
  }

  public get hiddenElements(): Id64Array {
    if (!this._pendingBatch || this._pendingBatch.pendingHide.isEmpty)
      return this._hiddenElements.toId64Array();

    const combined = new Id64.Uint32Set();
    combined.addIds(this._hiddenElements.toId64Array());
    combined.addIds(this._pendingBatch.pendingHide.toId64Array());
    return combined.toId64Array();
  }

  public get dynamicElements(): Id64Array {
    return this._elements.array.map((tile) => tile.contentId);
  }

  public get appearanceProvider(): FeatureAppearanceProvider {
    // Only this viewport culled the new positions. Other viewports may still need the old graphics.
    const hide = this._culledPendingHide;
    if (!hide)
      return this;

    return { getFeatureAppearance: (source, lo, hi, ...args) => hide.has(lo, hi) ? undefined : this.getFeatureAppearance(source, lo, hi, ...args) };
  }

  public getFeatureAppearance(source: FeatureAppearanceSource, elemLo: number, elemHi: number, subcatLo: number, subcatHi: number, geomClass: GeometryClass, modelLo: number, modelHi: number, type: BatchType, animationNodeId: number): FeatureAppearance | undefined {
    if (this._hiddenElements.has(elemLo, elemHi))
      return undefined;

    return source.getAppearance(elemLo, elemHi, subcatLo, subcatHi, geomClass, modelLo, modelHi, type, animationNodeId);
  }

  private extendRange(range: Range3d): void {
    if (range.isNull)
      this._hasUnknownRange = true;
    else
      this.range.extendRange(range);
  }

  // Only an element that supplied an extreme can move that face of the aggregate range inward.
  private mayShrink(previous: Range3d, next: Range3d): boolean {
    const { low, high } = this.range;
    return previous.isNull || next.isNull
      || (previous.low.x === low.x && next.low.x > low.x)
      || (previous.low.y === low.y && next.low.y > low.y)
      || (previous.low.z === low.z && next.low.z > low.z)
      || (previous.high.x === high.x && next.high.x < high.x)
      || (previous.high.y === high.y && next.high.y < high.y)
      || (previous.high.z === high.z && next.high.z < high.z);
  }

  private ensurePendingBatch(now: number): PendingBatch {
    if (this._pendingBatch) {
      this._pendingBatch.deadlineMs = Math.min(now + pendingBatchTimeoutMs, this._pendingBatch.firstEditMs + pendingBatchMaxStalenessMs);
      return this._pendingBatch;
    }

    return this._pendingBatch = {
      pendingElements: new Set<ElementTile>(),
      pendingHide: new Id64.Uint32Set(),
      pendingDeletedGraphics: [],
      firstEditMs: now,
      deadlineMs: now + pendingBatchTimeoutMs,
    };
  }

  private commitPendingBatch(forReplacement = true, keepUnsettledStale = false): void {
    const batch = this._pendingBatch;
    if (!batch)
      return;

    this._pendingBatch = undefined;
    if (!batch.pendingHide.isEmpty) {
      for (const id of batch.pendingHide.toId64Array())
        this._hiddenElements.addId(id);
    }

    for (const deletedGraphic of batch.pendingDeletedGraphics)
      deletedGraphic[Symbol.dispose]();
    batch.pendingDeletedGraphics.length = 0;

    if (!keepUnsettledStale) {
      for (const elem of batch.pendingElements)
        elem.disposeStaleChild(forReplacement);
    }
    if (this._selectionCaches.size > 0) {
      for (const cache of this._selectionCaches.values()) {
        for (const elem of batch.pendingElements)
          cache.dirty.add(elem);
      }
    }
    batch.pendingElements.clear();
  }

  private clearSelectionCaches(): void {
    for (const cache of this._selectionCaches.values())
      cache.removeDisposeListener();
    this._selectionCaches.clear();
  }

  private deleteSelectionCache(vp: Viewport): void {
    const cache = this._selectionCaches.get(vp);
    if (cache) {
      cache.removeDisposeListener();
      this._selectionCaches.delete(vp);
    }
  }

  public override [Symbol.dispose](): void {
    this.clearSelectionCaches();
    this.commitPendingBatch(false);
    super[Symbol.dispose]();
  }

  public handleGeometryChanges(changes: Iterable<ElementGeometryChange>): void {
    assert(undefined !== this.children);
    this._blocks = undefined;
    const changeList = Array.isArray(changes) ? changes : Array.from(changes);
    if (0 === changeList.length)
      return;

    let hasInsertsOrUpdates = false;
    for (const change of changeList) {
      if (change.type !== DbOpcode.Delete) {
        hasInsertsOrUpdates = true;
        break;
      }
    }

    const batch = hasInsertsOrUpdates ? this.ensurePendingBatch(Date.now()) : this._pendingBatch;
    let rebuildRange = false;

    for (const change of changeList) {
      const tile = this._elements.findEquivalent((t: ElementTile) => compareStrings(t.contentId, change.id));
      if (change.type === DbOpcode.Delete) {
        if (hasInsertsOrUpdates && batch) {
          // Mixed delete+insert/update transaction: retain existing static or dynamic graphic until replacements settle.
          if (!this._hiddenElements.hasId(change.id))
            batch.pendingHide.addId(change.id);
          if (tile) {
            batch.pendingElements.delete(tile);
            const retained = tile.detachBestLoadedChild();
            if (retained)
              batch.pendingDeletedGraphics.push(retained);
            tile[Symbol.dispose]();
            this._elements.remove(tile);
            this.markElementDeletedInCaches(tile);
            rebuildRange = true;
          }
        } else {
          // Pure delete: hide and dispose immediately.
          this._hiddenElements.addId(change.id);
          batch?.pendingHide.deleteId(change.id);
          if (tile) {
            batch?.pendingElements.delete(tile);
            tile[Symbol.dispose]();
            this._elements.remove(tile);
            this.markElementDeletedInCaches(tile);
            rebuildRange = true;
          }
        }
      } else {
        assert(undefined !== batch);
        const range = change.range.isNull ? change.range.clone() : this.transformToTree.multiplyRange(change.range);
        if (tile) {
          rebuildRange ||= this.mayShrink(tile.range, range);
          // Retain loaded graphic as stale fallback until the batch commits.
          tile.update(range, true);
          batch.pendingElements.add(tile);
          this.markElementDirtyInCaches(tile);
        } else {
          // First edit of a static element: defer hiding the static graphic until the replacement graphic settles.
          if (change.type !== DbOpcode.Insert && !this._hiddenElements.hasId(change.id))
            batch.pendingHide.addId(change.id);
          const created = new ElementTile(this, change.id, range);
          this._elements.insert(created);
          batch.pendingElements.add(created);
          this.markElementDirtyInCaches(created);
        }

        if (!rebuildRange)
          this.extendRange(range);
      }
    }

    if (rebuildRange) {
      this._hasUnknownRange = false;
      this.range.setNull();
      for (const element of this._elements)
        this.extendRange(element.range);
    }

    if (batch && batch === this._pendingBatch) {
      // Scale deadline modestly for bulk transactions (~0.25 ms/elem, capped at 15 s) so healthy 10k-30k edits
      // commit atomically without dropping into unbatched progressive draws mid-flight.
      const budgetMs = Math.min(pendingBatchMaxStalenessMs, Math.max(pendingBatchTimeoutMs, Math.ceil(batch.pendingElements.size * 0.25)));
      batch.deadlineMs = Math.min(Date.now() + budgetMs, batch.firstEditMs + pendingBatchMaxStalenessMs);
    }

    this._imodelRoot.updateDynamicRange(this);
  }

  protected _loadChildren(resolve: (children: Tile[] | undefined) => void, _reject: (errpr: Error) => void): void {
    // This is invoked from constructor. We will add a child per element later - for now just mark the children as having been loaded.
    resolve(this._elements.array);
  }

  public get channel(): TileRequestChannel {
    throw new Error("Root dynamic tile has no content");
  }

  public async requestContent(): Promise<TileRequest.Response> {
    assert(false, "Root dynamic tile has no content");
    return undefined;
  }

  public async readContent(_data: TileRequest.ResponseData, _system: RenderSystem, _isCanceled: () => boolean): Promise<TileContent> {
    throw new Error("Root dynamic tile has no content");
  }

  private _hasPendingSelection = false;
  private _culledPendingHide?: Id64.Uint32Set;

  public get hasPendingSelection(): boolean { return this._hasPendingSelection; }

  private markElementDirtyInCaches(elem: ElementTile): void {
    if (0 === this._selectionCaches.size)
      return;
    for (const cache of this._selectionCaches.values()) {
      cache.deleted.delete(elem);
      cache.dirty.add(elem);
    }
  }

  private markElementDeletedInCaches(elem: ElementTile): void {
    if (0 === this._selectionCaches.size)
      return;
    for (const cache of this._selectionCaches.values()) {
      cache.dirty.delete(elem);
      cache.unsettled.delete(elem);
      cache.deleted.add(elem);
    }
  }

  private updateCacheEntry(cache: SelectionCache, child: ElementTile, chosen: GraphicsTile | undefined, settled: boolean): void {
    if (settled)
      cache.unsettled.delete(child);
    else
      cache.unsettled.add(child);

    const prev = cache.selectedByElement.get(child);
    if (prev === chosen)
      return;

    if (undefined === chosen) {
      cache.selectedByElement.delete(child);
      cache.listDirty = true;
      return;
    }

    cache.selectedByElement.set(child, chosen);
    if (undefined !== prev && !cache.listDirty) {
      const slot = cache.slotByElement.get(child);
      if (undefined !== slot) {
        cache.cachedSelected[slot] = chosen;
        return;
      }
    }
    cache.listDirty = true;
  }

  private evaluateSingleForCache(cache: SelectionCache, child: ElementTile, args: TileDrawArgs, knownVisible: boolean, staged: boolean): boolean {
    scratchSingleSelected.length = 0;
    const settled = child.selectTiles(scratchSingleSelected, args, knownVisible, staged);
    const chosen = scratchSingleSelected.length > 0 ? scratchSingleSelected[0] as GraphicsTile : undefined;
    scratchSingleSelected.length = 0;
    this.updateCacheEntry(cache, child, chosen, settled);
    return settled;
  }

  private rebuildCacheList(cache: SelectionCache): void {
    const list = cache.cachedSelected;
    const slots = cache.slotByElement;
    list.length = 0;
    slots.clear();
    for (const [elem, graphic] of cache.selectedByElement) {
      slots.set(elem, list.length);
      list.push(graphic);
    }
    cache.listDirty = false;
  }

  private selectElementChildren(
    selected: Tile[],
    args: TileDrawArgs,
    containment?: FrustumPlanes.Containment,
    pending?: Set<ElementTile>,
    onChild?: (child: ElementTile, tile: GraphicsTile | undefined, settled: boolean) => void,
  ): boolean {
    const children = this._elementChildren;
    let allVisible = false;
    if (undefined !== containment) {
      const unclipped = !args.clip && !args.viewClip && !args.intersectionClip;
      if (containment === FrustumPlanes.Containment.Partial && children.length >= 128) {
        this._blocks ??= new ElementBlocks(children);
        return this._blocks.select(children, selected, args, unclipped, pending, onChild);
      }

      allVisible = unclipped && containment === FrustumPlanes.Containment.Inside;
    }

    let anyPendingUnsettled = false;
    for (const child of children) {
      const prevLen = selected.length;
      const settled = child.selectTiles(selected, args, allVisible, pending?.has(child) ?? false);
      if (!settled)
        anyPendingUnsettled = true;
      if (onChild)
        onChild(child, selected.length > prevLen ? selected[prevLen] as GraphicsTile : undefined, settled);
    }
    return anyPendingUnsettled;
  }

  private selectTilesIncremental(selected: Tile[], args: TileDrawArgs, containment: FrustumPlanes.Containment | undefined, vp: Viewport, viewingSpace: ViewingSpace): void {
    const lodScale = args.context.adjustPixelSizeForLOD(1);
    const allVisible = containment === FrustumPlanes.Containment.Inside;
    let batch = this._pendingBatch;

    const existing = this._selectionCaches.get(vp);
    let activeCache: SelectionCache;
    const isHit = undefined !== existing
      && existing.viewingSpace === viewingSpace
      && existing.lodScale === lodScale
      && existing.location.origin.isExactEqual(args.location.origin)
      && existing.location.matrix.isExactEqual(args.location.matrix);

    if (!isHit) {
      if (existing) {
        existing.viewingSpace = viewingSpace;
        args.location.clone(existing.location);
        existing.lodScale = lodScale;
        existing.selectedByElement.clear();
        existing.slotByElement.clear();
        existing.cachedSelected.length = 0;
        existing.dirty.clear();
        existing.deleted.clear();
        existing.unsettled.clear();
        existing.listDirty = true;
        activeCache = existing;
      } else {
        const removeDisposeListener = vp.onDisposed?.addOnce(() => {
          this._selectionCaches.delete(vp);
        }) ?? (() => {});
        activeCache = {
          viewingSpace,
          location: args.location.clone(),
          lodScale,
          selectedByElement: new Map(),
          slotByElement: new Map(),
          cachedSelected: [],
          dirty: new Set(),
          deleted: new Set(),
          unsettled: new Set(),
          listDirty: true,
          removeDisposeListener,
        };
        this._selectionCaches.set(vp, activeCache);
      }

      scratchSingleSelected.length = 0;
      const anyUnsettled = this.selectElementChildren(
        scratchSingleSelected,
        args,
        containment,
        batch?.pendingElements,
        (child, chosen, settled) => {
          scratchSingleSelected.length = 0;
          if (!settled)
            activeCache.unsettled.add(child);
          if (chosen)
            activeCache.selectedByElement.set(child, chosen);
        },
      );
      scratchSingleSelected.length = 0;

      if (batch) {
        let anyPendingUnsettled = false;
        if (anyUnsettled) {
          for (const elem of activeCache.unsettled) {
            if (batch.pendingElements.has(elem)) {
              anyPendingUnsettled = true;
              break;
            }
          }
        }
        if (!anyPendingUnsettled || Date.now() >= batch.deadlineMs) {
          this.commitPendingBatch(true, anyPendingUnsettled);
          batch = undefined;
          // Re-evaluate only the committed batch elements, not unchanged dynamic elements.
          for (const elem of activeCache.dirty)
            this.evaluateSingleForCache(activeCache, elem, args, allVisible, false);
          activeCache.dirty.clear();
        }
      }
    } else {
      activeCache = existing;
      if (activeCache.deleted.size > 0) {
        for (const elem of activeCache.deleted) {
          if (activeCache.selectedByElement.delete(elem))
            activeCache.listDirty = true;
        }
        activeCache.deleted.clear();
      }

      if (activeCache.dirty.size > 0 || activeCache.unsettled.size > 0) {
        const pending = batch?.pendingElements;
        // Snapshot unsettled if it overlaps with dirty so deletions during iteration don't skip elements.
        const toEvaluate: ElementTile[] = [];
        for (const elem of activeCache.dirty)
          toEvaluate.push(elem);
        for (const elem of activeCache.unsettled) {
          if (!activeCache.dirty.has(elem))
            toEvaluate.push(elem);
        }
        activeCache.dirty.clear();

        for (const elem of toEvaluate)
          this.evaluateSingleForCache(activeCache, elem, args, allVisible, pending?.has(elem) ?? false);
      }

      if (batch) {
        let anyPendingUnsettled = false;
        for (const elem of activeCache.unsettled) {
          if (batch.pendingElements.has(elem)) {
            anyPendingUnsettled = true;
            break;
          }
        }
        if (!anyPendingUnsettled || Date.now() >= batch.deadlineMs) {
          this.commitPendingBatch(true, anyPendingUnsettled);
          batch = undefined;
          for (const elem of activeCache.dirty)
            this.evaluateSingleForCache(activeCache, elem, args, allVisible, false);
          activeCache.dirty.clear();
        }
      }
    }

    if (activeCache.listDirty)
      this.rebuildCacheList(activeCache);

    // Emit cached tiles; recover transparently if TileAdmin LRU freed a cached GraphicsTile's content.
    let evicted: ElementTile[] | undefined;
    const cached = activeCache.cachedSelected;
    for (const tile of cached) {
      if (!tile.isReady || !tile.hasGraphics) {
        const owner = tile.parent;
        if (owner instanceof ElementTile) {
          evicted ??= [];
          evicted.push(owner);
        }
      }
    }
    if (evicted) {
      const pending = batch?.pendingElements;
      for (const elem of evicted)
        this.evaluateSingleForCache(activeCache, elem, args, allVisible, pending?.has(elem) ?? false);
      if (activeCache.listDirty)
        this.rebuildCacheList(activeCache);
    }

    for (const tile of cached) {
      selected.push(tile);
      args.markUsed(tile);
    }

    if (batch) {
      for (const deletedGraphic of batch.pendingDeletedGraphics) {
        if (deletedGraphic.hasGraphics) {
          selected.push(deletedGraphic);
          args.markUsed(deletedGraphic);
        }
      }
      this._hasPendingSelection = true;
    } else {
      this._hasPendingSelection = activeCache.unsettled.size > 0;
    }
  }

  public selectTiles(selected: Tile[], args: TileDrawArgs): void {
    // The aggregate box changes with edits; the root's original bounding sphere does not.
    const containment = this._elementChildren.length >= 16 && !this._hasUnknownRange ? classifyRange(this.range, args) : undefined;
    const batch = this._pendingBatch;
    this._culledPendingHide = undefined;
    if (containment === FrustumPlanes.Containment.Outside) {
      if (args.context?.viewport)
        this.deleteSelectionCache(args.context.viewport);
      if (batch && Date.now() >= batch.deadlineMs)
        this.commitPendingBatch(true, true);
      else if (batch && !batch.pendingHide.isEmpty)
        this._culledPendingHide = batch.pendingHide;
      this._hasPendingSelection = false;
      return;
    }

    const vp = args.context?.viewport;
    const viewingSpace = args.viewingSpace;
    if (vp && viewingSpace && args.worldToViewMap === viewingSpace.worldToViewMap && !args.clip && !args.viewClip && !args.intersectionClip) {
      this.selectTilesIncremental(selected, args, containment, vp, viewingSpace);
      return;
    }

    if (!batch) {
      this._hasPendingSelection = this.selectElementChildren(selected, args, containment);
      return;
    }

    const selectedStart = selected.length;
    const anyPendingUnsettled = this.selectElementChildren(selected, args, containment, batch.pendingElements);

    if (!anyPendingUnsettled || Date.now() >= batch.deadlineMs) {
      // Atomic commit: reveal all fresh replacement graphics together on this exact frame.
      // On a timeout commit, keep stale graphics for any still-loading elements until their own tile settles.
      this.commitPendingBatch(true, anyPendingUnsettled);
      selected.length = selectedStart;
      this._hasPendingSelection = this.selectElementChildren(selected, args, containment);
    } else {
      // Keep graphics from deleted elements in a mixed delete+insert transaction visible until commit.
      for (const deletedGraphic of batch.pendingDeletedGraphics) {
        if (deletedGraphic.hasGraphics) {
          selected.push(deletedGraphic);
          args.markUsed(deletedGraphic);
        }
      }
      this._hasPendingSelection = anyPendingUnsettled;
    }
  }

  public pruneChildren(olderThan: BeTimePoint): void {
    // Never discard ElementTiles - do discard not-recently-used graphics.
    for (const child of this._elementChildren) {
      if (child.pruneChildren(olderThan))
        this.markElementDirtyInCaches(child);
    }
  }
}

/** Represents a single element that has been inserted or had its geometric properties modified during the current [[GraphicalEditingScope]].
 * It has no graphics of its own; it has any number of child tiles, each of which have graphics of a different level of detail.
 * Its contentId is the element's Id.
 */
class ElementTile extends Tile {
  public readonly absolutePositionThreshold: number;
  private _staleChild?: GraphicsTile;

  public constructor(parent: RootTile, elementId: Id64String, range: Range3d) {
    super({
      parent,
      isLeaf: false,
      contentId: elementId,
      range,
      maximumSize: parent.maximumSize,
    }, parent.tree);

    this.absolutePositionThreshold = parent.absolutePositionThreshold;

    this.loadChildren();
    this.setIsReady();
  }

  protected _loadChildren(resolve: (children: Tile[] | undefined) => void, _reject: (error: Error) => void): void {
    // Invoked from constructor. We'll add child tiles later as needed.
    resolve([]);
  }

  public get channel(): TileRequestChannel {
    throw new Error("ElementTile has no content");
  }

  public async requestContent(_isCanceled: () => boolean): Promise<TileRequest.Response> {
    assert(false, "ElementTile has no content");
    return undefined;
  }

  public async readContent(_data: TileRequest.ResponseData, _system: RenderSystem, _isCanceled: () => boolean): Promise<TileContent> {
    throw new Error("ElementTile has no content");
  }

  public pruneChildren(olderThan: BeTimePoint): boolean {
    const children = this.children as GraphicsTile[];
    assert(undefined !== children);

    const partitionIndex = partitionArray(children, (child) => !child.usageMarker.isExpired(olderThan));

    // Remove expired children.
    if (partitionIndex < children.length) {
      const expired = children.splice(partitionIndex);
      for (const child of expired)
        child[Symbol.dispose]();
      // Restore ordering.
      children.sort((x, y) => y.toleranceLog10 - x.toleranceLog10);
      return true;
    }

    return false;
  }

  public override [Symbol.dispose](): void {
    this.disposeStaleChild(false);
    super[Symbol.dispose]();
  }

  public disposeStaleChild(forReplacement: boolean): void {
    const stale = this._staleChild;
    if (!stale)
      return;

    this._staleChild = undefined;
    if (forReplacement) {
      const graphic = stale.produceGraphics();
      if (graphic)
        dynamicBatchSupport.get(IModelApp.renderSystem)?.beginUpdate(graphic);
    }
    stale[Symbol.dispose]();
  }

  public detachBestLoadedChild(): GraphicsTile | undefined {
    const children = this.children as GraphicsTile[] | undefined;
    let best: GraphicsTile | undefined;
    let bestIdx = -1;
    if (children) {
      for (let i = 0; i < children.length; ++i) {
        if (children[i].hasGraphics) {
          best = children[i];
          bestIdx = i;
        }
      }
      if (bestIdx >= 0)
        children.splice(bestIdx, 1);
    }

    if (best)
      return best;

    const stale = this._staleChild;
    this._staleChild = undefined;
    return stale?.hasGraphics ? stale : undefined;
  }

  public selectTiles(selected: Tile[], args: TileDrawArgs, knownVisible: boolean, staged = false): boolean {
    assert(undefined !== this.children);
    if (!knownVisible && this.isRegionCulled(args))
      return true;

    args.markUsed(this);

    // ###TODO: Test content range culled.

    // Compute the ideal chord tolerance.
    assert(this.maximumSize > 0);
    const pixelSize = args.getPixelSizeInMetersAtClosestPoint(this);
    assert(pixelSize > 0);

    // Round down to the nearest power of ten.
    const toleranceLog10 = Math.floor(Math.log10(pixelSize));

    // Find (or create) a child tile of desired tolerance. Also find a child tile that can be substituted for the desired tile if that tile's content is not yet loaded.
    // NB: Children are sorted in descending order by log10(tolerance)
    const children = this.children as GraphicsTile[];
    let closestMatch: GraphicsTile | undefined;
    let exactMatch: GraphicsTile | undefined;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const tol = child.toleranceLog10;
      if (tol > toleranceLog10) {
        assert(undefined === exactMatch);
        if (child.hasGraphics)
          closestMatch = child;
      } else if (tol === toleranceLog10) {
        exactMatch = child;
      } else if (tol < toleranceLog10) {
        if (!exactMatch)
          children.splice(i++, 0, exactMatch = new GraphicsTile(this, toleranceLog10));

        if (child.hasGraphics && (!closestMatch || closestMatch.toleranceLog10 > toleranceLog10))
          closestMatch = child;
      }
    }

    if (!exactMatch) {
      assert(children.length === 0 || children[children.length - 1].toleranceLog10 > toleranceLog10);
      children.push(exactMatch = new GraphicsTile(this, toleranceLog10));
    }

    const settled = exactMatch.isReady || exactMatch.isNotFound;
    if (!exactMatch.isReady)
      args.insertMissing(exactMatch);

    if (staged) {
      // While the transaction batch is pending, display the retained stale graphic instead of popping in fresh ones piecemeal.
      const fallback = this._staleChild?.hasGraphics ? this._staleChild : undefined;
      if (fallback) {
        selected.push(fallback);
        args.markUsed(fallback);
      }
      return settled;
    }

    if (settled && this._staleChild)
      this.disposeStaleChild(exactMatch.hasGraphics);

    if (!exactMatch.isReady) {
      const fallback = closestMatch ?? (this._staleChild?.hasGraphics ? this._staleChild : undefined);
      if (fallback) {
        selected.push(fallback);
        args.markUsed(fallback);
      }
    } else if (exactMatch.hasGraphics) {
      selected.push(exactMatch);
      args.markUsed(exactMatch);
    }

    return settled;
  }

  public update(range: Range3d, retainStale = false): void {
    range.clone(this.range);
    const center = this.range.low.interpolate(0.5, this.range.high);
    const radius = 0.5 * this.range.low.distance(this.range.high);
    this.boundingSphere.init(center, radius);

    // Only a replacement, not pruning or deletion, can reuse a slot in a shared batch.
    assert(undefined !== this.children);
    const children = this.children as GraphicsTile[];
    let nextStale: GraphicsTile | undefined;
    if (retainStale) {
      // Keep the highest-detail (last) loaded graphic as stale fallback until the batch commits.
      for (let i = children.length - 1; i >= 0; --i) {
        if (children[i].hasGraphics) {
          nextStale = children[i];
          break;
        }
      }
    }

    if (nextStale)
      this.disposeStaleChild(false);

    for (const child of children) {
      if (child === nextStale)
        continue;
      const graphic = child.produceGraphics();
      if (graphic)
        dynamicBatchSupport.get(IModelApp.renderSystem)?.beginUpdate(graphic);
      child[Symbol.dispose]();
    }

    if (nextStale)
      this._staleChild = nextStale;

    this.children.length = 0;
  }
}

function* makeIdSequence() {
  let current = 0;
  while (true) {
    if (current >= Number.MAX_SAFE_INTEGER)
      current = 0;

    yield ++current;
  }
}

const requestIdSequence = makeIdSequence();

/** Supplies graphics of a specific LOD for a single element. */
class GraphicsTile extends Tile {
  public readonly toleranceLog10: number;
  public readonly tolerance: number;
  public readonly absolutePositionThreshold: number;

  public constructor(parent: ElementTile, toleranceLog10: number) {
    assert(Math.round(toleranceLog10) === toleranceLog10);
    super({
      parent,
      isLeaf: true,
      contentId: `${parent.contentId}_${toleranceLog10}`,
      range: parent.range,
      maximumSize: parent.maximumSize,
    }, parent.tree);

    this.toleranceLog10 = toleranceLog10;
    this.tolerance = 10 ** toleranceLog10;
    this.absolutePositionThreshold = parent.absolutePositionThreshold;
  }

  public override computeLoadPriority(): number {
    // We want the element's graphics to be updated as soon as possible
    return 0;
  }

  protected _loadChildren(resolve: (children: Tile[] | undefined) => void, _reject: (error: Error) => void): void {
    resolve(undefined);
  }

  public get channel(): TileRequestChannel {
    return IModelApp.tileAdmin.channels.elementGraphicsRpc;
  }

  public async requestContent(_isCanceled: () => boolean): Promise<TileRequest.Response> {
    // ###TODO tree flags (enforce display priority)
    // ###TODO classifiers, animation

    assert(undefined !== this.parent);

    const requestId = requestIdSequence.next();
    assert(!requestId.done);

    assert(this.tree instanceof IModelTileTree);
    const idProvider = this.tree.contentIdProvider;

    // Use absolute positions (better performance) only when the element's world-space coordinates are
    // small enough that float32 precision is adequate. For projects far from the coordinate system origin,
    // large coordinates cause visible precision artifacts (jagged curves). At or beyond the threshold, fall back
    // to per-element rtcCenter centering. The threshold is supplied by whatever created this dynamic branch
    // (see DynamicIModelTile.create) - e.g. the active GraphicalEditingScope.dynamicGraphicsAbsolutePositionThreshold.
    // NOTE: Using range.center is correct for rigid iModelTransforms (the typical case). For non-rigid transforms,
    // checking all 8 range.corners() would be more precise (e.g. for an element whose box straddles the origin).
    const worldCenter = this.tree.iModelTransform.multiplyPoint3d(this.range.center);
    const maxCoord = Math.max(Math.abs(worldCenter.x), Math.abs(worldCenter.y), Math.abs(worldCenter.z));
    // A null range has no geometry or unknown extent, so rtcCenter (the safer, precision-preserving default) is used.
    const useAbsolutePositions = !this.range.isNull && maxCoord < this.absolutePositionThreshold;

    const props: ElementGraphicsRequestProps = {
      id: requestId.value.toString(16),
      elementId: this.parent.contentId,
      toleranceLog10: this.toleranceLog10,
      formatVersion: idProvider.majorFormatVersion,
      location: (this.parent.parent as RootTile).iModelTransformJson,
      contentFlags: idProvider.contentFlags,
      omitEdges: !this.tree.edgeOptions,
      edgeType: this.tree.edgeOptions && "non-indexed" !== this.tree.edgeOptions.type ? 2 : 1,
      smoothPolyfaceEdges: this.tree.edgeOptions && this.tree.edgeOptions.smooth,
      clipToProjectExtents: this.tree.is3d,
      sectionCut: this.tree.stringifiedSectionClip,
      quantizePositions: false,
      useAbsolutePositions,
    };

    return IModelApp.tileAdmin.requestElementGraphics(this.tree.iModel, props);
  }

  public async readContent(data: TileRequest.ResponseData, system: RenderSystem, isCanceled: () => boolean): Promise<TileContent> {
    if (undefined === isCanceled)
      isCanceled = () => !this.isLoading;

    assert(data instanceof Uint8Array);
    const stream = ByteStream.fromUint8Array(data);

    const position = stream.curPos;
    const format = stream.readUint32();
    stream.curPos = position;

    // ###TODO: IModelGraphics format wraps IModel format.
    assert(TileFormat.IModel === format);

    const tree = this.tree;
    assert(tree instanceof IModelTileTree);
    const { iModel, modelId, is3d, containsTransformNodes } = tree;
    try {
      return await readImdlContent({
        stream, iModel, modelId, is3d, system, isCanceled, containsTransformNodes,
        type: tree.batchType,
        loadEdges: false !== tree.edgeOptions,
        options: { tileId: this.contentId },
        timeline: tree.timeline,
        batchDynamicGraphics: is3d && !containsTransformNodes && !tree.timeline && tree.batchType === BatchType.Primary
          && !tree.stringifiedSectionClip && (this.parent?.parent?.children?.length ?? 0) >= dynamicBatchSize,
      });
    } catch {
      return { isLeaf: true };
    }
  }
}
