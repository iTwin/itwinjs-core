/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64, Id64String } from "@itwin/core-bentley";
import { GeometryClass } from "@itwin/core-common";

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
