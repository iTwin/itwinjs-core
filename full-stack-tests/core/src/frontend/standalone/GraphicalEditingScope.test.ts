/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect, vi } from "vitest";
import { TransformElementsToolBase, TransformGraphicsProvider } from "@itwin/editor-frontend";
import { BeDuration, compareStrings, DbOpcode, Guid, Id64String, OpenMode, ProcessDetector } from "@itwin/core-bentley";
import { Box, Point3d, Range3d, Transform, YawPitchRollAngles } from "@itwin/core-geometry";
import { BatchType, ChangedEntities, Code, ElementGeometryChange, GeometryStreamBuilder, IModelError, PhysicalElementProps, RenderSchedule } from "@itwin/core-common";
import {
  BriefcaseConnection, GeometricModel3dState, GraphicalEditingScope, IModelApp, MultiIModelElementAgenda, OnScreenTarget, Pixel, SceneContext, StandardViewId, TileLoadPriority,
  ViewCreator3d
} from "@itwin/core-frontend";
import { DynamicIModelTile } from "@itwin/core-frontend/lib/cjs/internal/tile/DynamicIModelTile";
import { IModelTileTree, IModelTileTreeParams } from "@itwin/core-frontend/lib/cjs/internal/tile/IModelTileTree";
import { addAllowedChannel, copyBackendTestAsset, coreFullStackTestCommandIpc, coreFullStackTestIpc, deleteElements, initializeEditTools, insertLineElement, insertLineStringElement, makeLineSegment, makeModelCode, saveBriefcaseChanges, transformElements } from "../Editing";
import { TestUtility } from "../TestUtility";
import { readUniqueElements, testOnScreenViewport } from "../TestViewport";

const dummyRange = new Range3d();
function makeInsert(id: Id64String, range?: Range3d): ElementGeometryChange {
  return { id, type: DbOpcode.Insert, range: (range ?? dummyRange) };
}
function makeUpdate(id: Id64String, range?: Range3d): ElementGeometryChange {
  return { id, type: DbOpcode.Update, range: (range ?? dummyRange) };
}
function makeDelete(id: Id64String): ElementGeometryChange {
  return { id, type: DbOpcode.Delete };
}

