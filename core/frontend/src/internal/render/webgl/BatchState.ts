/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert, Id64String, lowerBound } from "@itwin/core-bentley";
import { RenderFeatureTable } from "@itwin/core-common";
import { BranchStack } from "./BranchStack";
import { Batch } from "./Graphic";
import { IModelDisplayReference } from "../../../IModelDisplayReference";

/** Immutable metadata needed to resolve a picked feature ID without holding onto mutable Batch._context state.
 * @internal
 */
export interface BatchLookupEntry {
  readonly batchId: number;
  readonly featureTable: RenderFeatureTable;
  readonly iModelRef?: IModelDisplayReference;
  readonly featureTileIds?: readonly string[];
  readonly tileId?: string;
  readonly viewAttachmentId?: Id64String;
  readonly inSectionDrawingAttachment?: boolean;
}

/** Read-only feature-ID lookup shared by live [[BatchState]] and detached snapshots for cached [[PixelBuffer]]s.
 * @internal
 */
export class BatchLookup<T extends BatchLookupEntry = BatchLookupEntry> {
  public constructor(protected readonly _batches: T[]) { }

  public find(featureId: number): T | undefined {
    if (featureId <= 0)
      return undefined;

    const found = lowerBound(featureId, this._batches, (id: number, batch: T) => {
      if (id < batch.batchId)
        return -1;

      return id < batch.batchId + Math.max(1, batch.featureTable.numFeatures) ? 0 : 1;
    });
    return this._batches[found.index];
  }
}

/**
 * Assigns a transient, unique 32-bit integer ID to each Batch in a RenderCommands.
 * A batch ID of 0 means "no batch".
 * The first batch gets batch ID of 1.
 * The next batch gets the previous batch's ID plus the number of features in the previous batch's feature table
 * (or 1, if empty feature table).
 * The IDs are set temporarily as members on the Batch objects and reset to 0 immediately after rendering.
 * The currentBatch member identifies the batch containing primitives currently being drawn.
 * The combination of the current batch's ID (passed as uniform to shader) and the index of a given Feature within
 * its batch's FeatureTable (stored in vertex table) produce a unique ID for every feature rendered during a frame.
 * During rendering, the feature IDs are written to the "feature ID" color attachment.
 * The batch IDs remain valid during a call to Target.readPixels() so that they can be used to extract
 * Features from the Batch's FeatureTables.
 * @internal
 */
export class BatchState extends BatchLookup<Batch> {
  private readonly _stack: BranchStack;
  private _curBatch?: Batch;

  public constructor(stack: BranchStack) {
    super([]);
    this._stack = stack;
  }

  public get currentBatch(): Batch | undefined { return this._curBatch; }
  public get currentBatchId(): number { return undefined !== this._curBatch ? this._curBatch.batchId : 0; }
  public get currentBatchIModelRef(): IModelDisplayReference | undefined { return this._curBatch?.iModelRef }
  public get isEmpty(): boolean { return 0 === this._batches.length; }

  public push(batch: Batch, allowAdd: boolean): void {
    assert(undefined === this.currentBatch, "batches cannot nest");
    this.getBatchId(batch, allowAdd);
    this._curBatch = batch;
  }

  public pop(): void {
    assert(undefined !== this.currentBatch);
    this._curBatch = undefined;
  }

  public reset(): void {
    assert(undefined === this.currentBatch);
    for (const batch of this._batches)
      batch.resetContext();

    this._batches.length = 0;
    this._curBatch = undefined;
  }

  public get numFeatureIds() { return this.nextBatchId; }
  public get numBatches() { return this._batches.length; }

  public findBatchId(featureId: number) {
    const batch = this.find(featureId);
    return undefined !== batch ? batch.batchId : 0;
  }

  public get nextBatchId(): number {
    if (this.isEmpty)
      return 1;

    const prev = this._batches[this._batches.length - 1];
    assert(0 !== prev.batchId);

    let prevNumFeatures = prev.featureTable.numFeatures;
    if (0 === prevNumFeatures)
      prevNumFeatures = 1;

    return prev.batchId + prevNumFeatures;
  }

  private getBatchId(batch: Batch, allowAdd: boolean): number {
    if (allowAdd && 0 === batch.batchId) {
      batch.setContext(this.nextBatchId, this._stack.top);
      this._batches.push(batch);
    }

    return batch.batchId;
  }

  /** Capture an immutable lookup snapshot so cached pick buffers stay valid after [[reset]] clears Batch._context. */
  public snapshot(): BatchLookup {
    const entries: BatchLookupEntry[] = new Array(this._batches.length);
    for (let i = 0; i < this._batches.length; ++i) {
      const b = this._batches[i];
      entries[i] = {
        batchId: b.batchId,
        featureTable: b.featureTable,
        iModelRef: b.iModelRef,
        featureTileIds: b.featureTileIds,
        tileId: b.tileId,
        viewAttachmentId: b.viewAttachmentId,
        inSectionDrawingAttachment: b.inSectionDrawingAttachment,
      };
    }
    return new BatchLookup(entries);
  }
}
