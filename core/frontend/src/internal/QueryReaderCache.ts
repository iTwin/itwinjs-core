/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { BeDuration, Guid } from "@itwin/core-bentley";
import {
  type ChangesetIdWithIndex, DbQueryError, type DbQueryRequest, type DbQueryResponse,
  type DbRequestExecutor, DbResponseKind, DbResponseStatus,
  type QueryPropertyMetaData,
} from "@itwin/core-common";
import type { IModelConnection } from "../IModelConnection";
import {
  logCacheWarning,
  type QueryCacheKey,
  QueryCacheStorage,
  warmLookupWaitMs,
} from "./QueryCacheStorage";

/**
 * Results containing this many rows or more are not cached to limit memory use during serialization and replay.
 * @internal
 */
export const exclusiveRowLimit = 100_000;

/**
 * Minimum time from backend request dispatch to response, including network latency but excluding time waiting for IndexedDB.
 * @internal
 */
export const minBackendResponseTimeMs = 20;

type Executor = DbRequestExecutor<DbQueryRequest, DbQueryResponse>;

interface QueryReaderCacheProps {
  imodel: IModelConnection;
  hasPendingQueryForToken: (token: string) => boolean;
}

/** Request fields that do not change which rows are returned. */
const ignoredRequestFields = ["restartToken", "cursorId", "includeMetaData", "priority", "quota", "delay", "suppressLogErrors"];

function fingerprint(request: DbQueryRequest): string {
  const value: Record<string, unknown> = { ...request };
  for (const field of ignoredRequestFields) {
    delete value[field];
  }
  return JSON.stringify(value, (_key, item) => {
    const shouldSortKeys = item !== null && typeof item === "object" && !Array.isArray(item);
    if (shouldSortKeys) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
    }
    return item;
  });
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function lookup(key: QueryCacheKey): Promise<{ columns: QueryPropertyMetaData[], rows: DbQueryResponse["data"] } | undefined> {
  const cached = await QueryCacheStorage.lookup(key);
  const missingOrTooLarge = !cached || cached.resultInfo.rowCount >= exclusiveRowLimit;
  if (missingOrTooLarge) {
    return undefined;
  }
  return { columns: cached.resultInfo.columns, rows: JSON.parse(cached.rows) };
}

function startBackend(executeBackend: () => Promise<DbQueryResponse>) {
  const response = executeBackend();
  // Observe rejections immediately, even while hashing. Awaiting response still propagates the error.
  const finished = response.then(() => undefined, () => undefined);
  return { response, finished };
}

async function raceCacheAndBackend({ cacheRequest, immediateBackendRequest, executeBackend }: {
  cacheRequest: ReturnType<typeof lookup>;
  immediateBackendRequest?: ReturnType<typeof startBackend>;
  executeBackend: () => Promise<DbQueryResponse>;
}) {
  let backend = immediateBackendRequest;
  // Before writing backend rows, we wait for the lookup to confirm they aren't already cached.
  // If a warm lookup is still pending after the wait, skip the write for this request rather
  // than hold those rows in memory indefinitely. The lookup can still return a hit before the backend.
  let allowCacheWrite = true;
  if (!backend) {
    // Distinguish a completed miss from a lookup still pending when the wait ends.
    const result = await BeDuration.race(warmLookupWaitMs, cacheRequest.then((hit) => ({ hit })));
    if (result) {
      return { cached: result.hit, backendRequest: undefined, allowCacheWrite };
    }
    QueryCacheStorage.onLookupTimeout();
    allowCacheWrite = false;
    backend = startBackend(executeBackend);
  }

  const cached = await Promise.race([cacheRequest, backend.finished]);
  return { cached, backendRequest: backend.response, allowCacheWrite };
}

/**
 * Caches checkpoint and snapshot results only when the first backend response is `Done`.
 * Checkpoint results can be reused across sessions; snapshot results belong to one open connection.
 * @internal
 */
export class QueryReaderCache {
  readonly #imodel: IModelConnection;
  readonly #iModelId: string;
  readonly #hasPendingQueryForToken: QueryReaderCacheProps["hasPendingQueryForToken"];
  readonly #pendingQueries = new Map<string, DbQueryRequest>();
  readonly #snapshotId?: string;
  readonly #removeChangesetListener: () => void;
  #currentChangeset: ChangesetIdWithIndex;
  #closed = false;

