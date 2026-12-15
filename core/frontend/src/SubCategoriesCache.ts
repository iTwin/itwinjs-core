/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { assert, BeEvent, CompressedId64Set, Id64, Id64Arg, Id64Set, Id64String, OrderedId64Iterable } from "@itwin/core-bentley";
import { SubCategoryAppearance, SubCategoryResultRow } from "@itwin/core-common";
import type { IModelConnection } from "./IModelConnection";

/** A cancelable paginated request for subcategory information.
 * @see SubCategoriesCache
 * @internal
 */
export interface SubCategoriesRequest {
  /** The Ids of any categories which were requested but were not yet loaded. */
  readonly missingCategoryIds: Id64Set;
  /** A promise which resolves to true when all of the requested categories have been loaded, or to false if not all categories were loaded.
   * Categories may fail to load if the request is explicitly canceled, if the IModelConnection is closed before all categories are loaded, or if the query fails.
   */
  readonly promise: Promise<boolean>;
  /** Cancels the request. */
  cancel(): void;
}

/** A request for some categories, shared by every caller that needs any of them while it is in flight. */
interface SharedRequest {
  readonly promise: Promise<void>;
  readonly cancel: () => void;
  subscribers: number;
}

/** A cache of information about the subcategories contained within an [[IModelConnection]]. It is populated on demand.
 * @internal
 */
export class SubCategoriesCache {
  private readonly _byCategoryId = new Map<string, Id64Set>();
  private readonly _appearances = new Map<string, SubCategoryAppearance>();
  private readonly _staleCategoryIds = new Set<string>();
  private readonly _inFlight = new Map<Id64String, SharedRequest>();
  private readonly _imodel: IModelConnection;
  private _invalidationGeneration = 0;

  private readonly _onChanged = new BeEvent<() => void>();
  private readonly _onLoaded = new BeEvent<(categoryIds: Iterable<Id64String>) => void>();

  public constructor(imodel: IModelConnection) {
    this._imodel = imodel;
  }

  public attachToBriefcase(imodel: IModelConnection): void {
    // We want to do this in the constructor but can't, because IModelConnection.subcategories is initialized before
    // BriefcaseConnection.txns.
    assert(imodel === this._imodel);
    assert(imodel.isBriefcaseConnection());
    imodel.txns.onElementsChanged.addListener((changes) => {
      const affectedSubCategories = new Set<string>();
      const affectedCategories = new Set<string>();
      let invalidateAllCategories = false;
      let changed = false;
      for (const change of changes) {
        if (change.metadata.is("BisCore:Category")) {
          if (change.type === "deleted") {
            this.deleteCategory(change.id);
            changed = true;
          }
        } else if (change.metadata.is("BisCore:SubCategory")) {
          if (change.type === "inserted") {
            // We don't know to which category the subcategory belongs, so every cached category may be stale.
            invalidateAllCategories = true;
            changed = true;
            continue;
          }

          affectedSubCategories.add(change.id);
        }
      }

      if (invalidateAllCategories) {
        this.markAllCategoriesStale();
      } else if (affectedSubCategories.size > 0) {
        for (const [catId, subCatIds] of this._byCategoryId) {
          for (const subCatId of affectedSubCategories) {
            if (subCatIds.has(subCatId)) {
              affectedCategories.add(catId);
              changed = true;
              affectedSubCategories.delete(subCatId);
              break;
            }
          }
        }

        if (affectedCategories.size > 0)
          this.markCategoriesStale(affectedCategories);

        // If any affected subcategories were NOT found in cache and categories are currently stale,
        // bump generation to invalidate in-flight reload queries that may return stale data.
        if (affectedSubCategories.size > 0 && this.hasStaleCategories()) {
          changed = true;
        }
      }

      if (changed) {
        this.invalidateRequests();
        this._onChanged.raiseEvent();
      }
    });
  }
  /** Register a listener to be notified when transaction changes invalidate cached subcategory information.
   * @internal
   */
  public addChangedListener(listener: () => void): () => void { return this._onChanged.addListener(listener); }
  /** Register a listener to be notified with the Ids of categories whose subcategory information was just published to the cache.
   * @internal
   */
  public addLoadedListener(listener: (categoryIds: Iterable<Id64String>) => void): () => void { return this._onLoaded.addListener(listener); }

