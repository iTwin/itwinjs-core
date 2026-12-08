import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BentleyStatus, Id64String } from "@itwin/core-bentley";
import { EmptyLocalization, GeometryClass } from "@itwin/core-common";
import { ClipPlane, ClipPlaneContainment, ClipPrimitive, ClipVector, ConvexClipPlaneSet, Point3d, Range3d, Vector3d } from "@itwin/core-geometry";
import { IModelApp } from "../IModelApp";
import { IModelDisplayReference } from "../IModelDisplayReference";
import { getAreaOrVolumeSelectionCandidates } from "../internal/DragSelection";
import { Pixel } from "../render/Pixel";
import { ElementSetTool, ModifyElementSource } from "../tools/ElementSetTool";
import { SelectionMethod } from "../tools/SelectTool";
import { ToolSettings } from "../tools/ToolSettings";
import { ReadPixelsArgs, ScreenViewport } from "../Viewport";
import { ViewRect } from "../common/ViewRect";
import { createBlankConnection } from "./createBlankConnection";
import { openBlankViewport } from "./openBlankViewport";

// eslint-disable-next-line @typescript-eslint/no-deprecated
class TestDragTool extends ElementSetTool {
  public override async onRestartTool() { }
  public override isElementIdValid(id: Id64String, source: ModifyElementSource): boolean {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return super.isElementIdValid(id, source);
  }
  public async candidates(vp: ScreenViewport) {
    this.targetView = vp;
    return this.getDragSelectCandidates(vp, new Point3d(0, 0), new Point3d(10, 10), SelectionMethod.Box, true);
  }
}

