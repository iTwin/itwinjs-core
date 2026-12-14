/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import {
  Angle, BSplineCurve3d, Geometry, IndexedPolyface, LineString3d, Path, Point3d, PolyfaceBuilder, Range3d, Ray3d,
  RotationalSweep, StrokeOptions, Vector3d,
} from "@itwin/core-geometry";

/** Radial elevation profile z(r) for the analytical curved hill:
 * central crest at r=0 (z=10m), deep concave annular valley at r=18m (z=0m), outer crest at r=36m (z=10m).
 * The concave annular valley causes coarse LOD tile chords to bridge ABOVE the true analytical surface,
 * burying exact analytical contours unless eye-space depth bias is applied.
 */
export function curvedHillElevation(r: number): number {
  return 5.0 * Math.cos((Math.PI * r) / 18.0) + 5.0;
}

/** Creates the smooth BSplineCurve3d radial profile in the XZ plane for r in [0, 36m]. */
export function createCurvedHillProfileCurve(): BSplineCurve3d {
  const sampleCount = 73;
  const maxRadius = 36.0;
  const pts: Point3d[] = [];
  for (let i = 0; i < sampleCount; i++) {
    const r = (maxRadius * i) / (sampleCount - 1);
    pts.push(Point3d.create(r, 0, curvedHillElevation(r)));
  }
  const curve = BSplineCurve3d.createUniformKnots(pts, 4);
  if (!curve)
    throw new Error("Failed to create BSplineCurve3d profile for curved hill");
  return curve;
}

/** Creates a genuine analytical SolidPrimitive (RotationalSweep) of the undulating curved hill.
 * Because it is stored in the iModel as an analytical SolidPrimitive (not a pre-tessellated mesh),
 * iTwin's tile generator tessellates it at different chord tolerances for different zoom levels.
 */
export function createCurvedHillSolidPrimitive(): RotationalSweep {
  const profileCurve = createCurvedHillProfileCurve();
  const contour = Path.create(profileCurve);
  const axis = Ray3d.create(Point3d.createZero(), Vector3d.unitZ());
  const sweep = RotationalSweep.create(contour, axis, Angle.createDegrees(360), false);
  if (!sweep)
    throw new Error("Failed to create RotationalSweep SolidPrimitive");
  return sweep;
}

export interface AnalyticalContourRing {
  readonly elevation: number;
  readonly isMajor: boolean;
  readonly points: Point3d[];
}

/** Computes exact analytical elevation contour rings directly on the BSplineCurve3d profile of the
 * RotationalSweep SolidPrimitive (0.000m geometric offset from the analytical surface).
 */
export function generateCurvedHillContours(interval = 1.0, majorInterval = 5.0, segmentsPerRing = 180): AnalyticalContourRing[] {
  const profile = createCurvedHillProfileCurve();
  const rings: AnalyticalContourRing[] = [];

  // Sample the profile densely and refine every crossing of Z = elevation via bisection to < 1e-9 m.
  const samples = 360;
  const samplePts: { u: number; r: number; z: number }[] = [];
  for (let i = 0; i <= samples; i++) {
    const u = i / samples;
    const pt = profile.fractionToPoint(u);
    samplePts.push({ u, r: pt.x, z: pt.z });
  }

  for (let elev = interval; elev < 10.0 - 1e-4; elev += interval) {
    const isMajor = Math.abs(elev % majorInterval) < 1e-4 || Math.abs((elev % majorInterval) - majorInterval) < 1e-4;
    for (let i = 0; i < samples; i++) {
      const a = samplePts[i];
      const b = samplePts[i + 1];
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
        const radius = hit.x;
        if (radius < 0.1)
          continue;

        const pts: Point3d[] = [];
        for (let s = 0; s <= segmentsPerRing; s++) {
          const theta = (2 * Math.PI * s) / segmentsPerRing;
          pts.push(Point3d.create(radius * Math.cos(theta), radius * Math.sin(theta), hit.z));
        }
        rings.push({ elevation: elev, isMajor, points: pts });
      }
    }
  }

  return rings;
}

export const CURVED_HILL_RANGE = Range3d.createXYZXYZ(-38, -38, -1, 38, 38, 12);

// =================================================================================================
// Scenario 2: Curved & Crowned 3D Roadway Mesh + Strictly Coplanar Lane Markings (0.000m lift)
// =================================================================================================

export const ROADWAY_LENGTH = 180.0;
export const ROADWAY_HALF_WIDTH = 7.2; // 2 lanes each direction + shoulders (14.4m total)

/** Evaluates a point on the curved, crowned 3D roadway surface at station s in [0, 180m]
 * and transverse offset t in [-7.2m, +7.2m] (0 = centerline).
 */
