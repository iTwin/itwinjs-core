/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

/**
 * Standalone, iTwin.js Sandbox-ready example demonstrating `GraphicBranchOptions.depthBias`
 * (eye-space depth biasing with zero XY screen-space drift, compatible with logarithmic depth buffer).
 *
 * Uses ONLY public `@itwin/core-geometry`, `@itwin/core-common`, and `@itwin/core-frontend` APIs so
 * the geometry builders and decorators below can be hosted directly in https://www.itwinjs.org/sandboxes/.
 *
 * Includes two interactive scenarios:
 *  1. Analytical Curved Surface (`RotationalSweep` SolidPrimitive) + exact analytical elevation contours
 *     rendered over a decimated surface mesh (comparing without vs. with `depthBias`).
 *  2. Curved & Crowned 3D Roadway Mesh + strictly coplanar (0.000m lift) lane markings & zebra crosswalks.
 */

import {
  Angle, Box, BSplineCurve3d, Geometry, IndexedPolyface, Path, Point3d, PolyfaceBuilder, Range3d, Ray3d, RotationalSweep,
  StrokeOptions, Transform, Vector3d,
} from "@itwin/core-geometry";
import { ColorDef, GraphicParams, ImageBuffer, ImageBufferFormat, RenderMode, RenderTexture, SkyBox, TextureMapping } from "@itwin/core-common";
import {
  DecorateContext, Decorator, DepthBias, DepthBiasProvider, GraphicBranch, GraphicType, IModelApp, IModelConnection,
  RenderInstancesParamsBuilder, SpatialViewState, Viewport,
} from "@itwin/core-frontend";
import { DtaRpcInterface } from "../common/DtaRpcInterface";
import { Viewer } from "./Viewer";

// =================================================================================================
// 1. Analytical Curved Surface (SolidPrimitive) + Exact Contours (Sandbox-Portable)
// =================================================================================================

function curvedHillElevation(r: number): number {
  return 5.0 * Math.cos((Math.PI * r) / 18.0) + 5.0;
}

/** Analytical unit upward surface normal of the curved hill at `(x, y)` (radius `r`). */
function curvedHillNormal(x: number, y: number, r: number): Vector3d {
  if (r < 1e-6)
    return Vector3d.unitZ();
  const dzDr = -5.0 * (Math.PI / 18.0) * Math.sin((Math.PI * r) / 18.0);
  const cosT = x / r;
  const sinT = y / r;
  return Vector3d.create(-dzDr * cosT, -dzDr * sinT, 1.0).normalize() ?? Vector3d.unitZ();
}

function createCurvedHillProfileCurve(): BSplineCurve3d {
  const pts: Point3d[] = [];
  for (let i = 0; i <= 72; i++) {
    const r = (36.0 * i) / 72;
    pts.push(Point3d.create(r, 0, curvedHillElevation(r)));
  }
  return BSplineCurve3d.createUniformKnots(pts, 4)!;
}

/** Creates an analytical RotationalSweep SolidPrimitive (crest + concave annular valley + outer ridge). */
export function createCurvedHillSolidPrimitive(): RotationalSweep {
  const profile = createCurvedHillProfileCurve();
  return RotationalSweep.create(Path.create(profile), Ray3d.create(Point3d.createZero(), Vector3d.unitZ()), Angle.createDegrees(360), false)!;
}

export interface ContourRing {
  readonly elevation: number;
  readonly isMajor: boolean;
  readonly points: Point3d[];
}

/** Computes exact analytical elevation contours directly on the RotationalSweep profile (0.000m offset). */
export function generateCurvedHillContours(interval = 1.0, majorInterval = 5.0, segments = 180): ContourRing[] {
  const profile = createCurvedHillProfileCurve();
  const rings: ContourRing[] = [];
  const samples = 360;
  const pts = Array.from({ length: samples + 1 }, (_, i) => {
    const u = i / samples;
    const p = profile.fractionToPoint(u);
    return { u, r: p.x, z: p.z };
  });

  for (let elev = interval; elev < 10.0 - 1e-4; elev += interval) {
    const isMajor = Math.abs(elev % majorInterval) < 1e-4 || Math.abs((elev % majorInterval) - majorInterval) < 1e-4;
    for (let i = 0; i < samples; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const da = a.z - elev;
      const db = b.z - elev;
      if ((da <= 0 && db >= 0) || (da >= 0 && db <= 0)) {
        if (da === 0 && i > 0)
          continue;
        let lo = a.u;
        let hi = b.u;
        let zlo = da;
        for (let iter = 0; iter < 32; iter++) {
          const mid = 0.5 * (lo + hi);
          const zmid = profile.fractionToPoint(mid).z - elev;
          if ((zlo <= 0 && zmid <= 0) || (zlo >= 0 && zmid >= 0)) {
            lo = mid;
            zlo = zmid;
          } else {
            hi = mid;
          }
        }
        const hit = profile.fractionToPoint(0.5 * (lo + hi));
        if (hit.x < 0.1)
          continue;
        const ringPts: Point3d[] = [];
        for (let s = 0; s <= segments; s++) {
          const theta = (2 * Math.PI * s) / segments;
          ringPts.push(Point3d.create(hit.x * Math.cos(theta), hit.x * Math.sin(theta), hit.z));
        }
        rings.push({ elevation: elev, isMajor, points: ringPts });
      }
    }
  }
  return rings;
}

// =================================================================================================
// 2. Curved & Crowned 3D Roadway Mesh + Coplanar Lane Markings (Sandbox-Portable)
// =================================================================================================

const ROADWAY_LENGTH = 180.0;

function evaluateRoadwayPoint(s: number, offset: number): Point3d {
  const yCenter = 16.0 * Math.sin((2.0 * Math.PI * s) / ROADWAY_LENGTH);
  const dyDs = 16.0 * ((2.0 * Math.PI) / ROADWAY_LENGTH) * Math.cos((2.0 * Math.PI * s) / ROADWAY_LENGTH);
  const invLen = 1.0 / Geometry.hypotenuseXY(1.0, dyDs);
  const nx = -dyDs * invLen;
  const ny = 1.0 * invLen;
  const zGrade = 2.8 * Math.sin((2.0 * Math.PI * s) / ROADWAY_LENGTH) + 3.5;
  const zCrown = -0.025 * Math.abs(offset);
  return Point3d.create(s + nx * offset, yCenter + ny * offset, zGrade + zCrown);
}

