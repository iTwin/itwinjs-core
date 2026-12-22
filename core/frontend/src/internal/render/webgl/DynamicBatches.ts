/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { dispose } from "@itwin/core-bentley";
import { Feature, FeatureIndexType, FeatureTable, LinePixels, ModelFeature, PackedFeatureTable, PolylineTypeFlags, QParams3d, RenderFeatureTable } from "@itwin/core-common";
import { Point3d, Range3d, Transform, XYZ } from "@itwin/core-geometry";
import { ImdlModel } from "../../../common/imdl/ImdlModel";
import { toVertexTable } from "../../../common/imdl/ParseImdlDocument";
import { BatchOptions } from "../../../common/render/BatchOptions";
import { allocateIndexedEdges, EdgeParams, EdgeTable, IndexedEdgeParams, SegmentEdgeParams, setIndexedEdge } from "../../../common/internal/render/EdgeParams";
import { MeshParams } from "../../../common/internal/render/MeshParams";
import { PolylineParams } from "../../../common/internal/render/PolylineParams";
import { SurfaceRenderMaterial, SurfaceType } from "../../../common/internal/render/SurfaceParams";
import { VertexIndices } from "../../../common/internal/render/VertexIndices";
import { computeDimensions } from "../../../common/internal/render/VertexTable";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { RenderGraphic } from "../../../render/RenderGraphic";
import { RenderMemory } from "../../../render/RenderMemory";
import { RenderSystem } from "../../../render/RenderSystem";
import { dynamicBatchSize as minGroupSize } from "../DynamicBatchSupport";
import { LUTGeometry } from "./CachedGeometry";
import { Batch, Branch, Graphic, GraphicsArray } from "./Graphic";
import { MeshGraphic } from "./Mesh";
import { PolylineGeometry } from "./Polyline";
import { Primitive } from "./Primitive";
import { RenderCommands } from "./RenderCommands";
import { RenderPass } from "./RenderFlags";

// Bound per-member and merged-group CPU/GPU allocation size so 20k-30k elements coalesce into ~10-15 draw calls.
const maxGroupSize = 2048;
const maxMemberBytes = 64 * 1024;
const maxGroupBytes = 2 * 1024 * 1024;
const maxRebaseDistance = 5_000;
const maxMismatchDissolves = 3;
const vertexStride = 5 * 4;
const scratchFloatBuf = new ArrayBuffer(4);
const scratchU32 = new Uint32Array(scratchFloatBuf);
const scratchF32 = new Float32Array(scratchFloatBuf);
type Params = PolylineParams | MeshParams;

function rebaseUnquantizedPositions(data: Uint8Array, numVertices: number, dx: number, dy: number, dz: number): void {
  if (0 === dx && 0 === dy && 0 === dz)
    return;

  for (let v = 0; v < numVertices; ++v) {
    const base = v * vertexStride;
    for (let c = 0; c < 3; ++c) {
      const delta = 0 === c ? dx : (1 === c ? dy : dz);
      if (0 === delta)
        continue;

      scratchU32[0] = data[base + c] | (data[base + 4 + c] << 8) | (data[base + 8 + c] << 16) | (data[base + 12 + c] << 24);
      scratchF32[0] += delta;
      const u = scratchU32[0];
      data[base + c] = u & 0xff;
      data[base + 4 + c] = (u >>> 8) & 0xff;
      data[base + 8 + c] = (u >>> 16) & 0xff;
      data[base + 12 + c] = (u >>> 24) & 0xff;
    }
  }
}

function edgeByteSize(edges: EdgeParams | undefined): number {
  if (!edges)
    return 0;
  let bytes = 0;
  if (edges.segments)
    bytes += edges.segments.indices.data.length + edges.segments.endPointAndQuadIndices.length;
  if (edges.indexed)
    bytes += edges.indexed.indices.data.length + edges.indexed.edges.data.length;
  return bytes;
}

function memberByteSize(params: Params): number {
  const count = ("surface" in params ? params.surface : params.polyline).indices.length;
  return params.vertices.data.length + ("surface" in params ? 3 * count + edgeByteSize(params.edges) : 10 * count);
}

function writeFeatureIndex(data: Uint8Array, offset: number, featureIndex: number): void {
  data[offset + 3] = featureIndex & 0xff;
  data[offset + 7] = (featureIndex >>> 8) & 0xff;
  data[offset + 11] = (featureIndex >>> 16) & 0xff;
}

function createBatch(system: RenderSystem, params: Params, features: RenderFeatureTable, range: Range3d, tileId?: string): Batch | undefined {
  const geometry = "surface" in params ? system.createMeshGeometry(params) : system.createPolylineGeometry(params);
  if (!geometry)
    return undefined;

  const graphic = system.createRenderGraphic(geometry);
  if (!graphic) {
    dispose(geometry);
    return undefined;
  }

  return new Batch(graphic, features, range, { tileId });
}

function readIndex(data: Uint8Array, offset: number): number {
  return data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16);
}

// Packed segments contain two 24-bit endpoints. Silhouettes append two oct-encoded normals.
function visitEdges(table: EdgeTable, count: number, visit: (a: number, b: number, normals?: number) => boolean): boolean {
  const { data, numSegments, silhouettePadding } = table;
  const base = numSegments * 6 + silhouettePadding;
  for (let i = 0; i < count; ++i) {
    const segment = i < numSegments;
    const offset = segment ? i * 6 : base + (i - numSegments) * 10;
    const normals = segment ? undefined : readIndex(data, offset + 6) | (data[offset + 9] << 24);
    if (!visit(readIndex(data, offset), readIndex(data, offset + 3), normals))
      return false;
  }
  return true;
}