  private constructor({ imodel, iModelId, hasPendingQueryForToken }: QueryReaderCacheProps & { iModelId: string }) {
    this.#imodel = imodel;
    this.#iModelId = iModelId;
    this.#hasPendingQueryForToken = hasPendingQueryForToken;

    // Snapshots of the same briefcase can include different local edits but share the same iModel and changeset IDs.
    // Keep cached results separate for each snapshot connection.
    if (imodel.isSnapshotConnection()) {
      this.#snapshotId = Guid.createValue();
    }

    // Copy each changeset so even a change from A to B and back to A invalidates in-flight readers.
    this.#currentChangeset = { ...imodel.changeset };
    this.#removeChangesetListener = imodel.onChangesetChanged.addListener(() => {
      this.#currentChangeset = { ...imodel.changeset };
    });
  }

  public static create({ imodel, hasPendingQueryForToken }: QueryReaderCacheProps): QueryReaderCache | undefined {
    // Only open, read-only connections to immutable data are eligible for caching:
    // - Checkpoints represent a fixed Hub version, so results can be reused across connections.
    // - Snapshots are fixed while open, but their IDs may not uniquely identify the file. Cache per connection only.
    // - Briefcases are excluded because local edits can change results without advancing the changeset.
    //   Even read-only briefcases can observe another connection's edits via watchForChanges.
    // - Blank connections are excluded because they have no iModel to query.
    const isImmutable = imodel.isReadonly && (imodel.isCheckpointConnection() || imodel.isSnapshotConnection());
    const { iModelId } = imodel;
    const canCacheQueries = isImmutable && !!iModelId && imodel.isOpen && QueryCacheStorage.isAvailable;
    if (!canCacheQueries) {
      return undefined;
    }

    return new QueryReaderCache({ imodel, iModelId, hasPendingQueryForToken });
  }

  public onIModelConnectionClose(): void {
    this.#closed = true;
    this.#removeChangesetListener();
    if (!this.#snapshotId) {
      return;
    }

    void QueryCacheStorage.clearSnapshot({ iModelId: this.#iModelId, changesetId: this.#currentChangeset.id, snapshotId: this.#snapshotId })
      .catch((error) => logCacheWarning({ message: "failed to clear snapshot results", error }));
  }

  async #store({ key, response, cached }: { key: QueryCacheKey; response: DbQueryResponse; cached: ReturnType<typeof lookup> }) {
    // Copy the result before ECSqlReader decodes blobs in place or the caller modifies column definitions.
    const rows = JSON.stringify(response.data ?? []);
    const rowCount = response.data?.length ?? 0;
    const columns = response.meta?.map((column) => ({ ...column })) ?? [];

    // The backend may have won the race against a cache hit.
    const alreadyCached = (await cached) !== undefined;
    const snapshotClosed = this.#snapshotId !== undefined && this.#closed;
    const shouldSkipWrite = alreadyCached || snapshotClosed;
    if (shouldSkipWrite) {
      return;
    }

    await QueryCacheStorage.store({ key, rows, rowCount, columns });
  }

  get #isConnectionActive(): boolean {
    return !this.#closed && this.#imodel.isOpen;
  }

  /** An uncached request can supersede a pending query before it reaches the backend. */
  public cancelPendingQuery(restartToken: string): void {
    this.#pendingQueries.delete(restartToken);
  }

  public createExecutor(backend: Executor): Executor {
    let isFirstRequest = true;
    const execute = async (request: DbQueryRequest): Promise<DbQueryResponse> => {
      // Retries, later pages and requests after a reader reset go straight to the backend.
      const canUseCache = isFirstRequest && this.#isConnectionActive && QueryCacheStorage.isAvailable;
      isFirstRequest = false;
      if (!canUseCache) {
        return backend.execute(request);
      }

      const { restartToken } = request;
      if (restartToken !== undefined) {
        this.#pendingQueries.set(restartToken, request);
      }
      // Only the latest query for a restart token may contact the backend or return cached rows.
      // The connection tracks pending backend requests even if the cache responds first.
      const checkAndClearPendingQuery = () => {
        if (restartToken === undefined) {
          return;
        }
        if (this.#pendingQueries.get(restartToken) !== request) {
          DbQueryError.throwIfError({ status: DbResponseStatus.Cancel }, request);
        }
        this.#pendingQueries.delete(restartToken);
      };

      const initialChangeset = this.#currentChangeset;
      const isReaderCurrent = () => this.#isConnectionActive && this.#currentChangeset === initialChangeset;
      let backendResponseTimeMs = 0;
      const executeBackend = async () => {
        checkAndClearPendingQuery();
        const start = performance.now();
        const result = await backend.execute(request);
        backendResponseTimeMs = performance.now() - start;
        return result;
      };

      const hasPendingQueryForToken = restartToken !== undefined && this.#hasPendingQueryForToken(restartToken);
      const requestBackendImmediately = !QueryCacheStorage.isWarm || hasPendingQueryForToken;
      const immediateBackendRequest = requestBackendImmediately ? startBackend(executeBackend) : undefined;
      let requestHash: string;
      try {
        requestHash = await hash(fingerprint(request));
      } catch (error) {
        logCacheWarning({ message: "failed to hash query, using backend", error });
        return immediateBackendRequest?.response ?? executeBackend();
      }
      const key: QueryCacheKey = this.#snapshotId
        ? [this.#iModelId, initialChangeset.id, this.#snapshotId, requestHash]
        : [this.#iModelId, initialChangeset.id, requestHash];
      const cacheRequest = lookup(key).catch((error) => {
        logCacheWarning({ message: "lookup failed, querying backend", error });
        return undefined;
      });

      const { cached, backendRequest, allowCacheWrite } = await raceCacheAndBackend({ cacheRequest, immediateBackendRequest, executeBackend });
      if (!isReaderCurrent()) {
        return backendRequest ?? executeBackend();
      }
      if (cached) {
        if (!backendRequest) {
          checkAndClearPendingQuery();
        }
        void backendRequest?.catch((error) => logCacheWarning({ message: "backend request failed after cache hit", error }));
        void QueryCacheStorage.recordHit(key).catch((error) => logCacheWarning({ message: "failed to update result usage", error }));
        return {
          data: cached.rows, meta: request.includeMetaData ? cached.columns : [], rowCount: cached.rows.length,
          status: DbResponseStatus.Done, kind: DbResponseKind.ECSql,
          stats: { cpuTime: 0, totalTime: 0, memUsed: 0, prepareTime: 0, timeLimit: 0, memLimit: 0 },
        };
      }

      const response = await (backendRequest ?? executeBackend());
      const rowCount = response.data?.length ?? 0;
      const shouldCache = response.status === DbResponseStatus.Done
        && rowCount < exclusiveRowLimit
        && backendResponseTimeMs >= minBackendResponseTimeMs
        && allowCacheWrite
        && isReaderCurrent();
      if (shouldCache) {
        void this.#store({ key, response, cached: cacheRequest }).catch((error) => logCacheWarning({ message: "failed to store result", error }));
      }
      return response;
    };
    return { execute };
  }
}
