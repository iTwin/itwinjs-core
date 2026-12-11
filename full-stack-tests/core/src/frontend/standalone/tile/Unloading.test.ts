/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "vitest";
import { BeDuration, BeTimePoint } from "@itwin/core-bentley";
import {
  DisclosedTileTreeSet, IModelApp, IModelConnection, Tile, TileLoadStatus, TileTree, TileUsageMarker, Viewport,
} from "@itwin/core-frontend";
import { TestUtility } from "../../TestUtility";
import { createOnScreenTestViewport, testOnScreenViewport, TestViewport, testViewports } from "../../TestViewport";
import { TestSnapshotConnection } from "../../TestSnapshotConnection";
import { IModelTileTree } from "@itwin/core-frontend/lib/cjs/internal/tile/IModelTileTree";

describe("Tile unloading", async () => {
  let imodel: IModelConnection;
  // Tile loading advances once per render-loop tick, and the on-screen viewports render a full frame every tick. Under
  // software rendering (headless Chrome, Linux CI) frame cost scales with viewport area, so keep these viewports small.
  // They must stay large enough for the tile trees to refine below the root: the depth checks below fail at about
  // 800 pixels wide (812x408 fails, 927x466 passes).
  const vpWidth = 1280; // 720p: about half the pixels of the original 1854x931 viewports.
  const vpHeight = 720;
  const expirationSeconds = 0.1;
  const waitSeconds = 4 * expirationSeconds;
  const tileOpts = {
    ignoreMinimumExpirationTimes: true,
    tileExpirationTime: expirationSeconds,
    realityTileExpirationTime: expirationSeconds,
    tileTreeExpirationTime: expirationSeconds,
    disableMagnification: true,
    useProjectExtents: false,
    useLargerTiles: false,
  };

  beforeAll(async () => {
    await TestUtility.startFrontend({ tileAdmin: tileOpts });
    imodel = await TestSnapshotConnection.openFile("CompatibilityTestSeed.bim"); // relative path resolved by BackendTestAssetResolver
  });

  afterAll(async () => {
    if (imodel)
      await imodel.close();

    await TestUtility.shutdownFrontend();
  });

  function getTileTree(vp: Viewport): TileTree {
    const trees = new DisclosedTileTreeSet();
    vp.discloseTileTrees(trees);
    expect(trees.size).toBe(1);
    let tree: TileTree | undefined;
    for (const t of trees)
      tree = t;

    return tree!;
  }

  async function waitForExpiration(vp: TestViewport): Promise<void> {
    const expiration = BeDuration.fromSeconds(waitSeconds);
    await expiration.wait();
    await vp.drawFrame(); // needed for off-screen viewports which don't participate in render loop
  }

  it("should mark usage", async () => {
    using vp1 = await createOnScreenTestViewport("0x41", imodel, 100, 100);
    using vp2 = await createOnScreenTestViewport("0x41", imodel, 100, 100);

    const now = BeTimePoint.now();
    const later = now.plus(BeDuration.fromSeconds(10));

    const marker = new TileUsageMarker();
    const admin = IModelApp.tileAdmin;
    expect(admin.isTileInUse(marker)).toBe(false);
    expect(marker.isExpired(now)).toBe(false);
    expect(marker.isExpired(later)).toBe(true);

    marker.mark(vp1, now);
    expect(admin.isTileInUse(marker)).toBe(true);
    expect(marker.isExpired(now)).toBe(false);
    expect(marker.isExpired(later)).toBe(false);

    admin.clearUsageForUser(vp1);
    expect(admin.isTileInUse(marker)).toBe(false);
    expect(marker.isExpired(now)).toBe(false);
    expect(marker.isExpired(later)).toBe(true);

    marker.mark(vp1, now);
    marker.mark(vp2, now);
    expect(admin.isTileInUse(marker)).toBe(true);
    expect(marker.isExpired(now)).toBe(false);
    expect(marker.isExpired(later)).toBe(false);

    admin.clearUsageForUser(vp1);
    expect(admin.isTileInUse(marker)).toBe(true);
    expect(marker.isExpired(now)).toBe(false);
    expect(marker.isExpired(later)).toBe(false);

    admin.clearUsageForUser(vp2);
    expect(admin.isTileInUse(marker)).toBe(false);
    expect(marker.isExpired(now)).toBe(false);
    expect(marker.isExpired(later)).toBe(true);
  });

  it("should not dispose of displayed tiles", async () => {
    await testViewports("0x41", imodel, vpWidth, vpHeight, async (vp) => {
      await vp.waitForAllTilesToRender();

      const tree = getTileTree(vp) as IModelTileTree;
      tree.debugMaxDepth = 1;
      expect(tree.isDisposed).toBe(false);

      vp.invalidateScene();
      await vp.waitForAllTilesToRender();

      const expectLoadedChildren = () => {
        let children = tree.rootTile.children!;
        expect(children, "tile tree did not refine; is the viewport (vpWidth x vpHeight) too small?").not.toBeUndefined();
        expect(children.length).toBe(1);

        children = children[0].children!;
        expect(children, "tile tree did not refine; is the viewport (vpWidth x vpHeight) too small?").not.toBeUndefined();
        expect(children.length).toBe(8);
        for (const child of children)
          expect(child.loadStatus).toBe(TileLoadStatus.Ready);

        expect(tree.rootTile.usageMarker.isExpired(BeTimePoint.now())).toBe(false);
      };

      expectLoadedChildren();

      await waitForExpiration(vp);

      expect(tree.isDisposed).toBe(false);
      expectLoadedChildren();
    });
  });

  it("should not dispose of displayed tile trees", async () => {
    await testViewports("0x41", imodel, vpWidth, vpHeight, async (vp) => {
      await vp.waitForAllTilesToRender();

      const tree = getTileTree(vp);
      expect(tree.isDisposed).toBe(false);

      await waitForExpiration(vp);

      expect(tree.isDisposed).toBe(false);
    });
  });

  it("should dispose of undisplayed tile trees", async () => {
    await testViewports("0x41", imodel, vpWidth, vpHeight, async (vp) => {
      await vp.waitForAllTilesToRender();

      const tree = getTileTree(vp);
      expect(tree.isDisposed).toBe(false);

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      vp.changeViewedModels([]);

      await waitForExpiration(vp);

      expect(tree.isDisposed).toBe(true);
    });
  });

  it("should not dispose of tile trees displayed in second viewport", async () => {
    await testViewports("0x41", imodel, vpWidth, vpHeight, async (vp1: TestViewport) => {
      // vp1 loads+renders all tiles, then sits idle.
      await vp1.waitForAllTilesToRender();
      const tree = getTileTree(vp1);
      expect(tree.isDisposed).toBe(false);

      // vp2 renders continuously.
      await testOnScreenViewport("0x41", imodel, vpWidth, vpHeight, async (vp2) => {
        await vp2.waitForAllTilesToRender();

        // eslint-disable-next-line @typescript-eslint/no-deprecated
        vp2.changeViewedModels([]);

        await waitForExpiration(vp2);

        // vp2 no longers views this tile tree, but vp1 still does.
        expect(tree.isDisposed).toBe(false);
        expect(tree.rootTile.usageMarker.isExpired(BeTimePoint.now())).toBe(false);
      });
    });
  });

  it("should not dispose of tiles displayed in second viewport", async () => {
    await testViewports("0x41", imodel, vpWidth, vpHeight, async (vp1: TestViewport) => {
      // vp1 loads+renders all tiles, then sits idle.
      await vp1.waitForAllTilesToRender();
      const tree = getTileTree(vp1) as IModelTileTree;
      tree.debugMaxDepth = 1;

      // After changing max depth we must re-select tiles...
      vp1.invalidateScene();
      await vp1.waitForAllTilesToRender();

      // vp2 renders continuously, selecting tiles each frame.
      await testOnScreenViewport("0x41", imodel, vpWidth, vpHeight, async (vp2) => {
        vp2.onRender.addListener((_) => vp2.invalidateScene());
        await vp2.waitForAllTilesToRender();

        const expectLoadedChildren = () => {
          let children = tree.rootTile.children!;
          expect(children).not.toBeUndefined();
          expect(children.length).toBe(1);

          children = children[0].children!;
          expect(children, "tile tree did not refine; is the viewport (vpWidth x vpHeight) too small?").not.toBeUndefined();
          expect(children.length).toBe(8);
          for (const child of children)
            expect(child.loadStatus).toBe(TileLoadStatus.Ready);

          expect(tree.rootTile.usageMarker.isExpired(BeTimePoint.now())).toBe(false);
        };

        expectLoadedChildren();

        vp2.scroll({ x: -9999, y: -9999 }, { animateFrustumChange: false });

        await waitForExpiration(vp2);

        expectLoadedChildren();
      });
    });
  });

  function collectLoadedParents(tiles: Tile[]): Set<Tile> {
    const parents = new Set<Tile>();
    for (const tile of tiles) {
      let parent = tile.parent;
      while (parent) {
        if (parents.has(parent))
          break;

        if (parent.hasGraphics)
          parents.add(parent);

        parent = parent.parent;
      }
    }

    return parents;
  }

  function getSelectedTiles(vp: Viewport): Tile[] {
    const tiles = IModelApp.tileAdmin.getTilesForUser(vp)!;
    expect(tiles).not.toBeUndefined();
    return Array.from(tiles.selected);
  }

  it("should not reload parent tile's content if children are selectable", async () => {
    await testOnScreenViewport("0x41", imodel, vpWidth, vpHeight, async (vp) => {
      await vp.waitForAllTilesToRender();

      const selectedTiles = getSelectedTiles(vp);
      expect(selectedTiles.length).toBeGreaterThan(0);

      // Unload content for all parents.
      const parents = collectLoadedParents(selectedTiles);
      expect(parents.size, "tile tree did not refine; is the viewport (vpWidth x vpHeight) too small?").toBeGreaterThan(0);
      for (const parent of parents) {
        expect(parent.isReady).toBe(true);
        parent.disposeContents();
        expect(parent.isReady).toBe(false);
        expect(parent.hasGraphics).toBe(false);
      }

      // Recreate the scene.
      vp.invalidateScene();
      await vp.waitForAllTilesToRender();

      // Confirm we selected same tiles without reloading parent tiles' content.
      const reselectedTiles = getSelectedTiles(vp);
      expect(reselectedTiles.length).toBe(selectedTiles.length);
      for (let i = 0; i < reselectedTiles.length; i++)
        expect(reselectedTiles[i].contentId).toBe(selectedTiles[i].contentId);

      for (const parent of parents) {
        expect(parent.hasGraphics).toBe(false);
        expect(parent.isReady).toBe(false);
      }
    });
  });
});