function copyEdges(source: ImdlModel.EdgeParams, numVertices: number): EdgeParams | undefined {
  if (source.silhouettes || source.polylines)
    return undefined;

  let segments: SegmentEdgeParams | undefined;
  if (source.segments) {
    const segCount = source.segments.indices.length / 3;
    if (!segCount || segCount % 6 !== 0 || source.segments.endPointAndQuadIndices.length !== segCount * 4)
      return undefined;
    const { indices, endPointAndQuadIndices } = source.segments;
    for (let i = 0; i < segCount; ++i)
      if (readIndex(indices, i * 3) >= numVertices || readIndex(endPointAndQuadIndices, i * 4) >= numVertices)
        return undefined;

    segments = { indices: new VertexIndices(indices.slice()), endPointAndQuadIndices: endPointAndQuadIndices.slice() };
  }

  let indexed: IndexedEdgeParams | undefined;
  if (source.indexed) {
    const { indices: idxBytes, edges } = source.indexed;
    const numEdges = idxBytes.length / 18; // 6 indices * 3 bytes per edge quad
    if (!numEdges || idxBytes.length % 18 !== 0 || edges.numSegments > numEdges)
      return undefined;
    const numSilhouettes = numEdges - edges.numSegments;
    const minBytes = edges.numSegments * 6 + (numSilhouettes > 0 ? edges.silhouettePadding + numSilhouettes * 10 : 0);
    if (edges.data.length < minBytes || !visitEdges(edges, numEdges, (a, b) => a < numVertices && b < numVertices))
      return undefined;
    indexed = { indices: new VertexIndices(idxBytes.slice()), edges: { ...edges, data: edges.data.slice() } };
  }

  if (!segments && !indexed)
    return undefined;

  return { weight: source.weight, linePixels: source.linePixels, segments, indexed };
}

// Copy only supported vertex and index data, not views into the entire iMdl buffer.
function copyParams(source: ImdlModel.PolylineParams | ImdlModel.MeshParams, resolvedMaterial?: SurfaceRenderMaterial): Params | undefined {
  const v = source.vertices;
  if (!v.usesUnquantizedPositions || v.numVertices < 2 || v.numRgbaPerVertex !== 5 || v.width !== v.numVertices * 5 || v.height !== 1
    || v.data.length !== v.numVertices * vertexStride || v.hasTranslucency || undefined === v.uniformColor || v.uvParams
    || v.featureIndexType !== FeatureIndexType.Uniform || v.uniformFeatureID !== 0)
    return undefined;

  const bytes = "surface" in source ? source.surface.indices : source.polyline.indices;
  const count = bytes.length / 3;
  if (!count || count % 3 !== 0)
    return undefined;

  // The first three alpha bytes of each unquantized vertex must encode local feature zero.
  for (let offset = 0; offset < v.data.length; offset += vertexStride)
    if (v.data[offset + 3] || v.data[offset + 7] || v.data[offset + 11])
      return undefined;

  if ("surface" in source) {
    const { type, fillFlags, hasBakedLighting, material, textureMapping } = source.surface;
    if (source.auxChannels || textureMapping || hasBakedLighting || (type !== SurfaceType.Lit && type !== SurfaceType.Unlit))
      return undefined;
    if (material && !resolvedMaterial)
      return undefined;

    for (let i = 0; i < count; ++i)
      if (readIndex(bytes, i * 3) >= v.numVertices)
        return undefined;

    const edges = source.edges ? copyEdges(source.edges, v.numVertices) : undefined;
    if (source.edges && !edges)
      return undefined;

    // Pack vertex and index copies into one ArrayBuffer instead of separate small allocations.
    const meshBuf = new ArrayBuffer(v.data.length + bytes.length);
    const meshVCopy = new Uint8Array(meshBuf, 0, v.data.length);
    meshVCopy.set(v.data);
    const meshICopy = new Uint8Array(meshBuf, v.data.length, bytes.length);
    meshICopy.set(bytes);
    const meshVertices = { ...toVertexTable(v), data: meshVCopy };
    const meshParams: MeshParams = {
      vertices: meshVertices,
      isPlanar: source.isPlanar,
      edges,
      surface: { type, fillFlags, hasBakedLighting, indices: new VertexIndices(meshICopy), material: resolvedMaterial },
    };
    return memberByteSize(meshParams) <= maxMemberBytes ? meshParams : undefined;
  }

  if (v.data.length + 10 * count > maxMemberBytes)
    return undefined;

  const { polyline } = source;
  if (source.type !== PolylineTypeFlags.Normal || source.linePixels !== LinePixels.Solid || source.hasCumulativeDistances
    || polyline.prevIndices.length !== bytes.length || polyline.nextIndicesAndParams.length !== 4 * count)
    return undefined;

  const prev = polyline.prevIndices;
  const next = polyline.nextIndicesAndParams;
  for (let i = 0; i < count; ++i) {
    if (readIndex(bytes, i * 3) >= v.numVertices || readIndex(prev, i * 3) >= v.numVertices
      || next[4 * i] >= v.numVertices || next[4 * i + 1] !== 0 || next[4 * i + 2] !== 0)
      return undefined;
  }

  // Pack all 4 small buffers into one contiguous ArrayBuffer.
  const packed = new ArrayBuffer(v.data.length + bytes.length + prev.length + next.length);
  let off = 0;
  const vCopy = new Uint8Array(packed, off, v.data.length);
  vCopy.set(v.data);
  off += v.data.length;
  const iCopy = new Uint8Array(packed, off, bytes.length);
  iCopy.set(bytes);
  off += bytes.length;
  const pCopy = new Uint8Array(packed, off, prev.length);
  pCopy.set(prev);
  off += prev.length;
  const nCopy = new Uint8Array(packed, off, next.length);
  nCopy.set(next);

  const vertices = { ...toVertexTable(v), data: vCopy };
  return { ...source, vertices, polyline: { indices: new VertexIndices(iCopy), prevIndices: new VertexIndices(pCopy), nextIndicesAndParams: nCopy } };
}

