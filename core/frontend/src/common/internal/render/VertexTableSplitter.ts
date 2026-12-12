/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { assert, Uint32ArrayBuilder, Uint8ArrayBuilder } from "@itwin/core-bentley";
import { ColorDef, RenderFeatureTable, RenderMaterial } from "@itwin/core-common";
import { allocateIndexedEdges, EdgeParams, IndexedEdgeParams } from "./EdgeParams";
import { computeDimensions, VertexTable } from "./VertexTable";
import { VertexIndices } from "./VertexIndices";
import { createSurfaceMaterial, SurfaceMaterial } from "./SurfaceParams";
import { MaterialParams } from "../../render/MaterialParams";
import { MeshParams } from "./MeshParams";
import { PointStringParams } from "./PointStringParams";
import { PolylineParams, TesselatedPolyline } from "./PolylineParams";

/** @internal */
export interface VertexTableWithIndices {
  vertices: VertexTable;
  indices: VertexIndices;
  material?: SurfaceMaterial;
}

/** Builds up a [[VertexIndices]].
 * Exported strictly for tests.
 * @internal
 */
export class IndexBuffer {
  private readonly _builder: Uint8ArrayBuilder;
  private readonly _index32 = new Uint32Array(1);
  private readonly _index8 = new Uint8Array(this._index32.buffer, 0, 3);

  public constructor(initialCapacity = 3) {
    this._builder = new Uint8ArrayBuilder({ initialCapacity: initialCapacity * 3 });
  }

  public get numIndices(): number {
    assert((this._builder.length % 3) === 0);
    return this._builder.length / 3;
  }

  public push(index: number): void {
    this._index32[0] = index;
    this._builder.append(this._index8);
  }

  public toVertexIndices(): VertexIndices {
    return new VertexIndices(this._builder.toTypedArray());
  }
}

/** Builds up a [[VertexTable]]. */
class VertexBuffer {
  private readonly _builder: Uint32ArrayBuilder;
  private readonly _source: VertexTable;

  /** `source` is the original table containing the vertex data from which individual vertices will be obtained. */
  public constructor(source: VertexTable) {
    this._source = source;
    this._builder = new Uint32ArrayBuilder({ initialCapacity: 3 * source.numRgbaPerVertex });
  }

  /** The number of vertices currently in the table. */
  public get length(): number {
    assert((this._builder.length % this.vertexSize) === 0);
    return this._builder.length / this.vertexSize;
  }

  /** The number of 32-bit unsigned integers (RGBA values) per vertex. */
  public get vertexSize(): number {
    return this._source.numRgbaPerVertex;
  }

  /** Append a vertex. `vertex` must be of size [[vertexSize]]. */
  public push(vertex: Uint32Array): void {
    assert(vertex.length === this.vertexSize);
    this._builder.append(vertex);
  }

  /** Construct the finished vertex table. */
  public buildVertexTable(maxDimension: number, colorTable: ColorTable | undefined, materialAtlasTable: MaterialAtlasTable): VertexTable {
    const source = this._source;
    colorTable = colorTable ?? source.uniformColor;
    assert(undefined !== colorTable);

    const colorTableLength = colorTable instanceof Uint32Array ? colorTable.length : 0;
    const materialAtlasTableLength = materialAtlasTable instanceof Uint32Array ? materialAtlasTable.length : 0;
    const dimensions = computeDimensions(this.length, this.vertexSize, colorTableLength + materialAtlasTableLength, maxDimension);

    let rgbaData = this._builder.toTypedArray();
    if (dimensions.width * dimensions.height > rgbaData.length) {
      const prevData = rgbaData;
      rgbaData = new Uint32Array(dimensions.width * dimensions.height);
      rgbaData.set(prevData, 0);
    }

    let tableSize = this.vertexSize * this.length;
    if (colorTable instanceof Uint32Array) {
      rgbaData.set(colorTable, tableSize);
      tableSize += colorTable.length;
    }

    if (materialAtlasTable instanceof Uint32Array)
      rgbaData.set(materialAtlasTable, tableSize);

    return {
      data: new Uint8Array(rgbaData.buffer, rgbaData.byteOffset, rgbaData.byteLength),
      usesUnquantizedPositions: source.usesUnquantizedPositions,
      qparams: source.qparams,
      width: dimensions.width,
      height: dimensions.height,
      hasTranslucency: source.hasTranslucency,
      uniformColor: colorTable instanceof ColorDef ? colorTable : undefined,
      featureIndexType: source.featureIndexType,
      uniformFeatureID: source.uniformFeatureID,
      numVertices: this.length,
      numRgbaPerVertex: source.numRgbaPerVertex,
      uvParams: source.uvParams,
    };
  }
}