export function evaluateRoadwayPoint(s: number, offset: number): Point3d {
  // Smooth S-curve horizontal alignment
  const x = s;
  const yCenter = 16.0 * Math.sin((2.0 * Math.PI * s) / ROADWAY_LENGTH);
  const dyDs = 16.0 * ((2.0 * Math.PI) / ROADWAY_LENGTH) * Math.cos((2.0 * Math.PI * s) / ROADWAY_LENGTH);

  // Unit left-normal in XY plane
  const invLen = 1.0 / Geometry.hypotenuseXY(1.0, dyDs);
  const nx = -dyDs * invLen;
  const ny = 1.0 * invLen;

  // Gentle vertical crest/sag grade + 2% parabolic cross-slope crown
  const zGrade = 2.8 * Math.sin((2.0 * Math.PI * s) / ROADWAY_LENGTH) + 3.5;
  const zCrown = -0.025 * Math.abs(offset);

  return Point3d.create(x + nx * offset, yCenter + ny * offset, zGrade + zCrown);
}

/** Builds the curved, crowned 3D roadway IndexedPolyface mesh. */
export function createRoadwayPolyface(stationSteps = 90, crossOffsets = [-7.2, -3.6, 0.0, 3.6, 7.2]): IndexedPolyface {
  const options = StrokeOptions.createForFacets();
  options.needNormals = true;
  const builder = PolyfaceBuilder.create(options);

  for (let i = 0; i < stationSteps; i++) {
    const s0 = (ROADWAY_LENGTH * i) / stationSteps;
    const s1 = (ROADWAY_LENGTH * (i + 1)) / stationSteps;
    for (let j = 0; j < crossOffsets.length - 1; j++) {
      const t0 = crossOffsets[j];
      const t1 = crossOffsets[j + 1];
      const p00 = evaluateRoadwayPoint(s0, t0);
      const p10 = evaluateRoadwayPoint(s1, t0);
      const p11 = evaluateRoadwayPoint(s1, t1);
      const p01 = evaluateRoadwayPoint(s0, t1);
      builder.addQuadFacet([p00, p10, p11, p01]);
    }
  }

  return builder.claimPolyface(true);
}

export interface RoadwayMarkings {
  /** Double-yellow solid centerline polylines (coplanar, 0.000m lift). */
  readonly yellowCenterLines: Point3d[][];
  /** White solid shoulder edge polylines (coplanar, 0.000m lift). */
  readonly whiteEdgeLines: Point3d[][];
  /** White dashed lane-divider filled quads (coplanar SurfaceTechnique decals, 0.000m lift). */
  readonly whiteDashQuads: Point3d[][];
  /** White zebra crosswalk filled quads (coplanar SurfaceTechnique decals, 0.000m lift). */
  readonly crosswalkQuads: Point3d[][];
}

/** Generates strictly coplanar roadway lane markings (polylines + filled decal shapes) directly on the roadway surface. */
export function generateRoadwayMarkings(): RoadwayMarkings {
  const samplePolyline = (offset: number, steps = 180): Point3d[] => {
    const pts: Point3d[] = [];
    for (let i = 0; i <= steps; i++) {
      const s = (ROADWAY_LENGTH * i) / steps;
      pts.push(evaluateRoadwayPoint(s, offset));
    }
    return pts;
  };

  const yellowCenterLines = [
    samplePolyline(-0.14),
    samplePolyline(0.14),
  ];

  const whiteEdgeLines = [
    samplePolyline(-6.85),
    samplePolyline(6.85),
  ];

  // Dashed lane dividers at offset = +-3.6m (3.5m dash, 5.5m gap, 0.18m wide filled ribbons)
  const whiteDashQuads: Point3d[][] = [];
  for (const laneOffset of [-3.6, 3.6]) {
    for (let s = 4.0; s + 3.5 < ROADWAY_LENGTH - 4.0; s += 9.0) {
      // Skip directly across crosswalk stations
      if (Math.abs(s - 55) < 6 || Math.abs(s - 125) < 6)
        continue;
      const halfW = 0.12;
      whiteDashQuads.push([
        evaluateRoadwayPoint(s, laneOffset - halfW),
        evaluateRoadwayPoint(s + 3.5, laneOffset - halfW),
        evaluateRoadwayPoint(s + 3.5, laneOffset + halfW),
        evaluateRoadwayPoint(s, laneOffset + halfW),
      ]);
    }
  }

  // Zebra crosswalk bars (filled coplanar shapes) at stations s=55m and s=125m
  const crosswalkQuads: Point3d[][] = [];
  for (const station of [55.0, 125.0]) {
    for (let t = -6.0; t <= 5.4; t += 1.2) {
      crosswalkQuads.push([
        evaluateRoadwayPoint(station - 1.6, t),
        evaluateRoadwayPoint(station + 1.6, t),
        evaluateRoadwayPoint(station + 1.6, t + 0.65),
        evaluateRoadwayPoint(station - 1.6, t + 0.65),
      ]);
    }
  }

  // Also add sample LineString3d verification helper usage avoided; keep pure Point3d arrays
  void LineString3d;
  return { yellowCenterLines, whiteEdgeLines, whiteDashQuads, crosswalkQuads };
}

export const ROADWAY_RANGE = Range3d.createXYZXYZ(-5, -26, -1, 185, 26, 10);
