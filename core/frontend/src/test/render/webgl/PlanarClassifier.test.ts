/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Matrix4d, Point3d, Range2d, Range3d, Transform } from "@itwin/core-geometry";
import { FeatureAppearance, Frustum, PlanarClipMaskPriority, PlanarClipMaskSettings } from "@itwin/core-common";
import { IModelApp } from "../../../IModelApp";
import { BlankConnection, IModelConnection } from "../../../IModelConnection";
import { GraphicType } from "../../../common/render/GraphicType";
import { Tile, TileLoadStatus, TileTreeReference } from "../../../tile/internal";
import { PlanarClipMaskState } from "../../../PlanarClipMaskState";
import { SpatialViewState } from "../../../SpatialViewState";
import { OffScreenViewport } from "../../../Viewport";
import { ViewRect } from "../../../common/ViewRect";
import { MeshMapLayerGraphicParams } from "../../../internal/render/MeshMapLayerGraphicParams";
import { LayerTextureParams, ProjectedTexture } from "../../../internal/render/webgl/MapLayerParams";
import { PlanarClassifier } from "../../../internal/render/webgl/PlanarClassifier";
import { PlanarTextureProjection } from "../../../internal/render/webgl/PlanarTextureProjection";
import { Target } from "../../../internal/render/webgl/Target";
import { Texture } from "../../../internal/render/webgl/Texture";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { GraphicBranch } from "../../../render/GraphicBranch";
import { RenderCommands } from "../../../internal/render/webgl/RenderCommands";
import { RenderPass } from "../../../internal/render/webgl/RenderFlags";
import { SceneContext } from "../../../ViewContext";
import { createBlankConnection } from "../../createBlankConnection";