type ColorTable = Uint32Array | ColorDef;

/** Remaps portions of a source color table into a filtered target color table. */
class ColorTableRemapper {
  private readonly _remappedIndices = new Map<number, number>();
  private readonly _colorTable: Uint32Array;
  public readonly colors: number[] = [];
  private readonly _32 = new Uint32Array(1);
  private readonly _16 = new Uint16Array(this._32.buffer);

  public constructor(colorTable: Uint32Array) {
    this._colorTable = colorTable;
  }

  /** Extract the color index stored in `vertex`, ensure it is present in the remapped color table, and return its index in that table. */
  public remap(vertex: Uint32Array, usesUnquantizedPositions: boolean | undefined): void {
    const vertIndex = usesUnquantizedPositions ? 4 : 1;
    const shortIndex = usesUnquantizedPositions ? 0 : 1;
    this._32[0] = vertex[vertIndex];
    const oldIndex = this._16[shortIndex];
    let newIndex = this._remappedIndices.get(oldIndex);
    if (undefined === newIndex) {
      newIndex = this.colors.length;
      this._remappedIndices.set(oldIndex, newIndex);
      const color = this._colorTable[oldIndex];
      this.colors.push(color);
    }

    this._16[shortIndex] = newIndex;
    vertex[vertIndex] = this._32[0];
  }

  /** Construct the finished color table. */
  public buildColorTable(): ColorTable {
    assert(this.colors.length > 0);
    return this.colors.length > 1 ? new Uint32Array(this.colors) : ColorDef.fromAbgr(this.colors[0]);
  }
}

type MaterialAtlasTable = Uint32Array | SurfaceMaterial | undefined;

type CreateRenderMaterial = (args: MaterialParams) => RenderMaterial | undefined;

class MaterialAtlasRemapper {
  private readonly _remappedIndices = new Map<number, number>();
  private readonly _atlasTable: Uint32Array;
  private readonly _createMaterial: CreateRenderMaterial;
  public readonly materials: number[] = [];
  private readonly _32 = new Uint32Array(1);
  private readonly _8 = new Uint8Array(this._32.buffer);

  public constructor(_atlasTable: Uint32Array, createMaterial: CreateRenderMaterial) {
    this._atlasTable = _atlasTable;
    this._createMaterial = createMaterial;
  }

  /** Extract the mat index stored in `vertex`, ensure it is present in the remapped atlas table, and return its index in that table. */
  public remap(vertex: Uint32Array, usesUnquantizedPositions: boolean | undefined): void {
    const vertIndex = usesUnquantizedPositions ? 3 : 2;
    this._32[0] = vertex[vertIndex];
    const oldIndex = this._8[3];
    let newIndex = this._remappedIndices.get(oldIndex);
    if (undefined === newIndex) {
      newIndex = this.materials.length / 4;
      this._remappedIndices.set(oldIndex, newIndex);
      let index = oldIndex * 4;
      this.materials.push(this._atlasTable[index++]);
      this.materials.push(this._atlasTable[index++]);
      this.materials.push(this._atlasTable[index++]);
      this.materials.push(this._atlasTable[index]);
    }

    this._8[3] = newIndex;
    vertex[vertIndex] = this._32[0];
  }