describe("GraphicalEditingScope", () => {
  if (!ProcessDetector.isMobileAppFrontend) {
    let imodel: BriefcaseConnection | undefined;
    // Editable; BisCore version < 1.0.11
    let oldFilePath: string;
    // Editable; BisCore version == 1.0.11
    let newFilePath: string;
    let meshFilePath: string | undefined;

    async function closeIModel(): Promise<void> {
      if (imodel) {
        await imodel.close();
        imodel = undefined;
      }
    }

    beforeAll(async () => {
      await TestUtility.startFrontend(undefined, undefined, true);
      await initializeEditTools();
      oldFilePath = await copyBackendTestAsset("test.bim");
      newFilePath = await copyBackendTestAsset("planprojection.bim");
    });

    afterAll(async () => {
      try {
        await closeIModel();
        for (const filePath of [oldFilePath, newFilePath, meshFilePath]) {
          if (filePath)
            await coreFullStackTestIpc.deleteTempBimCopy(filePath);
        }
      } finally {
        await TestUtility.shutdownFrontend();
      }
    });

    afterEach(async () => {
      await closeIModel();
    });

    it("should not be supported for read-only connections", async () => {
      imodel = await BriefcaseConnection.openStandalone(oldFilePath, OpenMode.Readonly);
      expect(imodel.openMode).toBe(OpenMode.Readonly);
      expect(await imodel.supportsGraphicalEditing()).toBe(false);
      await expect(imodel.enterEditingScope()).rejects.toThrow(IModelError);
    });

    it("should not be supported for iModels with BisCore < 1.0.11", async () => {
      imodel = await BriefcaseConnection.openStandalone(oldFilePath);
      expect(imodel.openMode).toBe(OpenMode.ReadWrite);
      expect(await imodel.supportsGraphicalEditing()).toBe(false);
      await expect(imodel.enterEditingScope()).rejects.toThrow(IModelError);
    });

    it("should not be supported for read-only iModels with BisCore >= 1.0.11", async () => {
      imodel = await BriefcaseConnection.openStandalone(newFilePath, OpenMode.Readonly);
      expect(imodel.openMode).toBe(OpenMode.Readonly);
      expect(await imodel.supportsGraphicalEditing()).toBe(false);
      await expect(imodel.enterEditingScope()).rejects.toThrow(IModelError);
    });

    it("should be supported for writable iModels with BisCore >= 1.0.11", async () => {
      imodel = await BriefcaseConnection.openStandalone(newFilePath, OpenMode.ReadWrite);
      expect(imodel.openMode).toBe(OpenMode.ReadWrite);
      expect(await imodel.supportsGraphicalEditing()).toBe(true);
      const scope = await imodel.enterEditingScope();
      expect(imodel.editingScope).toBe(scope);
      await scope.exit();
      expect(imodel.editingScope).toBeUndefined();
    });

    it("waits for deferred cleanup before testOnScreenViewport returns", async () => {
      imodel = await BriefcaseConnection.openStandalone(newFilePath, OpenMode.ReadWrite);
      const views = await imodel.views.getViewList({ wantPrivate: true });
      let releaseFinishCommand: (() => void) | undefined;
      const finishCommandDeferred = new Promise<string>((resolve) => releaseFinishCommand = () => resolve("done"));
      IModelApp.toolAdmin.setEditCommandHandler({ finishCommand: async () => finishCommandDeferred });

      let settled = false;
      try {
        const testViewport = testOnScreenViewport(views[0].id, imodel, 100, 100, async () => { }).finally(() => settled = true);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);

        releaseFinishCommand?.();
        await testViewport;
        expect(settled).toBe(true);
      } finally {
        IModelApp.toolAdmin.setEditCommandHandler();
      }
    });

    it("exposes a configurable dynamicGraphicsAbsolutePositionThreshold", async () => {
      imodel = await BriefcaseConnection.openStandalone(newFilePath, OpenMode.ReadWrite);
      const scope = await imodel.enterEditingScope();
      try {
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(10_000);

        scope.dynamicGraphicsAbsolutePositionThreshold = 25_000;
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(25_000);

        scope.dynamicGraphicsAbsolutePositionThreshold = 0;
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(0);

        scope.dynamicGraphicsAbsolutePositionThreshold = Number.POSITIVE_INFINITY;
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(Number.POSITIVE_INFINITY);

        // Negative values are clamped to zero.
        scope.dynamicGraphicsAbsolutePositionThreshold = -100;
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(0);

        // Non-finite values other than +Infinity are ignored.
        scope.dynamicGraphicsAbsolutePositionThreshold = 5_000;
        scope.dynamicGraphicsAbsolutePositionThreshold = Number.NaN;
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(5_000);
        scope.dynamicGraphicsAbsolutePositionThreshold = Number.NEGATIVE_INFINITY;
        expect(scope.dynamicGraphicsAbsolutePositionThreshold).toBe(5_000);
      } finally {
        await scope.exit();
      }
    });

    async function openWritable(filePath = newFilePath): Promise<BriefcaseConnection> {
      expect(imodel).toBeUndefined();
      const rwConn = await BriefcaseConnection.openStandalone(filePath, OpenMode.ReadWrite);
      await addAllowedChannel(rwConn, "shared");
      return rwConn;
    }

    async function createPreviewElements() {
      const db = imodel = await openWritable();
      const model = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(db.key, await makeModelCode(db, db.models.repositoryModelId, Guid.createValue()));
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(db.key, await db.models.getDictionaryModel(), Guid.createValue(), { color: 0 });
      const ids: Id64String[] = [];
      for (let i = 0; i < 4; i++) {
        const start = db.projectExtents.low.plusXYZ(1, i + 1, 0);
        ids.push(await insertLineElement(db, model, category, makeLineSegment(start, start.plusXYZ(1, 0, 0))));
      }
      await saveBriefcaseChanges(db);
      return { db, ids };
    }

    it("displays the first transform preview while grouped placements are pending and ignores removed elements", async () => {
      const { db, ids } = await createPreviewElements();
      const provider = new TransformGraphicsProvider(db, "preview");
      const getProps = db.elements.getProps.bind(db.elements);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      using reads = vi.spyOn(db.elements, "getProps");
      reads.mockImplementation(async (arg) => {
        if (typeof arg !== "string")
          await gate;
        return (await getProps(arg)).reverse();
      });
      try {
        provider.createGraphics([...ids, "0xabcdef"]);
        expect(reads).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => expect(provider.data.map((entry) => entry.id)).toEqual([ids[0]]));
        release();
        await vi.waitFor(() => expect(new Set(provider.data.map((entry) => entry.id))).toEqual(new Set(ids)));
        for (const entry of provider.data)
          expect(entry.placement.origin.y).toBeCloseTo(db.projectExtents.low.y + ids.indexOf(entry.id) + 1);
        expect(provider.pending.size).toBe(0);
      } finally {
        release();
        await provider.cleanupGraphics();
      }
    });

    it("does not start graphics for a placement received after preview cleanup", async () => {
      const { db, ids } = await createPreviewElements();
      const provider = new TransformGraphicsProvider(db, "late");
      using requests = vi.spyOn(IModelApp.tileAdmin, "requestElementGraphics");
      const loading = provider.createSingleGraphic(ids[0]);
      await provider.cleanupGraphics();
      expect(await loading).toBe(false);
      expect(requests).not.toHaveBeenCalled();
      expect(provider.data).toHaveLength(0);
    });

    it("retains unchanged agenda graphics but refreshes after a save or tolerance change", async () => {
      const { db, ids } = await createPreviewElements();
      class PreviewTool extends TransformElementsToolBase {
        public override get iModel() { return db; }
        private readonly _testAgenda = new MultiIModelElementAgenda(db);
        protected override get agenda() { return this._testAgenda; }
        public override async onRestartTool() { }
        protected override calculateTransform() { return undefined; }
        protected override async transformAgenda() { }
        protected override async transformAndCopyAgenda() { return undefined; }
        public async clear() { return this.clearAgendaGraphics(); }
        public async show(elements: Id64String[]) {
          this.agenda.clear();
          this.agenda.add(elements);
          await this.createAgendaGraphics(!!this._graphicsProvider);
          const provider = this._graphicsProvider;
          if (!provider)
            throw new Error("Missing graphics provider");
          await vi.waitFor(() => expect(new Set(provider.data.map((x) => x.id))).toEqual(new Set(elements)));
          return provider;
        }
      }
      const tool = new PreviewTool();
      const listeners = db.txns.onCommit.numberOfListeners;
      using requests = vi.spyOn(IModelApp.tileAdmin, "requestElementGraphics");
      try {
        const provider = await tool.show(ids.slice(0, 3));
        const original = new Map(provider.data.map((x) => [x.id, x.graphic]));
        requests.mockClear();
        await tool.show(ids.slice(1));
        expect(requests).toHaveBeenCalledTimes(1);
        expect(requests.mock.calls[0][1].elementId).toBe(ids[3]);
        expect(provider.data.find((x) => x.id === ids[1])?.graphic).toBe(original.get(ids[1]));

        await transformElements(db, [ids[1]], Transform.createTranslationXYZ(1, 0, 0));
        await saveBriefcaseChanges(db);
        await tool.show([ids[1]]);
        expect(provider.data[0].graphic).not.toBe(original.get(ids[1]));
        const moved = provider.data[0].graphic;
        provider.chordTolerance *= 10;
        await tool.show([ids[1]]);
        expect(provider.data[0].graphic).not.toBe(moved);
      } finally {
        await tool.clear();
      }
      expect(db.txns.onCommit.numberOfListeners).toBe(listeners);
    });

    it("skips offscreen static model draws but keeps selection bookkeeping and editing active", async () => {
      const db = imodel = await openWritable();
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(db.key, await db.models.getDictionaryModel(), Guid.createValue(), { color: 0 });
      const models: string[] = [];
      const ids: string[] = [];
      const { low, high } = db.projectExtents;
      for (let i = 0; i < 16; i++) {
        const model = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(db.key, await makeModelCode(db, db.models.repositoryModelId, Guid.createValue()));
        models.push(model);
        const y = low.y + (0.1 + i * 0.05) * (high.y - low.y);
        ids.push(await insertLineElement(db, model, category, makeLineSegment(new Point3d(low.x + 5, y, 0), new Point3d(high.x - 5, y, 0))));
      }
      await saveBriefcaseChanges(db);
      const view = await new ViewCreator3d(db).createDefaultView({ cameraOn: false, standardViewId: StandardViewId.Top, useSeedView: false }, models);
      view.categorySelector.categories.add(category);
      await testOnScreenViewport(view, db, 512, 512, async (vp) => {
        await vp.waitForAllTilesToRender();
        expect(new Set(readUniqueElements(vp))).toEqual(new Set(ids));
        const initial = vp.view.clone();
        const [ref] = vp.getTileTreeRefs();
        const tree = ref.treeOwner.tileTree as IModelTileTree;
        vp.zoom(low.interpolate(0.97, high), 0.04, { noSaveInUndo: true, animateFrustumChange: false });
        await vp.waitForAllTilesToRender();
        expect(readUniqueElements(vp)).toEqual([]);
        const previous = tree.lastSelectedTime;
        using draws = vi.spyOn(ref, "createDrawArgs");
        ref.addToScene(new SceneContext(vp));
        expect(draws).not.toHaveBeenCalled();
        expect(tree.lastSelectedTime).not.toBe(previous);
        const scope = await db.enterEditingScope();
        try {
          ref.addToScene(new SceneContext(vp));
          expect(draws).toHaveBeenCalledOnce();
        } finally {
          await scope.exit();
        }
        vp.changeView(initial, { noSaveInUndo: true, animateFrustumChange: false });
        await vp.waitForAllTilesToRender();
        expect(new Set(readUniqueElements(vp))).toEqual(new Set(ids));
      });
    });

    it("throws if enter is called repeatedly", async () => {
      imodel = await openWritable();
      const scope = await imodel.enterEditingScope();
      await expect(imodel.enterEditingScope()).rejects.toThrow("Cannot create an editing scope for an iModel that already has one");
      await scope.exit();
    });

    it("throws if exit is called repeatedly", async () => {
      imodel = await openWritable();
      const scope = await imodel.enterEditingScope();
      await scope.exit();
      await expect(scope.exit()).rejects.toThrow("Cannot exit editing scope after it is disconnected from the iModel");
    });

    it("exits the scope when closing the iModel", async () => {
      imodel = await openWritable();
      const scope = await imodel.enterEditingScope();
      expect(imodel.editingScope).toBe(scope);
      expect(scope.isDisposed).toBe(false);
      await imodel.close();
      expect(scope.isDisposed).toBe(true);
      expect(imodel.editingScope).toBeUndefined();
    });

    it("dispatches events when scopes enter or exit", async () => {
      imodel = await openWritable();

      let beginCount = 0;
      const removeBeginListener = GraphicalEditingScope.onEnter.addListener(() => ++beginCount);

      const scope = await imodel.enterEditingScope();
      expect(beginCount).toBe(1);

      let endingCount = 0;
      let endCount = 0;
      const removeEndingListener = scope.onExiting.addListener(() => ++endingCount);
      const removeEndListener = scope.onExited.addListener(() => ++endCount);

      const endPromise = scope.exit();
      expect(endingCount).toBe(1);
      expect(endCount).toBe(0);

      await endPromise;
      expect(endCount).toBe(1);

      removeBeginListener();
      removeEndListener();
      removeEndingListener();
    });

    it.skip("accumulates geometry changes", async () => {
      imodel = await openWritable();
      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictModelId = await imodel.models.getDictionaryModel();
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictModelId, Guid.createValue(), { color: 0 });
      await saveBriefcaseChanges(imodel);

      // Enter an editing scope.
      const scope = await imodel.enterEditingScope();

      let changedElements: ChangedEntities;
      imodel.txns.onElementsChanged.addListener((ch) => {
        changedElements = ch;
      });

      function expectChanges(expected: ElementGeometryChange[], compareRange = false): void {
        const changes = scope.getGeometryChangesForModel(modelId);
        expect(undefined === changes).toBe(expected.length === 0);
        if (changes) {
          const actual = Array.from(changes).sort((x, y) => compareStrings(x.id, y.id));
          if (compareRange) {
            expect(actual).toEqual(expected);
          } else {
            expect(actual.length).toBe(expected.length);
            for (let i = 0; i < actual.length; i++) {
              expect(actual[i].id).toBe(expected[i].id);
              expect(actual[i].type).toBe(expected[i].type);
            }
          }
        }
      }

      // Insert a line element.
      expect(scope.getGeometryChangesForModel(modelId)).toBeUndefined();
      const elem1 = await insertLineElement(imodel, modelId, category);
      // Events not dispatched until changes saved.
      await saveBriefcaseChanges(imodel);
      const insertElem1 = makeInsert(elem1);
      expectChanges([insertElem1]);
      expect(changedElements!.deleted).toBeUndefined();
      expect(changedElements!.updated).toBeUndefined();
      expect(changedElements!.inserted).not.toBeUndefined();

      // Modify the line element.
      await transformElements(imodel, [elem1], Transform.createTranslationXYZ(1, 0, 0));
      const updateElem1 = makeUpdate(elem1);
      await saveBriefcaseChanges(imodel);
      expectChanges([updateElem1]);

      // Modify the line element twice.
      await transformElements(imodel, [elem1], Transform.createTranslationXYZ(0, 1, 0));
      await transformElements(imodel, [elem1], Transform.createTranslationXYZ(-1, 0, 0));
      await saveBriefcaseChanges(imodel);
      expectChanges([updateElem1]);

      // Insert a new line element, modify both elements, then delete the old line element.
      const elem2 = await insertLineElement(imodel, modelId, category);
      await transformElements(imodel, [elem1, elem2], Transform.createTranslationXYZ(0, 0, 1));
      await deleteElements(imodel, [elem1]);
      const deleteElem1 = makeDelete(elem1);
      const insertElem2 = makeInsert(elem2);
      await saveBriefcaseChanges(imodel);
      expectChanges([deleteElem1, insertElem2]);

      // Undo
      // NOTE: Elements do not get removed from the set returned by getGeometryChangedForModel -
      // but their state may change (e.g. from "insert" to "delete") as a result of undo/redo/
      const isUndoPossible = await imodel.txns.isUndoPossible();
      expect(isUndoPossible).toBe(true);

      const undo = async () => imodel!.txns.reverseSingleTxn();
      await imodel.txns.reverseSingleTxn();
      const deleteElem2 = makeDelete(elem2);
      expectChanges([insertElem1, deleteElem2]);

      await undo();
      expectChanges([updateElem1, deleteElem2]);

      await undo();
      expectChanges([updateElem1, deleteElem2]);

      await undo();
      expectChanges([deleteElem1, deleteElem2]);

      // Redo
      const redo = async () => imodel!.txns.reinstateTxn();
      await redo();
      expectChanges([insertElem1, deleteElem2]);

      await redo();
      expectChanges([updateElem1, deleteElem2]);

      await redo();
      expectChanges([updateElem1, deleteElem2]);

      await redo();
      expectChanges([deleteElem1, insertElem2]);
      await scope.exit();
    });

    it("updates state of tile trees", async () => {
      imodel = await openWritable();

      // Initial geometric model contains one line element.
      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictModelId = await imodel.models.getDictionaryModel();
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictModelId, Guid.createValue(), { color: 0 });
      const elem1 = await insertLineElement(imodel, modelId, category, makeLineSegment(new Point3d(0, 0, 0), new Point3d(10, 0, 0)));
      await saveBriefcaseChanges(imodel);

      await imodel.models.load([modelId]);
      const model = imodel.models.getLoaded(modelId) as GeometricModel3dState;
      expect(model).not.toBeUndefined();
      const location = Transform.createTranslationXYZ(0, 0, 2);

      // NB: element ranges are minimum 1mm on each axis. Our line element is aligned to X axis.
      const modelRange = await model.queryModelRange();
      modelRange.low.y = modelRange.low.z = -0.0005;
      modelRange.high.y = modelRange.high.z = 0.0005;
      location.inverse()!.multiplyRange(modelRange, modelRange);

      function createTileTree(): IModelTileTree {
        const params: IModelTileTreeParams = {
          id: "",
          modelId,
          iModel: imodel!,
          location,
          priority: TileLoadPriority.Primary,
          formatVersion: 14,
          contentRange: modelRange.clone(),
          tileScreenSize: 512,
          options: {
            allowInstancing: true,
            edges: false,
            batchType: BatchType.Primary,
            is3d: true,
            timeline: undefined,
          },
          rootTile: {
            contentId: "",
            range: modelRange.toJSON(),
            contentRange: modelRange.toJSON(),
            maximumSize: 512,
            isLeaf: true,
          },
        };

        return new IModelTileTree(params, { edges: false, type: BatchType.Primary });
      }

      const expectTreeState = async (tree: IModelTileTree | IModelTileTree[], expectedState: "static" | "interactive" | "dynamic" | "disposed", expectedHiddenElementCount: number, expectedRange: Range3d) => {
        // ###TODO: After we switch from polling for native events, we should not need to wait for changed events to be fetched here...
        const waitTime = 150;
        await BeDuration.wait(waitTime);

        const rangeTolerance = 0.0001;
        const treeList = tree instanceof IModelTileTree ? [tree] : tree;
        for (const t of treeList) {
          expect(t.tileState).toBe(expectedState);
          expect(t.hiddenElements.length).toBe(expectedHiddenElementCount);
          expect(t.rootTile.range.isAlmostEqual(expectedRange, rangeTolerance)).toBe(true);
          expect(t.rootTile.contentRange.isAlmostEqual(expectedRange, rangeTolerance)).toBe(true);
          expect(t.contentRange!.isAlmostEqual(expectedRange, rangeTolerance)).toBe(true);
        }
      };

      // No editing scope currently active.
      const tree1 = createTileTree();
      expect(tree1.range.isAlmostEqual(modelRange)).toBe(true);
      await expectTreeState(tree1, "static", 0, modelRange);

      const tree0 = createTileTree();
      tree0[Symbol.dispose]();
      await expectTreeState(tree0, "disposed", 0, modelRange);

      // Enter an editing scope.
      let scope = await imodel.enterEditingScope();
      const trees = [tree1, createTileTree()];
      await expectTreeState(trees, "interactive", 0, modelRange);
      await expectTreeState(tree0, "disposed", 0, modelRange);

      // Insert a new element.
      const elem2 = await insertLineElement(imodel, modelId, category, makeLineSegment(new Point3d(0, 0, 0), new Point3d(-10, 0, 0)));
      await saveBriefcaseChanges(imodel);

      // Newly-inserted elements don't exist in tiles, therefore don't need to be hidden.
      // ###TODO: Test changes to range and content range...
      trees.push(createTileTree());
      const range2 = modelRange.clone();
      range2.low.x = -10;
      await expectTreeState(tree0, "disposed", 0, modelRange);
      await expectTreeState(trees, "dynamic", 0, range2);

      // Modify an element.
      await transformElements(imodel, [elem1], Transform.createTranslationXYZ(0, 5, 0));
      await saveBriefcaseChanges(imodel);

      const range3 = range2.clone();
      range3.high.y += 5;
      trees.push(createTileTree());
      await expectTreeState(tree0, "disposed", 0, modelRange);
      await expectTreeState(trees, "dynamic", 1, range3);

      // Delete the same element.
      await deleteElements(imodel, [elem1]);
      await saveBriefcaseChanges(imodel);
      trees.push(createTileTree());
      await expectTreeState(tree0, "disposed", 0, modelRange);
      await expectTreeState(trees, "dynamic", 1, range2);

      // Delete the other element.
      await deleteElements(imodel, [elem2]);
      await saveBriefcaseChanges(imodel);
      trees.push(createTileTree());
      await expectTreeState(tree0, "disposed", 0, modelRange);
      await expectTreeState(trees, "dynamic", 2, modelRange);

      // ###TODO: test undo/redo (no frontend API for that currently...)

      // Terminate the scope.
      await scope.exit();
      trees.push(createTileTree());
      await expectTreeState(tree0, "disposed", 0, modelRange);
      await expectTreeState(trees, "static", 0, modelRange);

      // Restart scope then terminate with no changes.
      scope = await imodel.enterEditingScope();
      const tree2 = trees.pop()!;
      await expectTreeState(tree0, "disposed", 0, modelRange);
      await expectTreeState(trees, "interactive", 0, modelRange);
      tree2[Symbol.dispose]();
      await expectTreeState(tree2, "disposed", 0, modelRange);
      await scope.exit();
      await expectTreeState(trees, "static", 0, modelRange);

      for (const tree of trees) {
        tree[Symbol.dispose]();
        await expectTreeState(tree, "disposed", 0, modelRange);
      }
    });

    it("updates range and bounding sphere of modified elements", async () => {
      imodel = await openWritable();

      // Initial geometric model contains one line element.
      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictModelId = await imodel.models.getDictionaryModel();
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictModelId, Guid.createValue(), { color: 0 });
      const elem1 = await insertLineElement(imodel, modelId, category, makeLineSegment(new Point3d(0, 0, 0), new Point3d(4, 4, 4)));
      await saveBriefcaseChanges(imodel);

      await imodel.models.load([modelId]);
      const model = imodel.models.getLoaded(modelId) as GeometricModel3dState;
      expect(model).not.toBeUndefined();
      const location = Transform.createIdentity();

      const modelRange = await model.queryModelRange();
      location.inverse()!.multiplyRange(modelRange, modelRange);

      function createTileTree(): IModelTileTree {
        const params: IModelTileTreeParams = {
          id: "",
          modelId,
          iModel: imodel!,
          location,
          priority: TileLoadPriority.Primary,
          formatVersion: 14,
          contentRange: modelRange.clone(),
          tileScreenSize: 512,
          options: {
            allowInstancing: true,
            edges: false,
            batchType: BatchType.Primary,
            is3d: true,
            timeline: undefined,
          },
          rootTile: {
            contentId: "",
            range: modelRange.toJSON(),
            contentRange: modelRange.toJSON(),
            maximumSize: 512,
            isLeaf: true,
          },
        };

        return new IModelTileTree(params, { edges: false, type: BatchType.Primary });
      }

      const expectTileState = async (testTree: IModelTileTree, expectedRange: Range3d) => {
        const expectedCenter = expectedRange.center.clone();
        const expectedRadius = expectedRange.diagonal().magnitude() / 2.0; // expected radius of bounding sphere is half diagonal distance of range box

        // ###TODO: After we switch from polling for native events, we should not need to wait for changed events to be fetched here...
        const waitTime = 150;
        await BeDuration.wait(waitTime);

        // Just want to check the ranges of the tiles for the element currently being modified.
        const rangeTolerance = 0.0001;
        const root = testTree.rootTile;
        if (root.children) {
          for (const child of root.children) {
            if (child instanceof DynamicIModelTile && child.children) {
              for (const gc of child.children) {
                expect(gc.range.isAlmostEqual(expectedRange, rangeTolerance)).toBe(true);
                expect(gc.boundingSphere.center.isAlmostEqual(expectedCenter, rangeTolerance)).toBe(true);
                expect(Math.abs(gc.boundingSphere.radius - expectedRadius)).toBeLessThan(rangeTolerance);
              }
            }
          }
        }
      };

      const elementRange = modelRange.clone();

      // Enter an editing scope.
      const scope = await imodel.enterEditingScope();
      using tree = createTileTree();
      await expectTileState(tree, elementRange);

      // Move an element (+1 in Y).
      await transformElements(imodel, [elem1], Transform.createTranslationXYZ(0, 1, 0));
      await saveBriefcaseChanges(imodel);

      elementRange.high.y += 1;
      elementRange.low.y += 1;
      await expectTileState(tree, elementRange);

      // Move it again (this time +1 in X).
      await transformElements(imodel, [elem1], Transform.createTranslationXYZ(1, 0, 0));
      await saveBriefcaseChanges(imodel);

      elementRange.high.x += 1;
      elementRange.low.x += 1;
      await expectTileState(tree, elementRange);

      // Delete the element.
      await deleteElements(imodel, [elem1]);
      await saveBriefcaseChanges(imodel);

      // Terminate the scope.
      await scope.exit();
    });

    it("edited elements should be updated by scheduling scripts", async () => {
      imodel = await openWritable();

      const modelId = "0x17";
      const elementId = "0x27";

      const scope = await imodel.enterEditingScope();

      // Move the element up by 1 unit to place it in the dynamic state.
      await transformElements(imodel, [elementId], Transform.createTranslationXYZ(0, 0, 1));
      await saveBriefcaseChanges(imodel);

      // Define a script that changes the color of the element to red at time 1.
      const props: RenderSchedule.ScriptProps = [{
        modelId,
        elementTimelines: [{
          batchId: 1,
          elementIds: [elementId],
          colorTimeline: [
            {
              interpolation: 1,
              time: 1,
              value: {
                red: 255,
                green: 0,
                blue: 0,
              },
            }],
        }],
      }];

      const views = await imodel.views.getViewList({ wantPrivate: true });

      await testOnScreenViewport(views[0].id, imodel, 1000, 1000, async (viewport) => {
        // Set the animation frame to 1 and render the frame.
        viewport.displayStyle.scheduleScript = RenderSchedule.Script.fromJSON(props);
        viewport.timePoint = 1;

        await viewport.waitForAllTilesToRender();

        const onScreenTarget = viewport.target as OnScreenTarget;
        const featureAppearance = onScreenTarget.uniforms.branch.stack.top.symbologyOverrides.animationNodeOverrides.get(1);

        // Make sure the feature appearance overrides was applied.
        expect(featureAppearance).not.toBeUndefined();
        expect(featureAppearance?.overridesRgb).toBe(true);
        expect(featureAppearance?.rgb).toEqual({ r: 255, g: 0, b: 0 });
      });

      // Restore the element to its original position.
      await transformElements(imodel, [elementId], Transform.createTranslationXYZ(0, 0, -1));
      await saveBriefcaseChanges(imodel);

      await scope.exit();
    });

    async function testViewportRefresh(numInitialElements = 0, prep?: (bc: BriefcaseConnection, model: string, category: string) => Promise<void>) {
      imodel = await openWritable();

      // Set up an empty geometric model.
      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictModelId = await imodel.models.getDictionaryModel();
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictModelId, Guid.createValue(), { color: 0 });
      const category2 = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictModelId, Guid.createValue(), { color: 0 });

      if (prep) {
        await prep(imodel, modelId, category2);
      }

      await saveBriefcaseChanges(imodel);

      // Set up a view of the model
      const viewCreator = new ViewCreator3d(imodel);
      const view = await viewCreator.createDefaultView({
        cameraOn: false,
        skyboxOn: false,
        standardViewId: StandardViewId.Top,
        useSeedView: false,
      }, [modelId]);
      view.categorySelector.categories.clear();
      view.categorySelector.categories.add(category);
      view.categorySelector.categories.add(category2);
      view.displayStyle.viewFlags = view.displayStyle.viewFlags.copy({ backgroundMap: false });

      const bc = imodel;
      await testOnScreenViewport(view, bc, 100, 100, async (vp) => {
        await vp.waitForAllTilesToRender();
        expect(vp.sceneValid).toBe(true);
        expect(readUniqueElements(vp).length).toBe(numInitialElements);

        let tileTree: IModelTileTree | undefined;
        for (const ref of vp.getTileTreeRefs()) {
          expect(tileTree).toBeUndefined();
          tileTree = ref.treeOwner.tileTree as IModelTileTree;
          expect(tileTree).not.toBeUndefined();
          expect(tileTree).toBeInstanceOf(IModelTileTree);
        }

        expect(tileTree).not.toBeUndefined();
        expect(tileTree!.tileState).toBe("static");
        expect(tileTree!.dynamicElements.length).toBe(0);

        const scope = await bc.enterEditingScope();
        expect(tileTree!.tileState).toBe("interactive");

        // Insert a new line element. It should draw using dynamic graphics.
        const ext = bc.projectExtents;
        const lineElementId = await insertLineElement(bc, modelId, category, makeLineSegment(new Point3d(ext.low.x, ext.high.y, 0), new Point3d(ext.high.x, ext.low.y, 0)));
        await saveBriefcaseChanges(bc);

        const waitTime = 150;
        await BeDuration.wait(waitTime);
        expect(tileTree!.tileState).toBe("dynamic");

        await vp.waitForAllTilesToRender();
        expect(vp.sceneValid).toBe(true);
        expect(tileTree!.dynamicElements.length).toBe(1);
        const elements = readUniqueElements(vp);
        expect(elements.length).toBe(numInitialElements + 1);
        expect(elements.includes(lineElementId)).toBe(true);

        await scope.exit();
      });
    }

    it("refreshes viewport contents when geometry is added to a non-empty model", async () => {
      await testViewportRefresh(1, async (bc, model, category) => {
        await insertLineElement(bc, model, category, makeLineSegment(bc.projectExtents.low.clone(), bc.projectExtents.high.clone()));
      });
    });

    it("refreshes viewport contents when geometry is added to an empty model", async () => {
      await testViewportRefresh();
    });

    async function testSharedDraws(kind: "lines" | "boxes" | "relative") {
      if (kind === "boxes")
        meshFilePath = await copyBackendTestAsset("test_ec_4003.bim");
      const db = imodel = await openWritable(kind === "boxes" ? meshFilePath : newFilePath);
      const model = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(db.key, await makeModelCode(db, db.models.repositoryModelId, Guid.createValue()));
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(db.key, await db.models.getDictionaryModel(), Guid.createValue(), { color: 0 });
      const { low, high } = db.projectExtents;
      const seed = await insertLineElement(db, model, category, makeLineSegment(low, high));
      await saveBriefcaseChanges(db);
      const view = await new ViewCreator3d(db).createDefaultView({ cameraOn: false, skyboxOn: false, standardViewId: StandardViewId.Top, useSeedView: false }, [model]);
      view.categorySelector.categories.add(category);
      await testOnScreenViewport(view, db, 256, 256, async (vp) => {
        await vp.waitForAllTilesToRender();
        const scope = await db.enterEditingScope();
        scope.dynamicGraphicsAbsolutePositionThreshold = kind === "relative" ? 0 : Number.POSITIVE_INFINITY;
        const ids: string[] = [];
        const save = async () => {
          const changed = new Promise<void>((resolve) => scope.onGeometryChanges.addOnce(() => resolve()));
          await saveBriefcaseChanges(db);
          await changed;
          await vp.waitForAllTilesToRender();
        };
        const checkPicks = (excludedElements?: string[]) => {
          const hits = new Map<string, string | undefined>();
          vp.readPixels({
            rect: vp.viewRect, selector: Pixel.Selector.All, excludedElements,
            receiver: (pixels) => {
              const rect = vp.target.viewRect;
              for (let y = 0; y < rect.height; ++y)
                for (let x = 0; x < rect.width; ++x) {
                  const pixel = pixels?.getPixel(x, y);
                  if (pixel?.elementId && pixel.elementId !== seed)
                    hits.set(pixel.elementId, pixel.tileId);
                }
            },
          });
          expect(new Set(hits.keys())).toEqual(new Set(ids.filter((id) => !excludedElements?.includes(id))));
          for (const [id, tile] of hits)
            expect(tile?.startsWith(`${id}_`)).toBe(true);
        };
        try {
          for (let i = 0; i < 64; ++i) {
            const y = low.y + (0.1 + i / 80) * (high.y - low.y);
            if (kind === "relative") {
              // Distinct slopes, identical centers. Moving one line below must split only its group.
              const center = db.projectExtents.center;
              const dx = 0.38 * (high.x - low.x);
              const dy = (2 * i - 63) * 1.1;
              ids.push(await insertLineElement(db, model, category, makeLineSegment(center.plusXYZ(-dx, -dy, 0), center.plusXYZ(dx, dy, 0))));
            } else if (kind === "boxes") {
              const builder = new GeometryStreamBuilder();
              const pitch = Math.min(high.x - low.x, high.y - low.y) / 10;
              const origin = db.projectExtents.center.plusXYZ((i % 8 - 3.5) * pitch, (Math.floor(i / 8) - 3.5) * pitch, 0);
              const angles = new YawPitchRollAngles();
              builder.setLocalToWorld3d(origin, angles);
              const half = pitch * 0.3;
              const box = Box.createRange(Range3d.create(origin.plusXYZ(-half, -half, -0.5), origin.plusXYZ(half, half, 0.5)), true);
              if (!box || !builder.appendGeometry(box))
                throw new Error("Could not construct box");

              const props: PhysicalElementProps = { classFullName: "Generic:PhysicalObject", model, category, code: Code.createEmpty(), placement: { origin, angles }, geom: builder.geometryStream };
              ids.push(await coreFullStackTestCommandIpc.insertElement(db.key, props));
            } else if (i < 32) {
              ids.push(await insertLineElement(db, model, category, makeLineSegment(new Point3d(low.x + 5, y, 0), new Point3d(high.x - 5, y, 0))));
            } else {
              // Mixed vertex counts take the merged indices past 255. Keep the bends between adjacent rows.
              const count = 9 + i % 4;
              const points = Array.from({ length: count }, (_, j) => new Point3d(low.x + 5 + (high.x - low.x - 10) * j / (count - 1), y + (j % 2) * 0.75, 0));
              ids.push(await insertLineStringElement(db, { model, category, points }));
            }
          }
          await save();
          using draws = vi.spyOn(WebGL2RenderingContext.prototype, "drawArrays");
          vp.requestRedraw();
          vp.renderFrame();
          expect(draws.mock.calls.length).toBeGreaterThan(0);
          expect(draws.mock.calls.length).toBeLessThan(10);
          checkPicks();
          if (kind !== "relative") {
            const admin = IModelApp.tileAdmin;
            const request = admin.requestElementGraphics.bind(admin);
            let release!: () => void;
            const gate = new Promise<void>((resolve) => { release = resolve; });
            using requests = vi.spyOn(admin, "requestElementGraphics");
            requests.mockImplementationOnce(async (connection, props) => {
              const result = await request(connection, props);
              await gate;
              return result;
            });
            using uploads = vi.spyOn(WebGL2RenderingContext.prototype, "texSubImage2D");
            const moved = ids[15];
            await transformElements(db, [moved], Transform.createTranslationXYZ(0.25, 0, 0));
            try {
              await saveBriefcaseChanges(db);
              await vi.waitFor(() => expect(requests).toHaveBeenCalledOnce());
              // Stale graphic is retained until the replacement loads (no flicker).
              const expected = new Set([seed, ...ids]);
              expect(new Set(readUniqueElements(vp))).toEqual(expected);
              vp.queryVisibleFeatures({ source: "tiles" }, (features) => {
                expect(new Set(Array.from(features, (feature) => feature.elementId))).toEqual(expected);
              });
            } finally {
              release();
            }
            await vp.waitForAllTilesToRender();
            expect(uploads.mock.calls.some((call) => call[2] > 0)).toBe(true);
            draws.mockClear();
            vp.requestRedraw();
            vp.renderFrame();
            expect(draws.mock.calls.length).toBeLessThan(10);
            checkPicks();
          }
          checkPicks(ids.slice(0, 33));
          checkPicks();
          await testOnScreenViewport(view.clone(), db, 256, 256, async (other) => {
            const focus = kind === "relative" ? low.interpolate(0.73, high) : low.interpolate(0.5, high);
            other.zoom(focus, 0.2, { noSaveInUndo: true, animateFrustumChange: false });
            await other.waitForAllTilesToRender();
            const subset = readUniqueElements(other).filter((id) => ids.includes(id));
            expect(subset.length).toBeGreaterThan(0);
            expect(subset.length).toBeLessThan(ids.length);
            checkPicks();
          });
          await transformElements(db, [ids[0]], Transform.createTranslationXYZ(1, 0, 0));
          await save();
          checkPicks();
          await deleteElements(db, ids.splice(32, 1));
          await save();
          checkPicks();
        } finally {
          await scope.exit();
        }
      });
    }

    it("shares line draws without losing source tile IDs when another view selects a subset or a member changes", async () => testSharedDraws("lines"));
    it("shares mesh draws without losing source tile IDs when another view selects a subset or a member changes", async () => testSharedDraws("boxes"));
    it("preserves source tile IDs for lines sharing a relative-to-center transform", async () => testSharedDraws("relative"));

    it("threads dynamicGraphicsAbsolutePositionThreshold through to dynamic graphics requests", async () => {
      // The setter test above only verifies the property; this verifies the value actually reaches the
      // `useAbsolutePositions` flag of the element graphics request produced for a modified element, and that
      // the `maxCoord < threshold` comparison is exercised against the element's real world-space coordinates.
      // `thresholdFactor` is multiplied by the element's coordinate magnitude: factors below 1 produce a threshold
      // beneath it (=> rtcCenter, false), factors above 1 produce a threshold above it (=> absolute, true). 0 and
      // +Infinity cover the degenerate extremes.
      await expectUseAbsolutePositions(0, false);
      await closeIModel();
      await expectUseAbsolutePositions(0.5, false);
      await closeIModel();
      await expectUseAbsolutePositions(2, true);
      await closeIModel();
      await expectUseAbsolutePositions(Number.POSITIVE_INFINITY, true);
    });

    async function expectUseAbsolutePositions(thresholdFactor: number, expected: boolean): Promise<void> {
      imodel = await openWritable();

      const modelId = await coreFullStackTestCommandIpc.createAndInsertPhysicalModel(imodel.key, (await makeModelCode(imodel, imodel.models.repositoryModelId, Guid.createValue())));
      const dictModelId = await imodel.models.getDictionaryModel();
      const category = await coreFullStackTestCommandIpc.createAndInsertSpatialCategory(imodel.key, dictModelId, Guid.createValue(), { color: 0 });
      await saveBriefcaseChanges(imodel);

      const viewCreator = new ViewCreator3d(imodel);
      const view = await viewCreator.createDefaultView({
        cameraOn: false,
        skyboxOn: false,
        standardViewId: StandardViewId.Top,
        useSeedView: false,
      }, [modelId]);
      view.categorySelector.categories.clear();
      view.categorySelector.categories.add(category);
      view.displayStyle.viewFlags = view.displayStyle.viewFlags.copy({ backgroundMap: false });

      const bc = imodel;

      // The element spans the project extents, so its world-space center - and thus the `maxCoord` the tile computes -
      // is the midpoint of these endpoints. The seed iModel is georeferenced away from the origin, so this is non-zero.
      const p0 = new Point3d(bc.projectExtents.low.x, bc.projectExtents.high.y, 0);
      const p1 = new Point3d(bc.projectExtents.high.x, bc.projectExtents.low.y, 0);
      const center = p0.interpolate(0.5, p1);
      const maxCoord = Math.max(Math.abs(center.x), Math.abs(center.y), Math.abs(center.z));
      expect(maxCoord).toBeGreaterThan(0);
      const threshold = maxCoord * thresholdFactor; // 0, below maxCoord, above maxCoord, or +Infinity

      const tileAdmin = IModelApp.tileAdmin;
      const original = tileAdmin.requestElementGraphics.bind(tileAdmin);
      const requested: Array<boolean | undefined> = [];
      let capture = false;
      tileAdmin.requestElementGraphics = async (iModel, props) => {
        if (capture)
          requested.push(props.useAbsolutePositions);
        return original(iModel, props);
      };

      try {
        await testOnScreenViewport(view, bc, 100, 100, async (vp) => {
          await vp.waitForAllTilesToRender();

          // The threshold is captured when the model's first element is modified, so set it before editing.
          const scope = await bc.enterEditingScope();
          scope.dynamicGraphicsAbsolutePositionThreshold = threshold;
          try {
            // Only capture requests made after the edit - i.e. the dynamic element graphics.
            capture = true;

            await insertLineElement(bc, modelId, category, makeLineSegment(p0, p1));
            await saveBriefcaseChanges(bc);

            await BeDuration.wait(150);
            await vp.waitForAllTilesToRender();

            expect(requested.length).toBeGreaterThan(0);
            for (const useAbsolutePositions of requested)
              expect(useAbsolutePositions).toBe(expected);
          } finally {
            await scope.exit().catch(() => { });
          }
        });
      } finally {
        tileAdmin.requestElementGraphics = original;
      }
    }
  }
});





