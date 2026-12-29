/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import "./RpcImpl";

import {
  BriefcaseDb, CategorySelector, DefinitionModel, DefinitionPartition, DisplayStyle2d, DocumentListModel, DocumentPartition, Drawing, DrawingCategory, DrawingViewDefinition, EditTxn, FileNameResolver, IModelDb, IModelHost, IModelHostOptions, IpcHandler, IpcHost, LocalhostIpcHost, PhysicalModel, PhysicalPartition,
  Sheet, SheetModel, SheetViewDefinition, SpatialCategory, StandaloneDb, SubCategory, Subject, SubjectOwnsPartitionElements,
  withEditTxn,
} from "@itwin/core-backend";
import { Id64String, Logger, LoggingMetaData, ProcessDetector } from "@itwin/core-bentley";
import { BentleyCloudRpcManager, ChannelControlError, Code, CodeProps, ConflictingLock, ConflictingLocksError, ElementProps, GeometricModel2dProps, IModel, RelatedElement, RpcConfiguration, SheetProps, SubCategoryAppearance, ViewAttachmentProps } from "@itwin/core-common";
import { ElectronHost } from "@itwin/core-electron/main";
import { ECSchemaRpcImpl } from "@itwin/ecschema-rpcinterface-impl";
import { BasicManipulationCommand, EditCommandAdmin } from "@itwin/editor-backend";
import { BackendIModelsAccess } from "@itwin/imodels-access-backend";
import { AzureClientStorage, BlockBlobClientWrapperFactory } from "@itwin/object-storage-azure";
import { IModelsClient } from "@itwin/imodels-client-authoring";
import * as fs from "fs";
import * as path from "path";
import { exposeBackendCallbacks, TestElectronMainAuthorization } from "./testCallbacks";
import { fullstackIpcChannel, FullStackTestIpc } from "../common/FullStackTestIpc";
import { rpcInterfaces } from "../common/RpcInterfaces";
import * as testCommands from "./TestEditCommands";
import { Range2d } from "@itwin/core-geometry";
import { AzuriteTest } from "./AzuriteTest";
import { TestServer } from "./TestServer";
import { resolveTestAssetPath } from "./testAssets";
import { ChromeBackendReadyMessage, fullStackTestPing } from "../common/ChromeTestBackend";
import { readBackendCallbackToken } from "@itwin/vitest-browser-bridge/callbacks/http";
import { backendPortFor, frontendPortEnvVar, parseFrontendPort } from "@itwin/vitest-browser-bridge/ports";

/* eslint-disable no-console */

/** Loads the provided `.env` file into process.env */
function loadEnv(envFile: string) {
  if (!fs.existsSync(envFile))
    return;

  const dotenv = require("dotenv"); // eslint-disable-line @typescript-eslint/no-require-imports
  const dotenvExpand = require("dotenv-expand"); // eslint-disable-line @typescript-eslint/no-require-imports
  const envResult = dotenv.config({ path: envFile });
  if (envResult.error)
    throw envResult.error;

  dotenvExpand(envResult);
}

let electronAuth: TestElectronMainAuthorization;

function shouldLogToConsole(): boolean {
  return process.env.ITWINJS_CORE_FULL_STACK_BACKEND_LOG_TO_CONSOLE === "1";
}

class FullStackTestIpcHandler extends IpcHandler implements FullStackTestIpc {
  private readonly _tempBimCopies = new Set<string>();

  public get channelName() { return fullstackIpcChannel; }

  public async ping(): Promise<{ commandId: string, version: string }> {
    return { ...fullStackTestPing };
  }

  public async closeAndReopenDb(key: string): Promise<void> {
    const iModel = BriefcaseDb.findByKey(key);
    return iModel.executeWritable(async () => undefined);
  }

  public async createTempBimCopy(sourcePath: string): Promise<string> {
    sourcePath = resolveTestAssetPath(sourcePath);
    const directory = fs.mkdtempSync(path.join(IModelHost.cacheDir, "bim-copy-"));
    const filePath = path.join(directory, path.basename(sourcePath));
    try {
      fs.copyFileSync(sourcePath, filePath);
      this._tempBimCopies.add(filePath);
      return filePath;
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
      throw error;
    }
  }