  private unpackFloat(value: number): number {
    this._32[0] = value;
    const valUint32 = this._32[0];
    const bias = 38.0;
    const temp = (valUint32 >>> 24) / 2.0;
    let exponent = Math.floor(temp);
    let sign = (temp - exponent) * 2.0;
    sign = -(sign * 2.0 - 1.0);
    const base = sign * (valUint32 & 0xffffff) / 16777216.0;
    exponent = exponent - bias;
    return base * Math.pow(10.0, exponent);
  }

  private materialFromAtlasEntry(entry: Uint32Array): SurfaceMaterial | undefined {
    const rgbOverridden = (entry[1] & 0x1000000) !== 0;
    const alphaOverridden = (entry[1] & 0x2000000) !== 0;
    const args: MaterialParams = {
      alpha: alphaOverridden ? (entry[0] >>> 24) / 255.0 : undefined,
      diffuse: {
        color: rgbOverridden ? ColorDef.fromTbgr(entry[0] & 0xffffff) : undefined,
        weight: ((entry[1] >>> 8) & 0xff) / 255.0,
      },
      specular: {
        color: ColorDef.fromTbgr(entry[2]),
        weight: ((entry[1] >>> 16) & 0xff) / 255.0,
        exponent: this.unpackFloat(entry[3]),
      },
    };

    const material = this._createMaterial(args);
    return createSurfaceMaterial(material);
  }

  /** Construct the finished color table. */
  public buildAtlasTable(): MaterialAtlasTable {
    assert(this.materials.length > 0);
    const m = new Uint32Array(this.materials);
    return this.materials.length > 4 ? m : this.materialFromAtlasEntry(m);
  }
}

/** A node in a split vertex table. Each node corresponds to one or more elements. */
class Node {
  public readonly vertices: VertexBuffer;
  public edges?: RemappedEdges;
  public polyline?: { prevIndices: IndexBuffer, nextIndicesAndParams: Uint32ArrayBuilder };
  public readonly indices = new IndexBuffer();
  public readonly colors?: ColorTableRemapper;
  public readonly atlas?: MaterialAtlasRemapper;
  public readonly usesUnquantizedPositions?: boolean;

  /** `vertexTable` is the source table containing vertex data for all nodes, from which this node will extract the vertices belong to it. */
  public constructor(vertexTable: VertexTable, public readonly ordinal: number, atlas?: AtlasInfo) {
    this.vertices = new VertexBuffer(vertexTable);
    if (undefined === vertexTable.uniformColor)
      this.colors = new ColorTableRemapper(new Uint32Array(vertexTable.data.buffer, vertexTable.data.byteOffset + 4 * vertexTable.numVertices * vertexTable.numRgbaPerVertex));

    if (atlas) {
      const atlasOffset = (vertexTable.numVertices * vertexTable.numRgbaPerVertex + atlas.offset) * 4;
      this.atlas = new MaterialAtlasRemapper(new Uint32Array(vertexTable.data.buffer, vertexTable.data.byteOffset + atlasOffset), atlas.createMaterial);
    }

    this.usesUnquantizedPositions = vertexTable.usesUnquantizedPositions;
  }

  public addVertex(vertex: Uint32Array): void {
    this.colors?.remap(vertex, this.usesUnquantizedPositions);
    this.atlas?.remap(vertex, this.usesUnquantizedPositions);
    this.vertices.push(vertex);
  }