  /** Get the Ids of all subcategories belonging to the category with the specified Id, or undefined if no such information is present.
   * Reloading a category replaces its set, so callers can detect republished categories by the identity of the returned set.
   */
  public getSubCategories(categoryId: string): Id64Set | undefined { return this._byCategoryId.get(categoryId); }

  /** Get the base appearance of the subcategory with the specified Id, or undefined if no such information is present. */
  public getSubCategoryAppearance(subCategoryId: Id64String): SubCategoryAppearance | undefined { return this._appearances.get(subCategoryId.toString()); }

  /** Request that the subcategory information for all of the specified categories is loaded.
   * If all such information has already been loaded, returns undefined.
   * Otherwise, returns a cancellable request object containing the set of categories still to be loaded and a promise that settles once they have been loaded.
   * Categories already being loaded by an earlier request share that request; the rest are loaded by a new one.
   * Canceling detaches only this caller - an underlying request is canceled once none of its callers remain.
   */
  public load(categoryIds: Id64Arg): SubCategoriesRequest | undefined {
    const missing = this.getMissing(categoryIds);
    if (undefined === missing)
      return undefined;

    const shared = new Set<SharedRequest>();
    let unrequested: Id64Set | undefined;
    for (const id of missing) {
      const inFlight = this._inFlight.get(id);
      if (inFlight)
        shared.add(inFlight);
      else
        (unrequested ??= new Set()).add(id);
    }

    if (unrequested)
      shared.add(this.dispatch(unrequested));

    const settled: Array<Promise<void>> = [];
    for (const request of shared) {
      ++request.subscribers;
      settled.push(request.promise);
    }

    const generation = this._invalidationGeneration;
    let canceled = false;
    // A shared request may also cover categories this caller didn't ask for, so judge success by this caller's categories alone.
    const promise = Promise.all(settled).then(() =>
      !canceled && !this._imodel.isClosed && generation === this._invalidationGeneration && undefined === this.getMissing(missing));
    return {
      missingCategoryIds: missing,
      promise,
      cancel: () => {
        if (canceled)
          return;
        canceled = true;
        for (const request of shared)
          if (0 === --request.subscribers)
            request.cancel();
      },
    };
  }

  private dispatch(categoryIds: Id64Set): SharedRequest {
    const request = new SubCategoriesCache.Request(categoryIds, this._imodel);
    const generation = this._invalidationGeneration;
    const release = () => {
      for (const id of categoryIds)
        if (this._inFlight.get(id) === shared)
          this._inFlight.delete(id);
    };

    const shared: SharedRequest = {
      subscribers: 0,
      cancel: () => {
        release();
        request.cancel();
      },
      promise: request.dispatch().then((result?: SubCategoriesCache.Result) => {
        release();
        const completed = undefined !== result && !request.wasCanceled && generation === this._invalidationGeneration;
        if (completed)
          this.processResults(result, categoryIds); // Never mark failed or malformed categories fresh.
      }),
    };

    for (const id of categoryIds)
      this._inFlight.set(id, shared);

    return shared;
  }

  /** Reject the results of requests already in flight, and stop sharing them with new callers. */
  private invalidateRequests(): void {
    this._invalidationGeneration++;
    this._inFlight.clear();
  }