export function createRoadwayPolyface(stationSteps = 90, slabThickness = 0.8): IndexedPolyface {
  const options = StrokeOptions.createForFacets();
  options.needNormals = true;
  const builder = PolyfaceBuilder.create(options);
  const offsets = [-7.2, -3.6, 0.0, 3.6, 7.2];
  const evalBottom = (s: number, offset: number): Point3d => {
    const p = evaluateRoadwayPoint(s, offset);
    return Point3d.create(p.x, p.y, p.z - slabThickness);
  };
  for (let i = 0; i < stationSteps; i++) {
    const s0 = (ROADWAY_LENGTH * i) / stationSteps;
    const s1 = (ROADWAY_LENGTH * (i + 1)) / stationSteps;
    for (let j = 0; j < offsets.length - 1; j++) {
      builder.addQuadFacet([
        evaluateRoadwayPoint(s0, offsets[j]),
        evaluateRoadwayPoint(s1, offsets[j]),
        evaluateRoadwayPoint(s1, offsets[j + 1]),
        evaluateRoadwayPoint(s0, offsets[j + 1]),
      ]);
      builder.addQuadFacet([
        evalBottom(s0, offsets[j + 1]),
        evalBottom(s1, offsets[j + 1]),
        evalBottom(s1, offsets[j]),
        evalBottom(s0, offsets[j]),
      ]);
    }
    const leftOff = offsets[0];
    builder.addQuadFacet([
      evalBottom(s0, leftOff),
      evalBottom(s1, leftOff),
      evaluateRoadwayPoint(s1, leftOff),
      evaluateRoadwayPoint(s0, leftOff),
    ]);
    const rightOff = offsets[offsets.length - 1];
    builder.addQuadFacet([
      evaluateRoadwayPoint(s0, rightOff),
      evaluateRoadwayPoint(s1, rightOff),
      evalBottom(s1, rightOff),
      evalBottom(s0, rightOff),
    ]);
  }
  for (let j = 0; j < offsets.length - 1; j++) {
    builder.addQuadFacet([
      evalBottom(0, offsets[j]),
      evaluateRoadwayPoint(0, offsets[j]),
      evaluateRoadwayPoint(0, offsets[j + 1]),
      evalBottom(0, offsets[j + 1]),
    ]);
    builder.addQuadFacet([
      evaluateRoadwayPoint(ROADWAY_LENGTH, offsets[j]),
      evalBottom(ROADWAY_LENGTH, offsets[j]),
      evalBottom(ROADWAY_LENGTH, offsets[j + 1]),
      evaluateRoadwayPoint(ROADWAY_LENGTH, offsets[j + 1]),
    ]);
  }
  return builder.claimPolyface(true);
}

export type DepthBiasScenario = "hill" | "roadway";

const HILL_CENTER = Point3d.create(0, 0, 5);
const ROADWAY_CENTER = Point3d.create(90, 0, 3.5);

/** Shared 14 contour anchor samples (7 exposed on -X half, 7 buried beneath proposed pad/building on +X half)
 * used across all single-mode annotation occlusion scenarios so switching modes proves identical culling behavior.
 */
const SHARED_ANNOTATION_SAMPLES: readonly { readonly r: number, readonly angleDeg: number }[] = [
  // Exposed (-X) half
  { r: 8, angleDeg: 180 }, { r: 16, angleDeg: 150 }, { r: 16, angleDeg: 210 },
  { r: 26, angleDeg: 145 }, { r: 26, angleDeg: 185 }, { r: 26, angleDeg: 220 },
  { r: 32, angleDeg: 165 },
  // Buried under proposed pad / building (+X half)
  { r: 8, angleDeg: 0 }, { r: 16, angleDeg: -30 }, { r: 16, angleDeg: 30 },
  { r: 26, angleDeg: -35 }, { r: 26, angleDeg: 5 }, { r: 26, angleDeg: 40 },
  { r: 30, angleDeg: -10 },
];

/** Samples the tightest relevant pixel size on the ground (comparing the hill center against the camera's
 * look-at target clamped to the hill footprint) so zooming close to a foreground slope refines like real LOD tiles.
 */
function sampleGroundPixelSize(vp: Viewport, scenario: DepthBiasScenario): number {
  const tgt = vp.view.getTargetPoint();
  if (scenario === "roadway") {
    const roadClamped = Point3d.create(
      Geometry.clamp(tgt.x, 0, ROADWAY_LENGTH),
      Geometry.clamp(tgt.y, -24, 24),
      Geometry.clamp(tgt.z, 0, 8),
    );
    return Math.max(1e-4, Math.min(vp.getPixelSizeAtPoint(ROADWAY_CENTER), vp.getPixelSizeAtPoint(roadClamped)));
  }

  const hillClamped = Point3d.create(
    Geometry.clamp(tgt.x, -36, 36),
    Geometry.clamp(tgt.y, -36, 36),
    Geometry.clamp(tgt.z, 0, 10),
  );
  return Math.max(1e-4, Math.min(vp.getPixelSizeAtPoint(HILL_CENTER), vp.getPixelSizeAtPoint(hillClamped)));
}

/** Builds a [[DepthBias.createAdaptive]] provider configured for the given showcase scenario. */
function createScenarioAdaptiveProvider(scenario: DepthBiasScenario, tileLodScale: number, directional: boolean, forAnnotations = false): DepthBiasProvider {
  const direction = directional ? Vector3d.unitZ() : undefined;
  if (scenario === "roadway") {
    return DepthBias.createAdaptive({
      basePixels: 2.5,
      referencePoint: ROADWAY_CENTER,
      minMeters: 0.25,
      maxMeters: forAnnotations ? 1.5 : 0.65,
      maxPixels: forAnnotations ? 12.0 : 6.5,
      minSlopeScale: 0.25,
      maxSlopeScale: 2.0,
      extraPixels: forAnnotations ? 3.5 : 0.0,
      direction,
    });
  }

  const lodPx = Math.max(1.0, tileLodScale);
  return DepthBias.createAdaptive({
    basePixels: 2.2 + lodPx * 1.8,
    referencePoint: HILL_CENTER,
    minMeters: 0.35,
    maxMeters: forAnnotations ? 2.25 : 1.75,
    maxPixels: 12.0,
    minSlopeScale: 0.5,
    maxSlopeScale: 2.5,
    extraPixels: forAnnotations ? 3.5 : 0.0,
    direction,
  });
}

/** Renders a crisp pill-shaped elevation label badge into a RenderTexture.Type.Glyph texture. */
function createLabelTexture(text: string, bgColor: string, textColor: string): RenderTexture | undefined {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (!ctx)
    return undefined;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = bgColor;
  ctx.strokeStyle = textColor;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(4, 4, canvas.width - 8, canvas.height - 8, 12);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = textColor;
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
  return IModelApp.renderSystem.createTexture({ type: RenderTexture.Type.Glyph, image: { source: buffer } });
}

/** Interactive Decorator rendering depthBias and GPU annotation occlusion scenarios. */
export class DepthBiasShowcaseDecorator implements Decorator {
  public readonly useCachedDecorations = true;
  private readonly _iModel: IModelConnection;
  private readonly _hillSolid: RotationalSweep;
  private readonly _hillContours: ContourRing[];
  private readonly _roadwayMesh: IndexedPolyface;
  private readonly _labelTextures = new Map<string, RenderTexture>();
  public scenario: DepthBiasScenario = "hill";
  public drawBaseSurface: boolean;
  public enabled = true;
  public autoDepthBias = true;
  public directionalBias = true;
  public cullOccludedLabels = true;
  public lodCullFarAnnotations = true;
  public showPerBranchAnchor = true;
  public showPerBranchOrigin = false;
  public showInstanced = true;
  public showBatched = true;
  public showExistingTerrainMesh = true;
  public pixels = 4.0;
  public maxMeters = 0.0;
  public slopeScale = 0.0;
  /** Slight upward surface-normal nudge (meters) applied to contours and roadway lane markings (0 = off). */
  public normalNudge = 0.0;
  /** Separate upward surface-normal nudge (meters) applied to all annotation occlusion anchors (0 = off). */
  public annotationNudge = 0.0;
  /** Multiplier applied to the viewport's per-pixel stroking tolerance when re-stroking the existing ground mesh on view changes. */
  public tileLodScale = 1.0;
  /** Live telemetry updated on every decorate/view change for the control panel readout. */
  public lastPixelSize = 0;
  public lastStrokeTol = 0;
  public lastGroundFacets = 0;
  public lastModeSummary = "";

