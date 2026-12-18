/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Guid, Id64, Id64Arg } from "@itwin/core-bentley";
import { EmptyLocalization, GeometryClass } from "@itwin/core-common";
import { Point3d } from "@itwin/core-geometry";
import { LocateFilterStatus, LocateResponse } from "../../ElementLocateManager";
import { HitDetail, HitPath, HitPriority, HitSource } from "../../HitDetail";
import { IModelApp } from "../../IModelApp";
import { BlankConnection, IModelConnection } from "../../IModelConnection";
import { IModelDisplayReference } from "../../IModelDisplayReference";
import { getForeignIModelDisplayReference } from "../../internal/ForeignIModelRef";
import { Pixel } from "../../render/Pixel";
import { SelectionSet } from "../../SelectionSet";
import { SpatialViewState } from "../../SpatialViewState";
import { ElementSetTool, ModifyElementSource } from "../../tools/ElementSetTool";
import { MultiIModelElementSetTool } from "../../tools/MultiIModelElementSetTool";
import { SelectionMethod, SelectionMode, SelectionProcessing, SelectionTool } from "../../tools/SelectTool";
import { BeButtonEvent } from "../../tools/Tool";
import { ToolSettings } from "../../tools/ToolSettings";
import { ReadPixelsArgs, ScreenViewport, Viewport } from "../../Viewport";
import { ViewRect } from "../../common/ViewRect";
import { createBlankConnection } from "../createBlankConnection";
import { openBlankViewport } from "../openBlankViewport";

class TestMultiTool extends MultiIModelElementSetTool {
  public linked = false;
  public selection = false;
  public clearSelection?: boolean;
  public groups = false;
  public required = 1;
  public modified = 0;
  public restarted = 0;
  public reinitialized = 0;
  public singleDragCandidates?: Id64Arg;
  public multiDragCandidates?: ReadonlyMap<IModelDisplayReference, Id64Arg>;
  public get testAgenda() { return this.agenda; }
  public get selectionModify() { return this.isSelectionSetModify; }
  protected override get allowExternalIModels() { return this.linked; }
  protected override get allowSelectionSet() { return this.selection; }
  protected override get clearSelectionSet() { return this.clearSelection ?? super.clearSelectionSet; }
  protected override get allowGroups() { return this.groups; }
  protected override get requiredElementCount() { return this.required; }
  protected override get controlKeyInvertsSelection() { return true; }
  protected override async onAgendaModified() { ++this.modified; }
  protected override async getDragSelectCandidates(vp: Viewport, origin: Point3d, corner: Point3d, method: SelectionMethod, overlap: boolean): Promise<Id64Arg> {
    return this.singleDragCandidates ?? super.getDragSelectCandidates(vp, origin, corner, method, overlap);
  }
  protected override async getMultiIModelDragSelectCandidates(vp: Viewport, origin: Point3d, corner: Point3d, method: SelectionMethod, overlap: boolean): Promise<ReadonlyMap<IModelDisplayReference, Id64Arg>> {
    return this.multiDragCandidates ?? super.getMultiIModelDragSelectCandidates(vp, origin, corner, method, overlap);
  }
  public override async onRestartTool() { ++this.restarted; }
  public override async onReinitialize() { ++this.reinitialized; }
  public selectSource() { this.setPreferredElementSource(); }
  public async buildSelection(ss = this.iModel.selectionSet) { return this.buildSelectionSetAgenda(ss); }
  public async buildHit(hit: HitDetail) { return this.buildLocateAgenda(hit); }
  public async buildDrag(vp: Viewport) { return this.buildDragSelectAgenda(vp, new Point3d(0, 0), new Point3d(10, 10), SelectionMethod.Box, true); }
  public async locate(ev: BeButtonEvent, newSearch: boolean) { return this.doLocate(ev, newSearch); }
  public setup() { this.setupAndPromptForNextAction(); }
}

// eslint-disable-next-line @typescript-eslint/no-deprecated
class TestLegacyTool extends ElementSetTool {
  public groups = false;
  public selection = false;
  public clearSelection?: boolean;
  public required = 1;
  public get testAgenda() { return this.agenda; }
  public get selectionModify() { return this.isSelectionSetModify; }
  protected override get allowGroups() { return this.groups; }
  protected override get allowSelectionSet() { return this.selection; }
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  protected override get clearSelectionSet() { return this.clearSelection ?? super.clearSelectionSet; }
  protected override get requiredElementCount() { return this.required; }
  public override async onRestartTool() { }
  public async buildHit(hit: HitDetail) { return this.buildLocateAgenda(hit); }
  public selectSource() { this.setPreferredElementSource(); }
}

class TestSelectionTool extends SelectionTool {
  public processed: Id64Arg[] = [];
  public processedMulti: ReadonlyMap<IModelConnection, Id64Arg>[] = [];

  public override async processSelection(ids: Id64Arg, process: SelectionProcessing): Promise<boolean> {
    this.processed.push(ids);
    return super.processSelection(ids, process);
  }

  public override async processMultiSelections(ids: ReadonlyMap<IModelConnection, Id64Arg>, process: SelectionProcessing): Promise<boolean> {
    this.processedMulti.push(ids);
    return super.processMultiSelections(ids, process);
  }

