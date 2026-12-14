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
import { Range3d, Transform } from "@itwin/core-geometry";
import {
  BatchType, ElementGeometryChange, ElementGraphicsRequestProps, FeatureAppearance, FeatureAppearanceProvider, FeatureAppearanceSource, Frustum, FrustumPlanes, GeometryClass, TileFormat,
} from "@itwin/core-common";
import { RenderSystem } from "../../render/RenderSystem";
import { dynamicBatchSize, dynamicBatchSupport } from "../render/DynamicBatchSupport";
import { IModelApp } from "../../IModelApp";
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

  public select(children: ElementTile[], selected: Tile[], args: TileDrawArgs, unclipped: boolean): void {
    for (const block of this._blocks)
      if (!block.range.isNull)
        block.visibility = classifyRange(block.range, args);

    for (let i = 0; i < children.length; ++i) {
      const visibility = this._blocks[this._membership[i]].visibility;
      if (visibility !== FrustumPlanes.Containment.Outside)
        children[i].selectTiles(selected, args, unclipped && visibility === FrustumPlanes.Containment.Inside);
    }
  }
}

/** The root tile. Each of its children represent a newly-inserted or modified element. */
class RootTile extends DynamicIModelTile implements FeatureAppearanceProvider {
  private readonly _hiddenElements: Id64.Uint32Set;
  public readonly transformToTree: Transform;
  /** The maximum world-space coordinate magnitude, in meters, at which element graphics use absolute float32 positions.
   * At or beyond it, per-element `rtcCenter` centering is used to preserve precision. Threaded down to each [[GraphicsTile]].
   */
  public readonly absolutePositionThreshold: number;
  private readonly _elements: ElementTiles;
  private _hasUnknownRange = false;
  private _blocks?: ElementBlocks;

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

    this._elements = new ElementTiles();
    this.loadChildren(); // initially empty.
    assert(undefined !== this.children);

    this.setIsReady();
    this.handleGeometryChanges(elements);
  }

  public get hiddenElements(): Id64Array {
    return this._hiddenElements.toId64Array();
  }

  public get dynamicElements(): Id64Array {
    return this._elements.array.map((tile) => tile.contentId);
  }

  public get appearanceProvider(): FeatureAppearanceProvider {
    return this;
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

  public handleGeometryChanges(changes: Iterable<ElementGeometryChange>): void {
    assert(undefined !== this.children);
    this._blocks = undefined;
    let rebuildRange = false;
    for (const change of changes) {
      if (change.type !== DbOpcode.Insert)
        this._hiddenElements.addId(change.id);

      const tile = this._elements.findEquivalent((t: ElementTile) => compareStrings(t.contentId, change.id));
      if (change.type === DbOpcode.Delete) {
        if (tile) {
          tile[Symbol.dispose]();
          this._elements.remove(tile);
          rebuildRange = true;
        }
      } else {
        const range = change.range.isNull ? change.range.clone() : this.transformToTree.multiplyRange(change.range);
        if (tile) {
          rebuildRange ||= this.mayShrink(tile.range, range);
          tile.update(range);
        } else {
          this._elements.insert(new ElementTile(this, change.id, range));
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

  public get hasPendingSelection(): boolean { return this._hasPendingSelection; }

  public selectTiles(selected: Tile[], args: TileDrawArgs): void {
    const missingBefore = args.context.missingTiles.size;
    const children = this._elementChildren;
    let allVisible = false;
    // The aggregate box changes with edits; the root's original bounding sphere does not.
    if (children.length >= 16 && !this._hasUnknownRange) {
      const containment = classifyRange(this.range, args);
      if (containment === FrustumPlanes.Containment.Outside) {
        this._hasPendingSelection = false;
        return;
      }

      const unclipped = !args.clip && !args.viewClip && !args.intersectionClip;
      if (containment === FrustumPlanes.Containment.Partial && children.length >= 128) {
        this._blocks ??= new ElementBlocks(children);
        this._blocks.select(children, selected, args, unclipped);
        this._hasPendingSelection = args.context.missingTiles.size > missingBefore;
        return;
      }

      allVisible = unclipped && containment === FrustumPlanes.Containment.Inside;
    }

    for (const child of children)
      child.selectTiles(selected, args, allVisible);
    this._hasPendingSelection = args.context.missingTiles.size > missingBefore;
  }

  public pruneChildren(olderThan: BeTimePoint): void {
    // Never discard ElementTiles - do discard not-recently-used graphics.
    for (const child of this._elementChildren)
      child.pruneChildren(olderThan);
  }
}

/** Represents a single element that has been inserted or had its geometric properties modified during the current [[GraphicalEditingScope]].
 * It has no graphics of its own; it has any number of child tiles, each of which have graphics of a different level of detail.
 * Its contentId is the element's Id.
 */
class ElementTile extends Tile {
  public readonly absolutePositionThreshold: number;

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

  public pruneChildren(olderThan: BeTimePoint): void {
    const children = this.children as GraphicsTile[];
    assert(undefined !== children);

    const partitionIndex = partitionArray(children, (child) => !child.usageMarker.isExpired(olderThan));

    // Remove expired children.
    if (partitionIndex < children.length) {
      const expired = children.splice(partitionIndex);
      for (const child of expired)
        child[Symbol.dispose]();
    }

    // Restore ordering.
    children.sort((x, y) => y.toleranceLog10 - x.toleranceLog10);
  }

  public selectTiles(selected: Tile[], args: TileDrawArgs, knownVisible: boolean): void {
    assert(undefined !== this.children);
    if (!knownVisible && this.isRegionCulled(args))
      return;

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

    if (!exactMatch.isReady) {
      args.insertMissing(exactMatch);
      if (closestMatch) {
        selected.push(closestMatch);
        args.markUsed(closestMatch);
      }
    } else if (exactMatch.hasGraphics) {
      selected.push(exactMatch);
      args.markUsed(exactMatch);
    }
  }

  public update(range: Range3d): void {
    range.clone(this.range);
    const center = this.range.low.interpolate(0.5, this.range.high);
    const radius = 0.5 * this.range.low.distance(this.range.high);
    this.boundingSphere.init(center, radius);

    // Only a replacement, not pruning or deletion, can reuse a slot in a shared batch.
    assert(undefined !== this.children);
    for (const child of this.children) {
      const graphic = child.produceGraphics();
      if (graphic)
        dynamicBatchSupport.get(IModelApp.renderSystem)?.beginUpdate(graphic);
      child[Symbol.dispose]();
    }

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
      location: this.tree.iModelTransform.toJSON(),
      contentFlags: idProvider.contentFlags,
      omitEdges: !this.tree.edgeOptions,
      edgeType: this.tree.edgeOptions && "non-indexed" !== this.tree.edgeOptions.type ? 2 : 1,
      smoothPolyfaceEdges: this.tree.edgeOptions && this.tree.edgeOptions.smooth,
      clipToProjectExtents: this.tree.is3d,
      sectionCut: this.tree.stringifiedSectionClip,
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
