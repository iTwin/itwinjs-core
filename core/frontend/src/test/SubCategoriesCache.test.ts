/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it, vi } from "vitest";
import { BeEvent, CompressedId64Set } from "@itwin/core-bentley";
import { FeatureOverrides, NotifyEntitiesChangedArgs, SubCategoryAppearance, SubCategoryResultRow } from "@itwin/core-common";
import type { IModelConnection } from "../IModelConnection";
import { SubCategoriesCache } from "../SubCategoriesCache";
import { EntityChanges, TxnEntityChanges } from "../TxnEntityChanges";

function createChanges(args: NotifyEntitiesChangedArgs): TxnEntityChanges {
  return new EntityChanges(args);
}

function createSubCategoryChange(id: string, type: "inserted" | "deleted" | "updated"): NotifyEntitiesChangedArgs {
  const changedIds = CompressedId64Set.compressIds([id]);
  return {
    inserted: type === "inserted" ? changedIds : undefined,
    deleted: type === "deleted" ? changedIds : undefined,
    updated: type === "updated" ? changedIds : undefined,
    insertedMeta: type === "inserted" ? [0] : [],
    deletedMeta: type === "deleted" ? [0] : [],
    updatedMeta: type === "updated" ? [0] : [],
    meta: [{ name: "BisCore:SubCategory", bases: [] }],
  };
}

function createCategoryChange(id: string, type: "inserted" | "deleted" | "updated"): NotifyEntitiesChangedArgs {
  const changedIds = CompressedId64Set.compressIds([id]);
  return {
    inserted: type === "inserted" ? changedIds : undefined,
    deleted: type === "deleted" ? changedIds : undefined,
    updated: type === "updated" ? changedIds : undefined,
    insertedMeta: type === "inserted" ? [0] : [],
    deletedMeta: type === "deleted" ? [0] : [],
    updatedMeta: type === "updated" ? [0] : [],
    meta: [{ name: "BisCore:Category", bases: [] }],
  };
}

async function waitForPromises(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function createDeferred<T>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return { promise, resolve };
}

function createRenderOverrides(cache: SubCategoriesCache, categoryIds: Iterable<string>): FeatureOverrides {
  const overrides = new FeatureOverrides();
  for (const categoryId of categoryIds) {
    const subCategoryIds = cache.getSubCategories(categoryId);
    if (undefined === subCategoryIds)
      continue;

    for (const subCategoryId of subCategoryIds)
      overrides.setVisibleSubCategory(subCategoryId);
  }

  return overrides;
}