  public async processTestSelections(ids: ReadonlyMap<IModelDisplayReference, Id64Arg>, process: SelectionProcessing): Promise<boolean> {
    return this.processSelections(ids, process);
  }

  public async selectBox(vp: ScreenViewport): Promise<boolean> {
    const ev = new BeButtonEvent();
    ev.viewport = vp;
    return this.selectByPointsProcess(new Point3d(0, 0), new Point3d(10, 10), ev, SelectionMethod.Box, true);
  }
}

describe("MultiIModelElementSetTool", () => {
  let vp: ScreenViewport;
  let linkedIModel: BlankConnection;
  let linked: IModelDisplayReference;
  let tool: TestMultiTool;
  let oldVolumeSelection: boolean;
  let oldAllowExternalIModels: boolean;
  let oldSelectionToolAllowExternalIModels: boolean;

  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());
  beforeEach(() => {
    vp = openBlankViewport();
    linkedIModel = createBlankConnection("linked");
    const refs = vp.iModelRefs;
    if (!refs.isSpatial)
      throw new Error("Expected spatial references.");

    linked = refs.link({ iModel: linkedIModel });
    tool = new TestMultiTool();
    tool.targetView = vp;
    oldVolumeSelection = ToolSettings.enableVolumeSelection;
    oldAllowExternalIModels = IModelApp.locateManager.options.allowExternalIModels;
    oldSelectionToolAllowExternalIModels = ToolSettings.selectionToolAllowExternalIModels;
    ToolSettings.enableVolumeSelection = false;
  });
  afterEach(async () => {
    await tool.onCleanup();
    ToolSettings.enableVolumeSelection = oldVolumeSelection;
    ToolSettings.selectionToolAllowExternalIModels = oldSelectionToolAllowExternalIModels;
    IModelApp.locateManager.options.allowExternalIModels = oldAllowExternalIModels;
    vi.restoreAllMocks();
    vp[Symbol.dispose]();
    linkedIModel.closeSync();
  });

  function hit(ref: IModelDisplayReference, id = "0x1", viewport = vp, path?: HitPath): HitDetail {
    return new HitDetail({
      testPoint: new Point3d(),
      viewport,
      hitSource: HitSource.Application,
      hitPoint: new Point3d(),
      feature: { elementId: id, iModelRef: ref, modelId: "0x2", subCategoryId: "0x3", geometryClass: GeometryClass.Primary },
      priority: HitPriority.PlanarSurface,
      distXY: 0,
      distFraction: 0.5,
      path,
    });
  }

  function entry(elementId: string, iModelRef?: IModelDisplayReference) {
    return { elementId, iModel: iModelRef?.iModel ?? vp.iModel, iModelRef };
  }

  it("preserves the legacy tool's unqualified agenda behavior", async () => {
    const legacy = new TestLegacyTool();
    legacy.targetView = vp;
    expect(await legacy.buildHit(hit(vp.primaryIModelRef))).toBe(true);
    expect(legacy.testAgenda.elements).toEqual(["0x1"]);
    expect(await legacy.buildHit(hit(vp.primaryIModelRef))).toBe(false);
    await legacy.onCleanup();
    expect(vp.iModel.hilited.elements.hasId("0x1")).toBe(false);
  });

  it("preserves the legacy group-query fallback", async () => {
    const legacy = new TestLegacyTool();
    legacy.targetView = vp;
    legacy.groups = true;
    vi.spyOn(vp.iModel, "createQueryReader").mockImplementation(() => { throw new Error("query failed"); });
    expect(await legacy.buildHit(hit(vp.primaryIModelRef))).toBe(true);
    expect(legacy.testAgenda.elements).toEqual(["0x1"]);
    await legacy.onCleanup();
  });

  it("preserves group members read before a legacy query fails", async () => {
    const legacy = new TestLegacyTool();
    legacy.targetView = vp;
    legacy.groups = true;
    const reader = vp.iModel.createQueryReader("SELECT ECInstanceId FROM BisCore.GeometricElement");
    vi.spyOn(reader, Symbol.asyncIterator).mockImplementation(async function* () {
      yield { parentId: "0x2", id: "0x3", toRow: () => ({}), toArray: () => [], getMetaData: () => [] };
      throw new Error("query failed");
    });
    vi.spyOn(vp.iModel, "createQueryReader").mockReturnValue(reader);
    expect(await legacy.buildHit(hit(vp.primaryIModelRef))).toBe(true);
    expect(legacy.testAgenda.elements).toEqual(["0x1", "0x2", "0x3"]);
    await legacy.onCleanup();
  });

  it("opts into linked hits and keeps colliding Ids distinct through filtering and reset cycling", async () => {
    const primaryHit = hit(vp.primaryIModelRef);
    const linkedHit = hit(linked);
    expect(await tool.filterHit(linkedHit)).toBe(LocateFilterStatus.Reject);
    tool.linked = true;
    expect(await tool.buildHit(primaryHit)).toBe(true);
    expect(await tool.filterHit(linkedHit)).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildHit(linkedHit)).toBe(true);
    expect(tool.testAgenda.elements).toEqual(["0x1", "0x1"]);
    expect(await tool.filterHit(linkedHit)).toBe(LocateFilterStatus.Reject);

    const locate = vi.spyOn(IModelApp.locateManager, "doLocate").mockResolvedValue(primaryHit);
    const ev = new BeButtonEvent();
    ev.viewport = vp;
    expect(await tool.locate(ev, false)).toBe(true);
    expect(locate).toHaveBeenCalled();
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", vp.primaryIModelRef)]);
  });

  it("cycles to a linked element even when its ID exists in the primary agenda", async () => {
    tool.linked = true;
    await tool.buildHit(hit(vp.primaryIModelRef, "0x1"));
    await tool.buildHit(hit(vp.primaryIModelRef, "0x2"));
    vi.spyOn(IModelApp.locateManager, "doLocate").mockResolvedValue(hit(linked, "0x1"));
    const ev = new BeButtonEvent();
    ev.viewport = vp;
    expect(await tool.locate(ev, false)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([
      entry("0x1", vp.primaryIModelRef),
      entry("0x1", linked),
    ]);
  });

  it.each([false, true])("picks from another view of the same connection (linked support: %s)", async (linkedSupport) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using other = openBlankViewport({ iModel: vp.iModel });
    tool.linked = linkedSupport;
    expect(other.primaryIModelRef).not.toBe(vp.primaryIModelRef);
    const otherHit = hit(other.primaryIModelRef, "0x1", other);
    expect(await tool.filterHit(otherHit)).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildHit(otherHit)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", other.primaryIModelRef)]);
    expect(await tool.filterHit(hit(vp.primaryIModelRef))).toBe(LocateFilterStatus.Reject);
    expect(await tool.buildHit(hit(vp.primaryIModelRef))).toBe(false);
  });

  it("rejects hits in a view with a different primary iModel", async () => {
    using other = openBlankViewport();
    const refs = other.iModelRefs;
    if (!refs.isSpatial)
      throw new Error("Expected spatial references.");

    const otherLinked = refs.link({ iModel: vp.iModel });
    tool.linked = true;
    expect(await tool.filterHit(hit(otherLinked, "0x1", other))).toBe(LocateFilterStatus.Reject);
  });

  it("recognizes linked hits through references from different views as the same element", async () => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using other = openBlankViewport({ iModel: vp.iModel });
    const otherRefs = other.iModelRefs;
    if (!otherRefs.isSpatial)
      throw new Error("Expected spatial references.");

    const otherLinked = otherRefs.link({ iModel: linkedIModel });
    tool.linked = true;
    expect(await tool.filterHit(hit(otherLinked, "0x1", other))).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildHit(hit(otherLinked, "0x1", other))).toBe(true);
    expect(await tool.filterHit(hit(linked))).toBe(LocateFilterStatus.Reject);
    expect(await tool.buildHit(hit(linked))).toBe(false);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", otherLinked)]);

    using unrelated = openBlankViewport();
    const otherUnrelated = otherRefs.link({ iModel: unrelated.iModel });
    expect(await tool.filterHit(hit(otherUnrelated, "0x2", other))).toBe(LocateFilterStatus.Accept);
    tool.linked = false;
    expect(await tool.filterHit(hit(otherUnrelated, "0x2", other))).toBe(LocateFilterStatus.Reject);
    tool.linked = true;
    vi.spyOn(tool, "isControlDown", "get").mockReturnValue(true);
    expect(await tool.buildHit(hit(linked))).toBe(true);
    expect(tool.testAgenda.isEmpty).toBe(true);
  });

  it.each([false, true])("accepts foreign hits only for supported connections (linked support: %s)", async (linkedSupport) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    tool.linked = linkedSupport;
    const primaryForeign = getForeignIModelDisplayReference(vp.iModelRefs, vp.iModel);
    const linkedForeign = getForeignIModelDisplayReference(vp.iModelRefs, linkedIModel);
    expect(await tool.filterHit(hit(primaryForeign))).toBe(LocateFilterStatus.Accept);
    expect(await tool.filterHit(hit(linkedForeign))).toBe(linkedSupport ? LocateFilterStatus.Accept : LocateFilterStatus.Reject);
    using unrelated = openBlankViewport();
    const unrelatedForeign = getForeignIModelDisplayReference(vp.iModelRefs, unrelated.iModel);
    expect(await tool.filterHit(hit(unrelatedForeign))).toBe(LocateFilterStatus.Reject);

    using attached = openBlankViewport({ iModel: vp.iModel });
    const attachedForeign = getForeignIModelDisplayReference(attached.iModelRefs, vp.iModel);
    const attachmentHit = hit(attachedForeign, "0x1", vp, { viewAttachment: { viewport: attached, id: "0x9" } });
    expect(await tool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Accept);
  });

  it.each(["single", "multi"])("%s selection tool accepts foreign hits from supported connections and attachments", async (kind) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    ToolSettings.selectionToolAllowExternalIModels = kind === "multi";
    const selectionTool = new SelectionTool();
    selectionTool.targetView = vp;
    const foreign = getForeignIModelDisplayReference(vp.iModelRefs, vp.iModel);
    const foreignHit = hit(foreign, "0x1");
    expect(await selectionTool.filterHit(foreignHit)).toBe(LocateFilterStatus.Accept);
    const ev = new BeButtonEvent();
    ev.viewport = vp;
    await selectionTool.processHit(ev, foreignHit);
    expect(vp.iModel.selectionSet.elements.has("0x1")).toBe(true);
    expect(await selectionTool.filterHit(hit(vp.primaryIModelRef))).toBe(LocateFilterStatus.Accept);

    using attached = openBlankViewport({ iModel: vp.iModel });
    const attachmentHit = hit(attached.primaryIModelRef, "0x4", vp, { viewAttachment: { viewport: attached, id: "0x9" } });
    expect(await selectionTool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Accept);
    const attachedForeign = getForeignIModelDisplayReference(attached.iModelRefs, vp.iModel);
    const foreignAttachmentHit = hit(attachedForeign, "0x5", vp, { viewAttachment: { viewport: attached, id: "0x9" } });
    expect(await selectionTool.filterHit(foreignAttachmentHit)).toBe(LocateFilterStatus.Accept);
    await selectionTool.processHit(ev, attachmentHit);
    expect(vp.iModel.selectionSet.elements.has("0x4")).toBe(true);
  });

  it.each(["single", "multi"])("%s selection tool filters hover hits using the interacted viewport", async (kind) => {
    using other = openBlankViewport();
    ToolSettings.selectionToolAllowExternalIModels = kind === "multi";
    const selectionTool = new SelectionTool();
    selectionTool.targetView = vp;
    expect(selectionTool.isCompatibleViewport(other, false)).toBe(true);
    expect(selectionTool.targetView).toBe(vp);

    const otherHit = hit(other.primaryIModelRef, "0x1", other);
    expect(await selectionTool.filterHit(otherHit)).toBe(LocateFilterStatus.Accept);
    selectionTool.selectionMode = SelectionMode.Add;
    expect(await selectionTool.filterHit(otherHit)).toBe(LocateFilterStatus.Accept);
    other.iModel.selectionSet.add("0x1");
    expect(await selectionTool.filterHit(otherHit)).toBe(LocateFilterStatus.Reject);
    selectionTool.selectionMode = SelectionMode.Remove;
    expect(await selectionTool.filterHit(otherHit)).toBe(LocateFilterStatus.Accept);
  });

  it("only accepts attachment hits from iModels linked to the target view", async () => {
    tool.linked = true;
    ToolSettings.selectionToolAllowExternalIModels = true;
    const selectionTool = new SelectionTool();
    selectionTool.targetView = vp;
    using attached = openBlankViewport({ iModel: linkedIModel });
    const attachmentHit = hit(attached.primaryIModelRef, "0x4", vp, { viewAttachment: { viewport: attached, id: "0x9" } });
    expect(await tool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Accept);
    expect(await selectionTool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Accept);

    const refs = vp.iModelRefs;
    if (!refs.isSpatial)
      throw new Error("Expected spatial references.");
    refs.unlink(linked);
    expect(await tool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Reject);
    expect(await selectionTool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Reject);
    const ev = new BeButtonEvent();
    ev.viewport = vp;
    await selectionTool.processHit(ev, attachmentHit);
    expect(linkedIModel.selectionSet.isActive).toBe(false);
  });

  it("multi-iModel selection accepts foreign pixels only from supported connections", async () => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using attached = openBlankViewport({ iModel: vp.iModel });
    using unrelated = openBlankViewport();
    ToolSettings.selectionToolAllowExternalIModels = true;
    const selectionTool = new TestSelectionTool();
    selectionTool.targetView = vp;
    const foreign = getForeignIModelDisplayReference(vp.iModelRefs, linkedIModel);
    const attachedForeign = getForeignIModelDisplayReference(attached.iModelRefs, vp.iModel);
    const unrelatedForeign = getForeignIModelDisplayReference(vp.iModelRefs, unrelated.iModel);
    expect(await selectionTool.filterHit(hit(linked))).toBe(LocateFilterStatus.Accept);
    expect(await selectionTool.filterHit(hit(foreign))).toBe(LocateFilterStatus.Accept);
    vi.spyOn(vp, "cssPixelsToDevicePixels").mockImplementation((value) => value);
    vi.spyOn(vp, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
      const receive = args instanceof ViewRect ? receiver : args.receiver;
      receive?.({ getPixel: (x, y) => {
        if (y !== 5)
          return new Pixel.Data();

        const refs = [vp.primaryIModelRef, linked, foreign, attached.primaryIModelRef, attachedForeign, unrelatedForeign];
        const ref = refs[x - 4];
        if (!ref)
          return new Pixel.Data();

        const elementId = ["0x1", "0x4", "0x5", "0x6", "0x7", "0x8"][x - 4];
        return new Pixel.Data({
          feature: { iModelRef: ref, elementId, modelId: "0x2", subCategoryId: "0x3", geometryClass: GeometryClass.Primary },
          viewAttachmentId: ref === attached.primaryIModelRef || ref === attachedForeign ? "0x9" : undefined,
        });
      } });
    });

    expect(await selectionTool.selectBox(vp)).toBe(true);
    expect([...vp.iModel.selectionSet.elements]).toEqual(["0x1", "0x6", "0x7"]);
    expect([...linkedIModel.selectionSet.elements]).toEqual(["0x4", "0x5"]);
    expect(unrelated.iModel.selectionSet.isActive).toBe(false);
  });

  it("does not area-select foreign graphics from another version of the same iModel", async () => {
    const secondaryConnection = createBlankConnection("secondary");
    const secondary: IModelConnection = secondaryConnection;
    try {
      const iModelId = Guid.createValue();
      vi.spyOn(vp.iModel, "iModelId", "get").mockReturnValue(iModelId);
      vi.spyOn(secondary, "iModelId", "get").mockReturnValue(iModelId);
      const foreign = getForeignIModelDisplayReference(vp.iModelRefs, secondary);
      vi.spyOn(vp, "cssPixelsToDevicePixels").mockImplementation((value) => value);
      vi.spyOn(vp, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
        const receive = args instanceof ViewRect ? receiver : args.receiver;
        receive?.({ getPixel: (x, y) => x === 5 && y === 5 ? new Pixel.Data({
          feature: { iModelRef: foreign, elementId: "0x1", modelId: "0x2", subCategoryId: "0x3", geometryClass: GeometryClass.Primary },
        }) : new Pixel.Data() });
      });

      const selectionTool = new TestSelectionTool();
      selectionTool.targetView = vp;
      expect(await selectionTool.selectBox(vp)).toBe(false);
      expect(vp.iModel.selectionSet.isActive).toBe(false);
    } finally {
      secondaryConnection.closeSync();
    }
  });

  it("area-selects in another view of the target connection", async () => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using other = openBlankViewport({ iModel: vp.iModel });
    vi.spyOn(other, "cssPixelsToDevicePixels").mockImplementation((value) => value);
    vi.spyOn(other, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
      const receive = args instanceof ViewRect ? receiver : args.receiver;
      receive?.({ getPixel: (x, y) => x === 5 && y === 5 ? new Pixel.Data({
        feature: { iModelRef: other.primaryIModelRef, elementId: "0x1", modelId: "0x2", subCategoryId: "0x3", geometryClass: GeometryClass.Primary },
      }) : new Pixel.Data() });
    });

    const selectionTool = new TestSelectionTool();
    selectionTool.targetView = vp;
    expect(await selectionTool.selectBox(other)).toBe(true);
    expect([...vp.iModel.selectionSet.elements]).toEqual(["0x1"]);
  });

  it.each([false, true])("selection tool selects linked iModel elements according to setting: %s", async (allowExternal) => {
    ToolSettings.selectionToolAllowExternalIModels = allowExternal;
    const selectionTool = new TestSelectionTool();
    selectionTool.targetView = vp;
    linkedIModel.selectionSet.add("0x9");
    const ids = new Map<IModelDisplayReference, Id64Arg>([[vp.primaryIModelRef, "0x1"], [linked, "0x4"]]);
    expect(await selectionTool.processTestSelections(ids, SelectionProcessing.ReplaceSelectionWithElement)).toBe(true);
    expect([...vp.iModel.selectionSet.elements]).toEqual(["0x1"]);
    expect([...linkedIModel.selectionSet.elements]).toEqual(allowExternal ? ["0x4"] : []);
    expect(selectionTool.processed.map((processedIds) => [...Id64.iterable(processedIds)])).toEqual(allowExternal ? [] : [["0x1"]]);
    expect(selectionTool.processedMulti.map((byIModel) => [...byIModel.keys()])).toEqual(allowExternal ? [[vp.iModel, linkedIModel]] : []);

    const linkedOnly = new Map<IModelDisplayReference, Id64Arg>([[linked, "0x5"]]);
    expect(await selectionTool.processTestSelections(linkedOnly, SelectionProcessing.ReplaceSelectionWithElement)).toBe(allowExternal);
    expect(vp.iModel.selectionSet.isActive).toBe(!allowExternal);
    expect([...linkedIModel.selectionSet.elements]).toEqual(allowExternal ? ["0x5"] : []);
  });

  it("does not replace the selection when no element IDs are supplied", async () => {
    const selectionTool = new TestSelectionTool();
    selectionTool.targetView = vp;
    vp.iModel.selectionSet.add("0x1");
    const ids = new Map<IModelDisplayReference, Id64Arg>([[vp.primaryIModelRef, []]]);
    expect(await selectionTool.processTestSelections(ids, SelectionProcessing.ReplaceSelectionWithElement)).toBe(false);
    expect([...vp.iModel.selectionSet.elements]).toEqual(["0x1"]);
  });

  it.each([false, true])("accepts a selected viewport using the same connection (agenda created: %s)", async (createAgenda) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using other = openBlankViewport({ iModel: vp.iModel });
    vi.spyOn(tool, "requireWriteableTarget").mockReturnValue(false);
    if (createAgenda)
      await tool.buildHit(hit(vp.primaryIModelRef));

    await tool.onSelectedViewportChanged(vp, other);
    expect(tool.restarted).toBe(0);
    expect(tool.targetView).toBe(other);
    if (createAgenda) {
      expect(tool.testAgenda.iModel).toBe(vp.iModel);
      expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", vp.primaryIModelRef)]);
    }
  });

  it.each([false, true])("retains section attachment references independently of linked support: %s", async (linkedSupport) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using attached = openBlankViewport({ iModel: vp.iModel });
    tool.linked = linkedSupport;
    const attachmentHit = hit(attached.primaryIModelRef, "0x1", vp, { sectionDrawingAttachment: { viewport: attached } });
    expect(await tool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildHit(attachmentHit)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", attached.primaryIModelRef)]);
    vi.spyOn(IModelApp.locateManager, "doLocate").mockResolvedValue(attachmentHit);
    const ev = new BeButtonEvent();
    ev.viewport = vp;
    expect(await tool.locate(ev, false)).toBe(true);
    expect(tool.testAgenda.isEmpty).toBe(true);
  });

  it.each([false, true])("retains view attachment references with linked support: %s", async (linkedSupport) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using attached = openBlankViewport({ iModel: vp.iModel });
    tool.linked = linkedSupport;
    const attachmentHit = hit(attached.primaryIModelRef, "0x1", vp, { viewAttachment: { viewport: attached, id: "0x9" } });
    expect(await tool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildHit(attachmentHit)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", attached.primaryIModelRef)]);
    expect(await tool.filterHit(attachmentHit)).toBe(LocateFilterStatus.Reject);
  });

  it("collects active selection sets as one operation group across references", async () => {
    tool.linked = true;
    tool.selection = true;
    tool.required = 2;
    vp.iModel.selectionSet.add("0x1");
    linkedIModel.selectionSet.add("0x1");
    tool.selectSource();
    expect(tool.selectionModify).toBe(true);
    expect(await tool.buildSelection()).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([
      entry("0x1"),
      entry("0x1", linked),
    ]);
    expect(tool.testAgenda.groupMarks).toEqual([{ start: 0, source: ModifyElementSource.SelectionSet }]);
    expect(tool.modified).toBe(1);
  });

  it("uses the supplied selection set when linked iModels are disabled", async () => {
    const selectionSet = new SelectionSet(vp.iModel);
    selectionSet.add("0x1");
    vp.iModel.selectionSet.add("0x2");
    linkedIModel.selectionSet.add("0x3");
    expect(await tool.buildSelection(selectionSet)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1")]);
    expect(tool.testAgenda.groupMarks).toEqual([{ start: 0, source: ModifyElementSource.SelectionSet }]);
    expect(tool.modified).toBe(1);
  });

  it("uses the target view's selection sets when linked iModels are enabled", async () => {
    tool.linked = true;
    const selectionSet = new SelectionSet(vp.iModel);
    selectionSet.add("0x1");
    vp.iModel.selectionSet.add("0x2");
    linkedIModel.selectionSet.add("0x3");
    expect(await tool.buildSelection(selectionSet)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([
      entry("0x2"),
      entry("0x3", linked),
    ]);
  });

  it("uses a linked-only preselection when linked iModels are enabled", async () => {
    tool.linked = true;
    tool.selection = true;
    linkedIModel.selectionSet.add("0x1");
    tool.selectSource();
    expect(tool.selectionModify).toBe(true);
    expect(await tool.buildSelection()).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", linked)]);
  });

  it.each(["legacy", "primary-only", "linked"])("clears view-wide selections for %s tools that cannot use them", (kind) => {
    const activeTool = kind === "legacy" ? new TestLegacyTool() : tool;
    activeTool.targetView = vp;
    tool.linked = kind === "linked";
    linkedIModel.selectionSet.add("0x1");
    activeTool.selectSource();
    expect(linkedIModel.selectionSet.isActive).toBe(false);

    vp.iModel.selectionSet.add("0x2");
    linkedIModel.selectionSet.add("0x1");
    activeTool.selectSource();
    expect(vp.iModel.selectionSet.isActive).toBe(false);
    expect(linkedIModel.selectionSet.isActive).toBe(false);
  });

  it.each(["legacy", "primary-only", "linked"])("clears invalid selections for %s tools", (kind) => {
    const activeTool = kind === "legacy" ? new TestLegacyTool() : tool;
    activeTool.targetView = vp;
    activeTool.selection = true;
    activeTool.required = 3;
    tool.linked = kind === "linked";
    vp.iModel.selectionSet.add("0x2");
    linkedIModel.selectionSet.add("0x1");
    activeTool.selectSource();
    expect(activeTool.selectionModify).toBe(false);
    expect(vp.iModel.selectionSet.isActive).toBe(false);
    expect(linkedIModel.selectionSet.isActive).toBe(false);
  });

  it("reports the required element count for an invalid selection", () => {
    tool.selection = true;
    tool.required = 3;
    vp.iModel.selectionSet.add("0x1");
    const translate = vi.spyOn(IModelApp.localization, "getLocalizedString").mockReturnValue("selection message");
    const notify = vi.spyOn(IModelApp.notifications, "outputMessage");
    tool.selectSource();
    expect(translate).toHaveBeenCalledWith("CoreTools:tools.ElementSet.Error.ActiveSSWithoutElems", { requiredCount: 3 });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ briefMessage: "selection message" }));
  });

  it.each(["legacy", "primary-only", "linked"])("preserves invalid selections for %s tools that opt out of clearing", (kind) => {
    const activeTool = kind === "legacy" ? new TestLegacyTool() : tool;
    activeTool.targetView = vp;
    activeTool.selection = true;
    activeTool.clearSelection = false;
    activeTool.required = 3;
    tool.linked = kind === "linked";
    vp.iModel.selectionSet.add("0x2");
    linkedIModel.selectionSet.add("0x1");
    activeTool.selectSource();
    expect(activeTool.selectionModify).toBe(false);
    expect(vp.iModel.selectionSet.isActive).toBe(true);
    expect(linkedIModel.selectionSet.isActive).toBe(true);
  });

  it("uses only the primary selection set without linked opt-in", async () => {
    tool.selection = true;
    linkedIModel.selectionSet.add("0x1");
    tool.selectSource();
    expect(tool.selectionModify).toBe(false);
    expect(linkedIModel.selectionSet.isActive).toBe(false);
    vp.iModel.selectionSet.add("0x2");
    linkedIModel.selectionSet.add("0x1");
    tool.selectSource();
    expect(tool.selectionModify).toBe(true);
    expect(await tool.buildSelection()).toBe(true);
    expect(tool.testAgenda.elements).toEqual(["0x2"]);
    expect(linkedIModel.selectionSet.isActive).toBe(true);
  });

  it("queries groups against the hit reference and propagates query failures", async () => {
    tool.linked = true;
    tool.groups = true;
    const primaryQuery = vi.spyOn(vp.iModel, "createQueryReader");
    const linkedQuery = vi.spyOn(linkedIModel, "createQueryReader").mockImplementation(() => { throw new Error("query failed"); });
    await expect(tool.buildHit(hit(linked))).rejects.toThrow("query failed");
    expect(linkedQuery).toHaveBeenCalledOnce();
    expect(primaryQuery).not.toHaveBeenCalled();
    expect(tool.testAgenda.isEmpty).toBe(true);
  });

  it("selects visible primary and linked IDs from one drag operation only when opted in", async () => {
    vi.spyOn(vp, "cssPixelsToDevicePixels").mockImplementation((value) => value);
    vi.spyOn(vp, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
      const receive = args instanceof ViewRect ? receiver : args.receiver;
      receive?.({ getPixel: (x, y) => {
        const ref = x === 5 && y === 5 ? vp.primaryIModelRef : x === 6 && y === 6 ? linked : undefined;
        return ref ? new Pixel.Data({ feature: { iModelRef: ref, elementId: "0x1", modelId: "0x2", subCategoryId: "0x3", geometryClass: GeometryClass.Primary } }) : new Pixel.Data();
      } });
    });

    expect(await tool.buildDrag(vp)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1")]);
    tool.testAgenda.clear();
    tool.linked = true;
    expect(await tool.buildDrag(vp)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([
      entry("0x1", vp.primaryIModelRef),
      entry("0x1", linked),
    ]);
    expect(tool.testAgenda.groupMarks).toEqual([{ start: 0, source: ModifyElementSource.DragSelect }]);
    vi.spyOn(tool, "isControlDown", "get").mockReturnValue(true);
    expect(await tool.buildDrag(vp)).toBe(true);
    expect(tool.testAgenda.isEmpty).toBe(true);
  });

  it("retains the legacy drag-candidate hook when linked support is disabled", async () => {
    tool.singleDragCandidates = ["0x7"];
    expect(await tool.buildDrag(vp)).toBe(true);
    expect(tool.testAgenda.elements).toEqual(["0x7"]);
  });

  it("accepts drag candidates from another view for iModels in the target view", async () => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using other = openBlankViewport({ iModel: vp.iModel });
    const refs = other.iModelRefs;
    if (!refs.isSpatial)
      throw new Error("Expected spatial references.");

    const otherLinked = refs.link({ iModel: linkedIModel });
    tool.linked = true;
    tool.multiDragCandidates = new Map<IModelDisplayReference, Id64Arg>([[other.primaryIModelRef, "0x1"], [otherLinked, "0x2"]]);
    expect(await tool.buildDrag(other)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([
      entry("0x1", other.primaryIModelRef),
      entry("0x2", otherLinked),
    ]);
    expect(await tool.filterHit(hit(linked, "0x2"))).toBe(LocateFilterStatus.Reject);
  });

  it("retains primary, attachment, and foreign references from the same connection", async () => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using attached = openBlankViewport({ iModel: vp.iModel });
    const foreign = getForeignIModelDisplayReference(attached.iModelRefs, vp.iModel);
    tool.linked = true;
    vi.spyOn(vp, "cssPixelsToDevicePixels").mockImplementation((value) => value);
    vi.spyOn(vp, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
      const receive = args instanceof ViewRect ? receiver : args.receiver;
      receive?.({ getPixel: (x, y) => {
        if (y !== 5)
          return new Pixel.Data();

        const ref = x === 4 ? vp.primaryIModelRef : x === 5 ? attached.primaryIModelRef : x === 6 ? foreign : undefined;
        if (!ref)
          return new Pixel.Data();

        return new Pixel.Data({
          feature: { iModelRef: ref, elementId: x === 4 ? "0x1" : x === 5 ? "0x2" : "0x3", modelId: "0x4", subCategoryId: "0x5", geometryClass: GeometryClass.Primary },
          viewAttachmentId: x === 4 ? undefined : "0x9",
        });
      } });
    });

    expect(await tool.buildDrag(vp)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([
      entry("0x1", vp.primaryIModelRef),
      entry("0x2", attached.primaryIModelRef),
      entry("0x3", foreign),
    ]);
  });

  it("accepts linked candidates from the interacted view even if absent from the target view", async () => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    tool.linked = true;
    using other = openBlankViewport({ iModel: vp.iModel });
    using unrelated = openBlankViewport();
    const refs = other.iModelRefs;
    if (!refs.isSpatial)
      throw new Error("Expected spatial references.");

    const otherLinked = refs.link({ iModel: unrelated.iModel });
    vi.spyOn(other, "cssPixelsToDevicePixels").mockImplementation((value) => value);
    vi.spyOn(other, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
      const receive = args instanceof ViewRect ? receiver : args.receiver;
      receive?.({ getPixel: (x, y) => x === 5 && y === 5 ? new Pixel.Data({
        feature: { iModelRef: otherLinked, elementId: "0x1", modelId: "0x4", subCategoryId: "0x3", geometryClass: GeometryClass.Primary },
      }) : new Pixel.Data() });
    });
    const otherHit = hit(otherLinked, "0x1", other);
    expect(await tool.filterHit(otherHit)).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildDrag(other)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", otherLinked)]);
    vi.spyOn(tool, "isControlDown", "get").mockReturnValue(true);
    expect(await tool.filterHit(otherHit)).toBe(LocateFilterStatus.Accept);
    expect(await tool.buildHit(otherHit)).toBe(true);
    expect(tool.testAgenda.isEmpty).toBe(true);
  });

  it.each(["pixels", "override"])("accepts foreign drag candidates from supported connections via %s", async (source) => {
    tool.linked = true;
    const foreign = getForeignIModelDisplayReference(vp.iModelRefs, linkedIModel);
    if (source === "override") {
      tool.multiDragCandidates = new Map<IModelDisplayReference, Id64Arg>([
        [foreign, "0x1"],
        [vp.primaryIModelRef, "0x2"],
      ]);
    } else {
      vi.spyOn(vp, "cssPixelsToDevicePixels").mockImplementation((value) => value);
      vi.spyOn(vp, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
        const receive = args instanceof ViewRect ? receiver : args.receiver;
        receive?.({ getPixel: (x, y) => {
          const ref = x === 5 && y === 5 ? foreign : x === 6 && y === 6 ? vp.primaryIModelRef : undefined;
          const elementId = ref === foreign ? "0x1" : "0x2";
          return ref ? new Pixel.Data({ feature: { iModelRef: ref, elementId, modelId: "0x4", subCategoryId: "0x3", geometryClass: GeometryClass.Primary } }) : new Pixel.Data();
        } });
      });
    }

    expect(await tool.buildDrag(vp)).toBe(true);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", foreign), entry("0x2", vp.primaryIModelRef)]);
  });

  it("uses viewport compatibility to restart on a selected viewport change", async () => {
    tool.linked = true;
    vi.spyOn(tool, "requireWriteableTarget").mockReturnValue(false);
    await tool.onPostInstall();
    using other = openBlankViewport();
    const agenda = tool.testAgenda;
    agenda.add("0x1");
    expect(tool.isCompatibleViewport(vp, true)).toBe(true);
    expect(tool.isCompatibleViewport(other, false)).toBe(true);
    expect(tool.isCompatibleViewport(other, true)).toBe(false);
    expect(tool.targetView).toBe(vp);

    const compatibility = vi.spyOn(tool, "isCompatibleViewport");
    await tool.onSelectedViewportChanged(vp, other);
    expect(compatibility).toHaveBeenCalledWith(other, true);
    expect(tool.restarted).toBe(1);
    expect(tool.reinitialized).toBe(0);
    await tool.onCleanup();
    expect(agenda.isEmpty).toBe(true);
  });

  it("leaves unlinked agenda references for subclasses to handle", async () => {
    tool.linked = true;
    await tool.onPostInstall();
    using other = openBlankViewport();
    expect(await tool.filterHit(hit(other.primaryIModelRef, "0x1", other), new LocateResponse())).toBe(LocateFilterStatus.Reject);
    expect(await tool.buildHit(hit(linked))).toBe(true);
    const refs = vp.iModelRefs;
    if (!refs.isSpatial)
      throw new Error("Expected spatial references.");
    refs.unlink(linked);
    expect(tool.restarted).toBe(0);
    expect(tool.reinitialized).toBe(0);
    expect(tool.testAgenda.getEntries()).toEqual([entry("0x1", linked)]);
    expect(await tool.filterHit(hit(linked))).toBe(LocateFilterStatus.Reject);
    await tool.onCleanup();
    expect(tool.restarted).toBe(0);
  });

  it("leaves target view changes for subclasses to handle", async () => {
    vi.spyOn(tool, "requireWriteableTarget").mockReturnValue(false);
    await tool.onPostInstall();
    const agenda = tool.testAgenda;
    agenda.add("0x1");
    vp.changeView(SpatialViewState.createBlank(vp.iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }));
    expect(tool.restarted).toBe(0);
    expect(tool.reinitialized).toBe(0);
    expect(agenda.elements).toEqual(["0x1"]);
    expect(tool.isCompatibleViewport(vp, true)).toBe(true);
  });

  it("configures locate options according to linked support", () => {
    tool.setup();
    expect(IModelApp.locateManager.options.allowExternalIModels).toBe(false);
    tool.linked = true;
    tool.setup();
    expect(IModelApp.locateManager.options.allowExternalIModels).toBe(true);
  });
});