  public buildOutput(maxDimension: number, surfaceMaterial?: SurfaceMaterial): VertexTableWithIndices {
    const materialAtlas = this.atlas?.buildAtlasTable();

    let material: SurfaceMaterial | undefined;
    if (materialAtlas instanceof Uint32Array) {
      const colorTableOffset = undefined !== this.colors?.colors.length && this.colors?.colors.length > 1 ? this.colors?.colors.length : 0;
      material = {
        isAtlas: true,
        hasTranslucency: (surfaceMaterial?.isAtlas && surfaceMaterial?.hasTranslucency) ?? false,
        overridesAlpha: (surfaceMaterial?.isAtlas && surfaceMaterial?.overridesAlpha) ?? false,
        vertexTableOffset: colorTableOffset,
        numMaterials: materialAtlas.length / 4,
      };
    } else {
      material = materialAtlas;
    }

    return {
      indices: this.indices.toVertexIndices(),
      vertices: this.vertices.buildVertexTable(maxDimension, this.colors?.buildColorTable(), materialAtlas),
      material,
    };
  }
}

interface AtlasInfo {
  offset: number;
  createMaterial: CreateRenderMaterial;
}

/** @internal */
export type ComputeAnimationNodeId = (featureIndex: number) => number;

// A local vertex index occupies 24 bits. Store its node ordinal above it, not the arbitrary animation ID.
// Both fit exactly in one JS number because there are at most 2^24 distinct source vertices.
const vertexStride = 0x1000000;
class RemappedIndices {
  public readonly nodes: Array<Node | undefined> = [undefined]; // Ordinal zero means the vertex hasn't been visited.
  private readonly _entries: Float64Array | Map<number, number>;

  public constructor(numVertices: number, numIndices: number) {
    // A primitive may reference only a small subset of a shared vertex table.
    this._entries = numVertices > 2 * numIndices ? new Map() : new Float64Array(numVertices);
  }

  public set(source: number, node: Node, local: number): void {
    const packed = vertexStride * node.ordinal + local;
    if (this._entries instanceof Float64Array)
      this._entries[source] = packed;
    else
      this._entries.set(source, packed);
  }

  public get(source: number): number {
    return this._entries instanceof Float64Array ? this._entries[source] : this._entries.get(source) ?? 0;
  }

  public owner(packed: number): Node | undefined {
    return this.nodes[Math.floor(packed / vertexStride)];
  }
}

function splitVertexTable(vertices: VertexTable, indices: VertexIndices, computeNodeId: ComputeAnimationNodeId, atlas?: AtlasInfo) {
  const nodes = new Map<number, Node>();
  const vertSize = vertices.numRgbaPerVertex;
  const vertex = new Uint32Array(vertSize);
  const vertexBytes = vertices.usesUnquantizedPositions ? new Uint8Array(vertex.buffer) : undefined;
  const vertexTable = new Uint32Array(vertices.data.buffer, vertices.data.byteOffset, vertices.numVertices * vertSize);
  const remappedIndices = new RemappedIndices(vertices.numVertices, indices.length);

  let lastFeature = -1;
  let node: Node | undefined;
  for (let i = 0; i < indices.length; i++) {
    // Each source vertex belongs to one feature and thus one node. Only record vertices used by the primitive.
    const sourceIndex = indices.decodeIndex(i);
    const packed = remappedIndices.get(sourceIndex);
    const owner = remappedIndices.owner(packed);
    if (owner) {
      owner.indices.push(packed & 0x00ffffff);
      continue;
    }

    const offset = sourceIndex * vertSize;
    for (let j = 0; j < vertSize; j++)
      vertex[j] = vertexTable[offset + j];

    const feature = vertexBytes ? vertexBytes[3] | (vertexBytes[7] << 8) | (vertexBytes[11] << 16) : vertex[2] & 0x00ffffff;
    if (!node || feature !== lastFeature) {
      lastFeature = feature;
      const id = computeNodeId(feature);
      node = nodes.get(id);
      if (!node) {
        node = new Node(vertices, remappedIndices.nodes.length, atlas);
        remappedIndices.nodes.push(node);
        nodes.set(id, node);
      }
    }

    const index = node.vertices.length;
    remappedIndices.set(sourceIndex, node, index);
    node.addVertex(vertex);
    node.indices.push(index);
  }

  return { nodes, remappedIndices };
}

