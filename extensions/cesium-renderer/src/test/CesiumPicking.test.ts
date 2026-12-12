/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { GeometryClass } from "@itwin/core-common";
import { findNearestPickedPixel, PickRectangle, readTilesetFeatureProps } from "../CesiumPicking.js";

/** Mimics a renderer that reports whatever was drawn nearest the center of a rectangle, and counts the queries. */
function makePicker(drawn: Array<[x: number, y: number, value: string]>): { pick: PickRectangle<string>, queries: () => number } {
  let queries = 0;
  const pick: PickRectangle<string> = (cx, cy, width, height) => {
    queries++;
    let best: string | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const [x, y, value] of drawn) {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      if (dx <= (width - 1) / 2 && dy <= (height - 1) / 2 && dx * dx + dy * dy < bestDistance) {
        best = value;
        bestDistance = dx * dx + dy * dy;
      }
    }

    return best;
  };

  return { pick, queries: () => queries };
}

describe("findNearestPickedPixel", () => {
  it("reports the center pixel with one query", () => {
    const { pick, queries } = makePicker([[10, 10, "center"], [11, 10, "other"]]);
    expect(findNearestPickedPixel(pick, 10, 10, 7)).toEqual({ x: 10, y: 10, value: "center" });
    expect(queries()).toBe(1);
  });

  it("reports nothing with two queries if nothing is in range", () => {
    const { pick, queries } = makePicker([[18, 10, "too far"], [10, 2, "too far"]]);
    expect(findNearestPickedPixel(pick, 10, 10, 7)).toBeUndefined();
    expect(queries()).toBe(2);

    expect(findNearestPickedPixel(makePicker([[11, 10, "adjacent"]]).pick, 10, 10, 0)).toBeUndefined();
  });

  it("finds a lone pixel anywhere in range", () => {
    const radius = 7;
    let maxQueries = 0;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        const { pick, queries } = makePicker([[100 + dx, 50 + dy, "hit"]]);
        expect(findNearestPickedPixel(pick, 100, 50, radius), `offset ${dx}, ${dy}`).toEqual({ x: 100 + dx, y: 50 + dy, value: "hit" });
        maxQueries = Math.max(maxQueries, queries());
      }
    }

    // Far fewer than the 225 pixels in range.
    expect(maxQueries).toBeLessThanOrEqual(20);
  });

  it("prefers the pixel closest to the center among those the same number of rows or columns away", () => {
    const drawn: Array<[number, number, string]> = [[-3, 3, "corner"], [3, -2, "nearer"], [2, 3, "also nearer"], [3, 1, "nearest"], [0, 5, "farther"]];
    expect(findNearestPickedPixel(makePicker(drawn).pick, 0, 0, 7)).toEqual({ x: 3, y: 1, value: "nearest" });
  });

  it("finds the edge of a filled region", () => {
    // Everything at or right of x = 4 is drawn.
    const pick: PickRectangle<string> = (cx, _cy, width) => cx + (width - 1) / 2 >= 4 ? "wall" : undefined;
    let queries = 0;
    expect(findNearestPickedPixel((...args) => { queries++; return pick(...args); }, 0, 0, 7)).toEqual({ x: 4, y: 0, value: "wall" });
    expect(queries).toBeLessThanOrEqual(10);
  });
});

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
