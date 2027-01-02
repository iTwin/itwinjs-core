/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CompressedId64Set, Id64Arg } from "@itwin/core-bentley";
import { EmptyLocalization } from "@itwin/core-common";
import { Transform } from "@itwin/core-geometry";
import { IModelApp } from "../../IModelApp";
import { BlankConnection } from "../../IModelConnection";
import { IModelDisplayReference } from "../../IModelDisplayReference";
import { SpatialViewState } from "../../SpatialViewState";
import { ModifyElementSource } from "../../tools/ElementSetTool";
import { MultiIModelElementAgenda } from "../../tools/MultiIModelElementAgenda";
import { ScreenViewport } from "../../Viewport";
import { createBlankConnection } from "../createBlankConnection";
import { openBlankViewport } from "../openBlankViewport";

describe("MultiIModelElementAgenda", () => {
  let vp: ScreenViewport;
  let linkedIModel: BlankConnection;
  let primary: IModelDisplayReference;
  let linked: IModelDisplayReference;
  let agenda: MultiIModelElementAgenda;

  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());
  beforeEach(() => {
    vp = openBlankViewport();
    primary = vp.primaryIModelRef;
    linkedIModel = createBlankConnection("linked");
    linked = SpatialViewState.createBlank(linkedIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }).iModelRefs.primary;
    agenda = new MultiIModelElementAgenda(primary.iModel);
  });
  afterEach(() => {
    agenda.clear();
    vp[Symbol.dispose]();
    linkedIModel.closeSync();
  });

  function mixed(primaryIds: Id64Arg, linkedIds: Id64Arg): ReadonlyMap<IModelDisplayReference, Id64Arg> {
    return new Map([[primary, primaryIds], [linked, linkedIds]]);
  }

  function entry(elementId: string, iModelRef?: IModelDisplayReference) {
    return { elementId, iModel: iModelRef?.iModel ?? primary.iModel, iModelRef };
  }

  it("iterates only iModels with agenda entries", () => {
    expect([...agenda.iModels]).toEqual([]);
    agenda.add("0x1");
    agenda.add(["0x1", "0x2"], linked);
    agenda.setSource(ModifyElementSource.DragSelect);
    expect(new Set(agenda.iModels)).toEqual(new Set([primary.iModel, linkedIModel]));

    agenda.remove("0x1", linked);
    expect(new Set(agenda.iModels)).toEqual(new Set([primary.iModel, linkedIModel]));
    agenda.popGroup();
    expect([...agenda.iModels]).toEqual([primary.iModel]);
    agenda.clear();
    expect([...agenda.iModels]).toEqual([]);
  });

  it("supports unqualified entries without a view or display reference", () => {
    const iModel = createBlankConnection("standalone");
    const standalone = new MultiIModelElementAgenda(iModel);
    try {
      expect(standalone.add("0x1")).toBe(true);
      expect(standalone.getEntry(0)).toEqual({ elementId: "0x1", iModel, iModelRef: undefined });
      expect(standalone.getTransformToParent(iModel)).toBeUndefined();
      expect(standalone.getOperationSets().get(iModel)?.transformToParent).toBeUndefined();
    } finally {
      standalone.clear();
      iModel.closeSync();
    }
  });

  it("groups unqualified and linked IDs without a primary display reference", () => {
    const candidates = new Map<IModelDisplayReference | undefined, Id64Arg>([
      [undefined, "0x1"],
      [linked, "0x1"],
    ]);
    expect(agenda.add(candidates)).toBe(true);
    agenda.setSource(ModifyElementSource.DragSelect);
    expect(agenda.getEntries()).toEqual([entry("0x1"), entry("0x1", linked)]);
    expect(agenda.groupMarks).toEqual([{ start: 0, source: ModifyElementSource.DragSelect }]);
    expect(agenda.getTransformToParent(primary.iModel)).toBeUndefined();
    expect(agenda.getTransformToParent(linkedIModel)).toBe(linked.linearTransformToParent);
    expect(agenda.getOperationSets().get(primary.iModel)?.transformToParent).toBeUndefined();
    expect(agenda.invert(candidates)).toBe(true);
    expect(agenda.isEmpty).toBe(true);
  });

  it("groups operation sets by connection with snapshot Ids and the first reference's shared transform", () => {
    expect(agenda.getOperationSets().size).toBe(0);

    const first = SpatialViewState.createBlank(linkedIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }).iModelRefs.primary;
    const transform = Transform.createTranslationXYZ(1, 2, 3);
    Object.defineProperty(first, "linearTransformToParent", { value: transform });
    agenda.add(new Map<IModelDisplayReference, Id64Arg>([
      [primary, ["0x1", "0x2"]],
      [first, "0x1"],
      [linked, ["0x1", "0x3"]],
    ]));

    const sets = agenda.getOperationSets();
    expect(sets.size).toBe(2);
    expect(sets.get(primary.iModel)?.elementIds).toEqual(new Set(["0x1", "0x2"]));
    expect(sets.get(primary.iModel)?.transformToParent).toBe(primary.linearTransformToParent);
    const linkedSet = sets.get(linkedIModel);
    expect(linkedSet?.elementIds).toEqual(new Set(["0x1", "0x3"]));
    expect(linkedSet?.transformToParent).toBe(transform);
    expect(agenda.getTransformToParent(linkedIModel)).toBe(transform);

    agenda.clear();
    expect(agenda.getTransformToParent(linkedIModel)).toBeUndefined();
    transform.setIdentity();
    expect(linkedSet?.elementIds).toEqual(new Set(["0x1", "0x3"]));
    expect(linkedSet?.transformToParent?.isIdentity).toBe(true);
  });

  it("keeps unqualified Ids compact and treats explicit default-reference Ids as the same entries", () => {
    const elements = agenda.elements;
    expect(agenda.add(["0x3", "0x1", "0x3"])).toBe(true);
    expect(agenda.add("0x1", primary)).toBe(false);
    expect(agenda.add(new Set(["0x2"]), primary)).toBe(true);
    expect(agenda.elements).toEqual(["0x3", "0x1", "0x2"]);
    expect(agenda.elements).toBe(elements);
    expect(agenda.add(agenda.elements)).toBe(false);
    expect(agenda.elements.slice(1)).toEqual(["0x1", "0x2"]);
    expect([...agenda.getElementIds()]).toEqual(["0x3", "0x1", "0x2"]);
    expect(agenda.getEntry(0)).toEqual(entry("0x3"));
    expect(agenda.getEntries()).toEqual([
      entry("0x3"),
      entry("0x1"),
      entry("0x2", primary),
    ]);
    expect(agenda.getTransformToParent(primary.iModel)).toBe(primary.linearTransformToParent);
    expect(agenda.getOperationSets().get(primary.iModel)?.transformToParent).toBe(primary.linearTransformToParent);
    expect([...CompressedId64Set.iterable(agenda.compressIds())]).toEqual(["0x1", "0x2", "0x3"]);
    expect(agenda.groupMarks).toEqual([
      { start: 0, source: ModifyElementSource.Unknown },
      { start: 2, source: ModifyElementSource.Unknown },
    ]);
  });

  it("uses the next retained reference when the first is removed", () => {
    const first = SpatialViewState.createBlank(linkedIModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }).iModelRefs.primary;
    Object.defineProperty(first, "linearTransformToParent", { value: Transform.createTranslationXYZ(1, 2, 3) });
    agenda.add("0x1", first);
    agenda.add("0x2", linked);
    expect(agenda.getTransformToParent(linkedIModel)).toBe(first.linearTransformToParent);
    agenda.remove("0x1", first);
    expect(agenda.getTransformToParent(linkedIModel)).toBe(linked.linearTransformToParent);
    expect(agenda.getOperationSets().get(linkedIModel)?.transformToParent).toBe(linked.linearTransformToParent);
  });

  it("preserves colliding Ids and uses one group for a multi-reference operation", () => {
    expect(agenda.add(mixed(["0x1", "0x2"], ["0x1", "0x3"]))).toBe(true);
    agenda.setSource(ModifyElementSource.Selected);
    expect(agenda.elements).toEqual(["0x1", "0x2", "0x1", "0x3"]);
    expect(agenda.getEntry(0)).toEqual(entry("0x1", primary));
    expect(agenda.getEntry(1)).toEqual(entry("0x2", primary));
    expect(agenda.getEntry(2)).toEqual(entry("0x1", linked));
    const entries = agenda.getEntries();
    expect(entries).toEqual([
      entry("0x1", primary),
      entry("0x2", primary),
      entry("0x1", linked),
      entry("0x3", linked),
    ]);
    expect(agenda.groupMarks).toEqual([{ start: 0, source: ModifyElementSource.Selected }]);
    expect([...agenda.getElementIds()]).toEqual(["0x1", "0x2"]);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual(["0x1", "0x3"]);
    expect([...CompressedId64Set.iterable(agenda.compressIds(linkedIModel))]).toEqual(["0x1", "0x3"]);
    expect(agenda.add(mixed("0x1", "0x1"))).toBe(false);
    expect(agenda.has("0x3")).toBe(false);
    expect(agenda.has("0x3", linkedIModel)).toBe(true);

    agenda.add("0x4");
    agenda.popGroup();
    expect(agenda.count).toBe(4);
    expect(agenda.getEntries()).toEqual(entries);
    agenda.popGroup();
    expect(agenda.isEmpty).toBe(true);
    expect(agenda.getEntries()).toEqual([]);
    expect(entries).toHaveLength(4);
    expect(agenda.groupMarks).toEqual([]);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual([]);
  });

  it("removes an entire non-drag group across references and adjusts subsequent marks", () => {
    agenda.add("0x8");
    agenda.add(mixed("0x1", ["0x1", "0x2"]));
    agenda.setSource(ModifyElementSource.Selected);
    agenda.add("0x9", linked);
    expect(agenda.remove("0x1", linkedIModel)).toBe(true);
    expect(agenda.elements).toEqual(["0x8", "0x9"]);
    expect(agenda.getEntry(1)).toEqual(entry("0x9", linked));
    expect(agenda.groupMarks.map((mark) => mark.start)).toEqual([0, 1]);
    expect(agenda.has("0x1")).toBe(false);
    expect(agenda.has("0x2", linkedIModel)).toBe(false);
    expect(agenda.remove("0x1", linked)).toBe(false);
    agenda.popGroup();
    expect(agenda.elements).toEqual(["0x8"]);
  });

  it("removes only matching drag-selected entries and drops empty groups", () => {
    agenda.add(mixed(["0x1", "0x2"], "0x1"));
    agenda.setSource(ModifyElementSource.DragSelect);
    agenda.add("0x3", linked);
    expect(agenda.remove("0x1", linked)).toBe(true);
    expect(agenda.has("0x1")).toBe(true);
    expect(agenda.groupMarks.map((mark) => mark.start)).toEqual([0, 2]);
    expect(agenda.remove(["0x1", "0x2"])).toBe(true);
    expect(agenda.elements).toEqual(["0x3"]);
    expect(agenda.getEntry(0)).toEqual(entry("0x3", linked));
    expect(agenda.groupMarks.map((mark) => mark.start)).toEqual([0]);
    expect(agenda.remove("0x3")).toBe(false);
    expect(agenda.remove("0x3", linked)).toBe(true);
    expect(agenda.isEmpty).toBe(true);
    expect(agenda.groupMarks).toEqual([]);
  });

  it("removes IDs by connection without removing matching IDs in another iModel", () => {
    agenda.add(mixed("0x1", ["0x1", "0x2"]));
    agenda.setSource(ModifyElementSource.DragSelect);
    expect(agenda.remove("0x1", linkedIModel)).toBe(true);
    expect(agenda.has("0x1", primary.iModel)).toBe(true);
    expect(agenda.has("0x1", linkedIModel)).toBe(false);
    expect(agenda.remove("0x1", linkedIModel)).toBe(false);
    expect(agenda.remove("0x1", primary.iModel)).toBe(true);
    expect(agenda.getEntries()).toEqual([entry("0x2", linked)]);
  });

  it("partitions inversion before group removal and deduplicates additions", () => {
    agenda.add(mixed("0x1", "0x1"));
    agenda.setSource(ModifyElementSource.Selected);
    expect(agenda.invert(mixed(["0x1", "0x2", "0x2"], ["0x1", "0x3", "0x3"]))).toBe(true);
    expect(agenda.elements).toEqual(["0x2", "0x3"]);
    expect(agenda.getEntry(0)).toEqual(entry("0x2", primary));
    expect(agenda.getEntry(1)).toEqual(entry("0x3", linked));
    expect(agenda.groupMarks).toEqual([{ start: 0, source: ModifyElementSource.Unknown }]);
    agenda.setSource(ModifyElementSource.DragSelect);
    expect(agenda.invert(mixed("0x2", "0x3"))).toBe(true);
    expect(agenda.isEmpty).toBe(true);
    expect(agenda.invert(mixed([], []))).toBe(false);
    expect(agenda.add([])).toBe(false);
    expect(agenda.remove(new Map())).toBe(false);
  });

  it("updates each connection's hilite set without disturbing selected elements", () => {
    primary.iModel.selectionSet.add("0x2");
    linked.iModel.selectionSet.add("0x3");
    agenda.add(mixed(["0x1", "0x2"], ["0x1", "0x3"]));
    expect(primary.iModel.hilited.elements.hasId("0x1")).toBe(true);
    expect(linked.iModel.hilited.elements.hasId("0x1")).toBe(true);
    expect(primary.iModel.hilited.elements.hasId("0x2")).toBe(true);
    expect(linked.iModel.hilited.elements.hasId("0x3")).toBe(true);
    agenda.clear();
    expect(primary.iModel.hilited.elements.hasId("0x1")).toBe(false);
    expect(linked.iModel.hilited.elements.hasId("0x1")).toBe(false);
    expect(primary.iModel.hilited.elements.hasId("0x2")).toBe(true);
    expect(linked.iModel.hilited.elements.hasId("0x3")).toBe(true);
  });

  it("deduplicates across references to the same connection and retains the first reference", () => {
    const alternate = SpatialViewState.createBlank(primary.iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }).iModelRefs.primary;
    expect(agenda.add("0x1", alternate)).toBe(true);
    expect(agenda.add("0x1", primary)).toBe(false);
    expect(agenda.length).toBe(1);
    expect(agenda.getEntry(0)).toEqual(entry("0x1", alternate));
    expect(agenda.has("0x1", primary.iModel)).toBe(true);
    expect(agenda.find("0x1")).toBe(true);
    expect([...agenda.getElementIds(primary.iModel)]).toEqual(["0x1"]);
    expect(primary.iModel.hilited.elements.hasId("0x1")).toBe(true);
    agenda.popGroup();
    expect(primary.iModel.hilited.elements.hasId("0x1")).toBe(false);
  });

  it("queries IDs by connection across references, including the default connection", () => {
    const alternate = SpatialViewState.createBlank(primary.iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }).iModelRefs.primary;
    agenda.add(new Map<IModelDisplayReference, Id64Arg>([
      [primary, "0x3"],
      [alternate, ["0x1", "0x2"]],
      [linked, ["0x1", "0x4"]],
    ]));

    expect([...agenda.getElementIds()]).toEqual(["0x3", "0x1", "0x2"]);
    expect(agenda.orderIds().array).toEqual(["0x1", "0x2", "0x3"]);
    expect([...CompressedId64Set.iterable(agenda.compressIds())]).toEqual(["0x1", "0x2", "0x3"]);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual(["0x1", "0x4"]);
    expect(agenda.orderIds(linkedIModel).array).toEqual(["0x1", "0x4"]);
    expect([...CompressedId64Set.iterable(agenda.compressIds(linkedIModel))]).toEqual(["0x1", "0x4"]);
    expect(agenda.has("0x2", primary.iModel)).toBe(true);
    expect(agenda.find("0x2", linkedIModel)).toBe(false);
    expect(agenda.has("0x1", linkedIModel)).toBe(true);
  });

  it("removes and inverts entries through any reference to the same connection", () => {
    const alternate = SpatialViewState.createBlank(primary.iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }).iModelRefs.primary;
    expect(agenda.add(new Map([[primary, ["0x1", "0x2"]], [alternate, ["0x1", "0x3"]]]))).toBe(true);
    agenda.setSource(ModifyElementSource.DragSelect);
    expect(agenda.getEntries()).toEqual([
      entry("0x1", primary),
      entry("0x2", primary),
      entry("0x3", alternate),
    ]);
    expect(agenda.remove("0x1", alternate)).toBe(true);
    expect(agenda.invert(new Map([[alternate, ["0x2", "0x4"]], [primary, ["0x2", "0x4"]]]))).toBe(true);
    expect(agenda.getEntries()).toEqual([
      entry("0x3", alternate),
      entry("0x4", alternate),
    ]);
    expect(primary.iModel.hilited.elements.hasId("0x2")).toBe(false);
    expect(primary.iModel.hilited.elements.hasId("0x4")).toBe(true);
    agenda.popGroup();
    expect(agenda.getEntries()).toEqual([entry("0x3", alternate)]);
  });

  it("tracks connection-specific Ids as entries are removed and added", () => {
    expect([...agenda.getElementIds(linkedIModel)]).toEqual([]);
    agenda.add(mixed(["0x1", "0x2"], ["0x1", "0x3"]));
    agenda.setSource(ModifyElementSource.DragSelect);
    expect([...agenda.getElementIds()]).toEqual(["0x1", "0x2"]);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual(["0x1", "0x3"]);

    agenda.remove("0x1", linked);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual(["0x3"]);
    agenda.remove("0x3", linked);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual([]);
    agenda.add("0x4", linked);
    expect([...agenda.getElementIds(linkedIModel)]).toEqual(["0x4"]);
    agenda.popGroup();
    expect([...agenda.getElementIds(linkedIModel)]).toEqual([]);
    agenda.clear();
    expect([...agenda.getElementIds()]).toEqual([]);
  });

  it("keeps reference indices aligned when removing, appending, and clearing entries", () => {
    agenda.add("0x1");
    agenda.add(mixed("0x2", ["0x1", "0x3"]));
    agenda.setSource(ModifyElementSource.DragSelect);
    agenda.add("0x4");
    agenda.remove("0x1", linked);
    expect(agenda.elements).toEqual(["0x1", "0x2", "0x3", "0x4"]);
    expect(agenda.getEntries().map((value) => value.iModelRef)).toEqual([undefined, primary, linked, undefined]);
    agenda.remove("0x3", linked);
    expect(agenda.getEntries().map((value) => value.iModelRef)).toEqual([undefined, primary, undefined]);
    agenda.add("0x5", linked);
    expect(agenda.getEntry(3)).toEqual(entry("0x5", linked));
    agenda.popGroup();
    agenda.add("0x6");
    expect(agenda.getEntry(3)).toEqual(entry("0x6"));
    agenda.clear();
    agenda.add("0x7", linked);
    agenda.add("0x8");
    expect(agenda.getEntry(0)).toEqual(entry("0x7", linked));
    expect(agenda.getEntry(1)).toEqual(entry("0x8"));
  });

  it("rejects invalid entry indices instead of attributing them to the default reference", () => {
    agenda.add("0x1");
    for (const index of [-1, 0.5, 1, Number.NaN]) {
      expect(() => agenda.getEntry(index)).toThrow(RangeError);
    }

    agenda.clear();
    expect(() => agenda.getEntry(0)).toThrow(RangeError);
  });

  it("does not modify hilite when management is disabled", () => {
    agenda.manageHiliteState = false;
    agenda.add(mixed("0x1", "0x1"));
    expect(primary.iModel.hilited.elements.hasId("0x1")).toBe(false);
    expect(linked.iModel.hilited.elements.hasId("0x1")).toBe(false);
    primary.iModel.hilited.add({ elements: ["0x1"] });
    agenda.clear();
    expect(primary.iModel.hilited.elements.hasId("0x1")).toBe(true);
  });
});
