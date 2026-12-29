/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectDefined } from "@itwin/core-bentley";
import {
  MAX_IDLE_TIME_MS, type QueryCacheKey,
  QueryCacheStorage, RESULT_INFO_STORE_NAME, ROWS_STORE_NAME,
} from "../internal/QueryCacheStorage";
import { isolateQueryCache, requestResult } from "./QueryCacheTestUtils";

describe("QueryCacheStorage", () => {
  let storage: ReturnType<typeof isolateQueryCache>;
  const key: QueryCacheKey = ["imodel", "changeset", "hash"];
  const columns = [{ className: "", accessString: "Value", jsonName: "value", name: "Value", typeName: "string", index: 0, generated: true, extendType: "" }];
  const result = { rows: JSON.stringify([["one"], ["two"]]), rowCount: 2, columns };

  beforeEach(() => {
    storage = isolateQueryCache();
  });

  afterEach(async () => {
    try {
      await storage.deleteDatabase();
    } finally {
      vi.restoreAllMocks();
    }
  });

  async function expectStoredKeys(keys: QueryCacheKey[]) {
    for (const store of [RESULT_INFO_STORE_NAME, ROWS_STORE_NAME]) {
      const transaction = expectDefined(storage.database).transaction(store);
      expect(await requestResult(transaction.objectStore(store).getAllKeys())).toEqual(keys);
    }
  }

  it("stores only the row count, columns and last use in the result information store", async () => {
    await QueryCacheStorage.store({ key, ...result });
    const transaction = expectDefined(storage.database).transaction(RESULT_INFO_STORE_NAME);
    const resultInfo = await requestResult(transaction.objectStore(RESULT_INFO_STORE_NAME).get(key));
    expect(resultInfo).toEqual({ rowCount: 2, columns, lastUsed: expect.any(Number) });
  });

  it("warms on a miss and resets when the database closes", async () => {
    expect(QueryCacheStorage.isWarm).toBe(false);
    expect(await QueryCacheStorage.lookup(key)).toBeUndefined();
    expect(QueryCacheStorage.isWarm).toBe(true);
    expectDefined(storage.database).dispatchEvent(new Event("versionchange"));
    expect(QueryCacheStorage.isWarm).toBe(false);
  });

  it("opens the database only once for concurrent lookups across iModels", async () => {
    await Promise.all([
      QueryCacheStorage.lookup(key),
      QueryCacheStorage.lookup(["other", "changeset", "hash"]),
    ]);
    expect(storage.openSpy).toHaveBeenCalledTimes(1);
  });

  it("persists rows and result information across database connections", async () => {
    await QueryCacheStorage.store({ key, ...result });
    expectDefined(storage.database).dispatchEvent(new Event("versionchange"));
    expect(await QueryCacheStorage.lookup(key)).toEqual({
      rows: result.rows, resultInfo: { rowCount: 2, columns, lastUsed: expect.any(Number) },
    });
    expect(QueryCacheStorage.isWarm).toBe(true);
  });

  it.each([RESULT_INFO_STORE_NAME, ROWS_STORE_NAME])("treats a result missing its record in %s as a miss", async (store) => {
    await QueryCacheStorage.store({ key, ...result });
    const transaction = expectDefined(storage.database).transaction(store, "readwrite");
    await requestResult(transaction.objectStore(store).delete(key));
    expect(await QueryCacheStorage.lookup(key)).toBeUndefined();
  });

  it("rolls back replacement rows when IndexedDB cannot clone the new column definitions", async () => {
    await QueryCacheStorage.store({ key, ...result });
    const original = await QueryCacheStorage.lookup(key);
    const uncloneable = new Proxy(columns, {});
    await expect(QueryCacheStorage.store({ key, rows: "[]", rowCount: 0, columns: uncloneable })).rejects.toMatchObject({ name: "DataCloneError" });
    expect(await QueryCacheStorage.lookup(key)).toEqual(original);
  });

  it("refreshes the last use without moving it backwards or changing the result", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    await QueryCacheStorage.store({ key, ...result });
    now.mockReturnValue(300);
    await QueryCacheStorage.recordHit(key);
    now.mockReturnValue(200);
    await QueryCacheStorage.recordHit(key);
    expect(await QueryCacheStorage.lookup(key)).toEqual({
      rows: result.rows, resultInfo: { rowCount: 2, columns, lastUsed: 300 },
    });
  });

  it("removes expired results across iModels only when the database reopens", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const other: QueryCacheKey = ["other", "changeset", "hash"];
    const recent: QueryCacheKey = ["imodel", "changeset", "recent"];
    await QueryCacheStorage.store({ key, ...result });
    await QueryCacheStorage.store({ key: other, ...result });
    now.mockReturnValue(1);
    await QueryCacheStorage.store({ key: recent, ...result });

    now.mockReturnValue(MAX_IDLE_TIME_MS);
    expect(await QueryCacheStorage.lookup(key)).toBeDefined();
    await expectStoredKeys([key, recent, other]);

    expectDefined(storage.database).dispatchEvent(new Event("versionchange"));
    expect(await QueryCacheStorage.lookup(key)).toBeUndefined();
    await expectStoredKeys([recent]);
  });

  it("clears only the selected snapshot's queries in both stores", async () => {
    const first: QueryCacheKey = ["imodel", "changeset", "snapshot", "hash1"];
    const second: QueryCacheKey = ["imodel", "changeset", "snapshot", "hash2"];
    const retained: QueryCacheKey[] = [
      key,
      ["imodel", "changeset", "snapshot2", "hash1"],
      ["imodel", "other", "snapshot", "hash1"],
      ["other", "changeset", "snapshot", "hash1"],
    ];
    for (const queryKey of [first, second, ...retained]) {
      await QueryCacheStorage.store({ key: queryKey, ...result });
    }
    await QueryCacheStorage.clearSnapshot({ iModelId: "imodel", changesetId: "changeset", snapshotId: "snapshot" });
    await expectStoredKeys(retained);
  });

  it("does not recreate deleted result information when a hit is recorded after snapshot cleanup", async () => {
    const snapshotKey: QueryCacheKey = ["imodel", "changeset", "snapshot", "hash"];
    await QueryCacheStorage.store({ key: snapshotKey, ...result });
    await QueryCacheStorage.clearSnapshot({ iModelId: "imodel", changesetId: "changeset", snapshotId: "snapshot" });

    // Simulate a hit before the snapshot closed whose lastUsed update arrives after cleanup.
    await QueryCacheStorage.recordHit(snapshotKey);
    const transaction = expectDefined(storage.database).transaction(RESULT_INFO_STORE_NAME);
    expect(await requestResult(transaction.objectStore(RESULT_INFO_STORE_NAME).get(snapshotKey))).toBeUndefined();
  });
});
