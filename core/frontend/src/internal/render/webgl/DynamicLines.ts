/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { dispose } from "@itwin/core-bentley";
import { Feature, FeatureIndexType, FeatureTable, LinePixels, ModelFeature, PackedFeatureTable, PolylineTypeFlags, QParams3d, RenderFeatureTable } from "@itwin/core-common";
import { Range3d } from "@itwin/core-geometry";
import { ImdlModel } from "../../../common/imdl/ImdlModel";
import { toVertexTable } from "../../../common/imdl/ParseImdlDocument";
import { PolylineParams } from "../../../common/internal/render/PolylineParams";
import { VertexIndices } from "../../../common/internal/render/VertexIndices";
import { computeDimensions } from "../../../common/internal/render/VertexTable";
import { RenderGraphic } from "../../../render/RenderGraphic";
import { RenderMemory } from "../../../render/RenderMemory";
import { RenderSystem } from "../../../render/RenderSystem";
import { dynamicLineGroupSize as groupSize } from "../DynamicLineSupport";
import { Batch, Graphic, GraphicsArray } from "./Graphic";
import { RenderCommands } from "./RenderCommands";
import { RenderPass } from "./RenderFlags";

// Bound the CPU copies needed to split a group to 64 KiB, regardless of tessellation density.
const maxLineBytes = 64 * 1024 / groupSize;
const vertexStride = 5 * 4;

function createBatch(system: RenderSystem, params: PolylineParams, features: RenderFeatureTable, range: Range3d, tileId?: string): Batch | undefined {
  const geometry = system.createPolylineGeometry(params);
  if (!geometry)
    return undefined;

  const graphic = system.createRenderGraphic(geometry);
  if (!graphic) {
    dispose(geometry);
    return undefined;
  }

  return new Batch(graphic, features, range, { tileId });
}

/** Keep a compact copy of the line input, not views into the entire iMdl buffer.
 * @internal
 */
export function dynamicLineGraphic(graphic: RenderGraphic, document: ImdlModel.Document, system: RenderSystem): RenderGraphic {
  if (!(graphic instanceof Batch) || !graphic.tileId || document.rtcCenter || document.nodes.length !== 1 || graphic.range.isNull
    || document.featureTable.multiModel || document.featureTable.animationNodeIds || document.featureTable.numFeatures !== 1)
    return graphic;

  const feature = graphic.featureTable.getFeature(0, ModelFeature.create());
  if (!graphic.tileId.startsWith(`${feature.elementId}_`) || feature.modelId !== graphic.featureTable.batchModelId)
    return graphic;

  const node = document.nodes[0];
  if (undefined !== node.animationNodeId || undefined !== node.layerId || node.primitives?.length !== 1)
    return graphic;

  const primitive = node.primitives[0];
  if (primitive.type !== "polyline" || primitive.modifier)
    return graphic;

  const { vertices, polyline, type, linePixels, hasCumulativeDistances } = primitive.params;
  const numIndices = polyline.indices.length / 3;
  if (type !== PolylineTypeFlags.Normal || linePixels !== LinePixels.Solid || hasCumulativeDistances || !vertices.usesUnquantizedPositions
    || vertices.numVertices < 2 || vertices.numRgbaPerVertex !== 5 || vertices.width !== vertices.numVertices * 5 || vertices.height !== 1
    || vertices.data.length !== vertices.numVertices * vertexStride || vertices.hasTranslucency || undefined === vertices.uniformColor
    || vertices.featureIndexType !== FeatureIndexType.Uniform || vertices.uniformFeatureID !== 0
    || !numIndices || numIndices % 3 !== 0 || polyline.prevIndices.length !== polyline.indices.length || polyline.nextIndicesAndParams.length !== 4 * numIndices
    || vertices.data.length + 10 * numIndices > maxLineBytes)
    return graphic;

  // The first three alpha bytes of each unquantized vertex must encode local feature zero.
  for (let offset = 0; offset < vertices.data.length; offset += vertexStride)
    if (vertices.data[offset + 3] || vertices.data[offset + 7] || vertices.data[offset + 11])
      return graphic;

  const params: PolylineParams = {
    ...primitive.params,
    vertices: { ...toVertexTable(vertices), data: vertices.data.slice() },
    polyline: {
      indices: new VertexIndices(polyline.indices.slice()), prevIndices: new VertexIndices(polyline.prevIndices.slice()),
      nextIndicesAndParams: polyline.nextIndicesAndParams.slice(),
    },
  };
  const next = polyline.nextIndicesAndParams;
  for (let i = 0; i < numIndices; ++i) {
    if (params.polyline.indices.decodeIndex(i) >= vertices.numVertices || params.polyline.prevIndices.decodeIndex(i) >= vertices.numVertices
      || next[4 * i] >= vertices.numVertices || next[4 * i + 1] !== 0 || next[4 * i + 2] !== 0)
      return graphic;
  }

  return new Line(system, graphic, graphic.tileId, params);
}

// Each tile owns a line for its entire lifetime. Only its GPU representation changes.
class Line extends Graphic {
  public readonly features: RenderFeatureTable;
  public readonly range: Range3d;
  public group?: LineGroup;
  public canJoin = true;
  public isDisposed = false;
  private _batch?: Batch;

