/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BeDuration, BeTimePoint } from "@itwin/core-bentley";
import { EmptyLocalization } from "@itwin/core-common";
import { Range3d } from "@itwin/core-geometry";
import { IModelApp } from "../../IModelApp";
import { IModelConnection } from "../../IModelConnection";
import { getPreviousTileTree, invalidateTileTreeOwner, retirePreviousTileTree, Tiles } from "../../Tiles";
import { TileTree, TileTreeLoadStatus, TileTreeSupplier } from "../../tile/internal";

function createFakeTree(id: string): TileTree & { disposed: boolean } {
  const tree = {
    id,
    disposed: false,
    get isDisposed() { return this.disposed; },
    lastSelectedTime: BeTimePoint.now(),
    rootTile: { contentRange: Range3d.createXYZXYZ(0, 0, 0, 10, 10, 10) },
    [Symbol.dispose]() { this.disposed = true; },
  };
  return tree as unknown as TileTree & { disposed: boolean };
}

function createFakeIModel(): IModelConnection {
  return {
    onEcefLocationChanged: { addListener: () => () => {} },
    onProjectExtentsChanged: { addListener: () => () => {} },
    isBriefcaseConnection: () => false,
  } as unknown as IModelConnection;
}

describe("Soft static TileTree invalidation (#721)", () => {
  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  it("retains previous TileTree across invalidation until explicitly retired", async () => {
    const iModel = createFakeIModel();
    const tiles = new Tiles(iModel);
    const tree1 = createFakeTree("v1");
    const tree2 = createFakeTree("v2");
    let call = 0;
    const supplier: TileTreeSupplier = {
      compareTileTreeIds: (a, b) => (a === b ? 0 : a < b ? -1 : 1),
      createTileTree: async () => (++call === 1 ? tree1 : tree2),
    };

    const owner = tiles.getTileTreeOwner("model-1", supplier);
    expect(await owner.loadTree()).toBe(tree1);
    expect(getPreviousTileTree(owner)).toBeUndefined();

    // Soft-invalidate retains tree1 as fallback and resets status to NotLoaded.
    invalidateTileTreeOwner(owner);
    expect(owner.tileTree).toBeUndefined();
    expect(owner.loadStatus).toBe(TileTreeLoadStatus.NotLoaded);
    expect(getPreviousTileTree(owner)).toBe(tree1);
    expect(tree1.disposed).toBe(false);

    // Loading v2 installs tree2 while keeping tree1 until replacement static tiles are ready.
    expect(await owner.loadTree()).toBe(tree2);
    expect(owner.tileTree).toBe(tree2);
    expect(getPreviousTileTree(owner)).toBe(tree1);
    expect(tree1.disposed).toBe(false);

    // Retiring disposes tree1 and keeps tree2 live.
    retirePreviousTileTree(owner);
    expect(getPreviousTileTree(owner)).toBeUndefined();
    expect(tree1.disposed).toBe(true);
    expect(tree2.disposed).toBe(false);

    tiles[Symbol.dispose]();
    expect(tree2.disposed).toBe(true);
  });

  it("discards stale in-flight load results when invalidated mid-load and purges expired fallbacks", async () => {
    const iModel = createFakeIModel();
    const tiles = new Tiles(iModel);
    const tree1 = createFakeTree("v1");
    const staleTree = createFakeTree("stale-v2");
    const freshTree = createFakeTree("fresh-v3");
    let resolveStale!: (t: TileTree) => void;
    let call = 0;

    const supplier: TileTreeSupplier = {
      compareTileTreeIds: (a, b) => (a === b ? 0 : a < b ? -1 : 1),
      createTileTree: async () => {
        ++call;
        if (call === 1)
          return tree1;
        if (call === 2)
          return new Promise<TileTree>((r) => { resolveStale = r; });
        return freshTree;
      },
    };

    const owner = tiles.getTileTreeOwner("model-2", supplier);
    await owner.loadTree();

    invalidateTileTreeOwner(owner);
    const load2 = owner.loadTree();

    // Second invalidation arrives before load2 resolves.
    invalidateTileTreeOwner(owner);
    resolveStale(staleTree);
    await load2;

    // Stale tree from load2 must be disposed and never installed.
    expect(staleTree.disposed).toBe(true);
    expect(owner.tileTree).toBeUndefined();
    expect(getPreviousTileTree(owner)).toBe(tree1);

    // Load v3 succeeds.
    expect(await owner.loadTree()).toBe(freshTree);

    // Purge respects exclude set and cleans up expired fallback when not excluded.
    const future = BeTimePoint.fromNow(BeDuration.fromSeconds(60));
    tiles.purge(future, new Set([tree1, freshTree]));
    expect(tree1.disposed).toBe(false);

    tiles.purge(future, new Set([freshTree]));
    expect(tree1.disposed).toBe(true);
    expect(getPreviousTileTree(owner)).toBeUndefined();
    expect(freshTree.disposed).toBe(false);

    tiles[Symbol.dispose]();
    expect(freshTree.disposed).toBe(true);
  });
});
