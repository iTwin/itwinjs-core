/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ColorDef, GraphicParams, ImageBuffer, ImageBufferFormat, RenderMode, RenderTexture, TextureMapping } from "@itwin/core-common";
import {
  DecorateContext, Decorations, DecorationsCache, Decorator, DepthBias, DepthBiasProvider, GraphicBranch, GraphicType, IModelApp, IModelConnection,
  OffScreenViewport, Pixel, RenderInstancesParamsBuilder, ScreenViewport, SpatialViewState, Viewport, ViewRect,
} from "@itwin/core-frontend";
import { Angle, Box, Point3d, Range3d, Transform, Vector3d } from "@itwin/core-geometry";
import {
  AnalyticalContourRing, curvedHillElevation, generateCurvedHillContours, generateRoadwayMarkings, RoadwayMarkings,
} from "../../common/DepthBiasGeometry";
import { DepthBiasSnapshotInfo, TestRpcInterface } from "../../common/RpcInterfaces";
import { TestSnapshotConnection } from "../TestSnapshotConnection";
import { TestUtility } from "../TestUtility";

/** OffScreenViewport subclass that invokes registered decorators (OffScreenViewport's base addDecorations is a no-op). */
class DecoratedOffScreenViewport extends OffScreenViewport {
  public readonly decorators: Decorator[] = [];

  protected override addDecorations(decorations: Decorations): void {
    const context = new DecorateContext(this as unknown as ScreenViewport, decorations, new DecorationsCache());
    for (const dec of this.decorators)
      dec.decorate(context);
  }