  public constructor(iModel: IModelConnection, drawBaseSurface: boolean = iModel.isBlankConnection()) {
    this._iModel = iModel;
    this.drawBaseSurface = drawBaseSurface;
    this._hillSolid = createCurvedHillSolidPrimitive();
    this._hillContours = generateCurvedHillContours(1.0, 5.0, 180);
    this._roadwayMesh = createRoadwayPolyface(90);
  }

  public disposeTextures(): void {
    for (const tex of this._labelTextures.values())
      tex[Symbol.dispose]();
    this._labelTextures.clear();
  }

  private getOrCreateLabelTexture(text: string): RenderTexture | undefined {
    let tex = this._labelTextures.get(text);
    if (!tex) {
      tex = createLabelTexture(text, "rgba(15, 23, 42, 0.92)", "#fde047");
      if (tex)
        this._labelTextures.set(text, tex);
    }
    return tex;
  }

  public get activeDepthBias(): DepthBias | DepthBiasProvider | undefined {
    if (!this.enabled)
      return undefined;
    if (this.autoDepthBias)
      return createScenarioAdaptiveProvider(this.scenario, this.tileLodScale, this.directionalBias, false);
    return {
      pixels: this.pixels,
      maxMeters: this.maxMeters > 0 ? this.maxMeters : undefined,
      slopeScale: this.slopeScale > 0 ? this.slopeScale : undefined,
      direction: this.directionalBias ? Vector3d.unitZ() : undefined,
    };
  }

  /** Updates live telemetry (and syncs slider preview values when autoDepthBias is enabled) without rebuilding cached branches. */
  public updateForViewport(vp: Viewport): void {
    this.lastPixelSize = sampleGroundPixelSize(vp, this.scenario);
    this.lastStrokeTol = Geometry.clamp(this.lastPixelSize * this.tileLodScale, 0.003, 2.5);
    if (this.autoDepthBias) {
      const previewProvider = createScenarioAdaptiveProvider(this.scenario, this.tileLodScale, this.directionalBias, false);
      const vz = vp.view.getZVector();
      const fit = previewProvider({
        viewZ: vz,
        isPerspective: vp.isCameraOn,
        getPixelSizeAtPoint: () => this.lastPixelSize,
      });
      if (fit) {
        this.pixels = fit.pixels;
        this.maxMeters = fit.maxMeters ?? 0;
        this.slopeScale = fit.slopeScale ?? 0;
      }
    }
  }

  /** Re-strokes the analytical hill solid using the viewport's live stroking tolerance to emulate adaptive LOD tiles. */
  private addExistingGroundMesh(context: DecorateContext, color: ColorDef): void {
    const pixelSize = sampleGroundPixelSize(context.viewport, this.scenario);
    const chordTol = Geometry.clamp(pixelSize * this.tileLodScale, 0.003, 2.5);
    this.lastPixelSize = pixelSize;
    this.lastStrokeTol = chordTol;

    const surfBuilder = context.createGraphic({ type: GraphicType.Scene });
    surfBuilder.setSymbology(color, color, 1);
    const strokeOpts = StrokeOptions.createForFacets();
    strokeOpts.chordTol = chordTol;
    strokeOpts.needNormals = true;
    const polyBuilder = PolyfaceBuilder.create(strokeOpts);
    polyBuilder.addGeometryQuery(this._hillSolid);
    const polyface = polyBuilder.claimPolyface(true);
    this.lastGroundFacets = polyface.facetCount;
    surfBuilder.addPolyface(polyface, false);
    context.addDecoration(GraphicType.Scene, surfBuilder.finish());
  }

  public decorate(context: DecorateContext): void {
    if (context.viewport.iModel !== this._iModel)
      return;

    this.updateForViewport(context.viewport);

    if (this.scenario === "roadway")
      this.decorateRoadway(context);
    else
      this.decorateHill(context);
  }

  /** Returns contour ring points, optionally nudged along the analytical surface normal to reduce required depthBias. */
  private getContourRingPoints(ring: ContourRing): Point3d[] {
    if (this.normalNudge <= 0)
      return ring.points;
    return ring.points.map((pt) => {
      const r = Geometry.hypotenuseXY(pt.x, pt.y);
      const n = curvedHillNormal(pt.x, pt.y, r);
      return Point3d.create(pt.x + n.x * this.normalNudge, pt.y + n.y * this.normalNudge, pt.z + n.z * this.normalNudge);
    });
  }

  /** Evaluates a contour anchor point nudged slightly off the surface along its analytical normal so anchors
   * don't sit at 0.000m inside decimated facets or self-occlude on contour lines.
   */
  private evaluateMarkerAnchor(r: number, angleDeg: number): { surfacePt: Point3d, anchor: Point3d } {
    const rad = Angle.degreesToRadians(angleDeg);
    const x = r * Math.cos(rad);
    const y = r * Math.sin(rad);
    const z = curvedHillElevation(r);
    const surfacePt = Point3d.create(x, y, z);
    const n = curvedHillNormal(x, y, r);
    const anchor = this.annotationNudge > 0
      ? Point3d.create(x + n.x * this.annotationNudge, y + n.y * this.annotationNudge, z + n.z * this.annotationNudge)
      : surfacePt;
    return { surfacePt, anchor };
  }