/** Create a dynamic batch Member directly from a parsed iMdl document without uploading throwaway per-element WebGL buffers.
 * Falls back to undefined for primitives needing material/texture resolution or custom BatchOptions.
 * @internal
 */
export function createDynamicGraphic(
  document: ImdlModel.Document,
  features: RenderFeatureTable,
  range: Range3d,
  options: BatchOptions | undefined,
  system: RenderSystem,
): RenderGraphic | undefined {
  const tileId = options?.tileId;
  if (!tileId || options.locateOnly || options.noFlash || options.noHilite || options.noEmphasis)
    return undefined;
  if (document.nodes.length !== 1 || range.isNull || document.featureTable.multiModel
    || document.featureTable.animationNodeIds || document.featureTable.numFeatures !== 1)
    return undefined;

  const node = document.nodes[0];
  if (undefined !== node.animationNodeId || undefined !== node.layerId || node.primitives?.length !== 1)
    return undefined;

  const primitive = node.primitives[0];
  if ((primitive.type !== "polyline" && primitive.type !== "mesh") || primitive.modifier)
    return undefined;

  // Meshes with a material need decodeImdlGraphics to resolve the material; fall back to wrapDynamicGraphic.
  if (primitive.type === "mesh" && primitive.params.surface.material)
    return undefined;

  const feature = features.getFeature(0, ModelFeature.create());
  if (!tileId.startsWith(`${feature.elementId}_`) || feature.modelId !== features.batchModelId)
    return undefined;

  const params = copyParams(primitive.params);
  return params ? new Member(system, undefined, tileId, feature.elementId, params, features, range) : undefined;
}

/** @internal */
export function wrapDynamicGraphic(graphic: RenderGraphic, document: ImdlModel.Document, system: RenderSystem): RenderGraphic {
  if (!(graphic instanceof Batch) || !graphic.tileId || document.nodes.length !== 1 || graphic.range.isNull
    || document.featureTable.multiModel || document.featureTable.animationNodeIds || document.featureTable.numFeatures !== 1)
    return graphic;

  const node = document.nodes[0];
  if (undefined !== node.animationNodeId || undefined !== node.layerId || node.primitives?.length !== 1)
    return graphic;

  const primitive = node.primitives[0];
  if ((primitive.type !== "polyline" && primitive.type !== "mesh") || primitive.modifier)
    return graphic;

  const feature = graphic.featureTable.getFeature(0, ModelFeature.create());
  if (!graphic.tileId.startsWith(`${feature.elementId}_`) || feature.modelId !== graphic.featureTable.batchModelId)
    return graphic;

  let resolvedMaterial: SurfaceRenderMaterial | undefined;
  if (primitive.type === "mesh" && primitive.params.surface.material) {
    if (primitive.params.surface.material.isAtlas || !(graphic.graphic instanceof MeshGraphic))
      return graphic;
    const matInfo = graphic.graphic.meshData.materialInfo;
    if (!matInfo || matInfo.isAtlas || matInfo.hasTranslucency)
      return graphic;
    resolvedMaterial = { isAtlas: false, material: matInfo };
  }

  const params = copyParams(primitive.params, resolvedMaterial);
  return params ? new Member(system, graphic, graphic.tileId, feature.elementId, params, graphic.featureTable, graphic.range) : graphic;
}

// Each tile owns its member for its entire lifetime. Only its GPU representation changes.
class Member extends Graphic {
  public readonly features: RenderFeatureTable;
  public readonly range: Range3d;
  public readonly byteSize: number;
  public group?: Group;
  public groupIndex = -1;
  public isDisposed = false;
  private _mismatches = 0;
  private _batch?: Batch;

  public constructor(
    public readonly system: RenderSystem,
    batch: Batch | undefined,
    public readonly tileId: string,
    public readonly elementId: string,
    public readonly params: Params,
    features: RenderFeatureTable,
    range: Range3d,
  ) {
    super();
    this.features = features;
    this.range = range;
    this.byteSize = memberByteSize(params);
    this._batch = batch;
  }

  public get canJoin(): boolean { return !this.isDisposed && this._mismatches < maxMismatchDissolves; }
  public onMismatchDissolve(): void { ++this._mismatches; }

  public get isPickable() { return true; }
  public override unionRange(range: Range3d) { range.extendRange(this.range); }
  public collectStatistics(stats: RenderMemory.Statistics) {
    this._batch?.collectStatistics(stats);
    if (this.group?.owner === this)
      this.group.collectStatistics(stats);
  }