  /** Load all subcategories that come from used spatial categories of the iModel into the cache. */
  public async loadAllUsedSpatialSubCategories(): Promise<void> {
    try {
      const generation = this._invalidationGeneration;
      const results = await this._imodel.queryAllUsedSpatialSubCategories();
      if (generation === this._invalidationGeneration && undefined !== results) {
        const staleCategories = new Set(this._staleCategoryIds);
        // This preload can return partial results on very large iModels, so keep stale categories additive and
        // preserve their stale state until a targeted reload can fully reconcile them.
        const { appearances, invalid } = SubCategoriesCache.decode(results);
        const published = new Set<Id64String>();
        for (const [i, row] of results.entries()) {
          if (!invalid?.has(row.parentId)) {
            this.add(row.parentId, row.id, appearances[i], staleCategories.has(row.parentId));
            published.add(row.parentId);
          }
        }

        if (staleCategories.size > 0)
          this.markCategoriesStale(staleCategories);

        if (published.size > 0)
          this._onLoaded.raiseEvent(published);
      }
    } catch {
      // In case of a truncated response, gracefully handle the error and exit.
    }

  }
  /** IDs requiring a load, including stale categories. @internal */
  public getMissing(categoryIds: Id64Arg): Id64Set | undefined {
    let missing: Id64Set | undefined;
    for (const catId of Id64.iterable(categoryIds)) {
      if (undefined === this._byCategoryId.get(catId) || this.isCategoryStale(catId)) {
        if (undefined === missing)
          missing = new Set<string>();

        missing.add(catId);
      }
    }

    return missing;
  }

  public clear(): void {
    this._byCategoryId.clear();
    this._appearances.clear();
    this._staleCategoryIds.clear();
    this.invalidateRequests();
  }

  public onIModelConnectionClose(): void {
    this.clear();
  }

  private static decode(rows: SubCategoriesCache.Result) {
    const appearances: SubCategoryAppearance[] = [];
    let invalid: Set<Id64String> | undefined;
    for (const [i, row] of rows.entries()) {
      try {
        const value = row.appearance; // ECSQL returns JSON text; other connections can return decoded properties.
        appearances[i] = new SubCategoryAppearance(typeof value === "string" ? (value ? JSON.parse(value) : undefined) : value);
      } catch {
        (invalid ??= new Set()).add(row.parentId);
      }
    }
    return { appearances, invalid };
  }

  private processResults(result: SubCategoriesCache.Result, refreshedCategoryIds: Id64Set, override: boolean = true): void {
    const { appearances, invalid } = SubCategoriesCache.decode(result);
    const previousSubCategoryIds = new Map<Id64String, Id64Set>();
    const published: Id64String[] = [];
    for (const id of refreshedCategoryIds) {
      if (invalid?.has(id))
        continue;
      const previous = this._byCategoryId.get(id);
      if (undefined !== previous)
        previousSubCategoryIds.set(id, previous);

      this._byCategoryId.set(id, new Set<string>());
      this.markCategoryFresh(id);
      published.push(id);
    }

    for (const [i, row] of result.entries())
      if (!invalid?.has(row.parentId))
        this.add(row.parentId, row.id, appearances[i], override);

    for (const [categoryId, previous] of previousSubCategoryIds) {
      const current = this._byCategoryId.get(categoryId);
      for (const subCategoryId of previous) {
        if (!current?.has(subCategoryId))
          this._appearances.delete(subCategoryId);
      }
    }

    if (published.length > 0)
      this._onLoaded.raiseEvent(published);
  }

  /** Exposed strictly for tests.
   * @internal
   */
  public add(categoryId: string, subCategoryId: string, appearance: SubCategoryAppearance, override: boolean) {
    let set = this._byCategoryId.get(categoryId);
    if (undefined === set)
      this._byCategoryId.set(categoryId, set = new Set<string>());

    set.add(subCategoryId);
    this.markCategoryFresh(categoryId);
    if (override || !this._appearances.has(subCategoryId))
      this._appearances.set(subCategoryId, appearance);
  }

  private isCategoryStale(categoryId: Id64String): boolean {
    return this._staleCategoryIds.has(categoryId);
  }

  private markCategoryFresh(categoryId: Id64String): void {
    this._staleCategoryIds.delete(categoryId);
  }

  private markAllCategoriesStale(): void {
    // We don't know which cached category the inserted subcategory belongs to, so every currently-cached
    // category may now be missing a subcategory. Mark them all stale so they are re-requested on next load.
    // Categories cached after this point are loaded fresh and are intentionally left out.
    for (const categoryId of this._byCategoryId.keys())
      this._staleCategoryIds.add(categoryId);
  }