describe("PlanarClassifier", () => {
  let imodel: BlankConnection;

  beforeAll(async () => {
    await IModelApp.startup();
    imodel = createBlankConnection();
  });

  afterAll(async () => {
    await imodel.close();
    await IModelApp.shutdown();
  });

  afterEach(() => vi.restoreAllMocks());

  function createViewport(size: number): OffScreenViewport {
    const view = SpatialViewState.createBlank(imodel, new Point3d(), new Point3d(1, 1, 1));
    return OffScreenViewport.create({ view, viewRect: new ViewRect(0, 0, size, size) });
  }

  /** Run the classifier's per-frame sizing against the viewport's current dimensions. No classifier or mask source is set, so
   * collectGraphics returns right after sizing the texture.
   */
  function collect(classifier: PlanarClassifier, vp: OffScreenViewport): void {
    classifier.collectGraphics(vp.createSceneContext(), { modelId: "0x1c", tiles: [], location: Transform.createIdentity(), isPointCloud: false });
  }

  function textureWidth(classifier: PlanarClassifier): number | undefined {
    return classifier.classifierTexture?.texture.width;
  }

  it("sizes the texture to 4 texels per view pixel in multiples of 256, capped at maxTexSizeAllow", () => {
    const maxTexSizeAllow = (IModelApp.renderSystem as unknown as { maxTexSizeAllow: number }).maxTexSizeAllow;
    for (const [viewSize, expected] of [[100, 512], [512, 2048], [513, 2304], [1024, 4096], [2000, 4096]]) {
      using vp = createViewport(viewSize);
      using classifier = (vp.target as Target).createPlanarClassifier(undefined);
      collect(classifier, vp);
      classifier.getOrCreateClassifierTexture();
      expect(textureWidth(classifier), `view size ${viewSize}`).toEqual(Math.min(expected, maxTexSizeAllow));
    }
  });

  it("uses at least one 256-texel bucket for an empty view rect", () => {
    using vp = createViewport(100);
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    vp.setRect(new ViewRect(0, 0, 0, 0));
    expect(vp.viewRect.width).toEqual(0);
    collect(classifier, vp);
    classifier.getOrCreateClassifierTexture();
    expect(textureWidth(classifier)).toEqual(256);
  });

  it("does not allocate the classifier texture when it is looked up for binding", () => {
    using vp = createViewport(100);
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    collect(classifier, vp);
    expect(classifier.classifierTexture).toBeUndefined();
    expect(classifier.isDisposed).toBe(true);
  });

  it("rebinds draped model layers to the replacement texture when the view resizes", () => {
    using vp = createViewport(512);
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    collect(classifier, vp);

    // Geometry for a draped model map layer is built once and retained across frames.
    const projected = new ProjectedTexture(classifier, {} as MeshMapLayerGraphicParams, Range2d.createXYXY(0, 0, 1, 1));
    using params = LayerTextureParams.create([projected]);
    const original = params.params[0].texture as Texture;
    expect(original).toBeDefined();
    expect(original.texture.width).toEqual(2048);

    // Crossing a 256-texel bucket boundary (512 -> 513 px is 2048 -> 2304 texels) recreates the classifier's texture.
    vp.setRect(new ViewRect(0, 0, 513, 513));
    collect(classifier, vp);
    expect(original.isDisposed).toBe(true);
    expect(params.params[0].texture).toBeUndefined();

    // The classifier recreates its buffers when it next draws; the retained geometry must bind that texture, not the disposed one.
    const replacement = classifier.getOrCreateClassifierTexture();
    expect(replacement).toBeDefined();
    expect(replacement!.texture.width).toEqual(2304);
    expect(params.params[0].texture).toBe(replacement);
  });

  it("does not dispose the classifier's texture when draped geometry is disposed", () => {
    using vp = createViewport(100);
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    collect(classifier, vp);
    const projected = new ProjectedTexture(classifier, {} as MeshMapLayerGraphicParams, Range2d.createXYXY(0, 0, 1, 1));
    const params = LayerTextureParams.create([projected]);
    const texture = classifier.classifierTexture;
    expect(texture).toBeDefined();

    params[Symbol.dispose]();
    expect(texture!.isDisposed).toBe(false);
    expect(classifier.classifierTexture).toBe(texture);
  });

  it("resizing keeps the classifier in use rather than disposing it", () => {
    using vp = createViewport(512);
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    let sourceDisposed = 0;
    (classifier as any)._featureSymbologySource.onSourceDisposed.addListener(() => ++sourceDisposed);

    collect(classifier, vp);
    classifier.getOrCreateClassifierTexture();
    vp.setRect(new ViewRect(0, 0, 513, 513));
    collect(classifier, vp);
    expect(sourceDisposed).toEqual(0);

    classifier[Symbol.dispose]();
    expect(sourceDisposed).toEqual(1);
  });

  it("disposes the combination buffers' viewport-quad geometry", () => {
    using vp = createViewport(100);
    const classifier = (vp.target as Target).createPlanarClassifier(undefined);
    collect(classifier, vp);
    classifier.getOrCreateClassifierTexture();
    const geometry = (classifier as any)._classifierCombinedBuffer._combineGeom;
    expect(geometry.isDisposed).toBe(false);

    classifier[Symbol.dispose]();
    expect(geometry.isDisposed).toBe(true);
  });

  it("invalidates the scene and refreshes clip-mask overrides when viewport feature overrides change", () => {
    using vp = createViewport(100);
    vp.renderFrame();
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);

    vi.spyOn(PlanarTextureProjection, "computePlanarTextureProjection").mockReturnValue({
      textureFrustum: new Frustum(),
      projectionMatrix: Matrix4d.createIdentity(),
      worldToViewMap: {} as any,
    });
    const getOverrides = vi.fn(() => new FeatureSymbology.Overrides());
    const mask = {
      usingViewportOverrides: true,
      getTileTreesAndContexts: () => [],
      getPlanarClipMaskSymbologyOverrides: getOverrides,
    } as unknown as PlanarClipMaskState;
    classifier.setSource(undefined, mask);

    collect(classifier, vp);
    expect(getOverrides).toHaveBeenCalledTimes(1);
    expect(vp.sceneValid).toBe(true);

    // No recompute when overrides are not dirty.
    collect(classifier, vp);
    expect(getOverrides).toHaveBeenCalledTimes(1);

    // Feature override change must invalidate the scene so collectGraphics runs again and refreshes mask overrides.
    vp.onFeatureOverridesChanged.raiseEvent(vp);
    expect(vp.sceneValid).toBe(false);
    collect(classifier, vp);
    expect(getOverrides).toHaveBeenCalledTimes(2);
  });

  it("refreshes clip-mask overrides when the mask is replaced", () => {
    using vp = createViewport(100);
    vp.renderFrame();
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    vi.spyOn(PlanarTextureProjection, "computePlanarTextureProjection").mockReturnValue({
      textureFrustum: new Frustum(),
      projectionMatrix: Matrix4d.createIdentity(),
      worldToViewMap: {} as any,
    });

    const modelsOverrides = new FeatureSymbology.Overrides();
    const getModelsOverrides = vi.fn(() => modelsOverrides);
    const modelsMask = {
      usingViewportOverrides: true,
      getTileTreesAndContexts: () => [],
      getPlanarClipMaskSymbologyOverrides: getModelsOverrides,
    } as unknown as PlanarClipMaskState;
    const getPriorityOverrides = vi.fn(() => undefined);
    const priorityMask = {
      usingViewportOverrides: false,
      getTileTreesAndContexts: () => [],
      getPlanarClipMaskSymbologyOverrides: getPriorityOverrides,
    } as unknown as PlanarClipMaskState;
    const overrides = () => (classifier as any)._planarClipMaskOverrides;

    // The classifier is reused across frames, so the same mask must not recompute its overrides...
    classifier.setSource(undefined, modelsMask);
    collect(classifier, vp);
    classifier.setSource(undefined, modelsMask);
    collect(classifier, vp);
    expect(getModelsOverrides).toHaveBeenCalledTimes(1);
    expect(overrides()).toBe(modelsOverrides);

    // ...but a replaced mask (e.g., after its settings change from Models to Priority mode) must.
    classifier.setSource(undefined, priorityMask);
    collect(classifier, vp);
    expect(getPriorityOverrides).toHaveBeenCalledTimes(1);
    expect(overrides()).toBeUndefined();

    classifier.setSource(undefined, modelsMask);
    collect(classifier, vp);
    expect(getModelsOverrides).toHaveBeenCalledTimes(2);
    expect(overrides()).toBe(modelsOverrides);
  });

  it("refreshes clip-mask overrides when the linked reference supplying them changes", () => {
    using vp = createViewport(100);
    const linkedIModel = createBlankConnection("linked");
    try {
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected a spatial viewport");

      const linked = refs.link({ iModel: linkedIModel });
      vp.renderFrame();
      const classifier = (vp.target as Target).createPlanarClassifier(undefined);
      vi.spyOn(PlanarTextureProjection, "computePlanarTextureProjection").mockReturnValue({
        textureFrustum: new Frustum(),
        projectionMatrix: Matrix4d.createIdentity(),
        worldToViewMap: {} as any,
      });
      const getOverrides = vi.fn(() => new FeatureSymbology.Overrides());
      classifier.setSource(undefined, {
        usingViewportOverrides: true,
        getTileTreesAndContexts: () => [],
        getPlanarClipMaskSymbologyOverrides: getOverrides,
      } as unknown as PlanarClipMaskState);

      const collectLinked = () => classifier.collectGraphics(new SceneContext({ viewport: vp, iModelRef: linked }),
        { modelId: "0x1c", tiles: [], location: Transform.createIdentity(), isPointCloud: false });
      collectLinked();
      expect(getOverrides).toHaveBeenCalledTimes(1);

      // Changing the linked reference's viewed categories sets no viewport feature-override flag, but alters the mask's source overrides.
      vp.renderFrame();
      expect(vp.sceneValid).toBe(true);
      linked.viewedCategories.add("0x10");
      expect(vp.sceneValid).toBe(false);
      collectLinked();
      expect(getOverrides).toHaveBeenCalledTimes(2);

      // Disposal removes the reference listener.
      classifier[Symbol.dispose]();
      vp.renderFrame();
      linked.invalidateSymbologyOverrides();
      expect(vp.sceneValid).toBe(true);
      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it("includes every iModel reference's trees in priority masks, each with a context for its own reference", async () => {
    using vp = createViewport(100);
    const linkedIModel = createBlankConnection("linked");
    try {
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected a spatial viewport");

      const linked = refs.link({ iModel: linkedIModel });
      const makeTreeRef = async (iModel: IModelConnection) => {
        const builder = IModelApp.renderSystem.createGraphic({ type: GraphicType.Scene, computeChordTolerance: () => 0 });
        builder.addPointString([new Point3d(0, 0, 0)]);
        const treeRef = TileTreeReference.createFromRenderGraphic({ iModel, graphic: builder.finish(), modelId: iModel.transientIds.getNext() });
        await treeRef.treeOwner.loadTree();
        return treeRef;
      };

      const primaryTree = await makeTreeRef(imodel);
      const linkedTree = await makeTreeRef(linkedIModel);
      vp.addTiledGraphicsProvider({ forEachTileTreeRef: (_vp, func) => func(primaryTree) });
      vi.spyOn(linked, "tileTreeRefs", "get").mockReturnValue([linkedTree]);

      const mask = PlanarClipMaskState.create(PlanarClipMaskSettings.create({ priority: PlanarClipMaskPriority.RealityModel }));
      const getTrees = (context: SceneContext) => mask.getTileTreesAndContexts(context, "0x1c", Range3d.createNull())!;

      // Masking a primary reality model: linked trees are drawn with a context for the linked reference.
      const primaryContext = vp.createSceneContext();
      let trees = getTrees(primaryContext);
      expect(trees.map((entry) => entry.treeRef)).toEqual([primaryTree, linkedTree]);
      expect(trees[0].context).toBe(primaryContext);
      expect(trees[1].context.iModelRef).toBe(linked);
      expect(mask.getTileTrees(primaryContext, "0x1c", Range3d.createNull())).toEqual([primaryTree, linkedTree]);

      // Masking a linked reality model: the primary's trees are drawn with a context for the primary reference.
      const linkedContext = new SceneContext({ viewport: vp, iModelRef: linked });
      trees = getTrees(linkedContext);
      expect(trees.map((entry) => entry.treeRef)).toEqual([primaryTree, linkedTree]);
      expect(trees[0].context.iModelRef).toBe(refs.primary);
      expect(trees[1].context).toBe(linkedContext);

      // The masked model itself never contributes to its own mask.
      expect(mask.getTileTreesAndContexts(linkedContext, linkedTree.treeOwner.load()!.modelId, Range3d.createNull())!.map((entry) => entry.treeRef)).toEqual([primaryTree]);

      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it("bases a models mask's overrides on the reference that owns the mask models", () => {
    using vp = createViewport(100);
    const linkedIModel = createBlankConnection("linked");
    try {
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected a spatial viewport");

      const linked = refs.link({ iModel: linkedIModel });
      const linkedContext = new SceneContext({ viewport: vp, iModelRef: linked });
      const source = {} as FeatureSymbology.Source;
      const getOverrides = (mask: PlanarClipMaskState, context: SceneContext) => mask.getPlanarClipMaskSymbologyOverrides(context, source);

      // The primary reference's overrides are already the target's, so no mask overrides are needed.
      const modelsMask = PlanarClipMaskState.create(PlanarClipMaskSettings.create({ modelIds: ["0x1"] }));
      expect(getOverrides(modelsMask, vp.createSceneContext())).toBeUndefined();
      expect(modelsMask.usingViewportOverrides).toBe(false);

      // A linked reference's mask models use that reference's overrides, refreshed when they change.
      expect(getOverrides(modelsMask, linkedContext)).toBe(linked.getSymbologyOverrides());
      expect(modelsMask.usingViewportOverrides).toBe(true);

      // Each tree in a priority mask supplies its own reference's overrides.
      const priorityMask = PlanarClipMaskState.create(PlanarClipMaskSettings.create({ priority: PlanarClipMaskPriority.RealityModel }));
      expect(getOverrides(priorityMask, linkedContext)).toBeUndefined();

      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it("collects mask commands with the state they are drawn with", () => {
    using vp = createViewport(100);
    const linkedIModel = createBlankConnection("linked");
    try {
      const refs = vp.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected a spatial viewport");

      // The linked reference disables transparency and draws its element translucent; the mask requires transparency.
      // The transparency is view-dependent, so it only applies if the transparency view flag is enabled.
      const elementId = "0x10";
      const linked = refs.link({ iModel: linkedIModel, overrides: { viewFlags: { transparency: false } } });
      linked.featureOverrideProviders.add({
        addFeatureOverrides: (ovrs) => ovrs.override({ elementId, appearance: FeatureAppearance.fromJSON({ transparency: 0.5, viewDependentTransparency: true }) }),
      });

      vp.renderFrame();
      const target = vp.target as Target;
      using classifier = target.createPlanarClassifier(undefined);

      // The target's own overrides hide the element, as the primary reference's would if the element's category were hidden there.
      const primaryOverrides = new FeatureSymbology.Overrides();
      primaryOverrides.setNeverDrawnSet([elementId]);
      target.overrideFeatureSymbology(primaryOverrides);

      const builder = IModelApp.renderSystem.createGraphic({ type: GraphicType.Scene, computeChordTolerance: () => 0, pickable: { id: elementId, modelId: "0x20" } });
      builder.addShape([new Point3d(0, 0, 0), new Point3d(1, 0, 0), new Point3d(1, 1, 0), new Point3d(0, 0, 0)]);
      const branch = new GraphicBranch();
      branch.add(builder.finish());
      branch.symbologyOverridesSource = linked;
      const linkedGraphic = IModelApp.renderSystem.createGraphicBranch(branch, Transform.createIdentity(), { iModelRef: linked });

      const internals = classifier as any;
      internals._maskGraphics.push(linkedGraphic);
      internals._frustum = vp.getFrustum();
      internals._width = internals._height = 256;
      classifier.draw(target);

      // The linked batch is collected using the linked reference's overrides, and with the transparency the mask requires.
      const renderCommands = internals._renderCommands as RenderCommands;
      expect(renderCommands.getCommands(RenderPass.Translucent).some((cmd) => cmd.opcode === "pushBatch")).toBe(true);
      expect(internals._anyTranslucent).toBe(true);

      refs.unlink(linked);
    } finally {
      linkedIModel.closeSync();
    }
  });

  it("requests tiles that the mask needs from other iModel references", () => {
    using vp = createViewport(100);
    vp.renderFrame();
    using classifier = (vp.target as Target).createPlanarClassifier(undefined);
    vi.spyOn(PlanarTextureProjection, "computePlanarTextureProjection").mockReturnValue({
      textureFrustum: new Frustum(),
      projectionMatrix: Matrix4d.createIdentity(),
      worldToViewMap: {} as any,
    });

    const otherContext = vp.createSceneContext();
    const missingTile = { loadStatus: TileLoadStatus.NotLoaded } as Tile;
    otherContext.insertMissingTile(missingTile);
    const treeRef = { createDrawArgs: () => undefined } as unknown as TileTreeReference;
    classifier.setSource(undefined, {
      usingViewportOverrides: false,
      getTileTreesAndContexts: () => [{ treeRef, context: otherContext }],
      getPlanarClipMaskSymbologyOverrides: () => undefined,
    } as unknown as PlanarClipMaskState);

    const context = vp.createSceneContext();
    classifier.collectGraphics(context, { modelId: "0x1c", tiles: [], location: Transform.createIdentity(), isPointCloud: false });
    expect(context.missingTiles.has(missingTile)).toBe(true);
    expect(context.hasMissingTiles).toBe(true);
  });
});