describe("Drag selection", () => {
  let vp: ScreenViewport;
  let originalVolumeSelection: boolean;
  let originalAllowExternalIModels: boolean;

  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());
  beforeEach(() => {
    originalVolumeSelection = ToolSettings.enableVolumeSelection;
    originalAllowExternalIModels = IModelApp.locateManager.options.allowExternalIModels;
    ToolSettings.enableVolumeSelection = false;
    IModelApp.locateManager.options.allowExternalIModels = false;
    vp = openBlankViewport();
    vi.spyOn(vp, "cssPixelsToDevicePixels").mockImplementation((value) => value);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vp[Symbol.dispose]();
    ToolSettings.enableVolumeSelection = originalVolumeSelection;
    IModelApp.locateManager.options.allowExternalIModels = originalAllowExternalIModels;
  });

  function pixel(ref: IModelDisplayReference, id = "0x1"): Pixel.Data {
    return new Pixel.Data({ feature: { iModelRef: ref, elementId: id, modelId: "0x2", subCategoryId: "0x3", geometryClass: GeometryClass.Primary } });
  }

  function pixels(getPixel: (x: number, y: number) => Pixel.Data): void {
    vi.spyOn(vp, "readPixels").mockImplementation((args: ViewRect | ReadPixelsArgs, _selector?: Pixel.Selector, receiver?: Pixel.Receiver) => {
      const receive = args instanceof ViewRect ? receiver : args.receiver;
      receive?.({ getPixel });
    });
  }

  const origin = { x: 0, y: 0 };
  const corner = { x: 10, y: 10 };

  it("gates linked pixels and keeps box outlines separate for matching IDs", async () => {
    const linkedIModel = createBlankConnection();
    try {
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected spatial references.");

      const linked = refs.link({ iModel: linkedIModel });
      pixels((x, y) => x === 5 && y === 5 ? pixel(vp.primaryIModelRef) : x === 0 && y === 0 ? pixel(linked) : new Pixel.Data());

      const primaryOnly = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, false, false);
      expect([...primaryOnly.get(vp.primaryIModelRef) ?? []]).toEqual(["0x1"]);
      expect(primaryOnly.has(linked)).toBe(false);
      const primaryOverlaps = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, false);
      expect(primaryOverlaps.has(linked)).toBe(false);

      const all = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, false, true);
      expect([...all.get(vp.primaryIModelRef) ?? []]).toEqual(["0x1"]);
      expect(all.has(linked)).toBe(false);
      const overlaps = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, true);
      expect([...overlaps.get(linked) ?? []]).toEqual(["0x1"]);
      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it.each([
    { viewAttachmentId: "0x9" },
    { inSectionDrawingAttachment: true },
    { viewAttachmentId: "0x9", inSectionDrawingAttachment: true },
  ])("preserves same-connection attachment references for single-model selection: %j", async (attachment) => {
    if (!vp.iModel.isBlankConnection())
      throw new Error("Expected a blank connection.");

    using first = openBlankViewport({ iModel: vp.iModel });
    using second = openBlankViewport({ iModel: vp.iModel });
    const firstRef = first.primaryIModelRef;
    const secondRef = second.primaryIModelRef;
    pixels((x, y) => {
      if (x === 5 && y === 5)
        return pixel(vp.primaryIModelRef);
      if (x === 6 && y === 6)
        return new Pixel.Data({ feature: pixel(firstRef, "0x4").feature, ...attachment });
      if (x === 7 && y === 7)
        return new Pixel.Data({ feature: pixel(secondRef, "0x5").feature, ...attachment });

      return new Pixel.Data();
    });

    const result = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, false);
    expect(result).toEqual(new Map([
      [vp.primaryIModelRef, new Set(["0x1"])],
      [firstRef, new Set(["0x4"])],
      [secondRef, new Set(["0x5"])],
    ]));
    expect(await new TestDragTool().candidates(vp)).toEqual(new Set(["0x1", "0x4", "0x5"]));

    const all = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, true);
    expect(all.get(vp.primaryIModelRef)).toEqual(new Set(["0x1"]));
    expect(all.get(firstRef)).toEqual(new Set(["0x4"]));
    expect(all.get(secondRef)).toEqual(new Set(["0x5"]));
  });

  it("excludes attachment pixels from another connection unless linked selection is enabled", async () => {
    const linkedIModel = createBlankConnection();
    try {
      const refs = vp.iModelRefs;
      expect(refs.isSpatial).toBe(true);
      if (!refs.isSpatial)
        return;
      const linked = refs.link({ iModel: linkedIModel });
      pixels((x, y) => x === 5 && y === 5 ? new Pixel.Data({
        feature: pixel(linked).feature,
        viewAttachmentId: "0x9",
        inSectionDrawingAttachment: true,
      }) : new Pixel.Data());
      expect(await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, false)).toEqual(new Map());
      const all = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, true);
      expect(all.get(linked)).toEqual(new Set(["0x1"]));
      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it("only accepts attachment pixels from iModels linked to the target view", async () => {
    const otherIModel = createBlankConnection();
    try {
      using attached = openBlankViewport({ iModel: otherIModel });
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected spatial references.");
      const linked = refs.link({ iModel: otherIModel });
      pixels((x, y) => x === 5 && y === 5 ? new Pixel.Data({
        feature: pixel(attached.primaryIModelRef).feature,
        viewAttachmentId: "0x9",
      }) : new Pixel.Data());
      expect(await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, true))
        .toEqual(new Map([[attached.primaryIModelRef, new Set(["0x1"])]]));
      refs.unlink(linked);
      expect(await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, true)).toEqual(new Map());
    } finally {
      otherIModel.closeSync();
    }
  });

  it("ElementSetTool accepts other references to the primary iModel and applies its filter", async () => {
    const linked = Object.create(vp.primaryIModelRef) as IModelDisplayReference;
    IModelApp.locateManager.options.allowExternalIModels = true;
    pixels((x, y) => x === 5 && y === 5 ? pixel(linked) : new Pixel.Data());
    const tool = new TestDragTool();
    const filter = vi.spyOn(tool, "isElementIdValid").mockReturnValue(true);
    expect(await tool.candidates(vp)).toEqual(new Set(["0x1"]));
    expect(filter).toHaveBeenCalledWith("0x1", ModifyElementSource.DragSelect);

    pixels((x, y) => x === 5 && y === 5 ? pixel(vp.primaryIModelRef) : new Pixel.Data());
    filter.mockReturnValue(false);
    expect(await tool.candidates(vp)).toEqual(new Set());
    expect(filter).toHaveBeenCalledWith("0x1", ModifyElementSource.DragSelect);
    filter.mockReturnValue(true);
    expect(await tool.candidates(vp)).toEqual(new Set(["0x1"]));
  });

  function volumeQuery(ref: IModelDisplayReference) {
    vi.spyOn(ref.iModel, "createQueryReader").mockReturnValue({
      async *[Symbol.asyncIterator]() {
        const idColumn = "ECInstanceId";
        for (const id of ["0x1", "0x4", "0x5"])
          yield { [idColumn]: id, category: "0x3" };
      },
    } as unknown as ReturnType<typeof ref.iModel.createQueryReader>);
    return vi.spyOn(ref.iModel, "getGeometryContainment").mockResolvedValue({
      status: BentleyStatus.SUCCESS,
      candidatesContainment: [ClipPlaneContainment.StronglyInside, ClipPlaneContainment.StronglyInside, ClipPlaneContainment.StronglyInside],
    });
  }

  function enableVolume(): void {
    ToolSettings.enableVolumeSelection = true;
    vi.spyOn(vp, "computeViewRange").mockReturnValue(Range3d.createXYZXYZ(-100, -100, -100, 100, 100, 100));
  }

  it("gates linked volume queries with the supplied option", async () => {
    enableVolume();
    const linkedIModel = createBlankConnection();
    try {
      const refs = vp.iModelRefs;
      expect(refs.isSpatial).toBe(true);
      if (!refs.isSpatial)
        return;
      const linked = refs.link({ iModel: linkedIModel });
      const primaryQuery = volumeQuery(vp.primaryIModelRef);
      const linkedQuery = volumeQuery(linked);
      await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, false);
      expect(primaryQuery).toHaveBeenCalledOnce();
      expect(linkedQuery).not.toHaveBeenCalled();
      const result = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, true);
      expect(linkedQuery).toHaveBeenCalledOnce();
      expect(result.get(linked)).toEqual(new Set(["0x1", "0x4", "0x5"]));
      IModelApp.locateManager.options.allowExternalIModels = true;
      expect(await new TestDragTool().candidates(vp)).toEqual(new Set(["0x1", "0x4", "0x5"]));
      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it("maps view-clip containment to the filtered second-pass candidates", async () => {
    enableVolume();
    const query = volumeQuery(vp.primaryIModelRef);
    const candidates: string[][] = [];
    query.mockImplementation(async (request) => {
      candidates.push([...request.candidates]);
      return {
        status: BentleyStatus.SUCCESS,
        candidatesContainment: candidates.length === 1
          ? [ClipPlaneContainment.StronglyOutside, ClipPlaneContainment.StronglyInside, ClipPlaneContainment.StronglyInside]
          : [ClipPlaneContainment.StronglyOutside, ClipPlaneContainment.StronglyInside],
      };
    });
    vp.viewFlags = vp.viewFlags.with("clipVolume", true);
    const planes = ConvexClipPlaneSet.createEmpty();
    planes.addPlaneToConvexSet(ClipPlane.createNormalAndDistance(Vector3d.unitX(), -100));
    vi.spyOn(vp.view, "getViewClip").mockReturnValue(ClipVector.createCapture([ClipPrimitive.createCapture(planes)]));
    expect(await new TestDragTool().candidates(vp)).toEqual(new Set(["0x5"]));
    expect(candidates).toEqual([["0x1", "0x4", "0x5"], ["0x4", "0x5"]]);
  });

  it("merges transient pixels into volume results using sets", async () => {
    enableVolume();
    volumeQuery(vp.primaryIModelRef);
    const transient = vp.iModel.transientIds.getNext();
    pixels((x, y) => x === 5 && y === 5 ? pixel(vp.primaryIModelRef, transient) : new Pixel.Data());
    const result = await getAreaOrVolumeSelectionCandidates(vp, origin, corner, SelectionMethod.Box, true, false, undefined, true);
    expect(result.get(vp.primaryIModelRef)).toEqual(new Set(["0x1", "0x4", "0x5", transient]));
  });
});