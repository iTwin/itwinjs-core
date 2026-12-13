/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { dispose } from "@itwin/core-bentley";
import { Feature, FeatureIndexType, FeatureTable, LinePixels, ModelFeature, PackedFeatureTable, PolylineTypeFlags, QParams3d, RenderFeatureTable } from "@itwin/core-common";
import { Range3d } from "@itwin/core-geometry";
import { ImdlModel } from "../../../common/imdl/ImdlModel";
import { toVertexTable } from "../../../common/imdl/ParseImdlDocument";
import { MeshParams } from "../../../common/internal/render/MeshParams";
import { PolylineParams } from "../../../common/internal/render/PolylineParams";
import { SurfaceType } from "../../../common/internal/render/SurfaceParams";
import { VertexIndices } from "../../../common/internal/render/VertexIndices";
import { computeDimensions } from "../../../common/internal/render/VertexTable";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { RenderGraphic } from "../../../render/RenderGraphic";
import { RenderMemory } from "../../../render/RenderMemory";
import { RenderSystem } from "../../../render/RenderSystem";
import { dynamicBatchSize as groupSize } from "../DynamicBatchSupport";
import { Batch, Branch, Graphic, GraphicsArray } from "./Graphic";
import { RenderCommands } from "./RenderCommands";
import { RenderPass } from "./RenderFlags";

// Bound the CPU copies needed to split a group to 64 KiB, regardless of tessellation density.
const maxMemberBytes = 64 * 1024 / groupSize;
const vertexStride = 5 * 4;
type Params = PolylineParams | MeshParams;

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

// Copy only supported vertex and index data, not views into the entire iMdl buffer.
function copyParams(source: ImdlModel.PolylineParams | ImdlModel.MeshParams): Params | undefined {
  const v = source.vertices;
  if (!v.usesUnquantizedPositions || v.numVertices < 2 || v.numRgbaPerVertex !== 5 || v.width !== v.numVertices * 5 || v.height !== 1
    || v.data.length !== v.numVertices * vertexStride || v.hasTranslucency || undefined === v.uniformColor || v.uvParams
    || v.featureIndexType !== FeatureIndexType.Uniform || v.uniformFeatureID !== 0)
    return undefined;

  const bytes = "surface" in source ? source.surface.indices : source.polyline.indices;
  const count = bytes.length / 3;
  if (!count || count % 3 !== 0 || v.data.length + ("surface" in source ? 3 : 10) * count > maxMemberBytes)
    return undefined;

  // The first three alpha bytes of each unquantized vertex must encode local feature zero.
  for (let offset = 0; offset < v.data.length; offset += vertexStride)
    if (v.data[offset + 3] || v.data[offset + 7] || v.data[offset + 11])
      return undefined;

  const indices = new VertexIndices(bytes.slice());
  for (let i = 0; i < count; ++i)
    if (indices.decodeIndex(i) >= v.numVertices)
      return undefined;

  const vertices = { ...toVertexTable(v), data: v.data.slice() };
  if ("surface" in source) {
    const { type, fillFlags, hasBakedLighting, material, textureMapping } = source.surface;
    if (source.edges || source.auxChannels || material || textureMapping || hasBakedLighting || (type !== SurfaceType.Lit && type !== SurfaceType.Unlit))
      return undefined;

    return { vertices, isPlanar: source.isPlanar, surface: { type, fillFlags, hasBakedLighting, indices } };
  }

  const { polyline } = source;
  if (source.type !== PolylineTypeFlags.Normal || source.linePixels !== LinePixels.Solid || source.hasCumulativeDistances
    || polyline.prevIndices.length !== bytes.length || polyline.nextIndicesAndParams.length !== 4 * count)
    return undefined;

  const prevIndices = new VertexIndices(polyline.prevIndices.slice());
  const next = polyline.nextIndicesAndParams;
  for (let i = 0; i < count; ++i) {
    if (prevIndices.decodeIndex(i) >= v.numVertices || next[4 * i] >= v.numVertices || next[4 * i + 1] !== 0 || next[4 * i + 2] !== 0)
      return undefined;
  }

  return { ...source, vertices, polyline: { indices, prevIndices, nextIndicesAndParams: next.slice() } };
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

  const params = copyParams(primitive.params);
  return params ? new Member(system, graphic, graphic.tileId, params) : graphic;
}

// Each tile owns its member for its entire lifetime. Only its GPU representation changes.
class Member extends Graphic {
  public readonly features: RenderFeatureTable;
  public readonly range: Range3d;
  public group?: Group;
  public canJoin = true;
  public isDisposed = false;
  private _batch?: Batch;

  public constructor(public readonly system: RenderSystem, batch: Batch, public readonly tileId: string, public readonly params: Params) {
    super();
    this.features = batch.featureTable;
    this.range = batch.range;
    this._batch = batch;
  }

  public get isPickable() { return true; }
  public override unionRange(range: Range3d) { range.extendRange(this.range); }
  public collectStatistics(stats: RenderMemory.Statistics) {
    this._batch?.collectStatistics(stats);
    if (this.group?.members[0] === this)
      this.group.collectStatistics(stats);
  }

