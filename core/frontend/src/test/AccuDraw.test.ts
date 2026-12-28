/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { EmptyLocalization } from "@itwin/core-common";
import { FormatProps } from "@itwin/core-quantity";
import { CurrentState, ItemField } from "../AccuDraw";
import { IModelApp } from "../IModelApp";
import { QuantityType } from "../quantity-formatting/QuantityFormatter";
import { ScreenViewport } from "../Viewport";

// Regression test for itwinjs-core#9465: bearing formatting must be measured from north
// exactly once, whether that conversion happens in AccuDraw or in core-quantity.
describe("AccuDraw bearing formatting (plane-fixed)", () => {
  const bearingFormatProps: FormatProps = {
    type: "Bearing",
    revolutionUnit: "Units.REVOLUTION",
    precision: 0,
    formatTraits: ["showUnitLabel"],
    uomSeparator: "",
    composite: {
      includeZero: true,
      spacer: "",
      units: [
        { label: "°", name: "Units.ARC_DEG" },
        { label: "'", name: "Units.ARC_MINUTE" },
        { label: "\"", name: "Units.ARC_SECOND" },
      ],
    },
  };

  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    await IModelApp.quantityFormatter.setOverrideFormat(QuantityType.Angle, bearingFormatProps);
  });

  afterAll(async () => {
    await IModelApp.quantityFormatter.clearOverrideFormats(QuantityType.Angle);
    await IModelApp.shutdown();
  });

  beforeEach(() => {
    IModelApp.accuDraw.bearingFixedToPlane2d = true;
  });

  const testCases = [
    // mathAngle (rad, measured counter-clockwise from east) -> expected bearing string
    { mathAngle: 0.0, expected: `N90°0'0"E` },
    { mathAngle: Math.PI / 2, expected: `N0°0'0"E` },
    { mathAngle: Math.PI, expected: `N90°0'0"W` },
    { mathAngle: -Math.PI / 2, expected: `S0°0'0"E` },
    { mathAngle: Math.PI / 4, expected: `N45°0'0"E` },
  ];

  for (const { mathAngle, expected } of testCases) {
    it(`formats raw math angle ${mathAngle.toFixed(4)} rad as bearing ${expected}`, () => {
      IModelApp.accuDraw.setValueByIndex(ItemField.ANGLE_Item, mathAngle);
      const formatted = IModelApp.accuDraw.getFormattedValueByIndex(ItemField.ANGLE_Item);
      expect(formatted).toBe(expected);
    });
  }
});

describe("AccuDraw compass animation", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  const changeModeWithAnimation = (state: CurrentState) => {
    const accudraw = IModelApp.accuDraw;
    const vp = { setAnimator: vi.fn(), invalidateDecorations: vi.fn() };
    accudraw.currentView = vp as unknown as ScreenViewport;
    accudraw.currentState = state;
    accudraw.changeCompassMode(true);
    accudraw.currentView = undefined;
    accudraw.currentState = CurrentState.Inactive;
    return vp.setAnimator;
  };

  it("does not replace the viewport animator when the compass is not displayed", () => {
    expect(changeModeWithAnimation(CurrentState.Inactive)).not.toHaveBeenCalled();
  });

  it("sets the viewport animator when the compass is displayed", () => {
    expect(changeModeWithAnimation(CurrentState.Active)).toHaveBeenCalledOnce();
  });
});
