/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { ColorDef, FeatureAppearance, MonochromeMode, RenderMode } from "@itwin/core-common";
import { FeatureSymbology, IModelConnection, Viewport } from "@itwin/core-frontend";
import { TestUtility } from "../TestUtility";
import { Color, testOnScreenViewport } from "../TestViewport";
import { TestSnapshotConnection } from "../TestSnapshotConnection";

describe("Monochrome", async () => {
  let imodel: IModelConnection;

  beforeAll(async () => {
    await TestUtility.startFrontend();
    imodel = await TestSnapshotConnection.openFile("mirukuru.ibim");
  });

  afterAll(async () => {
    await imodel?.close();
    await TestUtility.shutdownFrontend();
  });

  it("should always apply to surfaces and to edges only in wireframe", async () => {
    await testOnScreenViewport("0x24", imodel, 100, 100, async (vp) => {
      let vf = vp.viewFlags.copy({
        acsTriad: false,
        visibleEdges: true,
        hiddenEdges: false,
        lighting: false,
        monochrome: true,
      });

      vp.displayStyle.settings.monochromeColor = ColorDef.red;
      vp.displayStyle.settings.monochromeMode = MonochromeMode.Flat;
      vp.displayStyle.backgroundColor = ColorDef.blue;

      const edgeColor = Color.fromColorDef(ColorDef.black); // the view's display style overrides edge color.
      const monoColor = Color.fromColorDef(ColorDef.red);
      const bgColor = Color.fromColorDef(ColorDef.blue);

      for (const renderMode of [RenderMode.Wireframe, RenderMode.HiddenLine, RenderMode.SolidFill, RenderMode.SmoothShade]) {
        vf = vf.withRenderMode(renderMode);
        vp.viewFlags = vf;

        await vp.waitForAllTilesToRender();

        const isWireframe = RenderMode.Wireframe === renderMode;
        const colors = vp.readUniqueColors();
        expect(colors.length).toBe(isWireframe ? 2 : 3);
        expect(colors.contains(bgColor)).toBe(true);
        expect(colors.contains(monoColor)).toBe(true);
        expect(colors.contains(edgeColor)).toBe(!isWireframe);
      }
    });
  });

  it("should scale with surface color in scaled mode", async () => {
    await testOnScreenViewport("0x24", imodel, 100, 100, async (vp) => {
      const vf = vp.viewFlags.copy({
        renderMode: RenderMode.SmoothShade,
        acsTriad: false,
        visibleEdges: false,
        lighting: false,
        monochrome: true,
      });
      vp.displayStyle.settings.monochromeColor = ColorDef.red;
      vp.displayStyle.settings.backgroundColor = ColorDef.blue;

      vp.viewFlags = vf;

      // Draw white surface on blue background. 100% intensity = 100% monochrome color.
      await vp.waitForAllTilesToRender();
      let colors = vp.readUniqueColors();
      expect(colors.length).toBe(2);
      expect(colors.contains(Color.fromColorDef(ColorDef.red))).toBe(true);
      expect(colors.contains(Color.fromColorDef(ColorDef.blue))).toBe(true);

      class ColorOverride {
        constructor(public color: ColorDef) { }
        public addFeatureOverrides(ovrs: FeatureSymbology.Overrides, _vp: Viewport): void {
          ovrs.setDefaultOverrides(FeatureAppearance.fromRgb(this.color));
        }
      }

      // Draw surface as black. 0% intensity = 0% monochrome color.
      const provider = new ColorOverride(ColorDef.black);
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      vp.addFeatureOverrideProvider(provider);
      await vp.waitForAllTilesToRender();
      colors = vp.readUniqueColors();
      expect(colors.length).toBe(2);
      expect(colors.contains(Color.fromColorDef(ColorDef.blue))).toBe(true);
      expect(colors.contains(Color.fromColorDef(ColorDef.black))).toBe(true);

      // Draw surface as grey. 50% intensity = 50% monochrome color.
      provider.color = ColorDef.from(0x7f, 0x7f, 0x7f);
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      vp.setFeatureOverrideProviderChanged();
      await vp.waitForAllTilesToRender();
      colors = vp.readUniqueColors();
      expect(colors.length).toBe(2);
      for (const color of colors) {
        if (!color.equalsColorDef(ColorDef.blue)) {
          expect(color.r).toBeGreaterThanOrEqual(0x79);
          expect(color.r).most(0x85);
          expect(color.g).toBe(0);
          expect(color.b).toBe(0);
        }
      }
    });
  });
});