  public compatibleWith(other: Member): boolean {
    const a = this.params;
    const b = other.params;
    if (this.features.batchModelId !== other.features.batchModelId || a.isPlanar !== b.isPlanar || a.vertices.uniformColor?.tbgr !== b.vertices.uniformColor?.tbgr)
      return false;

    if ("surface" in a)
      return "surface" in b && a.surface.type === b.surface.type && a.surface.fillFlags === b.surface.fillFlags;

    return "polyline" in b && a.weight === b.weight;
  }

  public join(group: Group) {
    // Different viewports can select conflicting subsets. Never alternate representations on every frame.
    this.canJoin = false;
    this.group = group;
    this._batch = dispose(this._batch);
  }

  public dispose() {
    this.isDisposed = true;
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

class Group extends GraphicsArray {
  public constructor(public readonly members: Member[], private _batch: Batch | undefined) {
    super(members);
    for (const member of members)
      member.join(this);
  }

  public override get isDisposed() { return !this._batch; }
  public override collectStatistics(stats: RenderMemory.Statistics) {
    if (this._batch)
      this._batch.collectStatistics(stats);
    else
      super.collectStatistics(stats);
  }

  public override dispose() {
    // The tiles, not this scene entry, own the individual graphics.
    this._batch = dispose(this._batch);
    for (const member of this.members)
      member.group = undefined;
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
      super.addCommands(commands);
  }

  public override addHiliteCommands(commands: RenderCommands, pass: RenderPass) {
    if (this._batch)
      this._batch.addHiliteCommands(commands, pass);
    else
      super.addHiliteCommands(commands, pass);
  }
}

function merge(members: Member[]): Group | undefined {
  const first = members[0];
  const table = new FeatureTable(members.length, first.features.batchModelId);
  const range = Range3d.createNull();
  let numVertices = 0;
  let numIndices = 0;
  for (const { params } of members) {
    numVertices += params.vertices.numVertices;
    numIndices += ("surface" in params ? params.surface : params.polyline).indices.length;
  }

  const { width, height } = computeDimensions(numVertices, 5, 0, first.system.maxTextureSize);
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
    range.extendRange(member.range);
    const { params } = member;
    const { vertices } = params;
    data.set(vertices.data, vertexOffset * vertexStride);
    // The group has at most 32 features, but the vertex indices can exceed one byte.
    for (let j = 0; j < vertices.numVertices; ++j)
      data[(vertexOffset + j) * vertexStride + 3] = i;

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
  if ("surface" in first.params)
    combined = { ...first.params, vertices: mergedVertices, surface: { ...first.params.surface, indices } };
  else if (previous && next)
    combined = { ...first.params, vertices: mergedVertices, polyline: { indices, prevIndices: previous, nextIndicesAndParams: next } };
  else
    return undefined;

  const batch = createBatch(first.system, combined, PackedFeatureTable.pack(table), range);
  if (!batch)
    return undefined;

  batch.featureTileIds = members.map((member) => member.tileId);
  return new Group(members, batch);
}

// The iMdl reader wraps relative-to-center graphics in an owning translation branch.
function memberOf(entry: RenderGraphic): Member | undefined {
  const graphic = entry instanceof Branch && entry.branch.entries.length === 1 ? entry.branch.entries[0] : entry;
  return graphic instanceof Member ? graphic : undefined;
}

function samePlacement(first: RenderGraphic, other: RenderGraphic): boolean {
  if (!(first instanceof Branch))
    return !(other instanceof Branch);

  // Even a small rebase can change depth after rotation. Never combine distinct transforms.
  return other instanceof Branch && first.localToWorldTransform.origin.isExactEqual(other.localToWorldTransform.origin)
    && first.localToWorldTransform.matrix.isExactEqual(other.localToWorldTransform.matrix);
}

/** Replace consecutive compatible graphics in a non-owning dynamic scene branch, never in the tile selection.
 * @internal
 */
export function groupDynamicGraphics(entries: RenderGraphic[], start: number, complete: boolean): void {
  let dst = start;
  for (let i = start; i < entries.length;) {
    const entry = entries[i];
    const first = memberOf(entry);
    if (first) {
      let group = first.group;
      if (group && !group.members.every((member, offset) => memberOf(entries[i + offset]) === member && samePlacement(entry, entries[i + offset]))) {
        group[Symbol.dispose]();
        group = undefined;
      }

      // Don't combine out-of-order arrivals that a subsequent response would immediately split.
      if (complete && first.canJoin && i + groupSize <= entries.length && samePlacement(entry, entries[i + 1])) {
        const members = [first];
        for (let j = i + 1; j < i + groupSize; ++j) {
          const member = memberOf(entries[j]);
          if (!member?.canJoin || !samePlacement(entry, entries[j]) || !first.compatibleWith(member))
            break;
          members.push(member);
        }
        if (members.length === groupSize)
          group = merge(members);
      }

      if (group) {
        if (entry instanceof Branch) {
          const branch = new GraphicBranch();
          branch.add(group);
          entries[dst++] = first.system.createBranch(branch, entry.localToWorldTransform);
        } else {
          entries[dst++] = group;
        }
        i += group.members.length;
        continue;
      }
    }

    entries[dst++] = entry;
    ++i;
  }
  entries.length = dst;
}