  public compatibleWith(other: Member): boolean {
    const a = this.params;
    const b = other.params;
    if (this.features.batchModelId !== other.features.batchModelId || a.isPlanar !== b.isPlanar || a.vertices.uniformColor?.tbgr !== b.vertices.uniformColor?.tbgr)
      return false;

    if ("surface" in a) {
      if (!("surface" in b) || a.surface.type !== b.surface.type || a.surface.fillFlags !== b.surface.fillFlags)
        return false;
      const matA = a.surface.material && !a.surface.material.isAtlas ? a.surface.material.material : undefined;
      const matB = b.surface.material && !b.surface.material.isAtlas ? b.surface.material.material : undefined;
      if (matA !== matB)
        return false;
      const ea = a.edges;
      const eb = b.edges;
      if (Boolean(ea) !== Boolean(eb))
        return false;
      if (ea && eb)
        return ea.weight === eb.weight && ea.linePixels === eb.linePixels
          && Boolean(ea.segments) === Boolean(eb.segments) && Boolean(ea.indexed) === Boolean(eb.indexed);
      return true;
    }

    return "polyline" in b && a.weight === b.weight;
  }

  public join(group: Group, index: number) {
    this.group = group;
    this.groupIndex = index;
    this._batch = dispose(this._batch);
  }

  public dispose() {
    this.isDisposed = true;
    if (this.group?.pending !== this)
      this.group?.[Symbol.dispose]();
    this._batch = dispose(this._batch);
  }

  private get _individual() {
    if (this.isDisposed)
      return undefined;

    this.group?.[Symbol.dispose]();
    return this._batch ??= createBatch(this.system, this.params, this.features, this.range, this.tileId);
  }

  public addCommands(commands: RenderCommands) { this._individual?.addCommands(commands); }
  public override addHiliteCommands(commands: RenderCommands, pass: RenderPass) { this._individual?.addHiliteCommands(commands, pass); }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function sameTopology(a: Params, b: Params): boolean {
  if (a.vertices.numVertices !== b.vertices.numVertices)
    return false;

  if ("surface" in a)
    return "surface" in b && equalBytes(a.surface.indices.data, b.surface.indices.data);

  return "polyline" in b && equalBytes(a.polyline.indices.data, b.polyline.indices.data)
    && equalBytes(a.polyline.prevIndices.data, b.polyline.prevIndices.data) && equalBytes(a.polyline.nextIndicesAndParams, b.polyline.nextIndicesAndParams);
}

/** Retain a slot for compatible in-place vertex updates (both absolute and pure-translation rtcCenter graphics).
 * @internal
 */
export function beginDynamicUpdate(graphic: RenderGraphic): void {
  const member = memberOf(graphic);
  if (member)
    member.group?.suspend(member);
}

class Group extends GraphicsArray {
  private _patch?: { geometry: LUTGeometry, firstTexel: number, index: number };
  private _fallback?: Graphic[];
  private _origins?: Point3d[];
  private readonly _entries: RenderGraphic[];
  private _wrapped?: RenderGraphic;
  public readonly placement?: Transform;
  public rebased: boolean;

  public constructor(public readonly members: Member[], entries: RenderGraphic[], private _batch: Batch | undefined, placement?: Transform, rebased = false, origins?: XYZ[]) {
    super(members);
    this._entries = entries;
    this.placement = placement?.clone();
    this.rebased = rebased;
    this._origins = origins ? origins.map((o) => Point3d.createFrom(o)) : undefined;
    for (let i = 0; i < members.length; ++i)
      members[i].join(this, i);
  }

  public outputGraphic(system: RenderSystem): RenderGraphic {
    if (!this.placement)
      return this;
    if (!this._wrapped) {
      const branch = new GraphicBranch(false);
      branch.add(this);
      this._wrapped = system.createBranch(branch, this.placement);
    }
    return this._wrapped;
  }

  public get pending() { return this._patch ? this.members[this._patch.index] : undefined; }
  public get owner() { return this.members[this._patch?.index === 0 ? 1 : 0]; }

  public suspend(member: Member): void {
    const batch = this._batch;
    if (this._patch || !batch)
      return;

    const graphic = batch.graphic;
    const primitive = graphic instanceof MeshGraphic && graphic.primitives.length === 1 ? graphic.primitives[0] : graphic;
    const geometry = primitive instanceof Primitive ? primitive.cachedGeometry.asLUT : undefined;
    if (!geometry)
      return;

    // A second simultaneous change dissolves the group through the normal disposal path.
    let firstTexel = 0;
    let firstIndex = 0;
    for (const [index, current] of this.members.entries()) {
      const params = current.params;
      const count = ("surface" in params ? params.surface : params.polyline).indices.length;
      if (current === member) {
        this._patch = { geometry, firstTexel, index };
        geometry.omitIndices(firstIndex, count);
        batch.pendingFeatureIndex = index;
        return;
      }
      firstTexel += params.vertices.width;
      firstIndex += count;
    }
  }