/** @internal */
export interface SplitVertexTableArgs {
  featureTable: RenderFeatureTable;
  maxDimension: number;
  computeNodeId: ComputeAnimationNodeId;
}

/** @internal */
export interface SplitPointStringArgs extends SplitVertexTableArgs {
  params: PointStringParams;
}

/** Given a PointStringParams and a function that can associate a node Id with an element Id, produce a mapping of nodes to PointStringParams, splitting up
 * the input params as needed.
 * @internal
 */
export function splitPointStringParams(args: SplitPointStringArgs): Map<number, PointStringParams> {
  const { nodes } = splitVertexTable(args.params.vertices, args.params.indices, args.computeNodeId);

  const result = new Map<number, PointStringParams>();
  for (const [id, node] of nodes) {
    const { vertices, indices } = node.buildOutput(args.maxDimension);
    result.set(id, { vertices, indices, weight: args.params.weight });
  }

  return result;
}

interface RemappedSegmentEdges {
  indices: IndexBuffer;
  endPointAndQuadIndices: Uint32ArrayBuilder;
}

interface RemappedSilhouetteEdges extends RemappedSegmentEdges {
  normalPairs: Uint32ArrayBuilder;
}

class RemappedPolylineEdges {
  public readonly indices = new IndexBuffer();
  public readonly prevIndices = new IndexBuffer();
  public readonly nextIndicesAndParams = new Uint32ArrayBuilder();
}

interface RemappedIndexEdges {
  edges: Uint8ArrayBuilder;
  silhouettes: Uint8ArrayBuilder;
}

interface RemappedEdges {
  segments?: RemappedSegmentEdges;
  silhouettes?: RemappedSilhouetteEdges;
  polylines?: RemappedPolylineEdges;
  indexed?: RemappedIndexEdges;
}

function remapEndpoint(indices: RemappedIndices, node: Node, source: number): number {
  const packed = indices.get(source);
  if (indices.owner(packed) !== node) {
    // Missing or foreign endpoints previously encoded as zero when assertions were disabled.
    assert(false);
    return 0;
  }

  return packed & 0x00ffffff;
}

function remapPackedEndpoint(indices: RemappedIndices, node: Node, packed: number): number {
  return (packed & 0xff000000) | remapEndpoint(indices, node, packed & 0x00ffffff);
}

function asUint32Array(bytes: Uint8Array): Uint32Array {
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
}

function remapSegmentEdges(type: "segments" | "silhouettes", source: EdgeParams, indices: RemappedIndices): void {
  const src = source[type];
  if (!src)
    return;

  const srcEndPts = asUint32Array(src.endPointAndQuadIndices);
  const srcNormalPairs = type === "silhouettes" && source.silhouettes ? asUint32Array(source.silhouettes.normalPairs) : undefined;
  for (let i = 0; i < src.indices.length; i++) {
    const packed = indices.get(src.indices.decodeIndex(i));
    const node = indices.owner(packed);
    assert(undefined !== node);
    if (!node)
      continue;

    const edges: RemappedEdges = node.edges ??= {};
    if (srcNormalPairs) {
      edges.silhouettes ??= { indices: new IndexBuffer(), endPointAndQuadIndices: new Uint32ArrayBuilder(), normalPairs: new Uint32ArrayBuilder() };
      edges.silhouettes.normalPairs.push(srcNormalPairs[i]);
    } else {
      edges.segments ??= { indices: new IndexBuffer(), endPointAndQuadIndices: new Uint32ArrayBuilder() };
    }

    const segments = edges[type];
    assert(undefined !== segments);
    segments.indices.push(packed & 0x00ffffff);
    segments.endPointAndQuadIndices.push(remapPackedEndpoint(indices, node, srcEndPts[i]));
  }
}