  private markCategoriesStale(categoryIds: Iterable<Id64String>): void {
    for (const categoryId of categoryIds)
      this._staleCategoryIds.add(categoryId);
  }

  private hasStaleCategories(): boolean {
    return this._staleCategoryIds.size > 0;
  }

  private deleteCategory(categoryId: Id64String): void {
    const subCategoryIds = this._byCategoryId.get(categoryId);
    if (undefined !== subCategoryIds)
      for (const subCategoryId of subCategoryIds)
        this._appearances.delete(subCategoryId);

    this._byCategoryId.delete(categoryId);
    this._staleCategoryIds.delete(categoryId);
  }

  public async getCategoryInfo(inputCategoryIds: Id64String | Iterable<Id64String>): Promise<Map<Id64String, IModelConnection.Categories.CategoryInfo>> {
    // Eliminate duplicates...
    const categoryIds = new Set<string>(typeof inputCategoryIds === "string" ? [inputCategoryIds] : inputCategoryIds);
    const req = this.load(categoryIds);
    if (req)
      await req.promise;

    const map = new Map<Id64String, IModelConnection.Categories.CategoryInfo>();
    for (const categoryId of categoryIds) {
      const subCategoryIds = this._byCategoryId.get(categoryId);
      const subCategories = undefined !== subCategoryIds ? this.mapSubCategoryInfos(categoryId, subCategoryIds) : new Map<Id64String, IModelConnection.Categories.SubCategoryInfo>();
      map.set(categoryId, { id: categoryId, subCategories });
    }

    return map;
  }

  public async getSubCategoryInfo(categoryId: Id64String, inputSubCategoryIds: Id64String | Iterable<Id64String>): Promise<Map<Id64String, IModelConnection.Categories.SubCategoryInfo>> {
    // Eliminate duplicates...
    const subCategoryIds = new Set<string>(typeof inputSubCategoryIds === "string" ? [inputSubCategoryIds] : inputSubCategoryIds);
    const req = this.load(categoryId);
    if (req)
      await req.promise;

    return this.mapSubCategoryInfos(categoryId, subCategoryIds);
  }

  private mapSubCategoryInfos(categoryId: Id64String, subCategoryIds: Set<Id64String>): Map<Id64String, IModelConnection.Categories.SubCategoryInfo> {
    const map = new Map<Id64String, IModelConnection.Categories.SubCategoryInfo>();
    for (const id of subCategoryIds) {
      const appearance = this._appearances.get(id);
      if (appearance)
        map.set(id, { id, categoryId, appearance });
    }

    return map;
  }
}

/** This namespace and the types within it are exported strictly for use in tests.
 * @internal
 */
export namespace SubCategoriesCache {
  export type Result = SubCategoryResultRow[];

  export class Request {
    private readonly _imodel: IModelConnection;
    private readonly _categoryIds: CompressedId64Set[] = [];
    private readonly _result: Result = [];
    private _canceled = false;
    private _curCategoryIdsIndex = 0;

    public get wasCanceled() { return this._canceled || this._imodel.isClosed; }

    public constructor(categoryIds: Set<string>, imodel: IModelConnection, maxCategoriesPerQuery = 2500) {
      this._imodel = imodel;

      const catIds = [...categoryIds];
      OrderedId64Iterable.sortArray(catIds); // sort categories, so that given the same set of categoryIds we will always create the same batches.
      while (catIds.length !== 0) {
        const end = (catIds.length > maxCategoriesPerQuery) ? maxCategoriesPerQuery : catIds.length;
        const compressedIds = CompressedId64Set.compressArray(catIds.splice(0, end));
        this._categoryIds.push(compressedIds);
      }
    }

    public cancel() { this._canceled = true; }