  public async waitForAllTiles(): Promise<void> {
    this.renderFrame();
    IModelApp.tileAdmin.process();
    if (this.numRequestedTiles === 0 && this.areAllTileTreesLoaded) {
      let allLoaded = true;
      for (const ref of this.getTileTreeRefs()) {
        if (!ref.isLoadingComplete) {
          allLoaded = false;
          break;
        }
      }
      if (allLoaded)
        return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    this.invalidateScene();
    return this.waitForAllTiles();
  }
}

/** Converts an RGBA ImageBuffer read from an OffScreenViewport into an HTMLCanvasElement (flipped vertically from WebGL bottom-up). */
function imageBufferToCanvas(buffer: ImageBuffer): HTMLCanvasElement {
  expect(buffer.format).toBe(ImageBufferFormat.Rgba);
  const canvas = document.createElement("canvas");
  canvas.width = buffer.width;
  canvas.height = buffer.height;
  const ctx = canvas.getContext("2d")!;
  const imgData = ctx.createImageData(buffer.width, buffer.height);
  const rowBytes = buffer.width * 4;
  // OffScreenViewport.readImageBuffer returns bottom-up rows by default unless bottomUp: false
  for (let y = 0; y < buffer.height; y++) {
    const srcOffset = y * rowBytes;
    const dstOffset = y * rowBytes;
    imgData.data.set(buffer.data.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

/** Captures a top-down RGBA ImageBuffer from an OffScreenViewport. */
function captureViewportImage(vp: Viewport): ImageBuffer {
  const buf = vp.readImageBuffer({ upsideDown: false });
  expect(buf).toBeDefined();
  return buf!;
}

/** Counts pixels matching a color predicate in an RGBA ImageBuffer. */
function countMatchingPixels(buf: ImageBuffer, predicate: (r: number, g: number, b: number) => boolean): number {
  let count = 0;
  const data = buf.data;
  for (let i = 0; i < data.length; i += 4) {
    if (predicate(data[i], data[i + 1], data[i + 2]))
      count++;
  }
  return count;
}

/** Composites one or more (Before | After) rows with clean headers into a single PNG and writes it via TestRpcInterface. */
interface ComparisonRow {
  readonly title: string;
  readonly before: ImageBuffer;
  readonly after: ImageBuffer;
  readonly beforeLabel: string;
  readonly afterLabel: string;
}

async function saveComparisonPng(outputFileName: string, bannerTitle: string, rows: ComparisonRow[]): Promise<void> {
  const w = rows[0].before.width;
  const h = rows[0].before.height;
  const pad = 16;
  const bannerH = 44;
  const rowHeaderH = 46;
  const totalW = pad * 3 + w * 2;
  const totalH = bannerH + pad + rows.length * (rowHeaderH + h + pad);

  const canvas = document.createElement("canvas");
  canvas.width = totalW;
  canvas.height = totalH;
  const ctx = canvas.getContext("2d")!;

  // Background
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, totalW, totalH);

  // Banner
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 18px Segoe UI, sans-serif";
  ctx.fillText(bannerTitle, pad, 29);

  let y = bannerH + pad;
  for (const row of rows) {
    // Row title on its own line
    ctx.fillStyle = "#f1f5f9";
    ctx.font = "bold 14px Segoe UI, sans-serif";
    ctx.fillText(row.title, pad, y + 15);

    // Before badge & image on second header line (zero overlap)
    ctx.fillStyle = "#fca5a5";
    ctx.font = "bold 12px Segoe UI, sans-serif";
    ctx.fillText(row.beforeLabel, pad, y + 36);
    ctx.drawImage(imageBufferToCanvas(row.before), pad, y + rowHeaderH);
    ctx.strokeStyle = "#ef4444";
    ctx.lineWidth = 2;
    ctx.strokeRect(pad, y + rowHeaderH, w, h);

    // After badge & image
    const afterX = pad * 2 + w;
    ctx.fillStyle = "#6ee7b7";
    ctx.fillText(row.afterLabel, afterX, y + 36);
    ctx.drawImage(imageBufferToCanvas(row.after), afterX, y + rowHeaderH);
    ctx.strokeStyle = "#10b981";
    ctx.lineWidth = 2;
    ctx.strokeRect(afterX, y + rowHeaderH, w, h);

    y += rowHeaderH + h + pad;
  }

  const dataUrl = canvas.toDataURL("image/png");
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
  const outputPath = `${process.env.IMODELJS_CORE_DIRNAME}/full-stack-tests/core/lib/test-output/depth-bias/${outputFileName}`;
  await TestRpcInterface.getClient().writeTestBinaryFile(outputPath, base64);
}

/** Sandbox-ready decorator drawing exact analytical contour rings on the curved SolidPrimitive hill. */
class AnalyticalContourDecorator implements Decorator {
  public depthBias?: number | DepthBias | DepthBiasProvider;
  private readonly _rings: AnalyticalContourRing[];

  public constructor(rings: AnalyticalContourRing[], depthBias?: number | DepthBias | DepthBiasProvider) {
    this._rings = rings;
    this.depthBias = depthBias;
  }

  public decorate(context: DecorateContext): void {
    const builder = context.createGraphic({ type: GraphicType.Scene });
    const majorColor = ColorDef.from(255, 220, 30);
    const minorColor = ColorDef.from(0, 240, 255);

    for (const ring of this._rings) {
      if (ring.isMajor)
        builder.setSymbology(majorColor, majorColor, 3);
      else
        builder.setSymbology(minorColor, minorColor, 2);
      builder.addLineString(ring.points);
    }

    const branch = new GraphicBranch(true);
    branch.add(builder.finish());
    const graphic = context.createGraphicBranch(branch, Transform.createIdentity(), {
      depthBias: this.depthBias,
    });
    context.addDecoration(GraphicType.Scene, graphic);
  }
}

/** Sandbox-ready decorator drawing strictly coplanar lane markings (polylines + filled shapes) on the roadway mesh. */
class RoadwayMarkingsDecorator implements Decorator {
  public depthBias?: number | DepthBias;
  private readonly _markings: RoadwayMarkings;

  public constructor(markings: RoadwayMarkings, depthBias?: number | DepthBias) {
    this._markings = markings;
    this.depthBias = depthBias;
  }

  public decorate(context: DecorateContext): void {
    const builder = context.createGraphic({ type: GraphicType.Scene });
    const yellow = ColorDef.from(255, 205, 0);
    const white = ColorDef.from(250, 250, 250);

    // Double-yellow centerline (PolylineTechnique)
    builder.setSymbology(yellow, yellow, 3);
    for (const line of this._markings.yellowCenterLines)
      builder.addLineString(line);

    // White shoulder lines (PolylineTechnique)
    builder.setSymbology(white, white, 2);
    for (const line of this._markings.whiteEdgeLines)
      builder.addLineString(line);

    // White dashed lane dividers & zebra crosswalk bars (SurfaceTechnique — proves filled decals work too!)
    builder.setSymbology(white, white, 1);
    for (const quad of this._markings.whiteDashQuads)
      builder.addShape(quad);
    for (const quad of this._markings.crosswalkQuads)
      builder.addShape(quad);

    const branch = new GraphicBranch(true);
    branch.add(builder.finish());
    const graphic = context.createGraphicBranch(branch, Transform.createIdentity(), {
      depthBias: this.depthBias,
    });
    context.addDecoration(GraphicType.Scene, graphic);
  }
}

describe("GraphicBranchOptions.depthBias visual offscreen rendering", () => {
  let curvedInfo: DepthBiasSnapshotInfo;
  let roadwayInfo: DepthBiasSnapshotInfo;
  let curvedIModel: IModelConnection;
  let roadwayIModel: IModelConnection;

  beforeAll(async () => {
    await TestUtility.startFrontend();
    curvedInfo = await TestRpcInterface.getClient().createDepthBiasSnapshot("curvedSurface");
    roadwayInfo = await TestRpcInterface.getClient().createDepthBiasSnapshot("roadway");
    curvedIModel = await TestSnapshotConnection.openFile(curvedInfo.filePath);
    roadwayIModel = await TestSnapshotConnection.openFile(roadwayInfo.filePath);
  });

  afterAll(async () => {
    await curvedIModel?.close();
    await roadwayIModel?.close();
    await TestUtility.shutdownFrontend();
  });

  it("renders analytical SolidPrimitive contours cleanly across far, medium, and close zoom levels with depthBias", async () => {
    const rings = generateCurvedHillContours(1.0, 5.0, 180);
    const decorator = new AnalyticalContourDecorator(rings, undefined);

    // Bright cyan (minor) or bright yellow (major) contour pixel matcher
    const isContourPixel = (r: number, g: number, b: number): boolean =>
      (g > 180 && b > 180 && r < 120) || (r > 190 && g > 165 && b < 90);

    const width = 640;
    const height = 400;
    const rows: ComparisonRow[] = [];

    const zoomPresets = [
      {
        name: "Far Zoom (Coarse Decimated Tile LOD)",
        file: "curved-surface-far.png",
        eye: Point3d.create(120, -120, 95),
        target: Point3d.create(0, 0, 5),
        lensDegrees: 42,
      },
      {
        name: "Medium Zoom (Intermediate Tile LOD)",
        file: "curved-surface-medium.png",
        eye: Point3d.create(54, -54, 42),
        target: Point3d.create(0, 0, 4),
        lensDegrees: 42,
      },
      {
        name: "Close Zoom (Concave Valley Slope — Fine Tile LOD)",
        file: "curved-surface-close.png",
        eye: Point3d.create(28, -28, 17),
        target: Point3d.create(12, -12, 2.0),
        lensDegrees: 40,
      },
    ];

    const view = (await curvedIModel.views.load(curvedInfo.viewId)) as SpatialViewState;
    view.viewFlags = view.viewFlags.override({
      renderMode: RenderMode.SmoothShade,
      visibleEdges: false,
      lighting: true,
    });

    using vp = DecoratedOffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, width, height) }) as DecoratedOffScreenViewport;
    vp.decorators.push(decorator);

    for (const preset of zoomPresets) {
      view.lookAt({
        eyePoint: preset.eye,
        targetPoint: preset.target,
        upVector: Vector3d.unitZ(),
        lensAngle: Angle.createDegrees(preset.lensDegrees),
      });
      vp.synchWithView();
      await vp.waitForAllTiles();

      // BEFORE: no depth bias (exact analytical contours get buried under decimated concave tile chords)
      decorator.depthBias = undefined;
      vp.invalidateDecorations();
      vp.renderFrame();
      const beforeImg = captureViewportImage(vp);
      const beforeCount = countMatchingPixels(beforeImg, isContourPixel);

      // AFTER: view-adaptive eye-space depth bias ({ pixels: 4 })
      decorator.depthBias = { pixels: 4 };
      vp.invalidateDecorations();
      vp.renderFrame();
      const afterImg = captureViewportImage(vp);
      const afterCount = countMatchingPixels(afterImg, isContourPixel);

      expect(afterCount).toBeGreaterThan(beforeCount);

      const row: ComparisonRow = {
        title: preset.name,
        before: beforeImg,
        after: afterImg,
        beforeLabel: `BEFORE (depthBias: none) — ${beforeCount} contour px`,
        afterLabel: `AFTER (depthBias: { pixels: 4 }) — ${afterCount} contour px`,
      };
      rows.push(row);
      await saveComparisonPng(preset.file, `Analytical Curved SolidPrimitive Contours — ${preset.name}`, [row]);
    }

    await saveComparisonPng(
      "curved-surface-all-zooms.png",
      "GraphicBranchOptions.depthBias — Analytical SolidPrimitive (RotationalSweep) Contours Across Zoom Levels",
      rows,
    );

    // Verify plain numeric depthBias (pixels) and slopeScale also work on the same branch
    decorator.depthBias = { pixels: 4, slopeScale: 1.5, maxMeters: 2.0 };
    vp.invalidateDecorations();
    vp.renderFrame();
    const slopedImg = captureViewportImage(vp);
    const slopedCount = countMatchingPixels(slopedImg, isContourPixel);
    expect(slopedCount).toBeGreaterThan(0);

    decorator.depthBias = 4;
    vp.invalidateDecorations();
    vp.renderFrame();
    const numericPxImg = captureViewportImage(vp);
    const numericPxCount = countMatchingPixels(numericPxImg, isContourPixel);
    expect(numericPxCount).toBeGreaterThan(0);
  });

  it("caps far-zoom pixel depthBias with maxMeters so contours do not bleed through an elevated building roof", async () => {
    const rings = generateCurvedHillContours(1.0, 5.0, 180);
    class BuildingCapDecorator implements Decorator {
      public depthBias: number | DepthBias | undefined;
      public decorate(context: DecorateContext): void {
        const contourBuilder = context.createGraphic({ type: GraphicType.Scene });
        const majorColor = ColorDef.from(255, 220, 30);
        const minorColor = ColorDef.from(0, 220, 240);
        for (const ring of rings) {
          contourBuilder.setSymbology(ring.isMajor ? majorColor : minorColor, ring.isMajor ? majorColor : minorColor, ring.isMajor ? 3 : 2);
          contourBuilder.addLineString(ring.points);
        }
        const contourBranch = new GraphicBranch(true);
        contourBranch.add(contourBuilder.finish());
        context.addDecoration(
          GraphicType.Scene,
          context.createGraphicBranch(contourBranch, Transform.createIdentity(), { depthBias: this.depthBias }),
        );

        // Elevated building slab inside projectExtents (Z = 8.5..11.5m), sitting 3..8.5m above the valley contours on +X
        const bldgBuilder = context.createGraphic({ type: GraphicType.Scene });
        const roofColor = ColorDef.from(115, 134, 158);
        bldgBuilder.setSymbology(ColorDef.from(60, 72, 88), roofColor, 1);
        const bldgBox = Box.createRange(Range3d.createXYZXYZ(4, -22, 8.5, 28, 22, 11.5), true);
        if (bldgBox)
          bldgBuilder.addSolidPrimitive(bldgBox);
        context.addDecoration(GraphicType.Scene, bldgBuilder.finish());
      }
    }

    const isContourPixel = (r: number, g: number, b: number): boolean =>
      (r > 180 && g > 150 && b < 80) || (r < 80 && g > 150 && b > 170);

    const view = (await curvedIModel.views.load(curvedInfo.viewId)) as SpatialViewState;
    view.viewFlags = view.viewFlags.override({
      renderMode: RenderMode.SmoothShade,
      visibleEdges: false,
      lighting: true,
    });

    const decorator = new BuildingCapDecorator();
    using vp = DecoratedOffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, 640, 400) }) as DecoratedOffScreenViewport;
    vp.decorators.push(decorator);

