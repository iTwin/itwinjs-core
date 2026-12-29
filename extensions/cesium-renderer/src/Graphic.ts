/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { RenderGraphic, RenderGraphicOwner, RenderMemory } from "@itwin/core-frontend";
import { Range3d, Transform } from "@itwin/core-geometry";
import { DecorationEntry } from "./decorations/DecorationTypes.js";

/** A graphic produced by the Cesium render system: geometry captured by a [[CesiumDecorationBuilder]], other graphics, or both.
 * @internal
 */
export class CesiumGraphic extends RenderGraphic {
  public constructor(
    public readonly entries: DecorationEntry[] = [],
    public readonly children: RenderGraphic[] = [],
    /** Applied to the children. */
    public readonly transform?: Transform,
  ) {
    super();
  }

  // ##TODO implement dispose and statistics, if necessary.
  public dispose() {}
  public collectStatistics(_stats: RenderMemory.Statistics) {}

  /** Extend `range` to include the bounding box of this graphic, including any child graphics.
  * @internal
  */
  public unionRange(_range: Range3d) {
    // ###TODO need to figure out range of Cesium graphics.
  }
}

/** All of the geometry in `graphic` and the graphics it contains, with their transforms applied.
 * @internal
 */
export function collectDecorationEntries(graphic: RenderGraphic, transform?: Transform, entries: DecorationEntry[] = []): DecorationEntry[] {
  if (graphic instanceof RenderGraphicOwner)
    return collectDecorationEntries(graphic.graphic, transform, entries);

  if (!(graphic instanceof CesiumGraphic))
    return entries;

  for (const entry of graphic.entries)
    entries.push(transform ? { ...entry, points: transform.multiplyPoint3dArray(entry.points) } : entry);

  const childTransform = transform && graphic.transform ? transform.multiplyTransformTransform(graphic.transform) : (graphic.transform ?? transform);
  for (const child of graphic.children)
    collectDecorationEntries(child, childTransform, entries);

  return entries;
}