  /** Renders a list of labeled callouts using one GraphicBranch per annotation (`mode: "explicitAnchor"` or `"localOrigin"`). */
  private addLabeledCallouts(
    context: DecorateContext,
    items: readonly { readonly anchor: Point3d, readonly label: string }[],
    mode: "explicitAnchor" | "localOrigin",
  ): void {
    const halfW = 3.2;
    const halfH = 0.96;
    const leaderHeight = mode === "localOrigin" ? 4.4 : 2.8;
    const labelBias = this.getAnnotationDepthBias();
    const leaderColor = mode === "localOrigin" ? ColorDef.from(251, 146, 60) : ColorDef.from(253, 224, 71);

    for (const item of items) {
      const tex = this.getOrCreateLabelTexture(item.label);
      if (!tex)
        continue;

      const anchor = item.anchor;
      const worldLabelPos = Point3d.create(anchor.x, anchor.y, anchor.z + leaderHeight);
      const leaderBuilder = context.createGraphic({ type: GraphicType.WorldAnnotation });
      leaderBuilder.setSymbology(leaderColor, leaderColor, 2);
      const quadBuilder = context.createGraphic({
        type: GraphicType.WorldAnnotation,
        viewIndependentOrigin: worldLabelPos,
      });
      const mat = IModelApp.renderSystem.createRenderMaterial({
        diffuse: { color: ColorDef.white },
        textureMapping: { texture: tex, mode: TextureMapping.Mode.Parametric },
      });
      const gp = GraphicParams.fromSymbology(ColorDef.white, ColorDef.white, 1);
      gp.material = mat;
      quadBuilder.activateGraphicParams(gp);

      if (mode === "localOrigin") {
        const localOrigin = Point3d.create(0, 0, 0);
        const localLabelPos = Point3d.create(0, 0, leaderHeight);
        leaderBuilder.addLineString([localOrigin, localLabelPos]);
        leaderBuilder.setSymbology(leaderColor, leaderColor, 6);
        leaderBuilder.addPointString([localOrigin]);
        quadBuilder.addShape([
          Point3d.create(-halfW, -halfH, leaderHeight),
          Point3d.create(halfW, -halfH, leaderHeight),
          Point3d.create(halfW, halfH, leaderHeight),
          Point3d.create(-halfW, halfH, leaderHeight),
        ]);
      } else {
        leaderBuilder.addLineString([anchor, worldLabelPos]);
        leaderBuilder.setSymbology(leaderColor, leaderColor, 6);
        leaderBuilder.addPointString([anchor]);
        quadBuilder.addShape([
          Point3d.create(worldLabelPos.x - halfW, worldLabelPos.y - halfH, worldLabelPos.z),
          Point3d.create(worldLabelPos.x + halfW, worldLabelPos.y - halfH, worldLabelPos.z),
          Point3d.create(worldLabelPos.x + halfW, worldLabelPos.y + halfH, worldLabelPos.z),
          Point3d.create(worldLabelPos.x - halfW, worldLabelPos.y + halfH, worldLabelPos.z),
        ]);
      }

      const labelBranch = new GraphicBranch(true);
      labelBranch.add(leaderBuilder.finish());
      labelBranch.add(quadBuilder.finish());
      context.addDecoration(
        GraphicType.WorldAnnotation,
        context.createGraphicBranch(
          labelBranch,
          mode === "localOrigin" ? Transform.createTranslation(anchor) : Transform.createIdentity(),
          {
            depthBias: labelBias,
            cullWhenOccluded: !this.cullOccludedLabels ? false : (mode === "explicitAnchor" ? { anchor } : true),
          },
        ),
      );
    }
  }

  private decorateRoadway(context: DecorateContext): void {
    this.lastModeSummary = "Roadway markings + station callouts/pins/flags under overpass";
    // 1. Base asphalt roadway + overpass bridge ONLY in BlankConnection fallback mode (real .bim provides them as iModel elements!)
    if (this.drawBaseSurface) {
      this.lastGroundFacets = this._roadwayMesh.facetCount;
      const roadBuilder = context.createGraphic({ type: GraphicType.Scene });
      const asphalt = ColorDef.from(58, 62, 68);
      roadBuilder.setSymbology(asphalt, asphalt, 1);
      roadBuilder.addPolyface(this._roadwayMesh, false);
      const deckColor = ColorDef.from(156, 163, 175);
      roadBuilder.setSymbology(ColorDef.from(82, 88, 96), deckColor, 1);
      const deckBox = Box.createRange(Range3d.createXYZXYZ(80, -24, 9.2, 104, 24, 10.8), true);
      if (deckBox)
        roadBuilder.addSolidPrimitive(deckBox);
      const southPier = Box.createRange(Range3d.createXYZXYZ(89, -18, 0.0, 95, -13, 9.2), true);
      const northPier = Box.createRange(Range3d.createXYZXYZ(89, 13, 0.0, 95, 18, 9.2), true);
      if (southPier)
        roadBuilder.addSolidPrimitive(southPier);
      if (northPier)
        roadBuilder.addSolidPrimitive(northPier);
      context.addDecoration(GraphicType.Scene, roadBuilder.finish());
    } else {
      this.lastGroundFacets = 0;
    }

    // 2. Lane markings & crosswalk decals in a depth-biased GraphicBranch (optionally nudged along roadway surface normal)
    const markBuilder = context.createGraphic({ type: GraphicType.Scene });
    const yellow = ColorDef.from(255, 205, 0);
    const white = ColorDef.from(250, 250, 250);
    const markNudge = this.normalNudge;

    const evalRoadNormalPt = (s: number, offset: number, dist: number): Point3d => {
      const p = evaluateRoadwayPoint(s, offset);
      if (dist <= 0)
        return p;
      const ps = evaluateRoadwayPoint(Math.min(ROADWAY_LENGTH, s + 0.1), offset);
      const po = evaluateRoadwayPoint(s, offset + 0.1);
      const tangentS = Vector3d.createStartEnd(p, ps);
      const tangentO = Vector3d.createStartEnd(p, po);
      const normal = tangentS.crossProduct(tangentO).normalize() ?? Vector3d.unitZ();
      if (normal.z < 0)
        normal.scaleInPlace(-1);
      return Point3d.create(p.x + normal.x * dist, p.y + normal.y * dist, p.z + normal.z * dist);
    };
    const evalMarkPt = (s: number, offset: number): Point3d => evalRoadNormalPt(s, offset, markNudge);

    const sampleLine = (offset: number): Point3d[] => {
      const pts: Point3d[] = [];
      for (let i = 0; i <= 180; i++)
        pts.push(evalMarkPt((ROADWAY_LENGTH * i) / 180, offset));
      return pts;
    };

    markBuilder.setSymbology(yellow, yellow, 3);
    markBuilder.addLineString(sampleLine(-0.14));
    markBuilder.addLineString(sampleLine(0.14));

    markBuilder.setSymbology(white, white, 2);
    markBuilder.addLineString(sampleLine(-6.85));
    markBuilder.addLineString(sampleLine(6.85));

    markBuilder.setSymbology(white, white, 1);
    for (const laneOffset of [-3.6, 3.6]) {
      for (let s = 4.0; s + 3.5 < ROADWAY_LENGTH - 4.0; s += 9.0) {
        if (Math.abs(s - 55) < 6 || Math.abs(s - 125) < 6)
          continue;
        markBuilder.addShape([
          evalMarkPt(s, laneOffset - 0.12),
          evalMarkPt(s + 3.5, laneOffset - 0.12),
          evalMarkPt(s + 3.5, laneOffset + 0.12),
          evalMarkPt(s, laneOffset + 0.12),
        ]);
      }
    }
    for (const station of [55.0, 125.0]) {
      for (let t = -6.0; t <= 5.4; t += 1.2) {
        markBuilder.addShape([
          evalMarkPt(station - 1.6, t),
          evalMarkPt(station + 1.6, t),
          evalMarkPt(station + 1.6, t + 0.65),
          evalMarkPt(station - 1.6, t + 0.65),
        ]);
      }
    }

    const branch = new GraphicBranch(true);
    branch.add(markBuilder.finish());
    context.addDecoration(
      GraphicType.Scene,
      context.createGraphicBranch(branch, Transform.createIdentity(), { depthBias: this.activeDepthBias }),
    );

    // 3. Roadway WorldAnnotation callouts, instanced shoulder milepost pins, and batched non-locatable lane flags
    // (Stations 85..100 sit directly beneath the overpass bridge deck so GPU occlusion can be inspected while orbiting!)
    if (this.lodCullFarAnnotations && this.lastPixelSize > 0.85) {
      this.lastModeSummary = "Roadway annotations hidden by far-zoom LOD (> 0.85 m/px)";
      return;
    }

    const activeModes: string[] = [];
    const annotOffset = this.annotationNudge;
    const stationItems: { anchor: Point3d, label: string }[] = [];
    for (let s = 20; s <= 160; s += 20) {
      stationItems.push({
        anchor: evalRoadNormalPt(s, 0, annotOffset),
        label: `STA ${Math.floor(s / 100)}+${String(s % 100).padStart(2, "0")}`,
      });
    }
    if (this.showPerBranchAnchor) {
      activeModes.push("anchor");
      this.addLabeledCallouts(context, stationItems, "explicitAnchor");
    }
    if (this.showPerBranchOrigin) {
      activeModes.push("origin");
      this.addLabeledCallouts(context, stationItems, "localOrigin");
    }
    if (this.showInstanced) {
      activeModes.push("instanced");
      const instAnchors: Point3d[] = [];
      for (let s = 15; s <= 165; s += 15)
        instAnchors.push(evalRoadNormalPt(s, 5.5, annotOffset));
      this.addInstancedAnnotations(context, instAnchors);
    }
    if (this.showBatched) {
      activeModes.push("batched");
      const batchAnchors: Point3d[] = [];
      for (let s = 15; s <= 165; s += 15)
        batchAnchors.push(evalRoadNormalPt(s, -5.5, annotOffset));
      this.addBatchedAnnotations(context, batchAnchors);
    }
    this.lastModeSummary = activeModes.length > 0 ? `Roadway + Overpass [${activeModes.join(", ")}]` : "Roadway + Overpass (markings only)";
  }

