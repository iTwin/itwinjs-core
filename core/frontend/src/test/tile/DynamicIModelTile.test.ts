/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DbOpcode, Id64 } from "@itwin/core-bentley";
import { BatchType, EmptyLocalization, FeatureAppearance, FeatureAppearanceSource, Frustum, FrustumPlanes, GeometryClass } from "@itwin/core-common";
import { Range3d, Transform } from "@itwin/core-geometry";
import { IModelApp } from "../../IModelApp";
import { DynamicIModelTile } from "../../internal/tile/DynamicIModelTile";
import { RenderGraphic } from "../../render/RenderGraphic";
import { RootIModelTile, Tile, TileDrawArgs } from "../../tile/internal";

function createFakeRootParent(): RootIModelTile {
  const tree = {
    iModelTransform: Transform.createIdentity(),
    is3d: true,
    loadPriority: 0,
    batchType: BatchType.Primary,
    iModel: {},
  };
  return {
    tree,
    tileScreenSize: 512,
    updateDynamicRange: () => {},
  } as unknown as RootIModelTile;
}

function createFakeArgs(culledIds?: Set<string>): { args: TileDrawArgs, missing: Set<Tile> } {
  const missing = new Set<Tile>();
  const args = {
    location: Transform.createIdentity(),
    frustumPlanes: FrustumPlanes.createEmpty(),
    context: { missingTiles: missing },
    markUsed: () => {},
    insertMissing: (t: Tile) => missing.add(t),
    getPixelSizeInMetersAtClosestPoint: () => 0.1,
    isVolumeCulled: () => false,
    isRangeCulled: () => false,
  } as unknown as TileDrawArgs;

  if (culledIds) {
    // ElementTile.isRegionCulled checks args.frustumPlanes / clip; spy on Tile.prototype.isRegionCulled in tests when needed.
    (args as any)._culledIds = culledIds;
  }

  return { args, missing };
}

function createFakeGraphic(): RenderGraphic {
  return {
    isDisposed: false,
    collectStatistics() {},
    [Symbol.dispose]() { (this as any).isDisposed = true; },
  } as unknown as RenderGraphic;
}

function isHiddenInStatic(root: DynamicIModelTile, id: string): boolean {
  const pair = Id64.getUint32Pair(id);
  const source: FeatureAppearanceSource = {
    getAppearance: () => FeatureAppearance.defaults,
  };
  return undefined === root.appearanceProvider.getFeatureAppearance(source, pair.lower, pair.upper, 0, 0, GeometryClass.Primary, 0, 0, BatchType.Primary, 0);
}

