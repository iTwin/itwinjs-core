/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Logger } from "@itwin/core-bentley";
import type { QueryPropertyMetaData } from "@itwin/core-common";
import { FrontendLoggerCategory } from "../common/FrontendLoggerCategory";

/** @internal */
export const DATABASE_NAME = "itwinjs-query-result-cache";
/** @internal */
export const RESULT_INFO_STORE_NAME = "resultInfo";
/** @internal */
export const ROWS_STORE_NAME = "rows";

// Bump the version and discard old entries if changes to row encoding, metadata, query fingerprints
// or execution semantics could make replay differ from a fresh query, even if the schema is unchanged.
const DATABASE_VERSION = 1;
const LAST_USED_INDEX_NAME = "lastUsed";

/**
 * On open, remove results unused for this long since storage or the last hit.
 * @internal
 */
export const MAX_IDLE_TIME_MS = 30 * 24 * 60 * 60 * 1000;

/** Time to wait for a warm IndexedDB lookup before racing it against the backend.
 * @internal
 */
export const warmLookupWaitMs = 1000;

/** [iModelId, changesetId, optional snapshot connection id, sha256(request)]
 * @internal
 */
export type QueryCacheKey = [string, string, string] | [string, string, string, string];

interface CachedResultInfo {
  rowCount: number;
  columns: QueryPropertyMetaData[];
  lastUsed: number;
}

type StoreProps = Omit<CachedResultInfo, "lastUsed"> & { key: QueryCacheKey; rows: string };

interface TransactionProps<T> {
  mode: IDBTransactionMode;
  action: (transaction: IDBTransaction) => () => T;
}

/** @internal */
export function logCacheWarning({ message, error }: { message: string; error: unknown }) {
  // A JSON parse error can include part of the cached data in its message.
  Logger.logWarning(FrontendLoggerCategory.IModelConnection, `Query cache: ${message}`, { reason: error instanceof Error ? error.name : String(error) });
}

/** IndexedDB storage shared by all query reader caches on this page.
 * @internal
 */
export class QueryCacheStorage {
  static #databasePromise?: Promise<IDBDatabase | undefined>;
  static #isWarm = false;
  static #unavailable = false;

  private constructor() { }

  /** True after a timely lookup (hit or miss) on the current database connection. */
  public static get isWarm(): boolean { return this.#isWarm; }

  public static onLookupTimeout(): void {
    this.#isWarm = false;
  }

  public static get isAvailable(): boolean {
    try {
      return !this.#unavailable && !!globalThis.indexedDB && !!globalThis.crypto?.subtle;
    } catch (error) {
      this.#disable(error);
      return false;
    }
  }

  static #disable(error: unknown) {
    this.#unavailable = true;
    logCacheWarning({ message: "IndexedDB unavailable, caching disabled for this page", error });
  }

