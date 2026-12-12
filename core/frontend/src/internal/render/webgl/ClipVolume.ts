/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert } from "@itwin/core-bentley";
import { ClipVector, Point3d, Transform, UnionOfConvexClipPlaneSets, Vector3d } from "@itwin/core-geometry";
import { RenderClipVolume } from "../../../render/RenderClipVolume";

const direction = new Vector3d();
const scaledNormal = new Vector3d();
const position = new Point3d();
const bytesPerRow = 4 * Float32Array.BYTES_PER_ELEMENT;

/** A ClipVector encoded for transmission to the GPU as a texture.
 * @internal
 */
export class ClipVolume extends RenderClipVolume {
  private readonly _viewMatrix = Transform.createZero();
  private readonly _data: Uint8Array;
  private readonly _view: DataView;

  private constructor(clip: ClipVector, private readonly _unions: UnionOfConvexClipPlaneSets[], numRows: number) {
    super(clip);
    this._data = new Uint8Array(numRows * bytesPerRow);
    this._view = new DataView(this._data.buffer);
  }

  public get numRows(): number { return this.byteLength / bytesPerRow; }
  public get byteLength(): number { return this._data.byteLength; }

  public static create(clip: ClipVector): ClipVolume | undefined {
    if (!clip.isValid)
      return undefined;

    const unions = [];
    let numRows = 0;
    for (const primitive of clip.clips) {
      const union = primitive.fetchClipPlanesRef();
      if (!union)
        continue;

      const start = numRows;
      for (const set of union.convexSets) {
        // Each nonempty set needs one boundary row. The last one terminates the union.
        if (set.planes.length > 0)
          numRows += set.planes.length + 1;
      }

      if (numRows > start)
        unions.push(union);
    }

    return numRows > 0 ? new ClipVolume(clip, unions, numRows) : undefined;
  }

  public getData(viewMatrix: Transform): Uint8Array {
    if (!viewMatrix.isAlmostEqual(this._viewMatrix))
      this.updateData(viewMatrix);

    return this._data;
  }

  private writeRow(offset: number, x: number, y: number, z: number, distance: number): number {
    this._view.setFloat32(offset, x, true);
    this._view.setFloat32(offset + 4, y, true);
    this._view.setFloat32(offset + 8, z, true);
    this._view.setFloat32(offset + 12, distance, true);
    return offset + bytesPerRow;
  }

  private updateData(transform: Transform): void {
    transform.clone(this._viewMatrix);
    let offset = 0;
    for (const union of this._unions) {
      const start = offset;
      for (const set of union.convexSets) {
        if (!set.planes.length)
          continue;

        if (offset !== start)
          offset = this.writeRow(offset, 0, 0, 0, 0);

        for (const plane of set.planes) {
          const normal = plane.inwardNormalRef;
          transform.matrix.multiplyVector(normal, direction);
          direction.normalizeInPlace();
          transform.multiplyPoint3d(normal.scale(plane.distance, scaledNormal), position);
          offset = this.writeRow(offset, direction.x, direction.y, direction.z, -direction.dotProduct(position));
        }
      }

      // Always terminate the final union too, so nested clip volumes can be concatenated.
      offset = this.writeRow(offset, 2, 2, 2, 0);
    }

    assert(offset === this.byteLength);
  }
}