  public async deleteTempBimCopy(filePath: string): Promise<void> {
    if (!this._tempBimCopies.has(filePath))
      throw new Error("Cannot delete an iModel copy not created by this test backend");

    // Each copy owns its directory, including any SQLite sidecar files.
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true, maxRetries: 3 });
    this._tempBimCopies.delete(filePath);
  }

  public async throwChannelError(errorKey: ChannelControlError.Key, message: string, channelKey: string) {
    ChannelControlError.throwError(errorKey, message, channelKey);
  }

  public async throwLockError(conflictingLocks: ConflictingLock[], message: string, metaData: LoggingMetaData, logFn: boolean) {
    throw new ConflictingLocksError(message, logFn ? () => metaData : metaData, conflictingLocks);
  }

  public async restoreAuthClient() {
    IModelHost.authorizationClient = electronAuth;
  }

  public async useAzTestAuthClient() {
    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
  }

  public async setAzTestUser(user: "admin" | "readOnly" | "readWrite") {
    AzuriteTest.userToken = AzuriteTest.service.userToken[user];
  }

  public static createAndInsertPartition(txn: EditTxn, newModelCode: CodeProps): Id64String {
    const modeledElementProps: ElementProps = {
      classFullName: PhysicalPartition.classFullName,
      parent: new SubjectOwnsPartitionElements(IModel.rootSubjectId),
      model: IModel.repositoryModelId,
      code: newModelCode,
    };
    const modeledElement = txn.iModel.elements.createElement(modeledElementProps);
    return txn.insertElement(modeledElement.toJSON());
  }

  public async createAndInsertPhysicalModel(key: string, newModelCode: CodeProps): Promise<Id64String> {
    const iModelDb = IModelDb.findByKey(key);
    return withEditTxn(iModelDb, "create physical model", (txn) => {
      const eid = FullStackTestIpcHandler.createAndInsertPartition(txn, newModelCode);
      const modeledElementRef = new RelatedElement({ id: eid });
      const newModel = iModelDb.models.createModel({ modeledElement: modeledElementRef, classFullName: PhysicalModel.classFullName, isPrivate: false });
      return txn.insertModel(newModel.toJSON());
    });
  }

  public async createAndInsertSpatialCategory(key: string, scopeModelId: Id64String, categoryName: string, appearance: SubCategoryAppearance.Props): Promise<Id64String> {
    const iModelDb = IModelDb.findByKey(key);
    return withEditTxn(iModelDb, "create spatial category", (txn) => {
      const category = SpatialCategory.create(iModelDb, scopeModelId, categoryName);
      const categoryId = txn.insertElement(category.toJSON());
      const subCategory = iModelDb.elements.getElement<SubCategory>(IModelDb.getDefaultSubCategoryId(categoryId));
      subCategory.appearance = new SubCategoryAppearance(appearance);
      txn.updateElement(subCategory.toJSON());
      return categoryId;
    });
  }

  public async insertElement(iModelKey: string, props: ElementProps): Promise<Id64String> {
    const iModelDb = IModelDb.findByKey(iModelKey);
    return withEditTxn(iModelDb, "insert element", (txn) => txn.insertElement(props));
  }

  public async updateElement(iModelKey: string, props: ElementProps): Promise<void> {
    const iModelDb = IModelDb.findByKey(iModelKey);
    return withEditTxn(iModelDb, "update element", (txn) => {
      txn.updateElement(props);
    });
  }

  public async deleteDefinitionElements(iModelKey: string, ids: string[]): Promise<void> {
    const iModelDb = IModelDb.findByKey(iModelKey);
    return withEditTxn(iModelDb, "delete definition elements", (txn) => {
      txn.deleteDefinitionElements(ids);
    });
  }

  public async insertSheetViewWithAttachment(filePath: string): Promise<Id64String> {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    //create a new StandaloneDb for the test
    const standaloneModel = StandaloneDb.createEmpty(filePath, {
      rootSubject: { name: "SheetView tests", description: "SheetView tests" },
      client: "integration tests",
      globalOrigin: { x: 0, y: 0 },
      projectExtents: { low: { x: -500, y: -500, z: -50 }, high: { x: 500, y: 500, z: 50 } },
    });

    const getOrCreateDocumentList = async (txn: EditTxn): Promise<Id64String> => {
      const db = txn.iModel;
      const documentListName = "SheetList";
      let documentListModelId: string | undefined;

      // Attempt to find an existing document partition and document list model
      const ids = db.queryEntityIds({ from: DocumentPartition.classFullName, where: `CodeValue = '${documentListName}'` });
      if (ids.size === 1) {
        documentListModelId = ids.values().next().value;
      }

      // If they do not exist, create the document partition and document list model
      if (documentListModelId === undefined) {
        const subjectId = db.elements.getRootSubject().id;
        await db.locks.acquireLocks({
          shared: subjectId,
        });
        documentListModelId = DocumentListModel.insert(txn, subjectId, documentListName);
      }

      return documentListModelId;
    };

    const insertSheet = async (txn: EditTxn, sheetName: string): Promise<Id64String> => {
      const db = txn.iModel;
      const createSheetProps = {
        height: 42,
        width: 42,
        scale: 42,
      };
      // Get or make documentListModelId
      const id = await getOrCreateDocumentList(txn);

      // Acquire locks and create sheet
      await db.locks.acquireLocks({ shared: id });
      const sheetElementProps: SheetProps = {
        ...createSheetProps,
        classFullName: Sheet.classFullName,
        code: Sheet.createCode(db, id, sheetName),
        model: id,
      };
      const sheetElementId = txn.insertElement(sheetElementProps);

      const sheetModelProps: GeometricModel2dProps = {
        classFullName: SheetModel.classFullName,
        modeledElement: { id: sheetElementId, relClassName: "BisCore:ModelModelsElement" },
      };
      return txn.insertModel(sheetModelProps);
    };

    function createJobSubjectElement(iModel: IModelDb, name: string): Subject {
      const subj = Subject.create(iModel, iModel.elements.getRootSubject().id, name);
      subj.setJsonProperty("Subject", { Job: name }); // eslint-disable-line @typescript-eslint/naming-convention
      return subj;
    }

    const sheetViewId = await withEditTxn(standaloneModel, "create sheet view with attachment", async (txn) => {
      const jobSubjectId = createJobSubjectElement(standaloneModel, "Job").insert(txn);
      const drawingDefinitionPartitionId = txn.insertElement({
        classFullName: DefinitionPartition.classFullName,
        model: IModel.repositoryModelId,
        parent: new SubjectOwnsPartitionElements(jobSubjectId),
        code: DefinitionPartition.createCode(standaloneModel, jobSubjectId, "DrawingDefinition"),
      });
      const drawingDefinitionModelId = txn.insertModel({
        classFullName: DefinitionModel.classFullName,
        modeledElement: { id: drawingDefinitionPartitionId },
      });
      const drawingCategoryId = DrawingCategory.insert(txn, drawingDefinitionModelId, "DrawingCategory", new SubCategoryAppearance());
      const sheetModelId = await insertSheet(txn, "sheet-1");

      const displayStyle2dId = DisplayStyle2d.insert(txn, drawingDefinitionModelId, "DisplayStyle2d");
      const drawingCategorySelectorId = CategorySelector.insert(txn, drawingDefinitionModelId, "DrawingCategories", [drawingCategoryId]);
      const drawingViewRange = new Range2d(0, 0, 500, 500);
      const docListModelId = await getOrCreateDocumentList(txn);
      const drawingModelId = Drawing.insert(txn, docListModelId, "Drawing");
      const drawingViewId = DrawingViewDefinition.insert(txn, drawingDefinitionModelId, "Drawing View", drawingModelId, drawingCategorySelectorId, displayStyle2dId, drawingViewRange);

      const newAttachmentProps: ViewAttachmentProps = {
        classFullName: "BisCore:ViewAttachment",
        model: sheetModelId,
        code: Code.createEmpty(),
        jsonProperties: { displayPriority: 0 },
        view: { id: drawingViewId, relClassName: "BisCore.ViewIsAttached" },
        category: drawingCategoryId,
        placement: { origin: { x: 100, y: 100 }, angle: 0, bbox: { low: { x: 0, y: 0 }, high: { x: 1, y: 1 } } },
      };

      standaloneModel.elements.createElement(newAttachmentProps).insert(txn);

      return SheetViewDefinition.insert(txn, {
        definitionModelId: drawingDefinitionModelId,
        name: "Sheet View",
        baseModelId: sheetModelId,
        categorySelectorId: drawingCategorySelectorId,
        displayStyleId: displayStyle2dId,
        range: new Range2d(0, 0, 50, 50),
      });
    });

    const sheetViewProps = await standaloneModel.views.getViewStateProps(sheetViewId);
    if (sheetViewProps.sheetAttachments?.length !== 1) {
      throw new Error("missing view attachments in view props");
    }

    standaloneModel.close();

    // Adds the crucial entry to be_Local to enable editing with txns.
    // Without this, we won't get notified when changes are made to the iModel.
    // (e.g. BriefcaseTxns.onElementsChanged which tests rely upon won't be invoked).
    StandaloneDb.convertToStandalone(filePath);

    return sheetViewId;
  }
}