  /** Helper to compute annotation depthBias (uses DepthBias.createAdaptive when autoDepthBias is enabled). */
  private getAnnotationDepthBias(): DepthBias | DepthBiasProvider {
    const direction = this.directionalBias ? Vector3d.unitZ() : undefined;
    if (!this.enabled)
      return { pixels: 3, direction };
    if (this.autoDepthBias)
      return createScenarioAdaptiveProvider(this.scenario, this.tileLodScale, this.directionalBias, true);
    const slopeMargin = Math.ceil(this.slopeScale);
    const cap = this.maxMeters > 0 ? Math.max(this.maxMeters + 0.5, 2.0) : undefined;
    return {
      pixels: this.pixels + 2.5 + slopeMargin,
      maxMeters: cap,
      direction,
    };
  }

  /** Mode 3: Single-draw-call instanced annotations via `RenderInstances` (per-instance transform origin tested automatically on GPU). */
  private addInstancedAnnotations(context: DecorateContext, anchors: readonly Point3d[]): void {
    const pinTemplateBuilder = context.createGraphic({ type: GraphicType.WorldAnnotation });
    const pinGreen = ColorDef.from(52, 211, 153);
    const pinBorder = ColorDef.from(236, 253, 245);
    pinTemplateBuilder.setSymbology(pinBorder, pinBorder, 2);
    pinTemplateBuilder.addLineString([Point3d.create(0, 0, 0), Point3d.create(0, 0, 2.4)]);
    pinTemplateBuilder.setSymbology(pinBorder, pinBorder, 6);
    pinTemplateBuilder.addPointString([Point3d.create(0, 0, 0)]);
    pinTemplateBuilder.setSymbology(pinBorder, pinGreen, 1);
    pinTemplateBuilder.addShape([
      Point3d.create(-1.0, 0, 2.4),
      Point3d.create(0, 0, 3.4),
      Point3d.create(1.0, 0, 2.4),
      Point3d.create(0, 0, 1.4),
    ]);
    pinTemplateBuilder.addShape([
      Point3d.create(-0.95, 0, 2.4),
      Point3d.create(0, -0.95, 2.4),
      Point3d.create(0.95, 0, 2.4),
      Point3d.create(0, 0.95, 2.4),
    ]);
    const pinTemplate = pinTemplateBuilder.finishTemplate();
    const instancesBuilder = RenderInstancesParamsBuilder.create({});
    for (const anchor of anchors)
      instancesBuilder.add({ transform: Transform.createTranslation(anchor) });
    const renderInstances = IModelApp.renderSystem.createRenderInstances(instancesBuilder.finish());
    if (renderInstances) {
      const instancedGraphic = IModelApp.renderSystem.createGraphicFromTemplate({ template: pinTemplate, instances: renderInstances });
      const instBranch = new GraphicBranch(true);
      instBranch.add(instancedGraphic);
      context.addDecoration(
        GraphicType.WorldAnnotation,
        context.createGraphicBranch(instBranch, Transform.createIdentity(), {
          depthBias: this.getAnnotationDepthBias(),
          cullWhenOccluded: this.cullOccludedLabels,
        }),
      );
    }
  }

  /** Mode 4: Single-draw-call non-locatable batched annotations via `builder.activateOcclusionAnchor(anchor)` (zero transientIds/pickable boilerplate!). */
  private addBatchedAnnotations(context: DecorateContext, anchors: readonly Point3d[]): void {
    if (anchors.length === 0)
      return;
    const batchBuilder = context.createGraphic({
      type: GraphicType.WorldAnnotation,
      preserveOrder: false,
    });
    const flagBlue = ColorDef.from(56, 189, 248);
    const flagAccent = ColorDef.from(224, 242, 254);
    for (const a of anchors) {
      batchBuilder.activateOcclusionAnchor(a);
      batchBuilder.setSymbology(flagAccent, flagAccent, 2);
      batchBuilder.addLineString([a, Point3d.create(a.x, a.y, a.z + 2.4)]);
      batchBuilder.setSymbology(flagAccent, flagAccent, 6);
      batchBuilder.addPointString([a]);
      batchBuilder.setSymbology(flagBlue, flagBlue, 1);
      batchBuilder.addShape([
        Point3d.create(a.x, a.y, a.z + 1.6),
        Point3d.create(a.x + 2.0, a.y, a.z + 2.15),
        Point3d.create(a.x, a.y, a.z + 2.7),
      ]);
      batchBuilder.addShape([
        Point3d.create(a.x - 0.9, a.y, a.z + 2.4),
        Point3d.create(a.x, a.y - 0.9, a.z + 2.4),
        Point3d.create(a.x + 0.9, a.y, a.z + 2.4),
        Point3d.create(a.x, a.y + 0.9, a.z + 2.4),
      ]);
    }
    const batchBranch = new GraphicBranch(true);
    batchBranch.add(batchBuilder.finish());
    context.addDecoration(
      GraphicType.WorldAnnotation,
      context.createGraphicBranch(batchBranch, Transform.createIdentity(), {
        depthBias: this.getAnnotationDepthBias(),
        cullWhenOccluded: this.cullOccludedLabels,
      }),
    );
  }

