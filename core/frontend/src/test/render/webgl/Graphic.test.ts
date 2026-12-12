/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { EmptyLocalization, Feature, FeatureAppearance, FeatureTable, PackedFeatureTable } from "@itwin/core-common";
import { RenderGraphic } from "../../../render/RenderGraphic";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { GraphicBuilder } from "../../../render/GraphicBuilder";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { GraphicType } from "../../../common/render/GraphicType";
import { Batch, Branch } from "../../../internal/render/webgl/Graphic";
import { Primitive } from "../../../internal/render/webgl/Primitive";
import { RenderPass } from "../../../internal/render/webgl/RenderFlags";
import { Target } from "../../../internal/render/webgl/Target";
import { openBlankViewport } from "../../openBlankViewport";

describe("Graphic", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  function computeRange(graphic: RenderGraphic): Range3d {
    const range = new Range3d();
    graphic.unionRange(range);
    return range;
  }

  function expectRange(graphic: RenderGraphic, expected: Range3d): Range3d {
    const range = computeRange(graphic);
    expect(range.isAlmostEqual(expected)).toBe(true);
    return range;
  }

  function createGraphic(populate: (builder: GraphicBuilder) => void): RenderGraphic {
    const builder = IModelApp.renderSystem.createGraphic({
      type: GraphicType.Scene,
      computeChordTolerance: () => 0.001,
    });

    populate(builder);
    return builder.finish();
  }

  function unionRange(ranges: Range3d[]): Range3d {
    const range = new Range3d();
    for (const r of ranges) {
      range.extendRange(r);
    }

    return range;
  }

  function createBranch(graphics: RenderGraphic[], transform: Transform): RenderGraphic {
    const branch = new GraphicBranch();
    for (const graphic of graphics) {
      branch.add(graphic);
    }

    return IModelApp.renderSystem.createBranch(branch, transform);
  }

  it("brackets a single primitive only in passes that draw it", () => {
    using vp = openBlankViewport();
    const target = vp.target as Target;
    const commands = target.uniforms.branch.createRenderCommands(target.uniforms.batch.state);
    commands.appearanceProvider = { getFeatureAppearance: () => FeatureAppearance.defaults };
    using branch = createGraphic((builder) => builder.addLineString([new Point3d(-1, 0, 0), new Point3d(1, 0, 0)])) as Branch;
    const line = branch.branch.entries.pop() as Primitive;
    const features = new FeatureTable(1, "0x123");
    features.insertWithIndex(new Feature("0x456", "0x789"), 0);
    using batch = new Batch(line, PackedFeatureTable.pack(features), computeRange(line));
    expect(line).toBeInstanceOf(Primitive);
    using pass = vi.spyOn(line, "getPass");
    pass.mockReturnValue("opaque-translucent");
    using unused = vi.spyOn(commands.getCommands(RenderPass.Background), "push");
    vp.iModel.hilited.elements.addId("0x456");
    commands.addBatch(batch);
    target.uniforms.batch.resetBatchState();
    expect(unused).not.toHaveBeenCalled();
    for (const drawPass of [RenderPass.OpaqueGeneral, RenderPass.Translucent, RenderPass.Hilite])
      expect(commands.getCommands(drawPass).map((cmd) => cmd.opcode)).toEqual(["pushBatch", "drawPrimitive", "popBatch"]);

    pass.mockReturnValue("opaque");
    commands.addPrimitive(line);
    expect(commands.getCommands(RenderPass.OpaqueGeneral)).toHaveLength(4);
  });

  it("computes range", () => {
    const boxRange = new Range3d(0, -1, -2, 1, 2, 3);
    const box = createGraphic((builder) => builder.addRangeBox(boxRange));
    expectRange(box, boxRange);

    const line = createGraphic((builder) => builder.addLineString([new Point3d(1, 2, -1), new Point3d(-5, 2, 5)]));
    const lineRange = expectRange(line, new Range3d(-5, 2, -1, 1, 2, 5));

    const point = createGraphic((builder) => builder.addPointString([new Point3d(6, 1, 0)]));
    const pointRange = expectRange(point, new Range3d(6, 1, 0, 6, 1, 0));

    const pointString = createGraphic((builder) => builder.addPointString([new Point3d(0, 0, -1), new Point3d(-4, 12, 0)]));
    const pointStringRange = expectRange(pointString, new Range3d(-4, 0, -1, 0, 12, 0));

    const owner = IModelApp.renderSystem.createGraphicOwner(box);
    expectRange(owner, boxRange);

    const primitivesRange = new Range3d();
    for (const primitiveRange of [boxRange, lineRange, pointRange, pointStringRange]) {
      primitivesRange.extendRange(primitiveRange);
    }

    const list = IModelApp.renderSystem.createGraphicList([box, line, point, pointString]);
    expectRange(list, primitivesRange);

    const innerTf = Transform.createTranslationXYZ(100, -50, 20);
    const innerBranch = createBranch([box, point], innerTf);
    const innerRange = unionRange([boxRange, pointRange]);
    innerTf.multiplyRange(innerRange, innerRange);
    expectRange(innerBranch, innerRange);

    const outerTf = Transform.createTranslationXYZ(-900, 4, 123);
    const outerBranch = createBranch([innerBranch, line, pointString], outerTf);
    const outerRange = unionRange([innerRange, lineRange, pointStringRange]);
    outerTf.multiplyRange(outerRange, outerRange);
    expectRange(outerBranch, outerRange);

    // Batch just returns its range, doesn't ask children
    const featureTable = PackedFeatureTable.pack(new FeatureTable(10));
    const batchRange = new Range3d(0, 0, 0, 1, 2, 3);
    const batch = IModelApp.renderSystem.createBatch(outerBranch, featureTable, batchRange);
    expectRange(batch, batchRange);

    const batchBranch = createBranch([batch], Transform.createTranslationXYZ(-10, 20, 0));
    expectRange(batchBranch, new Range3d(-10, 20, 0, -9, 22, 3));
  });
});