describe("DynamicIModelTile stale retention and atomic reveal", () => {
  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  it("hides the original static elements after the deadline when all new positions are offscreen", () => {
    const changes = Array.from({ length: 16 }, (_, i) => ({
      id: `0x${(16 + i).toString(16)}`, type: DbOpcode.Update as const,
      range: Range3d.createXYZXYZ(100 + i, 0, 0, 101 + i, 1, 1),
    }));
    const root = DynamicIModelTile.create(createFakeRootParent(), changes, 10_000);
    const { args, missing } = createFakeArgs();
    const frustumPlanes = FrustumPlanes.fromFrustum(Frustum.fromRange(Range3d.createXYZXYZ(-10, -10, -10, 10, 10, 10)));
    const clock = vi.spyOn(Date, "now");
    try {
      root.selectTiles([], Object.assign(args, { frustumPlanes }));
      expect(isHiddenInStatic(root, "0x10")).toBe(true);
      const other = createFakeArgs();
      root.selectTiles([], other.args);
      expect(other.missing.size).toBe(16);
      expect(isHiddenInStatic(root, "0x10")).toBe(false);

      clock.mockReturnValue(Date.now() + 16_000);
      root.selectTiles([], args);
      expect(missing.size).toBe(0);
      expect(isHiddenInStatic(root, "0x10")).toBe(true);
    } finally {
      clock.mockRestore();
      root[Symbol.dispose]();
    }
  });

  it("defers hiding static element on first edit and reveals multi-element transactions atomically", () => {
    const parent = createFakeRootParent();
    const rangeA = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    const rangeB = Range3d.createXYZXYZ(2, 0, 0, 3, 1, 1);

    const root = DynamicIModelTile.create(parent, [
      { id: "0x10", type: DbOpcode.Update, range: rangeA },
      { id: "0x11", type: DbOpcode.Insert, range: rangeB },
    ], 10_000);

    try {
      // Static element 0x10 stays visible while replacements are pending (no flicker).
      const pendingProvider = root.appearanceProvider;
      expect(isHiddenInStatic(root, "0x10")).toBe(false);
      // Test helper hiddenElements still reports scheduled hides.
      expect(root.hiddenElements).toContain("0x10");

      const { args, missing } = createFakeArgs();
      const sel1: Tile[] = [];
      root.selectTiles(sel1, args);
      expect(sel1.length).toBe(0);
      expect(missing.size).toBe(2);

      const [tileA, tileB] = Array.from(missing);
      // Only tileA finishes loading; atomic batch must NOT pop tileA in before tileB settles.
      const graphicA = createFakeGraphic();
      tileA.setContent({ graphic: graphicA, isLeaf: true });

      const sel2: Tile[] = [];
      const { args: args2 } = createFakeArgs();
      root.selectTiles(sel2, args2);
      expect(sel2.length).toBe(0);
      expect(root.appearanceProvider).toBe(pendingProvider);
      expect(isHiddenInStatic(root, "0x10")).toBe(false);

      // Now tileB settles too -> batch commits atomically on this exact frame!
      const graphicB = createFakeGraphic();
      tileB.setContent({ graphic: graphicB, isLeaf: true });

      const sel3: Tile[] = [];
      const { args: args3 } = createFakeArgs();
      root.selectTiles(sel3, args3);
      expect(sel3).toEqual([tileA, tileB]);
      expect(root.appearanceProvider).not.toBe(pendingProvider);
      expect(isHiddenInStatic(root, "0x10")).toBe(true);
    } finally {
      root[Symbol.dispose]();
    }
  });

  it("does not promote uncommitted graphics to stale fallbacks when superseding pending elements", () => {
    const parent = createFakeRootParent();
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    const root = DynamicIModelTile.create(parent, [
      { id: "0x10", type: DbOpcode.Update, range },
      { id: "0x11", type: DbOpcode.Insert, range },
    ], 10_000);

    try {
      const pendingProvider = root.appearanceProvider;
      const r1 = createFakeArgs();
      root.selectTiles([], r1.args);
      const [tileA1, tileB] = Array.from(r1.missing);

      // Load only 0x10; 0x11 has not settled yet, so 0x10's graphic is still uncommitted and static 0x10 stays visible.
      const graphicA1 = createFakeGraphic();
      tileA1.setContent({ graphic: graphicA1, isLeaf: true });

      // Supersede 0x10 before 0x11 settles: must not promote uncommitted graphicA1 into a stale fallback.
      root.handleGeometryChanges([{ id: "0x10", type: DbOpcode.Update, range: Range3d.createXYZXYZ(1, 0, 0, 2, 1, 1) }]);
      expect((graphicA1 as any).isDisposed).toBe(true);

      const r2 = createFakeArgs();
      const sel2: Tile[] = [];
      root.selectTiles(sel2, r2.args);
      expect(sel2).toHaveLength(0);
      expect(isHiddenInStatic(root, "0x10")).toBe(false);
      expect(root.appearanceProvider).toBe(pendingProvider);
      const tileA2 = Array.from(r2.missing).find((tile) => tile !== tileB)!;
      expect(tileA2).toBeDefined();

      // Commit batch once replacement 0x10 and 0x11 both settle.
      const graphicA2 = createFakeGraphic();
      tileA2.setContent({ graphic: graphicA2, isLeaf: true });
      tileB.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      const sel3: Tile[] = [];
      root.selectTiles(sel3, createFakeArgs().args);
      expect(sel3).toEqual([tileA2, tileB]);
      expect(root.appearanceProvider).not.toBe(pendingProvider);
      expect(isHiddenInStatic(root, "0x10")).toBe(true);

      // Previously committed dynamic element 0x10 updated alongside 0x12, loaded, then updated again before 0x12 settles:
      // must keep previously committed tileA2 as stale fallback rather than promoting uncommitted tileA3.
      root.handleGeometryChanges([
        { id: "0x10", type: DbOpcode.Update, range: Range3d.createXYZXYZ(2, 0, 0, 3, 1, 1) },
        { id: "0x12", type: DbOpcode.Insert, range },
      ]);
      const r4 = createFakeArgs();
      const sel4: Tile[] = [];
      root.selectTiles(sel4, r4.args);
      expect(sel4).toEqual([tileA2, tileB]);
      const [tileA3, tileC] = Array.from(r4.missing);

      const graphicA3 = createFakeGraphic();
      tileA3.setContent({ graphic: graphicA3, isLeaf: true });

      root.handleGeometryChanges([{ id: "0x10", type: DbOpcode.Update, range: Range3d.createXYZXYZ(3, 0, 0, 4, 1, 1) }]);
      expect((graphicA3 as any).isDisposed).toBe(true);
      expect((graphicA2 as any).isDisposed).toBe(false);

      const r5 = createFakeArgs();
      const sel5: Tile[] = [];
      root.selectTiles(sel5, r5.args);
      expect(sel5).toEqual([tileA2, tileB]);
      const tileA4 = Array.from(r5.missing).find((tile) => tile !== tileC)!;
      expect(tileA4).toBeDefined();

      tileA4.setContent({ graphic: createFakeGraphic(), isLeaf: true });
      tileC.setContent({ graphic: createFakeGraphic(), isLeaf: true });
      const sel6: Tile[] = [];
      root.selectTiles(sel6, createFakeArgs().args);
      expect(sel6).toEqual([tileA4, tileB, tileC]);
      expect((graphicA2 as any).isDisposed).toBe(true);
    } finally {
      root[Symbol.dispose]();
    }
  });

  it("does not detach uncommitted graphics on mixed delete of pending elements", () => {
    const parent = createFakeRootParent();
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    const root = DynamicIModelTile.create(parent, [
      { id: "0x14", type: DbOpcode.Update, range },
      { id: "0x15", type: DbOpcode.Insert, range },
    ], 10_000);

    try {
      const r1 = createFakeArgs();
      root.selectTiles([], r1.args);
      const [tileD1, tileE] = Array.from(r1.missing);

      // Load only 0x14 while 0x15 is unsettled; static 0x14 is still visible.
      const graphicD1 = createFakeGraphic();
      tileD1.setContent({ graphic: graphicD1, isLeaf: true });

      // Mixed delete of pending 0x14 + insert of 0x16 must not detach uncommitted tileD1.
      root.handleGeometryChanges([
        { id: "0x14", type: DbOpcode.Delete },
        { id: "0x16", type: DbOpcode.Insert, range },
      ]);
      expect((graphicD1 as any).isDisposed).toBe(true);

      const r2 = createFakeArgs();
      const sel2: Tile[] = [];
      root.selectTiles(sel2, r2.args);
      expect(sel2).toHaveLength(0);
      expect(isHiddenInStatic(root, "0x14")).toBe(false);
      const tileF = Array.from(r2.missing).find((tile) => tile !== tileE)!;
      expect(tileF).toBeDefined();

      const graphicE = createFakeGraphic();
      tileE.setContent({ graphic: graphicE, isLeaf: true });
      tileF.setContent({ graphic: createFakeGraphic(), isLeaf: true });
      const sel3: Tile[] = [];
      root.selectTiles(sel3, createFakeArgs().args);
      expect(sel3).toEqual([tileE, tileF]);
      expect(isHiddenInStatic(root, "0x14")).toBe(true);

      // Mixed delete of a pending element that has a previously committed stale fallback must retain only that committed fallback.
      root.handleGeometryChanges([
        { id: "0x15", type: DbOpcode.Update, range: Range3d.createXYZXYZ(2, 0, 0, 3, 1, 1) },
        { id: "0x17", type: DbOpcode.Insert, range },
      ]);
      const r4 = createFakeArgs();
      root.selectTiles([], r4.args);
      const [tileE2, tileG] = Array.from(r4.missing);

      const graphicE2 = createFakeGraphic();
      tileE2.setContent({ graphic: graphicE2, isLeaf: true });

      root.handleGeometryChanges([
        { id: "0x15", type: DbOpcode.Delete },
        { id: "0x18", type: DbOpcode.Insert, range },
      ]);
      expect((graphicE2 as any).isDisposed).toBe(true);
      expect((graphicE as any).isDisposed).toBe(false);

      const r5 = createFakeArgs();
      const sel5: Tile[] = [];
      root.selectTiles(sel5, r5.args);
      expect(sel5).toEqual([tileF, tileE]);
      const tileH = Array.from(r5.missing).find((tile) => tile !== tileG)!;
      expect(tileH).toBeDefined();

      tileG.setContent({ graphic: createFakeGraphic(), isLeaf: true });
      tileH.setContent({ graphic: createFakeGraphic(), isLeaf: true });
      const sel6: Tile[] = [];
      root.selectTiles(sel6, createFakeArgs().args);
      expect(sel6).toEqual([tileF, tileG, tileH]);
      expect((graphicE as any).isDisposed).toBe(true);
    } finally {
      root[Symbol.dispose]();
    }
  });

  it("retains stale dynamic graphic across subsequent edits and disposes it when empty, failed, or settled", () => {
    const parent = createFakeRootParent();
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    const root = DynamicIModelTile.create(parent, [{ id: "0x20", type: DbOpcode.Insert, range }], 10_000);

    try {
      // Load initial dynamic graphic.
      const { args: a1, missing: m1 } = createFakeArgs();
      const s1: Tile[] = [];
      root.selectTiles(s1, a1);
      const initialTile = Array.from(m1)[0];
      const initialGraphic = createFakeGraphic();
      initialTile.setContent({ graphic: initialGraphic, isLeaf: true });

      const s2: Tile[] = [];
      root.selectTiles(s2, createFakeArgs().args);
      expect(s2).toEqual([initialTile]);

      // Subsequent edit: old graphic stays visible as stale fallback while replacement loads.
      root.handleGeometryChanges([{ id: "0x20", type: DbOpcode.Update, range: Range3d.createXYZXYZ(1, 0, 0, 2, 1, 1) }]);
      const { args: a3, missing: m3 } = createFakeArgs();
      const s3: Tile[] = [];
      root.selectTiles(s3, a3);
      expect(s3).toEqual([initialTile]);
      expect(m3.size).toBe(1);
      expect((initialGraphic as any).isDisposed).toBe(false);

      // Replacement loads with empty geometry (no graphic) -> stale graphic must be disposed (no ghost!).
      const replacementTile = Array.from(m3)[0];
      replacementTile.setContent({ isLeaf: true });

      const s4: Tile[] = [];
      root.selectTiles(s4, createFakeArgs().args);
      expect(s4.length).toBe(0);
      expect((initialGraphic as any).isDisposed).toBe(true);

      // A failed (not-found) replacement settles a pending batch and hides the original static element.
      root.handleGeometryChanges([{ id: "0x21", type: DbOpcode.Update, range }]);
      const pendingProvider = root.appearanceProvider;
      expect(isHiddenInStatic(root, "0x21")).toBe(false);
      const { args: a5, missing: m5 } = createFakeArgs();
      root.selectTiles([], a5);
      expect(m5.size).toBe(1);
      Array.from(m5)[0].setNotFound();

      const s6: Tile[] = [];
      root.selectTiles(s6, createFakeArgs().args);
      expect(s6).toHaveLength(0);
      expect(root.appearanceProvider).not.toBe(pendingProvider);
      expect(isHiddenInStatic(root, "0x21")).toBe(true);
    } finally {
      root[Symbol.dispose]();
    }
  });

  it("retains deleted element graphic during mixed delete+insert transaction and deletes immediately on pure delete", () => {
    const parent = createFakeRootParent();
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    const root = DynamicIModelTile.create(parent, [{ id: "0x30", type: DbOpcode.Insert, range }], 10_000);

    try {
      const { args: a1, missing: m1 } = createFakeArgs();
      root.selectTiles([], a1);
      const oldTile = Array.from(m1)[0];
      const oldGraphic = createFakeGraphic();
      oldTile.setContent({ graphic: oldGraphic, isLeaf: true });
      root.selectTiles([], createFakeArgs().args);

      // Mixed Delete(0x30) + Insert(0x31): oldTile stays drawn until 0x31 settles.
      root.handleGeometryChanges([
        { id: "0x30", type: DbOpcode.Delete },
        { id: "0x31", type: DbOpcode.Insert, range },
      ]);

      const { args: a2, missing: m2 } = createFakeArgs();
      const s2: Tile[] = [];
      root.selectTiles(s2, a2);
      expect(s2).toEqual([oldTile]);
      expect(m2.size).toBe(1);

      const newTile = Array.from(m2)[0];
      newTile.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      const s3: Tile[] = [];
      root.selectTiles(s3, createFakeArgs().args);
      expect(s3).toEqual([newTile]);
      expect((oldGraphic as any).isDisposed).toBe(true);

      // Pure delete disposes immediately.
      root.handleGeometryChanges([{ id: "0x31", type: DbOpcode.Delete }]);
      expect(isHiddenInStatic(root, "0x31")).toBe(true);
      const s4: Tile[] = [];
      root.selectTiles(s4, createFakeArgs().args);
      expect(s4.length).toBe(0);
    } finally {
      root[Symbol.dispose]();
    }
  });

  it("does not allow frustum-culled elements to block visible batch commit", () => {
    const parent = createFakeRootParent();
    const root = DynamicIModelTile.create(parent, [
      { id: "0x40", type: DbOpcode.Insert, range: Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1) },
      { id: "0x41", type: DbOpcode.Insert, range: Range3d.createXYZXYZ(1000, 1000, 0, 1001, 1001, 1) },
    ], 10_000);

    const cullSpy = vi.spyOn(Tile.prototype as any, "isRegionCulled").mockImplementation(function (this: Tile) {
      return this.contentId === "0x41";
    });
    try {
      const { args: a1, missing: m1 } = createFakeArgs();
      root.selectTiles([], a1);
      // Only visible element 0x40 was requested; 0x41 was culled.
      expect(m1.size).toBe(1);
      const visTile = Array.from(m1)[0];
      visTile.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      const s2: Tile[] = [];
      root.selectTiles(s2, createFakeArgs().args);
      expect(s2).toEqual([visTile]);
    } finally {
      cullSpy.mockRestore();
      root[Symbol.dispose]();
    }
  });
});