  /** Hill + Building showcase: analytical contours + toggleable WorldAnnotation modes (Explicit Anchor, Local Origin, Instanced, Batched). */
  private decorateHill(context: DecorateContext): void {
    // 1. Optional existing terrain surface ONLY in BlankConnection fallback mode (real .bim provides adaptive LOD tiles!)
    if (this.drawBaseSurface && this.showExistingTerrainMesh)
      this.addExistingGroundMesh(context, ColorDef.from(74, 108, 86));
    else
      this.lastGroundFacets = 0;

    // 2. Existing terrain contour lines (depth-buffered against proposed pad/building, with optional normal nudge)
    const contourBuilder = context.createGraphic({ type: GraphicType.Scene });
    const majorColor = ColorDef.from(255, 220, 30);
    const minorColor = ColorDef.from(0, 220, 240);
    for (const ring of this._hillContours) {
      contourBuilder.setSymbology(ring.isMajor ? majorColor : minorColor, ring.isMajor ? majorColor : minorColor, ring.isMajor ? 3 : 2);
      contourBuilder.addLineString(this.getContourRingPoints(ring));
    }
    const contourBranch = new GraphicBranch(true);
    contourBranch.add(contourBuilder.finish());
    context.addDecoration(
      GraphicType.Scene,
      context.createGraphicBranch(contourBranch, Transform.createIdentity(), { depthBias: this.activeDepthBias }),
    );

    // 3. Raised Proposed Grading Pad + Building ONLY in BlankConnection fallback mode (real .bim contains them as iModel elements!)
    if (this.drawBaseSurface) {
      const proposedBuilder = context.createGraphic({ type: GraphicType.Scene });
      const padColor = ColorDef.from(172, 162, 146);
      proposedBuilder.setSymbology(ColorDef.from(90, 86, 78), padColor, 1);
      const padBox = Box.createRange(Range3d.createXYZXYZ(2, -32, 10.5, 34, 32, 12.0), true);
      if (padBox)
        proposedBuilder.addSolidPrimitive(padBox);
      const buildingColor = ColorDef.from(115, 134, 158);
      proposedBuilder.setSymbology(ColorDef.from(60, 72, 88), buildingColor, 1);
      const buildingBox = Box.createRange(Range3d.createXYZXYZ(10, -14, 12.0, 28, 14, 21.0), true);
      if (buildingBox)
        proposedBuilder.addSolidPrimitive(buildingBox);
      context.addDecoration(GraphicType.Scene, proposedBuilder.finish());
    }

    // CPU LOD distance cutoff: hide dense annotations when zoomed very far out (> 0.65 m/px)
    if (this.lodCullFarAnnotations && this.lastPixelSize > 0.65) {
      this.lastModeSummary = "Annotations hidden by far-zoom LOD (> 0.65 m/px)";
      return;
    }

    const activeModes: string[] = [];
    const calloutItems = SHARED_ANNOTATION_SAMPLES.map((s) => {
      const { surfacePt, anchor } = this.evaluateMarkerAnchor(s.r, s.angleDeg);
      return { anchor, label: `EL ${surfacePt.z.toFixed(1)}` };
    });

    if (this.showPerBranchAnchor) {
      activeModes.push("anchor");
      this.addLabeledCallouts(context, calloutItems, "explicitAnchor");
    }
    if (this.showPerBranchOrigin) {
      activeModes.push("origin");
      this.addLabeledCallouts(context, calloutItems, "localOrigin");
    }
    if (this.showInstanced) {
      activeModes.push("instanced");
      const instAnchors: Point3d[] = [];
      for (let i = 0; i < 20; i++) {
        const deg = (360 * i) / 20 + 9;
        const r = i % 2 === 0 ? 12 : 22;
        const { surfacePt, anchor } = this.evaluateMarkerAnchor(r, deg);
        if (surfacePt.x > -2 && surfacePt.x < 5)
          continue;
        instAnchors.push(anchor);
      }
      this.addInstancedAnnotations(context, instAnchors);
    }
    if (this.showBatched) {
      activeModes.push("batched");
      const batchAnchors: Point3d[] = [];
      for (let i = 0; i < 16; i++) {
        const deg = (360 * i) / 16 + 11;
        const r = i % 2 === 0 ? 14 : 24;
        const { surfacePt, anchor } = this.evaluateMarkerAnchor(r, deg);
        if (surfacePt.x > -2 && surfacePt.x < 5)
          continue;
        batchAnchors.push(anchor);
      }
      this.addBatchedAnnotations(context, batchAnchors);
    }
    this.lastModeSummary = activeModes.length > 0 ? `Hill + Building [${activeModes.join(", ")}]` : "Hill + Building (contours only)";
  }
}

function positionCameraForScenario(vp: Viewport, scenario: DepthBiasScenario): void {
  const view = vp.view as SpatialViewState;
  if (scenario === "roadway") {
    view.lookAt({
      eyePoint: Point3d.create(12, -26, 20),
      targetPoint: Point3d.create(88, 2, 6.0),
      upVector: Vector3d.unitZ(),
      lensAngle: Angle.createDegrees(44),
    });
  } else {
    view.lookAt({
      eyePoint: Point3d.create(-24, -68, 56),
      targetPoint: Point3d.create(4, 0, 8),
      upVector: Vector3d.unitZ(),
      lensAngle: Angle.createDegrees(44),
    });
  }
  vp.synchWithView();
}

