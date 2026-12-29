/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BeEvent, Id64 } from "@itwin/core-bentley";
import { Point2d, Range3d, Transform } from "@itwin/core-geometry";
import { ColorByName, ColorDef, EmptyLocalization, Feature, FeatureAppearance, FeatureAppearanceProvider, FeatureTable, PackedFeatureTable, RenderMode, RgbColor } from "@itwin/core-common";
import { ViewRect } from "../../../common/ViewRect";
import { IModelApp } from "../../../IModelApp";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { Target } from "../../../internal/render/webgl/Target";
import { BranchState } from "../../../internal/render/webgl/BranchState";
import { DrawCommands, extractHilitedVolumeClassifierCommands } from "../../../internal/render/webgl/DrawCommand";
import { FeatureOverrides } from "../../../internal/render/webgl/FeatureOverrides";
import { EmphasisFlags } from "../../../internal/render/webgl/RenderFlags";
import { desync } from "../../../internal/render/webgl/Sync";
import { Texture2DDataUpdater, Texture2DHandle, TextureHandle } from "../../../internal/render/webgl/Texture";
import { UniformHandle } from "../../../internal/render/webgl/UniformHandle";
import { Batch, Branch } from "../../../internal/render/webgl/Graphic";
import { openBlankViewport, readUniqueColors, testBlankViewport } from "../../openBlankViewport";
import { OvrFlags } from "../../../common/internal/render/OvrFlags";
import { Decorator } from "../../../ViewManager";
import { DecorateContext } from "../../../ViewContext";
import { GraphicType } from "../../../common/render/GraphicType";
import { createBlankConnection } from "../../createBlankConnection";

