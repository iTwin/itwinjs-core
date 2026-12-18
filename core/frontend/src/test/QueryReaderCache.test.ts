/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeEvent, Guid, Logger } from "@itwin/core-bentley";
import { Base64EncodedString, type DbQueryRequest, type DbQueryResponse, DbResponseKind, DbResponseStatus, ECSqlReader, IModelReadRpcInterface, QueryBinder, QueryRowFormat } from "@itwin/core-common";
import { FrontendLoggerCategory } from "../common/FrontendLoggerCategory";
import { IModelConnection } from "../IModelConnection";
import { createQueryReaderCache } from "../internal/QueryReaderCache";

const cacheDatabaseName = "itwinjs-query-cache";

describe("query reader IndexedDB cache", () => {
  let imodel: IModelConnection;
  let testDatabaseName: string;
  let database: IDBDatabase | undefined;
  beforeEach(() => {
    imodel = {
      iModelId: Guid.createValue(), changeset: { id: "changeset" }, isOpen: true, isReadonly: true,
      isCheckpointConnection: () => true, isSnapshotConnection: () => false,
    } as unknown as IModelConnection;
    testDatabaseName = `${cacheDatabaseName}-${imodel.iModelId}`;
    database = undefined;
    const open = indexedDB.open.bind(indexedDB);
    vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      if (name !== cacheDatabaseName)
        return open(name, version);
      const request = open(testDatabaseName, version);
      request.addEventListener("success", () => { database = request.result; });
      return request;
    });
  });
  afterEach(async () => {
    try {
      await requestResult(indexedDB.deleteDatabase(testDatabaseName));
    } finally {
      vi.restoreAllMocks();
    }
  });

  async function requestResult<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error(request.error?.message ?? "IndexedDB request failed"));
    });
  }

  async function waitForEntries(count: number) {
    await vi.waitFor(async () => {
      expect(database).toBeDefined();
      // Queue behind pending lookups even when the expected entry count hasn't changed.
      const transaction = database!.transaction(["entries", "rows"], "readwrite");
      const counts = await Promise.all(["entries", "rows"].map(async (name) => requestResult(transaction.objectStore(name).count())));
      expect(counts).toEqual([count, count]);
    });
  }

  function response(data: unknown[][], status = DbResponseStatus.Done): DbQueryResponse {
    return {
      data, status, rowCount: data.length, kind: DbResponseKind.ECSql,
      meta: [{ className: "", accessString: "Value", jsonName: "value", name: "Value", typeName: "string", index: 0, generated: true, extendType: "" }],
      stats: { cpuTime: 1, totalTime: 1, memUsed: 1, prepareTime: 1, timeLimit: 0, memLimit: 0 },
    };
  }

  async function read(execute: (request: DbQueryRequest) => Promise<DbQueryResponse>, query = "SELECT Value FROM Test", binder?: QueryBinder, options?: object, connection = imodel) {
    return new ECSqlReader(createQueryReaderCache(connection, { execute }), query, binder, options).toArray();
  }

  it("only reads and writes the cache when the caller opts in, without forwarding the flag to RPC", async () => {
    Object.assign(imodel, { routingContext: { token: {} }, getRpcProps: () => ({ key: "" }) });
    class TestClient extends IModelReadRpcInterface { }
    const client = new TestClient();
    const queryRows = vi.spyOn(client, "queryRows").mockResolvedValue(response([["backend"]]));
    vi.spyOn(IModelReadRpcInterface, "getClientForRouting").mockReturnValue(client);
    const query = "SELECT Value FROM Test";
    const run = async (config?: IModelConnection.QueryReaderOptions) =>
      IModelConnection.prototype.createQueryReader.call(imodel, query, undefined, config).toArray();

    await run();
    await run({ cacheResults: false });
    expect(database).toBeUndefined();

    queryRows.mockResolvedValueOnce(response([["cached"]]));
    expect(await run({ cacheResults: true })).toEqual([["cached"]]);
    await waitForEntries(1);
    const entries = await requestResult(database!.transaction("entries").objectStore("entries").getAll());
    expect(entries).toEqual([{ rowCount: 1, meta: response([]).meta, lastUsed: expect.any(Number) }]);
    expect(await run()).toEqual([["backend"]]);
    expect(await run({ cacheResults: false })).toEqual([["backend"]]);
    expect(await run({ cacheResults: true })).toEqual([["cached"]]);
    expect(queryRows).toHaveBeenCalledTimes(5);
    for (const [, request] of queryRows.mock.calls)
      expect(request).not.toHaveProperty("cacheResults");
  });

  it.each([
    [99_999, 2],
    [100_000, 4],
    [100_001, 6],
  ])("streams all %i rows but caches only results below 100,000 rows", async (total, expectedBackendCalls) => {
    const execute = vi.fn(async (request: DbQueryRequest) => {
      const offset = request.limit?.offset ?? 0;
      const count = Math.min(50_000, total - offset);
      return response(Array.from({ length: count }, (_, index) => [offset + index]),
        offset + count === total ? DbResponseStatus.Done : DbResponseStatus.Partial);
    });

    for (let i = 0; i < 2; i++) {
      const rows = await read(execute);
      expect(rows).toHaveLength(total);
      expect(rows[total - 1]).toEqual([total - 1]);
      await waitForEntries(total < 100_000 ? 1 : 0);
    }
    expect(execute).toHaveBeenCalledTimes(expectedBackendCalls);
  });

  it("races the backend until the first lookup for a connection completes", async () => {
    await read(vi.fn(async () => response([["cached"]])));
    await waitForEntries(1);
    const reopened = { ...imodel } as IModelConnection;
    const slow = vi.fn(async () => new Promise<DbQueryResponse>((resolve) => setTimeout(() => resolve(response([["backend"]])), 200)));
    expect(await read(slow, undefined, undefined, undefined, reopened)).toEqual([["cached"]]);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(await read(slow, undefined, undefined, undefined, reopened)).toEqual([["cached"]]);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("does not store again when the backend wins the race for a cached result", async () => {
    await read(vi.fn(async () => response([["cached"]])));
    await waitForEntries(1);
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    const fast = vi.fn(async () => response([["backend"]]));
    expect(await read(fast, undefined, undefined, undefined, { ...imodel } as IModelConnection)).toEqual([["backend"]]);
    await waitForEntries(1);
    expect(put).not.toHaveBeenCalled();
  });

  it("replays paged results and metadata for a new reader", async () => {
    const execute = vi.fn(async (request: DbQueryRequest) => request.limit?.offset === 0
      ? response([["first"]], DbResponseStatus.Partial) : response([["second"]]));
    expect(await read(execute)).toEqual([["first"], ["second"]]);
    await waitForEntries(1);
    const warm = new ECSqlReader(createQueryReaderCache(imodel, { execute }), "SELECT Value FROM Test", undefined, { restartToken: "other" });
    expect((await warm.getMetaData()).map((meta) => meta.name)).toEqual(["Value"]);
    expect(await warm.step()).toBe(true);
    expect(warm.current.Value).toBe("first");
    expect(await warm.toArray()).toEqual([["second"]]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("stores backend blob strings and metadata before the reader or consumer can mutate them", async () => {
    const bytes = new Uint8Array([1, 2, 255]);
    const blob = Base64EncodedString.fromUint8Array(bytes);
    const lastValue = "second";
    const execute = vi.fn(async (request: DbQueryRequest) => request.limit?.offset === 0
      ? response([[blob]], DbResponseStatus.Partial) : { ...response([[lastValue]]), meta: [] });
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    const query = "SELECT Value FROM Test";

    const cold = new ECSqlReader(createQueryReaderCache(imodel, { execute }), query);
    expect(await cold.step()).toBe(true);
    const coldBlob: Uint8Array = cold.current.toArray()[0];
    expect(coldBlob).toEqual(bytes);
    coldBlob.fill(0);
    const [column] = await cold.getMetaData();
    const jsonName = column.jsonName;
    column.jsonName = "mutated";
    expect(await cold.toArray()).toEqual([[lastValue]]);
    await waitForEntries(1);

    expect(put).toHaveBeenCalledWith(JSON.stringify([[blob], [lastValue]]), expect.any(Array));
    const warm = new ECSqlReader(createQueryReaderCache(imodel, { execute }), query);
    expect((await warm.getMetaData()).map((meta) => meta.jsonName)).toEqual([jsonName]);
    expect(await warm.toArray()).toEqual([[bytes], [lastValue]]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("removes results unused for 30 days across iModels only when the cache opens", async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const day = 24 * 60 * 60 * 1000;
    const execute = vi.fn(async () => response([["value"]]));
    const other = { ...imodel, iModelId: Guid.createValue() } as IModelConnection;
    await read(execute, "SELECT 1");
    await read(execute, "SELECT 2", undefined, undefined, other);
    await waitForEntries(2);

    now.mockReturnValue(start + 1);
    await read(execute, "SELECT 3");
    await waitForEntries(3);
    now.mockReturnValue(start + 29 * day);
    await read(execute, "SELECT 1");
    expect(execute).toHaveBeenCalledTimes(3);

    now.mockReturnValue(start + 30 * day);
    await read(execute, "SELECT 1");
    await waitForEntries(3);
    database!.dispatchEvent(new Event("versionchange"));

    await read(execute, "SELECT 3");
    await waitForEntries(2);
    await read(execute, "SELECT 1");
    expect(execute).toHaveBeenCalledTimes(3);
    await read(execute, "SELECT 2", undefined, undefined, other);
    expect(execute).toHaveBeenCalledTimes(4);
    await waitForEntries(3);
  });

  it.each([1, 2])("discards v%i entries and rows and caches fresh results after upgrading", async (version) => {
    const query = "SELECT Value FROM Test";
    const legacy = response([["legacy"]]);
    const legacyKey = [Guid.createValue(), "changeset", "legacy"];
    const seed = indexedDB.open(testDatabaseName, version);
    seed.onupgradeneeded = () => {
      seed.result.createObjectStore("entries").put({ rowCount: legacy.rowCount, meta: legacy.meta }, legacyKey);
      seed.result.createObjectStore("rows").put(version === 1 ? legacy.data : JSON.stringify(legacy.data), legacyKey);
    };
    (await requestResult(seed)).close();

    const rows = [["fresh"]];
    const execute = vi.fn(async () => response(rows));
    expect(await read(execute, query)).toEqual(rows);
    expect(execute).toHaveBeenCalledTimes(1);

    await waitForEntries(1);
    const storeNames = ["entries", "rows"];
    const transaction = database!.transaction(storeNames, "readonly");
    const legacyRecords = await Promise.all(storeNames.map(async (name) => requestResult(transaction.objectStore(name).get(legacyKey))));
    expect(legacyRecords).toEqual([undefined, undefined]);

    expect(await read(execute, query)).toEqual(rows);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("handles responses without data or metadata", async () => {
    const execute = vi.fn(async (request: DbQueryRequest) => {
      if (request.limit?.offset === 0)
        return response([["first"]], DbResponseStatus.Partial);
      if (execute.mock.calls.length === 2)
        return { ...response([], DbResponseStatus.QueueFull), data: undefined } as unknown as DbQueryResponse;
      return { ...response([["second"]]), meta: undefined } as unknown as DbQueryResponse;
    });
    expect(await read(execute)).toEqual([["first"], ["second"]]);
    await waitForEntries(1);
    expect(await read(execute)).toEqual([["first"], ["second"]]);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("keeps bindings, row formats, limits and changesets separate", async () => {
    const execute = vi.fn(async () => response([["value"]]));
    const readWith = async (value: string, rowFormat = QueryRowFormat.UseECSqlPropertyIndexes, count = 10) =>
      read(execute, "SELECT ?", QueryBinder.from([value]), { rowFormat, limit: { count } });
    await readWith("one");
    await waitForEntries(1);
    await readWith("one");
    await readWith("two");
    await readWith("two", QueryRowFormat.UseECSqlPropertyNames);
    await readWith("two", QueryRowFormat.UseECSqlPropertyNames, 1);
    Object.assign(imodel.changeset, { id: "next" });
    await readWith("one");
    await waitForEntries(5);
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it("caches empty results but not interrupted ones", async () => {
    const empty = vi.fn(async () => response([]));
    await read(empty);
    await waitForEntries(1);
    await read(empty);
    expect(empty).toHaveBeenCalledTimes(1);

    const cancelled = vi.fn(async (request: DbQueryRequest) => response([["value"]], request.limit?.offset === 0 ? DbResponseStatus.Partial : DbResponseStatus.Cancel));
    await expect(read(cancelled, "SELECT 1")).rejects.toThrow();
    await expect(read(cancelled, "SELECT 1")).rejects.toThrow();
    expect(cancelled).toHaveBeenCalledTimes(4);
  });

  it("isolates snapshots with identical IDs and clears only the closing snapshot's entries", async () => {
    const snapshot = () => ({
      ...imodel, isCheckpointConnection: () => false, isSnapshotConnection: () => true, onClose: new BeEvent<(_imodel: IModelConnection) => void>(),
    }) as IModelConnection;
    const first = snapshot();
    const second = snapshot();
    const execute = vi.fn(async () => response([["checkpoint"]]));
    const query = async (connection: IModelConnection) => read(execute, undefined, undefined, undefined, connection);
    await query(imodel);
    await waitForEntries(1);
    execute.mockResolvedValueOnce(response([["first"]]));
    await query(first);
    await waitForEntries(2);
    expect(await query(first)).toEqual([["first"]]);
    execute.mockResolvedValueOnce(response([["second"]]));
    await query(second);
    await waitForEntries(3);
    expect(await query(second)).toEqual([["second"]]);

    first.onClose.raiseEvent(first);
    await waitForEntries(2);
    expect(await query(second)).toEqual([["second"]]);
    expect(await query(imodel)).toEqual([["checkpoint"]]);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("does not store snapshot rows delivered after close", async () => {
    const onClose = new BeEvent<(_imodel: IModelConnection) => void>();
    Object.assign(imodel, { isCheckpointConnection: () => false, isSnapshotConnection: () => true, onClose });
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    await read(async () => {
      onClose.raiseEvent(imodel);
      return response([["late"]]);
    });
    await waitForEntries(0);
    expect(put).not.toHaveBeenCalled();
  });

  it("does not replay a warm result when the connection closes before iteration", async () => {
    const execute = vi.fn(async () => response([["cached"]]));
    const query = "SELECT Value FROM Test";
    await read(execute, query);
    await waitForEntries(1);
    const reader = new ECSqlReader(createQueryReaderCache(imodel, { execute }), query);
    Object.assign(imodel, { isOpen: false });
    execute.mockResolvedValue(response([], DbResponseStatus.NotOpen));
    expect(await reader.toArray()).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("does not replay a warm result when the connection closes during lookup", async () => {
    const execute = vi.fn(async () => imodel.isOpen ? response([["cached"]]) : response([], DbResponseStatus.NotOpen));
    await read(execute);
    await waitForEntries(1);

    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementationOnce(function (this: IDBObjectStore, key) {
      const request = this.get(key);
      // Close after finding the entry but before the lookup transaction completes.
      request.onsuccess = () => {
        if (request.result !== undefined)
          Object.assign(imodel, { isOpen: false });
      };
      return request;
    });

    expect(await read(execute)).toEqual([]);
    expect(imodel.isOpen).toBe(false);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("bypasses briefcases even when opened read-only (isReadonly: %s)", (isReadonly) => {
    Object.assign(imodel, { isReadonly, isCheckpointConnection: () => false, isBriefcaseConnection: () => true });
    const delegate = { execute: async () => response([]) };
    expect(createQueryReaderCache(imodel, delegate)).toBe(delegate);
  });

  it("returns backend rows if storing fails", async () => {
    const warn = vi.spyOn(Logger, "logWarning").mockImplementation(() => {});
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
    const execute = vi.fn(async () => response([["value"]]));
    expect(await read(execute)).toEqual([["value"]]);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(FrontendLoggerCategory.IModelConnection, "Query cache: failed to store result", { reason: "QuotaExceededError" }));
    put.mockRestore();
    expect(await read(execute)).toEqual([["value"]]);
    await waitForEntries(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