/** Opens the interactive Depth Bias Example inside display-test-app (attaching directly over a real .bim's tiles if one is open). */
export async function openDepthBiasExample(viewer: Viewer, initialScenario?: DepthBiasScenario): Promise<void> {
  const vp = viewer.viewport;
  const existingPanel = vp.parentDiv.querySelector("[data-depth-bias-panel='true']");
  if (existingPanel)
    return;

  const view = vp.view as SpatialViewState;
  const isBlank = vp.iModel.isBlankConnection();
  view.viewFlags = view.viewFlags.override({
    renderMode: RenderMode.SmoothShade,
    visibleEdges: false,
    lighting: true,
    acsTriad: false,
    grid: false,
  });
  if (isBlank) {
    view.displayStyle.backgroundColor = ColorDef.from(24, 30, 38);
    view.displayStyle.environment = view.displayStyle.environment.withDisplay({ sky: true });
    view.displayStyle.environment = view.displayStyle.environment.clone({
      sky: SkyBox.fromJSON({
        twoColor: true,
        skyColor: ColorDef.from(30, 41, 59).toJSON(),
        groundColor: ColorDef.from(15, 23, 42).toJSON(),
      }),
    });
  }

  const decorator = new DepthBiasShowcaseDecorator(vp.iModel, isBlank);
  const nameLower = (vp.iModel.name ?? "").toLowerCase();
  if (initialScenario) {
    decorator.scenario = initialScenario;
  } else if (nameLower.includes("roadway")) {
    decorator.scenario = "roadway";
    decorator.pixels = 2.5;
  }
  const dropDecorator = IModelApp.viewManager.addDecorator(decorator);
  positionCameraForScenario(vp, decorator.scenario);
  decorator.updateForViewport(vp);

  // Floating interactive control panel
  const panel = document.createElement("div");
  panel.setAttribute("data-depth-bias-panel", "true");
  panel.style.cssText = "position:absolute;top:12px;right:12px;z-index:20;background:rgba(15,23,42,0.92);color:#f8fafc;padding:12px 14px;border-radius:8px;font:12px Segoe UI,sans-serif;border:1px solid #334155;width:300px;";
  panel.innerHTML = `
    <div style="font-weight:700;margin-bottom:4px;font-size:13px;">Depth Bias &amp; WorldAnnotation Occlusion</div>
    <div style="margin-bottom:6px;font-size:11px;color:#94a3b8;">Source: ${isBlank ? "BlankConnection (emulated LOD)" : `Real iModel (${vp.iModel.name})`}</div>
    <div style="display:flex;gap:6px;margin-bottom:8px;">
      <button id="db-load-hill" style="flex:1;background:${decorator.scenario === "hill" ? "#1e3a5f" : "#1e293b"};color:#e0f2fe;border:1px solid ${decorator.scenario === "hill" ? "#38bdf8" : "#64748b"};border-radius:4px;padding:4px 6px;font-size:11px;cursor:pointer;">Hill + Building (.bim)</button>
      <button id="db-load-road" style="flex:1;background:${decorator.scenario === "roadway" ? "#1e3a5f" : "#1e293b"};color:#f1f5f9;border:1px solid ${decorator.scenario === "roadway" ? "#38bdf8" : "#64748b"};border-radius:4px;padding:4px 6px;font-size:11px;cursor:pointer;">Roadway + Overpass (.bim)</button>
    </div>
    <div style="font-size:11px;font-weight:600;color:#94a3b8;margin-bottom:4px;">WorldAnnotation Modes</div>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
      <input id="db-mode-anchor" type="checkbox" checked /> Per-Branch (Explicit Anchor — yellow)
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
      <input id="db-mode-origin" type="checkbox" /> Per-Branch (Local Origin — orange)
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
      <input id="db-mode-inst" type="checkbox" checked /> Instanced (RenderInstances — green)
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:7px;">
      <input id="db-mode-batch" type="checkbox" checked /> Batched (occlusionAnchors — blue)
    </label>
    <div style="font-size:11px;font-weight:600;color:#94a3b8;margin-bottom:4px;">Occlusion &amp; Depth Bias</div>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
      <input id="db-cull" type="checkbox" checked /> GPU cullWhenOccluded (WorldAnnotation)
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
      <input id="db-lod-cull" type="checkbox" checked /> Hide annotations at far zoom (LOD)
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
      <input id="db-enabled" type="checkbox" checked /> Enable depthBias
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
      <input id="db-auto" type="checkbox" checked /> Auto depthBias (zoom-fit)
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:5px;">
      <input id="db-dir" type="checkbox" checked /> Directional bias (+Z up — hides underside)
    </label>
    ${isBlank ? `<label id="db-existing-row" style="display:flex;align-items:center;gap:6px;margin-bottom:5px;">
      <input id="db-existing" type="checkbox" checked /> Show existing terrain mesh
    </label>` : ""}
    <label style="display:block;margin-bottom:4px;">Pixels: <span id="db-px-val">${decorator.pixels.toFixed(1)}</span>
      <input id="db-px" type="range" min="0" max="12" step="0.5" value="${decorator.pixels}" style="width:100%;" />
    </label>
    <label style="display:block;margin-bottom:4px;">Max meters cap (0 = off): <span id="db-cap-val">${decorator.maxMeters.toFixed(2)}</span>
      <input id="db-cap" type="range" min="0" max="5" step="0.25" value="${decorator.maxMeters}" style="width:100%;" />
    </label>
    <label style="display:block;margin-bottom:4px;">Slope scale: <span id="db-slope-val">${decorator.slopeScale.toFixed(2)}</span>
      <input id="db-slope" type="range" min="0" max="4" step="0.25" value="${decorator.slopeScale}" style="width:100%;" />
    </label>
    <label id="db-nudge-row" style="display:block;margin-bottom:4px;">Contour/marking nudge (m): <span id="db-nudge-val">${decorator.normalNudge.toFixed(2)}</span>
      <input id="db-nudge" type="range" min="0" max="0.25" step="0.01" value="${decorator.normalNudge}" style="width:100%;" />
    </label>
    <label style="display:block;margin-bottom:6px;">Annotation anchor nudge (m): <span id="db-annot-nudge-val">${decorator.annotationNudge.toFixed(2)}</span>
      <input id="db-annot-nudge" type="range" min="0" max="0.50" step="0.02" value="${decorator.annotationNudge}" style="width:100%;" />
    </label>
    ${isBlank ? `<label id="db-lod-row" style="display:block;margin-bottom:8px;">Ground tile LOD scale (px): <span id="db-lod-val">${decorator.tileLodScale.toFixed(2)}</span>
      <input id="db-lod" type="range" min="0.25" max="4.0" step="0.25" value="${decorator.tileLodScale}" style="width:100%;" />
    </label>` : ""}
    <div id="db-telemetry" style="font:11px Consolas,monospace;color:#cbd5e1;background:#0f172a;border:1px solid #334155;border-radius:4px;padding:6px 8px;line-height:1.45;white-space:pre-line;"></div>
  `;
  for (const type of ["mousedown", "mouseup", "mousemove", "mouseover", "mouseout", "wheel", "touchstart", "touchend", "touchcancel", "touchmove", "contextmenu", "selectstart", "keydown", "keyup"])
    panel.addEventListener(type, (event) => event.stopPropagation());

  vp.parentDiv.appendChild(panel);

  const loadHillBtn = panel.querySelector("#db-load-hill") as HTMLButtonElement;
  const loadRoadBtn = panel.querySelector("#db-load-road") as HTMLButtonElement;
  const modeAnchorEl = panel.querySelector("#db-mode-anchor") as HTMLInputElement;
  const modeOriginEl = panel.querySelector("#db-mode-origin") as HTMLInputElement;
  const modeInstEl = panel.querySelector("#db-mode-inst") as HTMLInputElement;
  const modeBatchEl = panel.querySelector("#db-mode-batch") as HTMLInputElement;
  const enabledEl = panel.querySelector("#db-enabled") as HTMLInputElement;
  const autoEl = panel.querySelector("#db-auto") as HTMLInputElement;
  const dirEl = panel.querySelector("#db-dir") as HTMLInputElement;
  const cullEl = panel.querySelector<HTMLInputElement>("#db-cull");
  const lodCullEl = panel.querySelector<HTMLInputElement>("#db-lod-cull");
  const nudgeEl = panel.querySelector<HTMLInputElement>("#db-nudge");
  const nudgeVal = panel.querySelector<HTMLSpanElement>("#db-nudge-val");
  const annotNudgeEl = panel.querySelector<HTMLInputElement>("#db-annot-nudge");
  const annotNudgeVal = panel.querySelector<HTMLSpanElement>("#db-annot-nudge-val");
  const existingRow = panel.querySelector<HTMLLabelElement>("#db-existing-row");
  const existingEl = panel.querySelector<HTMLInputElement>("#db-existing");
  const pxEl = panel.querySelector("#db-px") as HTMLInputElement;
  const pxVal = panel.querySelector("#db-px-val") as HTMLSpanElement;
  const capEl = panel.querySelector("#db-cap") as HTMLInputElement;
  const capVal = panel.querySelector("#db-cap-val") as HTMLSpanElement;
  const slopeEl = panel.querySelector("#db-slope") as HTMLInputElement;
  const slopeVal = panel.querySelector("#db-slope-val") as HTMLSpanElement;
  const lodRow = panel.querySelector<HTMLLabelElement>("#db-lod-row");
  const lodEl = panel.querySelector<HTMLInputElement>("#db-lod");
  const lodVal = panel.querySelector<HTMLSpanElement>("#db-lod-val");
  const telemetryEl = panel.querySelector("#db-telemetry") as HTMLDivElement;

  const syncPanelFromDecorator = () => {
    const manualDisabled = !decorator.enabled || decorator.autoDepthBias;
    pxEl.disabled = manualDisabled;
    capEl.disabled = manualDisabled;
    slopeEl.disabled = manualDisabled;
    pxEl.value = String(decorator.pixels);
    pxVal.textContent = decorator.pixels.toFixed(1);
    capEl.value = String(decorator.maxMeters);
    capVal.textContent = decorator.maxMeters.toFixed(2);
    slopeEl.value = String(decorator.slopeScale);
    slopeVal.textContent = decorator.slopeScale.toFixed(2);

    const isHill = decorator.scenario === "hill";
    if (lodRow)
      lodRow.style.display = isHill ? "block" : "none";
    if (existingRow)
      existingRow.style.display = isHill ? "flex" : "none";

    const biasStr = decorator.enabled
      ? `${decorator.pixels.toFixed(1)}px${decorator.maxMeters > 0 ? ` cap ${decorator.maxMeters.toFixed(2)}m` : ""}${decorator.slopeScale > 0 ? ` slope ${decorator.slopeScale.toFixed(2)}` : ""}${decorator.autoDepthBias ? " (auto)" : ""}`
      : "disabled";
    const facetsStr = decorator.lastGroundFacets > 0 ? ` (${decorator.lastGroundFacets} facets)` : "";
    telemetryEl.textContent =
      `${decorator.lastModeSummary || decorator.scenario}\n` +
      `Pixel: ${decorator.lastPixelSize.toFixed(3)}m | Stroke: ${decorator.lastStrokeTol.toFixed(3)}m${facetsStr}\n` +
      `Bias: ${biasStr}`;
  };

  const refresh = () => {
    decorator.updateForViewport(vp);
    vp.invalidateCachedDecorations(decorator);
    vp.renderFrame();
    syncPanelFromDecorator();
  };

  // With DepthBias.createAdaptive evaluated at bind time, real .bim views NEVER need to invalidate cached decorations
  // on zoom/orbit unless far-zoom LOD visibility crosses its threshold (or BlankConnection re-strokes its emulated ground).
  let lastLodHidden = false;
  const dropViewChanged = vp.onViewChanged.addListener(() => {
    decorator.updateForViewport(vp);
    const lodCutoff = decorator.scenario === "roadway" ? 0.85 : 0.65;
    const lodHidden = decorator.lodCullFarAnnotations && decorator.lastPixelSize > lodCutoff;
    if (isBlank || lodHidden !== lastLodHidden) {
      lastLodHidden = lodHidden;
      vp.invalidateCachedDecorations(decorator);
    }
    syncPanelFromDecorator();
  });

  const openSnapshot = async (kind: "curvedSurface" | "roadway", targetScenario: DepthBiasScenario) => {
    loadHillBtn.disabled = true;
    loadRoadBtn.disabled = true;
    telemetryEl.textContent = `Creating & opening real ${kind} .bim snapshot...`;
    try {
      const fileName = await DtaRpcInterface.getClient().createDepthBiasSnapshot(kind);
      dropViewChanged();
      dropDecorator();
      decorator.disposeTextures();
      panel.remove();
      await viewer.openFile(fileName);
      await openDepthBiasExample(viewer, targetScenario);
    } catch (err) {
      loadHillBtn.disabled = false;
      loadRoadBtn.disabled = false;
      if (isBlank) {
        decorator.scenario = targetScenario;
        positionCameraForScenario(vp, decorator.scenario);
        refresh();
      } else {
        telemetryEl.textContent = `Failed to load .bim: ${String(err)}`;
      }
    }
  };
  loadHillBtn.onclick = () => {
    void openSnapshot("curvedSurface", "hill");
  };
  loadRoadBtn.onclick = () => {
    void openSnapshot("roadway", "roadway");
  };
  modeAnchorEl.onchange = () => {
    decorator.showPerBranchAnchor = modeAnchorEl.checked;
    refresh();
  };
  modeOriginEl.onchange = () => {
    decorator.showPerBranchOrigin = modeOriginEl.checked;
    refresh();
  };
  modeInstEl.onchange = () => {
    decorator.showInstanced = modeInstEl.checked;
    refresh();
  };
  modeBatchEl.onchange = () => {
    decorator.showBatched = modeBatchEl.checked;
    refresh();
  };
  enabledEl.onchange = () => {
    decorator.enabled = enabledEl.checked;
    refresh();
  };
  autoEl.onchange = () => {
    decorator.autoDepthBias = autoEl.checked;
    refresh();
  };
  dirEl.onchange = () => {
    decorator.directionalBias = dirEl.checked;
    refresh();
  };
  if (cullEl) {
    cullEl.onchange = () => {
      decorator.cullOccludedLabels = cullEl.checked;
      refresh();
    };
  }
  if (lodCullEl) {
    lodCullEl.onchange = () => {
      decorator.lodCullFarAnnotations = lodCullEl.checked;
      refresh();
    };
  }
  if (nudgeEl && nudgeVal) {
    nudgeEl.oninput = () => {
      decorator.normalNudge = parseFloat(nudgeEl.value);
      nudgeVal.textContent = decorator.normalNudge.toFixed(2);
      refresh();
    };
  }
  if (annotNudgeEl && annotNudgeVal) {
    annotNudgeEl.oninput = () => {
      decorator.annotationNudge = parseFloat(annotNudgeEl.value);
      annotNudgeVal.textContent = decorator.annotationNudge.toFixed(2);
      refresh();
    };
  }
  if (existingEl) {
    existingEl.onchange = () => {
      decorator.showExistingTerrainMesh = existingEl.checked;
      refresh();
    };
  }
  pxEl.oninput = () => {
    decorator.pixels = parseFloat(pxEl.value);
    refresh();
  };
  capEl.oninput = () => {
    decorator.maxMeters = parseFloat(capEl.value);
    refresh();
  };
  slopeEl.oninput = () => {
    decorator.slopeScale = parseFloat(slopeEl.value);
    refresh();
  };
  if (lodEl && lodVal) {
    lodEl.oninput = () => {
      decorator.tileLodScale = parseFloat(lodEl.value);
      lodVal.textContent = decorator.tileLodScale.toFixed(2);
      refresh();
    };
  }

  refresh();

  vp.onDisposed.addOnce(() => {
    dropViewChanged();
    dropDecorator();
    decorator.disposeTextures();
    panel.remove();
  });
}
