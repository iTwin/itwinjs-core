import { DbQueryRequest, DbQueryResponse, DbResponseStatus, DbValueFormat, QueryBinder } from "@itwin/core-common";
import { expect } from "chai";
import * as os from "os";
import { ConcurrentQuery } from "../../ConcurrentQuery";
import { SnapshotDb } from "../../IModelDb";
import { _nativeDb } from "../../core-backend";
import { IModelTestUtils } from "../IModelTestUtils";

async function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * The native default for `workerThreads` is 4, capped at the machine's hardware concurrency
 * (2-core CI agents report 2). An explicit request above hardware concurrency is rejected and
 * falls back to that default rather than being clamped.
 */
function defaultWorkerThreads(): number {
  return Math.min(4, os.availableParallelism());
}

describe("ConcurrentQuery", () => {
  it("default config", () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    const defaultConfig = {
      autoShutdownWhenIdleForSeconds: 1800,
      doNotUsePrimaryConnToPrepare: false,
      globalQuota: { time: 60, memory: 8388608 },
      ignoreDelay: true,
      ignorePriority: false,
      memoryMapFileSize: 0,
      monitorPollInterval: 5000,
      progressOpCount: 5000,
      requestQueueSize: 2000,
      statementCacheSizePerWorker: 40,
      enableCursors: true,
      maxCursorsPerWorker: -1,
      cursorIdleTimeout: 30,
      workerThreads: defaultWorkerThreads(),
    };
    const config = ConcurrentQuery.resetConfig(db[_nativeDb], {});
    expect(config).deep.eq(defaultConfig);
    db.close();
  });

  it("modify config", () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    const modifiedConfig = {
      autoShutdownWhenIdleForSeconds: 100,
      doNotUsePrimaryConnToPrepare: true,
      globalQuota: { time: 10, memory: 1000000 },
      ignoreDelay: false,
      ignorePriority: true,
      memoryMapFileSize: 100,
      monitorPollInterval: 2000,
      progressOpCount: 6000,
      requestQueueSize: 1000,
      statementCacheSizePerWorker: 20,
      enableCursors: false,
      maxCursorsPerWorker: 3,
      cursorIdleTimeout: 10,
      workerThreads: 1,
    };
    const config = ConcurrentQuery.resetConfig(db[_nativeDb], modifiedConfig);
    expect(config).deep.eq(modifiedConfig);
    db.close();
  });

  it("workerThreads above hardware concurrency falls back to the default", () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    const requested = os.availableParallelism() + 8;
    const config = ConcurrentQuery.resetConfig(db[_nativeDb], { workerThreads: requested });
    expect(config.workerThreads).eq(defaultWorkerThreads());
    db.close();
  });

  it("round-trips the page-cache target in KiB and rejects invalid sizes", () => {
    const db = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
    try {
      expect(ConcurrentQuery.resetConfig(db[_nativeDb], {}).cacheSizeInKB).eq(undefined);
      for (const cacheSizeInKB of [0, 8192, 2147483647])
        expect(ConcurrentQuery.resetConfig(db[_nativeDb], { cacheSizeInKB }).cacheSizeInKB).eq(cacheSizeInKB);
      for (const cacheSizeInKB of [-1, 1.5, 2147483648, NaN, Infinity, -Infinity])
        expect(ConcurrentQuery.resetConfig(db[_nativeDb], { cacheSizeInKB }).cacheSizeInKB).eq(undefined);
    } finally {
      db.close();
    }
  });

  it("resumes finite pages without losing rows, with OFFSET fallback when disabled", async () => {
    const db = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
    try {
      for (const enableCursors of [false, true]) {
        ConcurrentQuery.shutdown(db[_nativeDb]);
        ConcurrentQuery.resetConfig(db[_nativeDb], { workerThreads: 1, enableCursors, globalQuota: { time: 60, memory: 1 } });
        const rows: number[] = [];
        let resumed = 0;
        while (rows.length < 20) {
          const resp = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], {
            query: "WITH sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<50) SELECT n FROM sequence ORDER BY n DESC",
            cursorId: "finite-reader",
            limit: { offset: 5 + rows.length, count: 20 - rows.length },
          });
          expect(resp.status).eq(DbResponseStatus.Partial);
          expect(resp.data).deep.eq([[45 - rows.length]]);
          rows.push(resp.data[0][0]);
          if (resp.stats.resumed)
            ++resumed;
        }
        expect(rows).deep.eq(Array.from({ length: 20 }, (_, i) => 45 - i));
        expect(resumed).eq(enableCursors ? 19 : 0);
      }
    } finally {
      db.close();
    }
  });

  it("isolates readers and bindings and falls back after cursor eviction", async () => {
    const db = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
    try {
      ConcurrentQuery.resetConfig(db[_nativeDb], { workerThreads: 1, maxCursorsPerWorker: 1, globalQuota: { time: 60, memory: 1 } });
      const query = "WITH sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<10) SELECT n+? FROM sequence ORDER BY n";
      const page = async (cursorId: string, offset: number, value: number) => ConcurrentQuery.executeQueryRequest(db[_nativeDb], {
        query, cursorId, args: new QueryBinder().bindInt(1, value).serialize(), limit: { offset, count: -1 },
      });
      expect((await page("a", 0, 0)).data).deep.eq([[1]]);
      expect((await page("a", 1, 0)).stats.resumed).eq(true);
      expect((await page("b", 0, 100)).data).deep.eq([[101]]);
      const evicted = await page("a", 2, 0);
      expect(evicted.stats.resumed).eq(false);
      expect(evicted.data).deep.eq([[3]]);
      const rebound = await page("a", 3, 100);
      expect(rebound.stats.resumed).eq(false);
      expect(rebound.data).deep.eq([[104]]);
    } finally {
      db.close();
    }
  });

  it("preserves class and navigation rendering across worker connections", async () => {
    const db = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
    try {
      ConcurrentQuery.resetConfig(db[_nativeDb], { workerThreads: defaultWorkerThreads(), globalQuota: { time: 60, memory: 8388608 } });
      const query = "SELECT ECClassId, Schema FROM meta.ECClassDef ORDER BY ECInstanceId LIMIT 20";
      for (const valueFormat of [DbValueFormat.ECSqlNames, DbValueFormat.JsNames]) {
        const request: DbQueryRequest = {
          query, valueFormat,
          convertClassIdsToClassNames: true,
        };
        const primary = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], { ...request, usePrimaryConn: true });
        expect(primary.status).eq(DbResponseStatus.Done);
        expect(primary.data.length).eq(20);
        const workers = await Promise.all(Array.from({ length: defaultWorkerThreads() * 2 },
          async () => ConcurrentQuery.executeQueryRequest(db[_nativeDb], request)));
        for (const worker of workers) {
          expect(worker.status).eq(DbResponseStatus.Done);
          expect(worker.data).deep.eq(primary.data);
          expect(worker.meta).deep.eq(primary.meta);
        }
      }
    } finally {
      db.close();
    }
  });

  it("returns primary query responses synchronously, including paging and errors", async () => {
    const db = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
    try {
      ConcurrentQuery.resetConfig(db[_nativeDb], { globalQuota: { time: 60, memory: 8388608 } });
      const query = "SELECT ECInstanceId,ECClassId,Model FROM bis.Element ORDER BY ECInstanceId LIMIT 10";
      const request: DbQueryRequest = { query, usePrimaryConn: true, convertClassIdsToClassNames: true };
      const immediate = ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], request);
      const wrapped = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], request);
      expect(immediate.status).eq(DbResponseStatus.Done);
      expect(immediate.data).deep.eq(wrapped.data);
      expect(immediate.meta).deep.eq(wrapped.meta);
      expect(immediate.rowCount).eq(wrapped.rowCount);
      expect(immediate.stats.resumed).eq(false);
      const empty = ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], { ...request, query: `${query.replace(" ORDER BY ECInstanceId LIMIT 10", "")} WHERE ECInstanceId=0` });
      expect(empty.status).eq(DbResponseStatus.Done);
      expect(empty.data).deep.eq([]);
      expect(empty.meta).deep.eq(immediate.meta);
      expect(() => ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], { query })).to.throw("must use the primary connection");
      const invalid: DbQueryRequest = { query: "SELECT * FROM MissingSchema.MissingClass", usePrimaryConn: true, suppressLogErrors: true };
      const error = ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], invalid);
      const wrappedError = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], invalid);
      expect(error.status).greaterThanOrEqual(DbResponseStatus.Error);
      expect(error.status).eq(wrappedError.status);
      expect(error.error).eq(wrappedError.error);
      expect(error.data).deep.eq([]);

      ConcurrentQuery.shutdown(db[_nativeDb]);
      ConcurrentQuery.resetConfig(db[_nativeDb], { globalQuota: { time: 60, memory: 1 } });
      const first = ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], request);
      expect(first.status).eq(DbResponseStatus.Partial);
      expect(first.data.length).eq(1);
      const next = ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], { ...request, includeMetaData: false, limit: { offset: 1, count: -1 } });
      expect(next.data).deep.eq([immediate.data[1]]);
      expect(next.meta).deep.eq([]);
    } finally {
      ConcurrentQuery.resetConfig(db[_nativeDb]);
      db.close();
    }
  });

  it("reads primary query options once during native decoding", () => {
    const db = SnapshotDb.openFile(IModelTestUtils.resolveAssetFile("test.bim"));
    try {
      ConcurrentQuery.resetConfig(db[_nativeDb], { globalQuota: { time: 60, memory: 8388608 } });
      let queryReads = 0, metadataReads = 0, limitReads = 0;
      const request: DbQueryRequest = {
        usePrimaryConn: true,
        get query() {
          ++queryReads;
          return "SELECT ECInstanceId FROM bis.Element ORDER BY ECInstanceId";
        },
        get includeMetaData() {
          ++metadataReads;
          return true;
        },
        get limit() {
          ++limitReads;
          return { count: 1, offset: 0 };
        },
      };
      const response = ConcurrentQuery.executePrimaryQueryRequest(db[_nativeDb], request);
      expect(response.status).eq(DbResponseStatus.Done);
      expect(response.data.length).eq(1);
      expect(response.meta.length).eq(1);
      expect(queryReads).eq(1);
      expect(metadataReads).eq(1);
      expect(limitReads).eq(1);
    } finally {
      ConcurrentQuery.resetConfig(db[_nativeDb]);
      db.close();
    }
  });

  // Skipped while validating the new M5 Mac pool: timing-dependent, the query can finish within the 1s quota on fast machines.
  it.skip("time limit check #flaky", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    ConcurrentQuery.resetConfig(db[_nativeDb], { globalQuota: { time: 1, memory: 100000 }, progressOpCount: 1000 });
    // await runSingleRequest(db, `SELECT 1`);
    const req: DbQueryRequest = {
      query: `WITH sequence(n,k) AS (
                SELECT  1,1 UNION ALL SELECT n + 1, random() FROM sequence WHERE n < 10000000
              ) SELECT COUNT(*) FROM sequence s`
    };

    const resp = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], req);
    expect(resp.status).equals(DbResponseStatus.Partial);
    expect(resp.stats.timeLimit).equals(1000);
    expect(resp.stats.memLimit).equals(100000);
    expect(resp.stats.cpuTime).to.be.closeTo(1000970, 500000);
    expect(resp.stats.totalTime).to.be.closeTo(1001, 100);
    expect(resp.stats.memUsed).to.be.closeTo(2, 3);
    // prepareTime varies on CI: the first query prepares against the (cold) shared schema-source
    // connection, so assert only that it is negligible relative to the ~1000ms execution rather than
    // pinning it to a tight tolerance (which flakes -- e.g. observed 7ms against a 0 +/- 4 bound).
    expect(resp.stats.prepareTime).to.be.lessThan(100);
    db.close();
  });

  it("memory limit check", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    ConcurrentQuery.resetConfig(db[_nativeDb], { globalQuota: { time: 60, memory: 1000 }, progressOpCount: 1000 });
    // await runSingleRequest(db, `SELECT 1`);
    const req: DbQueryRequest = {
      query: `WITH sequence(n) AS (
                SELECT  1
                UNION ALL
                SELECT n + 1 FROM sequence WHERE n < 10000000
              )
              SELECT 'xxxxxxxxxx-xxxxxxxxxx-xxxxxxxxxx' FROM sequence s`
    };

    const resp = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], req);
    expect(resp.status).equals(DbResponseStatus.Partial);
    expect(resp.stats.timeLimit).equals(60000);
    expect(resp.stats.memLimit).equals(1000);
    expect(resp.stats.memUsed).to.be.closeTo(1037, 100);
    db.close();
  });

  it("prepare error", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    const req: DbQueryRequest = {
      query: `xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`
    };

    const resp = await ConcurrentQuery.executeQueryRequest(db[_nativeDb], req);
    expect(resp.status).equals(DbResponseStatus.Error_ECSql_PreparedFailed);
    db.close();
  });

  it.skip("restart query #flaky", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    ConcurrentQuery.resetConfig(db[_nativeDb], { globalQuota: { time: 60, memory: 10000000 }, progressOpCount: 1000 });
    const req0: DbQueryRequest = {
      query: `WITH sequence(n) AS (
                SELECT  1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000000
              ) SELECT n FROM sequence s`,
      restartToken: "Blah",
    };

    const req1: DbQueryRequest = {
      query: `WITH sequence(n) AS (
                SELECT  1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 1000
              ) SELECT n FROM sequence s`,
      restartToken: "Blah",
    };

    const resp1 = ConcurrentQuery.executeQueryRequest(db[_nativeDb], req0);
    await delay(1);
    const resp2 = ConcurrentQuery.executeQueryRequest(db[_nativeDb], req1);
    const resp = await Promise.all([resp1, resp2]);
    expect(resp[0].status).equals(DbResponseStatus.Cancel); // can result in DbResponseStatus.Partial instead of DbResponseStatus.Cancel
    expect(resp[1].status).equals(DbResponseStatus.Done);
    db.close();
  });

  it("queue limit check", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    try {
      const requestQueueSize = 40;
      const requestCount = 60;
      ConcurrentQuery.resetConfig(db[_nativeDb], { requestQueueSize, ignoreDelay: false, globalQuota: { time: 5, memory: 100000 } });
      // A delay keeps accepted requests in the queue (workers only dequeue requests whose delay has elapsed),
      // so the queue fills up deterministically regardless of how fast the worker threads are.
      const req: DbQueryRequest = { query: "SELECT 1", delay: 2000 };

      const responsePromises: Promise<DbQueryResponse>[] = [];
      for (let i = 0; i < requestCount; ++i) {
        responsePromises.push(ConcurrentQuery.executeQueryRequest(db[_nativeDb], req));
      }
      const responses = await Promise.all(responsePromises);
      const queueFullResponses = responses.filter((x) => x.status === DbResponseStatus.QueueFull);
      expect(queueFullResponses.length).to.equal(requestCount - requestQueueSize);
      const otherStatuses = responses.filter((x) => x.status !== DbResponseStatus.QueueFull).map((x) => x.status);
      expect(otherStatuses).to.have.lengthOf(requestQueueSize);
      expect(otherStatuses.every((x) => x === DbResponseStatus.Done)).to.be.true;
    } finally {
      db.close();
    }
  });

  it("timeout check", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const db = SnapshotDb.openFile(testFile);
    try {
      ConcurrentQuery.resetConfig(db[_nativeDb], { ignoreDelay: false, monitorPollInterval: 1000, globalQuota: { time: 1, memory: 1000 } });
      // Keep requests queued past their deadline without generating large result sets.
      const req: DbQueryRequest = { query: "SELECT 1", delay: 2000 };
      const responsePromises: Promise<DbQueryResponse>[] = [];
      for (let i = 0; i < 100; ++i) {
        responsePromises.push(ConcurrentQuery.executeQueryRequest(db[_nativeDb], req));
      }
      const responses = await Promise.all(responsePromises);
      for (const response of responses)
        expect(response.status).equals(DbResponseStatus.Timeout);
    } finally {
      db.close();
    }
  });

  it("should handle concurrent queries during shutdown without deadlock", async () => {
    const testFile = IModelTestUtils.resolveAssetFile("test.bim");
    const iModelDb = SnapshotDb.openFile(testFile);
    // Configure for maximum contention
    const config = {
      requestQueueSize: 1000,
      statementCacheSizePerWorker: 1, // Force frequent prepare calls
      ignoreDelay: false, // Honor request delays so some requests are guaranteed to still be queued at shutdown
    };

    // Reset configuration
    ConcurrentQuery.resetConfig(iModelDb[_nativeDb], config);

    // Requests that are still queued when shutdown happens are rejected with ShuttingDown. A delay keeps these
    // requests from being dequeued by a worker, so they are deterministically queued at shutdown regardless of
    // how fast or slow the worker threads are. They are enqueued first so they cannot be rejected with QueueFull.
    const queuedRequestCount = 10;
    const queuedPromises: Promise<DbQueryResponse>[] = [];
    for (let i = 0; i < queuedRequestCount; ++i) {
      queuedPromises.push(ConcurrentQuery.executeQueryRequest(iModelDb[_nativeDb], { query: "SELECT 1", delay: 5000 }));
    }

    const responsePromises: Promise<DbQueryResponse>[] = [];
    const spamPromises: Promise<void>[] = [];
    let shouldStop = false;

    const spam = async () => {
      while (!shouldStop) {
        // Use random numbers to prevent query caching
        const query = `
            WITH sequence(n,k) AS (
                SELECT  1,1 UNION ALL SELECT n + 1, random() FROM sequence WHERE n < 10000000
              ) SELECT COUNT(*) FROM sequence s
          `;
        const request: DbQueryRequest = { query };
        const p = ConcurrentQuery.executeQueryRequest(iModelDb[_nativeDb], request);
        responsePromises.push(p);
        await new Promise(resolve => setImmediate(resolve));
      }
    };

    // Start spamming simple queries to increase contention
    spamPromises.push(spam());
    // Let queries start and establish contention
    await new Promise(resolve => setTimeout(resolve, 10));

    ConcurrentQuery.shutdown(iModelDb[_nativeDb]);

    shouldStop = true;

    // Wait for all promises to complete. If shutdown deadlocked, these would never settle and the test would time out.
    const queuedResults = await Promise.allSettled(queuedPromises);
    const results = await Promise.allSettled(responsePromises);
    await Promise.allSettled(spamPromises);

    expect(results.every((result) => result.status === "fulfilled")).to.be.true;
    // Every request that was still queued at shutdown must be rejected with ShuttingDown.
    const queuedStatuses = queuedResults.map((result) => result.status === "fulfilled" ? result.value.status : undefined);
    expect(queuedStatuses).to.deep.equal(new Array(queuedRequestCount).fill(DbResponseStatus.ShuttingDown));

    // Restore original config by resetting to default
    ConcurrentQuery.resetConfig(iModelDb[_nativeDb], {});
    iModelDb.close();
  });
});
