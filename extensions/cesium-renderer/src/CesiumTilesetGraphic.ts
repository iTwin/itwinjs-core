/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { IModelConnection, RenderGraphic, RenderMemory } from "@itwin/core-frontend";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { getEcefLocation } from "./CesiumScene.js";

/** Identifies a 3D Tiles tileset for a Cesium scene to draw. Each scene loads its own copy, keyed on the identity of this object.
 * @internal
 */
export interface CesiumTilesetSpec {
  /** URL of the tileset.json, including any query parameters required to access it. */
  readonly url: string;
  /** The iModel whose elements the tileset's features represent, if any. */
  readonly iModel?: IModelConnection;
}

/** A placeholder in a viewport's scene for a tileset that Cesium streams and draws itself.
 * @internal
 */
export class CesiumTilesetGraphic extends RenderGraphic {
  /** @param _range The tileset's bounds in the iModel's spatial coordinates. Null if unknown. */
  public constructor(public readonly spec: CesiumTilesetSpec, private readonly _range = Range3d.createNull()) {
    super();
  }

  public dispose() { }
  public collectStatistics(_stats: RenderMemory.Statistics) { }

  public unionRange(range: Range3d) {
    range.extendRange(this._range);
  }
}

/** The parts of a tileset.json that determine its bounds. Nothing is assumed about JSON obtained from elsewhere.
 * @internal
 */
export interface TilesetBoundsProps {
  root?: {
    transform?: number[];
    boundingVolume?: { box?: number[], sphere?: number[] };
  };
}

/** Compute the bounds of a tileset's root tile in the iModel's spatial coordinates. The root's volume is often much looser than its contents,
 * so the result is limited to the project extents if the two overlap.
 * @internal
 */
export function computeTilesetRange(json: TilesetBoundsProps, iModel: IModelConnection): Range3d {
  const range = Range3d.createNull();
  const root = json.root;
  const { box, sphere } = root?.boundingVolume ?? {};
  const corners: Point3d[] = [];
  if (box?.length === 12) {
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        for (const z of [-1, 1])
          corners.push(new Point3d(box[0] + x * box[3] + y * box[6] + z * box[9], box[1] + x * box[4] + y * box[7] + z * box[10], box[2] + x * box[5] + y * box[8] + z * box[11]));
      }
    }
  } else if (sphere?.length === 4) {
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        for (const z of [-1, 1])
          corners.push(new Point3d(sphere[0] + x * sphere[3], sphere[1] + y * sphere[3], sphere[2] + z * sphere[3]));
      }
    }
  }

  const ecefToSpatial = getEcefLocation(iModel).getTransform().inverse();
  if (!ecefToSpatial)
    return range;

  // 3D Tiles stores matrices in column-major order.
  const t = root?.transform;
  const tileToEcef = t?.length === 16 ? Transform.createRowValues(t[0], t[4], t[8], t[12], t[1], t[5], t[9], t[13], t[2], t[6], t[10], t[14]) : undefined;
  const tileToSpatial = tileToEcef ? ecefToSpatial.multiplyTransformTransform(tileToEcef) : ecefToSpatial;
  for (const corner of corners)
    range.extendPoint(tileToSpatial.multiplyPoint3d(corner));

  const clipped = range.intersect(iModel.projectExtents);
  return clipped.isNull ? range : clipped;
}
