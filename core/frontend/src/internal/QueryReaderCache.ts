/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Guid, Logger } from "@itwin/core-bentley";
import { type DbQueryRequest, type DbQueryResponse, type DbRequestExecutor, DbResponseKind, DbResponseStatus, type QueryPropertyMetaData } from "@itwin/core-common";
import { FrontendLoggerCategory } from "../common/FrontendLoggerCategory";
import type { IModelConnection } from "../IModelConnection";

const databaseName = "itwinjs-query-cache";
const exclusiveRowLimit = 100_000;
const maxIdleTimeMs = 30 * 24 * 60 * 60 * 1000;

type Executor = DbRequestExecutor<DbQueryRequest, DbQueryResponse>;
/** [iModelId, changesetId, optional snapshot connection id, sha256(request)] */
type CacheKey = [string, string, string] | [string, string, string, string];

interface SnapshotScope {
  id: string;
  closed: boolean;
}

const snapshotScopes = new WeakMap<IModelConnection, SnapshotScope>();

interface CacheEntry {
  rowCount: number;
  meta: QueryPropertyMetaData[];
  lastUsed: number;
}

interface Recording extends Omit<CacheEntry, "lastUsed"> {
  key: CacheKey;
  signature: string;
  offset: number;
  nextCount: number;
  rowPages: string[];
  /** Resolves to the cached result if one existed; the backend may have answered first while racing the lookup. */
  cached: ReturnType<typeof lookup>;
}

/** Connections for which a lookup has completed, so IndexedDB is warm and lookups no longer race the backend. */
const warmConnections = new WeakSet<IModelConnection>();
let databasePromise: Promise<IDBDatabase | undefined> | undefined;
let unavailable = false;

function logCacheWarning(message: string, error: unknown) {
  // A JSON parse error can include part of the cached data in its message.
  Logger.logWarning(FrontendLoggerCategory.IModelConnection, `Query cache: ${message}`, { reason: error instanceof Error ? error.name : String(error) });
}

async function openDatabase(): Promise<IDBDatabase | undefined> {
  databasePromise ??= new Promise((resolve) => {
    const fail = (reason: unknown) => {
      unavailable = true;
      logCacheWarning("IndexedDB unavailable, caching disabled for this page", reason);
      resolve(undefined);
    };
    try {
      const request = indexedDB.open(databaseName, 3);
      request.onupgradeneeded = (event) => {
        if (event.oldVersion > 0) {
          // Earlier formats lack a last-use timestamp and cannot be expired reliably.
          request.result.deleteObjectStore("entries");
          request.result.deleteObjectStore("rows");
        }
        request.result.createObjectStore("entries").createIndex("lastUsed", "lastUsed");
        request.result.createObjectStore("rows");
      };
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail("blocked by another open version of the database");
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          databasePromise = undefined;
        };
        // Queue cleanup before the first lookup, including results for iModels not reopened this session.
        void removeIdleResults(database).catch((error) => logCacheWarning("failed to remove idle results", error));
        resolve(database);
      };
    } catch (error) {
      fail(error);
    }
  });
  return databasePromise;
}

async function run<T>(mode: IDBTransactionMode, action: (transaction: IDBTransaction) => () => T): Promise<T> {
  const database = await openDatabase();
  if (!database)
    throw new Error("Query cache unavailable");
  return runTransaction(database, mode, action);
}