  private replace(member: Member, entry: RenderGraphic): boolean {
    const batch = this._batch;
    const patch = this._patch;
    if (!batch || !patch || !member.canJoin)
      return false;

    const old = this.members[patch.index];
    if (member.tileId !== old.tileId || !old.compatibleWith(member) || !sameTopology(old.params, member.params))
      return false;

    const previous = old.features.getFeature(0, ModelFeature.create());
    const replacement = member.features.getFeature(0, ModelFeature.create());
    if (previous.subCategoryId !== replacement.subCategoryId || previous.geometryClass !== replacement.geometryClass)
      return false;

    const newOrigin = entry instanceof Branch ? entry.localToWorldTransform.origin : undefined;
    const baseOrigin = this.placement?.origin;
    const dx = baseOrigin && newOrigin ? newOrigin.x - baseOrigin.x : 0;
    const dy = baseOrigin && newOrigin ? newOrigin.y - baseOrigin.y : 0;
    const dz = baseOrigin && newOrigin ? newOrigin.z - baseOrigin.z : 0;
    const hasOffset = 0 !== dx || 0 !== dy || 0 !== dz;
    if (hasOffset && (!this.placement || !this.placement.matrix.isIdentity))
      return false;

    const range = Range3d.createNull();
    const origins = this._origins;
    for (let i = 0; i < this.members.length; ++i) {
      const current = i === patch.index ? member : this.members[i];
      const origin = i === patch.index ? newOrigin : origins?.[i];
      const ox = baseOrigin && origin ? origin.x - baseOrigin.x : 0;
      const oy = baseOrigin && origin ? origin.y - baseOrigin.y : 0;
      const oz = baseOrigin && origin ? origin.z - baseOrigin.z : 0;
      if (0 !== ox || 0 !== oy || 0 !== oz) {
        range.extendXYZ(current.range.low.x + ox, current.range.low.y + oy, current.range.low.z + oz);
        range.extendXYZ(current.range.high.x + ox, current.range.high.y + oy, current.range.high.z + oz);
      } else {
        range.extendRange(current.range);
      }
    }

    const data = member.params.vertices.data.slice();
    if (hasOffset)
      rebaseUnquantizedPositions(data, member.params.vertices.numVertices, dx, dy, dz);
    for (let offset = 0; offset < data.length; offset += vertexStride)
      writeFeatureIndex(data, offset, patch.index);

    const params = QParams3d.fromRange(range);
    if (!patch.geometry.replaceVertices(patch.firstTexel, data, params))
      return false;

    if (batch.graphic instanceof MeshGraphic)
      batch.graphic.updateRange(range);
    else if (patch.geometry instanceof PolylineGeometry)
      patch.geometry.vertexParams = params;

    range.clone(batch.range);
    batch.pendingFeatureIndex = undefined;
    this._patch = undefined;
    this._fallback = undefined;
    if (newOrigin) {
      if (!this._origins && baseOrigin)
        this._origins = this.members.map(() => Point3d.createFrom(baseOrigin));
      if (this._origins)
        this._origins[patch.index] = Point3d.createFrom(newOrigin);
      if (hasOffset)
        this.rebased = true;
    }
    old.group = undefined;
    old.groupIndex = -1;
    this.members[patch.index] = member;
    this._entries[patch.index] = entry;
    member.join(this, patch.index);
    return true;
  }

  /** Match either the full group (including in-place replacement for a single pending slot)
   * or a partial-frustum subset of an intact group without dissolving/rebuilding it.
   */
  public match(entries: RenderGraphic[], start: number, complete: boolean, getSelected: () => Map<string, RenderGraphic>): number {
    if (!this._batch)
      return 0;

    // Fast path for intact groups: avoid unwrap/instanceof/placement math when entries match verbatim.
    if (!this._patch) {
      const numMembers = this.members.length;
      if (start + numMembers <= entries.length && entries[start] === this._entries[0] && entries[start + numMembers - 1] === this._entries[numMembers - 1]) {
        let exact = true;
        for (let k = 1; k < numMembers - 1; ++k) {
          if (entries[start + k] !== this._entries[k]) {
            exact = false;
            break;
          }
        }
        if (exact)
          return numMembers;
      }

      // Partial-frustum / multi-viewport subset views of an intact group:
      // keep the shared GPU batch intact and let WebGL clip offscreen members in hardware.
      let matched = 0;
      let memberIdx = 0;
      while (start + matched < entries.length) {
        const entry = entries[start + matched];
        if (memberIdx < numMembers && entry === this._entries[memberIdx]) {
          ++memberIdx;
          ++matched;
          continue;
        }
        const m = memberOf(entry);
        if (!m || m.group !== this)
          break;
        const idx = m.groupIndex;
        if (entry !== this._entries[idx] && !this.compatiblePlacement(entry))
          break;
        if (idx < memberIdx)
          return 0;
        memberIdx = idx + 1;
        ++matched;
      }
      // Hardware clipping cannot suppress a cached LOD of an element still visible at another tolerance.
      if (matched < numMembers) {
        const selected = getSelected();
        for (const member of this.members) {
          const current = selected.get(member.elementId);
          if (current && current !== member)
            return 0;
        }
      }
      return matched;
    }

    let count = 0;
    let replacement: Member | undefined;
    let replacementEntry: RenderGraphic | undefined;
    for (const member of this.members) {
      const entry = entries[start + count];
      if (member === this.pending) {
        const candidate = entry ? memberOf(entry) : undefined;
        if (candidate && candidate.tileId === member.tileId && this.compatiblePlacement(entry)) {
          replacement = candidate;
          replacementEntry = entry;
        } else if (!complete) {
          continue;
        } else {
          return 0;
        }
      } else if (!entry || memberOf(entry) !== member || !this.compatiblePlacement(entry)) {
        return 0;
      }
      ++count;
    }
    return replacement && replacementEntry && !this.replace(replacement, replacementEntry) ? 0 : count;
  }