    // Zoom far out so 1 pixel ~= 0.60m -> uncapped 24px bias ~= 14.4m (exceeds the 8.5..11.5m roof clearance!)
    view.lookAt({
      eyePoint: Point3d.create(0, -1, 380),
      targetPoint: Point3d.create(0, 0, 6),
      upVector: Vector3d.unitZ(),
      lensAngle: Angle.createDegrees(50),
    });
    vp.synchWithView();
    await vp.waitForAllTiles();

    // Project the inner building roof rectangle to viewport coordinates so we measure strictly inside the roof footprint
    const roofMin = vp.worldToView(Point3d.create(6, -18, 11.5));
    const roofMax = vp.worldToView(Point3d.create(26, 18, 11.5));
    const rx0 = Math.max(0, Math.floor(Math.min(roofMin.x, roofMax.x)));
    const rx1 = Math.min(640, Math.ceil(Math.max(roofMin.x, roofMax.x)));
    const ry0 = Math.max(0, Math.floor(Math.min(roofMin.y, roofMax.y)));
    const ry1 = Math.min(400, Math.ceil(Math.max(roofMin.y, roofMax.y)));

    const countRoofBleed = (buf: ImageBuffer): number => {
      let count = 0;
      for (let y = ry0; y < ry1; y++) {
        for (let x = rx0; x < rx1; x++) {
          const idx = (y * buf.width + x) * 4;
          if (isContourPixel(buf.data[idx], buf.data[idx + 1], buf.data[idx + 2]))
            count++;
        }
      }
      return count;
    };