async function runTransaction<T>(database: IDBDatabase, mode: IDBTransactionMode, action: (transaction: IDBTransaction) => () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(["entries", "rows"], mode);
    let result: () => T;
    transaction.oncomplete = () => resolve(result());
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error("Query cache transaction failed"));
    try {
      result = action(transaction);
    } catch (error) {
      transaction.abort();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function removeIdleResults(database: IDBDatabase) {
  const cutoff = Date.now() - maxIdleTimeMs;
  return runTransaction(database, "readwrite", (transaction) => {
    const entries = transaction.objectStore("entries");
    const rows = transaction.objectStore("rows");
    const request = entries.index("lastUsed").openKeyCursor(IDBKeyRange.upperBound(cutoff));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        entries.delete(cursor.primaryKey);
        rows.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    return () => undefined;
  });
}

// Different snapshots made from a briefcase can retain its iModel and changeset IDs.
function getSnapshotScope(imodel: IModelConnection, iModelId: string, changesetId: string): SnapshotScope {
  const existing = snapshotScopes.get(imodel);
  if (existing)
    return existing;

  const scope = { id: Guid.createValue(), closed: false };
  snapshotScopes.set(imodel, scope);
  imodel.onClose.addOnce(() => {
    scope.closed = true;
    void run("readwrite", (transaction) => {
      const prefix = [iModelId, changesetId, scope.id];
      const range = IDBKeyRange.bound(prefix, [...prefix, []]);
      transaction.objectStore("entries").delete(range);
      transaction.objectStore("rows").delete(range);
      return () => undefined;
    }).catch((error) => logCacheWarning("failed to clear snapshot results", error));
  });
  return scope;
}

/** Request fields that do not change which rows are returned. */
const ignoredRequestFields = ["restartToken", "cursorId", "includeMetaData", "priority", "quota", "delay", "suppressLogErrors"];

function fingerprint(request: DbQueryRequest, includeLimit: boolean): string {
  const value: Record<string, unknown> = { ...request };
  for (const field of ignoredRequestFields)
    delete value[field];
  if (!includeLimit)
    delete value.limit;
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item))
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
    return item;
  });
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function store({ key, rowPages, rowCount, meta, cached }: Recording, snapshot?: SnapshotScope) {
  if (await cached || snapshot?.closed)
    return;

  const rows = `[${rowPages.join(",")}]`;
  await run("readwrite", (transaction) => {
    transaction.objectStore("rows").put(rows, key);
    transaction.objectStore("entries").put({ rowCount, meta, lastUsed: Date.now() } satisfies CacheEntry, key);
    return () => undefined;
  });
}

async function recordHit(key: CacheKey) {
  const lastUsed = Date.now();
  return run("readwrite", (transaction) => {
    // Update only an existing entry: snapshot cleanup may have run since the lookup.
    const request = transaction.objectStore("entries").openCursor(key);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor)
        return;

      const entry: CacheEntry = cursor.value;
      if (entry.lastUsed < lastUsed)
        cursor.update({ ...entry, lastUsed });
    };
    return () => undefined;
  });
}

async function lookup(key: CacheKey): Promise<{ entry: CacheEntry, rows: DbQueryResponse["data"] } | undefined> {
  const cached = await run("readonly", (transaction) => {
    const entry = transaction.objectStore("entries").get(key) as IDBRequest<CacheEntry | undefined>;
    const rows = transaction.objectStore("rows").get(key) as IDBRequest<string | undefined>;
    return () => entry.result && rows.result ? { entry: entry.result, rows: rows.result } : undefined;
  });
  if (!cached || cached.entry.rowCount >= exclusiveRowLimit)
    return undefined;
  return { entry: cached.entry, rows: JSON.parse(cached.rows) };
}

/**
 * Caches complete results for immutable checkpoints and snapshots over either RPC or IPC.
 * Checkpoint results can be reused across sessions; snapshot results belong to one open connection.
 * @internal
 */
