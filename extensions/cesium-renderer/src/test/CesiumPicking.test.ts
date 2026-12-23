/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { GeometryClass } from "@itwin/core-common";
import { readTilesetFeatureProps } from "../CesiumPicking.js";

describe("readTilesetFeatureProps", () => {
  const makeFeature = (props: Record<string, unknown>) => ({
    getProperty: (name: string) => {
      if (!(name in props))
        throw new Error(`no property ${name}`);

      return props[name];
    },
  });

  it("reads 64-bit Ids supplied as BigInts", () => {
    const feature = makeFeature({ element: BigInt("0x20000000323"), model: BigInt(0x1f), subcategory: BigInt(0x5b), category: BigInt(0x5a), geometryClass: "Construction" });
    expect(readTilesetFeatureProps(feature)).toEqual({ elementId: "0x20000000323", modelId: "0x1f", subCategoryId: "0x5b", geometryClass: GeometryClass.Construction });
  });

  it("reads Ids supplied as numbers or strings, and defaults what is missing", () => {
    expect(readTilesetFeatureProps(makeFeature({ element: 0x1b4, model: "0x1c" }))).toEqual({ elementId: "0x1b4", modelId: "0x1c", subCategoryId: "0", geometryClass: GeometryClass.Primary });
    expect(readTilesetFeatureProps(makeFeature({ element: "0x1b4", geometryClass: 2 }))?.geometryClass).toBe(GeometryClass.Dimension);
  });

  it("ignores anything that is not a feature of an iModel's tileset", () => {
    expect(readTilesetFeatureProps(undefined)).toBeUndefined();
    expect(readTilesetFeatureProps({ primitive: {}, id: "world_point_0" })).toBeUndefined();
    expect(readTilesetFeatureProps(makeFeature({ name: "a feature of some other tileset" }))).toBeUndefined();
    expect(readTilesetFeatureProps(makeFeature({ element: BigInt(0) }))).toBeUndefined();
    expect(readTilesetFeatureProps(makeFeature({ element: -1 }))).toBeUndefined();
  });
});