function remapPolylineEdges(src: TesselatedPolyline, indices: RemappedIndices): void {
  const srcNextAndParam = asUint32Array(src.nextIndicesAndParams);
  const prevIter = src.prevIndices[Symbol.iterator]();
  for (let i = 0; i < src.indices.length; i++) {
    const packed = indices.get(src.indices.decodeIndex(i));
    const node = indices.owner(packed);
    assert(undefined !== node);
    if (!node)
      continue;

    const prevIndex = prevIter.next().value;
    assert(undefined !== prevIndex);
    const edges: RemappedEdges = node.edges ??= {};
    const polyline = edges.polylines ??= new RemappedPolylineEdges();
    polyline.indices.push(packed & 0x00ffffff);
    polyline.prevIndices.push(remapEndpoint(indices, node, prevIndex));
    polyline.nextIndicesAndParams.push(remapPackedEndpoint(indices, node, srcNextAndParam[i]));
  }
}

function remapIndexedEdges(src: IndexedEdgeParams, indices: RemappedIndices): void {
  const { data, numSegments, silhouettePadding } = src.edges;
  const silhouetteStart = numSegments * 6 + silhouettePadding;

  function readIndex(offset: number): number {
    return data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16);
  }

  function pushIndex(bytes: Uint8ArrayBuilder, index: number): void {
    bytes.push(index);
    bytes.push(index >>> 8);
    bytes.push(index >>> 16);
  }

  let maxIndex = 0;
  for (let i = 0; i < src.indices.length; i++)
    maxIndex = Math.max(src.indices.decodeIndex(i), maxIndex);

  for (let i = 0; i <= maxIndex; i++) {
    const isSegment = i < numSegments;
    const offset = isSegment ? i * 6 : silhouetteStart + (i - numSegments) * 10;
    const packed = indices.get(readIndex(offset));
    const node = indices.owner(packed);
    assert(undefined !== node);
    if (!node)
      continue;

    const edges: RemappedEdges = node.edges ??= {};
    const indexed = edges.indexed ??= { edges: new Uint8ArrayBuilder(), silhouettes: new Uint8ArrayBuilder() };
    const bytes = isSegment ? indexed.edges : indexed.silhouettes;
    pushIndex(bytes, packed & 0x00ffffff);
    pushIndex(bytes, remapEndpoint(indices, node, readIndex(offset + 3)));
    if (!isSegment) {
      // Copy both oct-encoded normals verbatim.
      for (let j = 6; j < 10; j++)
        bytes.push(data[offset + j]);
    }
  }
}

function remapEdges(source: EdgeParams, indices: RemappedIndices): void {
  remapSegmentEdges("segments", source, indices);
  remapSegmentEdges("silhouettes", source, indices);

  if (source.polylineGroups?.length === 1)
    remapPolylineEdges(source.polylineGroups[0].polyline, indices);

  if (source.indexed)
    remapIndexedEdges(source.indexed, indices);
}

function buildEdges(source: EdgeParams, remappedEdges: RemappedEdges, maxDimension: number): EdgeParams | undefined {
  if (!remappedEdges.segments && !remappedEdges.silhouettes && !remappedEdges.indexed)
    return undefined;

  let indexed: IndexedEdgeParams | undefined;
  if (remappedEdges.indexed) {
    const { edges: segments, silhouettes } = remappedEdges.indexed;
    indexed = allocateIndexedEdges(segments.length / 6, silhouettes.length / 10, maxDimension);
    const { data, silhouettePadding } = indexed.edges;
    data.set(segments.toTypedArray());
    if (silhouettes.length > 0)
      data.set(silhouettes.toTypedArray(), segments.length + silhouettePadding);
  }

  return {
    weight: source.weight,
    linePixels: source.linePixels,
    segments: remappedEdges.segments ? {
      indices: remappedEdges.segments.indices.toVertexIndices(),
      endPointAndQuadIndices: remappedEdges.segments.endPointAndQuadIndices.toUint8Array(),
    } : undefined,
    silhouettes: remappedEdges.silhouettes ? {
      indices: remappedEdges.silhouettes.indices.toVertexIndices(),
      endPointAndQuadIndices: remappedEdges.silhouettes.endPointAndQuadIndices.toUint8Array(),
      normalPairs: remappedEdges.silhouettes.normalPairs.toUint8Array(),
    } : undefined,
    polylineGroups: remappedEdges.polylines ? [{
      polyline: {
        indices: remappedEdges.polylines.indices.toVertexIndices(),
        prevIndices: remappedEdges.polylines.prevIndices.toVertexIndices(),
        nextIndicesAndParams: remappedEdges.polylines.nextIndicesAndParams.toUint8Array(),
      },
    }] : undefined,
    indexed,
  };
}

