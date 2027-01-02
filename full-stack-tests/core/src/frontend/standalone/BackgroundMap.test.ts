/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import {
  BackgroundMapProps, BackgroundMapProviderName, BackgroundMapSettings, BackgroundMapType, GlobeMode, PersistentBackgroundMapProps,
  TerrainHeightOriginMode,
} from "@itwin/core-common";
import { IModelConnection } from "@itwin/core-frontend";
import { TestUtility } from "../TestUtility";
import { testOnScreenViewport, TestViewport } from "../TestViewport";
import { TestSnapshotConnection } from "../TestSnapshotConnection";

describe("Background map", () => {
  let imodel: IModelConnection;

  beforeAll(async () => {
    await TestUtility.startFrontend({
      ...TestUtility.iModelAppOptions,
      renderSys: {
        // Test wants to read the color of exactly one pixel, specified in CSS pixels. Ignore device pixel ratio.
        dpiAwareViewports: false,
      },
    });

    imodel = await TestSnapshotConnection.openFile("mirukuru.ibim");
  });

  afterAll(async () => {
    if (imodel)
      await imodel.close();

    await TestUtility.shutdownFrontend();
  });

  it("produces a different tile tree when background map settings change", async () => {
    async function isSameTileTree(vp: TestViewport, props: BackgroundMapProps | PersistentBackgroundMapProps): Promise<boolean> {
      expect(vp.viewFlags.backgroundMap).toBe(true);
      await vp.waitForAllTilesToRender();
      const prevTree = vp.backgroundMap!.treeOwner.tileTree!;
      expect(prevTree).not.toBeUndefined();

      vp.changeBackgroundMapProps(props as BackgroundMapProps);
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      if (props.providerName || props.providerData) {
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        vp.displayStyle.changeBackgroundMapProvider({ name: props.providerName as BackgroundMapProviderName, type: props.providerData?.mapType });
      }

      await vp.waitForAllTilesToRender();
      const newTree = vp.backgroundMap!.treeOwner.tileTree!;
      expect(newTree).not.toBeUndefined();

      return newTree === prevTree;
    }

    type Test = [BackgroundMapProps | PersistentBackgroundMapProps, boolean]; // true if expect same tile tree after changing background map props
    const tests: Test[] = [
      [{}, true],
      [BackgroundMapSettings.fromJSON().toJSON(), true],
      [{ useDepthBuffer: true }, false],
      [{ groundBias: 100 }, false],
      [{ groundBias: 0 }, false],
      [{ transparency: 0.5 }, false],
      /* eslint-disable @typescript-eslint/no-deprecated -- testing legacy PersistentBackgroundMapProps tile-tree invariance */
      [{ providerName: "NotAValidProvider" }, true],

      // The same tile tree can draw different types of imagery from different providers.
      [{ providerName: "MapBoxProvider" }, true],
      [{ providerData: { mapType: BackgroundMapType.Street } }, true],
      /* eslint-enable @typescript-eslint/no-deprecated */
      [{ globeMode: GlobeMode.Plane }, false],

      // Terrain-specific settings don't affect tile tree if terrain is disabled.
      [{ terrainSettings: { exaggeration: 42 } }, true],
      [{ terrainSettings: { heightOrigin: 21 } }, true],
      [{ terrainSettings: { heightOriginMode: TerrainHeightOriginMode.Ground } }, true],

      // Terrain enabled.
      /* ###TODO ApproximateTerrainHeights.json supplied by core-frontend is not found...
      [ { applyTerrain: true }, false ],
      [ { applyTerrain: true, terrainSettings: { exaggeration: 0 } }, false ],
      [ { applyTerrain: true, terrainSettings: { heightOrigin: 0 } }, false ],
      [ { applyTerrain: true, terrainSettings: { heightOriginMode: TerrainHeightOriginMode.Geodetic } }, false ],

      // Settings specific to flat map don't affect tile tree if terrain is enabled.
      [ { applyTerrain: true, groundBias: 42 }, true ],
      [ { applyTerrain: true, useDepthBuffer: false }, true ],
      */
    ];

    await testOnScreenViewport("0x24", imodel, 100, 100, async (vp) => {
      vp.viewFlags = vp.viewFlags.with("backgroundMap", true);

      for (const test of tests) {
        expect(await isSameTileTree(vp, test[0])).toBe(test[1]);
        expect(await isSameTileTree(vp, test[0])).toBe(true);
      }
    });
  });
});
