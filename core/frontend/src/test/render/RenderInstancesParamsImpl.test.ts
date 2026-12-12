/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect, it } from "vitest";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { computeInstanceRange } from "../../internal/render/RenderInstancesParamsImpl";

it("computeInstanceRange matches ordered corner transforms, including when the output aliases the input", () => {
  const center = Point3d.create(1e12, -2e12, 0.25);
  const check = (input: Range3d, transforms: Transform[], out?: Range3d) => {
    const source = input.clone();
    const expected = out === input ? source : out?.clone() ?? new Range3d();
    const ends = [source.low, source.high];
    for (const transform of transforms) {
      for (const x of ends)
        for (const y of ends)
          for (const z of ends)
            expected.extendPoint(transform.multiplyXYZ(x.x, y.y, z.z));
    }

    expected.low.addInPlace(center);
    expected.high.addInPlace(center);
    const packed = new Float32Array(transforms.flatMap((transform) => transform.toRows().flat()));
    const actual = computeInstanceRange(input, packed, center, out);
    expect(actual).toStrictEqual(expected);
    expect(input).toStrictEqual(source);
    if (out)
      expect(actual).toBe(out);
  };

  const box = Range3d.createXYZXYZ(-3.25, -7, -1, 5, 4.5, 9);
  const rotation = Transform.createRowValues(0, -1, 0, -10, 1, 0, 0, 11, 0, 0, 1, 0);
  const reflection = Transform.createRowValues(-2, 0, 0, 8, 0, 1, 0, -6, 0, 0, 0.5, 4);
  const shear = Transform.createRowValues(1, 1, -0.5, 2 ** 55, 0, 1, -3, 0, 1, 0, 1, 7);
  check(box, [shear]);
  check(box, [rotation, reflection, shear], Range3d.createXYZ(-100, 5, 20));
  check(new Range3d(), [rotation, reflection]);
  check(box, []);
  check(box, [rotation], box);
});
