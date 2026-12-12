/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import { assert } from "@itwin/core-bentley";
import { ImdlEdgeVisibility } from "./ImdlSchema";
import { ImdlModel } from "./ImdlModel";
import { allocateIndexedEdges, setIndexedEdge } from "../internal/render/EdgeParams";
import { VertexIndices } from "../internal/render/VertexIndices";

/** Parameters supplied to [[indexedEdgeParamsFromCompactEdges]].
 * @internal
 */
export interface CompactEdgeParams {
  /** The number of always-visible edges.
   * @note The number of silhouette edges is the same as the number of [[normalPairs]].
   */
  numVisibleEdges: number;
  /** 2 bit visibility of each edge to the next edge in the triangle, in the same order as the triangle indices in [[vertexIndices]]. */
  visibility: Uint8Array;
  /** The indices describing the topology of the triangle mesh. */
  vertexIndices: VertexIndices;
  /** If any silhouettes are present, the [OctEncodedNormalPair]($common)s associated with each. */
  normalPairs?: Uint32Array;
  /** The maximum width or height for the resultant [[EdgeTable]]. */
  maxEdgeTableDimension: number;
}

/** @internal */
export interface CompactEdge {
  index0: number;
  index1: number;
  normals?: number;
}

/** Iterate over the compact edges.
 * @note The same object is returned on each iteration, mutated in place.
 * @internal
 */
export function * compactEdgeIterator(visibilityFlags: Uint8Array, normalPairs: Uint32Array | undefined, numIndices: number, decodeIndex: (index: number) => number): IterableIterator<CompactEdge> {
  let bitIndex = 0;
  let flagsIndex = 0;
  let normalIndex = 0;

  const output: CompactEdge = { index0: 0, index1: 1 };
  for (let i = 0; i < numIndices; i++) {
    const visibility = (visibilityFlags[flagsIndex] >> bitIndex) & 3;
    bitIndex += 2;
    if (bitIndex === 8) {
      bitIndex = 0;
      flagsIndex++;
    }

    if (ImdlEdgeVisibility.Hidden === visibility || ImdlEdgeVisibility.VisibleDuplicate === visibility) {
      continue;
    }

    output.index0 = decodeIndex(i);
    output.index1 = decodeIndex(i % 3 === 2 ? i - 2 : i + 1);
    if (ImdlEdgeVisibility.Silhouette === visibility) {
      assert(undefined !== normalPairs);
      output.normals = normalPairs[normalIndex++];
    } else {
      output.normals = undefined;
    }

    yield output;
  }
}

/** Convert an [[ImdlCompactEdges]] to an [[IndexedEdgeParams]].
 * @internal
 */
export function indexedEdgeParamsFromCompactEdges(compact: CompactEdgeParams): ImdlModel.IndexedEdgeParams  | undefined {
  const numSilhouettes = compact.normalPairs?.length ?? 0;
  const numTotalEdges = compact.numVisibleEdges + numSilhouettes;
  if (numTotalEdges <= 0)
    return undefined;

  const { indices, edges } = allocateIndexedEdges(compact.numVisibleEdges, numSilhouettes, compact.maxEdgeTableDimension);

  let curVisibleIndex = 0;
  let curSilhouetteIndex = 0;
  for (const edge of compactEdgeIterator(compact.visibility, compact.normalPairs, compact.vertexIndices.length, (vertIdx) => compact.vertexIndices.decodeIndex(vertIdx))) {
    const index = undefined === edge.normals ? curVisibleIndex++ : curSilhouetteIndex++;
    setIndexedEdge(edges, index, edge.index0, edge.index1, edge.normals);
  }

  return { indices: indices.data, edges };
}