    public async dispatch(): Promise<Result | undefined> {
      if (this.wasCanceled || this._curCategoryIdsIndex >= this._categoryIds.length) // handle case of empty category Id set...
        return undefined;

      try {
        const catIds = this._categoryIds[this._curCategoryIdsIndex];
        const result = await this._imodel.querySubCategories(catIds);
        this._result.push(...result);
        if (this.wasCanceled)
          return undefined;
      } catch {
        return undefined;
      }

      // Finished with current batch of categoryIds. Dispatch the next batch if one exists.
      if (++this._curCategoryIdsIndex < this._categoryIds.length) {
        if (this.wasCanceled)
          return undefined;
        else
          return this.dispatch();
      }

      // Even if we were canceled, we've retrieved all the rows. Might as well process them to prevent another request for some of the same rows from being enqueued.
      return this._result;
    }
  }

  /** Invoked once an operation's categories have been loaded. `loadedCategoryIds` holds the categories that needed data and now have it, if any. */
  export type QueueFunc = (anySubCategoriesLoaded: boolean, loadedCategoryIds?: Id64Set) => void;
  /** Identity used to cancel related loads independently of the cache used for fetching. @internal */
  export type Owner = SubCategoriesCache | string;

  interface Operation {
    readonly notify: QueueFunc;
    readonly ids: Id64Set;
    /** Categories that lacked data when the operation was submitted. */
    missing?: Id64Set;
    retry: boolean;
  }

  interface Entry {
    readonly cache: SubCategoriesCache;
    readonly owner: Owner;
    readonly categoryIds: Id64Set;
    readonly operations: Operation[];
    request?: SubCategoriesRequest;
    /** The request has settled, or was never needed, so the entry's operations are being notified. */
    settled?: boolean;
    canceled?: boolean;
  }

  function createOperation(cache: SubCategoriesCache, categoryIds: ReadonlyArray<Id64String> | ReadonlySet<Id64String> | Id64String, notify: QueueFunc, retry: boolean): Operation {
    const ids = Id64.toIdSet(categoryIds, true);
    return { notify, ids, missing: cache.getMissing(ids), retry };
  }

  /** The operation's categories that needed data - when submitted or when its entry was dispatched - and now have it. */
  function loadedCategories(cache: SubCategoriesCache, operation: Operation, requested?: Id64Set): Id64Set | undefined {
    let candidates: Id64Set | undefined;
    for (const id of operation.ids)
      if (operation.missing?.has(id) || requested?.has(id))
        (candidates ??= new Set()).add(id);

    if (!candidates)
      return undefined;

    const missing = cache.getMissing(candidates);
    if (missing)
      for (const id of missing)
        candidates.delete(id);

    return candidates.size > 0 ? candidates : undefined;
  }

  /** A selector's load in flight, and the batch of later additions that waits for it to settle. */
  interface Selector {
    readonly cache: SubCategoriesCache;
    readonly owner: Owner;
    active: Entry;
    pending?: Entry;
  }

  /** A "queue" of subcategory loads. Each operation specifies the cache through which to load a set of category IDs and a function to be executed
   * when loading is completed. Ordered operations ([[push]]) are notified in the order in which they were submitted, and consecutive operations on the same
   * cache and owner are batched into a single request. Selector operations ([[pushSelector]]) load independently, unless they conflict with pending ordered work;
   * operations on a selector whose load is in flight are batched into a single request dispatched when it settles.
   * Chiefly used by [[Viewport]], whose display references may load subcategories from more than one [[IModelConnection]]'s cache.
   * @internal
   */
  export class Queue {
    private _current?: Entry;
    private _next: Entry[] = [];
    private readonly _selectors = new Set<Selector>();
    private _disposed = false;
    /** All previously pending category requests have settled, including failed requests. @internal */
    public readonly onDrained = new BeEvent<() => void>();

    /** Whether work for this owner is queued or in flight. @internal */
    public hasPending(owner: Owner): boolean {
      return this._current?.owner === owner || this._next.some((entry) => entry.owner === owner) || this.hasSelector((selector) => selector.owner === owner);
    }

    public get isEmpty(): boolean {
      return !this._current && !this._next.length && !this._selectors.size;
    }