/** The addon launches the CrashpadHandler program that ships beside it to write minidumps. The published Linux and
 * macOS addon packages ship that file without its execute permission, so add it when it is missing.
 * @returns false if the handler cannot be launched.
 */
function makeCrashpadHandlerExecutable(): boolean {
  if (process.platform === "win32")
    return true;

  let handler: string | undefined;
  try {
    // This package does not depend on the addon directly, so find it the way core-backend does.
    const addonPackage = require.resolve("@bentley/imodeljs-native/package.json", { paths: [path.dirname(require.resolve("@itwin/core-backend"))] });
    handler = path.join(path.dirname(addonPackage), `imodeljs-${process.platform}-${process.arch}`, "CrashpadHandler");
    try {
      fs.accessSync(handler, fs.constants.X_OK);
    } catch {
      fs.chmodSync(handler, fs.statSync(handler).mode | 0o111);
    }
    return true;
  } catch (error) {
    console.warn(`Native crash dumps are disabled: the addon's CrashpadHandler (${handler ?? "not found"}) could not be made executable.`, error);
    return false;
  }
}

/** A Node.js diagnostic report lists the environment of the process unless told not to. CI publishes these reports,
 * and the environment of the test backend holds the variables of the build agent and the callback token of the run.
 * @returns false if this version of Node.js cannot leave the environment out (before 22.13).
 */
