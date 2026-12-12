/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { EdgeAppearanceOverrides, LinePixels, MeshEdge, OctEncodedNormalPair, PolylineIndices } from "@itwin/core-common";
import { VertexIndices } from "./VertexIndices";
import { TesselatedPolyline, tesselatePolylineList, wantJointTriangles } from "./PolylineParams";
import { MeshArgsEdges } from "./MeshPrimitives";
import { assert } from "@itwin/core-bentley";
import { MeshArgs } from "../../../render/MeshArgs";

/**
 * Describes a set of line segments representing edges of a mesh.
 * Each segment is expanded into a quad defined by two triangles.
 * The positions are adjusted in the shader to account for the edge width.
 * @internal
 */
export interface SegmentEdgeParams {
  /** The 24-bit indices of the tesselated line segment */
  readonly indices: VertexIndices;
  /**
   * For each 24-bit index, 4 bytes:
   * the 24-bit index of the vertex at the other end of the segment, followed by
   * an 8-bit 'quad index' in [0..3] indicating which point in the expanded quad the vertex represents.
   */
  readonly endPointAndQuadIndices: Uint8Array;
}

/**
 * A set of line segments representing edges of curved portions of a mesh.
 * Each vertex is augmented with a pair of oct-encoded normals used in the shader
 * to determine whether or not the edge should be displayed.
 * @internal
 */
export interface SilhouetteParams extends SegmentEdgeParams {
  /** Per index, 2 16-bit oct-encoded normals */
  readonly normalPairs: Uint8Array;
}

/** A lookup table of edges for a mesh. The table is partitioned such that the lower partition contains simple segment edges
 * and the upper partition contains silhouette edges. Each entry in the lower partition consists of 2 24-bit indices into
 * a [[VertexTable]] from which to obtain the endpoints of the edge. Each entry in the upper partition consists of 2 24-bit
 * vertex indices followed by two 16-bit [[OctEncodedNormal]]s.
 * If both partitions exist then one row may exist between them containing a mix of segments and silhouettes; in this case a handful
 * of padding bytes may exist between the last segment and the first silhouette.
 * @see [[IndexedEdgeParams.edges]].
 * @internal
 */
export interface EdgeTable {
  /** The rectangular lookup table. */
  readonly data: Uint8Array;
  /** Width of the table. */
  readonly width: number;
  /** Height of the table. */
  readonly height: number;
  /** The number of segments in the lower partition. */
  readonly numSegments: number;
  /** The number of padding bytes inserted between the partitions to preserve alignment of data. */
  readonly silhouettePadding: number;
}

/** Describes the edges of a surface as a lookup table. Each edge consists of six identical indices into the lookup table, forming a quad.
 * @see [[EdgeParams.indexed]].
 * @internal
 */
export interface IndexedEdgeParams {
  /** The indices into [[edges]]. */
  readonly indices: VertexIndices;
  /** The lookup table indexed by [[indices]]. */
  readonly edges: EdgeTable;
  readonly appearance?: EdgeAppearanceOverrides;
}

/** @internal */
export interface EdgeTableInfo {
  /** Width of the table. */
  readonly width: number;
  /** Height of the table. */
  readonly height: number;
  /** The number of segments in the lower partition. */
  readonly silhouettePadding: number;
  /** The starting byte index of silhouettes */
  readonly silhouetteStartByteIndex: number;
}

export interface PolylineEdgeGroup {
  polyline: TesselatedPolyline;
  appearance?: EdgeAppearanceOverrides;
}

/** Describes the edges of a mesh.
 * @internal
 */
export interface EdgeParams {
  /** The edge width in pixels. */
  readonly weight: number;
  /** The line pattern in which edges are drawn. */
  readonly linePixels: LinePixels;
  /** Simple single-segment edges, always displayed when edge display is enabled. */
  readonly segments?: SegmentEdgeParams;
  /** Single-segment edges of curved surfaces, displayed based on edge normal relative to eye. */
  readonly silhouettes?: SilhouetteParams;
  /** Polyline edges, always displayed when edge display is enabled. */
  readonly polylineGroups?: PolylineEdgeGroup[];
  /** Silhouettes and simple-segment edges, compactly represented as indices into a lookup table. */
  readonly indexed?: IndexedEdgeParams;
}