  private compatiblePlacement(entry: RenderGraphic): boolean {
    if (!this.placement)
      return !(entry instanceof Branch);
    if (!(entry instanceof Branch))
      return false;
    if (!this.placement.matrix.isIdentity)
      return entry.localToWorldTransform.origin.isExactEqual(this.placement.origin)
        && entry.localToWorldTransform.matrix.isExactEqual(this.placement.matrix);
    return entry.localToWorldTransform.matrix.isIdentity
      && Math.abs(entry.localToWorldTransform.origin.x - this.placement.origin.x) < maxRebaseDistance
      && Math.abs(entry.localToWorldTransform.origin.y - this.placement.origin.y) < maxRebaseDistance
      && Math.abs(entry.localToWorldTransform.origin.z - this.placement.origin.z) < maxRebaseDistance;
  }

  public override get isDisposed() { return !this._batch; }
  public override unionRange(range: Range3d) {
    if (this._batch) {
      this._batch.unionRange(range);
      return;
    }
    for (const graphic of this.fallbackGraphics())
      graphic.unionRange(range);
  }

  public override collectStatistics(stats: RenderMemory.Statistics) {
    if (this._batch)
      this._batch.collectStatistics(stats);
    else
      super.collectStatistics(stats);
  }

  public disposeMismatch(): void {
    // Failed in-place edits are not evidence of conflicting viewport selections.
    if (!this._patch)
      for (const member of this.members)
        member.onMismatchDissolve();
    this[Symbol.dispose]();
  }

  public override dispose() {
    // The tiles, not this scene entry, own the individual graphics.
    this._batch = dispose(this._batch);
    this._patch = undefined;
    this._wrapped = undefined;
    for (const member of this.members) {
      member.group = undefined;
      member.groupIndex = -1;
    }
  }

  private fallbackGraphics(): Graphic[] {
    if (!this.rebased || !this.placement || !this._origins)
      return this.members;
    if (!this._fallback) {
      const base = this.placement.origin;
      const origins = this._origins;
      this._fallback = this.members.map((member, i) => {
        const origin = origins[i];
        const dx = origin.x - base.x;
        const dy = origin.y - base.y;
        const dz = origin.z - base.z;
        if (0 === dx && 0 === dy && 0 === dz)
          return member;
        const branch = new GraphicBranch();
        branch.add(member);
        return member.system.createBranch(branch, Transform.createTranslationXYZ(dx, dy, dz)) as Graphic;
      });
    }
    return this._fallback;
  }

  public override addCommands(commands: RenderCommands) {
    // A mesh override can change the shader (and pick depth) for an otherwise unmodified neighbour.
    if (this._batch && "surface" in this.members[0].params) {
      const branch = commands.target.currentBranch;
      if (branch.iModelRef && this._batch.getOverrides(branch.iModelRef.iModel, commands.target, commands.appearanceProvider ?? branch).hasMixedOverrides)
        this[Symbol.dispose]();
    }

    // A second viewport may have split this group since the scene was assembled.
    if (this._batch)
      this._batch.addCommands(commands);
    else
      for (const graphic of this.fallbackGraphics())
        graphic.addCommands(commands);
  }