describe("FeatureOverrides", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  function makeTarget(): Target {
    const rect = new ViewRect(0, 0, 100, 50);
    const target = IModelApp.renderSystem.createOffscreenTarget(rect);
    expect(target).toBeInstanceOf(Target);
    const vp = openBlankViewport();
    target.reset(undefined, vp.primaryIModelRef);
    return target as Target;
  }

  function makeBranch(ovrs?: FeatureSymbology.Overrides): Branch {
    const branch = new GraphicBranch();
    branch.symbologyOverrides = ovrs;
    const graphic = IModelApp.renderSystem.createGraphicBranch(branch, Transform.identity);
    expect(graphic).toBeInstanceOf(Branch);
    return graphic as Branch;
  }

  function createBatch(featureTable: FeatureTable): Batch {
    const graphic = IModelApp.renderSystem.createGraphicList([]);
    const batch = IModelApp.renderSystem.createBatch(graphic, PackedFeatureTable.pack(featureTable), Range3d.createNull());
    expect(batch).toBeInstanceOf(Batch);
    return batch as Batch;
  }

  function makeBatch(): Batch {
    const featureTable = new FeatureTable(100, "0x123");
    featureTable.insertWithIndex(new Feature("0x456", "0x789"), 0);
    return createBatch(featureTable);
  }

  function makeBranchState(target: Target, appearanceProvider: FeatureAppearanceProvider): BranchState {
    const graphic = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { appearanceProvider }) as Branch;
    return BranchState.fromBranch(target.currentBranch, graphic);
  }

  function expectUniformFlags(ovrs: FeatureOverrides, expected: EmphasisFlags) {
    let flags: number | undefined;
    ovrs.bindUniformSymbologyFlags({ setUniform1f: (value: number) => { flags = value; } } as UniformHandle);
    expect(flags).toEqual(expected);
  }

  it("scans a new batch once and binds its initial uniform flags without a texture update", () => {
    using vp = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const { iModel } = vp;
    const source = makeSource();
    target.overrideFeatureSymbology(makeOverrides(source));
    iModel.hilited.modelSubCategoryMode = "intersection";
    iModel.hilited.add({ models: "0x123", subcategories: "0x789" });
    target.setFlashed({ iModel, id: "0x456" }, 1);
    const provider = makeBranchState(target, { getFeatureAppearance: () => FeatureAppearance.fromJSON({ emphasized: true, nonLocatable: true }) });
    using scans = vi.spyOn(batch.featureTable, "iterable");
    using updates = vi.spyOn(Texture2DHandle.prototype, "update");
    const ovrs = batch.getOverrides(iModel, target, provider);
    expectUniformFlags(ovrs, EmphasisFlags.Hilite | EmphasisFlags.Emphasized | EmphasisFlags.Flashed | EmphasisFlags.NonLocatable);
    expect(batch.getOverrides(iModel, target, provider)).toBe(ovrs);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(updates).not.toHaveBeenCalled();

    iModel.hilited.subcategories.clear();
    target.invalidateHilites();
    batch.getOverrides(iModel, target, provider);
    expectUniformFlags(ovrs, EmphasisFlags.Emphasized | EmphasisFlags.Flashed | EmphasisFlags.NonLocatable);
    source.onSourceDisposed.raiseEvent();
    expect(ovrs.isDisposed).toBe(true);
  });

  it("uploads the override table only when the first override appears and reuses it", () => {
    using vp = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const provider = makeBranchState(target, { getFeatureAppearance: () => FeatureAppearance.defaults });
    using create = vi.spyOn(TextureHandle, "createForData");
    const ovrs = batch.getOverrides(vp.iModel, target, provider);
    const data = ovrs.getUniformOverrides();
    expect(ovrs.isDisposed).toBe(false);
    expect(ovrs.byteLength).toBe(0);
    expect(create).not.toHaveBeenCalled();

    for (const hilited of [true, false, true]) {
      vp.iModel.hilited.elements.clear();
      if (hilited)
        vp.iModel.hilited.elements.addId("0x456");

      target.invalidateHilites();
      ovrs.update(batch.featureTable, provider);
      expectUniformFlags(ovrs, hilited ? EmphasisFlags.Hilite : EmphasisFlags.None);
      expect(ovrs.getUniformOverrides()).toBe(data);
      expect(ovrs.byteLength).toBe(data.byteLength);
      expect(create).toHaveBeenCalledTimes(1);
    }
  });

  it("detects a flash moving between iModels and additional flash updates during initial appearance evaluation", () => {
    using vp = openBlankViewport();
    using other = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const foreign = { iModel: other.iModel, id: "0x456" };
    target.setFlashed(foreign, 1);
    const state = makeBranchState(target, {
      getFeatureAppearance: () => {
        target.setFlashed({ iModel: vp.iModel, id: foreign.id }, 1);
        return FeatureAppearance.defaults;
      },
    });
    const ovrs = batch.getOverrides(vp.iModel, target, state);
    expectUniformFlags(ovrs, EmphasisFlags.Flashed);
    target.setFlashed(foreign, 1);
    batch.getOverrides(vp.iModel, target, state);
    expectUniformFlags(ovrs, EmphasisFlags.None);

    // Additional flashed IDs set during initial appearance evaluation must also be detected on the immediate update.
    using batch2 = makeBatch();
    target.setFlashed({ iModel: vp.iModel, id: "0x999" }, 1);
    const additionalState = makeBranchState(target, {
      getFeatureAppearance: () => {
        target.setFlashed({ iModel: vp.iModel, id: "0x999" }, 1, new Set(["0x456"]));
        return FeatureAppearance.defaults;
      },
    });
    const ovrs2 = batch2.getOverrides(vp.iModel, target, additionalState);
    expectUniformFlags(ovrs2, EmphasisFlags.Flashed);
  });

  it("restores a batch first created during an excluded pick and tracks subsequent exclusions", () => {
    using vp = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const provider = makeBranchState(target, { getFeatureAppearance: () => FeatureAppearance.defaults });
    using pick = vi.spyOn(target, "getPickExclusions");
    for (const exclude of [true, false, true, false]) {
      pick.mockReturnValue(exclude ? new Id64.Uint32Set("0x456") : undefined);
      desync(target.pickExclusionsSyncTarget);
      if (exclude)
        target.invalidateHilites();

      const ovrs = batch.getOverrides(vp.iModel, target, provider);
      expect(ovrs.allHidden).toBe(exclude);
    }
  });

  it("detects hilite and pick changes during initial appearance evaluation", () => {
    using vp = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const { iModel } = vp;
    using pick = vi.spyOn(target, "getPickExclusions");
    const state = makeBranchState(target, {
      getFeatureAppearance: () => {
        iModel.hilited.models.addId("0x123");
        pick.mockReturnValue(new Id64.Uint32Set("0x456"));
        desync(target.pickExclusionsSyncTarget);
        return FeatureAppearance.defaults;
      },
    });
    const ovrs = batch.getOverrides(iModel, target, state);
    const data = new Texture2DDataUpdater(ovrs.getUniformOverrides());
    expect(data.getOvrFlagsAtIndex(0)).toEqual(OvrFlags.Hilited | OvrFlags.InvisibleDuringPick);
    pick.mockReturnValue(undefined);
    desync(target.pickExclusionsSyncTarget);
    batch.getOverrides(iModel, target, state);
    expect(data.getOvrFlagsAtIndex(0)).toEqual(OvrFlags.Hilited);
  });

  it("refreshes earlier rows when the provider changes hilite mode without notifying the target", () => {
    using vp = openBlankViewport();
    const features = new FeatureTable(2, "0x123");
    features.insertWithIndex(new Feature("0x1", "0x789"), 0);
    features.insertWithIndex(new Feature("0x2", "0x789"), 1);
    using batch = createBatch(features);
    const hilites = vp.iModel.hilited;
    hilites.models.addId("0x123");
    let calls = 0;
    const target = vp.target as Target;
    const ovrs = batch.getOverrides(vp.iModel, target, makeBranchState(target, {
      getFeatureAppearance: () => {
        if (++calls === 2)
          hilites.modelSubCategoryMode = "intersection";

        return FeatureAppearance.defaults;
      },
    }));
    expect(calls).toBe(2);
    expect(ovrs.anyHilited).toBe(false);
    expect(new Texture2DDataUpdater(ovrs.lutData!).getOvrFlagsAtIndex(0)).toBe(OvrFlags.None);
  });

  it("does not hilite, emphasize or flash hidden features or disabled overrides", () => {
    using vp = openBlankViewport();
    const target = vp.target as Target;
    vp.iModel.hilited.elements.addId("0x456");
    target.setFlashed({ iModel: vp.iModel, id: "0x456" }, 1);
    for (const hidden of [true, false]) {
      using batch = makeBatch();
      batch.options.noHilite = batch.options.noEmphasis = batch.options.noFlash = !hidden;
      const ovrs = batch.getOverrides(vp.iModel, target, makeBranchState(target, { getFeatureAppearance: () => hidden ? undefined : FeatureAppearance.fromJSON({ emphasized: true }) }));
      expect(ovrs.allHidden).toBe(hidden);
      expect(ovrs.anyHilited).toBe(false);
      expectUniformFlags(ovrs, EmphasisFlags.None);
    }
  });

  it("refreshes unannounced hilites on the first direct update and clears uniform flags on context loss", () => {
    using vp = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const provider = makeBranchState(target, { getFeatureAppearance: () => FeatureAppearance.defaults });
    using ovrs = FeatureOverrides.createFromTarget(vp.iModel, target, {}, undefined);
    ovrs.initFromMap(batch.featureTable, provider);
    vp.iModel.hilited.elements.addId("0x456");
    ovrs.update(batch.featureTable, provider);
    expectUniformFlags(ovrs, EmphasisFlags.Hilite);

    using createTexture = vi.spyOn(TextureHandle, "createForData");
    createTexture.mockReturnValueOnce(undefined);
    ovrs.initFromMap(batch.featureTable, provider);
    ovrs.update(batch.featureTable, provider);
    expect(ovrs.lutData).toBeUndefined();
    expectUniformFlags(ovrs, EmphasisFlags.None);
  });

  it("filters volume classifier hilites using each batch's iModel", () => {
    const linkedIModel = createBlankConnection();
    try {
      testBlankViewport((vp) => {
        const refs = vp.iModelRefs;
        if (!refs.isSpatial)
          throw new Error("Expected a spatial viewport");

        const linkedRef = refs.link({ iModel: linkedIModel });
        const primaryBatch = makeBatch();
        const linkedBatch = makeBatch();
        primaryBatch.setContext(1, { iModelRef: refs.primary } as unknown as BranchState);
        linkedBatch.setContext(2, { iModelRef: linkedRef } as unknown as BranchState);
        linkedIModel.hilited.add({ elements: "0x456" });

        const makeDrawCommand = () => ({
          opcode: "drawPrimitive",
          primitive: { cachedGeometry: { asSurface: { mesh: { uniformFeatureId: 0 } } } },
        });
        const primaryDraw = makeDrawCommand();
        const linkedDraw = makeDrawCommand();
        const commands = [
          { opcode: "pushBatch", batch: primaryBatch }, primaryDraw, { opcode: "popBatch" },
          { opcode: "pushBatch", batch: linkedBatch }, linkedDraw, { opcode: "popBatch" },
        ] as unknown as DrawCommands;

        const filtered = extractHilitedVolumeClassifierCommands(commands);
        expect(filtered).not.toContain(primaryDraw);
        expect(filtered).toContain(linkedDraw);

        refs.unlink(linkedRef);
      });
    } finally {
      linkedIModel.closeSync();
    }
  });

  function makeOverrides(source?: FeatureSymbology.Source): FeatureSymbology.Overrides {
    return source ? FeatureSymbology.Overrides.withSource(source) : new FeatureSymbology.Overrides();
  }

  function makeSource(): FeatureSymbology.Source {
    return {
      onSourceDisposed: new BeEvent<() => void>(),
    };
  }

  it("is allocated per combination of target, batch, and source", () => {
    const t1 = makeTarget();
    const br1 = makeBranch();
    const ba1 = makeBatch();

    expect(ba1.perTargetData.data.length).toEqual(0);

    t1.overrideFeatureSymbology(makeOverrides());
    t1.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(1);
    t1.popBatch();

    t1.pushBranch(br1);
    t1.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(1);
    expect(ba1.perTargetData.data[0].featureOverrides.size).toEqual(1);
    expect(ba1.perTargetData.data[0].featureOverrides.get(undefined)).toBeDefined();
    t1.popBatch();
    t1.popBranch();

    const br2 = makeBranch();
    t1.pushBranch(br2);
    t1.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(1);
    expect(ba1.perTargetData.data[0].featureOverrides.size).toEqual(1);
    t1.popBatch();
    t1.popBranch();

    const s1 = makeSource();
    const br3 = makeBranch(makeOverrides(s1));
    t1.pushBranch(br3);
    t1.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(1);
    expect(ba1.perTargetData.data[0].featureOverrides.size).toEqual(2);
    expect(ba1.perTargetData.data[0].featureOverrides.get(s1)).toBeDefined();
    t1.popBatch();
    t1.popBranch();

    const br4 = makeBranch(makeOverrides(s1));
    t1.pushBranch(br4);
    t1.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(1);
    expect(ba1.perTargetData.data[0].featureOverrides.size).toEqual(2);
    t1.popBatch();
    t1.popBranch();

    const t2 = makeTarget();
    t2.pushBranch(br3);
    t2.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(2);
    expect(ba1.perTargetData.data[0].featureOverrides.size).toEqual(2);
    expect(ba1.perTargetData.data[1].featureOverrides.size).toEqual(1);
    t2.popBatch();
    t2.popBranch();

    const s2 = makeSource();
    const br5 = makeBranch(makeOverrides(s2));
    t2.pushBranch(br5);
    t2.pushBatch(ba1);
    expect(ba1.perTargetData.data.length).toEqual(2);
    expect(ba1.perTargetData.data[1].featureOverrides.get(s1)).toBeDefined();
    expect(ba1.perTargetData.data[1].featureOverrides.get(s2)).toBeDefined();
    expect(ba1.perTargetData.data[1].featureOverrides.size).toEqual(2);
    t2.popBatch();
    t2.popBranch();
  });

  it("is recomputed only when the associated symbology overrides change", () => {
    interface Overrides {
      buildLookupTable: () => void;
      updated: boolean;
    }

    function reset(overrides: Overrides[]): void {
      for (const ovr of overrides)
        ovr.updated = false;
    }

    function hook(overrides: Overrides[]): void {
      reset(overrides);
      for (const ovr of overrides)
        ovr.buildLookupTable = () => (ovr.updated = true);
    }

    const target = makeTarget();
    const o0 = makeOverrides();
    target.overrideFeatureSymbology(o0);
    const br0 = makeBranch();
    const s1 = makeSource();
    const o1 = makeOverrides(s1);
    const br1 = makeBranch(o1);
    const s2 = makeSource();
    const o2 = makeOverrides(s2);
    const br2 = makeBranch(o2);

    const batch = makeBatch();

    function update(): void {
      target.pushBatch(batch);
      target.popBatch();
      for (const branch of [br0, br1, br2]) {
        target.pushBranch(branch);
        target.pushBatch(batch);
        target.popBatch();
        target.popBranch();
      }
    }

    update();

    const ovrs = Array.from(batch.perTargetData.data[0].featureOverrides.values()) as unknown as Overrides[];
    hook(ovrs);

    expect(ovrs.length).toEqual(3);
    expect(Array.from(batch.perTargetData.data[0].featureOverrides.keys())).toStrictEqual([undefined, s1, s2]);

    expect(ovrs.some((x) => x.updated)).toBe(false);

    update();
    expect(ovrs.some((x) => x.updated)).toBe(false);

    target.overrideFeatureSymbology(makeOverrides());
    update();
    expect(ovrs[0].updated).toBe(true);
    expect(ovrs[1].updated).toBe(false);
    expect(ovrs[2].updated).toBe(false);

    reset(ovrs);
    br1.branch.symbologyOverrides = makeOverrides(s1);
    update();
    expect(ovrs[1].updated).toBe(true);
    expect(ovrs[0].updated).toBe(false);
    expect(ovrs[2].updated).toBe(false);

    reset(ovrs);
    br2.branch.symbologyOverrides = makeOverrides(s2);
    update();
    expect(ovrs[2].updated).toBe(true);
    expect(ovrs[0].updated).toBe(false);
    expect(ovrs[1].updated).toBe(false);
  });

  it("is disposed when batch, target, or source is disposed", () => {
    const t1 = makeTarget();
    const t2 = makeTarget();
    const s1 = makeSource();
    const s2 = makeSource();
    const ba1 = makeBatch();
    const ba2 = makeBatch();
    const br0 = makeBranch();
    const br1 = makeBranch(makeOverrides(s1));
    const br2 = makeBranch(makeOverrides(s2));

    const batches = [ba1, ba2];

    for (const target of [t1, t2]) {
      for (const branch of [br0, br1, br2]) {
        for (const batch of [ba1, ba2]) {
          target.pushBatch(batch);
          target.popBatch();

          target.pushBranch(branch);
          target.pushBatch(batch);
          target.popBatch();
          target.popBranch();
        }
      }
    }

    for (const batch of batches) {
      expect(batch.perTargetData.data.length).toEqual(2);
      for (let i = 0; i < 2; i++) {
        const ovrs = batch.perTargetData.data[i].featureOverrides;
        expect(ovrs.size).toEqual(3);
        for (const source of [undefined, s1, s2])
          expect(ovrs.get(source)).toBeDefined();
      }
    }

    s1.onSourceDisposed.raiseEvent();
    for (const batch of batches) {
      expect(batch.perTargetData.data.length).toEqual(2);
      for (let i = 0; i < 2; i++) {
        const ovrs = batch.perTargetData.data[i].featureOverrides;
        expect(ovrs.size).toEqual(2);
        expect(ovrs.get(s1)).toBeUndefined();
      }
    }

    t2[Symbol.dispose]();
    for (const batch of batches) {
      expect(batch.perTargetData.data.length).toEqual(1);
      expect(batch.perTargetData.data[0].target).toEqual(t1);
      expect(batch.perTargetData.data[0].featureOverrides.size).toEqual(2);
    }

    ba1[Symbol.dispose]();
    expect(ba1.perTargetData.data.length).toEqual(0);
    expect(ba1.isDisposed).toBe(true);
    expect(ba2.isDisposed).toBe(false);

    t1[Symbol.dispose]();
    s1.onSourceDisposed.raiseEvent();
    expect(ba2.perTargetData.data.length).toEqual(0);

    ba2[Symbol.dispose]();
  });

  it("updates when HiliteSet changes", () => {
    const m1 = "0xa1";
    const m2 = "0xa2";
    const s1 = "0xc1";
    const s2 = "0xc2";

    type ElemId = "0xe11" | "0xe12" | "0xe21" | "0xe22";
    const e11: ElemId = "0xe11";
    const e12: ElemId = "0xe12";
    const e21: ElemId = "0xe21";
    const e22: ElemId = "0xe22";

    function createFeatureTable(modelId: string, elem1: string, elem2: string): FeatureTable {
      const featureTable = new FeatureTable(100, modelId);
      featureTable.insertWithIndex(new Feature(elem1, s1), 0);
      featureTable.insertWithIndex(new Feature(elem2, s2), 1);
      return featureTable;
    }

    const b1 = createBatch(createFeatureTable(m1, e11, e12));
    const b2 = createBatch(createFeatureTable(m2, e21, e22));

    expect(b1.perTargetData.data.length).toEqual(0);

    testBlankViewport((vp) => {
      function runTest(withSymbOvrs: boolean): void {
        // Make the viewport consider our subcategories visible, otherwise we can't hilite them...
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        vp.addFeatureOverrideProvider({
          addFeatureOverrides: (ovrs) => {
            ovrs.ignoreSubCategory = true;
            if (withSymbOvrs) {
              ovrs.override({ modelId: m1, appearance: FeatureAppearance.fromRgba(ColorDef.blue) });
              ovrs.override({ subCategoryId: s2, appearance: FeatureAppearance.fromJSON({ weight: 5 }) });
            }
          },
        });

        IModelApp.viewManager.addViewport(vp);
        const target = vp.target as Target;
        expect(target).toBeInstanceOf(Target);

        vp.view.createScene = (context) => {
          context.scene.foreground.push(b1);
          context.scene.background.push(b2);
        };

        function test(expectedHilitedElements: ElemId | ElemId[], setup: () => void): void {
          function expectHilited(batch: Batch, featureIndex: 0 | 1, expectToBeHilited: boolean): void {
            const ptd = batch.perTargetData.data[0];
            if (!ptd) {
              expect(expectToBeHilited).toBe(false);
              return;
            }

            const ovrs = ptd.featureOverrides.get(undefined);
            expect(ovrs).toBeDefined();
            const data = ovrs!.lutData!;
            expect(data).toBeDefined();

            const numBytesPerFeature = 12; // 3 RGBA values per feature
            expect(data.length).toEqual(2 * numBytesPerFeature);

            const tex = new Texture2DDataUpdater(data);
            const flags = tex.getOvrFlagsAtIndex(featureIndex * numBytesPerFeature);
            const isHilited = 0 !== (flags & OvrFlags.Hilited);
            expect(isHilited).toEqual(expectToBeHilited);
          }

          setup();
          vp.renderFrame();

          expect(b1.perTargetData.data.length).toEqual(1);

          const expected = new Set<string>(expectedHilitedElements ? (typeof expectedHilitedElements === "string" ? [expectedHilitedElements] : expectedHilitedElements) : []);
          if (expected.size > 0) {
            expect(b1.perTargetData.data.length).toEqual(1);
            expect(b2.perTargetData.data.length).toEqual(1);
          }

          expectHilited(b1, 0, expected.has(e11));
          expectHilited(b1, 1, expected.has(e12));
          expectHilited(b2, 0, expected.has(e21));
          expectHilited(b2, 1, expected.has(e22));
        }

        const h = vp.iModel.hilited;
        function reset() {
          test([], () => {
            h.clear();
            h.modelSubCategoryMode = "union";
          });

          if (withSymbOvrs)
            // eslint-disable-next-line @typescript-eslint/no-deprecated
            vp.setFeatureOverrideProviderChanged();
        }

        reset();
        const allElems = [e11, e12, e21, e22];
        test(allElems, () => h.elements.addIds(allElems));

        for (const el of allElems) {
          reset();
          test(el, () => {
            expect(h.elements.isEmpty).toBe(true);
            h.elements.addId(el);
            expect(h.elements.isEmpty).toBe(false);
            expect(h.elements.hasId(el)).toBe(true);
          });
        }

        reset();
        test([e11, e12], () => h.models.addId(m1));
        reset();
        test([e21, e22], () => h.models.addId(m2));

        reset();
        test([e11, e21], () => h.subcategories.addId(s1));
        reset();
        test([e12, e22], () => h.subcategories.addId(s2));

        reset();
        test([e12, e21, e22], () => {
          h.models.addId(m2);
          h.subcategories.addId(s2);
        });

        test(e22, () => h.modelSubCategoryMode = "intersection");
        test([e12, e21, e22], () => h.modelSubCategoryMode = "union");

        reset();
        test([], () => {
          h.modelSubCategoryMode = "intersection";
          h.subcategories.addIds([s1, s2]);
        });

        reset();
        test([], () => {
          h.modelSubCategoryMode = "intersection";
          h.models.addIds([m1, m2]);
        });

        test(allElems, () => h.subcategories.addIds([s1, s2]));
      }

      runTest(false);
      runTest(true);
    });
  });

  it("updates when flashed elements change", () => {
    const [e1, e2, e3, e4] = ["0xe1", "0xe2", "0xe3", "0xe4"];
    function createFeatureTable(elem1: string, elem2: string): FeatureTable {
      const featureTable = new FeatureTable(100, "0xa1");
      featureTable.insertWithIndex(new Feature(elem1, "0xc1"), 0);
      featureTable.insertWithIndex(new Feature(elem2, "0xc1"), 1);
      return featureTable;
    }

    const batches: Array<[Batch, string[]]> = [
      [createBatch(createFeatureTable(e1, e2)), [e1, e2]],
      [createBatch(createFeatureTable(e3, e4)), [e3, e4]],
    ];

    testBlankViewport((vp) => {
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      vp.addFeatureOverrideProvider({ addFeatureOverrides: (ovrs) => ovrs.ignoreSubCategory = true });
      vp.view.createScene = (context) => context.scene.foreground.push(...batches.map((x) => x[0]));
      const iModel = vp.iModel;

      function expectFlashed(expected: string[], setup: () => void): void {
        setup();
        vp.renderFrame();
        for (const [batch, ids] of batches) {
          const data = batch.perTargetData.data[0]?.featureOverrides.get(undefined)?.lutData;
          expect(data).toBeDefined();
          const tex = new Texture2DDataUpdater(data!);
          ids.forEach((id, index) => {
            const isFlashed = 0 !== (tex.getOvrFlagsAtIndex(index * 12) & OvrFlags.Flashed);
            expect(isFlashed, id).toEqual(expected.includes(id));
          });
        }
      }

      expectFlashed([e1], () => vp.flashedElement = { iModel, id: e1 });
      expectFlashed([e1, e2, e4], () => expect(vp.setAdditionalFlashedElements({ iModel, id: e1 }, [e2, e4, "0", "not an id"])).toBe(true));
      expect([...vp.additionalFlashedElements!]).toEqual([e2, e4]);

      // Ignored if computed for an element that is no longer flashed.
      expectFlashed([e1, e2, e4], () => expect(vp.setAdditionalFlashedElements({ iModel, id: e3 }, [e3])).toBe(false));

      // Updated along with hilites.
      expectFlashed([e1, e3], () => {
        vp.setAdditionalFlashedElements({ iModel, id: e1 }, e3);
        iModel.hilited.elements.addId(e4);
      });
      iModel.hilited.clear();

      // Cleared explicitly.
      expectFlashed([e1], () => vp.setAdditionalFlashedElements({ iModel, id: e1 }, undefined));

      // Cleared when the flashed element changes, and can be set from within the change event.
      vp.onFlashedElementChanged.addOnce(() => vp.setAdditionalFlashedElements({ iModel, id: e2 }, [e4]));
      expectFlashed([e2, e4], () => vp.flashedElement = { iModel, id: e2 });
      expectFlashed([e3], () => vp.flashedElement = { iModel, id: e3 });
      expect(vp.additionalFlashedElements).toBeUndefined();

      expectFlashed([], () => vp.flashedElement = undefined);
    });

    batches.forEach((x) => x[0][Symbol.dispose]());
  });

  describe("line color and transparency", () => {
    const lineId = "0xa";
    const pointId = "0xb";
    const shapeId = "0xc";
    const lineColor = ColorDef.blue;
    const pointColor = ColorDef.green;
    const shapeColor = ColorDef.red;
    const bgColor = ColorDef.black;
    const yellow = ColorDef.create(ColorByName.yellow);

    const decorator: Decorator = {
      decorate: (context: DecorateContext) => {
        const builder = context.createGraphic({
          pickable: { id: lineId },
          type: GraphicType.Scene,
        });

        builder.setSymbology(lineColor, lineColor, 1);
        builder.addLineString2d([new Point2d(-1, -1), new Point2d(-1, 1)], 0);

        builder.activateFeature(new Feature(pointId));
        builder.setSymbology(pointColor, pointColor, 1);
        builder.addPointString2d([new Point2d(1, -1)], 0);

        builder.activateFeature(new Feature(shapeId));
        builder.setSymbology(shapeColor, shapeColor, 1);
        builder.addShape2d([new Point2d(0, 0), new Point2d(1, 0), new Point2d(0, 1), new Point2d(0, 0)], 0);

        context.addDecorationFromBuilder(builder);
      },
    };

    beforeEach(() => IModelApp.viewManager.addDecorator(decorator));
    afterEach(() => IModelApp.viewManager.dropDecorator(decorator));

    function multiplyAlpha(color: ColorDef): ColorDef {
      const colors = color.colors;
      const a = (0xff - colors.t) / 0xff;
      colors.r = colors.r * a;
      colors.g = colors.g * a;
      colors.b = colors.b * a;
      return ColorDef.from(colors.r, colors.g, colors.b, 0);
    }

    function expectColors(defaultAppearance: FeatureAppearance | undefined, expectedColors: ColorDef[]): void {
      testBlankViewport((vp) => {
        if (defaultAppearance) {
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          vp.addFeatureOverrideProvider({
            addFeatureOverrides: (ovrs) => {
              ovrs.setDefaultOverrides(defaultAppearance);
            },
          });
        }

        vp.viewFlags = vp.viewFlags.copy({
          lighting: false,
          renderMode: RenderMode.SmoothShade,
          visibleEdges: false,
        });

        vp.displayStyle.backgroundColor = bgColor;

        vp.view.lookAtViewAlignedVolume(new Range3d(-2, -2, -2, 2, 2, 2));
        vp.synchWithView();

        vp.renderFrame();

        expectedColors = expectedColors.map((x) => multiplyAlpha(x));
        expectedColors.push(bgColor);

        const actualColors = readUniqueColors(vp);
        expect(actualColors.length).to.equal(expectedColors.length);
        for (const color of expectedColors) {
          expect(actualColors.containsColorDef(color)).to.be.true;
        }
      });
    }

    it("is not overridden by default", () => {
      // Just a sanity test to verify the baseline for the rest of the tests.
      expectColors(undefined, [lineColor, pointColor, shapeColor]);
    });

    it("is the same as surfaces by default", () => {
      expectColors(FeatureAppearance.fromRgb(ColorDef.white), [ColorDef.white]);
      expectColors(FeatureAppearance.fromRgba(ColorDef.white.withTransparency(127)), [ColorDef.white.withTransparency(127)]);
      expectColors(FeatureAppearance.fromTransparency(0.5), [lineColor.withTransparency(127), pointColor.withTransparency(127), shapeColor.withTransparency(127)]);
    });

    it("optionally ignores surface overrides", () => {
      expectColors(FeatureAppearance.fromRgb(ColorDef.white).clone({ lineRgb: false }), [ColorDef.white, lineColor, pointColor]);

      expectColors(
        FeatureAppearance.fromRgba(ColorDef.white.withTransparency(127)).clone({ lineRgb: false, lineTransparency: false }),
        [ColorDef.white.withTransparency(127), pointColor, lineColor],
      );

      expectColors(
        FeatureAppearance.fromTransparency(0.5).clone({ lineTransparency: false }),
        [lineColor, pointColor, shapeColor.withTransparency(127)],
      );

      expectColors(
        FeatureAppearance.fromRgba(ColorDef.white.withTransparency(127)).clone({ lineRgb: false }),
        [ColorDef.white.withTransparency(127), lineColor.withTransparency(127), pointColor.withTransparency(127)],
      );

      expectColors(
        FeatureAppearance.fromRgba(ColorDef.white.withTransparency(127)).clone({ lineTransparency: false }),
        [ColorDef.white.withTransparency(127), ColorDef.white],
      );
    });

    it("can be overridden independently from surfaces", () => {
      expectColors(
        FeatureAppearance.fromJSON({ rgb: RgbColor.fromColorDef(ColorDef.white), lineRgb: RgbColor.fromColorDef(yellow) }),
        [yellow, ColorDef.white],
      );

      expectColors(
        FeatureAppearance.fromJSON({ lineTransparency: 0.5 }),
        [shapeColor, lineColor.withTransparency(127), pointColor.withTransparency(127)],
      );

      expectColors(
        FeatureAppearance.fromJSON({
          rgb: RgbColor.fromColorDef(ColorDef.white),
          lineRgb: false,
          lineTransparency: 0.5,
        }),
        [ColorDef.white, lineColor.withTransparency(127), pointColor.withTransparency(127)],
      );
    });
  });
});