export function createQueryReaderCache(imodel: IModelConnection, backend: Executor): Executor {
  // Read-only briefcases can still observe edits from another connection.
  if (!imodel.isReadonly || (!imodel.isCheckpointConnection() && !imodel.isSnapshotConnection()) || !imodel.iModelId || !imodel.isOpen)
    return backend;
  if (unavailable || !globalThis.indexedDB || !globalThis.crypto?.subtle)
    return backend;

  const iModelId = imodel.iModelId;
  const changesetId = imodel.changeset.id ?? "";
  const snapshot = imodel.isSnapshotConnection() ? getSnapshotScope(imodel, iModelId, changesetId) : undefined;

  let recording: Recording | undefined;
  let oversizedCursorId: string | undefined;
  return {
    execute: async (request) => {
      if (!imodel.isOpen || snapshot?.closed)
        return backend.execute(request);

      // Do not start a new recording for the tail of an oversized result.
      if (request.cursorId !== undefined && request.cursorId === oversizedCursorId)
        return backend.execute(request);

      const signature = fingerprint(request, false);
      const offset = request.limit?.offset ?? 0;
      const count = request.limit?.count ?? -1;
      let pending: Promise<DbQueryResponse> | undefined;
      if (!recording || recording.signature !== signature || recording.offset + recording.rowCount !== offset || recording.nextCount !== count) {
        recording = undefined;
        // Until a lookup has completed for this connection (opening IndexedDB can be slow), query the backend at the
        // same time and use whichever answers first.
        if (!warmConnections.has(imodel))
          pending = (async () => backend.execute(request))();
        const digest = await hash(fingerprint(request, true));
        const key: CacheKey = snapshot ? [iModelId, changesetId, snapshot.id, digest] : [iModelId, changesetId, digest];
        const cachedPromise = lookup(key).then((result) => {
          warmConnections.add(imodel);
          return result;
        }, (error) => {
          logCacheWarning("lookup failed, querying backend", error);
          return undefined;
        });
        const cached = pending ? await Promise.race([cachedPromise, pending.then(() => undefined, () => undefined)]) : await cachedPromise;
        if (!imodel.isOpen || snapshot?.closed)
          return pending ?? backend.execute(request);
        if (cached) {
          void recordHit(key).catch((error) => logCacheWarning("failed to update result usage", error));
          return {
            data: cached.rows, meta: request.includeMetaData ? cached.entry.meta : [], rowCount: cached.rows.length,
            status: DbResponseStatus.Done, kind: DbResponseKind.ECSql,
            stats: { cpuTime: 0, totalTime: 0, memUsed: 0, prepareTime: 0, timeLimit: 0, memLimit: 0 },
          };
        }
        recording = { key, signature, offset, nextCount: count, rowCount: 0, rowPages: [], meta: [], cached: cachedPromise };
      }

      const current = recording;
      let response: DbQueryResponse;
      try {
        response = await (pending ?? backend.execute(request));
      } catch (error) {
        recording = undefined;
        throw error;
      }

      // The backend may omit `data`/`meta` (e.g. metadata is only sent with the first page).
      const data = response.data ?? [];
      if (response.status === DbResponseStatus.Done || response.status === DbResponseStatus.Partial) {
        current.rowCount += data.length;
        if (current.rowCount >= exclusiveRowLimit) {
          oversizedCursorId = request.cursorId;
          recording = undefined;
          return response;
        }
        if (data.length > 0) {
          try {
            // Snapshot the RPC rows before ECSqlReader decodes blobs in place. Drop the
            // surrounding brackets so nonempty pages can be joined into one JSON array.
            current.rowPages.push(JSON.stringify(data).slice(1, -1));
          } catch (error) {
            recording = undefined;
            logCacheWarning("failed to snapshot result", error);
            return response;
          }
        }
        if (response.meta?.length)
          current.meta = response.meta.map((column) => ({ ...column }));
        if (current.nextCount > 0)
          current.nextCount -= data.length;
        if (response.status === DbResponseStatus.Done || current.nextCount === 0) {
          recording = undefined;
          void store(current, snapshot).catch((error) => logCacheWarning("failed to store result", error));
        }
      } else if (data.length > 0 || ![DbResponseStatus.QueueFull, DbResponseStatus.Timeout, DbResponseStatus.ShuttingDown].includes(response.status)) {
        // Empty QueueFull/Timeout/ShuttingDown responses are retried by the reader with the same request; anything else is not cacheable.
        recording = undefined;
      }
      return response;
    },
  };
}
