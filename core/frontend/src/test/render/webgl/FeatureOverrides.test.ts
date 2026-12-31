/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BeEvent, DbOpcode } from "@itwin/core-bentley";
import { Point2d, Range3d, Transform } from "@itwin/core-geometry";
import { BatchType, ColorByName, ColorDef, EmptyLocalization, Feature, FeatureAppearance, FeatureAppearanceProvider, FeatureTable, FrustumPlanes, PackedFeatureTable, RenderMode, RgbColor } from "@itwin/core-common";
import { ViewRect } from "../../../common/ViewRect";
import { IModelApp } from "../../../IModelApp";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { Target } from "../../../internal/render/webgl/Target";
import { BranchState } from "../../../internal/render/webgl/BranchState";
import { DrawCommands, extractHilitedVolumeClassifierCommands } from "../../../internal/render/webgl/DrawCommand";
import { Texture2DDataUpdater } from "../../../internal/render/webgl/Texture";
import { Batch, Branch } from "../../../internal/render/webgl/Graphic";
import { DynamicIModelTile } from "../../../internal/tile/DynamicIModelTile";
import { RootIModelTile, Tile, TileDrawArgs } from "../../../tile/internal";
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

  it("refreshes the static visibility mask when replacement graphics become ready without a viewport override change", () => {
    using vp = openBlankViewport();
    using batch = makeBatch();
    const target = vp.target as Target;
    const makeBranchState = (appearanceProvider: FeatureAppearanceProvider) => {
      const graphic = IModelApp.renderSystem.createGraphicBranch(new GraphicBranch(), Transform.identity, { appearanceProvider }) as Branch;
      return BranchState.fromBranch(target.currentBranch, graphic);
    };
    const pending = makeBranchState({ getFeatureAppearance: () => FeatureAppearance.defaults });
    const committed = makeBranchState({ getFeatureAppearance: () => undefined });
    expect(batch.getOverrides(vp.iModel, target, pending).allHidden).toBe(false);
    expect(batch.getOverrides(vp.iModel, target, committed).allHidden).toBe(true);
    expect(batch.getOverrides(vp.iModel, target, pending).allHidden).toBe(false);

    // End-to-end with DynamicIModelTile: static graphic stays visible until dynamic tile settles, then only dynamic draws.
    const ovrs = new FeatureSymbology.Overrides();
    ovrs.ignoreSubCategory = true;
    target.overrideFeatureSymbology(ovrs);
    const parent = {
      tree: { iModelTransform: Transform.createIdentity(), is3d: true, loadPriority: 0, batchType: BatchType.Primary, iModel: vp.iModel },
      tileScreenSize: 512,
      updateDynamicRange: () => {},
    } as unknown as RootIModelTile;
    using dynamic = DynamicIModelTile.create(parent, [{ id: "0x456", type: DbOpcode.Update, range: Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1) }], 10_000);
    const missing = new Set<Tile>();
    const args = {
      location: Transform.createIdentity(),
      frustumPlanes: FrustumPlanes.createEmpty(),
      context: { missingTiles: missing },
      markUsed: () => {},
      insertMissing: (t: Tile) => missing.add(t),
      getPixelSizeInMetersAtClosestPoint: () => 0.1,
    } as unknown as TileDrawArgs;

    const beforeSettle: Tile[] = [];
    dynamic.selectTiles(beforeSettle, args);
    expect(beforeSettle).toHaveLength(0);
    expect(missing.size).toBe(1);
    expect(batch.getOverrides(vp.iModel, target, makeBranchState(dynamic.appearanceProvider)).allHidden).toBe(false);

    const [replacement] = Array.from(missing);
    replacement.setContent({ graphic: IModelApp.renderSystem.createGraphicList([]), isLeaf: true });
    const afterSettle: Tile[] = [];
    dynamic.selectTiles(afterSettle, args);
    expect(afterSettle).toEqual([replacement]);
    expect(batch.getOverrides(vp.iModel, target, makeBranchState(dynamic.appearanceProvider)).allHidden).toBe(true);
  });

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
