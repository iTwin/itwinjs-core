/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DbResult, expectDefined, Guid, Logger } from "@itwin/core-bentley";
import {
  Base64EncodedString,
  type DbQueryRequest, type DbQueryResponse,
  DbResponseKind, DbResponseStatus, ECSqlReader, EmptyLocalization, IModelReadRpcInterface, QueryBinder,
  type QueryOptions,
  QueryRowFormat,
} from "@itwin/core-common";
import { CheckpointConnection } from "../CheckpointConnection";
import { FrontendLoggerCategory } from "../common/FrontendLoggerCategory";
import { IModelApp } from "../IModelApp";
import {
  type IModelConnection,
  SnapshotConnection,
} from "../IModelConnection";
import { MAX_IDLE_TIME_MS, QueryCacheStorage, RESULT_INFO_STORE_NAME, ROWS_STORE_NAME, warmLookupWaitMs } from "../internal/QueryCacheStorage";
import { exclusiveRowLimit, minBackendResponseTimeMs, QueryReaderCache } from "../internal/QueryReaderCache";
import { isolateQueryCache, requestResult } from "./QueryCacheTestUtils";

describe("QueryReaderCache", () => {
  let imodel: IModelConnection;
  let cache: QueryReaderCache;
  let storage: ReturnType<typeof isolateQueryCache>;
  let elapsedMs: number;
  let backendLatencyMs: number;

  class TestCheckpoint extends CheckpointConnection {
    public constructor(iModelId = Guid.createValue()) {
      super({ key: Guid.createValue(), iModelId, changeset: { id: "changeset" }, rootSubject: { name: "Test" } }, false);
    }
  }

  class TestSnapshot extends SnapshotConnection {
    public constructor() {
      super({ key: Guid.createValue(), iModelId: imodel.iModelId, changeset: imodel.changeset, rootSubject: { name: "Test" } });
    }

    public override get isRemote() { return true; }
  }

  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  beforeEach(() => {
    elapsedMs = 0;
    backendLatencyMs = minBackendResponseTimeMs + 1;
    vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    imodel = new TestCheckpoint();
    cache = expectDefined(QueryReaderCache.create({ imodel, hasPendingQueryForToken: () => false }));
    storage = isolateQueryCache();
  });
  afterEach(async () => {
    try {
      await imodel.close();
      await storage.deleteDatabase();
    } finally {
      vi.restoreAllMocks();
    }
  });

  async function waitForEntries(count: number) {
    await vi.waitFor(async () => {
      const { database } = storage;
      expect(database).toBeDefined();
      // Queue behind pending lookups even when the expected entry count hasn't changed.
      const stores = [RESULT_INFO_STORE_NAME, ROWS_STORE_NAME];
      const transaction = database!.transaction(stores, "readwrite");
      const counts = await Promise.all(stores.map(async (name) => requestResult(transaction.objectStore(name).count())));
      expect(counts).toEqual([count, count]);
    });
  }

  function duringCacheHit(action: () => void) {
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementationOnce(function (this: IDBObjectStore, key) {
      const request = this.get(key);
      // Run after finding the entry but before the lookup transaction completes.
      request.onsuccess = () => {
        if (request.result !== undefined) {
          action();
        }
      };
      return request;
    });
  }

  function response({ data, status = DbResponseStatus.Done }: { data: unknown[][]; status?: DbResponseStatus }): DbQueryResponse {
    return {
      data, status, rowCount: data.length, kind: DbResponseKind.ECSql,
      meta: [{ className: "", accessString: "Value", jsonName: "value", name: "Value", typeName: "string", index: 0, generated: true, extendType: "" }],
      stats: { cpuTime: 1, totalTime: 1, memUsed: 1, prepareTime: 1, timeLimit: 0, memLimit: 0 },
    };
  }

  function mockBackend<Args extends unknown[], Result>(execute: (...args: Args) => Result) {
    // Simulate backend latency without introducing real delays or wrapping the returned promise.
    return (...args: Args) => {
      elapsedMs += backendLatencyMs;
      return execute(...args);
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((finish) => { resolve = finish; });
    return { promise, resolve };
  }

  interface ReaderProps {
    execute: (request: DbQueryRequest) => Promise<DbQueryResponse>;
    query?: string;
    binder?: QueryBinder;
    options?: QueryOptions;
    queryCache?: QueryReaderCache;
  }

  function createReader({ execute, query = "SELECT Value FROM Test", binder, options, queryCache = cache }: ReaderProps) {
    return new ECSqlReader(queryCache.createExecutor({ execute: mockBackend(execute) }), query, binder, options);
  }

  async function read(props: ReaderProps) {
    return createReader(props).toArray();
  }

  async function cacheResult() {
    await read({ execute: async () => response({ data: [["cached"]] }) });
    await waitForEntries(1);
  }

  function mockQueryRows() {
    class TestClient extends IModelReadRpcInterface { }
    const client = new TestClient();
    const queryRows = vi.fn<IModelReadRpcInterface["queryRows"]>();
    client.queryRows = mockBackend(queryRows);
    vi.spyOn(IModelReadRpcInterface, "getClientForRouting").mockReturnValue(client);
    return queryRows;
  }

  describe("Opt-in behavior", () => {
    const disabled = [
      { mode: "omitted", config: undefined },
      { mode: "undefined", config: { cacheResults: undefined } },
      { mode: "false", config: { cacheResults: false } },
    ];
    const run = async (config?: IModelConnection.QueryReaderOptions) =>
      imodel.createQueryReader("SELECT Value FROM Test", undefined, config).toArray();

    it.each(disabled)("does not open the cache when cacheResults is $mode", async ({ config }) => {
      mockQueryRows().mockResolvedValue(response({ data: [["backend"]] }));
      expect(await run(config)).toEqual([["backend"]]);
      expect(storage.openSpy).not.toHaveBeenCalled();
    });

    it("stores and reuses results when cacheResults is true", async () => {
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["cached"]] }));
      expect(await run({ cacheResults: true })).toEqual([["cached"]]);
      await waitForEntries(1);
      expect(await run({ cacheResults: true })).toEqual([["cached"]]);
      expect(queryRows).toHaveBeenCalledTimes(1);
    });

    it.each(disabled)("returns backend rows without replacing the cached result when cacheResults is $mode", async ({ config }) => {
      const queryRows = mockQueryRows().mockResolvedValueOnce(response({ data: [["cached"]] }));
      await run({ cacheResults: true });
      await waitForEntries(1);
      queryRows.mockResolvedValue(response({ data: [["backend"]] }));
      expect(await run(config)).toEqual([["backend"]]);
      expect(await run({ cacheResults: true })).toEqual([["cached"]]);
    });

    it.each([true, false])("does not forward cacheResults: %s flag to the backend", async (cacheResults) => {
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["backend"]] }));
      await run({ cacheResults });
      expect(queryRows.mock.calls[0][1]).not.toHaveProperty("cacheResults");
      if (cacheResults) {
        await waitForEntries(1);
      }
    });
  });

  describe("Cache eligibility", () => {
    it("skips hashing and storage if the cache becomes unavailable before the query starts", async () => {
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["backend"]] }));
      const reader = imodel.createQueryReader("SELECT Value FROM Test", undefined, { cacheResults: true });
      vi.spyOn(QueryCacheStorage, "isAvailable", "get").mockReturnValue(false);
      const digest = vi.spyOn(crypto.subtle, "digest");

      expect(await reader.toArray()).toEqual([["backend"]]);
      expect(queryRows).toHaveBeenCalledTimes(1);
      expect(digest).not.toHaveBeenCalled();
      expect(storage.openSpy).not.toHaveBeenCalled();
    });

    it.each([true, false])("does not create a cache for briefcases (isReadonly: %s)", (isReadonly) => {
      vi.spyOn(imodel, "isReadonly", "get").mockReturnValue(isReadonly);
      vi.spyOn(imodel, "isCheckpointConnection").mockReturnValue(false);
      vi.spyOn(imodel, "isBriefcaseConnection").mockReturnValue(true);
      expect(QueryReaderCache.create({ imodel, hasPendingQueryForToken: () => false })).toBeUndefined();
    });
  });

  describe("Cache keys", () => {
    it("reuses cached results when bindings match", async () => {
      const execute = vi.fn(async () => response({ data: [["two"]] }));
      execute.mockResolvedValueOnce(response({ data: [["one"]] }));
      const readValue = async (value: string) => read({ execute, query: "SELECT ?", binder: QueryBinder.from([value]) });
      await readValue("one");
      await waitForEntries(1);
      expect(await readValue("one")).toEqual([["one"]]);
      expect(await readValue("two")).toEqual([["two"]]);
      await waitForEntries(2);
    });

    it("keeps different row formats separate", async () => {
      const execute = vi.fn(async () => response({ data: [["named"]] }));
      execute.mockResolvedValueOnce(response({ data: [["indexed"]] }));
      await read({ execute, options: { rowFormat: QueryRowFormat.UseECSqlPropertyIndexes } });
      await waitForEntries(1);
      const [row] = await read({ execute, options: { rowFormat: QueryRowFormat.UseECSqlPropertyNames } });
      expect(row).toHaveProperty("Value", "named");
      await waitForEntries(2);
    });

    it.each([
      { field: "count", limit: { offset: 0, count: 1 } },
      { field: "offset", limit: { offset: 1, count: 10 } },
    ])("does not reuse a result when the limit $field changes", async ({ limit }) => {
      const execute = vi.fn(async () => response({ data: [["new"]] }));
      execute.mockResolvedValueOnce(response({ data: [["original"]] }));
      await read({ execute, options: { limit: { offset: 0, count: 10 } } });
      await waitForEntries(1);
      expect(await read({ execute, options: { limit } })).toEqual([["new"]]);
      await waitForEntries(2);
    });

    it("keeps results for different changesets separate", async () => {
      const execute = vi.fn(async () => response({ data: [[imodel.changeset.id]] }));
      await read({ execute });
      await waitForEntries(1);
      imodel.changeset = { id: "next" };
      expect(await read({ execute })).toEqual([["next"]]);
      await waitForEntries(2);
    });
  });

  describe("Result admission", () => {
    it("tracks cache eligibility independently for each reader on the same connection", async () => {
      const queryRows = mockQueryRows().mockImplementation(async (_, request) => {
        const offset = request.limit?.offset ?? 0;
        const hasMore = request.query === "SELECT 1" && offset === 0;
        return response({ data: [[request.query, offset]], status: hasMore ? DbResponseStatus.Partial : DbResponseStatus.Done });
      });
      const reader = (query: string) => imodel.createQueryReader(query, undefined, { cacheResults: true });
      const paged = reader("SELECT 1");
      const singlePage = reader("SELECT 2");
      expect(await paged.step()).toBe(true);
      expect(await singlePage.toArray()).toEqual([["SELECT 2", 0]]);
      expect(await paged.toArray()).toEqual([["SELECT 1", 1]]);
      await waitForEntries(1);

      queryRows.mockClear();
      expect(await reader("SELECT 1").toArray()).toEqual([["SELECT 1", 0], ["SELECT 1", 1]]);
      expect(queryRows).toHaveBeenCalledTimes(2);

      queryRows.mockClear();
      expect(await reader("SELECT 2").toArray()).toEqual([["SELECT 2", 0]]);
      expect(queryRows).not.toHaveBeenCalled();
    });

    it.each([
      { elapsed: minBackendResponseTimeMs - 1, shouldCache: false },
      { elapsed: minBackendResponseTimeMs, shouldCache: true },
      { elapsed: minBackendResponseTimeMs + 1, shouldCache: true },
    ])("caches a $elapsed ms backend response: $shouldCache", async ({ elapsed, shouldCache }) => {
      backendLatencyMs = elapsed;
      const execute = vi.fn(async () => response({ data: [["value"]] }));
      expect(await read({ execute })).toEqual([["value"]]);
      await waitForEntries(shouldCache ? 1 : 0);
      expect(await read({ execute })).toEqual([["value"]]);
      expect(execute).toHaveBeenCalledTimes(shouldCache ? 1 : 2);
    });

    it("does not cache a fast backend response even when the cache lookup is slow", async () => {
      await cacheResult();
      backendLatencyMs = minBackendResponseTimeMs - 1;
      vi.spyOn(QueryCacheStorage, "lookup").mockImplementationOnce(async () => {
        elapsedMs += minBackendResponseTimeMs;
        return undefined;
      });
      const execute = vi.fn(async () => response({ data: [["value"]] }));
      await read({ execute, query: "SELECT 2" });
      await waitForEntries(1);
      await read({ execute, query: "SELECT 2" });
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it.each([
      { total: exclusiveRowLimit - 1, shouldCache: true },
      { total: exclusiveRowLimit, shouldCache: false },
      { total: exclusiveRowLimit + 1, shouldCache: false },
    ])("streams all $total rows; caches the result: $shouldCache", async ({ total, shouldCache }) => {
      const execute = vi.fn(async () => response({ data: Array.from({ length: total }, (_, index) => [index]) }));

      for (let i = 0; i < 2; ++i) {
        const rows = await read({ execute });
        expect(rows).toHaveLength(total);
        expect(rows[total - 1]).toEqual([total - 1]);
        await waitForEntries(shouldCache ? 1 : 0);
      }
      expect(execute).toHaveBeenCalledTimes(shouldCache ? 1 : 2);
    });

    it("does not cache a partial first response even when it satisfies the requested row count", async () => {
      const execute = vi.fn(async () => response({ data: [["value"]], status: DbResponseStatus.Partial }));
      const run = async () => read({ execute, options: { limit: { offset: 5, count: 1 } } });
      expect(await run()).toEqual([["value"]]);
      await waitForEntries(0);
      expect(await run()).toEqual([["value"]]);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("does not cache a partial result even when the final response is empty", async () => {
      const execute = vi.fn(async (request: DbQueryRequest) => {
        const offset = request.limit?.offset ?? 0;
        return offset === 0 ? response({ data: [[offset]], status: DbResponseStatus.Partial }) : response({ data: [] });
      });
      expect(await read({ execute })).toEqual([[0]]);
      await waitForEntries(0);
      expect(await read({ execute })).toEqual([[0]]);
      expect(execute).toHaveBeenCalledTimes(4);
    });

    it.each([2, 3])("streams all %i pages without looking up or storing subsequent pages", async (pages) => {
      const lookup = vi.spyOn(QueryCacheStorage, "lookup");
      const execute = vi.fn(async (request: DbQueryRequest) => {
        const offset = request.limit?.offset ?? 0;
        return response({ data: [[offset]], status: offset + 1 === pages ? DbResponseStatus.Done : DbResponseStatus.Partial });
      });
      const rows = Array.from({ length: pages }, (_, i) => [i]);
      for (let i = 0; i < 2; ++i) {
        expect(await read({ execute })).toEqual(rows);
        await waitForEntries(0);
      }
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledTimes(2 * pages);
    });

    it("does not read from or write to the cache on retry", async () => {
      const lookup = vi.spyOn(QueryCacheStorage, "lookup");
      const execute = vi.fn(async () => response({ data: [["retried"]] }));
      execute.mockResolvedValueOnce(response({ data: [], status: DbResponseStatus.QueueFull }));
      expect(await read({ execute })).toEqual([["retried"]]);
      await waitForEntries(0);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("caches an empty result", async () => {
      const empty = vi.fn(async () => response({ data: [] }));
      await read({ execute: empty });
      await waitForEntries(1);
      expect(await read({ execute: empty })).toEqual([]);
      expect(empty).toHaveBeenCalledTimes(1);
    });

    it("does not cache rows from a query cancelled after its first page", async () => {
      const cancelled = vi.fn(async (request: DbQueryRequest) => response({
        data: [["value"]],
        status: request.limit?.offset === 0 ? DbResponseStatus.Partial : DbResponseStatus.Cancel,
      }));
      await expect(read({ execute: cancelled })).rejects.toMatchObject({ errorNumber: DbResult.BE_SQLITE_INTERRUPT });
      await waitForEntries(0);
      await expect(read({ execute: cancelled })).rejects.toMatchObject({ errorNumber: DbResult.BE_SQLITE_INTERRUPT });
    });
  });

  describe("Result replay", () => {
    it("replays rows and metadata for a new reader", async () => {
      const rows = [["first"], ["second"]];
      const execute = vi.fn(async () => response({ data: rows }));
      expect(await read({ execute })).toEqual(rows);
      await waitForEntries(1);
      const warm = createReader({ execute });
      expect((await warm.getMetaData()).map((meta) => meta.name)).toEqual(["Value"]);
      expect(await warm.toArray()).toEqual(rows);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("replays the original blob after the caller modifies the decoded bytes", async () => {
      // ECSqlReader replaces the backend's Base64 string with a Uint8Array in the original row.
      // The cache needs to preserve the encoded value before that happens.
      const bytes = new Uint8Array([1, 2, 255]);
      const blob = Base64EncodedString.fromUint8Array(bytes);
      const execute = vi.fn(async () => response({ data: [[blob]] }));

      const [[decoded]] = await read({ execute });
      expect(decoded).toEqual(bytes);
      // Changing the caller's array must not change what the next reader gets from the cache.
      decoded.fill(0);
      await waitForEntries(1);

      expect(await read({ execute })).toEqual([[bytes]]);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("replays the original column definitions after the caller modifies them", async () => {
      const execute = vi.fn(async () => response({ data: [["first"]] }));
      const cold = createReader({ execute });
      const [column] = await cold.getMetaData();
      const jsonName = column.jsonName;
      column.jsonName = "mutated";
      await waitForEntries(1);

      const warm = createReader({ execute });
      expect((await warm.getMetaData())[0].jsonName).toBe(jsonName);
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe("Connection lifecycle", () => {
    it("refreshes the idle period on a cache hit", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(0);
      const execute = vi.fn(async () => response({ data: [["backend"]] }));
      await cacheResult();

      // Reading the result 1 ms after storing it should extend its lifetime by 1 ms.
      now.mockReturnValue(1);
      expect(await read({ execute })).toEqual([["cached"]]);

      now.mockReturnValue(MAX_IDLE_TIME_MS);
      // Simulate a version change to close the database at the original expiration time.
      storage.database!.dispatchEvent(new Event("versionchange"));
      // A different query reopens the database and triggers cleanup without refreshing the original result.
      await read({ execute, query: "SELECT 2" });
      // Once the new result is stored, both entries should exist because the original has 1 ms left.
      await waitForEntries(2);
      expect(await read({ execute })).toEqual([["cached"]]);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("uses the changeset at first execution, not reader creation", async () => {
      const execute = vi.fn(async () => response({ data: [[imodel.changeset.id]] }));
      await cacheResult();
      const reader = createReader({ execute });
      imodel.changeset = { id: "next" };
      expect(await reader.toArray()).toEqual([["next"]]);
      await waitForEntries(2);
      expect(await read({ execute })).toEqual([["next"]]);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("ignores the cached result if the changeset changes during lookup", async () => {
      const execute = vi.fn(async () => response({ data: [[imodel.changeset.id]] }));
      expect(await read({ execute })).toEqual([["changeset"]]);
      await waitForEntries(1);

      // Switch changesets after IndexedDB finds the original result but before the lookup completes.
      duringCacheHit(() => { imodel.changeset = { id: "next" }; });
      expect(await read({ execute })).toEqual([["next"]]);
      // The query spanned two changesets, so its backend response should not create a second entry.
      await waitForEntries(1);

      // Switching back should return the original cached rows without another backend request.
      imodel.changeset = { id: "changeset" };
      expect(await read({ execute })).toEqual([["changeset"]]);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("does not cache a response if the changeset changes during execution", async () => {
      const execute = vi.fn(async () => response({ data: [[imodel.changeset.id]] }));
      execute.mockImplementationOnce(async () => {
        imodel.changeset = { id: "next" };
        return response({ data: [["next"]] });
      });

      expect(await read({ execute })).toEqual([["next"]]);
      await waitForEntries(0);
      imodel.changeset = { id: "changeset" };
      expect(await read({ execute })).toEqual([["changeset"]]);
      await waitForEntries(1);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("skips storage when the changeset returns to its original ID even if the getter reuses one object", async () => {
      const sharedChangeset = { id: "a" };
      vi.spyOn(imodel, "changeset", "get").mockReturnValue(sharedChangeset);
      imodel.changeset = { ...sharedChangeset };

      const execute = vi.fn(async () => response({ data: [["last"]] }));
      execute.mockImplementationOnce(async () => {
        sharedChangeset.id = "b";
        imodel.changeset = { ...sharedChangeset };
        sharedChangeset.id = "a";
        imodel.changeset = { ...sharedChangeset };
        return response({ data: [["first"]] });
      });

      expect(await read({ execute })).toEqual([["first"]]);
      await waitForEntries(0);
      expect(await read({ execute })).toEqual([["last"]]);
      await waitForEntries(1);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("does not return cached rows if the connection closes before the query starts", async () => {
      await cacheResult();
      const execute = vi.fn(async () => response({ data: [], status: DbResponseStatus.NotOpen }));
      const reader = createReader({ execute });
      await imodel.close();
      expect(await reader.toArray()).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("does not replay a warm result when the connection closes during lookup", async () => {
      await cacheResult();
      const execute = vi.fn(async () => response({ data: [], status: DbResponseStatus.NotOpen }));
      duringCacheHit(() => vi.spyOn(imodel, "isOpen", "get").mockReturnValue(false));

      expect(await read({ execute })).toEqual([]);
      expect(imodel.isOpen).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe("Snapshot isolation", () => {
    const query = async (connection: IModelConnection) =>
      connection.createQueryReader("SELECT Value FROM Test", undefined, { cacheResults: true }).toArray();

    it("reuses results only within the same snapshot connection even when IDs match", async () => {
      const first = new TestSnapshot();
      const second = new TestSnapshot();
      const queryRows = mockQueryRows()
        .mockResolvedValueOnce(response({ data: [["first"]] }))
        .mockResolvedValueOnce(response({ data: [["second"]] }));
      await query(first);
      await waitForEntries(1);
      expect(await query(second)).toEqual([["second"]]);
      await waitForEntries(2);
      expect(await query(first)).toEqual([["first"]]);
      expect(await query(second)).toEqual([["second"]]);
      expect(queryRows).toHaveBeenCalledTimes(2);
      await first.close();
      await second.close();
    });

    it("does not share results between a snapshot and a checkpoint with the same IDs", async () => {
      const snapshot = new TestSnapshot();
      mockQueryRows()
        .mockResolvedValueOnce(response({ data: [["checkpoint"]] }))
        .mockResolvedValueOnce(response({ data: [["snapshot"]] }));
      await query(imodel);
      await waitForEntries(1);
      expect(await query(snapshot)).toEqual([["snapshot"]]);
      await waitForEntries(2);
      expect(await query(imodel)).toEqual([["checkpoint"]]);
      await snapshot.close();
    });

    it("removes only the closing snapshot's results", async () => {
      const first = new TestSnapshot();
      const second = new TestSnapshot();
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["value"]] }));
      await query(first);
      await query(second);
      await query(imodel);
      await waitForEntries(3);

      await first.close();
      await waitForEntries(2);
      queryRows.mockClear();
      await query(second);
      await query(imodel);
      expect(queryRows).not.toHaveBeenCalled();
      await second.close();
      await waitForEntries(1);
    });

    it("does not store snapshot rows delivered after close", async () => {
      const snapshot = new TestSnapshot();
      const put = vi.spyOn(IDBObjectStore.prototype, "put");
      mockQueryRows().mockImplementation(async () => {
        await snapshot.close();
        return response({ data: [["late"]] });
      });
      await query(snapshot);
      await waitForEntries(0);
      expect(put).not.toHaveBeenCalled();
    });
  });

  describe("Restart tokens", () => {
    const run = async ({ query, restartToken, cacheResults = true }: { query: string; restartToken: string; cacheResults?: boolean }) =>
      imodel.createQueryReader(query, undefined, { cacheResults, restartToken }).toArray();

    it.each([false, true])("cancels the first query when a second query reuses its restart token during cache lookup (second query cacheResults: %s)", async (cacheResults) => {
      // Warm the cache so SELECT 1 waits for its lookup instead of immediately contacting the backend.
      await cacheResult();
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["new"]] }));
      const started = deferred<void>();
      const miss = deferred<undefined>();
      vi.spyOn(QueryCacheStorage, "lookup").mockImplementationOnce(async () => {
        started.resolve();
        return miss.promise;
      });

      const first = run({ query: "SELECT 1", restartToken: "search" });
      await started.promise;

      // Keep SELECT 1 waiting while SELECT 2 runs to completion, with or without caching.
      const second = run({ query: "SELECT 2", restartToken: "search", cacheResults });
      expect(await second).toEqual([["new"]]);

      // A miss would normally send SELECT 1 to the backend. Since SELECT 2 reused the token,
      // SELECT 1 must be cancelled locally instead. Only SELECT 2 should have reached the backend.
      miss.resolve(undefined);
      await expect(first).rejects.toMatchObject({ errorNumber: DbResult.BE_SQLITE_INTERRUPT });
      expect(queryRows).toHaveBeenCalledTimes(1);
    });

    it("cancels a pending lookup even when its replacement is a cache hit", async () => {
      await cacheResult();
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["old"]] }));
      const search = { query: "SELECT Value FROM Test", restartToken: "search" };
      const first = run({ ...search, query: "SELECT 1" });
      const cancelled = expect(first).rejects.toMatchObject({ errorNumber: DbResult.BE_SQLITE_INTERRUPT });
      expect(await run(search)).toEqual([["cached"]]);
      await cancelled;
      expect(queryRows).not.toHaveBeenCalled();
    });

    it("reuses a warm result when a different restart token is pending", async () => {
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["cached"]] }));
      await run({ query: "SELECT 2", restartToken: "search" });
      await waitForEntries(1);

      const pending = deferred<DbQueryResponse>();
      queryRows.mockReturnValueOnce(pending.promise);
      const first = run({ query: "SELECT 1", restartToken: "search", cacheResults: false });
      expect(await run({ query: "SELECT 2", restartToken: "other" })).toEqual([["cached"]]);
      expect(queryRows).toHaveBeenCalledTimes(2);
      pending.resolve(response({ data: [] }));
      await first;
    });

    it("keeps a replacement backend request pending even after the cache wins", async () => {
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["backend"]] }));
      const search = { query: "SELECT 2", restartToken: "search" };
      // Cache SELECT 2 before starting any competing requests.
      queryRows.mockResolvedValueOnce(response({ data: [["cached"]] }));
      await run(search);
      await waitForEntries(1);
      queryRows.mockClear();

      const pending = deferred<DbQueryResponse>();
      const replacement = deferred<DbQueryResponse>();
      queryRows.mockReturnValueOnce(pending.promise).mockReturnValueOnce(replacement.promise);
      const first = run({ query: "SELECT 1", restartToken: "search", cacheResults: false });

      // SELECT 2 must reach the backend to cancel SELECT 1 because both use the same restart token.
      // The cache returns rows first, but the replacement request is still running.
      expect(await run(search)).toEqual([["cached"]]);
      expect(queryRows).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining(search));

      pending.resolve(response({ data: [], status: DbResponseStatus.Cancel }));
      await expect(first).rejects.toMatchObject({ errorNumber: DbResult.BE_SQLITE_INTERRUPT });

      // Only SELECT 1 has been cancelled. The next search must still contact the backend to cancel its replacement.
      expect(await run(search)).toEqual([["backend"]]);
      expect(queryRows).toHaveBeenCalledTimes(3);

      replacement.resolve(response({ data: [], status: DbResponseStatus.Cancel }));
      await replacement.promise;
      queryRows.mockClear();

      // No requests remain for this token, so the cache alone can serve the next search.
      expect(await run(search)).toEqual([["cached"]]);
      expect(queryRows).not.toHaveBeenCalled();
    });

    it("uses cached results after a query with the same restart token fails", async () => {
      const queryRows = mockQueryRows().mockResolvedValue(response({ data: [["cached"]] }));
      const search = { query: "SELECT 1", restartToken: "search" };
      await run(search);
      await waitForEntries(1);
      queryRows.mockRejectedValueOnce(new Error("query failed"));
      await expect(run({ query: "SELECT 2", restartToken: "search" })).rejects.toThrow("query failed");
      expect(await run(search)).toEqual([["cached"]]);
      expect(queryRows).toHaveBeenCalledTimes(2);
    });
  });

  describe("Cache and backend racing", () => {
    beforeEach(cacheResult);
    afterEach(() => { vi.useRealTimers(); });

    it("shares warm results across checkpoint connections", async () => {
      const second = new TestCheckpoint(imodel.iModelId);
      const reopened = expectDefined(QueryReaderCache.create({ imodel: second, hasPendingQueryForToken: () => false }));
      const execute = vi.fn(async () => response({ data: [["backend"]] }));
      expect(await read({ execute, queryCache: reopened })).toEqual([["cached"]]);
      expect(execute).not.toHaveBeenCalled();
      await second.close();
    });

    it("races concurrent reads until the first lookup completes after reopening IndexedDB", async () => {
      storage.database!.dispatchEvent(new Event("versionchange"));
      const backend = deferred<DbQueryResponse>();
      const execute = vi.fn<ReaderProps["execute"]>().mockReturnValue(backend.promise);
      let second: ReturnType<typeof read> | undefined;
      duringCacheHit(() => { second = read({ execute }); });
      expect(await read({ execute })).toEqual([["cached"]]);
      expect(await second).toEqual([["cached"]]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(storage.openSpy).toHaveBeenCalledTimes(2);

      backend.resolve(response({ data: [["backend"]] }));
      execute.mockClear();
      expect(await read({ execute })).toEqual([["cached"]]);
      expect(execute).not.toHaveBeenCalled();
    });

    it("does not start a delayed backend request after a warm hit", async () => {
      const execute = vi.fn(async () => response({ data: [["backend"]] }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      expect(await read({ execute })).toEqual([["cached"]]);
      await vi.advanceTimersByTimeAsync(warmLookupWaitMs);
      expect(execute).not.toHaveBeenCalled();
    });

    it("starts the backend immediately on a warm miss without waiting for the timeout", async () => {
      const execute = vi.fn(async () => response({ data: [["backend"]] }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      expect(await read({ execute, query: "SELECT 2" })).toEqual([["backend"]]);
      await vi.advanceTimersByTimeAsync(warmLookupWaitMs);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    async function startTimedOutQuery(query?: string) {
      const lookupReady = deferred<void>();
      const releaseLookup = deferred<void>();
      const lookup = QueryCacheStorage.lookup.bind(QueryCacheStorage);
      vi.spyOn(QueryCacheStorage, "lookup").mockImplementationOnce(async (key) => {
        const result = await lookup(key);
        lookupReady.resolve();
        await releaseLookup.promise;
        return result;
      });
      const backend = deferred<DbQueryResponse>();
      const execute = vi.fn<ReaderProps["execute"]>().mockReturnValue(backend.promise);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const rows = read({ execute, query });
      await lookupReady.promise;
      await vi.advanceTimersByTimeAsync(warmLookupWaitMs - 1);
      expect(execute).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(execute).toHaveBeenCalledTimes(1);
      return {
        rows, execute, finishLookup: releaseLookup.resolve,
        finishBackend: () => backend.resolve(response({ data: [["backend"]] })),
      };
    }

    it("returns a late cache hit if it beats the backend after timeout", async () => {
      const { rows, finishLookup, finishBackend, execute } = await startTimedOutQuery();
      finishLookup();
      expect(await rows).toEqual([["cached"]]);
      finishBackend();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("races the backend after a timeout until a timely lookup completes", async () => {
      // The cache hit arrives after the timeout but before the backend responds.
      // It can serve this query, but the next query shouldn't wait for IndexedDB.
      const { rows, finishLookup, finishBackend } = await startTimedOutQuery();
      finishLookup();
      expect(await rows).toEqual([["cached"]]);
      finishBackend();

      // Count only requests after the timeout. Hold their responses so the cache wins both races.
      const backend = deferred<DbQueryResponse>();
      const execute = vi.fn<ReaderProps["execute"]>().mockReturnValue(backend.promise);
      // Advance the clock during the first hit only. That lookup is still too slow to
      // trust, so the second read must also start the backend immediately.
      duringCacheHit(() => { elapsedMs += warmLookupWaitMs; });
      for (const attempt of [1, 2]) {
        const next = read({ execute });
        // Check before awaiting: the backend must already be running alongside the lookup.
        expect(execute).toHaveBeenCalledTimes(attempt);
        expect(await next).toEqual([["cached"]]);
      }
      backend.resolve(response({ data: [["backend"]] }));

      // The second lookup was fast, so the next cache hit should avoid a third backend call.
      expect(await read({ execute })).toEqual([["cached"]]);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("uses the running backend request on a late cache miss without storing its result", async () => {
      const store = vi.spyOn(QueryCacheStorage, "store");
      const { rows, finishLookup, finishBackend, execute } = await startTimedOutQuery("SELECT 2");
      finishLookup();
      await vi.advanceTimersByTimeAsync(0);
      finishBackend();
      expect(await rows).toEqual([["backend"]]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(store).not.toHaveBeenCalled();
    });

    it("returns the backend result without waiting for a timed-out lookup", async () => {
      const { rows, finishLookup, finishBackend, execute } = await startTimedOutQuery();
      finishBackend();
      expect(await rows).toEqual([["backend"]]);
      finishLookup();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("starts the backend immediately after the database closes during a lookup", async () => {
      duringCacheHit(() => storage.database!.dispatchEvent(new Event("versionchange")));
      const execute = vi.fn(async () => response({ data: [["backend"]] }));
      expect(await read({ execute })).toEqual([["cached"]]);
      expect(execute).not.toHaveBeenCalled();

      // Completing the old lookup should not make the next query wait for IndexedDB.
      const rows = read({ execute });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(await rows).toEqual([["backend"]]);
      await waitForEntries(1);
    });

    it("does not overwrite an existing cached result when the backend responds first", async () => {
      storage.database!.dispatchEvent(new Event("versionchange"));
      const store = vi.spyOn(QueryCacheStorage, "store");
      const execute = vi.fn(async () => response({ data: [["backend"]] }));
      expect(await read({ execute })).toEqual([["backend"]]);

      await waitForEntries(1);
      expect(store).not.toHaveBeenCalled();
      expect(await read({ execute })).toEqual([["cached"]]);
    });
  });

  describe("Error handling", () => {
    it.each(["cold", "warm"])("uses the backend once per page when hashing fails on a %s cache", async (state) => {
      if (state === "warm") {
        await cacheResult();
      }

      const warn = vi.spyOn(Logger, "logWarning").mockImplementation(() => {});
      const digest = vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new DOMException("Failed", "OperationError"));
      const execute = vi.fn(async (request: DbQueryRequest) => request.limit?.offset === 0
        ? response({ data: [["first"]], status: DbResponseStatus.Partial }) : response({ data: [["second"]] }));

      expect(await read({ execute })).toEqual([["first"], ["second"]]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(digest).toHaveBeenCalledTimes(1);
      if (state === "cold") {
        expect(execute).toHaveBeenCalledBefore(digest);
      }
      expect(warn).toHaveBeenCalledWith(FrontendLoggerCategory.IModelConnection, expect.any(String), { reason: "OperationError" });
      if (state === "warm") {
        expect(await read({ execute })).toEqual([["cached"]]);
        expect(execute).toHaveBeenCalledTimes(2);
      }
    });

    it("returns backend rows if storing fails", async () => {
      const warn = vi.spyOn(Logger, "logWarning").mockImplementation(() => {});
      const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
      const execute = vi.fn(async () => response({ data: [["value"]] }));
      expect(await read({ execute })).toEqual([["value"]]);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(FrontendLoggerCategory.IModelConnection, expect.any(String), { reason: "QuotaExceededError" }));
      put.mockRestore();
      expect(await read({ execute })).toEqual([["value"]]);
      await waitForEntries(1);
      expect(execute).toHaveBeenCalledTimes(2);
    });
  });
});
