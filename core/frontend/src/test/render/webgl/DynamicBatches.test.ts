/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Id64 } from "@itwin/core-bentley";
import { ColorDef, EmptyLocalization, Feature, FeatureAppearance, FeatureAppearanceProvider, FeatureIndexType, FeatureTable, FillFlags, Hilite, LinePixels, PackedFeatureTable, PolylineTypeFlags, QParams3d, RenderMaterialParams, RenderMode } from "@itwin/core-common";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { GraphicType } from "../../../common/render/GraphicType";
import { IModelApp } from "../../../IModelApp";
import { Pixel } from "../../../render/Pixel";
import { DecorateContext } from "../../../ViewContext";
import { Decorator } from "../../../ViewManager";
import { openBlankViewport } from "../../openBlankViewport";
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
import { Target } from "../../../internal/render/webgl/Target";

function makeLineMember(index: number, lod = 0, wrap = true): RenderGraphic {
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

  return wrap ? wrapDynamicGraphic(batch, doc, System.instance) : batch;
}

function submittedTileIds(graphics: RenderGraphic[]): string[] {
  const submitted: string[] = [];
  const commands = {
    target: {
      currentBranch: { groupNodeId: undefined },
      getAnimationTransformNodeId: () => undefined,
    },
    addBatch: (b: Batch) => submitted.push(...(b.featureTileIds ?? [b.tileId!])),
    addBranch: (b: Branch) => {
      for (const e of b.branch.entries)
        (e as unknown as { addCommands(c: typeof commands): void }).addCommands(commands);
    },
  };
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

  it("detects plain Batch and mixed-detail conflicts during partial-frustum reuse without false dissolves", () => {
    const makePlainBatch = (index: number, lod: number) => makeLineMember(index, lod, false);

    // 1. Non-conflicting plain Batch + unselected cached alternate LOD must NOT dissolve the partial group,
    // and selection order around the partial group must be preserved.
    const members1 = Array.from({ length: 6 }, (_, i) => makeLineMember(i));
    const nonConflictBatch = makePlainBatch(99, 0);
    const cachedAltLod = makeLineMember(2, -1);
    const extraDisposeAlt = makeLineMember(2, -2);
    try {
      const full = [...members1];
      groupDynamicGraphics(full, 0, true);
      expect(full).toHaveLength(1);
      const groupObj = full[0];

      const safePartial = [nonConflictBatch, members1[0], members1[2], members1[4]];
      groupDynamicGraphics(safePartial, 0, true);
      expect(safePartial).toHaveLength(2);
      expect(safePartial[0]).toBe(nonConflictBatch);
      expect(safePartial[1]).toBe(groupObj);

      // Disposing one alternate LOD twice must not mask the remaining conflict.
      extraDisposeAlt[Symbol.dispose]();
      extraDisposeAlt[Symbol.dispose]();
      const stillConflicting = [members1[0], members1[3], cachedAltLod];
      groupDynamicGraphics(stillConflicting, 0, true);
      expect(submittedTileIds(stillConflicting)).toEqual(["0x100_0", "0x102_-1", "0x103_0"]);
    } finally {
      for (const m of [...members1, nonConflictBatch, cachedAltLod, extraDisposeAlt])
        m[Symbol.dispose]();
    }

    // 2. Plain Batch conflict (direct after partial group, and Branch-wrapped before partial group).
    const members2 = Array.from({ length: 6 }, (_, i) => makeLineMember(20 + i));
    const conflictBatchAfter = makePlainBatch(21, -1);
    try {
      const full = [...members2];
      groupDynamicGraphics(full, 0, true);
      expect(full).toHaveLength(1);
      const withPlainAfter = [members2[0], members2[2], members2[3], conflictBatchAfter];
      groupDynamicGraphics(withPlainAfter, 0, true);
      expect(submittedTileIds(withPlainAfter)).toEqual(["0x114_0", "0x115_-1", "0x116_0", "0x117_0"]);
    } finally {
      for (const m of [...members2, conflictBatchAfter])
        m[Symbol.dispose]();
    }

    const members3 = Array.from({ length: 6 }, (_, i) => makeLineMember(40 + i));
    const conflictBatchBefore = makePlainBatch(41, -1);
    const conflictBranchGb = new GraphicBranch(false);
    conflictBranchGb.add(conflictBatchBefore);
    const conflictBranch = System.instance.createBranch(conflictBranchGb, Transform.createIdentity());
    try {
      const full = [...members3];
      groupDynamicGraphics(full, 0, true);
      expect(full).toHaveLength(1);
      const withBranchBefore = [conflictBranch, members3[0], members3[2], members3[3]];
      groupDynamicGraphics(withBranchBefore, 0, true);
      expect(submittedTileIds(withBranchBefore)).toEqual(["0x128_0", "0x129_-1", "0x12a_0", "0x12b_0"]);
    } finally {
      for (const m of [...members3, conflictBatchBefore])
        m[Symbol.dispose]();
    }

    // 3. Out-of-order subset must dissolve the existing group rather than silently reusing it.
    const members4 = Array.from({ length: 6 }, (_, i) => makeLineMember(60 + i));
    try {
      const full = [...members4];
      groupDynamicGraphics(full, 0, true);
      expect(full).toHaveLength(1);
      const outOfOrder = [members4[3], members4[1]];
      groupDynamicGraphics(outOfOrder, 0, false);
      expect(outOfOrder).toHaveLength(2);
      expect(outOfOrder[0]).toBe(members4[3]);
      expect(outOfOrder[1]).toBe(members4[1]);
    } finally {
      for (const m of members4)
        m[Symbol.dispose]();
    }
  });

  it("preserves exact WebGL pixels, depth, picking, tileIds, highlight, and feature overrides across partial-frustum batches", () => {
    const writeVertex = (data: Uint8Array, v: number, x: number, y: number, z: number) => {
      const f32 = new Float32Array([x, y, z]);
      const u32 = new Uint32Array(f32.buffer);
      const base = v * 20;
      for (let c = 0; c < 3; ++c) {
        const u = u32[c];
        data[base + c] = u & 0xff;
        data[base + 4 + c] = (u >>> 8) & 0xff;
        data[base + 8 + c] = (u >>> 16) & 0xff;
        data[base + 12 + c] = (u >>> 24) & 0xff;
      }
    };

    using vp = openBlankViewport({ width: 64, height: 64, position: "absolute" });
    vp.viewFlags = vp.viewFlags.copy({ acsTriad: false, grid: false, lighting: false, renderMode: RenderMode.SmoothShade });
    vp.view.displayStyle.backgroundColor = ColorDef.black;
    vp.hilite = new Hilite.Settings(ColorDef.blue, 1, 1);
    const modelId = vp.iModel.transientIds.getNext();
    const elemIds = Array.from({ length: 6 }, () => vp.iModel.transientIds.getNext());

    const makeQuadMember = (index: number, x0: number, y0: number, z: number, color: ColorDef, lod = 0, rtcOffset?: Point3d): RenderGraphic => {
      const elemId = elemIds[index];
      const lx = rtcOffset ? x0 - rtcOffset.x : x0;
      const ly = rtcOffset ? y0 - rtcOffset.y : y0;
      const lz = rtcOffset ? z - rtcOffset.z : z;
      const range = Range3d.createXYZXYZ(lx, ly, lz, lx + 0.25, ly + 0.25, lz);
      const data = new Uint8Array(4 * 20);
      writeVertex(data, 0, lx, ly, lz);
      writeVertex(data, 1, lx + 0.25, ly, lz);
      writeVertex(data, 2, lx + 0.25, ly + 0.25, lz);
      writeVertex(data, 3, lx, ly + 0.25, lz);

      const imdlVertices: ImdlModel.VertexTable = {
        data,
        usesUnquantizedPositions: true,
        qparams: QParams3d.fromRange(range).toJSON(),
        width: 20,
        height: 1,
        hasTranslucency: false,
        uniformColor: color.tbgr,
        featureIndexType: FeatureIndexType.Uniform,
        uniformFeatureID: 0,
        numVertices: 4,
        numRgbaPerVertex: 5,
      };
      const surfIndices = new VertexIndices(new Uint8Array(6 * 3));
      [0, 1, 2, 0, 2, 3].forEach((idx, i) => surfIndices.setNthIndex(i, idx));
      const ft = new FeatureTable(1, modelId);
      ft.insertWithIndex(new Feature(elemId), 0);
      const packed = PackedFeatureTable.pack(ft);
      const doc = {
        nodes: [{
          primitives: [{
            type: "mesh",
            params: {
              vertices: imdlVertices,
              isPlanar: true,
              surface: {
                type: SurfaceType.Unlit,
                fillFlags: FillFlags.None,
                hasBakedLighting: false,
                indices: surfIndices.data,
              },
            },
          }],
        }],
        featureTable: { numFeatures: 1, multiModel: false, animationNodeIds: undefined },
      } as unknown as ImdlModel.Document;
      const member = createDynamicGraphic(doc, packed, range, { tileId: `${elemId}_${lod}` }, System.instance)!;
      if (!rtcOffset)
        return member;
      const gb = new GraphicBranch(true);
      gb.add(member);
      return System.instance.createBranch(gb, Transform.createTranslation(rtcOffset));
    };

    // 6 quads in 1 rebased rtcCenter group: 0..3 inside [0,1]^3 at distinct depths, 4..5 offscreen (partial frustum).
    const coords = [
      { x: 0.08, y: 0.08, z: 0.2 },
      { x: 0.42, y: 0.08, z: 0.4 },
      { x: 0.70, y: 0.08, z: 0.6 },
      { x: 0.42, y: 0.55, z: 0.8 },
      { x: 3.00, y: 0.08, z: 0.2 },
      { x: 4.00, y: 0.08, z: 0.2 },
    ];
    const makeSet = () => coords.map((c, i) => makeQuadMember(i, c.x, c.y, c.z, ColorDef.red, 0, new Point3d(1000 + i * 2, 2000, 0)));
    const baseline = makeSet();
    const candidate = makeSet();
    const fineReplacement = makeQuadMember(4, 0.08, 0.55, 0.7, ColorDef.blue, -1, new Point3d(1008, 2000, 0));

    let activeGraphics: RenderGraphic[] = [];
    let appearanceProvider: FeatureAppearanceProvider | undefined;
    const dec: Decorator = {
      decorate: (ctx: DecorateContext) => {
        const gb = new GraphicBranch(false);
        for (const g of activeGraphics)
          gb.add(g);
        ctx.addDecoration(GraphicType.Scene, IModelApp.renderSystem.createGraphicBranch(gb, Transform.createIdentity(), { iModel: vp.iModel, appearanceProvider }));
      },
    };
    IModelApp.viewManager.addDecorator(dec);

    const capture = (graphics: RenderGraphic[]) => {
      activeGraphics = graphics;
      vp.invalidateScene();
      vp.invalidateDecorations();
      vp.renderFrame();
      const img = vp.readImageBuffer()!;
      const rect = vp.viewRect;
      const pixels: Array<{ id?: string, tileId?: string, dist: number, type: Pixel.GeometryType }> = [];
      vp.readPixels(rect, Pixel.Selector.All, (buf) => {
        if (!buf)
          return;
        const stepX = Math.max(1, Math.floor(rect.width / 16));
        const stepY = Math.max(1, Math.floor(rect.height / 16));
        for (let y = 0; y < rect.height; y += stepY) {
          for (let x = 0; x < rect.width; x += stepX) {
            const p = buf.getPixel(x, y);
            pixels.push({ id: p.elementId, tileId: p.tileId, dist: p.distanceFraction, type: p.type });
          }
        }
      });
      return { bytes: new Uint8Array(img.data), pixels };
    };

    try {
      // Group all 6 candidate quads into 1 shared batch first.
      const fullCand = [...candidate];
      groupDynamicGraphics(fullCand, 0, true);
      expect(fullCand).toHaveLength(1);

      // Partial frustum: only quads 0..3 are visible (4 & 5 are culled offscreen).
      const partialCand = candidate.slice(0, 4);
      groupDynamicGraphics(partialCand, 0, true);
      expect(partialCand).toHaveLength(1);
      expect(partialCand[0]).toBe(fullCand[0]);

      // 1. Ordinary partial render: exact RGBA, elementId, tileId, and depth match ungrouped baseline.
      const baseOrd = capture(baseline.slice(0, 4));
      const candOrd = capture(partialCand);
      expect(candOrd.bytes).toEqual(baseOrd.bytes);
      expect(candOrd.pixels).toEqual(baseOrd.pixels);
      const hitIds = new Set(candOrd.pixels.filter((p) => p.id).map((p) => `${p.id}|${p.tileId}`));
      expect([...hitIds].sort()).toEqual(elemIds.slice(0, 4).map((id) => `${id}|${id}_0`).sort());

      // 2. Highlighted element inside partial group matches baseline byte-for-byte.
      vp.iModel.hilited.elements.addId(elemIds[1]);
      (vp.target as Target).invalidateHilites();
      const baseHilite = capture(baseline.slice(0, 4));
      const candHilite = capture(partialCand);
      expect(candHilite.bytes).toEqual(baseHilite.bytes);
      expect(candHilite.pixels).toEqual(baseHilite.pixels);
      expect(candHilite.bytes).not.toEqual(candOrd.bytes);
      vp.iModel.hilited.clear();
      (vp.target as Target).invalidateHilites();

      // 3. Feature appearance override (hide elemIds[0], recolor elemIds[2]) matches baseline byte-for-byte.
      const hidePair = Id64.getUint32Pair(elemIds[0]);
      const recolorPair = Id64.getUint32Pair(elemIds[2]);
      appearanceProvider = {
        getFeatureAppearance: (source, elemLo, elemHi, subcatLo, subcatHi, geomClass, modelLo, modelHi, type, elemNodeId) => {
          if (elemLo === hidePair.lower && elemHi === hidePair.upper)
            return undefined;
          const base = source.getAppearance(elemLo, elemHi, subcatLo, subcatHi, geomClass, modelLo, modelHi, type, elemNodeId);
          if (elemLo === recolorPair.lower && elemHi === recolorPair.upper)
            return base?.extendAppearance(FeatureAppearance.fromRgb(ColorDef.green));
          return base;
        },
      };
      const baseOvr = capture(baseline.slice(0, 4));
      const candOvr = capture(partialCand);
      expect(candOvr.bytes).toEqual(baseOvr.bytes);
      expect(candOvr.pixels).toEqual(baseOvr.pixels);
      expect(candOvr.pixels.some((p) => p.id === elemIds[0])).toBe(false);
      appearanceProvider = undefined;

      // 4. Mixed-detail conflict: quad 4 is selected at LOD -1 inside the view -> partial group MUST dissolve
      // so the stale LOD 0 member is not drawn alongside LOD -1, matching baseline RGBA & tileIds.
      const mixedCand = [...candidate.slice(0, 4), fineReplacement];
      groupDynamicGraphics(mixedCand, 0, true);
      expect(mixedCand.length).toBeGreaterThan(1);
      const baseMixed = capture([...baseline.slice(0, 4), fineReplacement]);
      const candMixed = capture(mixedCand);
      expect(candMixed.bytes).toEqual(baseMixed.bytes);
      expect(candMixed.pixels).toEqual(baseMixed.pixels);
      expect(candMixed.pixels.some((p) => p.id === elemIds[4] && p.tileId === `${elemIds[4]}_-1`)).toBe(true);
    } finally {
      IModelApp.viewManager.dropDecorator(dec);
      for (const g of [...baseline, ...candidate, fineReplacement])
        g[Symbol.dispose]();
    }
  });
});
