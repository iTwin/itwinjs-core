/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ColorDef, EmptyLocalization, Feature, FeatureIndexType, FeatureTable, FillFlags, LinePixels, PackedFeatureTable, PolylineTypeFlags, QParams3d, RenderMaterialParams } from "@itwin/core-common";
import { Range3d, Transform } from "@itwin/core-geometry";
import { IModelApp } from "../../../IModelApp";
import { ImdlModel } from "../../../common/imdl/ImdlModel";
import { toVertexTable } from "../../../common/imdl/ParseImdlDocument";
import { allocateIndexedEdges, setIndexedEdge } from "../../../common/internal/render/EdgeParams";
import { MeshParams } from "../../../common/internal/render/MeshParams";
import { PolylineParams } from "../../../common/internal/render/PolylineParams";
import { SurfaceType } from "../../../common/internal/render/SurfaceParams";
import { VertexIndices } from "../../../common/internal/render/VertexIndices";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { RenderGraphic } from "../../../render/RenderGraphic";
import { beginDynamicUpdate, createDynamicGraphic, groupDynamicGraphics, wrapDynamicGraphic } from "../../../internal/render/webgl/DynamicBatches";
import { Batch, Branch } from "../../../internal/render/webgl/Graphic";
import { Material } from "../../../internal/render/webgl/Material";
import { System } from "../../../internal/render/webgl/System";