    // Baseline: zero depthBias should show 0 contour bleed over the building roof
    decorator.depthBias = undefined;
    vp.invalidateDecorations();
    vp.renderFrame();
    const zeroBiasImg = captureViewportImage(vp);
    const zeroBiasBleed = countRoofBleed(zeroBiasImg);

    // Uncapped 24px at far zoom (~14.4m eye-space bias) bleeds right through the elevated building roof
    decorator.depthBias = { pixels: 24 };
    vp.invalidateDecorations();
    vp.renderFrame();
    const uncappedImg = captureViewportImage(vp);
    const uncappedBleed = countRoofBleed(uncappedImg);

    // Capped at maxMeters: 1.5 keeps contours cleanly under the elevated building roof!
    decorator.depthBias = { pixels: 24, maxMeters: 1.5 };
    vp.invalidateDecorations();
    vp.renderFrame();
    const cappedImg = captureViewportImage(vp);
    const cappedBleed = countRoofBleed(cappedImg);

    await saveComparisonPng("building-cap-max-meters.png", "GraphicBranchOptions.depthBias — Far-Zoom maxMeters Cap Prevents Bleeding Through Elevated Buildings", [{
      title: `Far-Zoom Building Occlusion (roof rect ${rx1 - rx0}x${ry1 - ry0}px)`,
      before: uncappedImg,
      after: cappedImg,
      beforeLabel: `BEFORE: { pixels: 24 } uncapped — ${uncappedBleed} contour px bleeding over roof`,
      afterLabel: `AFTER: { pixels: 24, maxMeters: 1.5 } — ${cappedBleed} roof bleed px`,
    }]);