describe("SubCategoriesCache", () => {
  it("raises onChanged when an inserted subcategory invalidates cached category data", () => {
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();
    const iModel = {
      isBriefcaseConnection: () => true,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;

    const cache = new SubCategoriesCache(iModel);
    cache.add("0x1", "0x2", new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);

    let numChanges = 0;
    cache.addChangedListener(() => numChanges++);

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x20", "inserted")));

    expect(numChanges).toBe(1);
    expect(cache.getSubCategories("0x1")?.has("0x2")).toBe(true);
  });

  it("supports reloading viewed categories after cache invalidation", async () => {
    const querySubCategories = vi.fn(async (compressedCategoryIds: string) => {
      return Array.from(CompressedId64Set.iterable(compressedCategoryIds)).map((parentId): SubCategoryResultRow => ({
        parentId,
        id: "0x2",
        appearance: {},
      }));
    });
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;

    const cache = new SubCategoriesCache(iModel);
    const queue = new SubCategoriesCache.Queue();
    const viewedCategories = new Set(["0x1"]);
    const reloaded = vi.fn();

    cache.add("0x1", "0x2", new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);
    cache.addChangedListener(() => queue.push(cache, viewedCategories, reloaded));

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x20", "inserted")));
    await waitForPromises();

    expect(querySubCategories).toHaveBeenCalledTimes(1);
    expect([...CompressedId64Set.iterable(querySubCategories.mock.calls[0][0])]).toEqual(["0x1"]);
    expect(reloaded).toHaveBeenCalledWith(true, new Set(["0x1"]));
    queue[Symbol.dispose]();
  });

  it("preserves render visibility while viewed categories reload after subcategory cache invalidation", async () => {
    const categoryId = "0x1";
    const subCategoryId = "0x2";
    const otherCategoryId = "0x3";
    const otherSubCategoryId = "0x4";
    const querySubCategories = vi.fn(async (compressedCategoryIds: string) => {
      return Array.from(CompressedId64Set.iterable(compressedCategoryIds)).map((parentId): SubCategoryResultRow => ({
        parentId,
        id: parentId === categoryId ? subCategoryId : otherSubCategoryId,
        appearance: {},
      }));
    });
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    const queue = new SubCategoriesCache.Queue();
    const viewedCategories = new Set([categoryId, otherCategoryId]);
    cache.add(categoryId, subCategoryId, new SubCategoryAppearance(), true);
    cache.add(otherCategoryId, otherSubCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);

    const beforeInvalidation = createRenderOverrides(cache, viewedCategories);
    expect(beforeInvalidation.isSubCategoryIdVisible(subCategoryId)).toBe(true);
    expect(beforeInvalidation.isSubCategoryIdVisible(otherSubCategoryId)).toBe(true);

    cache.addChangedListener(() => queue.push(cache, viewedCategories, () => {}));
    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x20", "inserted")));
    const whileReloading = createRenderOverrides(cache, viewedCategories);
    expect(whileReloading.isSubCategoryIdVisible(subCategoryId)).toBe(true);
    expect(whileReloading.isSubCategoryIdVisible(otherSubCategoryId)).toBe(true);

    await waitForPromises();

    const afterReload = createRenderOverrides(cache, viewedCategories);
    expect(querySubCategories).toHaveBeenCalledTimes(1);
    expect(afterReload.isSubCategoryIdVisible(subCategoryId)).toBe(true);
    expect(afterReload.isSubCategoryIdVisible(otherSubCategoryId)).toBe(true);

    queue[Symbol.dispose]();
  });

  it("does not satisfy a post-invalidation reload from an in-flight stale request", async () => {
    const categoryId = "0x1";
    const oldSubCategoryId = "0x2";
    const staleSubCategoryId = "0x3";
    const freshSubCategoryId = "0x4";
    const staleResult = createDeferred<SubCategoryResultRow[]>();
    const freshResult = createDeferred<SubCategoryResultRow[]>();
    const querySubCategories = vi.fn()
      .mockReturnValueOnce(staleResult.promise)
      .mockReturnValueOnce(freshResult.promise);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    const queue = new SubCategoriesCache.Queue();
    const viewedCategories = new Set([categoryId]);
    const reloaded = vi.fn();
    cache.add(categoryId, oldSubCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);
    cache.addChangedListener(() => queue.push(cache, viewedCategories, reloaded));

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x10", "inserted")));
    expect(querySubCategories).toHaveBeenCalledTimes(1);

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x11", "inserted")));
    expect(querySubCategories).toHaveBeenCalledTimes(1);

    staleResult.resolve([{ parentId: categoryId, id: staleSubCategoryId, appearance: {} }]);
    await waitForPromises();

    expect(querySubCategories).toHaveBeenCalledTimes(2);
    let overrides = createRenderOverrides(cache, viewedCategories);
    expect(overrides.isSubCategoryIdVisible(oldSubCategoryId)).toBe(true);
    expect(overrides.isSubCategoryIdVisible(staleSubCategoryId)).toBe(false);

    freshResult.resolve([{ parentId: categoryId, id: freshSubCategoryId, appearance: {} }]);
    await waitForPromises();

    expect(reloaded).toHaveBeenCalledTimes(1);
    overrides = createRenderOverrides(cache, viewedCategories);
    expect(overrides.isSubCategoryIdVisible(oldSubCategoryId)).toBe(false);
    expect(overrides.isSubCategoryIdVisible(freshSubCategoryId)).toBe(true);

    queue[Symbol.dispose]();
  });

  it("preserves stale category data when a reload fails", async () => {
    const categoryId = "0x1";
    const oldSubCategoryId = "0x2";
    const freshSubCategoryId = "0x3";
    const querySubCategories = vi.fn()
      .mockRejectedValueOnce(new Error("query failed"))
      .mockResolvedValueOnce([{ parentId: categoryId, id: freshSubCategoryId, appearance: {} }]);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    cache.add(categoryId, oldSubCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x20", "inserted")));

    const failedRequest = cache.load([categoryId]);
    expect(failedRequest).not.toBeUndefined();
    expect(await failedRequest!.promise).toBe(false);
    expect(cache.getSubCategories(categoryId)?.has(oldSubCategoryId)).toBe(true);
    expect(cache.getSubCategoryAppearance(oldSubCategoryId)).not.toBeUndefined();

    const retryRequest = cache.load([categoryId]);
    expect(retryRequest).not.toBeUndefined();
    expect(await retryRequest!.promise).toBe(true);
    expect(cache.getSubCategories(categoryId)?.has(oldSubCategoryId)).toBe(false);
    expect(cache.getSubCategories(categoryId)?.has(freshSubCategoryId)).toBe(true);
    expect(cache.getSubCategoryAppearance(oldSubCategoryId)).toBeUndefined();
  });

  it("reconciles subcategory membership and appearances after a stale category reload", async () => {
    const categoryId = "0x1";
    const oldSubCategoryId = "0x2";
    const freshSubCategoryId = "0x3";
    const querySubCategories = vi.fn(async () => [{ parentId: categoryId, id: freshSubCategoryId, appearance: {} }]);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    cache.add(categoryId, oldSubCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange(oldSubCategoryId, "deleted")));

    const request = cache.load([categoryId]);
    expect(request).not.toBeUndefined();
    expect(await request!.promise).toBe(true);

    expect(cache.getSubCategories(categoryId)?.has(oldSubCategoryId)).toBe(false);
    expect(cache.getSubCategories(categoryId)?.has(freshSubCategoryId)).toBe(true);
    expect(cache.getSubCategoryAppearance(oldSubCategoryId)).toBeUndefined();
    expect((await cache.getSubCategoryInfo(categoryId, oldSubCategoryId)).has(oldSubCategoryId)).toBe(false);
  });

  it("keeps stale categories reloadable when the used spatial subcategory preload returns partial results", async () => {
    const categoryId = "0x1";
    const oldSubCategoryId = "0x2";
    const freshSubCategoryId = "0x3";
    const queryAllUsedSpatialSubCategories = vi.fn(async () => [{ parentId: categoryId, id: freshSubCategoryId, appearance: {} }]);
    const querySubCategories = vi.fn(async () => [
      { parentId: categoryId, id: oldSubCategoryId, appearance: {} },
      { parentId: categoryId, id: freshSubCategoryId, appearance: {} },
    ]);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      queryAllUsedSpatialSubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    cache.add(categoryId, oldSubCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x20", "inserted")));
    await cache.loadAllUsedSpatialSubCategories();

    expect(queryAllUsedSpatialSubCategories).toHaveBeenCalledTimes(1);
    expect(cache.getSubCategories(categoryId)?.has(oldSubCategoryId)).toBe(true);
    expect(cache.getSubCategories(categoryId)?.has(freshSubCategoryId)).toBe(true);
    expect(cache.getSubCategoryAppearance(oldSubCategoryId)).not.toBeUndefined();

    const request = cache.load([categoryId]);
    expect(request).not.toBeUndefined();
    expect(await request!.promise).toBe(true);

    expect(querySubCategories).toHaveBeenCalledTimes(1);
    expect(cache.getSubCategories(categoryId)?.has(oldSubCategoryId)).toBe(true);
    expect(cache.getSubCategories(categoryId)?.has(freshSubCategoryId)).toBe(true);
  });

  it("overwrites stale subcategory appearances during the used spatial subcategory preload", async () => {
    const categoryId = "0x1";
    const subCategoryId = "0x2";
    const staleAppearance = new SubCategoryAppearance({ invisible: true });
    const freshAppearance = new SubCategoryAppearance();
    const queryAllUsedSpatialSubCategories = vi.fn(async () => [{ parentId: categoryId, id: subCategoryId, appearance: {} }]);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      queryAllUsedSpatialSubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    cache.add(categoryId, subCategoryId, staleAppearance, true);
    cache.attachToBriefcase(iModel);

    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange("0x20", "inserted")));
    await cache.loadAllUsedSpatialSubCategories();

    const reloadedAppearance = cache.getSubCategoryAppearance(subCategoryId);
    expect(queryAllUsedSpatialSubCategories).toHaveBeenCalledTimes(1);
    expect(reloadedAppearance).not.toBeUndefined();
    expect(reloadedAppearance!.equals(freshAppearance)).toBe(true);
  });

  it("caches appearances when preloading into an empty cache", async () => {
    const categoryId = "0x17";
    const subCategoryId = "0x18";
    const appearanceProps: SubCategoryAppearance.Props = { color: 0x0000ff };
    const queryAllUsedSpatialSubCategories = vi.fn(async () => [{ parentId: categoryId, id: subCategoryId, appearance: JSON.stringify(appearanceProps) }]);
    const iModel = { isClosed: false, queryAllUsedSpatialSubCategories } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);

    await cache.loadAllUsedSpatialSubCategories();

    expect(queryAllUsedSpatialSubCategories).toHaveBeenCalledTimes(1);
    expect(cache.getSubCategories(categoryId)?.has(subCategoryId)).toBe(true);
    const appearance = cache.getSubCategoryAppearance(subCategoryId);
    expect(appearance).not.toBeUndefined();
    expect(appearance!.equals(new SubCategoryAppearance(appearanceProps))).toBe(true);

    const categoryInfo = await cache.getCategoryInfo(categoryId);
    expect(categoryInfo.get(categoryId)?.subCategories.has(subCategoryId)).toBe(true);
  });

  it("removes cached subcategory appearances when a category is deleted", async () => {
    const categoryId = "0x1";
    const subCategoryId = "0x2";
    const querySubCategories = vi.fn(async () => []);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    cache.add(categoryId, subCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);

    onElementsChanged.raiseEvent(createChanges(createCategoryChange(categoryId, "deleted")));

    expect(cache.getSubCategories(categoryId)).toBeUndefined();
    expect(cache.getSubCategoryAppearance(subCategoryId)).toBeUndefined();
    expect((await cache.getSubCategoryInfo(categoryId, subCategoryId)).has(subCategoryId)).toBe(false);
  });

  it("does not cache empty sets on failed cold load, allowing retry to succeed", async () => {
    const categoryId = "0x1";
    const subCategoryId = "0x2";
    const querySubCategories = vi.fn()
      .mockRejectedValueOnce(new Error("backend error"))
      .mockResolvedValueOnce([{ parentId: categoryId, id: subCategoryId, appearance: {} }]);

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);

    // First load fails - category should remain absent from cache (not cached as empty).
    const failedRequest = cache.load([categoryId]);
    expect(failedRequest).not.toBeUndefined();
    expect(await failedRequest!.promise).toBe(false);
    // getMissing should still report this category since it was never successfully loaded.
    expect(cache.getSubCategories(categoryId)).toBeUndefined();

    // Second load retries and succeeds.
    const retryRequest = cache.load([categoryId]);
    expect(retryRequest).not.toBeUndefined();
    expect(await retryRequest!.promise).toBe(true);
    expect(cache.getSubCategories(categoryId)?.has(subCategoryId)).toBe(true);
  });

  it("returns requested categories with empty subcategory maps when load fails", async () => {
    const categoryId = "0x1";
    const querySubCategories = vi.fn().mockRejectedValueOnce(new Error("backend error"));

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);

    const categoryInfo = await cache.getCategoryInfo(categoryId);
    expect(categoryInfo.size).toBe(1);
    expect(categoryInfo.get(categoryId)?.id).toBe(categoryId);
    expect(categoryInfo.get(categoryId)?.subCategories.size).toBe(0);
  });

  it("bumps generation on update/delete of subcategory not in cache when categories are stale", async () => {
    const categoryId = "0x1";
    const oldSubCategoryId = "0x2";
    const newSubCategoryId = "0x10";
    const freshSubCategoryId = "0x5";
    const staleResult = createDeferred<SubCategoryResultRow[]>();
    const freshResult = createDeferred<SubCategoryResultRow[]>();
    const querySubCategories = vi.fn()
      .mockReturnValueOnce(staleResult.promise)
      .mockReturnValueOnce(freshResult.promise);
    const onElementsChanged = new BeEvent<(changes: TxnEntityChanges) => void>();

    const iModel = {
      isClosed: false,
      isBriefcaseConnection: () => true,
      querySubCategories,
      txns: { onElementsChanged },
    } as unknown as IModelConnection;
    const cache = new SubCategoriesCache(iModel);
    const queue = new SubCategoriesCache.Queue();
    const viewedCategories = new Set([categoryId]);
    const reloaded = vi.fn();
    cache.add(categoryId, oldSubCategoryId, new SubCategoryAppearance(), true);
    cache.attachToBriefcase(iModel);
    cache.addChangedListener(() => queue.push(cache, viewedCategories, reloaded));

    // Insert event marks all stale, starts reload (query 1).
    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange(newSubCategoryId, "inserted")));
    expect(querySubCategories).toHaveBeenCalledTimes(1);

    // Update event for the newly inserted subcategory (not in old cache) fires before query 1 resolves.
    // This must bump generation so the in-flight stale result is rejected.
    onElementsChanged.raiseEvent(createChanges(createSubCategoryChange(newSubCategoryId, "updated")));

    // Stale query resolves - should be rejected due to generation bump.
    staleResult.resolve([{ parentId: categoryId, id: oldSubCategoryId, appearance: {} }]);
    await waitForPromises();

    // A second query should have been triggered (queue re-pushes on changed event).
    expect(querySubCategories).toHaveBeenCalledTimes(2);

    // Fresh query resolves with updated data.
    freshResult.resolve([{ parentId: categoryId, id: freshSubCategoryId, appearance: {} }]);
    await waitForPromises();

    expect(cache.getSubCategories(categoryId)?.has(freshSubCategoryId)).toBe(true);
    expect(cache.getSubCategories(categoryId)?.has(oldSubCategoryId)).toBe(false);

    queue[Symbol.dispose]();
  });

  it("shares an in-flight request between overlapping loads, canceling it only when its last caller cancels", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const query = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue([{ parentId: "0x2", id: "0x21", appearance: {} }]);
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    const a = cache.load("0x1")!;
    const b = cache.load(["0x1", "0x2"])!;
    const c = cache.load("0x1")!;
    expect(query.mock.calls.map(([ids]) => [...CompressedId64Set.iterable(ids)])).toEqual([["0x1"], ["0x2"]]);

    a.cancel();
    c.cancel();
    gate.resolve([{ parentId: "0x1", id: "0x11", appearance: {} }]);
    expect(await a.promise).toBe(false);
    expect(await b.promise).toBe(true);
    expect(cache.getSubCategories("0x1")?.has("0x11")).toBe(true);

    const held = createDeferred<SubCategoryResultRow[]>();
    query.mockReturnValueOnce(held.promise);
    const d = cache.load("0x3")!, e = cache.load("0x3")!;
    d.cancel();
    e.cancel();
    expect(cache.load("0x3")).toBeDefined();
    expect(query).toHaveBeenCalledTimes(4); // The canceled request is no longer shared.
    held.resolve([{ parentId: "0x3", id: "0x31", appearance: {} }]);
    expect(await d.promise).toBe(false);
  });

  it("reports success to a caller whose categories loaded even if a shared request had other malformed categories", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const query = vi.fn().mockReturnValueOnce(gate.promise);
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    const both = cache.load(["0x1", "0x2"])!;
    const onlyA = cache.load("0x1")!;
    expect(query).toHaveBeenCalledOnce();
    // @ts-expect-error -- ECSQL can return malformed JSON text instead of decoded appearance props.
    gate.resolve([{ parentId: "0x1", id: "0x11", appearance: {} }, { parentId: "0x2", id: "0x21", appearance: "{" }]);
    expect(await onlyA.promise).toBe(true);
    expect(await both.promise).toBe(false);
  });

  it("does not share a request that was in flight when the cache was invalidated", async () => {
    const stale = createDeferred<SubCategoryResultRow[]>();
    const query = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue([{ parentId: "0x1", id: "0x12", appearance: {} }]);
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    const before = cache.load("0x1")!;
    cache.clear();
    const after = cache.load("0x1")!;
    expect(query).toHaveBeenCalledTimes(2);
    expect(await after.promise).toBe(true);
    stale.resolve([{ parentId: "0x1", id: "0x11", appearance: {} }]);
    expect(await before.promise).toBe(false);
    expect([...cache.getSubCategories("0x1")!]).toEqual(["0x12"]);
  });

  it("does not drain or advance the queue while a canceled selector's callback is running", async () => {
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: async () => [] } as unknown as IModelConnection);
    using queue = new SubCategoriesCache.Queue();
    const drained = vi.fn();
    queue.onDrained.addListener(drained);
    const other = vi.fn();
    let duringCallback: { drained: boolean, other: boolean } | undefined;
    queue.pushSelector(cache, "0x1", () => {
      queue.push(cache, "0x1", other, { owner: "B" }); // Blocked behind the selector's cache.
      queue.cancel("A");
      duringCallback = { drained: drained.mock.calls.length > 0, other: other.mock.calls.length > 0 };
    }, "A");
    await waitForPromises();
    expect(duringCallback).toEqual({ drained: false, other: false });
    expect(other).toHaveBeenCalledOnce();
    expect(drained).toHaveBeenCalledOnce();
    expect(queue.isEmpty).toBe(true);
  });

  it("batches additions to a selector whose load is in flight without delaying other selectors", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const rows = (ids: string) => [...CompressedId64Set.iterable(ids)].map((parentId) => ({ parentId, id: `${parentId}1`, appearance: {} }));
    const query = vi.fn().mockImplementationOnce(async (ids: string) => { await gate.promise; return rows(ids); }).mockImplementation(async (ids: string) => rows(ids));
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    using queue = new SubCategoriesCache.Queue();
    const loaded: string[] = [];
    queue.pushSelector(cache, "0x1", () => loaded.push("A1"), "A");
    await Promise.resolve();
    queue.pushSelector(cache, "0x2", () => loaded.push("A2"), "A");
    await Promise.resolve();
    queue.pushSelector(cache, ["0x2", "0x3"], () => loaded.push("A3"), "A");
    queue.pushSelector(cache, "0x4", () => loaded.push("B"), "B");
    await waitForPromises();
    expect(loaded).toEqual(["B"]);
    expect(queue.hasPending("A")).toBe(true);

    gate.resolve([]);
    await waitForPromises();
    expect(loaded).toEqual(["B", "A1", "A2", "A3"]);
    expect(query.mock.calls.map(([ids]) => [...CompressedId64Set.iterable(ids)])).toEqual([["0x1"], ["0x4"], ["0x2", "0x3"]]);
    expect(queue.isEmpty).toBe(true);
  });

  it("retries multiple coalesced explicit operations only once during a persistent failure", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const query = vi.fn().mockReturnValueOnce(gate.promise).mockRejectedValue(new Error("unavailable"));
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    using queue = new SubCategoriesCache.Queue();
    queue.push(cache, "0x1", () => {});
    const applied = vi.fn();
    for (const id of ["0x2", "0x2", "0x3", "0x4", "0x4"])
      queue.push(cache, id, applied, { retainOnRetry: true });
    gate.resolve([]);
    await waitForPromises();
    expect(queue.isEmpty).toBe(true);
    expect(applied).not.toHaveBeenCalled();
    expect(query.mock.calls.map(([ids]) => [...CompressedId64Set.iterable(ids)])).toEqual([["0x1"], ["0x2", "0x3", "0x4"], ["0x2", "0x3", "0x4"]]);
  });

  it("keeps malformed categories retryable without blocking other categories in the same or later requests", async () => {
    const rows = [
      { parentId: "0x1", id: "0x11", appearance: "{}" }, { parentId: "0x1", id: "0x12", appearance: "{" },
      { parentId: "0x2", id: "0x21", appearance: "{}" },
    ];
    const query = vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([{ parentId: "0x3", id: "0x31", appearance: {} }]).mockResolvedValueOnce(rows.slice(0, 1));
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    using queue = new SubCategoriesCache.Queue();
    const partial = vi.fn(), valid = vi.fn();
    queue.push(cache, ["0x1", "0x2"], partial);
    queue.push(cache, "0x3", valid);
    await waitForPromises();
    expect(queue.isEmpty).toBe(true);
    expect(cache.getSubCategories("0x1")).toBeUndefined();
    expect(cache.getSubCategoryAppearance("0x11")).toBeUndefined();
    expect(cache.getSubCategories("0x2")?.has("0x21")).toBe(true);
    expect(partial).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x2"]));
    expect(valid).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x3"]));
    expect(await cache.load("0x1")?.promise).toBe(true);
    expect(cache.getSubCategories("0x1")?.has("0x11")).toBe(true);
  });

  it("loads overlapping delayed queue requests from two connections through their own caches", async () => {
    const primaryResult = createDeferred<SubCategoryResultRow[]>();
    const linkedResult = createDeferred<SubCategoryResultRow[]>();
    const primaryQuery = vi.fn().mockReturnValue(primaryResult.promise);
    const linkedQuery = vi.fn().mockReturnValue(linkedResult.promise);

    const primaryIModel = { isClosed: false, querySubCategories: primaryQuery } as unknown as IModelConnection;
    const linkedIModel = { isClosed: false, querySubCategories: linkedQuery } as unknown as IModelConnection;

    const primaryCache = new SubCategoriesCache(primaryIModel);
    const linkedCache = new SubCategoriesCache(linkedIModel);
    const queue = new SubCategoriesCache.Queue();

    const primaryLoaded = vi.fn();
    const linkedLoaded = vi.fn();

    // The primary request dispatches immediately and remains in flight.
    queue.push(primaryCache, ["0x1"], primaryLoaded);
    expect(primaryQuery).toHaveBeenCalledTimes(1);

    // Overlapping requests for a linked connection arrive while the primary request is in flight.
    // They share a category Id with the primary request and must not be satisfied by the primary cache.
    queue.push(linkedCache, ["0x1"], linkedLoaded);
    queue.push(linkedCache, ["0x5"], linkedLoaded);
    expect(linkedQuery).not.toHaveBeenCalled();

    primaryResult.resolve([{ parentId: "0x1", id: "0x2", appearance: {} }]);
    await waitForPromises();

    expect(primaryLoaded).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x1"]));
    expect(primaryQuery).toHaveBeenCalledTimes(1);

    // The pending linked requests were batched and dispatched through the linked cache.
    expect(linkedQuery).toHaveBeenCalledTimes(1);
    expect([...CompressedId64Set.iterable(linkedQuery.mock.calls[0][0])]).toEqual(["0x1", "0x5"]);
    expect(linkedLoaded).not.toHaveBeenCalled();

    linkedResult.resolve([
      { parentId: "0x1", id: "0x3", appearance: {} },
      { parentId: "0x5", id: "0x6", appearance: {} },
    ]);
    await waitForPromises();

    expect(linkedLoaded).toHaveBeenCalledTimes(2);
    expect(linkedLoaded).toHaveBeenCalledWith(true, new Set(["0x5"]));

    // Each connection's subcategories reside in its own cache.
    expect(primaryCache.getSubCategories("0x1")?.has("0x2")).toBe(true);
    expect(primaryCache.getSubCategories("0x1")?.has("0x3")).toBe(false);
    expect(linkedCache.getSubCategories("0x1")?.has("0x3")).toBe(true);
    expect(linkedCache.getSubCategories("0x5")?.has("0x6")).toBe(true);
    expect(queue.isEmpty).toBe(true);

    queue[Symbol.dispose]();
  });

  it("cancels a cache's current and queued work without blocking another cache or accepting a late response", async () => {
    const canceled = createDeferred<SubCategoryResultRow[]>();
    const remaining = createDeferred<SubCategoryResultRow[]>();
    const canceledQuery = vi.fn().mockReturnValue(canceled.promise);
    const remainingQuery = vi.fn().mockReturnValue(remaining.promise);
    const first = new SubCategoriesCache({ isClosed: false, querySubCategories: canceledQuery } as unknown as IModelConnection);
    const second = new SubCategoriesCache({ isClosed: false, querySubCategories: remainingQuery } as unknown as IModelConnection);
    using queue = new SubCategoriesCache.Queue();
    const firstLoaded = vi.fn();
    const secondLoaded = vi.fn();
    queue.push(first, ["0x1"], firstLoaded);
    queue.push(second, ["0x2"], secondLoaded);
    queue.push(first, ["0x3"], firstLoaded);
    queue.cancel(first);
    expect(queue.hasPending(first)).toBe(false);
    expect(remainingQuery).toHaveBeenCalledOnce();
    expect(queue.isEmpty).toBe(false);
    canceled.resolve([{ parentId: "0x1", id: "0x10", appearance: {} }]);
    await waitForPromises();
    expect(firstLoaded).not.toHaveBeenCalled();
    expect(first.getSubCategories("0x1")).toBeUndefined();
    expect(queue.isEmpty).toBe(false);
    remaining.resolve([{ parentId: "0x2", id: "0x20", appearance: {} }]);
    await waitForPromises();
    expect(secondLoaded).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x2"]));
    expect(canceledQuery).toHaveBeenCalledOnce();
    expect(queue.isEmpty).toBe(true);
  });

  it("does not clear a new request when a completion callback cancels its own cache", async () => {
    const firstResult = createDeferred<SubCategoryResultRow[]>();
    const secondResult = createDeferred<SubCategoryResultRow[]>();
    const first = new SubCategoriesCache({ isClosed: false, querySubCategories: async () => firstResult.promise } as unknown as IModelConnection);
    const secondQuery = vi.fn().mockReturnValue(secondResult.promise);
    const second = new SubCategoriesCache({ isClosed: false, querySubCategories: secondQuery } as unknown as IModelConnection);
    using queue = new SubCategoriesCache.Queue();
    const secondLoaded = vi.fn();
    queue.push(first, ["0x1"], () => queue.cancel(first));
    queue.push(second, ["0x2"], secondLoaded);
    firstResult.resolve([{ parentId: "0x1", id: "0x10", appearance: {} }]);
    await waitForPromises();
    expect(secondQuery).toHaveBeenCalledOnce();
    expect(queue.isEmpty).toBe(false);
    secondResult.resolve([{ parentId: "0x2", id: "0x20", appearance: {} }]);
    await waitForPromises();
    expect(secondLoaded).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x2"]));
    expect(queue.isEmpty).toBe(true);
  });

  it("reports loads only to callbacks whose IDs needed data in a coalesced request", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const query = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue([]);
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    cache.add("0x2", "0x20", new SubCategoryAppearance(), true);
    using queue = new SubCategoriesCache.Queue();
    const cached = vi.fn();
    const missing = vi.fn();
    const overlapping = vi.fn();
    queue.push(cache, "0x1", () => {});
    const ids = ["0x2"];
    queue.push(cache, ids, cached);
    ids[0] = "0x3"; // The queued callback still belongs to 0x2.
    queue.push(cache, "0x3", missing);
    queue.push(cache, ["0x2", "0x3"], overlapping);
    gate.resolve([]);
    await waitForPromises();
    expect(query).toHaveBeenCalledTimes(2);
    expect(cached).toHaveBeenCalledExactlyOnceWith(false, undefined);
    expect(missing).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x3"]));
    expect(overlapping).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x3"]));
  });

  it("reports a previously cached ID if it is invalidated and fetched before callback dispatch", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const query = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue([]);
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: query } as unknown as IModelConnection);
    cache.add("0x2", "0x20", new SubCategoryAppearance(), true);
    using queue = new SubCategoriesCache.Queue();
    const refreshed = vi.fn();
    queue.push(cache, "0x1", () => {});
    queue.push(cache, "0x2", refreshed);
    cache.clear();
    gate.resolve([]);
    await waitForPromises();
    expect(refreshed).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x2"]));
  });

  it("lets a selector pass unrelated work without reordering explicit callbacks", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const stalledQuery = vi.fn().mockReturnValue(gate.promise);
    const orderedQuery = vi.fn().mockResolvedValue([]);
    const cache = (querySubCategories: () => Promise<SubCategoryResultRow[]>) => new SubCategoriesCache({ isClosed: false, querySubCategories } as unknown as IModelConnection);
    const stalled = cache(stalledQuery);
    using queue = new SubCategoriesCache.Queue();
    const order: string[] = [];
    queue.pushSelector(stalled, "0x1", () => order.push("selector A"), "A");
    queue.push(stalled, "0x1", () => order.push("explicit A"), { owner: "A" });
    queue.push(cache(orderedQuery), "0x1", () => order.push("explicit B"), { owner: "B" });
    queue.pushSelector(cache(async () => []), "0x1", () => order.push("selector C"), "C");
    await waitForPromises();
    expect(order).toEqual(["selector C"]);
    expect(orderedQuery).not.toHaveBeenCalled();
    gate.resolve([]);
    await waitForPromises();
    expect(order).toEqual(["selector C", "selector A", "explicit A", "explicit B"]);
    expect(stalledQuery).toHaveBeenCalledOnce();
    expect(orderedQuery).toHaveBeenCalledOnce();
    expect(queue.isEmpty).toBe(true);
  });

  it("does not strand ordered work queued by a synchronous selector callback", async () => {
    const cache = new SubCategoriesCache({ isClosed: false, querySubCategories: async () => [] } as unknown as IModelConnection);
    cache.add("0x1", "0x11", new SubCategoryAppearance(), true);
    using queue = new SubCategoriesCache.Queue();
    const drained = vi.fn();
    queue.onDrained.addListener(drained);
    queue.pushSelector(cache, "0x1", () => {}, "A");
    expect(drained).not.toHaveBeenCalled();
    const loaded = vi.fn();
    expect(() => queue.pushSelector(cache, "0x1", () => {
      queue.push(cache, "0x2", loaded, { owner: "A" });
      throw new Error("callback failed");
    }, "A")).toThrow("callback failed");
    await waitForPromises();
    expect(loaded).toHaveBeenCalledExactlyOnceWith(true, new Set(["0x2"]));
    expect(drained).toHaveBeenCalledOnce();
    expect(queue.isEmpty).toBe(true);
  });

  it("disposes all outstanding selector requests without publishing their late responses", async () => {
    const gate = createDeferred<SubCategoryResultRow[]>();
    const makeCache = () => new SubCategoriesCache({ isClosed: false, querySubCategories: async () => gate.promise } as unknown as IModelConnection);
    const a = makeCache(), b = makeCache();
    const queue = new SubCategoriesCache.Queue();
    const notify = vi.fn();
    queue.onDrained.addListener(notify);
    queue.pushSelector(a, "0x1", notify, "A");
    queue.pushSelector(b, "0x1", notify, "B");
    queue.push(a, "0x2", notify, { owner: "A" });
    queue[Symbol.dispose]();
    gate.resolve([{ parentId: "0x1", id: "0x11", appearance: {} }]);
    await waitForPromises();
    expect(queue.isEmpty).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(a.getSubCategories("0x1")).toBeUndefined();
    expect(b.getSubCategories("0x1")).toBeUndefined();
  });

  it("preserves ordering across pending queue requests on alternating caches", async () => {
    const firstResult = createDeferred<SubCategoryResultRow[]>();
    const primaryQuery = vi.fn()
      .mockReturnValueOnce(firstResult.promise)
      .mockImplementation(async () => [{ parentId: "0x7", id: "0x8", appearance: {} }]);
    const linkedQuery = vi.fn(async () => [{ parentId: "0x1", id: "0x3", appearance: {} }]);

    const primaryIModel = { isClosed: false, querySubCategories: primaryQuery } as unknown as IModelConnection;
    const linkedIModel = { isClosed: false, querySubCategories: linkedQuery } as unknown as IModelConnection;

    const primaryCache = new SubCategoriesCache(primaryIModel);
    const linkedCache = new SubCategoriesCache(linkedIModel);
    const queue = new SubCategoriesCache.Queue();

    const order: string[] = [];
    queue.push(primaryCache, ["0x1"], () => order.push("primary1"));
    queue.push(linkedCache, ["0x1"], () => order.push("linked"));
    queue.push(primaryCache, ["0x7"], () => order.push("primary2"));

    firstResult.resolve([{ parentId: "0x1", id: "0x2", appearance: {} }]);
    await waitForPromises();

    expect(order).toEqual(["primary1", "linked", "primary2"]);
    expect(primaryQuery).toHaveBeenCalledTimes(2);
    expect(linkedQuery).toHaveBeenCalledTimes(1);
    expect(queue.isEmpty).toBe(true);

    queue[Symbol.dispose]();
  });

  it("queues a request pushed from a cached pending entry's completion callback behind remaining pending entries", async () => {
    const currentResult = createDeferred<SubCategoryResultRow[]>();
    const currentQuery = vi.fn().mockReturnValue(currentResult.promise);
    const currentCache = new SubCategoriesCache({ isClosed: false, querySubCategories: currentQuery } as unknown as IModelConnection);

    // These caches already contain their categories, so their pending entries are satisfied synchronously while draining.
    const makeLoadedCache = (categoryId: string, subCategoryId: string) => {
      const cache = new SubCategoriesCache({ isClosed: false } as unknown as IModelConnection);
      cache.add(categoryId, subCategoryId, new SubCategoryAppearance(), true);
      return cache;
    };
    const firstCache = makeLoadedCache("0x2", "0x20");
    const secondCache = makeLoadedCache("0x3", "0x30");
    const nestedCache = makeLoadedCache("0x4", "0x40");

    const queue = new SubCategoriesCache.Queue();
    const order: string[] = [];

    // The current request dispatches immediately and remains in flight while the pending entries accumulate.
    queue.push(currentCache, ["0x1"], () => order.push("current"));

    // The first pending entry's completion callback pushes another request while the second entry is still pending.
    queue.push(firstCache, ["0x2"], () => {
      order.push("first");
      queue.push(nestedCache, ["0x4"], (loaded) => order.push(`nested:${loaded}`));
    });
    queue.push(secondCache, ["0x3"], () => order.push("second"));

    currentResult.resolve([{ parentId: "0x1", id: "0x10", appearance: {} }]);
    await waitForPromises();

    // The nested push must wait its turn behind the already-pending second entry.
    expect(order).toEqual(["current", "first", "second", "nested:false"]);
    expect(queue.isEmpty).toBe(true);

    queue[Symbol.dispose]();
  });

  it("stops a cached entry's remaining callbacks when the first cancels its cache", async () => {
    const result = createDeferred<SubCategoryResultRow[]>();
    const first = new SubCategoriesCache({ isClosed: false, querySubCategories: async () => result.promise } as unknown as IModelConnection);
    const cached = new SubCategoriesCache({ isClosed: false } as IModelConnection);
    cached.add("0x2", "0x21", new SubCategoryAppearance(), true);
    using queue = new SubCategoriesCache.Queue();
    const late = vi.fn();
    queue.push(first, "0x1", () => {});
    queue.push(cached, "0x2", () => queue.cancel(cached));
    queue.push(cached, "0x2", late);
    result.resolve([]);
    await waitForPromises();
    expect(late).not.toHaveBeenCalled();
    expect(queue.isEmpty).toBe(true);
  });

  it("queues uncached requests pushed from the final already-loaded entry's callbacks", async () => {
    const currentResult = createDeferred<SubCategoryResultRow[]>();
    const currentQuery = vi.fn().mockReturnValue(currentResult.promise);
    const currentCache = new SubCategoriesCache({ isClosed: false, querySubCategories: currentQuery } as unknown as IModelConnection);

    // The final pending entry's categories are already loaded, so its callbacks run synchronously while draining.
    const loadedCache = new SubCategoriesCache({ isClosed: false } as unknown as IModelConnection);
    loadedCache.add("0x2", "0x20", new SubCategoryAppearance(), true);

    // The nested requests are NOT already loaded - each requires its own asynchronous query.
    const nestedQueryA = vi.fn(async () => [{ parentId: "0x3", id: "0x30", appearance: {} }]);
    const nestedCacheA = new SubCategoriesCache({ isClosed: false, querySubCategories: nestedQueryA } as unknown as IModelConnection);
    const nestedQueryB = vi.fn(async () => [{ parentId: "0x4", id: "0x40", appearance: {} }]);
    const nestedCacheB = new SubCategoriesCache({ isClosed: false, querySubCategories: nestedQueryB } as unknown as IModelConnection);

    const queue = new SubCategoriesCache.Queue();
    const order: string[] = [];

    queue.push(currentCache, ["0x1"], () => order.push("current"));

    // Two callbacks batched into the same (final) pending entry, each pushing an uncached request while draining.
    queue.push(loadedCache, ["0x2"], () => {
      order.push("first");
      queue.push(nestedCacheA, ["0x3"], (loaded) => order.push(`nestedA:${loaded}`));
    });
    queue.push(loadedCache, ["0x2"], () => {
      order.push("second");
      queue.push(nestedCacheB, ["0x4"], (loaded) => order.push(`nestedB:${loaded}`));
    });

    currentResult.resolve([{ parentId: "0x1", id: "0x10", appearance: {} }]);
    await waitForPromises();
    await waitForPromises();

    // Neither nested request's callbacks may be lost, and they execute in FIFO order after the drain.
    expect(order).toEqual(["current", "first", "second", "nestedA:true", "nestedB:true"]);
    expect(nestedQueryA).toHaveBeenCalledTimes(1);
    expect(nestedQueryB).toHaveBeenCalledTimes(1);
    expect(queue.isEmpty).toBe(true);

    queue[Symbol.dispose]();
  });
});
