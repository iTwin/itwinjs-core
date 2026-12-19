/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect, use as useFromChai } from "chai";
import { randomBytes } from "node:crypto";
import * as chaiAsPromised from "chai-as-promised";
import { existsSync, removeSync } from "fs-extra";
import { join } from "path";
import * as sinon from "sinon";
import { BlobContainer, BriefcaseDb, CloudSqlite, IModelHost, IModelJsFs, KnownLocations, PropertyStore, SnapshotDb, SQLiteDb, Subject } from "@itwin/core-backend";
import { KnownTestLocations, withEditTxn } from "@itwin/core-backend/lib/cjs/test";
import { assert, BeDuration, DbResult, Guid, GuidString, Logger, LoggingMetaData, LogLevel, OpenMode, StopWatch } from "@itwin/core-bentley";
import { AzuriteTest } from "./AzuriteTest";

import "./StartupShutdown"; // calls startup/shutdown IModelHost before/after all tests
import { CloudSqliteError, IModel } from "@itwin/core-common";

// spell:ignore localstore itwindb

useFromChai(chaiAsPromised);

/**
 * Waits until `check` doesn't throw or a timeout happens. In case the `check` succeeds before the timeout,
 * it's result is returned. In case of a timeout, the last error, thrown by calling `check`, is re-thrown.
 */
async function waitFor<T>(check: () => Promise<T> | T, timeout: number = 5000): Promise<T> {
  const timer = new StopWatch(undefined, true);
  let lastError: unknown;
  do {
    try {
      const res = check();
      return res instanceof Promise ? await res : res;
    } catch (e) {
      lastError = e;
      await BeDuration.wait(2);
    }
  } while (timer.current.milliseconds < timeout);
  throw lastError;
}

