/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Curve
 */
import { assert } from "@itwin/core-bentley";
import { AxisIndex, Geometry } from "../../Geometry";
import { Matrix3d } from "../../geometry3d/Matrix3d";
import { Point3d } from "../../geometry3d/Point3dVector3d";
import { Range2d } from "../../geometry3d/Range";
import { Transform } from "../../geometry3d/Transform";
import { AnyRegion } from "../CurveTypes";
import { Loop } from "../Loop";
import { RectangleCoverageOptions, RegionBinaryOpType, RegionOps } from "../RegionOps";
import { UnionRegion } from "../UnionRegion";

/** Candidate covering rectangle, in the local frame, with its grid cell and internal/boundary label. */
interface CandidateRectangle {
  range: Range2d;
  row: number;
  col: number;
  /** false iff all 8 grid neighbors are present in the candidate set at the time of classification. */
  isBoundary: boolean;
  /** Displacement of the rectangle from its grid position, accumulated by the boundary nudge. */
  dx: number;
  dy: number;
  /** Cached area of the rectangle outside the shape. Reset to undefined whenever the rectangle moves. */
  outsideArea?: number;
}

/** Candidate rectangles indexed by grid cell. */
interface RectangleGrid {
  cols: number;
  rectangles: CandidateRectangle[];
  /** Maps a flattened (row, col) to the rectangle currently in that cell. */
  cells: Map<number, CandidateRectangle>;
}

/**
 * Compute a set of rectangles that cover a 2D shape, with a minimum overlap between neighbors.
 * * All computation is done in a local frame, in which the rectangles are axis-aligned and the shape's range is
 * centered at the origin. Results are mapped back to the world frame.
 * @internal
 */