  public constructor(public readonly system: RenderSystem, batch: Batch, public readonly tileId: string, public readonly params: PolylineParams) {
    super();
    this.features = batch.featureTable;
    this.range = batch.range;
    this._batch = batch;
  }

  public get isPickable() { return true; }
  public override unionRange(range: Range3d) { range.extendRange(this.range); }
  public collectStatistics(stats: RenderMemory.Statistics) {
    this._batch?.collectStatistics(stats);
    if (this.group?.lines[0] === this)
      this.group.collectStatistics(stats);
  }

  public join(group: LineGroup) {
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

class LineGroup extends GraphicsArray {
  public constructor(public readonly lines: Line[], private _batch: Batch | undefined) {
    super(lines);
    for (const line of lines)
      line.join(this);
  }

  public override get isDisposed() { return !this._batch; }
  public override collectStatistics(stats: RenderMemory.Statistics) {
    if (this._batch)
      this._batch.collectStatistics(stats);
    else
      super.collectStatistics(stats);
  }

  public override dispose() {
    // The tiles, not this scene entry, own the individual lines.
    this._batch = dispose(this._batch);
    for (const line of this.lines)
      line.group = undefined;
  }

  public override addCommands(commands: RenderCommands) {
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

function merge(lines: Line[]): LineGroup | undefined {
  const first = lines[0];
  const table = new FeatureTable(lines.length, first.features.batchModelId);
  const range = Range3d.createNull();
  let numVertices = 0;
  let numIndices = 0;
  for (const line of lines) {
    numVertices += line.params.vertices.numVertices;
    numIndices += line.params.polyline.indices.length;
  }

  const { width, height } = computeDimensions(numVertices, 5, 0, first.system.maxTextureSize);
  const data = new Uint8Array(width * height * 4);
  const indices = new VertexIndices(new Uint8Array(3 * numIndices));
  const prevIndices = new VertexIndices(new Uint8Array(3 * numIndices));
  const next = new Uint8Array(4 * numIndices);
  let vertexOffset = 0;
  let index = 0;
  const feature = ModelFeature.create();
  for (const [i, line] of lines.entries()) {
    line.features.getFeature(0, feature);
    table.insertWithIndex(new Feature(feature.elementId, feature.subCategoryId, feature.geometryClass), i);
    range.extendRange(line.range);
    const { vertices, polyline } = line.params;
    data.set(vertices.data, vertexOffset * vertexStride);
    // The group has at most 32 features, but the vertex indices can exceed one byte.
    for (let j = 0; j < vertices.numVertices; ++j)
      data[(vertexOffset + j) * vertexStride + 3] = i;

    for (let j = 0; j < polyline.indices.length; ++j, ++index) {
      indices.setNthIndex(index, vertexOffset + polyline.indices.decodeIndex(j));
      prevIndices.setNthIndex(index, vertexOffset + polyline.prevIndices.decodeIndex(j));
      VertexIndices.encodeIndex(vertexOffset + polyline.nextIndicesAndParams[j * 4], next, index * 4);
      next[index * 4 + 3] = polyline.nextIndicesAndParams[j * 4 + 3];
    }
    vertexOffset += vertices.numVertices;
  }

  const batch = createBatch(first.system, {
    ...first.params,
    vertices: { ...first.params.vertices, data, width, height, numVertices, qparams: QParams3d.fromRange(range),
      featureIndexType: FeatureIndexType.NonUniform, uniformFeatureID: undefined },
    polyline: { indices, prevIndices, nextIndicesAndParams: next },
  }, PackedFeatureTable.pack(table), range);
  if (!batch)
    return undefined;

  batch.featureTileIds = lines.map((line) => line.tileId);
  return new LineGroup(lines, batch);
}

/** Replace consecutive compatible graphics in a non-owning dynamic scene branch, never in the tile selection.
 * @internal
 */
export function groupDynamicLines(entries: RenderGraphic[], start: number, complete: boolean): void {
  let dst = start;
  for (let i = start; i < entries.length;) {
    const first = entries[i];
    if (first instanceof Line) {
      let group = first.group;
      if (group && !group.lines.every((line, offset) => entries[i + offset] === line)) {
        group[Symbol.dispose]();
        group = undefined;
      }

      // Don't combine out-of-order arrivals that a subsequent response would immediately split.
      if (complete && first.canJoin && i + groupSize <= entries.length) {
        const lines: Line[] = [];
        for (let j = i; j < i + groupSize; ++j) {
          const line = entries[j];
          if (!(line instanceof Line) || !line.canJoin || line.features.batchModelId !== first.features.batchModelId
            || line.params.weight !== first.params.weight || line.params.isPlanar !== first.params.isPlanar
            || line.params.vertices.uniformColor?.tbgr !== first.params.vertices.uniformColor?.tbgr)
            break;
          lines.push(line);
        }
        if (lines.length === groupSize)
          group = merge(lines);
      }

      if (group) {
        entries[dst++] = group;
        i += group.lines.length;
        continue;
      }
    }

    entries[dst++] = first;
    ++i;
  }
  entries.length = dst;
}