/** @internal */
export function calculateEdgeTableParams(numSegmentEdges: number, numSilhouettes: number, maxSize: number): EdgeTableInfo {
  // Each segment edge requires 2 24-bit indices = 6 bytes = 1.5 RGBA values.
  // Each silhouette requires the same as segment edge plus 2 16-bit oct-encoded normals = 10 bytes = 2.5 RGBA values.
  let nRgbaRequired = Math.ceil(1.5 * numSegmentEdges + 2.5 * numSilhouettes);
  const silhouetteStartByteIndex = numSegmentEdges * 6;
  let silhouettePadding = 0;
  let width = nRgbaRequired;
  let height = 1;
  if (nRgbaRequired >= maxSize) {
    // Make roughly square to reduce unused space in last row.
    width = Math.ceil(Math.sqrt(nRgbaRequired));
    // Each entry's data must fit on the same row. 15 RGBA = 60 bytes = lowest common multiple of 6, 10, and 4.
    const remainder = width % 15;
    if (0 !== remainder)
      width += 15 - remainder;

    // If the table contains both segments and silhouettes, there may be one row containing a mix of the two where padding
    // is required between them.
    if (numSilhouettes > 0 && numSegmentEdges > 0) {
      const silOffset = silhouetteStartByteIndex % 60; // some multiple of 6.
      silhouettePadding = (60 - silOffset) % 10;
      nRgbaRequired += Math.ceil(silhouettePadding / 4);
    }

    height = Math.ceil(nRgbaRequired / width);
    if (width * height < nRgbaRequired)
      height++;
  }

  return {
    width,
    height,
    silhouettePadding,
    silhouetteStartByteIndex,
  };
}

function convertPolylinesAndEdges(polylines?: PolylineIndices[], edges?: MeshEdge[]): SegmentEdgeParams | undefined {
  let numIndices = undefined !== edges ? edges.length : 0;
  if (undefined !== polylines)
    for (const pd of polylines)
      numIndices += (pd.length - 1);

  if (0 === numIndices)
    return undefined;

  numIndices *= 6;
  const indexBytes = new Uint8Array(numIndices * 3);
  const endPointAndQuadIndexBytes = new Uint8Array(numIndices * 4);

  let ndx: number = 0;
  let ndx2: number = 0;

  const addPoint = (p0: number, p1: number, quadIndex: number) => {
    VertexIndices.encodeIndex(p0, indexBytes, ndx);
    ndx += 3;
    VertexIndices.encodeIndex(p1, endPointAndQuadIndexBytes, ndx2);
    endPointAndQuadIndexBytes[ndx2 + 3] = quadIndex;
    ndx2 += 4;
  };

  if (undefined !== polylines) {
    for (const pd of polylines) {
      const num = pd.length - 1;
      for (let i = 0; i < num; ++i) {
        let p0 = pd[i];
        let p1 = pd[i + 1];
        if (p1 < p0) { // swap so that lower index is first.
          p0 = p1;
          p1 = pd[i];
        }
        addPoint(p0, p1, 0);
        addPoint(p1, p0, 2);
        addPoint(p0, p1, 1);
        addPoint(p0, p1, 1);
        addPoint(p1, p0, 2);
        addPoint(p1, p0, 3);
      }
    }
  }

  if (undefined !== edges) {
    for (const meshEdge of edges) {
      const p0 = meshEdge.indices[0];
      const p1 = meshEdge.indices[1];
      addPoint(p0, p1, 0);
      addPoint(p1, p0, 2);
      addPoint(p0, p1, 1);
      addPoint(p0, p1, 1);
      addPoint(p1, p0, 2);
      addPoint(p1, p0, 3);
    }
  }

  return {
    indices: new VertexIndices(indexBytes),
    endPointAndQuadIndices: endPointAndQuadIndexBytes,
  };
}

function convertSilhouettes(edges: MeshEdge[], normalPairs: OctEncodedNormalPair[]): SilhouetteParams | undefined {
  const base = convertPolylinesAndEdges(undefined, edges);
  if (undefined === base)
    return undefined;

  const normalPairBytes = new Uint8Array(normalPairs.length * 6 * 4);
  const normalPair16 = new Uint16Array(normalPairBytes.buffer);

  let ndx = 0;
  for (const pair of normalPairs) {
    for (let i = 0; i < 6; i++) {
      normalPair16[ndx++] = pair.first.value;
      normalPair16[ndx++] = pair.second.value;
    }
  }

  return {
    indices: base.indices,
    endPointAndQuadIndices: base.endPointAndQuadIndices,
    normalPairs: normalPairBytes,
  };
}

/** Allocate the table and six identical 24-bit vertex indices for each edge quad. @internal */
export function allocateIndexedEdges(numSegments: number, numSilhouettes: number, maxSize: number): IndexedEdgeParams {
  const count = numSegments + numSilhouettes;
  const bytes = new Uint8Array(count * 6 * 3);
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const middle = i >>> 8;
    const high = i >>> 16;
    for (let j = 0; j < 6; j++) {
      bytes[offset++] = i;
      bytes[offset++] = middle;
      bytes[offset++] = high;
    }
  }

  const { width, height, silhouettePadding } = calculateEdgeTableParams(numSegments, numSilhouettes, maxSize);
  const data = new Uint8Array(width * height * 4);
  return { indices: new VertexIndices(bytes), edges: { data, width, height, numSegments, silhouettePadding } };
}

