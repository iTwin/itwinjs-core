/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BatchType, Frustum, FrustumPlanes, RenderSchedule } from "@itwin/core-common";
import { ClipVector, Range3d, Transform } from "@itwin/core-geometry";
import { IModelTileTree, Tile, TileDrawArgs, TileLoadPriority } from "../../tile/internal";
import { BlankConnection } from "../../IModelConnection";
import { PhysicalModelState } from "../../ModelState";
import { SpatialViewState } from "../../SpatialViewState";
import { MockRender } from "../../internal/render/MockRender";
import { createPrimaryTileTreeReference } from "../../internal/tile/PrimaryTileTree";
import { createBlankConnection } from "../createBlankConnection";

describe("Primary tile tree frontend schedules", () => {
  let iModel: BlankConnection;

  beforeEach(async () => {
    await MockRender.App.startup({ tileAdmin: { enableFrontendScheduleScripts: true } });
    iModel = createBlankConnection();
  });

  afterEach(async () => {
    iModel.closeSync();
    await MockRender.App.shutdown();
  });

  it("reuses sibling visibility during pans but respects the current frustum, LOD and content", () => {
    using tree = new IModelTileTree({
      id: "0x10", modelId: "0x10", iModel, location: Transform.createIdentity(), priority: TileLoadPriority.Primary, tileScreenSize: 512,
      options: { allowInstancing: true, edges: false, batchType: BatchType.Primary, is3d: true, timeline: undefined },
      rootTile: { contentId: "", range: Range3d.createXYZXYZ(0, 0, 0, 8, 8, 8).toJSON(), maximumSize: 512, isLeaf: false },
    }, { edges: false, type: BatchType.Primary });
    const parent = tree.staticBranch;
    parent.setContent({ graphic: new MockRender.Graphic() });
    const markUsed = vi.fn();
    const markReady = vi.fn();
    const insertMissing = vi.fn();
    const select = (left: number, size = 1024, viewClip?: ClipVector, isCameraOn = false, childSize = 256) => {
      markUsed.mockClear();
      markReady.mockClear();
      insertMissing.mockClear();
      const selected: Tile[] = [];
      const frustum = Frustum.fromRange(Range3d.createXYZXYZ(left, -2, -2, left + 12, 10, 10));
      if (isCameraOn) {
        const center = frustum.frontCenter;
        for (const corner of frustum.points.slice(4))
          corner.interpolate(0.125, center, corner);
      }
      const frustumPlanes = FrustumPlanes.fromFrustum(frustum);
      parent.selectTiles(selected, {
        location: Transform.createIdentity(), frustumPlanes, viewClip, context: { viewport: { isCameraOn } },
        markUsed, markReady, insertMissing, getPixelSize: (tile: Tile) => tile === parent ? size : childSize,
        pixelSizeScaleFactor: 1, tileSizeModifier: 1, parentsAndChildrenExclusive: true,
      } as unknown as TileDrawArgs, 0);
      return selected;
    };
    select(-2);
    const children = parent.iModelChildren ?? [];
    expect(children).toHaveLength(8);
    const refined = children[1];
    for (const child of children)
      child.setContent({ graphic: new MockRender.Graphic(), isLeaf: child !== refined, contentRange: child.range.clone() });

    expect(select(-2)).toEqual(children);
    using visibility = vi.spyOn(children[0], "computeVisibility");
    expect(select(-1)).toEqual(children);
    expect(visibility).not.toHaveBeenCalled();
    expect(markUsed).toHaveBeenCalledWith(parent);
    expect(markReady.mock.calls.map(([tile]) => tile)).toEqual(children);
    expect(insertMissing).not.toHaveBeenCalled();
    expect(select(-1, 256)).toEqual([parent]);
    expect(select(-1, 1024, ClipVector.createEmpty())).toEqual(children);
    expect(visibility).toHaveBeenCalled();
    visibility.mockClear();
    expect(select(-1, 1024, undefined, true)).toEqual(children);
    expect(visibility).not.toHaveBeenCalled();
    expect(select(5, 1024, undefined, true)).toEqual(children.filter((child) => child.range.high.x >= 5));
    expect(visibility).toHaveBeenCalled();
    expect(select(5)).toEqual(children.filter((child) => child.range.high.x >= 5));
    const first = children[0];
    first.setContent({ graphic: new MockRender.Graphic(), isLeaf: true, contentRange: Range3d.createXYZXYZ(0, 0, 0, 0.5, 0.5, 0.5) });
    // The old center is still visible, but the replacement content is not.
    expect(select(1)).toEqual(children.slice(1));
    expect(select(-1)).toEqual(children);
    // Refine one sibling and cross its LOD threshold without changing the parent decision.
    select(-2, 1024, undefined, true, 1024);
    const grandchildren = refined.iModelChildren ?? [];
    expect(grandchildren).toHaveLength(8);
    for (const tile of grandchildren)
      tile.setContent({ graphic: new MockRender.Graphic(), isLeaf: true });

    const mixed = [first, ...grandchildren, ...children.slice(2)];
    expect(select(-2, 1024, undefined, true, 1024)).toEqual(mixed);
    visibility.mockClear();
    expect(select(-1, 1024, undefined, true, 1024)).toEqual(mixed);
    expect(visibility).not.toHaveBeenCalled();
    expect(markUsed).toHaveBeenCalledWith(refined);
    expect(markReady.mock.calls.map(([tile]) => tile)).toEqual(mixed);
    expect(select(-1, 1024, undefined, true, 256)).toEqual(children);
    first.disposeContents();
    expect(select(-1)).toEqual([parent]);
    expect(insertMissing).toHaveBeenCalledWith(children[0]);
  });

  it("updates the tree owner when an element timeline is attached, replaced, or removed", () => {
    const view = SpatialViewState.createBlank(iModel, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 });
    const model = new PhysicalModelState({ id: "0x40", classFullName: "BisCore:PhysicalModel", modeledElement: { id: "0x40" } }, iModel);
    const ref = createPrimaryTileTreeReference(view.iModelRefs.primary, model);
    const originalOwner = ref.treeOwner;
    const createScript = (elementId: string) => RenderSchedule.Script.fromJSON([{
      modelId: model.id,
      elementTimelines: [{
        batchId: 1,
        elementIds: [elementId],
        colorTimeline: [{ time: 100, value: { red: 255, green: 0, blue: 0 } }, { time: 160, value: { red: 0, green: 255, blue: 0 } }],
      }],
    }]);

    view.displayStyle.scheduleScript = createScript("0x4a9");
    const animatedOwner = ref.treeOwner;
    expect(animatedOwner).not.toBe(originalOwner);
    expect(ref.treeOwner).toBe(animatedOwner);

    view.displayStyle.scheduleScript = createScript("0x4d7");
    const replacementOwner = ref.treeOwner;
    expect(replacementOwner).not.toBe(animatedOwner);
    expect(ref.treeOwner).toBe(replacementOwner);

    view.displayStyle.scheduleScript = undefined;
    expect(ref.treeOwner).toBe(originalOwner);
  });

  it("caches settled static tile selection per viewport and invalidates on view, content, or eviction changes", () => {
    using tree = new IModelTileTree({
      id: "0x11", modelId: "0x11", iModel, location: Transform.createIdentity(), priority: TileLoadPriority.Primary, tileScreenSize: 512,
      options: { allowInstancing: true, edges: false, batchType: BatchType.Primary, is3d: true, timeline: undefined },
      rootTile: { contentId: "", range: Range3d.createXYZXYZ(0, 0, 0, 8, 8, 8).toJSON(), maximumSize: 512, isLeaf: false },
    }, { edges: false, type: BatchType.Primary });

    const parent = tree.staticBranch;
    parent.setContent({ graphic: new MockRender.Graphic() });
    const vp = { tileUserId: 1, onDisposed: { addOnce: () => () => {} } };
    const makeVS = () => ({ worldToViewMap: {} });
    const frustumPlanes = FrustumPlanes.fromFrustum(Frustum.fromRange(Range3d.createXYZXYZ(-2, -2, -2, 10, 10, 10)));

    const makeArgs = (viewingSpace: any, tileSizeModifier = 1) => {
      const missingTiles = new Set<Tile>();
      const readyTiles = new Set<Tile>();
      const touchedTiles = new Set<Tile>();
      const markUsed = vi.fn();
      const args = {
        location: Transform.createIdentity(),
        viewingSpace,
        worldToViewMap: viewingSpace.worldToViewMap,
        frustumPlanes,
        readyTiles,
        touchedTiles,
        context: {
          viewport: vp,
          missingTiles,
          get hasMissingTiles() { return missingTiles.size > 0; },
          insertMissingTile: (tile: Tile) => missingTiles.add(tile),
          adjustPixelSizeForLOD: (px: number) => px,
        },
        markUsed,
        markReady: (t: Tile) => readyTiles.add(t),
        hasMissingTiles: false,
        insertMissing(this: TileDrawArgs, tile: Tile) { TileDrawArgs.prototype.insertMissing.call(this, tile); },
        processSelectedTiles: () => {},
        getPixelSize: (tile: Tile) => tile === parent ? 1024 : 256,
        pixelSizeScaleFactor: 1,
        tileSizeModifier,
        parentsAndChildrenExclusive: true,
      } as unknown as TileDrawArgs;
      return { args, missingTiles, readyTiles, markUsed };
    };

    const vs1 = makeVS();
    // Pass 1: children are missing -> must NOT cache.
    const p1 = makeArgs(vs1);
    tree.selectTiles(p1.args);
    const children = parent.iModelChildren ?? [];
    expect(children).toHaveLength(8);
    expect(p1.missingTiles.size).toBe(8);

    // Another reference can already have requested these children in the same scene.
    // An unchanged missingTiles.size does not mean the fallback parent is settled.
    const duplicate = makeArgs(vs1);
    for (const tile of p1.missingTiles)
      duplicate.missingTiles.add(tile);
    tree.selectTiles(duplicate.args);
    expect(duplicate.args.hasMissingTiles).toBe(true);
    const retry = makeArgs(vs1);
    tree.selectTiles(retry.args);
    expect(retry.missingTiles.size).toBe(8);

    // Load all 8 children.
    for (const child of children)
      child.setContent({ graphic: new MockRender.Graphic(), isLeaf: true });

    // A different model is still loading, but this draw can now cache its own selection.
    const p2 = makeArgs(vs1);
    p2.missingTiles.add({} as Tile);
    expect(tree.selectTiles(p2.args)).toEqual(children);
    expect(p2.args.hasMissingTiles).toBe(false);
    expect(p2.missingTiles.size).toBe(1);

    // Pass 3: stationary camera -> hits cache without traversing staticBranch.selectTiles!
    using selectSpy = vi.spyOn(parent, "selectTiles");
    const p3 = makeArgs(vs1);
    expect(tree.selectTiles(p3.args)).toEqual(children);
    expect(selectSpy).not.toHaveBeenCalled();
    expect(p3.markUsed).toHaveBeenCalledWith(parent);
    expect(Array.from(p3.readyTiles)).toEqual(children);

    // Camera change (new ViewingSpace) invalidates cache.
    const vs2 = makeVS();
    const p4 = makeArgs(vs2);
    expect(tree.selectTiles(p4.args)).toEqual(children);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    // tileSizeModifier change invalidates cache and switches LOD back to parent (512 * 2 >= 1024).
    selectSpy.mockClear();
    const p5 = makeArgs(vs2, 2);
    expect(tree.selectTiles(p5.args)).toEqual([parent]);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    const scaled = makeArgs(vs2, 2);
    Object.assign(scaled.args, { pixelSizeScaleFactor: 2 });
    expect(tree.selectTiles(scaled.args)).toEqual(children);

    // Re-cache children at modifier=1, then evict one child's contents via LRU -> cache invalidates automatically.
    expect(tree.selectTiles(makeArgs(vs2, 1).args)).toEqual(children);
    selectSpy.mockClear();
    children[0].disposeContents();
    const p6 = makeArgs(vs2, 1);
    tree.selectTiles(p6.args);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(p6.missingTiles.has(children[0])).toBe(true);
  });
});