    /** Load a selector's metadata independently unless pending ordered work uses its cache or owner. @internal */
    public pushSelector(cache: SubCategoriesCache, categoryIds: Id64Arg, func: QueueFunc, owner: Owner): void {
      if (this._disposed)
        return;

      const conflicts = (pending: Entry) => pending.cache === cache || pending.owner === owner;
      if ((this._current && conflicts(this._current)) || this._next.some(conflicts)) {
        this.push(cache, categoryIds, func, { owner });
        return;
      }

      const operation = createOperation(cache, categoryIds, func, false);
      for (const existing of this._selectors) {
        if (existing.cache === cache && existing.owner === owner) {
          const pending = existing.pending ??= { cache, owner, categoryIds: new Set(), operations: [] };
          for (const id of operation.ids)
            pending.categoryIds.add(id);

          pending.operations.push(operation);
          return;
        }
      }

      const request = cache.load(operation.ids);
      if (!request) {
        func(false);
        return;
      }

      const selector: Selector = { cache, owner, active: { cache, owner, categoryIds: operation.ids, operations: [operation], request } };
      this._selectors.add(selector);
      this.awaitSelector(selector, request);
    }

    /** Push a request onto the queue. The requested categories will be loaded through the supplied cache if necessary, and then
     * the supplied function will be invoked. `owner` defaults to the destination cache. If the load fails, an operation marked `retainOnRetry`
     * is resubmitted once at the end of the queue. Other operations are not notified of failed loads.
     */
    public push(cache: SubCategoriesCache, categoryIds: ReadonlyArray<Id64String> | ReadonlySet<Id64String> | Id64String, func: QueueFunc, options?: { owner?: Owner, retainOnRetry?: boolean }): void {
      if (this._disposed)
        return;

      this.enqueue(cache, options?.owner ?? cache, createOperation(cache, categoryIds, func, options?.retainOnRetry ?? false));
      if (!this._current)
        this.processNext(false);
    }

    /** Cancel all queued and in-flight work of one owner, including requests through another connection's cache.
     * @internal
     */
    public cancel(owner: Owner): void {
      const pending = this._next.length;
      this._next = this._next.filter((entry) => entry.owner !== owner);
      let canceled = pending !== this._next.length;
      for (const selector of this._selectors) {
        if (selector.owner === owner) {
          this.cancelEntry(selector.active);
          selector.pending = undefined;
          if (selector.active.settled)
            continue; // Its callbacks are running; the selector is released once they return.

          this._selectors.delete(selector);
          canceled = true;
        }
      }

      const current = this._current;
      if (current?.owner === owner) {
        this.cancelEntry(current);
        if (current.settled)
          return; // Its completion advances the queue once the current callback returns.

        this._current = undefined;
        canceled = true;
      }

      if (canceled && !this._current)
        this.processNext(true);
    }

    /** Cancel all requests and empty the queue. */
    public [Symbol.dispose](): void {
      for (const selector of this._selectors)
        this.cancelEntry(selector.active);

      if (this._current)
        this.cancelEntry(this._current);

      this._selectors.clear();
      this._current = undefined;
      this._next.length = 0;
      this._disposed = true;
    }

    private cancelEntry(entry: Entry): void {
      entry.canceled = true;
      entry.operations.length = 0;
      if (!entry.settled)
        entry.request?.cancel();
    }

    private hasSelector(predicate: (selector: Selector) => boolean): boolean {
      for (const selector of this._selectors)
        if (predicate(selector))
          return true;

      return false;
    }

    private awaitSelector(selector: Selector, request: SubCategoriesRequest): void {
      const entry = selector.active;
      const finish = (completed: boolean) => {
        if (!this._selectors.has(selector) || selector.active !== entry)
          return; // Canceled or disposed.

        entry.settled = true;
        try {
          this.complete(entry, completed);
        } finally {
          this.nextSelectorBatch(selector);
        }
      };

      void request.promise.then(finish, () => finish(false));
    }

