/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ColorDef, EmptyLocalization, Feature, FeatureIndexType, FeatureTable, LinePixels, PackedFeatureTable, PolylineTypeFlags, QParams3d } from "@itwin/core-common";
import { Range3d } from "@itwin/core-geometry";
import { IModelApp } from "../../../IModelApp";
import { ImdlModel } from "../../../common/imdl/ImdlModel";
import { toVertexTable } from "../../../common/imdl/ParseImdlDocument";
import { PolylineParams } from "../../../common/internal/render/PolylineParams";
import { VertexIndices } from "../../../common/internal/render/VertexIndices";
import { RenderGraphic } from "../../../render/RenderGraphic";
import { groupDynamicGraphics, wrapDynamicGraphic } from "../../../internal/render/webgl/DynamicBatches";
import { Batch } from "../../../internal/render/webgl/Graphic";
import { System } from "../../../internal/render/webgl/System";

function makeLineMember(index: number): RenderGraphic {
  const elemId = `0x${(0x100 + index).toString(16)}`;
  const modelId = "0x20";
  const range = Range3d.createXYZXYZ(index * 2, 0, 0, index * 2 + 1, 1, 0);
  const numVertices = 2;
  const data = new Uint8Array(numVertices * 20);

  const qparams = QParams3d.fromRange(range);
  const vertices: ImdlModel.VertexTable = {
    data,
    usesUnquantizedPositions: true,
    qparams: qparams.toJSON(),
    width: numVertices * 5,
    height: 1,
    hasTranslucency: false,
    uniformColor: ColorDef.white.tbgr,
    featureIndexType: FeatureIndexType.Uniform,
    uniformFeatureID: 0,
    numVertices,
    numRgbaPerVertex: 5,
  };

  // One triangle-expanded line segment = 6 indices (multiple of 3)
  const indices = new Uint8Array(6 * 3);
  const prevIndices = new Uint8Array(6 * 3);
  const nextIndicesAndParams = new Uint8Array(6 * 4);
  const vi = new VertexIndices(indices);
  const pvi = new VertexIndices(prevIndices);
  for (let i = 0; i < 6; ++i) {
    vi.setNthIndex(i, i % 2);
    pvi.setNthIndex(i, (i + 1) % 2);
    nextIndicesAndParams[i * 4] = (i + 1) % 2;
  }

  const imdlParams: ImdlModel.PolylineParams = {
    vertices,
    polyline: { indices, prevIndices, nextIndicesAndParams },
    isPlanar: false,
    type: PolylineTypeFlags.Normal,
    weight: 1,
    linePixels: LinePixels.Solid,
    hasCumulativeDistances: false,
  };

  const renderParams: PolylineParams = {
    ...imdlParams,
    vertices: { ...toVertexTable(vertices), data: data.slice() },
    polyline: {
      indices: new VertexIndices(indices.slice()),
      prevIndices: new VertexIndices(prevIndices.slice()),
      nextIndicesAndParams: nextIndicesAndParams.slice(),
    },
  };

  const geom = System.instance.createPolylineGeometry(renderParams)!;
  const graphic = System.instance.createRenderGraphic(geom)!;
  const ft = new FeatureTable(1, modelId);
  ft.insertWithIndex(new Feature(elemId, "0x30"), 0);
  const packed = PackedFeatureTable.pack(ft);
  const tileId = `${elemId}_0`;
  const batch = new Batch(graphic, packed, range, { tileId });
  const doc = {
    nodes: [{ primitives: [{ type: "polyline", params: imdlParams }] }],
    featureTable: { numFeatures: 1, multiModel: false, animationNodeIds: undefined },
  } as unknown as ImdlModel.Document;

  return wrapDynamicGraphic(batch, doc, System.instance);
}

describe("DynamicBatches scaling", () => {
  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  it("merges >256 compatible elements into a single group with 24-bit feature indices and re-merges after edits", () => {
    const members = Array.from({ length: 300 }, (_, i) => makeLineMember(i));
    try {
      const entries = [...members];
      groupDynamicGraphics(entries, 0, true);
      expect(entries.length).toBe(1);

      // Edit-driven disposal of one member dissolves the group without permanently blocking surviving neighbors.
      members[150][Symbol.dispose]();
      const afterEdit = members.filter((_, i) => i !== 150);
      const entries2 = [...afterEdit];
      groupDynamicGraphics(entries2, 0, true);
      expect(entries2.length).toBe(1);
    } finally {
      for (const m of members)
        m[Symbol.dispose]();
    }
  });

  it("merges variable-size runs and bounds repeated viewport-subset mismatches without infinite thrashing", () => {
    const members = Array.from({ length: 5 }, (_, i) => makeLineMember(i));
    try {
      // Variable-size run (<32) merges cleanly.
      const full = [...members];
      groupDynamicGraphics(full, 0, true);
      expect(full.length).toBe(1);

      // Non-overlapping subset [0,1,2] vs full [0..4] self-partitions into two stable groups ([0,1,2] and [3,4]).
      const subset = members.slice(0, 3);
      groupDynamicGraphics(subset, 0, true);
      expect(subset.length).toBe(1);
      const fullPartitioned = [...members];
      groupDynamicGraphics(fullPartitioned, 0, true);
      expect(fullPartitioned.length).toBe(2);

      // Conflicting subsets sharing only a single element ([0,1] vs [1,2]) hit maxMismatchDissolves and stop thrashing.
      const m2 = Array.from({ length: 3 }, (_, i) => makeLineMember(10 + i));
      try {
        for (let round = 0; round < 5; ++round) {
          const left = [m2[0], m2[1]];
          groupDynamicGraphics(left, 0, true);
          const right = [m2[1], m2[2]];
          groupDynamicGraphics(right, 0, true);
        }

        const finalLeft = [m2[0], m2[1]];
        groupDynamicGraphics(finalLeft, 0, true);
        expect(finalLeft.length).toBe(2);
      } finally {
        for (const m of m2)
          m[Symbol.dispose]();
      }
    } finally {
      for (const m of members)
        m[Symbol.dispose]();
    }
  });
});