  public override addHiliteCommands(commands: RenderCommands, pass: RenderPass) {
    if (this._batch)
      this._batch.addHiliteCommands(commands, pass);
    else
      for (const graphic of this.fallbackGraphics())
        graphic.addHiliteCommands(commands, pass);
  }
}

function mergeMeshEdges(members: Member[], maxTextureSize: number): EdgeParams | undefined {
  const firstParams = members[0].params;
  if (!("surface" in firstParams) || !firstParams.edges)
    return undefined;

  const firstEdges = firstParams.edges;
  let mergedSegments: SegmentEdgeParams | undefined;
  if (firstEdges.segments) {
    let totalSegIndices = 0;
    for (const m of members) {
      const seg = "surface" in m.params ? m.params.edges?.segments : undefined;
      if (!seg)
        return undefined;
      totalSegIndices += seg.indices.length;
    }
    const indices = new VertexIndices(new Uint8Array(totalSegIndices * 3));
    const endPointAndQuadIndices = new Uint8Array(totalSegIndices * 4);
    let vertexOffset = 0;
    let dstIndex = 0;
    for (const m of members) {
      if (!("surface" in m.params) || !m.params.edges?.segments)
        return undefined;
      const seg = m.params.edges.segments;
      for (let j = 0; j < seg.indices.length; ++j, ++dstIndex) {
        indices.setNthIndex(dstIndex, vertexOffset + seg.indices.decodeIndex(j));
        const srcOff = j * 4;
        const p1 = readIndex(seg.endPointAndQuadIndices, srcOff);
        VertexIndices.encodeIndex(vertexOffset + p1, endPointAndQuadIndices, dstIndex * 4);
        endPointAndQuadIndices[dstIndex * 4 + 3] = seg.endPointAndQuadIndices[srcOff + 3];
      }
      vertexOffset += m.params.vertices.numVertices;
    }
    mergedSegments = { indices, endPointAndQuadIndices };
  }

  let mergedIndexed: IndexedEdgeParams | undefined;
  if (firstEdges.indexed) {
    let totalSegments = 0;
    let totalSilhouettes = 0;
    for (const m of members) {
      const idx = "surface" in m.params ? m.params.edges?.indexed : undefined;
      if (!idx)
        return undefined;
      const numEdges = idx.indices.data.length / 18;
      totalSegments += idx.edges.numSegments;
      totalSilhouettes += numEdges - idx.edges.numSegments;
    }
    mergedIndexed = allocateIndexedEdges(totalSegments, totalSilhouettes, maxTextureSize);
    if (mergedIndexed.edges.height > maxTextureSize)
      return undefined;
    let vertexOffset = 0;
    let segCursor = 0;
    let silCursor = 0;
    const destination = mergedIndexed.edges;
    const append = (a: number, b: number, normals?: number) => {
      setIndexedEdge(destination, undefined === normals ? segCursor++ : silCursor++, vertexOffset + a, vertexOffset + b, normals);
      return true;
    };
    for (const { params } of members) {
      if (!("surface" in params) || !params.edges?.indexed)
        return undefined;
      const { edges, indices } = params.edges.indexed;
      visitEdges(edges, indices.length / 6, append);
      vertexOffset += params.vertices.numVertices;
    }
  }

  return { weight: firstEdges.weight, linePixels: firstEdges.linePixels, segments: mergedSegments, indexed: mergedIndexed };
}

function merge(members: Member[], groupEntries: RenderGraphic[], placement?: Transform, origins?: XYZ[]): Group | undefined {
  const first = members[0];
  const table = new FeatureTable(members.length, first.features.batchModelId);
  const range = Range3d.createNull();
  const baseOrigin = origins ? placement?.origin : undefined;
  let rebased = false;
  let numVertices = 0;
  let numIndices = 0;
  for (const { params } of members) {
    numVertices += params.vertices.numVertices;
    numIndices += ("surface" in params ? params.surface : params.polyline).indices.length;
  }

  const { width, height } = computeDimensions(numVertices, 5, 0, first.system.maxTextureSize);
  if (height > first.system.maxTextureSize)
    return undefined;
  const data = new Uint8Array(width * height * 4);
  const indices = new VertexIndices(new Uint8Array(3 * numIndices));
  const previous = "polyline" in first.params ? new VertexIndices(new Uint8Array(3 * numIndices)) : undefined;
  const next = previous ? new Uint8Array(4 * numIndices) : undefined;
  let vertexOffset = 0;
  let index = 0;
  const feature = ModelFeature.create();
  for (const [i, member] of members.entries()) {
    member.features.getFeature(0, feature);
    table.insertWithIndex(new Feature(feature.elementId, feature.subCategoryId, feature.geometryClass), i);
    const origin = origins?.[i];
    const dx = baseOrigin && origin ? origin.x - baseOrigin.x : 0;
    const dy = baseOrigin && origin ? origin.y - baseOrigin.y : 0;
    const dz = baseOrigin && origin ? origin.z - baseOrigin.z : 0;
    if (0 !== dx || 0 !== dy || 0 !== dz) {
      rebased = true;
      range.extendXYZ(member.range.low.x + dx, member.range.low.y + dy, member.range.low.z + dz);
      range.extendXYZ(member.range.high.x + dx, member.range.high.y + dy, member.range.high.z + dz);
    } else {
      range.extendRange(member.range);
    }
    const { params } = member;
    const { vertices } = params;
    const byteStart = vertexOffset * vertexStride;
    data.set(vertices.data, byteStart);
    if (0 !== dx || 0 !== dy || 0 !== dz)
      rebaseUnquantizedPositions(data.subarray(byteStart, byteStart + vertices.data.length), vertices.numVertices, dx, dy, dz);
    for (let j = 0; j < vertices.numVertices; ++j)
      writeFeatureIndex(data, byteStart + j * vertexStride, i);

    const src = "surface" in params ? params.surface : params.polyline;
    for (let j = 0; j < src.indices.length; ++j, ++index) {
      indices.setNthIndex(index, vertexOffset + src.indices.decodeIndex(j));
      if (previous && next && "prevIndices" in src) {
        previous.setNthIndex(index, vertexOffset + src.prevIndices.decodeIndex(j));
        VertexIndices.encodeIndex(vertexOffset + src.nextIndicesAndParams[j * 4], next, index * 4);
        next[index * 4 + 3] = src.nextIndicesAndParams[j * 4 + 3];
      }
    }
    vertexOffset += vertices.numVertices;
  }

  const mergedVertices = { ...first.params.vertices, data, width, height, numVertices, qparams: QParams3d.fromRange(range),
    featureIndexType: FeatureIndexType.NonUniform, uniformFeatureID: undefined };
  let combined: Params;
  if ("surface" in first.params) {
    const edges = first.params.edges ? mergeMeshEdges(members, first.system.maxTextureSize) : undefined;
    if (first.params.edges && !edges)
      return undefined;
    combined = { ...first.params, vertices: mergedVertices, edges, surface: { ...first.params.surface, indices } };
  } else if (previous && next) {
    combined = { ...first.params, vertices: mergedVertices, polyline: { indices, prevIndices: previous, nextIndicesAndParams: next } };
  } else {
    return undefined;
  }

  const batch = createBatch(first.system, combined, PackedFeatureTable.pack(table), range);
  if (!batch)
    return undefined;

  batch.featureTileIds = members.map((member) => member.tileId);
  return new Group(members, groupEntries, batch, placement, rebased, origins);
}

// The iMdl reader wraps relative-to-center graphics in an owning translation branch.
function unwrap(entry: RenderGraphic): RenderGraphic {
  return entry instanceof Branch && entry.branch.entries.length === 1 ? entry.branch.entries[0] : entry;
}

function memberOf(entry: RenderGraphic): Member | undefined {
  const graphic = unwrap(entry);
  return graphic instanceof Member ? graphic : undefined;
}

function samePlacement(first: RenderGraphic, other: RenderGraphic): boolean {
  if (!(first instanceof Branch))
    return !(other instanceof Branch);

  // Even a small rebase can change depth after rotation. Never combine distinct transforms.
  return other instanceof Branch && first.localToWorldTransform.origin.isExactEqual(other.localToWorldTransform.origin)
    && first.localToWorldTransform.matrix.isExactEqual(other.localToWorldTransform.matrix);
}

function canSharePlacement(first: RenderGraphic, other: RenderGraphic): boolean {
  if (samePlacement(first, other))
    return true;

  // Pure-translation rtcCenter branches within maxRebaseDistance can share a single branch origin cleanly in float32.
  if (!(first instanceof Branch) || !(other instanceof Branch))
    return false;
  if (!first.localToWorldTransform.matrix.isIdentity || !other.localToWorldTransform.matrix.isIdentity)
    return false;

  const a = first.localToWorldTransform.origin;
  const b = other.localToWorldTransform.origin;
  return Math.abs(b.x - a.x) < maxRebaseDistance
    && Math.abs(b.y - a.y) < maxRebaseDistance
    && Math.abs(b.z - a.z) < maxRebaseDistance;
}

/** Replace consecutive compatible graphics in a non-owning dynamic scene branch, never in the tile selection.
 * @internal
 */
export function groupDynamicGraphics(entries: RenderGraphic[], start: number, complete: boolean): void {
  const emittedGroups = new Set<Group>();
  let selected: Map<string, RenderGraphic> | undefined;
  let dst = start;
  let i = start;
  const getSelected = (): Map<string, RenderGraphic> => {
    if (!selected) {
      const map = new Map<string, RenderGraphic>();
      selected = map;
      // In-place compaction may already have overwritten members of earlier full groups.
      for (const group of emittedGroups) {
        for (const member of group.members)
          map.set(member.elementId, member);
      }
      const scanEntry = (entry: RenderGraphic) => {
        const graphic = unwrap(entry);
        if (graphic instanceof Member)
          map.set(graphic.elementId, graphic);
        else if (graphic instanceof Batch && graphic.tileId) {
          const sep = graphic.tileId.indexOf("_");
          map.set(sep >= 0 ? graphic.tileId.slice(0, sep) : graphic.tileId, graphic);
        }
      };
      for (let k = start; k < dst; ++k)
        scanEntry(entries[k]);
      for (let k = i; k < entries.length; ++k)
        scanEntry(entries[k]);
    }
    return selected;
  };

  for (; i < entries.length;) {
    const entry = entries[i];
    const first = memberOf(entry);
    if (first) {
      let group = first.group;
      if (group && emittedGroups.has(group)) {
        // Non-contiguous subset of an already-emitted group (due to partial frustum culling): skip duplicate emission.
        ++i;
        continue;
      }

      if (!group && first.canJoin) {
        // If the first member was replaced, the next member still owns the old group.
        const neighbour = memberOf(entries[i + 1])?.group;
        if (neighbour?.pending?.tileId === first.tileId)
          group = neighbour;
      }
      let count = group?.match(entries, i, complete, getSelected);
      if (group && !count) {
        group.disposeMismatch();
        group = undefined;
      }

      // Don't combine out-of-order arrivals that a subsequent response would immediately split.
      if (!group && complete && first.canJoin && i + minGroupSize <= entries.length && canSharePlacement(entry, entries[i + 1])) {
        const members = [first];
        const groupEntries = [entry];
        const origins = entry instanceof Branch && entry.localToWorldTransform.matrix.isIdentity
          ? [entry.localToWorldTransform.origin]
          : undefined;
        let totalBytes = first.byteSize;
        const limit = Math.min(entries.length, i + maxGroupSize);
        for (let j = i + 1; j < limit; ++j) {
          const nextEntry = entries[j];
          const member = memberOf(nextEntry);
          if (!member || member.group || !member.canJoin || !canSharePlacement(entry, nextEntry) || !first.compatibleWith(member))
            break;
          if (totalBytes + member.byteSize > maxGroupBytes)
            break;
          totalBytes += member.byteSize;
          members.push(member);
          groupEntries.push(nextEntry);
          if (origins && nextEntry instanceof Branch)
            origins.push(nextEntry.localToWorldTransform.origin);
        }
        if (members.length >= minGroupSize) {
          const placement = entry instanceof Branch ? entry.localToWorldTransform : undefined;
          group = merge(members, groupEntries, placement, origins);
          count = group ? members.length : 0;
        }
      }

      if (group && count) {
        emittedGroups.add(group);
        entries[dst++] = group.outputGraphic(first.system);
        i += count;
        continue;
      }
    }

    entries[dst++] = entry;
    ++i;
  }
  entries.length = dst;
}