export class RectangleCoverageContext {
  /** Number of origin offset samples along each axis of the sweep. */
  private static readonly _originSamples = 5;
  /** Number of shift samples along each axis of the boundary nudge. */
  private static readonly _nudgeSamples = 10;
  /** Maximum number of passes over the boundary rectangles in the boundary nudge. */
  private static readonly _nudgeRounds = 5;
  private readonly _minOverlap: number;
  private readonly _topK: number;
  private readonly _width: number;
  private readonly _height: number;
  private readonly _stepX: number;
  private readonly _stepY: number;
  private readonly _worldToLocal: Transform;
  private readonly _localShape: AnyRegion;
  private readonly _localRange: Range2d;
  public readonly weights: { count: number, outsideArea: number, excessOverlap: number, boundaryAlignment: number };
  /** Constructor */
  private constructor(shape: AnyRegion, options: RectangleCoverageOptions) {
    this._minOverlap = options.minOverlap;
    this._topK = Math.max(1, Math.floor(options.topKCandidates ?? 10));
    this._width = options.width;
    this._height = options.height;
    this._stepX = this._width - options.minOverlap;
    this._stepY = this._height - options.minOverlap;
    this.weights = {
      count: options.weights?.count ?? 1.0,
      outsideArea: options.weights?.outsideArea ?? 0.5,
      excessOverlap: options.weights?.excessOverlap ?? 0.2,
      boundaryAlignment: options.weights?.boundaryAlignment ?? 0.1,
    };
    const rotationMatrix = Matrix3d.createRotationAroundAxisIndex(AxisIndex.Z, options.orientation.cloneScaled(-1));
    const rotationOnly = Transform.createFixedPointAndMatrix(Point3d.create(), rotationMatrix);
    const rotatedShape = shape.cloneTransformed(rotationOnly);
    const rotatedRange = Range2d.createFrom(rotatedShape.range());
    const center = rotatedRange.center;
    const translateOnly = Transform.createTranslationXYZ(-center.x, -center.y, 0);
    this._worldToLocal = translateOnly.multiplyTransformTransform(rotationOnly);
    this._localRange = rotatedRange.cloneTranslated(translateOnly.origin);
    this._localShape = rotatedShape.cloneTransformed(translateOnly);
  }
  /** The overlap must satisfy `0 <= minOverlap < min(width, height) / 2`. */
  private static isValid(options: RectangleCoverageOptions): boolean {
    const { width, height, minOverlap } = options;
    const tol = Geometry.smallMetricDistance;
    return minOverlap >= 0 && minOverlap < width / 2 - tol && minOverlap < height / 2 - tol;
  }
  private static rangeToLoop(range: Range2d): Loop {
    return Loop.createPolygon([
      Point3d.create(range.low.x, range.low.y, 0),
      Point3d.create(range.high.x, range.low.y, 0),
      Point3d.create(range.high.x, range.high.y, 0),
      Point3d.create(range.low.x, range.high.y, 0),
      Point3d.create(range.low.x, range.low.y, 0),
    ]);
  }
  /** Return the part of the shape inside the rectangle, or undefined if there is none. */
  private intersectWithShape(range: Range2d): AnyRegion | undefined {
    return RegionOps.regionBooleanXY(this._localShape, [RectangleCoverageContext.rangeToLoop(range)], RegionBinaryOpType.Intersection);
  }
  private cellKey(grid: RectangleGrid, row: number, col: number): number {
    return row * grid.cols + col;
  }
  private rectangleAt(grid: RectangleGrid, row: number, col: number): CandidateRectangle | undefined {
    return col >= 0 && col < grid.cols ? grid.cells.get(this.cellKey(grid, row, col)) : undefined;
  }
  /** Collect the (up to 8) rectangles in the grid cells adjacent to the given rectangle's cell. */
  private collectNeighbors(grid: RectangleGrid, rect: CandidateRectangle): CandidateRectangle[] {
    const neighbors: CandidateRectangle[] = [];
    for (let dr = -1; dr <= 1; ++dr) {
      for (let dc = -1; dc <= 1; ++dc) {
        const neighbor = (dr !== 0 || dc !== 0) ? this.rectangleAt(grid, rect.row + dr, rect.col + dc) : undefined;
        if (neighbor)
          neighbors.push(neighbor);
      }
    }
    return neighbors;
  }
  /** Create a perfectly grid-aligned cover of the local range with overlap `d`, then drop rectangles missing the shape. */
  private createGrid(ox: number, oy: number): RectangleGrid {
    const rangeWidth = this._localRange.high.x - this._localRange.low.x;
    const rangeHeight = this._localRange.high.y - this._localRange.low.y;
    const cols = Math.ceil((rangeWidth + ox - this._width) / this._stepX) + 1;
    const rows = Math.ceil((rangeHeight + oy - this._height) / this._stepY) + 1;
    const rectangles: CandidateRectangle[] = [];
    for (let row = 0; row < rows; ++row) {
      const yLow = this._localRange.low.y - oy + row * this._stepY;
      for (let col = 0; col < cols; ++col) {
        const xLow = this._localRange.low.x - ox + col * this._stepX;
        const range = Range2d.createXYXY(xLow, yLow, xLow + this._width, yLow + this._height);
        // only the shape's bounding range was used so far; keep rectangles that actually intersect the shape.
        if (this.intersectWithShape(range))
          rectangles.push({ range, row, col, isBoundary: true, dx: 0, dy: 0 });
      }
    }
    return { cols, rectangles, cells: new Map(rectangles.map((rect) => [rect.row * cols + rect.col, rect])) };
  }
  /** A rectangle is internal iff all 8 grid neighbors are in the candidate. The labels are frozen afterwards. */
  private classifyBoundary(grid: RectangleGrid): void {
    for (const rect of grid.rectangles)
      rect.isBoundary = this.collectNeighbors(grid, rect).length < 8;
  }
  /**
   * For each boundary rectangle, find the intersection of the shape and the rectangle. If that intersection is fully
   * covered by the union of the rectangle's neighbors, remove the rectangle.
   */
  private removeRedundantBoundary(grid: RectangleGrid): void {
    for (let i = grid.rectangles.length - 1; i >= 0; --i) {
      const rect = grid.rectangles[i];
      if (!rect.isBoundary)
        continue;
      const neighborLoops = this.collectNeighbors(grid, rect).map((neighbor) => RectangleCoverageContext.rangeToLoop(neighbor.range));
      if (neighborLoops.length === 0)
        continue;
      const shapeInRect = this.intersectWithShape(rect.range);
      if (shapeInRect === undefined || RegionOps.regionBooleanXY(shapeInRect, neighborLoops, RegionBinaryOpType.AMinusB) === undefined)
        grid.cells.delete(this.cellKey(grid, rect.row, rect.col));
    }
  }
  /** Build a candidate cover from a grid whose bottom-left rectangle starts at (ox, oy) below/left of the local range. */
  private buildCandidate(ox: number, oy: number): CandidateRectangle[] {
    const grid = this.createGrid(ox, oy);
    this.classifyBoundary(grid);
    this.removeRedundantBoundary(grid);
    return grid.rectangles.filter((rect) => grid.cells.has(this.cellKey(grid, rect.row, rect.col)));
  }
  /** Build a candidate cover for each origin offset in a coarse sub-grid of `[0, stepX) x [0, stepY)`. */
  private sweepOrigins(): CandidateRectangle[][] {
    const n = RectangleCoverageContext._originSamples;
    const candidates: CandidateRectangle[][] = [];
    for (let i = 0; i < n; ++i) {
      for (let j = 0; j < n; ++j)
        candidates.push(this.buildCandidate(i * this._stepX / n, j * this._stepY / n));
    }
    return candidates;
  }
  /** Area of the rectangle outside the shape, cached on the rectangle. */
  private getRectangleOutsideArea(rect: CandidateRectangle): number {
    if (rect.outsideArea === undefined) {
      const inside = this.intersectWithShape(rect.range);
      rect.outsideArea = this._width * this._height - (inside ? RegionOps.computeXYArea(inside) ?? 0 : 0);
    }
    return rect.outsideArea;
  }
  private static computeOverlap(a: Range2d, b: Range2d): { x: number, y: number } {
    return {
      x: Math.min(a.high.x, b.high.x) - Math.max(a.low.x, b.low.x),
      y: Math.min(a.high.y, b.high.y) - Math.max(a.low.y, b.low.y),
    };
  }
  /** Sum over overlapping pairs of `(xOverlap - d) + (yOverlap - d)`, normalized per pair and by `w + h`. */
  private computeExcessOverlap(candidate: CandidateRectangle[]): number {
    const tol = Geometry.smallMetricDistance;
    let excess = 0;
    let pairs = 0;
    for (let i = 0; i < candidate.length; ++i) {
      for (let j = i + 1; j < candidate.length; ++j) {
        const overlap = RectangleCoverageContext.computeOverlap(candidate[i].range, candidate[j].range);
        if (overlap.x > tol && overlap.y > tol) {
          excess += (overlap.x - this._minOverlap) + (overlap.y - this._minOverlap);
          ++pairs;
        }
      }
    }
    return excess / (Math.max(pairs, 1) * (this._width + this._height));
  }
  /** Average displacement of boundary rectangles from their grid positions, as a fraction of a step. */
  private computeBoundaryDisplacement(candidate: CandidateRectangle[]): number {
    let displacement = 0;
    let numBoundary = 0;
    for (const rect of candidate) {
      if (rect.isBoundary) {
        displacement += Math.abs(rect.dx) + Math.abs(rect.dy);
        ++numBoundary;
      }
    }
    return displacement / (Math.max(numBoundary, 1) * Math.max(this._stepX, this._stepY));
  }
  /** Area of boundary rectangles outside the shape, as a fraction of the total rectangle area. */
  private computeOutsideArea(candidate: CandidateRectangle[]): number {
    const outsideArea = candidate.reduce((sum, rect) => sum + (rect.isBoundary ? this.getRectangleOutsideArea(rect) : 0), 0);
    return outsideArea / (Math.max(candidate.length, 1) * this._width * this._height);
  }
  /** Excess rectangle count of the candidate over the smallest count found, as a fraction of that smallest count. */
  private static computeExcessCount(candidate: CandidateRectangle[], minCount: number): number {
    return (candidate.length - minCount) / Math.max(minCount, 1);
  }
  /** Metric to minimize: weighted sum of terms in `RectangleCoverageOptions`. */
  private computeMetric(candidate: CandidateRectangle[], minCount: number): number {
    return this.weights.count * RectangleCoverageContext.computeExcessCount(candidate, minCount)
      + this.weights.outsideArea * this.computeOutsideArea(candidate)
      + this.weights.excessOverlap * this.computeExcessOverlap(candidate)
      + this.weights.boundaryAlignment * this.computeBoundaryDisplacement(candidate);
  }
  /** Return the `k` candidates with the smallest metrics, best first. */
  private selectTopK(candidates: CandidateRectangle[][], k: number): CandidateRectangle[][] {
    const minCount = Math.min(...candidates.map((candidate) => candidate.length));
    return candidates
      .map((candidate) => ({ candidate, metric: this.computeMetric(candidate, minCount) }))
      .sort((a, b) => a.metric - b.metric)
      .slice(0, k)
      .map((entry) => entry.candidate);
  }
  /** Direction (-1, 0 or 1 per axis) toward the grid neighbors of the rectangle, i.e., the only directions it can move without breaking their overlap. */
  private static inwardDirection(candidate: CandidateRectangle[], rect: CandidateRectangle): { x: number, y: number } {
    let right = false;
    let left = false;
    let up = false;
    let down = false;
    for (const other of candidate) {
      const dRow = other.row - rect.row;
      const dCol = other.col - rect.col;
      if (other === rect || Math.abs(dRow) > 1 || Math.abs(dCol) > 1)
        continue;
      right = right || dCol > 0;
      left = left || dCol < 0;
      up = up || dRow > 0;
      down = down || dRow < 0;
    }
    return { x: right === left ? 0 : (right ? 1 : -1), y: up === down ? 0 : (up ? 1 : -1) };
  }
  /** Return true if every overlapping pair involving `rect` still overlaps by at least `d` along both axes. */
  private satisfiesMinOverlap(candidate: CandidateRectangle[], rect: CandidateRectangle): boolean {
    const tol = Geometry.smallMetricDistance;
    for (const other of candidate) {
      if (other === rect)
        continue;
      const overlap = RectangleCoverageContext.computeOverlap(rect.range, other.range);
      if (overlap.x > tol && overlap.y > tol && (overlap.x < this._minOverlap - tol || overlap.y < this._minOverlap - tol))
        return false;
    }
    return true;
  }
  /** Return true if the shifted rectangle still covers the part of the shape that was inside the old rectangle. */
  private isStillCovered(shapeInOld: AnyRegion | undefined, newRange: Range2d): boolean {
    if (shapeInOld === undefined)
      return true;
    const newLoop = RectangleCoverageContext.rangeToLoop(newRange);
    return RegionOps.regionBooleanXY(shapeInOld, [newLoop], RegionBinaryOpType.AMinusB) === undefined;
  }
  /** Try inward shifts of a boundary rectangle on a coarse sub-grid, and keep the one that lowers the metric the most. */
  private nudgeRectangle(candidate: CandidateRectangle[], rect: CandidateRectangle): boolean {
    const direction = RectangleCoverageContext.inwardDirection(candidate, rect);
    if (direction.x === 0 && direction.y === 0)
      return false;
    const n = RectangleCoverageContext._nudgeSamples;
    const start = { range: rect.range, dx: rect.dx, dy: rect.dy, outsideArea: rect.outsideArea };
    const shapeInOld = this.intersectWithShape(start.range);
    const minCount = candidate.length;
    const tol = 1.0e-12;
    let bestMetric = this.computeMetric(candidate, minCount);
    let best = start;
    for (let i = 0; i < n; ++i) {
      for (let j = 0; j < n; ++j) {
        if (i === 0 && j === 0)
          continue;
        const shiftX = direction.x * i * this._stepX / n;
        const shiftY = direction.y * j * this._stepY / n;
        rect.range = Range2d.createXYXY(
          start.range.low.x + shiftX, start.range.low.y + shiftY, start.range.high.x + shiftX, start.range.high.y + shiftY,
        );
        rect.dx = start.dx + shiftX;
        rect.dy = start.dy + shiftY;
        rect.outsideArea = undefined;
        if (!this.satisfiesMinOverlap(candidate, rect))
          continue;
        const metric = this.computeMetric(candidate, minCount);
        if (metric < bestMetric - tol && this.isStillCovered(shapeInOld, rect.range)) {
          bestMetric = metric;
          best = { range: rect.range, dx: rect.dx, dy: rect.dy, outsideArea: rect.outsideArea };
        }
      }
    }
    rect.range = best.range;
    rect.dx = best.dx;
    rect.dy = best.dy;
    rect.outsideArea = best.outsideArea;
    return best !== start;
  }
  /** Repeatedly sweep over the boundary rectangles, shifting them one at a time, until a sweep moves nothing. */
  private nudgeBoundary(candidate: CandidateRectangle[]): void {
    for (let round = 0; round < RectangleCoverageContext._nudgeRounds; ++round) {
      let moved = false;
      for (const rect of candidate) {
        if (rect.isBoundary && this.nudgeRectangle(candidate, rect))
          moved = true;
      }
      if (!moved)
        break;
    }
  }
  /** Convert local-frame rectangles to world-frame closed loops wrapped in a `UnionRegion`. */
  private toWorldRegion(rectangles: Range2d[]): UnionRegion {
    const localToWorld = this._worldToLocal.inverse();
    assert(localToWorld !== undefined, "expect the rigid world-to-local transform to be invertible");
    const loops = rectangles.map((rect) => {
      const loop = RectangleCoverageContext.rangeToLoop(rect);
      loop.tryTransformInPlace(localToWorld);
      return loop;
    });
    return UnionRegion.create(...loops);
  }
  /** Compute covering rectangles as a `UnionRegion` of closed 4-corner loops, empty if the options are invalid. */
  public static computeCoverage(shape: AnyRegion, options: RectangleCoverageOptions): UnionRegion {
    if (!RectangleCoverageContext.isValid(options))
      return UnionRegion.create();
    const context = new RectangleCoverageContext(shape, options);
    const topCandidates = context.selectTopK(context.sweepOrigins(), context._topK);
    for (const candidate of topCandidates)
      context.nudgeBoundary(candidate);
    // TODO: pairwise merge on the winner.
    const [best] = context.selectTopK(topCandidates, 1);
    return context.toWorldRegion(best.map((rect) => rect.range));
  }
}
