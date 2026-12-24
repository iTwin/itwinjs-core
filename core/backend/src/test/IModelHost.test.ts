/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { assert, expect } from "chai";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "path";
import * as sinon from "sinon";
import { DbQueryResponse, DbResponseKind, DbResponseStatus, EditTxnError, RpcRegistry } from "@itwin/core-common";
import { BriefcaseManager } from "../BriefcaseManager";
import { EditTxn } from "../EditTxn";
import { IModelJsFs } from "../IModelJsFs";
import { SnapshotDb, StandaloneDb } from "../IModelDb";
import { IModelHost, IModelHostOptions, KnownLocations } from "../IModelHost";
import { Schemas } from "../Schema";
import { KnownTestLocations } from "./KnownTestLocations";
import { AzureServerStorage } from "@itwin/object-storage-azure";
import type { ServerStorage } from "@itwin/object-storage-core";
import { TestUtils } from "./TestUtils";
import { IModelTestUtils } from "./IModelTestUtils";
import { DbResult, Logger, LogLevel } from "@itwin/core-bentley";
import { CloudSqlite } from "../CloudSqlite";
import { WorkspaceEditor } from "../workspace/WorkspaceEditor";
import { getReadOnlyCloudCache } from "../internal/CloudCache";
import { overrideSyncNativeLogLevels } from "../internal/NativePlatform";
import { _getHubAccess, _hubAccess, _nativeDb } from "../internal/Symbols";
import { ECDbTestHelper } from "./ecdb/ECDbTestHelper";