function excludeEnvironmentFromNodeReports(): boolean {
  if (process.report === undefined || !("excludeEnv" in process.report))
    return false;

  process.report.excludeEnv = true;
  return true;
}

async function init() {
  loadEnv(path.join(__dirname, "..", "..", ".env"));
  RpcConfiguration.developmentMode = true;

  const iModelHost: IModelHostOptions = { implicitWriteEnforcement: "throw" };
  const iModelClient = new IModelsClient({ cloudStorage: new AzureClientStorage(new BlockBlobClientWrapperFactory()), api: { baseUrl: `https://${process.env.IMJS_URL_PREFIX ?? ""}api.bentley.com/imodels` } });
  iModelHost.hubAccess = new BackendIModelsAccess(iModelClient);
  iModelHost.cacheDir = process.env.VITEST_BACKEND_CACHE_DIR ?? path.join(__dirname, ".cache");

  // Opt-in, so CI can capture a dump when this backend dies in native code.
  const crashDir = process.env.ITWINJS_CORE_FULL_STACK_BACKEND_CRASH_DIR;
  if (crashDir) {
    // Neither the native addon nor Node creates the folder, and Node only writes its report into one that exists.
    fs.mkdirSync(crashDir, { recursive: true });
    if (ProcessDetector.isElectronAppBackend) {
      // IModelHost ignores crashReportingConfig for Electron backends, so use Electron's own reporter to write local
      // minidumps. It keeps its own crash database, so give it a folder of its own.
      const { app, crashReporter } = await import("electron");
      const electronCrashDir = path.join(crashDir, "electron");
      fs.mkdirSync(electronCrashDir, { recursive: true });
      app.setPath("crashDumps", electronCrashDir);
      crashReporter.start({ uploadToServer: false });
    } else {
      // The native addon starts its crash handler only when this variable is set, whatever crashReportingConfig says.
      // Once it is set, a handler that cannot be launched makes IModelHost.startup throw, so only set it when it can.
      if (makeCrashpadHandlerExecutable())
        process.env.IMODEL_ADDON_MINIDUMP_ENABLED ??= "1";

      // Only ask for Node.js reports when they can be written without the environment of the process.
      const enableNodeReport = excludeEnvironmentFromNodeReports();
      if (!enableNodeReport)
        console.warn(`Node.js diagnostic reports are disabled: Node.js ${process.versions.node} cannot exclude the environment from them.`);

      iModelHost.crashReportingConfig = { crashDir, enableCrashDumps: true, enableNodeReport };
    }
  }

  let shutdown: undefined | (() => Promise<void>);
  let testServer: TestServer | undefined;

  if (ProcessDetector.isElectronAppBackend) {
    electronAuth = new TestElectronMainAuthorization({
      clientId: process.env.IMJS_OIDC_ELECTRON_TEST_CLIENT_ID ?? "testClientId",
      redirectUris: process.env.IMJS_OIDC_ELECTRON_TEST_REDIRECT_URI !== undefined ? [process.env.IMJS_OIDC_ELECTRON_TEST_REDIRECT_URI] : ["testRedirectUri"],
      scopes: process.env.IMJS_OIDC_ELECTRON_TEST_SCOPES ?? "testScope",
    });
    exposeBackendCallbacks(electronAuth);
    await electronAuth.signInSilent();
    iModelHost.authorizationClient = electronAuth;
    await ElectronHost.startup({ electronHost: { rpcInterfaces }, iModelHost });
    await electronAuth.signInSilent();

    EditCommandAdmin.registerModule(testCommands);
    EditCommandAdmin.register(BasicManipulationCommand);
    EditCommandAdmin.register(testCommands.FullStackTestEditCommand);
    FullStackTestIpcHandler.register();
  } else {
    exposeBackendCallbacks();
    const rpcConfig = BentleyCloudRpcManager.initializeImpl({ info: { title: "full-stack-test", version: "v1.0" } }, rpcInterfaces);

    // create a basic express web server
    const port = backendPortFor(parseFrontendPort(process.env[frontendPortEnvVar], frontendPortEnvVar));
    testServer = new TestServer(rpcConfig.protocol, readBackendCallbackToken(process.env));
    const httpServer = await testServer.initialize(port);
    console.log(`Web backend for full-stack-tests listening on port ${port}`);

    await LocalhostIpcHost.startup({ iModelHost, localhostIpcHost: { noServer: true } });

    EditCommandAdmin.registerModule(testCommands);
    EditCommandAdmin.register(BasicManipulationCommand);
    EditCommandAdmin.register(testCommands.FullStackTestEditCommand);
    FullStackTestIpcHandler.register();
    shutdown = async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await IpcHost.shutdown();
    };
  }

  ECSchemaRpcImpl.register();

  IModelHost.snapshotFileNameResolver = new BackendTestAssetResolver(); // eslint-disable-line @typescript-eslint/no-deprecated
  if (shouldLogToConsole())
    Logger.initializeToConsole();
  else
    Logger.initialize();

  const backendId = process.env.VITEST_CORE_BACKEND_ID;
  if (testServer && backendId && process.send) {
    testServer.backendId = backendId;
    const ready: ChromeBackendReadyMessage = { type: "core-chrome-ready", backendId, pid: process.pid };
    process.send(ready);
  }
  return shutdown;
}

/** A FileNameResolver for resolving test iModel files from core/backend */
class BackendTestAssetResolver extends FileNameResolver { // eslint-disable-line @typescript-eslint/no-deprecated
  /** Resolve a base file name to a full path file name in the core/backend/lib/cjs/test/assets/ directory. */
  public override tryResolveFileName(inFileName: string): string {
    if (path.isAbsolute(inFileName)) {
      return inFileName;
    }
    return path.join(__dirname, "../../../../core/backend/lib/cjs/test/assets/", inFileName);
  }
  /** Resolve a key (for testing FileNameResolver) */
  public override tryResolveKey(fileKey: string): string | undefined {
    switch (fileKey) {
      case "test-key": return this.tryResolveFileName("test.bim");
      case "test2-key": return this.tryResolveFileName("test2.bim");
      default: return undefined;
    }
  }
}

module.exports = init();
