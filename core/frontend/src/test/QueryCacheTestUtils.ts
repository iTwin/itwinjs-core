/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { vi } from "vitest";
import { Guid } from "@itwin/core-bentley";
import { DATABASE_NAME } from "../internal/QueryCacheStorage";

export function createQueryColumns() {
  return [{ className: "", accessString: "Value", jsonName: "value", name: "Value", typeName: "string", index: 0, generated: true, extendType: "" }];
}

export async function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(request.error?.message ?? "IndexedDB request failed"));
  });
}

/** Redirect only the query cache to a fresh IndexedDB database for this test. */
export function isolateQueryCache() {
  const testDatabaseName = `${DATABASE_NAME}-${Guid.createValue()}`;
  let database: IDBDatabase | undefined;
  const open = indexedDB.open.bind(indexedDB);
  const openSpy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
    if (name !== DATABASE_NAME) {
      return open(name, version);
    }
    const request = open(testDatabaseName, version);
    request.addEventListener("success", () => { database = request.result; });
    return request;
  });
  return {
    openSpy,
    get database() { return database; },
    async deleteDatabase() { await requestResult(indexedDB.deleteDatabase(testDatabaseName)); },
  };
}