describe("CloudSqlite", () => {
  const azSqlite = AzuriteTest.Sqlite;
  let caches: CloudSqlite.CloudCache[];
  let testContainers: AzuriteTest.Sqlite.TestContainer[];
  let testBimGuid: GuidString;
  let testBimFileName: string;
  const user1 = "CloudSqlite test1";
  const user2 = "CloudSqlite test2";

  before(async () => {
    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
    AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

    testContainers = await azSqlite.createContainers([
      { containerId: "test1", logId: "logId-1" },
      { containerId: "test2" },
      { containerId: "test3", logId: "logId-3", isPublic: true },
    ]);
    caches = azSqlite.makeCaches(["cache1", "cache2"]);
    azSqlite.initializeContainers(testContainers);

    expect(caches[0].isDaemon).false;

    testBimFileName = join(KnownTestLocations.assetsDir, "test.bim");
    const imodel = SnapshotDb.openFile(testBimFileName);
    testBimGuid = imodel.iModelId;
    imodel.close();

    const tempDbFile = join(KnownLocations.tmpdir, "TestWorkspaces", "testWs.db");
    if (existsSync(tempDbFile))
      removeSync(tempDbFile);

    PropertyStore.PropertyDb.createNewDb(tempDbFile);

    await azSqlite.uploadFile(testContainers[0], caches[0], "c0-db1:0", tempDbFile);
    await azSqlite.uploadFile(testContainers[0], caches[0], "testBim", testBimFileName);
    await azSqlite.uploadFile(testContainers[1], caches[0], "c1-db1:2.1", tempDbFile);
    await azSqlite.uploadFile(testContainers[1], caches[0], "testBim", testBimFileName);
    await azSqlite.uploadFile(testContainers[2], caches[0], "c2-db1", tempDbFile);
    await azSqlite.uploadFile(testContainers[2], caches[0], "testBim", testBimFileName);
  });
  after(async () => {
    IModelHost.authorizationClient = undefined;
  });

  it("should query bcvHttpLog", async () => {
    const c1Props = { containerId: testContainers[0].containerId, baseUri: AzuriteTest.baseUri, userToken: "" };
    let metadata = await AzuriteTest.service.queryMetadata(c1Props);
    let json = metadata.json!;

    expect(json.blockSize).equal("64K");
    await AzuriteTest.service.updateJson(c1Props, { blockSize: "128K", newProp: true });
    metadata = await AzuriteTest.service.queryMetadata(c1Props);
    json = metadata.json!;
    expect(json.blockSize).equal("128K");
    expect(json.newProp).equal(true);
    expect(metadata.containerType).equal("cloud-sqlite");

    testContainers[0].connect(caches[1]);

    let rows = testContainers[0].queryHttpLog();
    expect(rows.length).to.equal(2); // manifest and bcv_kv GETs.

    // endTime to exclude these first 2 entries in later queries.
    await BeDuration.wait(10);
    const endTime = new Date().toISOString();

    rows = testContainers[0].queryHttpLog({ startFromId: 2 });
    expect(rows.length).to.equal(1);
    expect(rows[0].id).to.equal(2);

    await CloudSqlite.withWriteLock({ user: "test", container: testContainers[0] }, async () => {
      await CloudSqlite.uploadDb(testContainers[0], { localFileName: testBimFileName, dbName: "newDbName" });
    });

    // 6 entries added by uploading db.
    // 2 entries from before. Expect 6 total entries because we're filtering by endTime from before.
    rows = testContainers[0].queryHttpLog({ finishedAtOrAfterTime: endTime, startFromId: 1 });
    expect(rows.length).to.equal(6);
    expect(rows.find((value) => {
      return value.id === 1 || value.id === 2;
    })).to.equal(undefined);

    rows = testContainers[0].queryHttpLog({ finishedAtOrAfterTime: endTime });
    expect(rows.length).to.equal(6);
    expect(rows.find((value) => {
      return value.id === 1 || value.id === 2;
    })).to.equal(undefined);

    rows = testContainers[0].queryHttpLog({ finishedAtOrAfterTime: endTime, startFromId: 1, showOnlyFinished: true });
    expect(rows.length).to.equal(6);
    expect(rows.find((value) => {
      return value.id === 1 || value.id === 2;
    })).to.equal(undefined);

    rows = testContainers[0].queryHttpLog({ showOnlyFinished: true });
    expect(rows.length).to.equal(8);

    rows = testContainers[0].queryHttpLog({ startFromId: 4, showOnlyFinished: true });
    expect(rows.length).to.equal(5);

    // Clean up.
    await CloudSqlite.withWriteLock({ user: "test", container: testContainers[0] }, async () => {
      await testContainers[0].deleteDatabase("newDbName");
    });

    testContainers[0].disconnect({ detach: true });

  });

  it("should pass cloudSqliteLogId through container to database", async () => {
    testContainers[0].connect(caches[1]);
    let db = SnapshotDb.openFile("testBim", { container: testContainers[0] });
    db.withPreparedSqliteStatement("PRAGMA bcv_client", (stmt) => {
      stmt.step();
      // cloudsqlitelogid of "logId-1" passed to testContainers[0] so expect logId-1
      expect(stmt.getValueString(0)).equal("logId-1");
    });
    db.close();
    testContainers[0].disconnect({ detach: true });

    testContainers[1].connect(caches[1]);
    db = SnapshotDb.openFile("testBim", { container: testContainers[1] });
    db.withPreparedSqliteStatement("PRAGMA bcv_client", (stmt) => {
      stmt.step();
      // no cloudsqlitelogid provided to this container so undefined and expect the default of empty string
      expect(stmt.getValueString(0)).equal("");
    });
    db.close();
    testContainers[1].disconnect({ detach: true });

    const containerId = Guid.createValue();
    const container = (await azSqlite.createContainers([{ containerId, logId: "" }]))[0];
    azSqlite.initializeContainers([container]);
    await azSqlite.uploadFile(container, caches[1], "testBim", testBimFileName);
    container.connect(caches[1]);
    db = SnapshotDb.openFile("testBim", { container });
    db.withPreparedSqliteStatement("PRAGMA bcv_client", (stmt) => {
      // empty string provided to container for cloudsqlitelogid so expect empty string
      expect(stmt.getValueString(0)).equal("");
    });
    db.close();
    container.disconnect({ detach: true });
  });

  it("reports cold-cache download stats and warm-cache zeros through createQueryReader", async () => {
    const id = Guid.createValue();
    const container = (await azSqlite.createContainers([{ containerId: id }]))[0];
    const cache = azSqlite.makeCache(`query-stats-${id}`);
    const cacheDir = cache.rootDir;
    const localFile = join(KnownLocations.tmpdir, `query-stats-${id}.bim`);
    const sql = "SELECT ECInstanceId, Description FROM bis.Subject WHERE Description <> '' ORDER BY ECInstanceId";
    let db: SnapshotDb | undefined;
    const originalConfig = IModelHost.configuration;
    const hostConfig = sinon.stub(IModelHost, "configuration").value({ ...originalConfig, collectCloudSqliteStats: true });
    try {
      const source = SnapshotDb.createEmpty(localFile, { rootSubject: { name: "Query statistics" } });
      let expectedRows: unknown[];
      try {
        // Overflow pages keep the query data separate from metadata read while
        // opening the iModel. Random content also prevents block deduplication.
        withEditTxn(source, (txn) => {
          for (let i = 0; i < 48; ++i)
            Subject.insert(txn, IModel.rootSubjectId, `Subject ${i}`, randomBytes(32 * 1024).toString("hex"));
        });
        expectedRows = await source.createQueryReader(sql).toArray();
        expect(expectedRows).to.have.lengthOf(48);
      } finally {
        source.close();
      }

      azSqlite.initializeContainers([container]);
      await azSqlite.uploadFile(container, caches[0], "query-stats", localFile);
      // Uploads use a different cache so none of their blocks warm the reader.
      container.connect(cache);
      expect(cache.isDaemon).to.equal(false);
      db = SnapshotDb.openFile("query-stats", { container });
      const before = container.queryDatabase("query-stats")!;
      expect(before.localBlocks).to.be.lessThan(before.totalBlocks);

      const cold = db.createQueryReader(sql);
      expect(await cold.toArray()).to.deep.equal(expectedRows);
      expect(cold.stats.backendDownloadTime).to.be.a("number").and.greaterThan(0);
      expect(cold.stats.backendExecutionTime).to.be.a("number").and.at.least(0);
      expect(cold.stats.backendDownloadBlocks).to.be.a("number").and.greaterThan(0);
      // Uploads pad every block to the container block size.
      expect(cold.stats.backendDownloadBytes).to.equal(cold.stats.backendDownloadBlocks! * container.blockSize);
      expect(container.queryDatabase("query-stats")!.localBlocks).to.be.greaterThan(before.localBlocks);

      const warm = db.createQueryReader(sql);
      expect(await warm.toArray()).to.deep.equal(expectedRows);
      expect(warm.stats.backendDownloadTime).to.equal(0);
      expect(warm.stats.backendExecutionTime).to.be.a("number").and.at.least(0);
      expect(warm.stats.backendDownloadBlocks).to.equal(0);
      expect(warm.stats.backendDownloadBytes).to.equal(0);

      for (const collectCloudSqliteStats of [undefined, false]) {
        hostConfig.value({ ...originalConfig, collectCloudSqliteStats });
        const unmeasured = db.createQueryReader(sql);
        expect(await unmeasured.toArray()).to.deep.equal(expectedRows);
        expect(unmeasured.stats).not.to.have.property("backendDownloadTime");
        expect(unmeasured.stats).not.to.have.property("backendExecutionTime");
        expect(unmeasured.stats).not.to.have.property("backendDownloadBlocks");
        expect(unmeasured.stats).not.to.have.property("backendDownloadBytes");
      }
    } finally {
      hostConfig.restore();
      db?.close();
      if (container.isConnected)
        container.disconnect({ detach: true });
      cache.destroy();
      removeSync(cacheDir);
      removeSync(localFile);
      await AzuriteTest.createAzClient(id).delete();
    }
  });

  it("includes cold schema-source downloads in query statistics", async () => {
    const id = Guid.createValue();
    const container = (await azSqlite.createContainers([{ containerId: id }]))[0];
    const cache = azSqlite.makeCache(`schema-stats-${id}`);
    const cacheDir = cache.rootDir;
    const localFile = join(KnownLocations.tmpdir, `schema-stats-${id}.bim`);
    const sql = "SELECT ECInstanceId FROM qss.ColdElement WHERE ECInstanceId = 0";
    let db: SnapshotDb | undefined;
    const hostConfig = sinon.stub(IModelHost, "configuration").value({ ...IModelHost.configuration, collectCloudSqliteStats: true });
    try {
      const source = SnapshotDb.createEmpty(localFile, { rootSubject: { name: "Schema statistics" } });
      try {
        // Large descriptions require uncached overflow pages when preparation
        // lazily loads this class, even though the query returns no elements.
        const properties = Array.from({ length: 32 }, (_, i) =>
          `<ECProperty propertyName="Property${i}" typeName="string" description="${randomBytes(16 * 1024).toString("hex")}" />`,
        ).join("");
        await source.importSchemaStrings([`
          <ECSchema schemaName="QuerySchemaStats" alias="qss" version="01.00.00" xmlns="http://www.bentley.com/schemas/Bentley.ECXML.3.2">
            <ECSchemaReference name="BisCore" version="01.00.00" alias="bis"/>
            <ECEntityClass typeName="ColdElement">
              <BaseClass>bis:PhysicalElement</BaseClass>
              ${properties}
            </ECEntityClass>
          </ECSchema>`,
        ]);
      } finally {
        source.close();
      }

      azSqlite.initializeContainers([container]);
      await azSqlite.uploadFile(container, caches[0], "schema-stats", localFile);
      container.connect(cache);
      db = SnapshotDb.openFile("schema-stats", { container });
      // Initialize the workers and shared schema connection without loading
      // the custom class, so connection initialization is outside the check.
      expect(await db.createQueryReader("SELECT 1").toArray()).to.deep.equal([[1]]);
      const before = container.queryDatabase("schema-stats")!;
      expect(before.localBlocks).to.be.lessThan(before.totalBlocks);

      const cold = db.createQueryReader(sql);
      expect(await cold.toArray()).to.deep.equal([]);
      const downloaded = container.queryDatabase("schema-stats")!.localBlocks - before.localBlocks;
      expect(downloaded).to.be.greaterThan(0);
      expect(cold.stats.backendDownloadTime).to.be.a("number").and.greaterThan(0);
      expect(cold.stats.backendExecutionTime).to.be.a("number").and.at.least(0);
      expect(cold.stats.backendDownloadBlocks).to.be.a("number").and.at.least(downloaded);
      expect(cold.stats.backendDownloadBytes).to.equal(cold.stats.backendDownloadBlocks! * container.blockSize);

      const warm = db.createQueryReader(sql);
      expect(await warm.toArray()).to.deep.equal([]);
      expect(warm.stats.backendDownloadTime).to.equal(0);
      expect(warm.stats.backendDownloadBlocks).to.equal(0);
    } finally {
      hostConfig.restore();
      db?.close();
      if (container.isConnected)
        container.disconnect({ detach: true });
      cache.destroy();
      removeSync(cacheDir);
      removeSync(localFile);
      await AzuriteTest.createAzClient(id).delete();
    }
  });

  it("reports measured warm-cache query timings through createQueryReader", async () => {
    const container = testContainers[0];
    container.connect(caches[1]);
    const db = SnapshotDb.openFile("testBim", { container });
    const sql = "SELECT ECInstanceId FROM bis.Element";
    const originalConfig = IModelHost.configuration;
    const hostConfig = sinon.stub(IModelHost, "configuration").value({ ...originalConfig, collectCloudSqliteStats: true });
    try {
      const expectedRows = await db.createQueryReader(sql).toArray();

      const asyncReader = db.createQueryReader(sql);
      expect(await asyncReader.toArray()).to.deep.equal(expectedRows);
      expect(asyncReader.stats.backendDownloadTime).to.equal(0);
      expect(asyncReader.stats.backendExecutionTime).to.be.a("number").and.at.least(0);
      expect(asyncReader.stats.backendDownloadBlocks).to.equal(0);
      expect(asyncReader.stats.backendDownloadBytes).to.equal(0);

      hostConfig.value({ ...originalConfig, collectCloudSqliteStats: false });
      const disabled = db.createQueryReader(sql);
      await disabled.toArray();
      expect(disabled.stats).not.to.have.property("backendDownloadTime");
      expect(disabled.stats).not.to.have.property("backendExecutionTime");
      expect(disabled.stats).not.to.have.property("backendDownloadBlocks");
      expect(disabled.stats).not.to.have.property("backendDownloadBytes");
    } finally {
      hostConfig.restore();
      db.close();
      container.disconnect({ detach: true });
    }
  });

  it("writeLockExpires getter", async () => {
    const container = testContainers[0];
    container.connect(caches[1]);
    let writeLockExpiryTimeNoWriteLock = container.writeLockExpires; // Should be empty string when no write lock.
    expect(writeLockExpiryTimeNoWriteLock).to.equal("");
    await CloudSqlite.withWriteLock({ user: "testuser", container }, async () => {
      const firstWriteLockExpiryTime = Date.parse(container.writeLockExpires);
      await BeDuration.wait(500); // sleep 500ms so we get a new write lock expiry time.
      await CloudSqlite.withWriteLock({ user: "testuser", container }, async () => {
        const secondWriteLockExpiryTime = Date.parse(container.writeLockExpires);
        expect(secondWriteLockExpiryTime).to.be.greaterThanOrEqual(firstWriteLockExpiryTime);
        // subtract 30 minutes and make sure its less than the first write lock expiry time.
        // This tests that the secondWriteLockExpiryTime is a 'refresh' of the default expiry time of 1 hour.
        // and not extending the expiry time already present by another hour.
        // If it were extending the default expiry time of 1 hour, then second writelockexpirytime would be over 1 hour in the future
        // and the below assert would fail.
        expect(secondWriteLockExpiryTime - (30 * 60 * 1000)).to.be.lessThan(firstWriteLockExpiryTime);
      });
    });
    writeLockExpiryTimeNoWriteLock = container.writeLockExpires; // Should be empty string when no write lock.
    expect(writeLockExpiryTimeNoWriteLock).to.equal("");
    container.disconnect({ detach: true });
  });

  it("retains write lock ownership when error cleanup fails", async () => {
    const container = testContainers[0];
    container.connect(caches[1]);
    const abandonChanges = sinon.stub(container, "abandonChanges").throws(new Error("simulated cleanup failure"));
    try {
      await expect(CloudSqlite.withWriteLock({ user: user1, container }, async () => {
        throw new Error("original operation error");
      })).eventually.rejectedWith("original operation error");

      expect(container.hasWriteLock).to.be.true;
      expect(CloudSqlite.getWriteLockHeldBy(container)).to.equal(user1);
    } finally {
      abandonChanges.restore();
      CloudSqlite.releaseWriteLock(container);
      container.disconnect({ detach: true });
    }
  });

  it("LogLevel.Trace should set LogMask to ALL", async () => {
    const testContainer0 = testContainers[0];
    const shouldLogToConsole = process.env.ITWINJS_BACKEND_INTEGRATION_TEST_LOG_TO_CONSOLE === "1";

    const logConsole = (level: string) => (category: string, message: string, metaData: LoggingMetaData) =>
      shouldLogToConsole && console.log(`${level} | ${category} | ${message} ${Logger.stringifyMetaData(metaData)}`); // eslint-disable-line no-console
    const logTrace = sinon.spy(logConsole("Trace"));
    const logInfo = sinon.spy(logConsole("Info"));
    Logger.initialize(undefined, undefined, logInfo, logTrace);

    const executeWithWriteLock = async (cacheName: string, fileName: string) => {
      const testCache = azSqlite.makeCaches([cacheName])[0];
      testContainer0.connect(testCache);
      await CloudSqlite.withWriteLock({ user: user1, container: testContainer0 }, async () => {
        await testContainer0.copyDatabase("testBim", fileName);
        const db = await BriefcaseDb.open({ fileName, container: testContainer0 });
        withEditTxn(db, (txn) => txn.saveFileProperty({ name: "logMask", namespace: "logMaskTest", id: 1, subId: 1 }, "this is a test"));
        db.close();
        await testContainer0.deleteDatabase(fileName);
      });
      testContainer0.disconnect();
    };
    // LogLevel.Trace should set logMask to ALL, including dirty block
    Logger.setLevel("CloudSqlite", LogLevel.Trace);
    await executeWithWriteLock("testCache1", "copyTestBim1");
    // Check that Trace and Info messages were logged
    sinon.assert.called(logTrace);
    sinon.assert.called(logInfo);
    // Check for a dirty block log message
    let dirtyBlockLogMsg = logInfo.getCalls().some((call) => call.args[1].includes("is now dirty block"));
    expect(dirtyBlockLogMsg).to.be.true;
    // resetHistory is sometimes occurring before all of the logs make it to logTrace and logInfo causing our assert.notCalled to fail.
    // Looking at the analytics for our pipeline, all the failures are due to the below two log messages. Wait for them to show up before we reset history.
    const assertFoundMessage = (message: string) => {
      const found = logInfo.getCalls().some((call) => call.args[1].includes(message));
      if (!found)
        throw new Error(`Expected ${message} to be found in logInfo calls.`);
    };
    await waitFor(() => assertFoundMessage("enters DELETE state"));
    await waitFor(() => assertFoundMessage("leaves DELETE state"));
    logTrace.resetHistory();
    logInfo.resetHistory();

    // LogLevel.Info uses the default log
    Logger.setLevel("CloudSqlite", LogLevel.Info);
    await executeWithWriteLock("testCache2", "copyTestBim2");
    sinon.assert.notCalled(logTrace);
    sinon.assert.notCalled(logInfo);
    // Check for a dirty block log message(expect nothing)
    dirtyBlockLogMsg = logInfo.getCalls().some((call) => call.args[1].includes("is now dirty block"));
    expect(dirtyBlockLogMsg).to.be.false;
    // clean up
    logTrace.resetHistory();
    logInfo.resetHistory();
    Logger.initialize();
  });

  it("should query bcv stat table", async () => {
    const cache = azSqlite.makeCache("bcv-stat-cache");
    const container = testContainers[0];
    container.connect(cache);

    const checkOptionalReturnValues = (bcvStats: CloudSqlite.BcvStats, expectDefined: boolean) => {
      if (expectDefined) {
        expect(bcvStats.activeClients).to.not.be.undefined;
        expect(bcvStats.attachedContainers).to.not.be.undefined;
        expect(bcvStats.ongoingPrefetches).to.not.be.undefined;
        expect(bcvStats.totalClients).to.not.be.undefined;
      } else {
        expect(bcvStats.activeClients).to.be.undefined;
        expect(bcvStats.attachedContainers).to.be.undefined;
        expect(bcvStats.ongoingPrefetches).to.be.undefined;
        expect(bcvStats.totalClients).to.be.undefined;
      }
    };
    let stats = container.queryBcvStats();
    checkOptionalReturnValues(stats, false);
    stats = container.queryBcvStats({ addClientInformation: false });
    checkOptionalReturnValues(stats, false);
    expect(cache.isDaemon).to.be.false;
    // daemonless is always 0 locked blocks.
    expect(parseInt(stats.lockedCacheslots, 16)).to.equal(0);
    // we haven't opened any databases yet, so have 0 entries in the cache.
    expect(parseInt(stats.populatedCacheslots, 16)).to.equal(0);
    // 10 gb in bytes, current cache size defined by this test suite.
    const tenGb = 10 * (1024 * 1024 * 1024);
    // 64 kb, current block size defined by this test suite.
    const blockSize = 64 * 1024;
    // totalCacheslots is the number of entries allowed in the cachefile.
    expect(parseInt(stats.totalCacheslots, 16)).to.equal(tenGb / blockSize);

    // memoryUsed is the amount of memory used by sqlite.
    expect(stats.memoryUsed).to.not.be.undefined;
    assert(stats.memoryUsed !== undefined);
    // memoryHighwater is the high water amount for sqlite memory usage.
    expect(stats.memoryHighwater).to.not.be.undefined;
    assert(stats.memoryHighwater !== undefined);
    expect(parseInt(stats.memoryHighwater, 16)).to.be.greaterThanOrEqual(parseInt(stats.memoryUsed, 16));
    // memoryManifest is the amount of memory used for the manifests for each attached container.
    expect(stats.memoryManifest).to.not.be.undefined;
    assert(stats.memoryManifest !== undefined);
    expect(parseInt(stats.memoryManifest, 16)).to.be.greaterThan(0);

    expect(stats.onDemandBlocksDownloaded).to.not.be.undefined;
    expect(stats.onDemandBytesDownloaded).to.not.be.undefined;
    expect(stats.onDemandDownloadTimeMs).to.not.be.undefined;
    assert(stats.onDemandBlocksDownloaded !== undefined);
    assert(stats.onDemandBytesDownloaded !== undefined);
    assert(stats.onDemandDownloadTimeMs !== undefined);

    expect(parseInt(stats.onDemandBlocksDownloaded, 16)).to.equal(0);
    expect(parseInt(stats.onDemandBytesDownloaded, 16)).to.equal(0);
    expect(parseInt(stats.onDemandDownloadTimeMs, 16)).to.equal(0);

    const dbs = container.queryDatabases();
    expect(dbs.length).to.be.greaterThanOrEqual(1);
    let db = container.queryDatabase(dbs[0]);
    expect(db !== undefined).to.be.true;
    expect(db!.localBlocks).to.equal(0);
    const prefetch = CloudSqlite.startCloudPrefetch(container, dbs[0]);
    await prefetch.promise;
    // Check bcv stats again after prefetching a database.
    db = container.queryDatabase(dbs[0]);
    expect(db!.localBlocks).to.equal(db!.totalBlocks);
    stats = container.queryBcvStats({ addClientInformation: true });
    checkOptionalReturnValues(stats, true);
    expect(parseInt(stats.lockedCacheslots, 16)).to.equal(0);
    expect(parseInt(stats.populatedCacheslots, 16)).to.equal(db!.totalBlocks);
    expect(parseInt(stats.totalCacheslots, 16)).to.equal(tenGb / blockSize);
    // memoryUsed is the amount of memory used by sqlite.
    expect(stats.memoryUsed).to.not.be.undefined;
    assert(stats.memoryUsed !== undefined);
    // memoryHighwater is the high water amount for sqlite memory usage.
    expect(stats.memoryHighwater).to.not.be.undefined;
    assert(stats.memoryHighwater !== undefined);
    expect(parseInt(stats.memoryHighwater, 16)).to.be.greaterThanOrEqual(parseInt(stats.memoryUsed, 16));
    container.disconnect({ detach: true });
  });

  it("cloud containers", async () => {
    expect(undefined !== caches[0]);

    const contain1 = testContainers[0];
    contain1.connect(caches[1]); // connect it to the second cloudCache
    expect(contain1.isConnected);
    expect(contain1.storageType).equals("azure");
    expect(contain1.baseUri).equals(AzuriteTest.baseUri);

    // first container has 2 databases
    let dbs = contain1.queryDatabases();
    expect(dbs.length).equals(2);
    expect(dbs).contains("c0-db1:0");

    let dbProps = contain1.queryDatabase(dbs[0]);
    assert(dbProps !== undefined);
    expect(dbProps.dirtyBlocks).equals(0);
    expect(dbProps.localBlocks).equals(0);
    expect(dbProps.transactions).equals(false);

    // open a cloud database for read
    const db = new SQLiteDb();
    db.openDb("c0-db1:0", OpenMode.Readonly, contain1);
    expect(db.isOpen);
    expect(db.cloudContainer).equals(contain1);
    db.closeDb();
    expect(db.cloudContainer).undefined;

    dbProps = contain1.queryDatabase(dbs[0]);
    assert(dbProps !== undefined);
    expect(dbProps.totalBlocks).greaterThan(0);

    let imodel = SnapshotDb.openFile("testBim", { container: contain1 });
    expect(imodel.getBriefcaseId()).equals(0);
    expect(imodel.iModelId).equals(testBimGuid);
    imodel.close();

    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
      await expect(contain1.copyDatabase("badName", "bad2")).eventually.rejectedWith("no such database");
      await contain1.copyDatabase("testBim", "testBim2");
    });

    expect(contain1.queryDatabases().length).equals(3);

    try {
      CloudSqlite.querySemverMatch({ container: contain1, dbName: "test1", version: "^1" });
      expect(false, "should throw").true;
    } catch (e: unknown) {
      expect(CloudSqliteError.isError(e)).true;
      if (CloudSqliteError.isError(e, "no-version-available")) {
        expect(e.message).contains("No version");
        expect(e.dbName).equals("test1");
      }
    }

    const parsed = CloudSqlite.parseDbFileName("emptyVersionDb");
    expect(parsed.version).equals("");
    expect(CloudSqlite.validateDbVersion(parsed.version)).equals("0.0.0");
    expect(CloudSqlite.makeSemverName(parsed.dbName, parsed.version)).equals("emptyVersionDb:0.0.0");

    await expect(BriefcaseDb.open({ fileName: "testBim2", container: contain1 })).rejectedWith("write lock not held");
    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
      expect(contain1.hasWriteLock).to.be.true;
      await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
        expect(contain1.hasWriteLock).to.be.true;
      });
      expect(contain1.hasWriteLock).to.be.true; // Make sure that nested withWriteLocks with the same user don't release the write lock.
      const briefcase = await BriefcaseDb.open({ fileName: "testBim2", container: contain1 });
      expect(briefcase.getBriefcaseId()).equals(0);
      expect(briefcase.iModelId).equals(testBimGuid);
      expect(briefcase.cloudContainer).equals(contain1);
      briefcase.close();
    });

    await db.withLockedContainer({ user: user1, container: contain1, dbName: "testBim2" }, async () => {
      db.vacuum();
      db.closeDb();

      expect(contain1.hasLocalChanges).true;
      dbProps = contain1.queryDatabase("testBim2");
      assert(dbProps !== undefined);
      expect(dbProps.dirtyBlocks).greaterThan(0);
      expect(dbProps.localBlocks).greaterThan(0);
      expect(dbProps.localBlocks).equals(dbProps.totalBlocks);
    });
    expect(db.isOpen).false;
    expect(contain1.queryDatabase("testBim2")?.dirtyBlocks).equals(0);

    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
      await contain1.copyDatabase("testBim", "testBim33");
      await contain1.deleteDatabase("testBim2");
      expect(contain1.hasLocalChanges).true;
      contain1.abandonChanges();
    });
    expect(contain1.hasLocalChanges).false;
    expect(contain1.queryDatabases().length).equals(3);
    expect(contain1.queryDatabase("testBim33")).undefined;
    expect(contain1.queryDatabase("testBim2")).not.undefined;

    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
      await expect(contain1.deleteDatabase("badName")).eventually.rejectedWith("no such database");
      await contain1.deleteDatabase("testBim2");
    });

    expect(contain1.queryDatabase("testBim2")).undefined;
    expect(contain1.queryDatabases().length).equals(2);

    contain1.disconnect();
    await azSqlite.setSasToken(contain1, "read"); // don't ask for delete permission
    contain1.connect(caches[1]);
    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
      // need nSeconds 0 or the blocks of the database we just deleted won't be deleted.
      await expect(CloudSqlite.cleanDeletedBlocks(contain1, { nSeconds: 0 })).eventually.rejectedWith("delete block failed (403)");
    });

    contain1.disconnect();
    await azSqlite.setSasToken(contain1, "admin"); // now ask for delete permission
    contain1.connect(caches[1]);

    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => CloudSqlite.cleanDeletedBlocks(contain1, { nSeconds: 0 }));
    expect(contain1.garbageBlocks).equals(0); // should successfully purge

    // should be connected
    expect(contain1.isConnected);

    // can't connect two containers with same name
    const cont2 = await azSqlite.makeContainer({ containerId: contain1.containerId, isPublic: false });
    await azSqlite.setSasToken(cont2, "write");

    expect(() => cont2.connect(caches[1])).throws("container with that name already attached");
    expect(cont2.isConnected).false;
    cont2.connect(caches[0]); // connect it to a different cache
    expect(cont2.isConnected);

    // in second cache, testBim should not be local
    dbProps = cont2.queryDatabase("testBim");
    assert(dbProps !== undefined);
    expect(dbProps.dirtyBlocks).equals(0);
    expect(dbProps.localBlocks).equals(0);
    expect(dbProps.totalBlocks).greaterThan(0);

    // when one cache has the lock the other should fail to obtain it
    await CloudSqlite.withWriteLock({ user: user1, container: contain1 }, async () => {
      expect(() => cont2.acquireWriteLock(user1)).throws("is currently locked").property("errorNumber", DbResult.BE_SQLITE_BUSY);
    });

    // test busy retry handler
    let retries = 0;
    await CloudSqlite.withWriteLock({ user: user2, container: cont2 }, async () => {
      try {
        await CloudSqlite.withWriteLock({
          user: user1,
          container: contain1,
          busyHandler: async (lockedBy: string, expires: string) => {
            expect(lockedBy).equals(user2);
            expect(expires.length).greaterThan(0);
            return ++retries < 5 ? undefined : "stop";
          }
        }, async () => { });
        expect(false, "should throw").true;
      } catch (e: unknown) {
        expect(CloudSqliteError.isError(e, "write-lock-held"));
        if (CloudSqliteError.isError<CloudSqliteError.WriteLockHeld>(e, "write-lock-held")) {
          expect(e.message).contains("is currently locked");
          expect(typeof e.expires).equals("string");
          expect(e.lockedBy).equals(user2);
          expect(retries).equals(5); // retry handler should be called 5 times
        }
      }
    });

    cont2.disconnect({ detach: true });
    contain1.disconnect({ detach: true });

    // can't connect with invalid token
    contain1.accessToken = "bad";
    expect(() => contain1.connect(caches[0])).throws("403").property("errorNumber", 403);

    // Now attempt to obtain the write lock with a token that doesn't authorize it, expecting auth error
    await azSqlite.setSasToken(contain1, "read"); // get a read-only token
    contain1.connect(caches[0]); // connect works with readonly token
    expect(contain1.isConnected);
    expect(() => contain1.acquireWriteLock(user1)).throws("not authorized").property("errorNumber", DbResult.BE_SQLITE_AUTH);
    expect(contain1.hasWriteLock).false;
    expect(contain1.hasLocalChanges).false;

    // try anonymous access
    const anonContainer = testContainers[2];
    anonContainer.accessToken = "";
    anonContainer.connect(caches[0]);
    dbs = anonContainer.queryDatabases();
    expect(dbs.length).equals(2);
    expect(() => anonContainer.acquireWriteLock(user1)).throws("not authorized").property("errorNumber", DbResult.BE_SQLITE_AUTH);

    // read a database from anonymous container readonly
    imodel = SnapshotDb.openFile("testBim", { container: anonContainer });
    expect(imodel.getBriefcaseId()).equals(0);
    expect(imodel.iModelId).equals(testBimGuid);
    imodel.close();

    // save so we can re-open
    const wasCache1 = { cacheName: caches[0].name, cacheDir: caches[0].rootDir, guid: caches[0].guid };
    const wasCache2 = { cacheName: caches[1].name, cacheDir: caches[1].rootDir, guid: caches[1].guid };

    // destroying a cache disconnects all connected containers
    const testDestroyDisconnects = false; // this causes problems due to refresh timers. Re-enable when next addon is build
    if (testDestroyDisconnects) {
      expect(contain1.isConnected).true;
      expect(anonContainer.isConnected).true;
    } else {
      contain1.disconnect();
      anonContainer.disconnect();
    }

    caches[0].destroy();
    expect(contain1.isConnected).false;
    expect(anonContainer.isConnected).false;
    caches[1].destroy();

    // closing and then reopening (usually in another session) a cache should preserve its guid (via localstore.itwindb)
    const newCache1 = CloudSqlite.CloudCaches.getCache(wasCache1);
    const newCache2 = CloudSqlite.CloudCaches.getCache(wasCache2);
    expect(newCache1.guid).equals(wasCache1.guid);
    expect(newCache2.guid).equals(wasCache2.guid);
    expect(newCache1.guid).not.equals(newCache2.guid);
    newCache1.destroy();
    newCache2.destroy();
  });

  const prepareDbForCleaningBlocks = async (cacheName: string) => {
    const cache = azSqlite.makeCache(cacheName);
    const container = testContainers[0];

    const dbName = "testBimForCleaningBlocks";

    const pathToCopy = join(KnownLocations.tmpdir, `${dbName}`);

    if (IModelJsFs.existsSync(pathToCopy))
      IModelJsFs.removeSync(pathToCopy);
    const sqliteDb = new SQLiteDb();
    sqliteDb.createDb(pathToCopy, undefined, { rawSQLite: true });
    sqliteDb.executeSQL("CREATE TABLE TestData(id INTEGER PRIMARY KEY,val BLOB)");
    // Insert 16mb so we have some data to delete.
    sqliteDb.executeSQL(`INSERT INTO TestData(id,val) VALUES (1, randomblob(1024*1024*16))`);

    sqliteDb.saveChanges();
    sqliteDb.closeDb();
    await azSqlite.setSasToken(container, "write"); // get a write token to be able to upload.
    await azSqlite.uploadFile(container, cache, dbName, pathToCopy);

    container.connect(cache);
    const dbs = container.queryDatabases();
    expect(dbs.length).to.be.greaterThanOrEqual(1);
    const db = container.queryDatabase(dbName);
    expect(db !== undefined).to.be.true;

    expect(container.garbageBlocks).to.be.equal(0);
    container.acquireWriteLock("testuser");
    await container.deleteDatabase(dbName);
    await container.uploadChanges();
    expect(container.queryDatabase(dbName)).to.be.undefined;

    expect(container.garbageBlocks).to.be.greaterThan(0);
    const garbageBlocksPrev = container.garbageBlocks;
    return { container, garbageBlocksPrev };
  };

  it("should be able to interrupt cleanDeletedBlocks operation", async () => {
    const { container, garbageBlocksPrev } = await prepareDbForCleaningBlocks("clean-blocks-cache");

    // cleanDeletedBlocks defaults to an nSeconds of 3600, so we expect to keep our garbage blocks, because they are less than 3600 seconds old.
    await CloudSqlite.cleanDeletedBlocks(container, {});
    expect(container.garbageBlocks).to.be.equal(garbageBlocksPrev);

    // Upload dummy block to simulate an orphaned block.
    const blockName = await azSqlite.uploadDummyBlock(container, 24);
    // findOrphanedBlocks is false, so we expect to keep our dummy block.
    await CloudSqlite.cleanDeletedBlocks(container, { findOrphanedBlocks: false });
    await expect(azSqlite.checkBlockExists(container, blockName)).to.eventually.become(true);
    // findOrphanedBlocks is true, so we expect to remove our dummy block.
    await CloudSqlite.cleanDeletedBlocks(container, { findOrphanedBlocks: true });
    await expect(azSqlite.checkBlockExists(container, blockName)).to.eventually.become(false);

    expect(container.garbageBlocks).to.be.equal(garbageBlocksPrev);

    const onProgress = sinon.stub();
    onProgress.onFirstCall().returns(2);

    // Faking the interval setup in cleanDeletedBlocks.
    const clock = sinon.useFakeTimers({ toFake: ["setInterval"], shouldAdvanceTime: true, advanceTimeDelta: 1 });
    let resolved = false;
    CloudSqlite.cleanDeletedBlocks(container, { nSeconds: 0, findOrphanedBlocks: true, onProgress }).then(() => {
      resolved = true;
    }).catch(() => {
      resolved = true;
    });

    while (!resolved) {
      await clock.tickAsync(250);
      await new Promise((resolve) => clock.setTimeout(resolve, 1));
    }
    container.checkForChanges();

    expect(onProgress.called).to.be.true;
    // We aborted our cleanup, so expect no progress to be shown.
    expect(container.garbageBlocks).to.be.equal(garbageBlocksPrev);

    resolved = false;
    clock.reset();
    clock.restore();

    onProgress.reset();
    onProgress.returns(0);
    // One final clean that we don't interrupt ( because we always return 0 from onProgress)
    await CloudSqlite.cleanDeletedBlocks(container, { nSeconds: 0, onProgress });
    container.checkForChanges();
    expect(container.garbageBlocks).to.be.equal(0);

    container.releaseWriteLock();
    container.disconnect({ detach: true });
  });

  it("slow cleanDeletedBlocks onProgress should not cause race condition", async () => {
    const { container } = await prepareDbForCleaningBlocks("clean-blocks-cache-race-condition");

    let notifyFirstProgressStarted!: () => void;
    const firstProgressStarted = new Promise<void>((resolve) => notifyFirstProgressStarted = resolve);
    let releaseFirstProgress!: () => void;
    const firstProgressCanFinish = new Promise<void>((resolve) => releaseFirstProgress = resolve);
    let notifyFinalProgress!: () => void;
    const finalProgressCalled = new Promise<void>((resolve) => notifyFinalProgress = resolve);

    let progressCalled = false;
    let progressWaited = false;
    const onProgress = async () => {
      if (!progressCalled) {
        progressCalled = true;
        notifyFirstProgressStarted();
        await firstProgressCanFinish;
        progressWaited = true;
        return 2;
      }

      // cleanDeletedBlocks invokes onProgress directly after the native job completes. The fake
      // interval is stopped after its first call, so this signals that returning 2 from the pending
      // interval callback will race with an already-completed job.
      notifyFinalProgress();
      return 0;
    };

    // A pending interval callback used to call cancelTransfer after the native cleanup job completed
    // and its resources were released. cleanDeletedBlocks must wait for that callback and ignore the
    // resulting "transfer already completed" error without producing an unhandled rejection.
    const unhandledRejections: unknown[] = [];
    const rejectionHandler = (reason: unknown) => unhandledRejections.push(reason);
    process.on("unhandledRejection", rejectionHandler);

    const uncaughtExceptions: Error[] = [];
    const exceptionHandler = (error: Error) => uncaughtExceptions.push(error);
    process.on("uncaughtException", exceptionHandler);

    // Trigger exactly one interval callback and hold it until the native job's final progress call.
    // This avoids relying on the cleanup finishing within an arbitrary wall-clock delay.
    const clock = sinon.useFakeTimers({ toFake: ["setInterval"] });

    try {
      let cleanDeletedBlocksError: Error | undefined;
      const cleanDeletedBlocks = CloudSqlite.cleanDeletedBlocks(container, { nSeconds: 0, findOrphanedBlocks: true, onProgress })
        .catch((error: unknown) => cleanDeletedBlocksError = error instanceof Error ? error : new Error(String(error)));

      await clock.nextAsync();
      await firstProgressStarted;
      clock.reset();
      await Promise.race([finalProgressCalled, cleanDeletedBlocks]);
      releaseFirstProgress();
      await cleanDeletedBlocks;
      await new Promise((resolve) => setImmediate(resolve));

      if (cleanDeletedBlocksError)
        throw cleanDeletedBlocksError;

      expect(progressWaited).to.be.true;
      expect(unhandledRejections).to.be.empty;
      expect(uncaughtExceptions).to.be.empty;
      container.checkForChanges();
      expect(container.garbageBlocks).to.equal(0);
    } finally {
      releaseFirstProgress();
      clock.restore();
      process.off("unhandledRejection", rejectionHandler);
      process.off("uncaughtException", exceptionHandler);
      container.releaseWriteLock();
      container.disconnect({ detach: true });
    }
  });

  /** make sure that the auto-refresh for container tokens happens every hour */
  it("Auto refresh container tokens", async () => {
    const contain1 = testContainers[0];

    const contProps = { baseUri: AzuriteTest.baseUri, containerId: contain1.containerId, storageType: AzuriteTest.storageType, writeable: true } as const;
    // must be valid token so property store can connect
    const accessToken = await CloudSqlite.requestToken(contProps);

    let refreshedToken = "refreshed token";
    sinon.stub(CloudSqlite, "requestToken").callsFake(async () => refreshedToken);

    const clock = sinon.useFakeTimers(); // must be before creating PropertyStore container
    const ps1 = new PropertyStore.CloudAccess({ ...contProps, accessToken });
    const c1 = ps1.container as CloudSqlite.CloudContainer & { refreshPromise?: Promise<void> };
    expect(c1.accessToken).equals(accessToken);

    // test that the token is refreshed every hour, 24 times
    for (let i = 0; i < 24; i++) {
      clock.tick(60 * 60 * 1000); // advance clock by 1 hour so token is auto-refreshed

      // token refresh happens on a timer, but is async. Normally that's fine - it doesn't matter when it finishes.
      // But for this test we have to wait for it to finish so we can check the new token value.
      await c1.refreshPromise; // wait for refresh to finish, if it's pending (note: promise can be undefined, that's fine - await does nothing)

      expect(c1.accessToken).equal(refreshedToken);
      refreshedToken = `refreshed ${i + 1} times`; // change the token for the next refresh
    }

    ps1.close(); // kills the timer that's using fake clock. Must be before restoring sinon stubs
    clock.restore();
    sinon.restore();
  });

  it("should throw error if BlobContainer.service is undefined", async () => {
    const contain1 = testContainers[0];
    const contProps = { baseUri: AzuriteTest.baseUri, containerId: contain1.containerId, storageType: AzuriteTest.storageType, writeable: true };

    const service = BlobContainer.service;
    BlobContainer.service = undefined; // ensures the service is un-instantiated
    await expect(CloudSqlite.requestToken(contProps)).to.be.rejectedWith("BlobContainer service is not available");
    BlobContainer.service = service;
  });

  describe("block compression", () => {
    const getContainerBlockBytes = async (containerId: string): Promise<number> => {
      const azClient = AzuriteTest.createAzClient(containerId);
      let total = 0;
      for await (const blob of azClient.listBlobsFlat()) {
        if (blob.name !== "manifest.bcv")
          total += blob.properties.contentLength ?? 0;
      }
      return total;
    };

    const createCompressibleDb = (filePath: string): string => {
      if (IModelJsFs.existsSync(filePath))
        IModelJsFs.removeSync(filePath);
      const db = new SQLiteDb();
      db.createDb(filePath, undefined, { rawSQLite: true });
      db.executeSQL("CREATE TABLE TestData(id INTEGER PRIMARY KEY, val TEXT)");
      const payload = "compressible-cloud-sqlite-block-data-".repeat(1000);
      for (let i = 1; i <= 20; ++i)
        db.executeSQL(`INSERT INTO TestData(id, val) VALUES (${i}, '${payload}')`);
      db.saveChanges();
      db.closeDb();
      return payload;
    };

    const verifyCompressedDbReadable = (container: CloudSqlite.CloudContainer, cache: CloudSqlite.CloudCache, dbName: string, expectedPayload: string) => {
      container.connect(cache);
      const db = new SQLiteDb();
      try {
        db.openDb(dbName, OpenMode.Readonly, container);
        db.withPreparedSqliteStatement("SELECT COUNT(*), MIN(val) FROM TestData", (stmt) => {
          expect(stmt.step()).to.equal(DbResult.BE_SQLITE_ROW);
          expect(stmt.getValueInteger(0)).to.equal(20);
          expect(stmt.getValueString(1)).to.equal(expectedPayload);
        });
      } finally {
        if (db.isOpen)
          db.closeDb();
        container.disconnect({ detach: true });
      }
    };

    it("supports initializing containers with none, zlib, and zstd and reduces stored block size", async () => {
      const id = Guid.createValue();
      const localFile = join(KnownLocations.tmpdir, `compress-init-${id}.db`);
      const expectedPayload = createCompressibleDb(localFile);
      const uploadCache = azSqlite.makeCache(`comp-upload-${id}`);
      const readCache = azSqlite.makeCache(`comp-read-${id}`);

      try {
        const [plainCont, zlibCont, zstdCont] = await azSqlite.createContainers([
          { containerId: `comp-plain-${id}` },
          { containerId: `comp-zlib-${id}` },
          { containerId: `comp-zstd-${id}` },
        ]);

        plainCont.initializeContainer({ checksumBlockNames: true, blockSize: 64 * 1024 });
        zlibCont.initializeContainer({ checksumBlockNames: true, blockSize: 64 * 1024, compression: "zlib" });
        zstdCont.initializeContainer({ checksumBlockNames: true, blockSize: 64 * 1024, compression: "zstd" });

        expect(await plainCont.getCompression()).to.be.undefined;
        expect(await zlibCont.getCompression()).to.equal("zlib");
        expect(await zstdCont.getCompression()).to.equal("zstd");

        await azSqlite.uploadFile(plainCont, uploadCache, "db1", localFile);
        await azSqlite.uploadFile(zlibCont, uploadCache, "db1", localFile);
        await azSqlite.uploadFile(zstdCont, uploadCache, "db1", localFile);

        const plainBytes = await getContainerBlockBytes(plainCont.containerId);
        const zlibBytes = await getContainerBlockBytes(zlibCont.containerId);
        const zstdBytes = await getContainerBlockBytes(zstdCont.containerId);

        expect(plainBytes).to.be.greaterThan(0);
        expect(zlibBytes).to.be.lessThan(plainBytes / 2);
        expect(zstdBytes).to.be.lessThan(plainBytes / 2);

        verifyCompressedDbReadable(plainCont, readCache, "db1", expectedPayload);
        verifyCompressedDbReadable(zlibCont, readCache, "db1", expectedPayload);
        verifyCompressedDbReadable(zstdCont, readCache, "db1", expectedPayload);
      } finally {
        uploadCache.destroy();
        readCache.destroy();
        IModelJsFs.removeSync(localFile);
      }
    });

    it("supports upgrading, switching, and reverting container compression via compressContainer", async () => {
      const id = Guid.createValue();
      const localFile = join(KnownLocations.tmpdir, `compress-migrate-${id}.db`);
      const expectedPayload = createCompressibleDb(localFile);
      const workCache = azSqlite.makeCache(`comp-mig-work-${id}`);
      const readCache = azSqlite.makeCache(`comp-mig-read-${id}`);

      try {
        const [container] = await azSqlite.createContainers([{ containerId: `comp-mig-${id}` }]);
        container.initializeContainer({ checksumBlockNames: true, blockSize: 64 * 1024 });
        await azSqlite.uploadFile(container, workCache, "db1", localFile);

        expect(await container.getCompression()).to.be.undefined;
        const uncompressedBytes = await getContainerBlockBytes(container.containerId);

        // Upgrade format 4 -> format 5 with zstd and recompress all blocks
        container.connect(workCache);
        await CloudSqlite.withWriteLock({ user: "compress-test", container }, async () => {
          await CloudSqlite.compressContainer(container, { algorithm: "zstd", compressAll: true });
          await CloudSqlite.cleanDeletedBlocks(container, { nSeconds: 0, findOrphanedBlocks: false });
        });
        container.disconnect({ detach: true });

        expect(await container.getCompression()).to.equal("zstd");
        const zstdBytes = await getContainerBlockBytes(container.containerId);
        expect(zstdBytes).to.be.lessThan(uncompressedBytes / 2);
        verifyCompressedDbReadable(container, readCache, "db1", expectedPayload);

        // Switch zstd -> zlib and verify subsequent write + upload succeeds (manifest stays in sync)
        container.connect(workCache);
        await CloudSqlite.withWriteLock({ user: "compress-test", container }, async () => {
          await CloudSqlite.compressContainer(container, { algorithm: "zlib", compressAll: true });
          const db = new SQLiteDb();
          try {
            db.openDb("db1", OpenMode.ReadWrite, container);
            db.executeSQL(`INSERT INTO TestData(id, val) VALUES (21, '${expectedPayload}')`);
            db.saveChanges();
          } finally {
            db.closeDb();
          }
          await container.uploadChanges();
        });
        container.disconnect({ detach: true });
        expect(await container.getCompression()).to.equal("zlib");

        // Revert format 5 -> format 4 with algorithm "none" and compressAll: true
        container.connect(workCache);
        await CloudSqlite.withWriteLock({ user: "compress-test", container }, async () => {
          await CloudSqlite.compressContainer(container, { algorithm: "none", compressAll: true });
        });
        container.disconnect({ detach: true });
        expect(await container.getCompression()).to.be.undefined;

        // Verify the row added after switching compression is preserved
        container.connect(readCache);
        const verifyDb = new SQLiteDb();
        try {
          verifyDb.openDb("db1", OpenMode.Readonly, container);
          verifyDb.withPreparedSqliteStatement("SELECT COUNT(*) FROM TestData", (stmt) => {
            expect(stmt.step()).to.equal(DbResult.BE_SQLITE_ROW);
            expect(stmt.getValueInteger(0)).to.equal(21);
          });
        } finally {
          verifyDb.closeDb();
          container.disconnect({ detach: true });
        }
      } finally {
        workCache.destroy();
        readCache.destroy();
        IModelJsFs.removeSync(localFile);
      }
    });

    it("rejects invalid compThreshold and compressContainer with uncommitted local changes", async () => {
      const id = Guid.createValue();
      const localFile = join(KnownLocations.tmpdir, `compress-err-${id}.db`);
      createCompressibleDb(localFile);
      const workCache = azSqlite.makeCache(`comp-err-${id}`);

      try {
        const [container] = await azSqlite.createContainers([{ containerId: `comp-err-${id}` }]);
        container.initializeContainer({ checksumBlockNames: true, blockSize: 64 * 1024 });
        await azSqlite.uploadFile(container, workCache, "db1", localFile);

        container.connect(workCache);
        await CloudSqlite.withWriteLock({ user: "compress-err", container }, async () => {
          await expect(CloudSqlite.compressContainer(container, { algorithm: "zstd", compThreshold: 0 })).to.be.rejected;
          await expect(CloudSqlite.compressContainer(container, { algorithm: "zstd", compThreshold: 101 })).to.be.rejected;

          const db = new SQLiteDb();
          try {
            db.openDb("db1", OpenMode.ReadWrite, container);
            db.executeSQL("INSERT INTO TestData(id, val) VALUES (99, 'dirty')");
            db.saveChanges();
          } finally {
            db.closeDb();
          }
          expect(container.hasLocalChanges).to.be.true;
          await expect(CloudSqlite.compressContainer(container, { algorithm: "zstd", compressAll: true })).to.be.rejectedWith(/uncommitted local changes/i);
          container.abandonChanges();
        });
        container.disconnect({ detach: true });
      } finally {
        workCache.destroy();
        IModelJsFs.removeSync(localFile);
      }
    });
  });
});
