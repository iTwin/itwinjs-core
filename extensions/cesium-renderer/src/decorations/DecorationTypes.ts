/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { ColorDef, LinePixels } from "@itwin/core-common";
import { Point3d } from "@itwin/core-geometry";

/** Points, each drawn as a dot `width` pixels across. */
export interface DecorationPoints {
  kind: "points";
  points: Point3d[];
  color: ColorDef;
  width: number;
}

/** A connected series of line segments, `width` pixels wide. */
export interface DecorationLine {
  kind: "line";
  points: Point3d[];
  color: ColorDef;
  width: number;
  linePixels: LinePixels;
}

/** Triangles. Every three points form one. */
export interface DecorationMesh {
  kind: "mesh";
  points: Point3d[];
  color: ColorDef;
}

/** Geometry added to a [[CesiumDecorationBuilder]], reduced to what Cesium draws. Points are in the builder's coordinate system: world or view.
 * @internal
 */
export type DecorationEntry = DecorationPoints | DecorationLine | DecorationMesh;