describe("IModelHost", () => {
  const opts = { cacheDir: TestUtils.getCacheDir() };
  beforeEach(async () => {
    await TestUtils.shutdownBackend();
  });

  afterEach(async () => {
    sinon.restore();
  });

  after(async () => {
    await TestUtils.startBackend();
  });

  it("valid default configuration", async () => {
    await IModelHost.startup(opts);

    // Valid registered implemented RPCs
    expect(RpcRegistry.instance.implementationClasses.size).to.equal(4);
    expect(RpcRegistry.instance.implementationClasses.get("IModelReadRpcInterface")).to.exist;
    expect(RpcRegistry.instance.implementationClasses.get("IModelTileRpcInterface")).to.exist;
    expect(RpcRegistry.instance.implementationClasses.get("SnapshotIModelRpcInterface")).to.exist;
    expect(RpcRegistry.instance.implementationClasses.get("DevToolsRpcInterface")).to.exist;

    expect(Schemas.getRegisteredSchema("BisCore")).to.exist;
    expect(Schemas.getRegisteredSchema("Generic")).to.exist;
    expect(Schemas.getRegisteredSchema("Functional")).to.exist;
    expect(EditTxn.implicitWriteEnforcement).to.equal("allow");
  });

  for (const [offset, code] of [[0, DbResult.BE_SQLITE_NOTADB], [100, DbResult.BE_SQLITE_CORRUPT]] as const) {
    it(`automatically recovers a corrupt application workspace cache (SQLite ${code})`, async () => {
      const cacheDir = mkdtempSync(path.join(tmpdir(), "workspace-cache-"));
      try {
        await IModelHost.startup({ cacheDir });
        const caches = path.join(IModelHost.profileDir, "CloudCaches");
        const db = path.join(caches, "Workspace", "blocksdb.bcv");
        await IModelHost.shutdown();
        const bytes = readFileSync(db);
        // Byte 0 starts the SQLite header; byte 100 is the first page type.
        bytes[offset] = 0;
        writeFileSync(db, bytes);
        const sibling = path.join(caches, "other");
        writeFileSync(sibling, "untouched");
        const warning = sinon.spy(Logger, "logWarning");
        await IModelHost.startup({ cacheDir });
        expect(warning.calledWith("CloudSqlite", sinon.match.string, sinon.match({ errorNumber: code }))).to.be.true;
        expect(readFileSync(sibling, "utf8")).to.equal("untouched");
        expect(CloudSqlite.CloudCaches.findCache("Workspace")).to.exist;
      } finally {
        await IModelHost.shutdown();
        IModelJsFs.removeSync(cacheDir);
      }
    });
  }

  it("does not remove a busy workspace cache", async () => {
    const remove = sinon.stub(IModelJsFs, "removeSync");
    sinon.stub(CloudSqlite.CloudCaches, "getCache").throws(Object.assign(new Error("busy"), { errorNumber: DbResult.BE_SQLITE_BUSY }));
    await expect(IModelHost.startup(opts)).to.be.rejectedWith("already in use");
    expect(remove.called).to.be.false;
  });

  it("does not delete a corrupt workspace editor cache", async () => {
    await IModelHost.startup(opts);
    const editor = WorkspaceEditor.construct();
    try {
      const remove = sinon.stub(IModelJsFs, "removeSync");
      const error = Object.assign(new Error("editor cache"), { errorNumber: DbResult.BE_SQLITE_CORRUPT });
      sinon.stub(CloudSqlite.CloudCaches, "getCache").throws(error);
      expect(() => editor.workspace.getCloudCache()).to.throw(error);
      expect(remove.called).to.be.false;
    } finally {
      editor.close();
    }
  });

  it("preserves local workspace databases inside a corrupt cloud cache", async () => {
    const cacheDir = mkdtempSync(path.join(tmpdir(), "workspace-cache-"));
    try {
      await IModelHost.startup({ cacheDir });
      const root = IModelHost.appWorkspace.getCloudCache().rootDir;
      await IModelHost.shutdown();
      const containerDir = path.join(root, "local");
      mkdirSync(containerDir);
      const localFile = path.join(containerDir, "model.itwin-workspace");
      writeFileSync(localFile, "local data");
      const db = path.join(root, "blocksdb.bcv");
      const bytes = readFileSync(db);
      bytes[100] = 0;
      writeFileSync(db, bytes);
      await expect(IModelHost.startup({ cacheDir, workspace: { containerDir } }))
        .to.be.rejectedWith("BE_SQLITE_CORRUPT");
      expect(readFileSync(localFile, "utf8")).to.equal("local data");
    } finally {
      await IModelHost.shutdown();
      IModelJsFs.removeSync(cacheDir);
    }
  });

  it("preserves a local directory that differs from the cache only in case", function () {
    const cacheDir = mkdtempSync(path.join(tmpdir(), "workspace-cache-"));
    try {
      const localDir = path.join(path.dirname(cacheDir), path.basename(cacheDir).toUpperCase());
      if (!IModelJsFs.existsSync(localDir))
        this.skip();

      const error = Object.assign(new Error("corrupt"), { errorNumber: DbResult.BE_SQLITE_CORRUPT });
      sinon.stub(CloudSqlite.CloudCaches, "getCache").throws(error);
      expect(() => getReadOnlyCloudCache({ cacheName: "Workspace", cacheDir }, localDir)).to.throw(error);
      expect(IModelJsFs.existsSync(localDir)).to.be.true;
    } finally {
      IModelJsFs.removeSync(cacheDir);
    }
  });

  it("retries without cleanup if the corrupt cache directory has disappeared", () => {
    const localDir = mkdtempSync(path.join(tmpdir(), "workspace-local-"));
    try {
      const cacheDir = path.join(localDir, "missing");
      const remove = sinon.spy(IModelJsFs, "removeSync");
      const open = sinon.stub(CloudSqlite.CloudCaches, "getCache");
      open.onFirstCall().throws(Object.assign(new Error("corrupt"), { errorNumber: DbResult.BE_SQLITE_CORRUPT }));
      open.onSecondCall().throws(new Error("retry"));
      expect(() => getReadOnlyCloudCache({ cacheName: "Workspace", cacheDir }, localDir)).to.throw("retry");
      expect(remove.called).to.be.false;
    } finally {
      IModelJsFs.removeSync(localDir);
    }
  });

  it("propagates a failed retry without deleting the cache again", async () => {
    await IModelHost.startup(opts);
    await IModelHost.shutdown();
    const remove = sinon.stub(IModelJsFs, "removeSync");
    const open = sinon.stub(CloudSqlite.CloudCaches, "getCache");
    open.onFirstCall().throws(Object.assign(new Error("first open"), { errorNumber: DbResult.BE_SQLITE_CORRUPT }));
    open.onSecondCall().throws(Object.assign(new Error("retry"), { errorNumber: DbResult.BE_SQLITE_NOTADB }));
    await expect(IModelHost.startup(opts)).to.be.rejectedWith("retry");
    expect(remove.calledOnce).to.be.true;
    expect(open.calledTwice).to.be.true;
  });

  it("should allow configuring explicit transaction behavior", async () => {
    await IModelHost.startup({ ...opts, implicitWriteEnforcement: "log" });
    expect(EditTxn.implicitWriteEnforcement).to.equal("log");
    expect(IModelHost.configuration?.implicitWriteEnforcement).to.equal("log");
  });

  for (const collectCloudSqliteStats of [undefined, false, true]) {
    it(`controls Cloud SQLite collection for all readers from host configuration (${collectCloudSqliteStats})`, async () => {
      await IModelHost.startup({ ...opts, collectCloudSqliteStats });
      using ecdb = ECDbTestHelper.createECDb(KnownTestLocations.outputDir, "host-query-stats.ecdb");
      const imodel = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
      try {
        for (const db of [imodel, ecdb]) {
          const execute = sinon.stub(db[_nativeDb], "concurrentQueryExecute").callsFake((request, callback) => {
            expect(request).to.have.property("collectCloudSqliteStats", collectCloudSqliteStats === true);
            const response: DbQueryResponse = {
              kind: DbResponseKind.ECSql, status: DbResponseStatus.Done, data: [[1]], rowCount: 1, meta: [],
              stats: {
                cpuTime: 1000, totalTime: 1, prepareTime: 0, timeLimit: 0, memLimit: 0, memUsed: 0,
                ...(collectCloudSqliteStats ? {
                  cloudSqliteTimingState: "measured", downloadTime: 0, executionTime: 1, downloadBlocks: 0, downloadBytes: 0,
                } : {}),
              },
            };
            callback(response);
          });
          // A legacy or untyped caller cannot override host policy.
          const legacyOptions = { collectCloudSqliteStats: collectCloudSqliteStats !== true, limit: { count: 1 } };
          for (const options of [undefined, legacyOptions]) {
            const reader = db.createQueryReader("SELECT 1", undefined, options);
            expect(await reader.toArray()).to.deep.equal([[1]]);
            expect(reader.stats.backendDownloadTime).to.equal(collectCloudSqliteStats ? 0 : undefined);
            expect(reader.stats.backendExecutionTime).to.equal(collectCloudSqliteStats ? 1 : undefined);
            expect(reader.stats.backendDownloadBlocks).to.equal(collectCloudSqliteStats ? 0 : undefined);
            expect(reader.stats.backendDownloadBytes).to.equal(collectCloudSqliteStats ? 0 : undefined);
          }
          expect(execute.callCount).to.equal(2);
        }
      } finally {
        imodel.close();
      }
    });
  }

  it("should properly cleanup beforeExit event listeners on shutdown", async () => {
    const beforeCount = process.listenerCount("beforeExit");
    for (let i = 0; i <= 15; i++) {
      await IModelHost.startup();
      await IModelHost.shutdown();

    }
    const afterCount = process.listenerCount("beforeExit");
    expect(beforeCount).to.be.equal(afterCount);
  });

  it("should call logger sync function", async () => {
    let nSyncCalls = 0;
    overrideSyncNativeLogLevels(() => ++nSyncCalls);
    await IModelHost.startup(opts);
    expect(nSyncCalls).to.equal(0);
    Logger.setLevel("test-cat", LogLevel.Warning);
    expect(nSyncCalls).to.equal(1);
    overrideSyncNativeLogLevels(undefined);
  });

  it("should raise onAfterStartup events", async () => {
    const eventHandler = sinon.spy();
    IModelHost.onAfterStartup.addOnce(eventHandler);
    await IModelHost.startup(opts);
    expect(eventHandler.calledOnce).to.be.true;
  });

  it("should raise onBeforeShutdown events", async () => {
    await TestUtils.startBackend();
    const eventHandler = sinon.spy();
    IModelHost.onBeforeShutdown.addOnce(eventHandler);
    const filename = IModelTestUtils.resolveAssetFile("GetSetAutoHandledStructProperties.bim");

    const workspaceClose = sinon.spy((IModelHost.appWorkspace as any), "close");
    const saveSettings = IModelHost.appWorkspace.settings as any;
    const settingClose = sinon.spy(saveSettings, "close");
    expect(workspaceClose.callCount).eq(0);
    expect(settingClose.callCount).eq(0);
    expect(saveSettings._remove).to.not.be.undefined;

    // shutdown should close any opened iModels. Make sure that happens
    const imodel1 = SnapshotDb.openFile(filename, { key: "imodel1" });
    const imodel2 = SnapshotDb.openFile(filename, { key: "imodel2" });
    const imodel3 = SnapshotDb.openFile(filename, { key: "imodel3" });
    const imodel4 = SnapshotDb.openFile(filename, { key: "imodel4" });
    assert.notEqual(imodel1, imodel2);
    assert.notEqual(imodel2, imodel3);
    expect(imodel1.isOpen).to.be.true;
    expect(imodel2.isOpen).to.be.true;
    expect(imodel3.isOpen).to.be.true;
    imodel4.close(); // make sure it gets removed so we don't try to close it again on shutdown
    await TestUtils.shutdownBackend();
    expect(eventHandler.calledOnce).to.be.true;
    assert.isFalse(imodel1.isOpen, "shutdown should close iModel1");
    assert.isFalse(imodel2.isOpen, "shutdown should close iModel2");
    assert.isFalse(imodel3.isOpen, "shutdown should close iModel3");
    expect(workspaceClose.callCount).eq(1);
    expect(settingClose.callCount).eq(1);
    expect(saveSettings._remove).to.be.undefined;
  });

  it("should auto-shutdown on process beforeExit event", async () => {
    await TestUtils.startBackend();
    expect(IModelHost.isValid).to.be.true;
    const eventHandler = sinon.spy();
    IModelHost.onBeforeShutdown.addOnce(eventHandler);
    process.emit("beforeExit", 0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(eventHandler.calledOnce).to.be.true;
    expect(IModelHost.isValid).to.be.false;
  });

  it("should set the briefcase cache directory to expected locations", async () => {
    const config: IModelHostOptions = {};
    const cacheSubDir = "imodels";

    // Test cache default location
    await IModelHost.shutdown();
    await IModelHost.startup(config);
    let expectedDir = path.join(IModelHost.cacheDir, cacheSubDir);
    assert.strictEqual(expectedDir, BriefcaseManager.cacheDir);

    // Test custom cache location
    await IModelHost.shutdown();
    config.cacheDir = KnownLocations.tmpdir;
    await IModelHost.startup(config);
    expectedDir = path.join(KnownLocations.tmpdir, cacheSubDir);
    assert.strictEqual(expectedDir, BriefcaseManager.cacheDir);
  });

  it("should set Azure cloud storage provider for tile cache given credentials", async () => {
    const config: IModelHostOptions = {};
    config.tileCacheAzureCredentials = {
      account: "testAccount",
      accessKey: "testAccessKey",
    };

    await IModelHost.startup(config);

    assert.isDefined(IModelHost.tileStorage);
    assert.isDefined(IModelHost.tileStorage!.storage);
    assert.instanceOf(IModelHost.tileStorage!.storage, AzureServerStorage);
    assert.equal((IModelHost.tileStorage?.storage as any)._config.baseUrl, `https://${config.tileCacheAzureCredentials.account}.blob.core.windows.net`)
  });

  it("should set Azure cloud storage provider for tile cache with custom baseUrl", async () => {
    const config: IModelHostOptions = {};
    config.tileCacheAzureCredentials = {
      account: "testAccount",
      accessKey: "testAccessKey",
      baseUrl: "https://custom.blob.core.windows.net",
    };

    await IModelHost.startup(config);

    assert.isDefined(IModelHost.tileStorage);
    assert.isDefined(IModelHost.tileStorage!.storage);
    assert.instanceOf(IModelHost.tileStorage!.storage, AzureServerStorage);
    assert.equal((IModelHost.tileStorage?.storage as any)._config.baseUrl, config.tileCacheAzureCredentials.baseUrl)
  });

  it("should set custom cloud storage provider for tile cache", async () => {
    const config: IModelHostOptions = {};
    config.tileCacheStorage = {} as ServerStorage;

    await IModelHost.startup(config);

    assert.isDefined(IModelHost.tileStorage);
    assert.equal(IModelHost.tileStorage!.storage, config.tileCacheStorage);
  });

  it("should throw if both tileCacheStorage and tileCacheAzureCredentials are set", async () => {
    const config: IModelHostOptions = {};
    config.tileCacheAzureCredentials = {
      account: "testAccount",
      accessKey: "testAccessKey",
    };
    config.tileCacheStorage = {} as ServerStorage;

    await expect(IModelHost.startup(config)).to.be.rejectedWith("Cannot use both Azure and custom cloud storage providers for tile cache.");
  });

  it("should use local cache if cloud storage provider for tile cache is not set", async () => {
    await IModelHost.startup(opts);

    assert.isUndefined(IModelHost.tileStorage);
  });

  it("should cleanup tileStorage on shutdown", async () => {
    const config: IModelHostOptions = {};
    config.tileCacheStorage = {} as ServerStorage;

    await IModelHost.startup(config);

    assert.equal(IModelHost.tileStorage?.storage, config.tileCacheStorage);

    await IModelHost.shutdown();

    assert.isUndefined(IModelHost.tileStorage);
  });

  it("should throw if hubAccess is undefined and getter is called", async () => {
    await IModelHost.startup(opts);
    expect(IModelHost[_getHubAccess]()).undefined;
    expect(() => IModelHost[_hubAccess]).throws();
  });

  it("computeSchemaChecksum", () => {
    const assetsDir = path.join(KnownTestLocations.assetsDir, "ECSchemaOps");
    const schemaXmlPath = path.join(assetsDir, "SchemaA.ecschema.xml");
    let referencePaths = [assetsDir];
    let sha1 = IModelHost.computeSchemaChecksum({ schemaXmlPath, referencePaths });
    expect(sha1).equal("3ac6578060902aa0b8426b61d62045fdf7fa0b2b");

    expect(() => IModelHost.computeSchemaChecksum({ schemaXmlPath, referencePaths, exactMatch: true })).throws("Failed to read schema SchemaA.ecschema");

    referencePaths = [path.join(assetsDir, "exact-match")];
    sha1 = IModelHost.computeSchemaChecksum({ schemaXmlPath, referencePaths, exactMatch: true });
    expect(sha1).equal("2a618664fbba1df7c05f27d7c0e8f58de250003b");
  });

  it("should log implicit transaction writes when configured to log", async () => {
    await IModelHost.startup({ ...opts, implicitWriteEnforcement: "log" });
    const logError = sinon.spy(Logger, "logError");
    const fileName = IModelTestUtils.prepareOutputFile("IModelHost", "implicitWriteLog.bim");
    const db = StandaloneDb.createEmpty(fileName, {
      rootSubject: { name: "implicitWriteLog" },
      enableTransactions: true,
    });

    try {
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      db.saveFileProperty({ name: "log-mode", namespace: "IModelHostTest" }, "value");
      expect(db.queryFilePropertyString({ name: "log-mode", namespace: "IModelHostTest" })).to.equal("value");
      expect(logError.calledOnce).to.be.true;
      expect(logError.firstCall.args[0]).to.equal("core-backend.IModelDb");
      expect(EditTxnError.isError(logError.firstCall.args[1], "implicit-txn-write-disallowed")).to.be.true;
    } finally {
      if (db.isOpen)
        db.close();

      IModelJsFs.removeSync(fileName);
    }
  });

  it("should reject implicit transaction writes when configured to enforce", async () => {
    await IModelHost.startup({ ...opts, implicitWriteEnforcement: "throw" });
    const fileName = IModelTestUtils.prepareOutputFile("IModelHost", "implicitWriteEnforce.bim");
    const db = StandaloneDb.createEmpty(fileName, {
      rootSubject: { name: "implicitWriteEnforce" },
      enableTransactions: true,
    });

    try {
      expect(() => {
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        db.saveFileProperty({ name: "enforce-mode", namespace: "IModelHostTest" }, "value");
      }).to.throw().that.satisfies((error: unknown) => EditTxnError.isError(error, "implicit-txn-write-disallowed"));

      const txn = new EditTxn(db, "explicit test");
      txn.start();
      txn.saveFileProperty({ name: "explicit", namespace: "IModelHostTest" }, "value");
      txn.end();

      expect(db.queryFilePropertyString({ name: "explicit", namespace: "IModelHostTest" })).to.equal("value");
    } finally {
      if (db.isOpen)
        db.close();

      IModelJsFs.removeSync(fileName);
    }
  });
});