/** @internal */
export interface SplitMeshArgs extends SplitVertexTableArgs {
  params: MeshParams;
  createMaterial: CreateRenderMaterial;
}

/** @internal */
export function splitMeshParams(args: SplitMeshArgs): Map<number, MeshParams> {
  const result = new Map<number, MeshParams>();

  const mat = args.params.surface.material;
  const atlasOffset = undefined !== mat && mat.isAtlas ? mat.vertexTableOffset : undefined;
  const atlasInfo = undefined !== atlasOffset ? { offset: atlasOffset, createMaterial: args.createMaterial } : undefined;

  const { nodes, remappedIndices } = splitVertexTable(args.params.vertices, args.params.surface.indices, args.computeNodeId, atlasInfo);
  const edges = args.params.edges;
  if (edges)
    remapEdges(edges, remappedIndices);

  for (const [id, node] of nodes) {
    const { vertices, indices, material } = node.buildOutput(args.maxDimension, args.params.surface.material);
    const params: MeshParams = {
      vertices,
      surface: {
        type: args.params.surface.type,
        indices,
        fillFlags: args.params.surface.fillFlags,
        hasBakedLighting: args.params.surface.hasBakedLighting,
        textureMapping: args.params.surface.textureMapping,
        material: material !== undefined ? material : args.params.surface.material,
      },
      edges: edges && node.edges ? buildEdges(edges, node.edges, args.maxDimension) : undefined,
      isPlanar: args.params.isPlanar,
      // ###TODO handle aux channels.......
      auxChannels: args.params.auxChannels,
    };

    result.set(id, params);
  }

  return result;
}

/** @internal */
export interface SplitPolylineArgs extends SplitVertexTableArgs {
  params: PolylineParams;
}

/** @internal */
export function splitPolylineParams(args: SplitPolylineArgs): Map<number, PolylineParams> {
  const src = args.params.polyline;
  const { nodes, remappedIndices } = splitVertexTable(args.params.vertices, src.indices, args.computeNodeId);
  const srcNextAndParam = asUint32Array(src.nextIndicesAndParams);
  for (let i = 0; i < src.prevIndices.length; i++) {
    const packed = remappedIndices.get(src.prevIndices.decodeIndex(i));
    const node = remappedIndices.owner(packed);
    assert(undefined !== node);
    if (!node)
      continue;

    const polyline = node.polyline ??= {
      prevIndices: new IndexBuffer(node.indices.numIndices),
      nextIndicesAndParams: new Uint32ArrayBuilder({ initialCapacity: node.indices.numIndices }),
    };
    polyline.prevIndices.push(packed & 0x00ffffff);
    polyline.nextIndicesAndParams.push(remapPackedEndpoint(remappedIndices, node, srcNextAndParam[i]));
  }

  const result = new Map<number, PolylineParams>();
  for (const [id, node] of nodes) {
    assert(undefined !== node.polyline);
    const { vertices, indices } = node.buildOutput(args.maxDimension);
    const params: PolylineParams = {
      ...args.params,
      vertices,
      polyline: {
        indices,
        prevIndices: node.polyline.prevIndices.toVertexIndices(),
        nextIndicesAndParams: node.polyline.nextIndicesAndParams.toUint8Array(),
      },
    };

    result.set(id, params);
  }

  return result;
}