    /** Dispatch a selector's pending batch once its previous load has settled, or release the selector if nothing is pending. */
    private nextSelectorBatch(selector: Selector): void {
      if (!this._selectors.has(selector))
        return; // Canceled by a callback.

      const next = selector.pending;
      selector.pending = undefined;
      if (next) {
        selector.active = next;
        next.request = next.cache.load(next.categoryIds);
        if (next.request) {
          this.awaitSelector(selector, next.request);
          return;
        }

        next.settled = true;
        try {
          this.complete(next, true);
        } finally {
          this.nextSelectorBatch(selector); // Callbacks may have added to the selector.
        }

        return;
      }

      this._selectors.delete(selector);
      if (!this._current)
        this.processNext(true);
    }

    private enqueue(cache: SubCategoriesCache, owner: Owner, operation: Operation, categoryIds: Iterable<Id64String> = operation.ids): void {
      let entry = this._next.at(-1);
      if (!entry || entry.owner !== owner || entry.cache !== cache)
        this._next.push(entry = { cache, owner, categoryIds: new Set(), operations: [] });

      for (const id of categoryIds)
        entry.categoryIds.add(id);

      entry.operations.push(operation);
    }

    /** Notify an entry's operations, resubmitting failed operations marked for retry. */
    private complete(entry: Entry, completed: boolean): void {
      const requested = entry.request?.missingCategoryIds;
      const retries = new Map<Entry, Operation[]>();
      for (const operation of entry.operations) {
        const loaded = loadedCategories(entry.cache, operation, requested);
        const missing = !completed && operation.retry ? entry.cache.getMissing(operation.ids) : undefined;
        if (completed || loaded || (operation.retry && !missing)) {
          operation.notify(undefined !== loaded, loaded);
          if (entry.canceled)
            return; // The callback canceled this entry's owner.
        }

        if (missing) {
          operation.retry = false;
          operation.missing = missing;
          const retry = this.retryEntry(entry.cache, entry.owner, missing);
          const operations = retries.get(retry);
          if (operations)
            operations.push(operation);
          else
            retries.set(retry, [operation]);
        }
      }

      // A retried operation precedes later operations awaiting the same categories, so they observe its effects.
      for (const [retry, operations] of retries)
        retry.operations.unshift(...operations);
    }

    /** The first queued entry that will load the categories through the same cache and owner, or a new entry at the end of the queue. */
    private retryEntry(cache: SubCategoriesCache, owner: Owner, categoryIds: Id64Set): Entry {
      const matches = (entry: Entry) => entry.cache === cache && entry.owner === owner;
      const covering = this._next.find((entry) => matches(entry) && [...categoryIds].every((id) => entry.categoryIds.has(id)));
      if (covering)
        return covering;

      let last = this._next.at(-1);
      if (!last || !matches(last))
        this._next.push(last = { cache, owner, categoryIds: new Set(), operations: [] });

      for (const id of categoryIds)
        last.categoryIds.add(id);

      return last;
    }

    private processNext(raiseDrained: boolean): void {
      let entry;
      while (!this._current && undefined !== (entry = this._next[0])) {
        const blocker = entry;
        if (this.hasSelector((selector) => selector.cache === blocker.cache || selector.owner === blocker.owner))
          return; // Resumes when the selector settles.

        this._next.shift();
        this._current = entry;
        entry.request = entry.cache.load(entry.categoryIds);
        if (entry.request) {
          this.awaitCurrent(entry, entry.request);
          return;
        }

        // Keep the entry visible to nested pushes and cancellation until its callbacks finish.
        entry.settled = true;
        try {
          this.complete(entry, true);
        } finally {
          if (this._current === entry)
            this._current = undefined;
        }
      }

      if (raiseDrained && !this._disposed && this.isEmpty)
        this.onDrained.raiseEvent();
    }

    private awaitCurrent(entry: Entry, request: SubCategoriesRequest): void {
      const finish = (completed: boolean) => {
        if (this._current !== entry)
          return; // Canceled or disposed.

        entry.settled = true;
        try {
          this.complete(entry, completed);
        } finally {
          if (this._current === entry) {
            this._current = undefined;
            this.processNext(true);
          }
        }
      };

      void request.promise.then(finish, () => finish(false));
    }
  }
}