  static async #openDatabase(): Promise<IDBDatabase | undefined> {
    this.#databasePromise ??= new Promise((resolve) => {
      const fail = (reason: unknown) => {
        this.#disable(reason);
        resolve(undefined);
      };
      try {
        const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        // IndexedDB runs this callback when creating the database or upgrading to a higher version.
        request.onupgradeneeded = () => {
          // IndexedDB updates entire objects, not individual properties.
          // Store result information separately from the rows so updating lastUsed on every
          // cache hit doesn't require rewriting potentially several megabytes of rows.
          // Index lastUsed to efficiently find results unused for 30 days.
          request.result.createObjectStore(RESULT_INFO_STORE_NAME).createIndex(LAST_USED_INDEX_NAME, "lastUsed");
          request.result.createObjectStore(ROWS_STORE_NAME);
        };
        request.onerror = () => fail(request.error);
        request.onblocked = () => fail("blocked by another open version of the database");
        request.onsuccess = () => {
          const database = request.result;
          database.onversionchange = () => {
            database.close();
            this.#databasePromise = undefined;
            this.#isWarm = false;
          };
          // Queue cleanup before the first lookup, including results for iModels not reopened this session.
          void this.#removeIdleResults(database).catch((error) => logCacheWarning({ message: "failed to remove idle results", error }));
          resolve(database);
        };
      } catch (error) {
        fail(error);
      }
    });
    return this.#databasePromise;
  }

  static async #run<T>(props: TransactionProps<T>): Promise<T> {
    const database = await this.#openDatabase();
    if (!database) {
      throw new Error("Query cache unavailable");
    }
    return this.#runTransaction({ database, ...props });
  }

  static async #runTransaction<T>({ database, mode, action }: TransactionProps<T> & { database: IDBDatabase }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // Give the transaction access to result information ("resultInfo") and serialized rows ("rows").
      // "readonly" lets a lookup read both from a consistent snapshot. "readwrite" also allows changes
      // to both stores, so if writing the result information fails, IndexedDB rolls back the rows too.
      const transaction = database.transaction([RESULT_INFO_STORE_NAME, ROWS_STORE_NAME], mode);
      let result: () => T;
      transaction.oncomplete = () => resolve(result());
      const onFailure = () => reject(transaction.error ?? new Error("Query cache transaction failed"));
      transaction.onabort = onFailure;
      transaction.onerror = onFailure;
      try {
        // The action queues asynchronous IndexedDB requests and returns a function to read their results.
        // Call that function in oncomplete, when all requests have succeeded and the transaction has committed.
        result = action(transaction);
      } catch (error) {
        transaction.abort();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  static async #removeIdleResults(database: IDBDatabase) {
    const cutoff = Date.now() - MAX_IDLE_TIME_MS;
    return this.#runTransaction({
      database,
      mode: "readwrite",
      action: (transaction) => {
        const resultInfoStore = transaction.objectStore(RESULT_INFO_STORE_NAME);
        const rows = transaction.objectStore(ROWS_STORE_NAME);
        const request = resultInfoStore.index(LAST_USED_INDEX_NAME).openKeyCursor(IDBKeyRange.upperBound(cutoff));
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) {
            resultInfoStore.delete(cursor.primaryKey);
            rows.delete(cursor.primaryKey);
            cursor.continue();
          }
        };
        return () => undefined;
      },
    });
  }

  public static async clearSnapshot({ iModelId, changesetId, snapshotId }: { iModelId: string; changesetId: string; snapshotId: string }): Promise<void> {
    const prefix = [iModelId, changesetId, snapshotId];
    return this.#run({
      mode: "readwrite",
      action: (transaction) => {
        // IndexedDB sorts arrays after strings, so [] sorts after every request hash.
        // For prefix ["imodel1", "cs1", "snapshotA"], the range includes
        // ["imodel1", "cs1", "snapshotA", "hash1"] and ["imodel1", "cs1", "snapshotA", "hash2"],
        // but not ["imodel1", "cs1", "snapshotB", "hash1"].
        const range = IDBKeyRange.bound(prefix, [...prefix, []]);
        transaction.objectStore(RESULT_INFO_STORE_NAME).delete(range);
        transaction.objectStore(ROWS_STORE_NAME).delete(range);
        return () => undefined;
      },
    });
  }

  public static async store({ key, rows, rowCount, columns }: StoreProps): Promise<void> {
    return this.#run({
      mode: "readwrite",
      action: (transaction) => {
        transaction.objectStore(ROWS_STORE_NAME).put(rows, key);
        transaction.objectStore(RESULT_INFO_STORE_NAME).put({ rowCount, columns, lastUsed: Date.now() } satisfies CachedResultInfo, key);
        return () => undefined;
      },
    });
  }

  public static async recordHit(key: QueryCacheKey): Promise<void> {
    const lastUsed = Date.now();
    return this.#run({
      mode: "readwrite",
      action: (transaction) => {
        // Update only an existing result: snapshot cleanup may have run since the lookup.
        const request = transaction.objectStore(RESULT_INFO_STORE_NAME).openCursor(key);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            return;
          }

          const resultInfo: CachedResultInfo = cursor.value;
          if (resultInfo.lastUsed < lastUsed) {
            cursor.update({ ...resultInfo, lastUsed });
          }
        };
        return () => undefined;
      },
    });
  }

  public static async lookup(key: QueryCacheKey): Promise<{ resultInfo: CachedResultInfo, rows: string } | undefined> {
    const start = performance.now();
    return this.#run({
      mode: "readonly",
      action: (transaction) => {
        const databasePromise = this.#databasePromise;
        const resultInfo = transaction.objectStore(RESULT_INFO_STORE_NAME).get(key) as IDBRequest<CachedResultInfo | undefined>;
        const rows = transaction.objectStore(ROWS_STORE_NAME).get(key) as IDBRequest<string | undefined>;
        return () => {
          // Neither a late transaction nor one from a closed database should restore the warm wait.
          if (databasePromise === this.#databasePromise && performance.now() - start < warmLookupWaitMs) {
            this.#isWarm = true;
          }
          return resultInfo.result && rows.result ? { resultInfo: resultInfo.result, rows: rows.result } : undefined;
        };
      },
    });
  }
}
