/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmptyLocalization } from "@itwin/core-common";
import { ItemField, KeyinStatus } from "../AccuDraw";
import { IModelApp } from "../IModelApp";
import { AccuDrawViewportUI } from "../tools/AccuDrawViewportUI";

describe("AccuDrawViewportUI expression operators", () => {
  let accuDraw: AccuDrawViewportUI;

  beforeAll(async () => {
    accuDraw = new AccuDrawViewportUI();
    await IModelApp.startup({ accuDraw, localization: new EmptyLocalization() });
  });

  afterAll(async () => IModelApp.shutdown());

  /** Simulate typing `key` at the end of a partially entered `value` and return whether it started an expression. */
  function typeOperator(value: string, key: string, item = ItemField.DIST_Item): { handled: boolean, value: string } {
    const itemFields = [ItemField.DIST_Item, ItemField.ANGLE_Item, ItemField.X_Item, ItemField.Y_Item, ItemField.Z_Item].map(() => document.createElement("input"));
    const itemField = itemFields[item];
    itemField.value = value;
    itemField.selectionStart = itemField.selectionEnd = value.length;

    const ui = accuDraw as any;
    ui._controls = { itemFields, itemLocks: [] };
    ui._expression = undefined;
    accuDraw.setKeyinStatus(item, KeyinStatus.Partial);

    const handled: boolean = ui.doProcessExpressionKey(new KeyboardEvent("keydown", { key }), true, item);
    ui._controls = undefined;
    return { handled, value: itemField.value };
  }

  it("doesn't require a space before *", () => {
    expect(typeOperator("100", "*")).toEqual({ handled: true, value: "100 * " });
    expect(typeOperator("100 ", "*")).toEqual({ handled: true, value: "100 * " });
  });

  it("only requires a space before / when it could be a fraction", () => {
    expect(typeOperator("100", "/").handled).toBe(false);
    expect(typeOperator("100 ", "/")).toEqual({ handled: true, value: "100 / " });
    expect(typeOperator("100ft", "/")).toEqual({ handled: true, value: "100ft / " });
    expect(typeOperator("20'", "/")).toEqual({ handled: true, value: "20' / " });
    expect(typeOperator("45°", "/", ItemField.ANGLE_Item)).toEqual({ handled: true, value: "45° / " });
  });

  it("still requires a space before + or -", () => {
    expect(typeOperator("20'", "-").handled).toBe(false);
    expect(typeOperator("100", "+").handled).toBe(false);
    expect(typeOperator("100 ", "+")).toEqual({ handled: true, value: "100 + " });
  });

  it("ignores expression with non-finite result", () => {
    const ui = accuDraw as any;
    ui._expression = { item: ItemField.DIST_Item, operator: " / " };
    expect(ui.parseExpression("100 / 0", false)).toBe("100");
    ui._expression = undefined;
  });
});