function makeLineMember(index: number, lod = 0): RenderGraphic {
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
  const vertexIndices = new VertexIndices(indices);
  const pvi = new VertexIndices(prevIndices);
  for (let i = 0; i < 6; ++i) {
    vertexIndices.setNthIndex(i, i % 2);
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
  const tileId = `${elemId}_${lod}`;
  const batch = new Batch(graphic, packed, range, { tileId });
  const doc = {
    nodes: [{ primitives: [{ type: "polyline", params: imdlParams }] }],
    featureTable: { numFeatures: 1, multiModel: false, animationNodeIds: undefined },
  } as unknown as ImdlModel.Document;

  return wrapDynamicGraphic(batch, doc, System.instance);
}

function submittedTileIds(graphics: RenderGraphic[]): string[] {
  const submitted: string[] = [];
  const commands = { addBatch: (b: Batch) => submitted.push(...(b.featureTileIds ?? [b.tileId!])) };
  for (const graphic of graphics)
    (graphic as unknown as { addCommands(c: typeof commands): void }).addCommands(commands);
  return submitted.sort();
}

describe("DynamicBatches scaling", () => {
  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  it("submits only the selected LOD when a single element changes tolerance", () => {
    const members = Array.from({ length: 5 }, (_, i) => makeLineMember(i));
    const finer = makeLineMember(2, -1);
    try {
      const initial = [...members];
      groupDynamicGraphics(initial, 0, true);
      expect(initial.length).toBe(1);
      const next = [...members];
      next[2] = finer;
      groupDynamicGraphics(next, 0, true);
      expect(submittedTileIds(next)).toEqual(["0x100_0", "0x101_0", "0x102_-1", "0x103_0", "0x104_0"]);
    } finally {
      for (const m of [...members, finer])
        m[Symbol.dispose]();
    }
  });

  it("detects a conflicting LOD even after an earlier group overwrites the first entry", () => {
    const coarse = [0, 4, 5, 6, 7].map((i) => makeLineMember(i));
    const fine = [0, 1, 2, 3].map((i) => makeLineMember(i, -1));
    try {
      const initial = [...coarse];
      groupDynamicGraphics(initial, 0, true);
      expect(initial).toHaveLength(1);
      const next = [...fine, ...coarse.slice(1)];
      groupDynamicGraphics(next, 0, true);
      expect(submittedTileIds(next)).toEqual(["0x100_-1", "0x101_-1", "0x102_-1", "0x103_-1", "0x104_0", "0x105_0", "0x106_0", "0x107_0"]);
    } finally {
      for (const member of [...coarse, ...fine])
        member[Symbol.dispose]();
    }
  });

  it("does not penalize surviving members when an edit cannot be patched in a partial view", () => {
    const members = Array.from({ length: 10 }, (_, i) => makeLineMember(i));
    try {
      for (let i = 0; i < 4; ++i) {
        const full = [...members];
        groupDynamicGraphics(full, 0, true);
        expect(full).toHaveLength(1);
        beginDynamicUpdate(members[5]);
        members[5][Symbol.dispose]();
        members[5] = makeLineMember(5);
        groupDynamicGraphics(members.slice(0, 2), 0, false);
      }
    } finally {
      for (const member of members)
        member[Symbol.dispose]();
    }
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

  it("keeps groups intact across partial-frustum subsets and rebases nearby pure-translation rtcCenter branches", () => {
    const members = Array.from({ length: 5 }, (_, i) => makeLineMember(i));
    try {
      // Variable-size run (<32) merges cleanly into 1 group.
      const full = [...members];
      groupDynamicGraphics(full, 0, true);
      expect(full.length).toBe(1);
      const groupObj = full[0];

      // Partial-frustum contiguous subset [0,1,2] and non-contiguous subset [0,2,4] reuse the EXACT same Group without dissolving!
      const sub1 = [members[0], members[1], members[2]];
      groupDynamicGraphics(sub1, 0, true);
      expect(sub1.length).toBe(1);
      expect(sub1[0]).toBe(groupObj);

      const sub2 = [members[0], members[2], members[4]];
      groupDynamicGraphics(sub2, 0, true);
      expect(sub2.length).toBe(1);
      expect(sub2[0]).toBe(groupObj);
    } finally {
      for (const m of members)
        m[Symbol.dispose]();
    }

    // Georeferenced pure-translation rtcCenter branches within 5 km rebase into 1 Branch; >5 km stays separate.
    const geoMembers = Array.from({ length: 4 }, (_, i) => makeLineMember(50 + i));
    const origins = [
      [20_000_000, 5_000_000, 0],
      [20_000_010, 5_000_005, 0],
      [20_000_050, 5_000_020, 0],
      [20_010_000, 5_000_000, 0], // 10 km away -> exceeds maxRebaseDistance
    ];
    const branches = geoMembers.map((m, i) => {
      const gb = new GraphicBranch();
      gb.add(m);
      return System.instance.createBranch(gb, Transform.createTranslationXYZ(origins[i][0], origins[i][1], origins[i][2]));
    });
    try {
      const entries = [...branches];
      groupDynamicGraphics(entries, 0, true);
      expect(entries.length).toBe(2);
      expect(entries[0]).toBeInstanceOf(Branch);
      const mergedBranch = entries[0] as Branch;
      expect(mergedBranch.localToWorldTransform.origin.x).toBe(20_000_000);
      expect(entries[1]).toBe(branches[3]);

      // unionRange must include rebased members' full world-space extent (not collapse to baseOrigin).
      const activeRange = Range3d.createNull();
      mergedBranch.unionRange(activeRange);
      // member 0 local x is [100, 101] at origin 20_000_000; member 2 local x is [104, 105] at origin 20_000_050.
      expect(activeRange.low.x).toBeCloseTo(20_000_100, 3);
      expect(activeRange.high.x).toBeCloseTo(20_000_155, 3);
      expect(activeRange.high.y).toBeCloseTo(5_000_021, 3);

      // Disposing the merged Group mid-frame must preserve per-member relative offsets in both unionRange and addCommands.
      const groupGraphic = mergedBranch.branch.entries[0];
      groupGraphic[Symbol.dispose]();
      const fallbackRange = Range3d.createNull();
      mergedBranch.unionRange(fallbackRange);
      expect(fallbackRange.low.x).toBeCloseTo(20_000_100, 3);
      expect(fallbackRange.high.x).toBeCloseTo(20_000_155, 3);
      expect(fallbackRange.high.y).toBeCloseTo(5_000_021, 3);

      const emittedBranches: Branch[] = [];
      const emittedBatches: Batch[] = [];
      const fakeCommands = {
        target: {
          currentBranch: { groupNodeId: undefined },
          getAnimationTransformNodeId: () => undefined,
        },
        addBranch: (b: Branch) => emittedBranches.push(b),
        addBatch: (b: Batch) => emittedBatches.push(b),
      };
      (groupGraphic as unknown as { addCommands(c: typeof fakeCommands): void }).addCommands(fakeCommands);
      // member 0 is at delta (0,0,0) -> emitted directly as a Batch; members 1 & 2 get relative translation Branches.
      expect(emittedBatches.length).toBe(1);
      expect(emittedBranches.length).toBe(2);
      expect(emittedBranches[0].localToWorldTransform.origin.x).toBe(10);
      expect(emittedBranches[0].localToWorldTransform.origin.y).toBe(5);
      expect(emittedBranches[1].localToWorldTransform.origin.x).toBe(50);
      expect(emittedBranches[1].localToWorldTransform.origin.y).toBe(20);
    } finally {
      for (const m of geoMembers)
        m[Symbol.dispose]();
    }
  });

  it("batches meshes with indexed edges and uniform opaque materials", () => {
    const makeMeshMember = (index: number, material?: Material, withIndexedEdges = true): RenderGraphic => {
      const elemId = `0x${(0x300 + index).toString(16)}`;
      const range = Range3d.createXYZXYZ(index, 0, 0, index + 1, 1, 0);
      const vdata = new Uint8Array(3 * 20);
      const imdlVertices: ImdlModel.VertexTable = {
        data: vdata,
        usesUnquantizedPositions: true,
        qparams: QParams3d.fromRange(range),
        width: 15,
        height: 1,
        hasTranslucency: false,
        uniformColor: ColorDef.blue.tbgr,
        featureIndexType: FeatureIndexType.Uniform,
        uniformFeatureID: 0,
        numVertices: 3,
        numRgbaPerVertex: 5,
      };
      const surfIndices = new VertexIndices(new Uint8Array(9));
      surfIndices.setNthIndex(0, 0);
      surfIndices.setNthIndex(1, 1);
      surfIndices.setNthIndex(2, 2);
      const indexed = withIndexedEdges ? allocateIndexedEdges(2, 1, System.instance.maxTextureSize) : undefined;
      if (indexed) {
        setIndexedEdge(indexed.edges, 0, 0, 1);
        setIndexedEdge(indexed.edges, 1, 1, 2);
        setIndexedEdge(indexed.edges, 0, 2, 0, 0x01020304);
      }
      const meshParams: MeshParams = {
        vertices: { ...toVertexTable(imdlVertices), data: vdata.slice() },
        isPlanar: true,
        surface: {
          type: SurfaceType.Lit,
          fillFlags: FillFlags.None,
          hasBakedLighting: false,
          indices: surfIndices,
          material: material ? { isAtlas: false, material } : undefined,
        },
        edges: indexed ? { weight: 1, linePixels: LinePixels.Solid, indexed } : undefined,
      };
      const geom = System.instance.createMeshGeometry(meshParams);
      expect(geom).toBeDefined();
      if (!geom)
        throw new Error("expected mesh geometry");
      const graphic = System.instance.createRenderGraphic(geom);
      expect(graphic).toBeDefined();
      if (!graphic)
        throw new Error("expected render graphic");
      const ft = new FeatureTable(1, "0x10");
      ft.insertWithIndex(new Feature(elemId, "0x20"), 0);
      const batch = new Batch(graphic, PackedFeatureTable.pack(ft), range, { tileId: `${elemId}_1` });
      const doc: ImdlModel.Document = {
        featureTable: { numFeatures: 1, multiModel: false, modelId: "0x10", count: 1, maxFeaturesPerSubCategory: 1, data: new Uint8Array() } as unknown as ImdlModel.FeatureTable,
        nodes: [{
          primitives: [{
            type: "mesh",
            params: {
              vertices: imdlVertices,
              isPlanar: true,
              surface: {
                type: SurfaceType.Lit,
                fillFlags: FillFlags.None,
                hasBakedLighting: false,
                indices: surfIndices.data,
                material: material ? { isAtlas: false, material: "mat" } : undefined,
              },
              edges: indexed ? { weight: 1, linePixels: LinePixels.Solid, indexed: { indices: indexed.indices.data, edges: indexed.edges } } : undefined,
            },
          }],
        }],
        patterns: new Map(),
        json: {} as unknown as ImdlModel.Document["json"],
        binaryData: new Uint8Array(),
      };
      return wrapDynamicGraphic(batch, doc, System.instance);
    };

    const paramsA = new RenderMaterialParams("matA");
    paramsA.diffuseColor = ColorDef.fromTbgr(0x204060);
    const paramsB = new RenderMaterialParams("matB");
    paramsB.diffuseColor = ColorDef.fromTbgr(0x604020);
    const matA = new Material(paramsA);
    const matB = new Material(paramsB);
    const meshes = [
      makeMeshMember(0, matA, true),
      makeMeshMember(1, matA, true),
      makeMeshMember(2, matA, true),
      makeMeshMember(3, matB, true),
    ];
    try {
      using create = vi.spyOn(System.instance, "createMeshGeometry");
      const entries = [...meshes];
      groupDynamicGraphics(entries, 0, true);
      expect(entries.length).toBe(2);
      expect(entries[1]).toBe(meshes[3]);
      const expected = allocateIndexedEdges(6, 3, System.instance.maxTextureSize);
      for (let i = 0; i < 3; ++i) {
        const start = 3 * i;
        setIndexedEdge(expected.edges, 2 * i, start, start + 1);
        setIndexedEdge(expected.edges, 2 * i + 1, start + 1, start + 2);
        setIndexedEdge(expected.edges, i, start + 2, start, 0x01020304);
      }
      expect(create.mock.calls[0][0].edges?.indexed).toEqual(expected);
    } finally {
      for (const m of meshes)
        m[Symbol.dispose]();
    }
  });

  it("updates a moved pure-translation rtcCenter branch in place and reuses the cached wrapper branch", () => {
    const makeBranch = (idx: number, x: number, y: number, z: number): RenderGraphic => {
      const m = makeLineMember(80 + idx);
      const gb = new GraphicBranch(true);
      gb.add(m);
      return System.instance.createBranch(gb, Transform.createTranslationXYZ(x, y, z));
    };

    const branches = [
      makeBranch(0, 289300, 3803860, 10),
      makeBranch(1, 289302, 3803860, 10),
      makeBranch(2, 289304, 3803860, 10),
      makeBranch(3, 289306, 3803860, 10),
    ];
    try {
      const e1 = [...branches];
      groupDynamicGraphics(e1, 0, true);
      expect(e1.length).toBe(1);
      const wrapper = e1[0];
      expect(wrapper).toBeInstanceOf(Branch);

      // Unchanged frame reuses the exact same wrapper Branch (no per-frame Branch allocation).
      const e2 = [...branches];
      groupDynamicGraphics(e2, 0, true);
      expect(e2.length).toBe(1);
      expect(e2[0]).toBe(wrapper);

      // Move member 1 by +0.5m in X: must patch vertices in place without recreating the batch geometry.
      using createPoly = vi.spyOn(System.instance, "createPolylineGeometry");
      beginDynamicUpdate(branches[1]);
      branches[1][Symbol.dispose]();
      const moved = makeBranch(1, 289302.5, 3803860, 10);
      branches[1] = moved;
      // Ignore the createPolylineGeometry call from makeBranch itself; watch only groupDynamicGraphics.
      createPoly.mockClear();

      const e3 = [...branches];
      groupDynamicGraphics(e3, 0, true);
      expect(e3.length).toBe(1);
      expect(e3[0]).toBe(wrapper);
      expect(createPoly).not.toHaveBeenCalled();

      // Move member 3 further (+10m) and verify unionRange reflects the updated rebased position.
      beginDynamicUpdate(branches[3]);
      branches[3][Symbol.dispose]();
      branches[3] = makeBranch(3, 289316, 3803860, 10);
      createPoly.mockClear();
      const e4 = [...branches];
      groupDynamicGraphics(e4, 0, true);
      expect(e4.length).toBe(1);
      expect(e4[0]).toBe(wrapper);
      expect(createPoly).not.toHaveBeenCalled();

      const updatedRange = Range3d.createNull();
      wrapper.unionRange(updatedRange);
      // member 3 has local x in [166, 167] at origin 289316 -> world high.x = 289483.
      expect(updatedRange.high.x).toBeCloseTo(289316 + 167, 3);
    } finally {
      for (const b of branches)
        b[Symbol.dispose]();
    }
  });

  it("creates dynamic polyline members directly from parsed iMdl documents without throwaway per-element GPU buffers", () => {
    const makeDirect = (index: number) => {
      const elemId = `0x${(0x400 + index).toString(16)}`;
      const range = Range3d.createXYZXYZ(index * 2, 0, 0, index * 2 + 1, 1, 0);
      const numVertices = 2;
      const data = new Uint8Array(numVertices * 20);
      const vertices: ImdlModel.VertexTable = {
        data,
        usesUnquantizedPositions: true,
        qparams: QParams3d.fromRange(range).toJSON(),
        width: numVertices * 5,
        height: 1,
        hasTranslucency: false,
        uniformColor: ColorDef.white.tbgr,
        featureIndexType: FeatureIndexType.Uniform,
        uniformFeatureID: 0,
        numVertices,
        numRgbaPerVertex: 5,
      };
      const indices = new Uint8Array(18);
      const prevIndices = new Uint8Array(18);
      const nextIndicesAndParams = new Uint8Array(24);
      const vi1 = new VertexIndices(indices);
      const vi2 = new VertexIndices(prevIndices);
      for (let i = 0; i < 6; ++i) {
        vi1.setNthIndex(i, i % 2);
        vi2.setNthIndex(i, (i + 1) % 2);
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
      const ft = new FeatureTable(1, "0x20");
      ft.insertWithIndex(new Feature(elemId, "0x30"), 0);
      const packed = PackedFeatureTable.pack(ft);
      const doc = {
        nodes: [{ primitives: [{ type: "polyline", params: imdlParams }] }],
        featureTable: { numFeatures: 1, multiModel: false, animationNodeIds: undefined },
      } as unknown as ImdlModel.Document;
      return createDynamicGraphic(doc, packed, range, { tileId: `${elemId}_0` }, System.instance);
    };

    using createPoly = vi.spyOn(System.instance, "createPolylineGeometry");
    const members = Array.from({ length: 4 }, (_, i) => makeDirect(i)!);
    try {
      expect(members.every(Boolean)).toBe(true);
      // Zero per-element GPU geometries created before grouping!
      expect(createPoly).toHaveBeenCalledTimes(0);

      const entries = [...members];
      groupDynamicGraphics(entries, 0, true);
      expect(entries.length).toBe(1);
      // Exactly 1 merged GPU geometry created for all 4 elements.
      expect(createPoly).toHaveBeenCalledTimes(1);
    } finally {
      for (const m of members)
        m[Symbol.dispose]();
    }
  });
});
