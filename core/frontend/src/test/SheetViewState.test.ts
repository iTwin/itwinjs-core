/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BeEvent, OnUnexpectedError, UnexpectedErrors } from "@itwin/core-bentley";
import { Code, EmptyLocalization, ModelIdAndGeometryGuid } from "@itwin/core-common";
import { CategorySelectorState } from "../CategorySelectorState";
import { DisplayStyle2dState } from "../DisplayStyleState";
import { IModelApp } from "../IModelApp";
import { BlankConnection } from "../IModelConnection";
import { SheetViewState } from "../SheetViewState";
import { EntityChanges, TxnEntityChanges } from "../TxnEntityChanges";
import { createBlankConnection } from "./createBlankConnection";

describe("SheetViewState", () => {
  describe("listening for changes to its view attachments", () => {
    let iModel: BlankConnection;
    let onElementsChanged: BeEvent<(changes: TxnEntityChanges) => void>;
    let unexpectedErrors: unknown[];
    let previousErrorHandler: OnUnexpectedError;

    beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
    afterAll(async () => IModelApp.shutdown());

    beforeEach(() => {
      // An event swallows whatever its listeners throw and reports it here, so record it for `afterEach` to check.
      unexpectedErrors = [];
      previousErrorHandler = UnexpectedErrors.setHandler((error) => unexpectedErrors.push(error));

      // A sheet view only listens for changes to an iModel that can be edited, so present the blank connection as one.
      // `onModelGeometryChanged` is the other event the iModel itself listens to on a briefcase's `txns`.
      onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();
      const onModelGeometryChanged = new BeEvent<(changes: readonly ModelIdAndGeometryGuid[]) => void>();
      iModel = createBlankConnection();
      Object.defineProperties(iModel, {
        isBriefcaseConnection: { value: () => true, configurable: true },
        txns: { value: { onElementsChanged, onModelGeometryChanged }, configurable: true },
      });
    });

    afterEach(async () => {
      // Stop presenting the connection as a briefcase before closing it: code that reacts to this or any later
      // connection opening or closing must not find a briefcase whose `txns` is only the stand-in above.
      Reflect.deleteProperty(iModel, "isBriefcaseConnection");
      Reflect.deleteProperty(iModel, "txns");
      try {
        await iModel.close();
      } finally {
        UnexpectedErrors.setHandler(previousErrorHandler);
      }

      expect(unexpectedErrors).toEqual([]);
    });

    function createSheetView(): SheetViewState {
      const props = { model: "0x1", code: Code.createEmpty().toJSON() };
      const viewProps = { ...props, id: "0x52", classFullName: SheetViewState.classFullName, baseModelId: "0x45", categorySelectorId: "0x2", displayStyleId: "0x3", origin: { x: 0, y: 0 }, delta: { x: 1, y: 1 }, angle: 0 };
      const categories = new CategorySelectorState({ ...props, id: "0x2", classFullName: CategorySelectorState.classFullName, categories: [] }, iModel);
      const displayStyle = new DisplayStyle2dState({ ...props, id: "0x3", classFullName: DisplayStyle2dState.classFullName }, iModel);
      return new SheetViewState(viewProps, iModel, categories, displayStyle, { ...props, classFullName: "BisCore:Sheet", width: 1, height: 1, scale: 1 }, []);
    }

    it("listens on behalf of each view, including clones", () => {
      const view = createSheetView();
      expect(onElementsChanged.numberOfListeners).toBe(1);

      const clone = view.clone();
      expect(clone).not.toBe(view);
      expect(onElementsChanged.numberOfListeners).toBe(2);
    });

    // A view has no end of life at which to stop listening, so the iModel must not keep it alive through its listener.
    it("can be garbage-collected while the iModel remains open, leaving no listener once the event is next raised", async () => {
      const gc = (globalThis as { gc?: () => void }).gc;
      expect(gc, "vitest.config.mts must launch the browser with --js-flags=--expose-gc").toBeTypeOf("function");

      // Create the views in their own scope, so that nothing but the weak references below refers to them afterward.
      const views: Array<WeakRef<SheetViewState>> = [];
      (() => {
        const view = createSheetView();
        views.push(new WeakRef(view));
        for (let i = 0; i < 10; i++)
          views.push(new WeakRef(view.clone()));
      })();
      expect(onElementsChanged.numberOfListeners).toBe(views.length);

      // A dereferenced view stays alive until the current task ends, so collect before counting, and count rather than
      // hand the views to `expect`.
      const numAlive = () => views.reduce((count, view) => count + (view.deref() === undefined ? 0 : 1), 0);
      await vi.waitFor(() => {
        gc!();
        expect(numAlive()).toBe(0);
      }, { timeout: 10_000, interval: 50 });

      // A collected view's listener is also removed by a finalizer, but forcing a collection does not control when
      // finalizers run. Whichever listeners remain remove themselves the next time the event is raised, so raise it.
      onElementsChanged.raiseEvent(new EntityChanges({ insertedMeta: [], updatedMeta: [], deletedMeta: [], meta: [] }));
      expect(onElementsChanged.numberOfListeners).toBe(0);
    });
  });
});
