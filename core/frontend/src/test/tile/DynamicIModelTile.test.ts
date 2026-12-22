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
      const fallback = createFakeArgs();
      root.selectReadyTiles(sel2, fallback.args);
      expect(sel2).toHaveLength(0);
      expect(fallback.missing.size).toBe(0);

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

  it("retains stale dynamic graphic across subsequent edits and disposes it when empty or settled", () => {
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
    } finally {
      root[Symbol.dispose]();
    }
  });

  it("keeps the live children sorted across bulk deletes and reinsertion of the same id", () => {
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    const insert = (id: string) => ({ id, type: DbOpcode.Insert as const, range });
    const root = DynamicIModelTile.create(createFakeRootParent(), ["0x3", "0x1", "0x2"].map(insert), 10_000);
    try {
      const children = root.children!;
      expect(root.dynamicElements).toEqual(["0x1", "0x2", "0x3"]);
      const [first, second] = children;
      root.handleGeometryChanges([
        { id: "0x1", type: DbOpcode.Delete },
        { id: "0x3", type: DbOpcode.Delete },
        insert("0x4"), insert("0x1"),
      ]);
      expect(root.children).toBe(children);
      expect(root.dynamicElements).toEqual(["0x1", "0x2", "0x4"]);
      expect(children[0]).not.toBe(first);
      expect(children[1]).toBe(second);
      root.handleGeometryChanges(root.dynamicElements.map((id) => ({ id, type: DbOpcode.Delete as const })));
      expect(children).toHaveLength(0);
      expect(root.range.isNull).toBe(true);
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

  it("re-evaluates only changed elements on stationary-camera edits and invalidates on view changes or LRU eviction", () => {
    const parent = createFakeRootParent();
    const count = 64;
    const changes = Array.from({ length: count }, (_, i) => ({
      id: `0x${(0x100 + i).toString(16)}`,
      type: DbOpcode.Insert as const,
      range: Range3d.createXYZXYZ(i * 2, 0, 0, i * 2 + 1, 1, 1),
    }));
    const root = DynamicIModelTile.create(parent, changes, 10_000);

    const makeViewport = () => ({
      onDisposed: { addOnce: () => () => {} },
    });
    const makeViewingSpace = () => ({ worldToViewMap: {} });
    const makeCachedArgs = (vp: any, viewingSpace: any, pixelSpy: ReturnType<typeof vi.fn>, opts?: { location?: Transform; lodScale?: number }) => {
      const missing = new Set<Tile>();
      const lodScale = opts?.lodScale ?? 1;
      const args = {
        location: opts?.location ?? Transform.createIdentity(),
        viewingSpace,
        worldToViewMap: viewingSpace.worldToViewMap,
        frustumPlanes: FrustumPlanes.createEmpty(),
        context: {
          viewport: vp,
          missingTiles: missing,
          adjustPixelSizeForLOD: (px: number) => px * lodScale,
        },
        markUsed: () => {},
        insertMissing: (t: Tile) => missing.add(t),
        getPixelSizeInMetersAtClosestPoint: pixelSpy,
      } as unknown as TileDrawArgs;
      return { args, missing };
    };

    try {
      const vpA = makeViewport();
      const vsA1 = makeViewingSpace();
      const spyA = vi.fn(() => 0.1);

      // Initial selection evaluates all 64 elements.
      const r1 = makeCachedArgs(vpA, vsA1, spyA);
      const s1: Tile[] = [];
      root.selectTiles(s1, r1.args);
      expect(spyA).toHaveBeenCalledTimes(count);
      expect(r1.missing.size).toBe(count);

      for (const t of r1.missing)
        t.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      // Commit frame: re-evaluates unsettled/committed elements (64 once for unsettled + 64 once on commit, NOT unchanged elements after commit).
      spyA.mockClear();
      const r2 = makeCachedArgs(vpA, vsA1, spyA);
      const s2: Tile[] = [];
      root.selectTiles(s2, r2.args);
      expect(s2.length).toBe(count);
      expect(root.hasPendingSelection).toBe(false);

      // Unchanged stationary frame: 0 element evaluations!
      spyA.mockClear();
      const r3 = makeCachedArgs(vpA, vsA1, spyA);
      const s3: Tile[] = [];
      root.selectTiles(s3, r3.args);
      expect(spyA).toHaveBeenCalledTimes(0);
      expect(s3.length).toBe(count);

      // Edit 1 element in the 64-element scene.
      root.handleGeometryChanges([{
        id: "0x105",
        type: DbOpcode.Update,
        range: Range3d.createXYZXYZ(10.5, 0, 0, 11.5, 1, 1),
      }]);

      // Loading frame: only the 1 edited element is re-evaluated!
      spyA.mockClear();
      const r4 = makeCachedArgs(vpA, vsA1, spyA);
      const s4: Tile[] = [];
      root.selectTiles(s4, r4.args);
      expect(spyA).toHaveBeenCalledTimes(1);
      expect(r4.missing.size).toBe(1);
      expect(s4.length).toBe(count); // Stale graphic retained for 0x105.

      const replacement = Array.from(r4.missing)[0];
      replacement.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      // Commit frame: only the 1 edited element is re-evaluated (once to settle, once to reveal)!
      spyA.mockClear();
      const r5 = makeCachedArgs(vpA, vsA1, spyA);
      const s5: Tile[] = [];
      root.selectTiles(s5, r5.args);
      expect(spyA).toHaveBeenCalledTimes(2);
      expect(s5.length).toBe(count);
      expect(s5).toContain(replacement);
      expect(root.hasPendingSelection).toBe(false);

      // Second viewport with its own ViewingSpace sees the fresh replacement and stays independent.
      const vpB = makeViewport();
      const vsB = makeViewingSpace();
      const spyB = vi.fn(() => 0.1);
      const rB = makeCachedArgs(vpB, vsB, spyB);
      const sB: Tile[] = [];
      root.selectTiles(sB, rB.args);
      expect(sB).toContain(replacement);
      expect(sB.length).toBe(count);

      // External LRU eviction of one tile's contents is detected and re-requested automatically.
      replacement.disposeContents();
      spyA.mockClear();
      const r6 = makeCachedArgs(vpA, vsA1, spyA);
      const s6: Tile[] = [];
      root.selectTiles(s6, r6.args);
      expect(spyA).toHaveBeenCalledTimes(1);
      expect(r6.missing.has(replacement)).toBe(true);
      replacement.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      // Camera movement (new ViewingSpace) invalidates cache and re-evaluates all 64 elements.
      const vsA2 = makeViewingSpace();
      spyA.mockClear();
      const r7 = makeCachedArgs(vpA, vsA2, spyA);
      const s7: Tile[] = [root]; // Other branches can already have emitted tiles.
      root.selectTiles(s7, r7.args);
      expect(spyA).toHaveBeenCalledTimes(count);
      expect(s7.length).toBe(count + 1);
      const ordered = s7.slice(1);
      s7.length = 0;
      root.selectTiles(s7, r7.args);
      expect(s7.map((tile) => tile.contentId)).toEqual(ordered.map((tile) => tile.contentId));
      expect(spyA).toHaveBeenCalledTimes(count);

      // Eviction while reusing the flat selection must neither skip nor duplicate its neighbors.
      replacement.disposeContents();
      const afterEviction: Tile[] = [];
      root.selectTiles(afterEviction, r7.args);
      expect(afterEviction.map((tile) => tile.contentId)).toEqual(ordered.filter((tile) => tile !== replacement).map((tile) => tile.contentId));
      expect(r7.missing.has(replacement)).toBe(true);
      expect(spyA).toHaveBeenCalledTimes(count + 1);
      replacement.setContent({ graphic: createFakeGraphic(), isLeaf: true });

      // Deleting a selected element must update both caches without reselecting its siblings.
      root.handleGeometryChanges([{ id: "0x105", type: DbOpcode.Delete }]);
      for (const args of [r7.args, rB.args]) {
        const remaining: Tile[] = [];
        root.selectTiles(remaining, args);
        expect(remaining).toHaveLength(count - 1);
        expect(remaining).not.toContain(replacement);
      }
      expect(spyA).toHaveBeenCalledTimes(count + 1);
      expect(spyB).toHaveBeenCalledTimes(count);
    } finally {
      root[Symbol.dispose]();
    }
  });
});
