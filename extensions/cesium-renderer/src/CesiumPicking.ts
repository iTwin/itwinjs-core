/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64, Id64String } from "@itwin/core-bentley";
import { GeometryClass } from "@itwin/core-common";

/** Reports whether anything was drawn in the rectangle of pixels centered on (`x`, `y`). If so, returns whatever was drawn nearest its center.
 * @internal
 */
export type PickRectangle<T> = (x: number, y: number, width: number, height: number) => T | undefined;

/** A pixel at which something was drawn.
 * @internal
 */
export interface PickedPixel<T> {
  x: number;
  y: number;
  value: T;
}

/** Find the pixel nearest (`x`, `y`) at which something was drawn, looking no more than `radius` pixels away horizontally or vertically.
 * "Nearest" is by the larger of the horizontal and vertical distances, then by straight-line distance.
 *
 * A renderer that can only report what is nearest the center of a rectangle draws the scene again for each query, so this narrows the
 * search by halving instead of querying every pixel: 1 query when the center is a hit, 2 when nothing is in range, about 10 at the
 * edge of a filled area, and about 2 * log2(`radius`) + 13 at worst.
 * @internal
 */
export function findNearestPickedPixel<T>(pick: PickRectangle<T>, x: number, y: number, radius: number): PickedPixel<T> | undefined {
  const center = pick(x, y, 1, 1);
  if (undefined !== center)
    return { x, y, value: center };

  if (radius < 1 || undefined === pick(x, y, 2 * radius + 1, 2 * radius + 1))
    return undefined;

  // The smallest square around the center that contains a hit. The nearest hit is then on that square's border.
  const distance = findSmallest(1, radius, (d) => undefined !== pick(x, y, 2 * d + 1, 2 * d + 1));

  // The middle of each side of the border is its nearest point to the center. The top and bottom sides include the corners.
  const sides = [
    { x, y: y - distance, half: distance, horizontal: true },
    { x, y: y + distance, half: distance, horizontal: true },
    { x: x - distance, y, half: distance - 1, horizontal: false },
    { x: x + distance, y, half: distance - 1, horizontal: false },
  ];

  for (const side of sides) {
    const value = pick(side.x, side.y, 1, 1);
    if (undefined !== value)
      return { x: side.x, y: side.y, value };
  }

  // Otherwise, take the hit that is the fewest pixels from the middle of its side.
  let best: PickedPixel<T> | undefined;
  let bestOffset = Number.POSITIVE_INFINITY;
  for (const side of sides) {
    const limit = Math.min(side.half, bestOffset - 1);
    if (limit < 1)
      continue;

    const pickLine = (half: number) => side.horizontal ? pick(side.x, side.y, 2 * half + 1, 1) : pick(side.x, side.y, 1, 2 * half + 1);
    if (undefined === pickLine(limit))
      continue;

    const offset = findSmallest(1, limit, (half) => undefined !== pickLine(half));
    for (const sign of [-1, 1]) {
      const px = side.horizontal ? side.x + sign * offset : side.x;
      const py = side.horizontal ? side.y : side.y + sign * offset;
      const value = pick(px, py, 1, 1);
      if (undefined !== value) {
        best = { x: px, y: py, value };
        bestOffset = offset;
        break;
      }
    }
  }

  return best;
}

/** The smallest integer in [`low`, `high`] for which `test` is true, given that it is true for `high` and for every integer above the first for which it is true. */
function findSmallest(low: number, high: number, test: (value: number) => boolean): number {
  while (low < high) {
    const mid = (low + high) >> 1;
    if (test(mid))
      high = mid;
    else
      low = mid + 1;
  }

  return low;
}

/** The properties of a feature in a tileset published from an iModel.
 * @internal
 */
export interface TilesetFeatureProps {
  elementId: Id64String;
  modelId: Id64String;
  subCategoryId: Id64String;
  geometryClass: GeometryClass;
}

/** Convert a property holding a 64-bit Id, which a tileset may supply as a BigInt, a number or a string. */
function toId64(value: unknown): Id64String {
  switch (typeof value) {
    case "bigint":
      return Id64.fromUint32Pair(Number(value & BigInt(0xffffffff)), Number((value >> BigInt(32)) & BigInt(0xffffffff)));
    case "number":
      return Number.isSafeInteger(value) && value >= 0 ? Id64.fromUint32Pair(value % 0x100000000, Math.floor(value / 0x100000000)) : Id64.invalid;
    case "string":
      return Id64.fromString(value);
    default:
      return Id64.invalid;
  }
}

function toGeometryClass(value: unknown): GeometryClass {
  if (typeof value === "number" && value >= GeometryClass.Primary && value <= GeometryClass.Pattern)
    return value;

  switch (value) {
    case "Construction": return GeometryClass.Construction;
    case "Dimension": return GeometryClass.Dimension;
    case "Pattern": return GeometryClass.Pattern;
    default: return GeometryClass.Primary;
  }
}

/** Read the element a picked tileset feature belongs to from its metadata. Tilesets published from iModels supply `element`, `model`,
 * `subcategory` and `geometryClass` for each feature.
 * @param feature Anything picked from a Cesium scene.
 * @returns undefined if `feature` is not a feature of such a tileset.
 * @internal
 */
export function readTilesetFeatureProps(feature: unknown): TilesetFeatureProps | undefined {
  const getProperty = (feature as { getProperty?: (name: string) => unknown } | undefined)?.getProperty;
  if (typeof getProperty !== "function")
    return undefined;

  const read = (name: string) => {
    try {
      return getProperty.call(feature, name);
    } catch {
      return undefined; // Cesium throws if the feature's table has no such property.
    }
  };

  const elementId = toId64(read("element"));
  if (!Id64.isValid(elementId))
    return undefined;

  return {
    elementId,
    modelId: toId64(read("model")),
    subCategoryId: toId64(read("subcategory")),
    geometryClass: toGeometryClass(read("geometryClass")),
  };
}
