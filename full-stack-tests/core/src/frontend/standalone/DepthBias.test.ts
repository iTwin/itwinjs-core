/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ColorDef, ImageBuffer, ImageBufferFormat, RenderMode } from "@itwin/core-common";
import {
  DecorateContext, Decorations, DecorationsCache, Decorator, DepthBias, DepthBiasProvider, GraphicBranch, GraphicType, IModelApp, IModelConnection,
  OffScreenViewport, ScreenViewport, SpatialViewState, Viewport, ViewRect,
} from "@itwin/core-frontend";
import { Angle, Box, Point3d, Range3d, Transform, Vector3d } from "@itwin/core-geometry";
import {
  AnalyticalContourRing, generateCurvedHillContours, generateRoadwayMarkings, RoadwayMarkings,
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

});

// Keep ViewRect imported cleanly if needed
void ViewRect;