/** Write an edge at an index relative to its segment or silhouette partition. @internal */
export function setIndexedEdge(table: EdgeTable, index: number, start: number, end: number, normals?: number): void {
  const { data } = table;
  const offset = undefined === normals ? index * 6 : table.numSegments * 6 + table.silhouettePadding + index * 10;
  VertexIndices.encodeIndex(start, data, offset);
  VertexIndices.encodeIndex(end, data, offset + 3);
  if (undefined !== normals) {
    data[offset + 6] = normals;
    data[offset + 7] = normals >>> 8;
    data[offset + 8] = normals >>> 16;
    data[offset + 9] = normals >>> 24;
  }
}

function buildIndexedEdges(args: MeshArgsEdges, polylines: PolylineIndices[] | undefined, maxSize: number): IndexedEdgeParams | undefined {
  const hardEdges = args.edges?.edges;
  const silhouettes = args.silhouettes;

  const numHardEdges = hardEdges?.length ?? 0;
  const numSilhouettes = silhouettes?.edges?.length ?? 0;
  const numPolylines = polylines ? polylines.reduce((count: number, pd: PolylineIndices) => count + Math.max(0, pd.length - 1), 0) : 0;
  const numSegmentEdges = numHardEdges + numPolylines;
  const numTotalEdges = numSegmentEdges + numSilhouettes;
  if (numTotalEdges === 0)
    return undefined;

  const { indices, edges } = allocateIndexedEdges(numSegmentEdges, numSilhouettes, maxSize);
  let curIndex = 0;
  if (hardEdges)
    for (const edge of hardEdges)
      setIndexedEdge(edges, curIndex++, edge.indices[0], edge.indices[1]);

  if (polylines) {
    for (const pd of polylines) {
      const num = pd.length - 1;
      for (let i = 0; i < num; i++) {
        const p0 = pd[i];
        const p1 = pd[i + 1];
        // Ensure lower index is first.
        setIndexedEdge(edges, curIndex++, Math.min(p0, p1), Math.max(p0, p1));
      }
    }
  }

  if (silhouettes?.edges) {
    assert(undefined !== silhouettes.normals);
    assert(silhouettes.normals.length === silhouettes.edges.length);
    for (let i = 0; i < silhouettes.edges.length; i++) {
      const { first, second } = silhouettes.normals[i];
      const [start, end] = silhouettes.edges[i].indices;
      setIndexedEdge(edges, i, start, end, first.value | (second.value << 16));
    }
  }

  return {
    indices,
    edges,
    appearance: {
      width: args.width,
      linePixels: args.linePixels,
      color: args.color,
    }
  };
}

/** @internal */
export function createEdgeParams(args: {
  meshArgs: MeshArgs;
  maxWidth: number;
  createIndexed: boolean;
}): EdgeParams | undefined {
  const { meshArgs, maxWidth, createIndexed } = args;
  const edgeArgs = meshArgs.edges;
  if (!edgeArgs)
    return undefined;

  // If we've got a single polyline edge group and we don't need to round its corners, convert it to segment edges.
  const polylinesToProcess =
    1 === edgeArgs.polylines.groups?.length
    && undefined === edgeArgs.polylines.groups[0].appearance
    && !wantJointTriangles(edgeArgs.width, true === meshArgs.is2d)
    ? edgeArgs.polylines.groups[0].polylines.map((x) => x.indices) : undefined;

  let segments: SegmentEdgeParams | undefined;
  let silhouettes: SilhouetteParams | undefined;
  let indexed: IndexedEdgeParams | undefined;

  if (createIndexed) {
    indexed = buildIndexedEdges(edgeArgs, polylinesToProcess, maxWidth);
  } else {
    segments = convertPolylinesAndEdges(polylinesToProcess, edgeArgs.edges.edges);
    silhouettes = edgeArgs.silhouettes.edges && edgeArgs.silhouettes.normals ? convertSilhouettes(edgeArgs.silhouettes.edges, edgeArgs.silhouettes.normals) : undefined;
  }

  let polylineGroups: PolylineEdgeGroup[] | undefined;
  if (!polylinesToProcess && edgeArgs.polylines.groups) {
    for (const group of edgeArgs.polylines.groups) {
      const polyline = tesselatePolylineList({
        points: args.meshArgs.points,
        polylines: group.polylines,
        width: group.appearance?.width ?? edgeArgs.width,
        is2d: true === args.meshArgs.is2d,
      });

      if (!polylineGroups) {
        polylineGroups = [];
      }

      polylineGroups.push({ polyline, appearance: group.appearance });
    }
  }
  
  if (!segments && !silhouettes && !polylineGroups && !indexed)
    return undefined;

  return {
    weight: edgeArgs.width,
    linePixels: edgeArgs.linePixels,
    segments,
    silhouettes,
    polylineGroups,
    indexed,
  };
}