    expect(zeroBiasBleed).toBe(0);
    expect(uncappedBleed).toBeGreaterThan(20);
    expect(cappedBleed).toBe(0);
  });

  it("reverses depthBias when viewing the underside of a 0-thickness surface with direction: +Z", async () => {
    const rings = generateCurvedHillContours(1.0, 5.0, 180);
    const decorator = new AnalyticalContourDecorator(rings, undefined);
    const isContourPixel = (r: number, g: number, b: number): boolean =>
      (r > 180 && g > 150 && b < 80) || (r < 80 && g > 150 && b > 170);

    const view = (await curvedIModel.views.load(curvedInfo.viewId)) as SpatialViewState;
    view.viewFlags = view.viewFlags.override({
      renderMode: RenderMode.SmoothShade,
      visibleEdges: false,
      lighting: true,
    });

    using vp = DecoratedOffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, 640, 400) }) as DecoratedOffScreenViewport;
    vp.decorators.push(decorator);

    // Orbit UNDERNEATH the 0-thickness curved hill looking straight up at its underside
    view.lookAt({
      eyePoint: Point3d.create(0, -18, -52),
      targetPoint: Point3d.create(0, 0, 4),
      upVector: Vector3d.unitY(),
      lensAngle: Angle.createDegrees(44),
    });
    vp.synchWithView();
    await vp.waitForAllTiles();

    // BEFORE: nondirectional depthBias pulls contours toward the underside camera, bleeding through the 0-thickness mesh
    decorator.depthBias = { pixels: 6 };
    vp.invalidateDecorations();
    vp.renderFrame();
    const undersideBefore = captureViewportImage(vp);
    const undersideBeforePx = countMatchingPixels(undersideBefore, isContourPixel);

    // AFTER: direction: +Z flips bias negative from underneath, pushing contours behind the underside of the thin sheet
    decorator.depthBias = { pixels: 6, direction: Vector3d.unitZ() };
    vp.invalidateDecorations();
    vp.renderFrame();
    const undersideAfter = captureViewportImage(vp);
    const undersideAfterPx = countMatchingPixels(undersideAfter, isContourPixel);

    await saveComparisonPng("directional-underside-cull.png", "DepthBias.direction (+Z) — Prevents Contours From Bleeding Through Underside of 0-Thickness Terrain", [{
      title: "Looking Up From Underneath 0-Thickness Curved Hill",
      before: undersideBefore,
      after: undersideAfter,
      beforeLabel: `BEFORE: { pixels: 6 } (no direction) — ${undersideBeforePx} contour px bleeding underneath`,
      afterLabel: `AFTER: { pixels: 6, direction: +Z } — ${undersideAfterPx} contour px underneath`,
    }]);

    expect(undersideBeforePx).toBeGreaterThan(500);
    expect(undersideAfterPx).toBeLessThan(Math.floor(undersideBeforePx * 0.05));

    // Confirm viewing from ABOVE with direction: +Z still renders contours crisply
    view.lookAt({
      eyePoint: Point3d.create(45, -45, 38),
      targetPoint: Point3d.create(0, 0, 4),
      upVector: Vector3d.unitZ(),
      lensAngle: Angle.createDegrees(42),
    });
    vp.synchWithView();
    await vp.waitForAllTiles();
    vp.invalidateDecorations();
    vp.renderFrame();
    const abovePx = countMatchingPixels(captureViewportImage(vp), isContourPixel);
    expect(abovePx).toBeGreaterThan(1500);

    // Confirm a DepthBias.createAdaptive provider adapts live across above & underside views on a single branch
    let invocations = 0;
    const baseAdaptive = DepthBias.createAdaptive({ basePixels: 6, minMeters: 0.35, maxMeters: 1.5, direction: Vector3d.unitZ() });
    decorator.depthBias = (ctx) => {
      invocations++;
      return baseAdaptive(ctx);
    };
    vp.invalidateDecorations();
    vp.renderFrame();
    expect(invocations).toBe(1); // Evaluated once per branch per frame, not per primitive
    expect(countMatchingPixels(captureViewportImage(vp), isContourPixel)).toBeGreaterThan(1500);

    // Flip camera underneath WITHOUT changing decorator.depthBias: provider re-evaluates on frustum change and hides underside!
    view.lookAt({
      eyePoint: Point3d.create(0, -18, -52),
      targetPoint: Point3d.create(0, 0, 4),
      upVector: Vector3d.unitY(),
      lensAngle: Angle.createDegrees(44),
    });
    vp.synchWithView();
    await vp.waitForAllTiles();
    vp.renderFrame();
    expect(invocations).toBeGreaterThanOrEqual(2);
    expect(countMatchingPixels(captureViewportImage(vp), isContourPixel)).toBe(0);
  });

  it("renders coplanar roadway lane markings and crosswalk decals without z-fighting using depthBias", async () => {
    const markings = generateRoadwayMarkings();
    const decorator = new RoadwayMarkingsDecorator(markings, undefined);

    // Bright yellow centerline or crisp white lane/crosswalk markings over dark gray asphalt (~58,62,68)
    const isMarkingPixel = (r: number, g: number, b: number): boolean =>
      (r > 180 && g > 140 && b < 70) || (r > 175 && g > 175 && b > 175);

    const width = 640;
    const height = 400;
    const rows: ComparisonRow[] = [];

    const cameraPresets = [
      {
        name: "Oblique Highway Perspective (Polylines + Filled Dashes & Crosswalk)",
        file: "roadway-oblique.png",
        eye: Point3d.create(12, -16, 13),
        target: Point3d.create(72, 11, 5.0),
        lensDegrees: 42,
      },
      {
        name: "Close-Up Crosswalk & Double-Yellow Centerline",
        file: "roadway-closeup.png",
        eye: Point3d.create(38, 12, 9.5),
        target: Point3d.create(57, 15, 6.0),
        lensDegrees: 40,
      },
      {
        name: "High-Altitude S-Curve Overview",
        file: "roadway-overview.png",
        eye: Point3d.create(90, -105, 85),
        target: Point3d.create(90, 0, 3.5),
        lensDegrees: 42,
      },
    ];

    const view = (await roadwayIModel.views.load(roadwayInfo.viewId)) as SpatialViewState;
    view.viewFlags = view.viewFlags.override({
      renderMode: RenderMode.SmoothShade,
      visibleEdges: false,
      lighting: true,
    });

    using vp = DecoratedOffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, width, height) }) as DecoratedOffScreenViewport;
    vp.decorators.push(decorator);

    for (const preset of cameraPresets) {
      view.lookAt({
        eyePoint: preset.eye,
        targetPoint: preset.target,
        upVector: Vector3d.unitZ(),
        lensAngle: Angle.createDegrees(preset.lensDegrees),
      });
      vp.synchWithView();
      await vp.waitForAllTiles();

      // BEFORE: coplanar markings at 0.000m offset z-fight severely with asphalt triangles
      decorator.depthBias = undefined;
      vp.invalidateDecorations();
      vp.renderFrame();
      const beforeImg = captureViewportImage(vp);
      const beforeCount = countMatchingPixels(beforeImg, isMarkingPixel);

      // AFTER: view-adaptive eye-space depth bias ({ pixels: 2.5 }) lifts polylines & filled quads cleanly
      decorator.depthBias = { pixels: 2.5 };
      vp.invalidateDecorations();
      vp.renderFrame();
      const afterImg = captureViewportImage(vp);
      const afterCount = countMatchingPixels(afterImg, isMarkingPixel);

      expect(afterCount).toBeGreaterThan(beforeCount);

      const row: ComparisonRow = {
        title: preset.name,
        before: beforeImg,
        after: afterImg,
        beforeLabel: `BEFORE (depthBias: none) — ${beforeCount} marking px`,
        afterLabel: `AFTER (depthBias: { pixels: 2.5 }) — ${afterCount} marking px`,
      };
      rows.push(row);
      await saveComparisonPng(preset.file, `Coplanar Roadway Lane Markings — ${preset.name}`, [row]);
    }

    await saveComparisonPng(
      "roadway-all-views.png",
      "GraphicBranchOptions.depthBias — Coplanar Roadway Lane Markings & Crosswalk Decals",
      rows,
    );
  });

  it("culls occluded WorldAnnotation labels, instanced pins, and non-locatable batched markers on the GPU", async () => {
    const rings = generateCurvedHillContours(1.0, 5.0, 180);

    const makeLabelTexture = (text: string): RenderTexture => {
      const canvas = document.createElement("canvas");
      canvas.width = 256;
      canvas.height = 64;
      const ctx = canvas.getContext("2d")!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // Distinct magenta border + bright yellow text on dark pill so we can count exact label pixels reliably
      ctx.fillStyle = "rgba(180, 20, 140, 0.96)";
      ctx.strokeStyle = "#fde047";
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.roundRect(4, 4, canvas.width - 8, canvas.height - 8, 12);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 34px Consolas, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.save();
      ctx.translate(0, canvas.height);
      ctx.scale(1, -1);
      ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 1);
      ctx.restore();
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const buffer = ImageBuffer.create(new Uint8Array(imgData.data.buffer), ImageBufferFormat.Rgba, canvas.width);
      return IModelApp.renderSystem.createTexture({ type: RenderTexture.Type.Glyph, image: { source: buffer } })!;
    };

    const textures = new Map<string, RenderTexture>();
    const getTex = (label: string): RenderTexture => {
      let tex = textures.get(label);
      if (!tex) {
        tex = makeLabelTexture(label);
        textures.set(label, tex);
      }
      return tex;
    };

    const labelSamples: { r: number, angleDeg: number }[] = [
      // Exposed (-X) half of the existing curved terrain
      { r: 8, angleDeg: 180 }, { r: 16, angleDeg: 150 }, { r: 16, angleDeg: 210 },
      { r: 26, angleDeg: 145 }, { r: 26, angleDeg: 185 }, { r: 26, angleDeg: 220 },
      { r: 32, angleDeg: 165 },
      // Occluded (+X) half underneath the proposed grading pad & building
      { r: 8, angleDeg: 0 }, { r: 16, angleDeg: -30 }, { r: 16, angleDeg: 30 },
      { r: 26, angleDeg: -35 }, { r: 26, angleDeg: 5 }, { r: 26, angleDeg: 40 },
      { r: 30, angleDeg: -10 },
    ];

    class AnnotationOcclusionDecorator implements Decorator {
      public cullWhenOccluded = false;

      public decorate(context: DecorateContext): void {
        // 1. Existing contour lines with depthBias (depth-tested by proposed pad/building)
        const contourBuilder = context.createGraphic({ type: GraphicType.Scene });
        const majorColor = ColorDef.from(255, 220, 30);
        const minorColor = ColorDef.from(0, 220, 240);
        for (const ring of rings) {
          contourBuilder.setSymbology(ring.isMajor ? majorColor : minorColor, ring.isMajor ? majorColor : minorColor, ring.isMajor ? 3 : 2);
          contourBuilder.addLineString(ring.points);
        }
        const contourBranch = new GraphicBranch(true);
        contourBranch.add(contourBuilder.finish());
        context.addDecoration(
          GraphicType.Scene,
          context.createGraphicBranch(contourBranch, Transform.createIdentity(), { depthBias: { pixels: 4 } }),
        );

        // 2. Raised Proposed Grading Pad + Building covering the right (+X) half
        const propBuilder = context.createGraphic({ type: GraphicType.Scene });
        const padColor = ColorDef.from(172, 162, 146);
        propBuilder.setSymbology(ColorDef.from(90, 86, 78), padColor, 1);
        const padBox = Box.createRange(Range3d.createXYZXYZ(2, -32, 10.5, 34, 32, 12.0), true);
        if (padBox)
          propBuilder.addSolidPrimitive(padBox);
        const bldgColor = ColorDef.from(115, 134, 158);
        propBuilder.setSymbology(ColorDef.from(60, 72, 88), bldgColor, 1);
        const bldgBox = Box.createRange(Range3d.createXYZXYZ(10, -14, 12.0, 28, 14, 21.0), true);
        if (bldgBox)
          propBuilder.addSolidPrimitive(bldgBox);
        context.addDecoration(GraphicType.Scene, propBuilder.finish());

        // 3. Per-branch WorldAnnotation callouts: leader line + anchor dot + elevated label quad
        const halfW = 3.2;
        const halfH = 0.96;
        const leaderHeight = 2.8;
        for (const s of labelSamples) {
          const rad = Angle.degreesToRadians(s.angleDeg);
          const anchor = Point3d.create(s.r * Math.cos(rad), s.r * Math.sin(rad), curvedHillElevation(s.r));
          const labelPos = Point3d.create(anchor.x, anchor.y, anchor.z + leaderHeight);
          const tex = getTex(`EL ${anchor.z.toFixed(1)}`);

          const leaderBuilder = context.createGraphic({ type: GraphicType.WorldAnnotation });
          const leaderColor = ColorDef.from(253, 224, 71);
          leaderBuilder.setSymbology(leaderColor, leaderColor, 2);
          leaderBuilder.addLineString([anchor, labelPos]);
          leaderBuilder.setSymbology(leaderColor, leaderColor, 6);
          leaderBuilder.addPointString([anchor]);

          const quadBuilder = context.createGraphic({
            type: GraphicType.WorldAnnotation,
            viewIndependentOrigin: labelPos,
          });
          const mat = IModelApp.renderSystem.createRenderMaterial({
            diffuse: { color: ColorDef.white },
            textureMapping: { texture: tex, mode: TextureMapping.Mode.Parametric },
          });
          const gp = GraphicParams.fromSymbology(ColorDef.white, ColorDef.white, 1);
          gp.material = mat;
          quadBuilder.activateGraphicParams(gp);
          quadBuilder.addShape([
            Point3d.create(labelPos.x - halfW, labelPos.y - halfH, labelPos.z),
            Point3d.create(labelPos.x + halfW, labelPos.y - halfH, labelPos.z),
            Point3d.create(labelPos.x + halfW, labelPos.y + halfH, labelPos.z),
            Point3d.create(labelPos.x - halfW, labelPos.y + halfH, labelPos.z),
          ]);

          const labelBranch = new GraphicBranch(true);
          labelBranch.add(leaderBuilder.finish());
          labelBranch.add(quadBuilder.finish());
          context.addDecoration(
            GraphicType.WorldAnnotation,
            context.createGraphicBranch(labelBranch, Transform.createIdentity(), {
              depthBias: { pixels: 6 },
              cullWhenOccluded: this.cullWhenOccluded ? { anchor } : false,
            }),
          );
        }

        // 4. Instanced WorldAnnotation pins with per-instance occlusionAnchor (simulating instanced glyphs elevated above their shared contour anchor!)
        const pinTemplateBuilder = context.createGraphic({ type: GraphicType.WorldAnnotation });
        const pinOrange = ColorDef.from(255, 110, 20);
        pinTemplateBuilder.setSymbology(pinOrange, pinOrange, 2);
        pinTemplateBuilder.addLineString([Point3d.create(0, 0, -2.0), Point3d.create(0, 0, 0.0)]);
        pinTemplateBuilder.addShape([
          Point3d.create(-0.9, 0, 0.0),
          Point3d.create(0, 0, 0.95),
          Point3d.create(0.9, 0, 0.0),
          Point3d.create(0, 0, -0.95),
        ]);
        const pinTemplate = pinTemplateBuilder.finishTemplate();
        const instancesBuilder = RenderInstancesParamsBuilder.create({});
        for (let i = 0; i < 20; i++) {
          const deg = (360 * i) / 20 + 9;
          const rad = Angle.degreesToRadians(deg);
          const r = i % 2 === 0 ? 12 : 22;
          const x = r * Math.cos(rad);
          if (x > -2 && x < 5)
            continue;
          const pt = Point3d.create(x, r * Math.sin(rad), curvedHillElevation(r));
          // Instance transform sits 2m above the contour while occlusionAnchor tests the contour contact point `pt`!
          instancesBuilder.add({
            transform: Transform.createTranslationXYZ(pt.x, pt.y, pt.z + 2.0),
            occlusionAnchor: pt,
          });
        }
        const renderInstances = IModelApp.renderSystem.createRenderInstances(instancesBuilder.finish());
        if (renderInstances) {
          const instancedGraphic = IModelApp.renderSystem.createGraphicFromTemplate({ template: pinTemplate, instances: renderInstances });
          const instBranch = new GraphicBranch(true);
          instBranch.add(instancedGraphic);
          context.addDecoration(
            GraphicType.WorldAnnotation,
            context.createGraphicBranch(instBranch, Transform.createIdentity(), {
              depthBias: { pixels: 6 },
              cullWhenOccluded: this.cullWhenOccluded,
            }),
          );
        }

        // 5. Non-locatable batched WorldAnnotation flags via streamlined builder.activateOcclusionAnchor()!
        // (Zero transientIds or pickable boilerplate; also exercises multi-symbology FeatureIndexType.Uniform primitives!)
        const batchAnchors: Point3d[] = [];
        for (let i = 0; i < 16; i++) {
          const deg = (360 * i) / 16 + 11;
          const rad = Angle.degreesToRadians(deg);
          const r = i % 2 === 0 ? 14 : 24;
          const x = r * Math.cos(rad);
          if (x > -2 && x < 5)
            continue;
          batchAnchors.push(Point3d.create(x, r * Math.sin(rad), curvedHillElevation(r)));
        }
        if (batchAnchors.length > 0) {
          const batchBuilder = context.createGraphic({
            type: GraphicType.WorldAnnotation,
          });
          const badgeCyan = ColorDef.from(30, 144, 255);
          const badgeBorder = ColorDef.from(224, 242, 254);
          for (const a of batchAnchors) {
            batchBuilder.activateOcclusionAnchor(a);
            // Switch symbology per feature with default preserveOrder: true to also exercise
            // FeatureIndexType.Uniform primitives inside a featurized Batch!
            batchBuilder.setSymbology(badgeBorder, badgeBorder, 2);
            batchBuilder.addLineString([a, Point3d.create(a.x, a.y, a.z + 2.2)]);
            batchBuilder.setSymbology(badgeCyan, badgeCyan, 1);
            batchBuilder.addShape([
              Point3d.create(a.x, a.y, a.z + 1.5),
              Point3d.create(a.x + 1.8, a.y, a.z + 2.0),
              Point3d.create(a.x, a.y, a.z + 2.5),
            ]);
            // Horizontal cap diamond so the batched badge is clearly visible in top-down plan view too
            batchBuilder.addShape([
              Point3d.create(a.x - 0.9, a.y, a.z + 2.2),
              Point3d.create(a.x, a.y - 0.9, a.z + 2.2),
              Point3d.create(a.x + 0.9, a.y, a.z + 2.2),
              Point3d.create(a.x, a.y + 0.9, a.z + 2.2),
            ]);
          }
          const batchBranch = new GraphicBranch(true);
          batchBranch.add(batchBuilder.finish());
          context.addDecoration(
            GraphicType.WorldAnnotation,
            context.createGraphicBranch(batchBranch, Transform.createIdentity(), {
              depthBias: { pixels: 6 },
              cullWhenOccluded: this.cullWhenOccluded,
            }),
          );
        }
      }
    }

    const isLabelPillPixel = (r: number, g: number, b: number): boolean => r > 140 && g < 60 && b > 100;
    const isInstancedPinPixel = (r: number, g: number, b: number): boolean => r > 200 && g > 65 && g < 155 && b < 60;
    const isBatchedBadgePixel = (r: number, g: number, b: number): boolean => r < 70 && g > 110 && g < 180 && b > 210;
    const countHalfPixels = (buf: ImageBuffer, pred: (r: number, g: number, b: number) => boolean, rightHalf: boolean): number => {
      let count = 0;
      const startX = rightHalf ? Math.floor(buf.width * 0.52) : 0;
      const endX = rightHalf ? buf.width : Math.floor(buf.width * 0.48);
      for (let y = 0; y < buf.height; y++) {
        for (let x = startX; x < endX; x++) {
          const idx = (y * buf.width + x) * 4;
          if (pred(buf.data[idx], buf.data[idx + 1], buf.data[idx + 2]))
            count++;
        }
      }
      return count;
    };
    const countRightHalfLabelPixels = (buf: ImageBuffer): number => countHalfPixels(buf, isLabelPillPixel, true);
    const countLeftHalfLabelPixels = (buf: ImageBuffer): number => countHalfPixels(buf, isLabelPillPixel, false);
    const countRightHalfPinPixels = (buf: ImageBuffer): number => countHalfPixels(buf, isInstancedPinPixel, true);
    const countLeftHalfPinPixels = (buf: ImageBuffer): number => countHalfPixels(buf, isInstancedPinPixel, false);
    const countRightHalfBatchPixels = (buf: ImageBuffer): number => countHalfPixels(buf, isBatchedBadgePixel, true);
    const countLeftHalfBatchPixels = (buf: ImageBuffer): number => countHalfPixels(buf, isBatchedBadgePixel, false);

    const decorator = new AnnotationOcclusionDecorator();
    const width = 640;
    const height = 400;
    const rows: ComparisonRow[] = [];

    const view = (await curvedIModel.views.load(curvedInfo.viewId)) as SpatialViewState;
    view.viewFlags = view.viewFlags.override({
      renderMode: RenderMode.SmoothShade,
      visibleEdges: false,
      lighting: true,
    });

    const cameraPresets = [
      {
        name: "Oblique 3D View — Existing Contours & Labels Under Proposed Pad/Building",
        file: "annotation-occlusion-oblique.png",
        eye: Point3d.create(-12, -74, 56),
        target: Point3d.create(2, 0, 8),
        lensDegrees: 44,
      },
      {
        name: "Top-Down Plan View — Buried Right-Half Labels Culled, Exposed Left-Half Unclipped",
        file: "annotation-occlusion-topdown.png",
        eye: Point3d.create(0, -1, 105),
        target: Point3d.create(0, 0, 5),
        lensDegrees: 42,
      },
    ];

    try {
      using vp = DecoratedOffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, width, height) }) as DecoratedOffScreenViewport;
      vp.decorators.push(decorator);

      for (const preset of cameraPresets) {
        view.lookAt({
          eyePoint: preset.eye,
          targetPoint: preset.target,
          upVector: Vector3d.unitZ(),
          lensAngle: Angle.createDegrees(preset.lensDegrees),
        });
        vp.synchWithView();
        await vp.waitForAllTiles();

        // BEFORE: WorldAnnotation labels + leader lines + instanced pins + batched flags with cullWhenOccluded: false X-ray through pad/building
        decorator.cullWhenOccluded = false;
        vp.invalidateDecorations();
        vp.renderFrame();
        const beforeImg = captureViewportImage(vp);
        const beforeOccludedPx = countRightHalfLabelPixels(beforeImg);
        const beforeExposedPx = countLeftHalfLabelPixels(beforeImg);
        const beforeOccludedPinPx = countRightHalfPinPixels(beforeImg);
        const beforeExposedPinPx = countLeftHalfPinPixels(beforeImg);
        const beforeOccludedBatchPx = countRightHalfBatchPixels(beforeImg);
        const beforeExposedBatchPx = countLeftHalfBatchPixels(beforeImg);

        // AFTER: GPU anchor occlusion culling drops buried callouts, instanced pins, and batched flags completely while keeping exposed ones intact
        decorator.cullWhenOccluded = true;
        vp.invalidateDecorations();
        vp.renderFrame();
        const afterImg = captureViewportImage(vp);
        const afterOccludedPx = countRightHalfLabelPixels(afterImg);
        const afterExposedPx = countLeftHalfLabelPixels(afterImg);
        const afterOccludedPinPx = countRightHalfPinPixels(afterImg);
        const afterExposedPinPx = countLeftHalfPinPixels(afterImg);
        const afterOccludedBatchPx = countRightHalfBatchPixels(afterImg);
        const afterExposedBatchPx = countLeftHalfBatchPixels(afterImg);

        const row: ComparisonRow = {
          title: preset.name,
          before: beforeImg,
          after: afterImg,
          beforeLabel: `BEFORE — ${beforeOccludedPx} label / ${beforeOccludedPinPx} pin / ${beforeOccludedBatchPx} batch buried px`,
          afterLabel: `AFTER — ${afterOccludedPx} / ${afterOccludedPinPx} / ${afterOccludedBatchPx} buried (${afterExposedPx} / ${afterExposedPinPx} / ${afterExposedBatchPx} exposed intact)`,
        };
        rows.push(row);
        await saveComparisonPng(preset.file, `GPU Annotation Occlusion — ${preset.name}`, [row]);

        expect(beforeOccludedPx).toBeGreaterThan(200);
        expect(afterOccludedPx).toBe(0);
        expect(afterExposedPx).toBeGreaterThan(200);
        expect(afterExposedPx).toBe(beforeExposedPx);

        // Single-draw-call instanced pins with per-instance occlusionAnchor also cull per-instance on the GPU!
        // (In oblique view, one valley pin's base sits behind the 10m hill crest itself and is legitimately culled too.)
        expect(beforeOccludedPinPx).toBeGreaterThan(50);
        expect(afterOccludedPinPx).toBe(0);
        expect(afterExposedPinPx).toBeGreaterThan(100);
        expect(afterExposedPinPx).toBeGreaterThanOrEqual(Math.floor(beforeExposedPinPx * 0.85));

        // Single-draw-call batched non-locatable flags also cull per-feature on the GPU!
        // (In oblique view, one valley flag sits behind the 10m hill crest itself and is legitimately culled too.)
        expect(beforeOccludedBatchPx).toBeGreaterThan(30);
        expect(afterOccludedBatchPx).toBe(0);
        expect(afterExposedBatchPx).toBeGreaterThan(200);
        expect(afterExposedBatchPx).toBeGreaterThanOrEqual(Math.floor(beforeExposedBatchPx * 0.8));
      }

      // Verify both activateOcclusionAnchor() and RenderInstances occlusionAnchor batches are non-locatable
      const pickedSynthetic = new Set<string>();
      vp.readPixels(vp.viewRect, Pixel.Selector.Feature, (pixels) => {
        if (!pixels)
          return;
        for (let y = 0; y < vp.viewRect.height; y += 4) {
          for (let x = 0; x < vp.viewRect.width; x += 4) {
            const elemId = pixels.getPixel(x, y).elementId;
            if (elemId && elemId.startsWith("0xfeffffff"))
              pickedSynthetic.add(elemId);
          }
        }
      });
      expect(pickedSynthetic.size).toBe(0);

      await saveComparisonPng(
        "annotation-occlusion-all-views.png",
        "GraphicType.WorldAnnotation — Per-Branch, Instanced, & Non-Locatable Batched GPU Anchor Occlusion",
        rows,
      );
    } finally {
      for (const tex of textures.values())
        tex[Symbol.dispose]();
    }
  });
});

// Keep ViewRect imported cleanly if needed
void ViewRect;
