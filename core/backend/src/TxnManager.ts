/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module iModels
 */

import * as touch from "touch";
import {
  assert, BeAsyncEvent, BeEvent, BentleyError, compareStrings, CompressedId64Set, DbConflictResolution, DbResult, Id64, Id64Array, Id64String, IModelStatus, IndexMap, Logger, LogLevel, OrderedId64Array
} from "@itwin/core-bentley";
import { BriefcaseIdValue, ChangesetIdWithIndex, ChangesetIndexAndId, ChangesetProps, EntityIdAndClassId, EntityIdAndClassIdIterable, IModelError, ModelGeometryChangesProps, ModelIdAndGeometryGuid, NotifyEntitiesChangedArgs, NotifyEntitiesChangedMetadata, ReinstateTxnArgs, ReverseTxnArgs, TxnEntityMetadata, TxnProps } from "@itwin/core-common";
import { BackendLoggerCategory } from "./BackendLoggerCategory";
import { BriefcaseDb } from "./IModelDb";
import { Element } from "./Element";
import { IpcHost } from "./IpcHost";
import { Relationship, RelationshipProps } from "./Relationship";
import { SqliteStatement } from "./SqliteStatement";
import { _nativeDb, _refreshGeographicCoordinateSystem } from "./internal/Symbols";
import { DbRebaseChangesetConflictArgs, RebaseChangesetConflictArgs } from "./internal/ChangesetConflictArgs";
import { BriefcaseManager, InstancePatch } from "./BriefcaseManager";
import { IModelJsNative } from "@bentley/imodeljs-native";
import { ChangesetReader } from "./ChangesetReader";
import { ChangeUnifierCache, PartialChangeUnifier } from "./PartialChangeUnifier";

/** A string that identifies a Txn.
 * @public @preview
 */
export type TxnIdString = string;

/** An error generated during dependency validation.
 * @see [[TxnManager.validationErrors]].
 * @public @preview
 */
export interface ValidationError {
  /** If true, saving the changes fails and they must be abandoned. Otherwise the error is a warning and the changes are saved. */
  fatal: boolean;
  /** The type of error. */
  errorType: string;
  /** Optional description of what went wrong. */
  message?: string;
}

/** Describes an entity changed by a transaction, including its ECClass metadata.
 * @public @preview
 */
export interface TxnChangedEntity extends EntityIdAndClassId {
  /** Metadata describing the entity's ECClass. */
  readonly metadata: TxnEntityMetadata;
}

/** An iterable collection of [[TxnChangedEntity]]s.
 * For efficiency, the iterator returns the same [[TxnChangedEntity]] object on each iteration. Copy the entity if you intend to retain a reference to it.
 * @public @preview
 */
export type TxnChangedEntityIterable = Iterable<Readonly<TxnChangedEntity>>;

/** Describes the entities that changed as part of a transaction by their Ids and ECClass Ids.
 * @see [[TxnManager.onElementsChanged]] and [[TxnManager.onModelsChanged]].
 * @public @preview
 */
export interface TxnChangedEntities {
  /** The entities that were inserted by the transaction. */
  readonly inserts: EntityIdAndClassIdIterable;
  /** The entities that were deleted by the transaction. */
  readonly deletes: EntityIdAndClassIdIterable;
  /** The entities that were modified by the transaction, including any [[Element]]s for which one of their [[ElementAspect]]s was changed. */
  readonly updates: EntityIdAndClassIdIterable;
}

/** Describes a set of [[Element]]s or [[Model]]s that changed as part of a transaction, including ECClass metadata for each changed entity.
 * @see [[TxnManager.onElementsChanged]] and [[TxnManager.onModelsChanged]].
 * @public @preview
 */
export interface TxnChangedEntitiesWithMetadata extends TxnChangedEntities {
  /** The entities that were inserted by the transaction. */
  readonly inserts: TxnChangedEntityIterable;
  /** The entities that were deleted by the transaction. */
  readonly deletes: TxnChangedEntityIterable;
  /** The entities that were modified by the transaction, including any [[Element]]s for which one of their [[ElementAspect]]s was changed. */
  readonly updates: TxnChangedEntityIterable;
}

/** Arguments supplied to [[TxnManager.queryLocalChanges]].
 * @beta
 */
export interface QueryLocalChangesArgs {
  /** If supplied and non-empty, restricts the results to include only EC instances belonging to the specified classes or subclasses thereof. */
  readonly includedClasses?: string[];
  /** If `true`, include changes that have not yet been saved. */
  readonly includeUnsavedChanges?: boolean;
}

/** Represents a change (insertion, deletion, or modification) to a single EC instance made in a local [[BriefcaseDb]].
 * @see [[TxnManager.queryLocalChanges]] to iterate all of the changed instances.
* @beta
*/
export interface ChangeInstanceKey {
  /** ECInstanceId of the instance. */
  id: Id64String;
  /** Fully-qualified class name of the instance. */
  classFullName: string;
  /** The type of change. */
  changeType: "inserted" | "updated" | "deleted";
}

type EntitiesChangedEvent = BeEvent<(changes: TxnChangedEntitiesWithMetadata) => void>;

/** Strictly for tests. @internal */
export function setMaxEntitiesPerEvent(max: number): number {
  const prevMax = ChangedEntitiesProc.maxPerEvent;
  ChangedEntitiesProc.maxPerEvent = max;
  return prevMax;
}

class TxnEntityMetadataImpl implements TxnEntityMetadata {
  public readonly baseClasses: TxnEntityMetadataImpl[] = [];

  public constructor(public readonly classFullName: string) { }

  public is(baseClassFullName: string): boolean {
    return this.classFullName === baseClassFullName || this.baseClasses.some((baseClass) => baseClass.is(baseClassFullName));
  }
}

/** Maintains an ordered array of entity Ids and a parallel array containing the index of the corresponding entity's class Id. */
class ChangedEntitiesArray {
  public readonly entityIds = new OrderedId64Array();
  private readonly _classIndices: number[] = [];
  private readonly _classIds: IndexMap<Id64String>;

  public constructor(classIds: IndexMap<Id64String>) {
    this._classIds = classIds;
  }

  public insert(entityId: Id64String, classId: Id64String): void {
    const entityIndex = this.entityIds.insert(entityId);
    const classIndex = this._classIds.insert(classId);
    assert(classIndex >= 0);
    if (this.entityIds.length !== this._classIndices.length) {
      // New entity - insert corresponding class index entry.
      this._classIndices.splice(entityIndex, 0, classIndex);
    } else {
      // Existing entity - update corresponding class index.
      // (We do this because apparently connectors can (very rarely) change the class Id of an existing element).
      this._classIndices[entityIndex] = classIndex;
    }

    assert(this.entityIds.length === this._classIndices.length);
  }

  public clear(): void {
    this.entityIds.clear();
    this._classIndices.length = 0;
  }

  public addToChangedEntities(entities: NotifyEntitiesChangedArgs, type: "deleted" | "inserted" | "updated"): void {
    if (this.entityIds.length > 0)
      entities[type] = CompressedId64Set.compressIds(this.entityIds);

    entities[`${type}Meta`] = this._classIndices;
  }

  public iterable(classIds: Id64Array, metadata: TxnEntityMetadata[]): TxnChangedEntityIterable {
    function* iterator(entityIds: ReadonlyArray<Id64String>, classIndices: number[]) {
      let entity: { id: Id64String; classId: Id64String; metadata: TxnEntityMetadata } | undefined;
      for (let i = 0; i < entityIds.length; i++) {
        const classIndex = classIndices[i];
        const entityMetadata = metadata[classIndex];
        assert(undefined !== entityMetadata);

        entity ??= { id: "", classId: "", metadata: entityMetadata };
        entity.id = entityIds[i];
        entity.classId = classIds[classIndex];
        entity.metadata = entityMetadata;
        yield entity;
      }
    }

    return {
      [Symbol.iterator]: () => iterator(this.entityIds.array, this._classIndices),
    };
  }
}

class ChangedEntitiesProc {
  private readonly _classIds = new IndexMap<Id64String>((lhs, rhs) => compareStrings(lhs, rhs));
  private readonly _inserted = new ChangedEntitiesArray(this._classIds);
  private readonly _deleted = new ChangedEntitiesArray(this._classIds);
  private readonly _updated = new ChangedEntitiesArray(this._classIds);
  private _currSize = 0;

  public static maxPerEvent = 1000;

  public static process(iModel: BriefcaseDb, mgr: TxnManager): void {
    if (mgr.isDisposed) {
      // The iModel is being closed. Do not prepare new sqlite statements.
      return;
    }

    this.processChanges(iModel, mgr.onElementsChanged, "notifyElementsChanged");
    this.processChanges(iModel, mgr.onModelsChanged, "notifyModelsChanged");
  }

  private populateMetadata(db: BriefcaseDb, classIds: Id64Array): NotifyEntitiesChangedMetadata[] {
    // Ensure metadata for all class Ids is loaded. Loading metadata for a derived class loads metadata for all of its superclasses.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const classIdsToLoad = classIds.filter((x) => undefined === db.classMetaDataRegistry.findByClassId(x));
    if (classIdsToLoad.length > 0) {
      const classIdsStr = classIdsToLoad.join(",");
      const sql = `SELECT ec_class.Name, ec_class.Id, ec_schema.Name FROM ec_class JOIN ec_schema WHERE ec_schema.Id = ec_class.SchemaId AND ec_class.Id IN (${classIdsStr})`;
      db.withPreparedSqliteStatement(sql, (stmt) => {
        while (stmt.step() === DbResult.BE_SQLITE_ROW) {
          const classFullName = `${stmt.getValueString(2)}:${stmt.getValueString(0)}`;
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          db.tryGetMetaData(classFullName);
        }
      });
    }

    // Define array indices for the metadata array entries correlating to the class Ids in the input list.
    const nameToIndex = new Map<string, number>();
    for (const classId of classIds) {
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const meta = db.classMetaDataRegistry.findByClassId(classId);
      nameToIndex.set(meta?.ecclass ?? "", nameToIndex.size);
    }

    const metadata: NotifyEntitiesChangedMetadata[] = [];

    function addMetadata(name: string, index: number): void {
      const bases: number[] = [];
      metadata[index] = { name, bases };

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const meta = db.tryGetMetaData(name);
      if (!meta) {
        return;
      }

      for (const baseClassName of meta.baseClasses) {
        let baseClassIndex = nameToIndex.get(baseClassName);
        if (undefined === baseClassIndex) {
          baseClassIndex = nameToIndex.size;
          nameToIndex.set(baseClassName, baseClassIndex);
          addMetadata(baseClassName, baseClassIndex);
        }

        bases.push(baseClassIndex);
      }
    }

    for (const [name, index] of nameToIndex) {
      if (index >= classIds.length) {
        // Entries beyond this are base classes for the classes in `classIds` - don't reprocess them.
        break;
      }

      addMetadata(name, index);
    }

    return metadata;
  }

  private populateBackendMetadata(frontendMetadata: NotifyEntitiesChangedMetadata[]): TxnEntityMetadataImpl[] {
    const backendMetadata = frontendMetadata.map(({ name }) => new TxnEntityMetadataImpl(name));
    for (let index = 0; index < frontendMetadata.length; index++) {
      const frontend = frontendMetadata[index];
      const backend = backendMetadata[index];
      assert(undefined !== frontend && undefined !== backend);

      for (const baseClassIndex of frontend.bases) {
        const baseClass = backendMetadata[baseClassIndex];
        assert(undefined !== baseClass);
        backend.baseClasses.push(baseClass);
      }
    }

    return backendMetadata;
  }

  private sendEvent(iModel: BriefcaseDb, evt: EntitiesChangedEvent, evtName: "notifyElementsChanged" | "notifyModelsChanged") {
    if (this._currSize === 0)
      return;

    const classIds = this._classIds.toArray();
    const frontendMetadata = this.populateMetadata(iModel, classIds);

    // Notify backend listeners. Avoid constructing the backend metadata graph when there are no listeners.
    if (evt.numberOfListeners > 0) {
      const backendMetadata = this.populateBackendMetadata(frontendMetadata);
      const txnEntities: TxnChangedEntitiesWithMetadata = {
        inserts: this._inserted.iterable(classIds, backendMetadata),
        deletes: this._deleted.iterable(classIds, backendMetadata),
        updates: this._updated.iterable(classIds, backendMetadata),
      };
      evt.raiseEvent(txnEntities);
    }

    // Notify frontend listeners.
    const entities: NotifyEntitiesChangedArgs = {
      insertedMeta: [],
      updatedMeta: [],
      deletedMeta: [],
      meta: frontendMetadata,
    };

    this._inserted.addToChangedEntities(entities, "inserted");
    this._deleted.addToChangedEntities(entities, "deleted");
    this._updated.addToChangedEntities(entities, "updated");

    IpcHost.notifyTxns(iModel, evtName, entities);

    // Reset state.
    this._inserted.clear();
    this._deleted.clear();
    this._updated.clear();
    this._classIds.clear();
    this._currSize = 0;
  }

  private static processChanges(iModel: BriefcaseDb, changedEvent: EntitiesChangedEvent, evtName: "notifyElementsChanged" | "notifyModelsChanged") {
    try {
      const maxSize = this.maxPerEvent;
      const changes = new ChangedEntitiesProc();
      const select = "notifyElementsChanged" === evtName
        ? "SELECT ElementId, ChangeType, ECClassId FROM temp.txn_Elements"
        : "SELECT ModelId, ChangeType, ECClassId FROM temp.txn_Models";
      iModel.withPreparedSqliteStatement(select, (sql: SqliteStatement) => {
        const stmt = sql.stmt;
        while (sql.step() === DbResult.BE_SQLITE_ROW) {
          const id = stmt.getValueId(0);
          const classId = stmt.getValueId(2);
          switch (stmt.getValueInteger(1)) {
            case 0:
              changes._inserted.insert(id, classId);
              break;
            case 1:
              changes._updated.insert(id, classId);
              break;
            case 2:
              changes._deleted.insert(id, classId);
              break;
          }

          if (++changes._currSize >= maxSize)
            changes.sendEvent(iModel, changedEvent, evtName);
        }
      });

      changes.sendEvent(iModel, changedEvent, evtName);
    } catch (err) {
      Logger.logError(BackendLoggerCategory.IModelDb, BentleyError.getErrorMessage(err));
    }
  }
}

/** @internal */
interface IConflictHandler {
  handler: (arg: RebaseChangesetConflictArgs) => DbConflictResolution | undefined;
  next: IConflictHandler | undefined;
  id: string;
}

/** The mode in which changes are recorded by the [[TxnManager]].
 * - `"direct"`: changes are made directly by the application. This is the default.
 * - `"indirect"`: changes are recorded as indirect, typically because they are derived from other changes (for example during [[TxnManager.withIndirectTxnMode]]).
 * @beta
 */
export type TxnMode = "direct" | "indirect";

/**
 * Manages the process of merging and rebasing local changes (transactions) in a [[BriefcaseDb]].
 *
 * The `RebaseManager` coordinates the rebase of local transactions when pulling and merging changes from other sources,
 * such as remote repositories or other users. It manages the rebase workflow, including resuming or aborting rebases,
 * invoking a custom [[RebaseHandler]] for each rebased transaction, and tracking the current merge/rebase state.
 *
 * Key responsibilities:
 * - Orchestrates the rebase of local transactions after a pull/merge operation.
 * - Provides methods to check the current merge/rebase state.
 * - Raises events before and after each transaction is rebased.
 * - Ensures changes are saved or aborted appropriately based on the outcome of the rebase process.
 *
 * Obtain the instance for a briefcase via [[TxnManager.rebaser]].
 *
 * @beta
 */
export class RebaseManager {
  private _conflictHandlers?: IConflictHandler;
  private _customHandler?: RebaseHandler;
  private _aborting: boolean = false;
  private _disposed: boolean = false;

  /** Event raised before pull merge process begins.
   * @beta
   */
  public readonly onPullMergeBegin = new BeEvent<(changeset: ChangesetIdWithIndex) => void>();

  /** Event raised before a rebase operation begins.
   * @beta
   */
  public readonly onRebaseBegin = new BeEvent<(txns: TxnProps[]) => void>();

  /** Event raised before a transaction is rebased.
   * @beta
   */
  public readonly onRebaseTxnBegin = new BeEvent<(txnProps: TxnProps) => void>();
  /** Event raised after a transaction is rebased.
   * @beta
   */
  public readonly onRebaseTxnEnd = new BeEvent<(txnProps: TxnProps) => void>();

  /** Event raised after a rebase operation ends.
   * @beta
   */
  public readonly onRebaseEnd = new BeEvent<(txns: TxnProps[]) => void>();
  /** Event raised after pull merge process ends.
   * @beta
   */
  public readonly onPullMergeEnd = new BeEvent<(changeset: ChangesetIdWithIndex) => void>();

  /** Event raised before applying incoming changes.
   * @beta
   */
  public readonly onApplyIncomingChangesBegin = new BeEvent<(changesets: ChangesetProps[]) => void>();

  /** Event raised after applying incoming changes.
   * @beta
   */
  public readonly onApplyIncomingChangesEnd = new BeEvent<(changes: ChangesetProps[]) => void>();

  /** Event raised before reversing local changes.
   * @beta
   */
  public readonly onReverseLocalChangesBegin = new BeEvent<() => void>();

  /** Event raised after reversing local changes.
   * @beta
   */
  public readonly onReverseLocalChangesEnd = new BeEvent<(txns: TxnProps[]) => void>();

  /** Event raised before downloading changesets.
   * @beta
   */
  public readonly onDownloadChangesetsBegin = new BeEvent<() => void>();

  /** Event raised after downloading changesets.
   * @beta
   */
  public readonly onDownloadChangesetsEnd = new BeEvent<() => void>();


  /** @internal */
  public notifyPullMergeBegin(changeset: ChangesetIdWithIndex) {
    this.onPullMergeBegin.raiseEvent(changeset);
    IpcHost.notifyTxns(this._iModel, "notifyPullMergeBegin", changeset);
  }
  /** @internal */
  public notifyPullMergeEnd(changeset: ChangesetIdWithIndex) {
    this.onPullMergeEnd.raiseEvent(changeset);
    IpcHost.notifyTxns(this._iModel, "notifyPullMergeEnd", changeset);
  }
  /** @internal */
  public notifyApplyIncomingChangesBegin(changes: ChangesetProps[]) {
    this.onApplyIncomingChangesBegin.raiseEvent(changes);
    IpcHost.notifyTxns(this._iModel, "notifyApplyIncomingChangesBegin", changes);
  }
  /** @internal */
  public notifyApplyIncomingChangesEnd(changes: ChangesetProps[]) {
    this.onApplyIncomingChangesEnd.raiseEvent(changes);
    IpcHost.notifyTxns(this._iModel, "notifyApplyIncomingChangesEnd", changes);
  }
  /** @internal */
  public notifyReverseLocalChangesBegin() {
    this.onReverseLocalChangesBegin.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyReverseLocalChangesBegin");
  }
  /** @internal */
  public notifyReverseLocalChangesEnd(txns: TxnProps[]) {
    this.onReverseLocalChangesEnd.raiseEvent(txns);
    IpcHost.notifyTxns(this._iModel, "notifyReverseLocalChangesEnd", txns);
  }
  /** @internal */
  public notifyDownloadChangesetsBegin() {
    this.onDownloadChangesetsBegin.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyDownloadChangesetsBegin");
  }
  /** @internal */
  public notifyDownloadChangesetsEnd() {
    this.onDownloadChangesetsEnd.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyDownloadChangesetsEnd");
  }
  /** @internal */
  public notifyRebaseBegin(txns: TxnProps[]) {
    this.onRebaseBegin.raiseEvent(txns);
    IpcHost.notifyTxns(this._iModel, "notifyRebaseBegin", txns);
  }
  /** @internal */
  public notifyRebaseEnd(txns: TxnProps[]) {
    this.onRebaseEnd.raiseEvent(txns);
    IpcHost.notifyTxns(this._iModel, "notifyRebaseEnd", txns);
  }
  /** @internal */
  public notifyRebaseTxnBegin(txnProps: TxnProps) {
    this.onRebaseTxnBegin.raiseEvent(txnProps);
    IpcHost.notifyTxns(this._iModel, "notifyRebaseTxnBegin", txnProps);
  }
  /** @internal */
  public notifyRebaseTxnEnd(txnProps: TxnProps) {
    this.onRebaseTxnEnd.raiseEvent(txnProps);
    IpcHost.notifyTxns(this._iModel, "notifyRebaseTxnEnd", txnProps);
  }

  /** @alpha */
  public constructor(private _iModel: BriefcaseDb) { }

  /** Disposes of this RebaseManager, clearing all event listeners.
   * Also calls [[RebaseHandler.dispose]] on the registered custom handler, if any.
   * Subsequent calls are ignored.
   * @beta
   */
  public dispose(): void {
    if (this._disposed)
      return;
    this._disposed = true;
    this._customHandler?.dispose?.();
    this.onPullMergeBegin.clear();
    this.onRebaseBegin.clear();
    this.onRebaseTxnBegin.clear();
    this.onRebaseTxnEnd.clear();
    this.onRebaseEnd.clear();
    this.onPullMergeEnd.clear();
    this.onApplyIncomingChangesBegin.clear();
    this.onApplyIncomingChangesEnd.clear();
    this.onReverseLocalChangesBegin.clear();
    this.onReverseLocalChangesEnd.clear();
    this.onDownloadChangesetsBegin.clear();
    this.onDownloadChangesetsEnd.clear();
  }

  /**
   * Resumes the rebase process for the current iModel, applying any pending local changes
   * on top of the latest pulled changes from the remote source.
   *
   * This method performs the following steps:
   * 1. Begins the rebase and raises [[RebaseManager.onRebaseBegin]].
   * 2. For each local transaction that needs to be rebased:
   *    - Raises [[RebaseManager.onRebaseTxnBegin]].
   *    - Reinstates the transaction's local changes, unless the custom [[RebaseHandler]]'s `shouldReinstate` returns `false`.
   *    - Calls [[RebaseHandler.recompute]] if a custom handler was set via [[RebaseManager.setCustomHandler]].
   *    - Updates the transaction with the resulting changes and raises [[RebaseManager.onRebaseTxnEnd]].
   * 3. Ends the rebase, raises [[RebaseManager.onRebaseEnd]], and saves changes if the iModel is not read-only.
   * 4. Drops the pull/merge restore point, if any, and raises [[RebaseManager.onPullMergeEnd]].
   *
   * If an error occurs, only the changes of the transaction currently being rebased are abandoned and the error is rethrown.
   * The rebase remains in progress: call `resume` again to retry, or [[RebaseManager.abort]] to roll back the pull/merge.
   * If the pull/merge used semantic rebase (see [[IModelHostOptions.useSemanticRebase]]), retrying with `resume` is not supported;
   * use [[RebaseManager.abort]] if [[RebaseManager.canAbort]] returns `true`.
   *
   * @throws Error if a transaction cannot be found or if any step in the rebase process fails.
   * @beta
   */
  public async resume() {
    const nativeDb = this._iModel[_nativeDb];
    const txns = this._iModel.txns;
    try {
      const reversedTxns = nativeDb.pullMergeRebaseBegin();
      const reversedTxnProps = reversedTxns.map((_) => txns.getTxnProps(_)).filter((_): _ is TxnProps => _ !== undefined);
      this.notifyRebaseBegin(reversedTxnProps);

      let txnId = nativeDb.pullMergeRebaseNext();
      while (txnId) {
        const txnProps = txns.getTxnProps(txnId);
        if (!txnProps) {
          throw new Error(`Transaction ${txnId} not found`);
        }
        this.notifyRebaseTxnBegin(txnProps);
        Logger.logInfo(BackendLoggerCategory.IModelDb, `Rebasing local changes for transaction ${txnId}`);
        const shouldReinstate = this._customHandler?.shouldReinstate(txnProps) ?? true;
        if (shouldReinstate) {
          nativeDb.pullMergeRebaseReinstateTxn();
          Logger.logInfo(BackendLoggerCategory.IModelDb, `Reinstated local changes for transaction ${txnId}`);
        }

        if (this._customHandler) {
          await this._customHandler.recompute(txnProps);
        }

        nativeDb.pullMergeRebaseUpdateTxn();
        this.notifyRebaseTxnEnd(txnProps);
        txnId = nativeDb.pullMergeRebaseNext();
      }

      nativeDb.pullMergeRebaseEnd();
      this.notifyRebaseEnd(reversedTxnProps);
      if (!nativeDb.isReadonly) {
        nativeDb.saveChanges("Merge.");
      }
      if (BriefcaseManager.containsRestorePoint(this._iModel, BriefcaseManager.PULL_MERGE_RESTORE_POINT_NAME)) {
        BriefcaseManager.dropRestorePoint(this._iModel, BriefcaseManager.PULL_MERGE_RESTORE_POINT_NAME);
      }
      this.notifyPullMergeEnd(this._iModel.changeset);
    } catch (err) {
      nativeDb.pullMergeRebaseAbortTxn();
      throw err;
    }
  }

  /**
   * Resumes the rebase process for the current iModel, applying any pending local changes
   * on top of the latest pulled changes from the remote source.
   *
   * This method performs the following steps:
   * 1. Begins the rebase process using the native database.
   * 2. Iterates through each transaction that needs to be rebased:
   *    - Retrieves transaction properties.
   *    - Raises events before and after rebasing each transaction.
   *    - Optionally reinstates local changes based on the rebase handler.
   *    - Optionally recomputes transaction data using the rebase handler.
   *    - Updates the transaction in the native database.
   * 3. Ends the rebase process and saves changes if the database is not read-only.
   * 4. Drops any restore point associated with the pull-merge operation.
   *
   * If an error occurs during the process, the rebase is aborted and the error is rethrown.
   *
   * @throws {Error} If a transaction cannot be found or if any step in the rebase process fails.
   * @internal
   */
  public async resumeSemantic() {
    const nativeDb = this._iModel[_nativeDb];
    const txns = this._iModel.txns;
    try {
      const reversedTxns = nativeDb.pullMergeRebaseBegin();
      const reversedTxnProps = reversedTxns.map((_) => txns.getTxnProps(_)).filter((_): _ is TxnProps => _ !== undefined);
      this.notifyRebaseBegin(reversedTxnProps);

      let txnId = nativeDb.pullMergeRebaseNext();
      while (txnId) {
        const txnProps = txns.getTxnProps(txnId);
        if (!txnProps) {
          throw new IModelError(IModelStatus.NotFound, `Transaction ${txnId} not found`);
        }

        this.notifyRebaseTxnBegin(txnProps);
        Logger.logInfo(BackendLoggerCategory.IModelDb, `Rebasing local changes for transaction ${txnId}`);
        const shouldReinstate = this._customHandler?.shouldReinstate(txnProps) ?? true;
        if (shouldReinstate) {
          await this.reinstateSemanticChangeSet(txnProps);
          Logger.logInfo(BackendLoggerCategory.IModelDb, `Reinstated local changes for transaction ${txnId}`);
        }

        if (this._customHandler) {
          await this._customHandler.recompute(txnProps);
        }

        nativeDb.pullMergeRebaseUpdateTxn();
        this.purgeSchemaFolderForNoopSchemaChange(txnProps);
        this.notifyRebaseTxnEnd(txnProps);

        txnId = nativeDb.pullMergeRebaseNext();
      }

      nativeDb.pullMergeRebaseEnd();
      this.notifyRebaseEnd(reversedTxnProps);
      if (!nativeDb.isReadonly) {
        nativeDb.saveChanges("Merge.");
      }
      if (BriefcaseManager.containsRestorePoint(this._iModel, BriefcaseManager.PULL_MERGE_RESTORE_POINT_NAME)) {
        BriefcaseManager.dropRestorePoint(this._iModel, BriefcaseManager.PULL_MERGE_RESTORE_POINT_NAME);
      }
      BriefcaseManager.deleteRebaseFolders(this._iModel, true); // clean up all rebase folders after successful rebase
      this.notifyPullMergeEnd(this._iModel.changeset);
    } catch (err) {
      Logger.logError(BackendLoggerCategory.IModelDb, `Error during semantic rebase at transaction ${txns.getCurrentTxnId()}`, () => BentleyError.getErrorProps(err));
      nativeDb.pullMergeRebaseAbortTxn();
      throw err;
    }
  }

  /**
   * Checks if the transaction is a schema change and if it was a noop change during rebase, purges the local folder for that txn
   * @param txnProps
   */
  private purgeSchemaFolderForNoopSchemaChange(txnProps: TxnProps) {
    if (txnProps.type === "ECSchema" || txnProps.type === "Schema") {
      const newProps = this._iModel.txns.getTxnProps(txnProps.id);
      if (newProps === undefined) { // if new props is undefined that means after importing the schemas it was a no op change so the txn is deleted from table and therefore we also donot need thwe local folder anymore
        BriefcaseManager.deleteTxnSchemaFolder(this._iModel, txnProps.id); // delete the folder after importing
      }
    }
  }
  /**
   * Reinstantes the semantic changeset data for the given txnProps, both schema as well as data changesets
    * @param txnProps
   * @throws IModelError if local folder for transaction does not exist
   */
  private async reinstateSemanticChangeSet(txnProps: TxnProps) {
    if (txnProps.type === "ECSchema" || txnProps.type === "Schema") {

      if (!BriefcaseManager.semanticRebaseSchemaFolderExists(this._iModel, txnProps.id)) {
        throw new IModelError(IModelStatus.BadRequest, `Local folder does not exist for transaction ${txnProps.id}`);
      }

      const schemasToImport = BriefcaseManager.getSchemasForTxn(this._iModel, txnProps.id);
      const nativeImportOptions: IModelJsNative.SchemaImportOptions = {
        schemaLockHeld: true,
      };
      this._iModel[_nativeDb].importSchemasDuringSemanticRebase(schemasToImport, nativeImportOptions);
      this._iModel.clearCaches();
    }
    else if (txnProps.type === "Ddl") {
      // DDL changes are already applied by importSchemasDuringSemanticRebase above — skip native reinstatement
      // to avoid UNIQUE constraint violations on ec_Property and similar schema tables.
    }
    else if (txnProps.type === "Data") {

      if (!BriefcaseManager.semanticRebaseDataFolderExists(this._iModel, txnProps.id)) {
        throw new IModelError(IModelStatus.BadRequest, `Local folder does not exist for transaction ${txnProps.id}`);
      }

      for await (const instance of BriefcaseManager.getChangedInstancesDataForTxn(this._iModel, txnProps.id)) {
        if (instance.$meta.isIndirectChange) {
          this._iModel.txns.withIndirectTxnMode(() => {
            this.applyInstancePatch(instance);
          });
          continue;
        }
        this.applyInstancePatch(instance);
      }

      BriefcaseManager.deleteTxnDataFolder(this._iModel, txnProps.id); // delete the folder after importing
    }
    else {
      this._iModel[_nativeDb].pullMergeRebaseReinstateTxn();
    }
  }

  /**
   * Applies instance patch during rebase
   * @param instance
   */
  private applyInstancePatch(instance: InstancePatch) {
    const nativeDb = this._iModel[_nativeDb];
    const { $meta, ...props } = instance;
    switch ($meta.op) {
      case "Inserted": {
        if (!props)
          throw new IModelError(IModelStatus.BadRequest, "InstancePatch with op 'Inserted' must have props");
        const options = { forceUseId: true, convertClassIdsToClassNames: true };
        const id = nativeDb.insertInstance(props, options);
        if (!Id64.isValidId64(id))
          throw new IModelError(IModelStatus.BadRequest, `Failed to insert instance with id ${props.ECInstanceId}`);
        break;
      }
      case "Updated": {
        if (!props)
          throw new IModelError(IModelStatus.BadRequest, "InstancePatch with op 'Updated' must have props");
        const isSuccess = nativeDb.updateInstance(props, { convertClassIdsToClassNames: true });
        if (!isSuccess)
          throw new IModelError(IModelStatus.BadRequest, `Failed to update instance with id ${props.ECInstanceId}`);
        break;
      }
      case "Deleted": {
        const key = { ECInstanceId: props.ECInstanceId, ECClassId: props.ECClassId };   // eslint-disable-line @typescript-eslint/naming-convention
        const isSuccess = nativeDb.deleteInstance(key, { convertClassIdsToClassNames: true });
        if (!isSuccess)
          throw new IModelError(IModelStatus.BadRequest, `Failed to delete instance with id ${props.ECInstanceId}`);
        break;
      }
      default:
        throw new IModelError(IModelStatus.BadRequest, `Unknown InstancePatch op '${$meta.op as string}'`);
    }
  }

  /**
   * Determines whether the in-progress pull/merge can be rolled back via [[RebaseManager.abort]].
   *
   * A pull/merge can be aborted only while it is in progress (see [[RebaseManager.inProgress]]) and a pull/merge restore point exists.
   * The restore point is created at the start of a pull/merge only if the briefcase has pending local transactions, none of which
   * contain schema changes, and [[IModelHostOptions.disableRestorePointOnPullMerge]] is not set.
   *
   * @returns `true` if a pull/merge is in progress and its restore point exists; otherwise, `false`.
   * @beta
   */
  public canAbort() {
    return this.inProgress() && BriefcaseManager.containsRestorePoint(this._iModel, BriefcaseManager.PULL_MERGE_RESTORE_POINT_NAME);
  }

  /**
   * Aborts the in-progress pull/merge, restoring the briefcase to the state it was in before the pull began,
   * including its parent changeset and local transactions. Any unsaved changes are discarded first.
   *
   * [[RebaseManager.isAborting]] is `true` while the restore is running.
   *
   * @returns A promise that resolves when the restore operation is complete.
   * @throws Error if the pull/merge cannot be aborted (see [[RebaseManager.canAbort]]).
   * @beta
   */
  public async abort(): Promise<void> {
    if (this.canAbort()) {
      this._aborting = true;
      try {

        if (this._iModel.txns.hasUnsavedChanges) {
          this._iModel[_nativeDb].abandonChanges();
        }
        await BriefcaseManager.restorePoint(this._iModel, BriefcaseManager.PULL_MERGE_RESTORE_POINT_NAME);
      } finally {
        this._aborting = false;
      }
    } else {
      throw new Error("No restore point to abort to");
    }
  }

  /**
   * Sets the [[RebaseHandler]] invoked for each local transaction while it is rebased during a pull/merge.
   *
   * Only one handler can be set. Setting a new handler replaces the previous one, logs a warning, and does not call
   * [[RebaseHandler.dispose]] on the replaced handler.
   *
   * @param handler - The handler that decides whether to reinstate, and how to recompute, each rebased transaction.
   * @beta
   */
  public setCustomHandler(handler: RebaseHandler) {
    if (this._customHandler) {
      Logger.logWarning(BackendLoggerCategory.IModelDb, "Rebase handler already set");
    }
    this._customHandler = handler;
  }

  /**
   * Determines whether a pull/merge is currently in progress. Same as `this.isRebasing || this.isMerging`.
   * @returns `true` if the briefcase is currently merging or rebasing changes; otherwise, `false`.
   * @beta
   */
  public inProgress() {
    return this._iModel[_nativeDb].pullMergeGetStage() !== "None";
  }

  /**
   * Indicates whether [[RebaseManager.abort]] is currently rolling back a pull/merge.
   *
   * @returns `true` while an abort is in progress; otherwise, `false`.
   * @beta
   */
  public get isAborting(): boolean {
    return this._aborting;
  }

  /**
   * Indicates whether the pull/merge is in the rebasing stage, in which local transactions are being reinstated
   * on top of the incoming changesets.
   *
   * @returns `true` if the briefcase is currently rebasing local changes; otherwise, `false`.
   * @beta
   */
  public get isRebasing() {
    return this._iModel[_nativeDb].pullMergeGetStage() === "Rebasing";
  }

  /**
   * Indicates whether the pull/merge is in the merging stage, in which incoming changesets are being applied.
   *
   * @returns `true` if the briefcase is currently merging incoming changes; otherwise, `false`.
   * @beta
   */
  public get isMerging() {
    return this._iModel[_nativeDb].pullMergeGetStage() === "Merging";
  }

  /**
   * Attempts to resolve a changeset conflict by invoking the handlers registered via [[RebaseManager.addConflictHandler]].
   *
   * Called during rebase for conflicts not already resolved by the built-in rules. Handlers are invoked from most recently
   * to least recently added; the first handler that returns a resolution wins. If no handler resolves the conflict,
   * returns `undefined` and the default resolution is applied.
   *
   * @param args - The arguments describing the changeset conflict to resolve.
   * @returns The conflict resolution provided by a handler, or `undefined` if no handler resolves the conflict.
   * @internal
   */
  public onConflict(args: RebaseChangesetConflictArgs): DbConflictResolution | undefined {
    let curr = this._conflictHandlers;
    while (curr) {
      const resolution = curr.handler(args);
      if (resolution !== undefined) {
        Logger.logTrace(BackendLoggerCategory.IModelDb, `Conflict handler ${curr.id} resolved conflict`);
        return resolution;
      }
      curr = curr.next;
    }
    return undefined
  }

  /**
   * Registers a new conflict handler for rebase changeset conflicts.
   *
   * @param args - An object containing:
   *   - `id`: A unique identifier for the conflict handler.
   *   - `handler`: A function that handles rebase changeset conflicts and returns a `DbConflictResolution` or `undefined`.
   * @throws IModelError if a conflict handler with the same `id` already exists.
   *
   * @remarks
   * Conflict handlers are used during changeset rebase operations to resolve conflicts.
   * Each handler must have a unique `id`. Attempting to register a handler with a duplicate `id` will result in an error.
   * The most recently added handler is invoked first. A handler should return `undefined` to defer to the next handler.
   * A handler must not throw; if it does, the transaction being rebased is aborted.
   * @internal
   */
  public addConflictHandler(args: { id: string, handler: (args: RebaseChangesetConflictArgs) => DbConflictResolution | undefined }) {
    const idExists = (id: string) => {
      let curr = this._conflictHandlers;
      while (curr) {
        if (curr.id === id)
          return true;
        curr = curr.next;
      }
      return false;
    }
    if (idExists(args.id))
      throw new IModelError(DbResult.BE_SQLITE_ERROR, `Conflict handler with id ${args.id} already exists`);
    this._conflictHandlers = { ...args, next: this._conflictHandlers };
  }

  /**
   * Removes a conflict handler previously registered via [[RebaseManager.addConflictHandler]].
   * If no handler with the given `id` is registered, the method does nothing.
   *
   * @param id - The unique identifier of the conflict handler to remove.
   * @internal
   */
  public removeConflictHandler(id: string) {
    if (!this._conflictHandlers)
      return;

    if (this._conflictHandlers?.id === id) {
      this._conflictHandlers = this._conflictHandlers.next;
      return;
    }

    let prev = this._conflictHandlers;
    let curr = this._conflictHandlers?.next;
    while (curr) {
      if (curr.id === id) {
        prev.next = curr.next;
        return;
      }
      prev = curr;
      curr = curr.next;
    }
  }
}

/** Manages local changes to a [[BriefcaseDb]] via [Txns]($docs/learning/InteractiveEditing.md)
 * @public @preview
 */
export class TxnManager {
  /** @internal */
  private _isDisposed = false;
  /** @internal */
  private _withIndirectChangeRefCounter = 0;
  /** @internal */
  public get isDisposed(): boolean {
    return this._isDisposed;
  }

  /** Manages rebasing local changes onto incoming changesets during pull/merge.
   * @beta
   */
  public readonly rebaser: RebaseManager;

  /** @internal */
  constructor(private _iModel: BriefcaseDb) {
    this.rebaser = new RebaseManager(_iModel);
    _iModel.onBeforeClose.addOnce(() => {
      this._isDisposed = true;
      this.rebaser.dispose();
    });
  }

  /** Array of errors from dependency propagation */
  public readonly validationErrors: ValidationError[] = [];

  private get _nativeDb() { return this._iModel[_nativeDb]; }
  private _getElementClass(elClassName: string): typeof Element {
    return this._iModel.getJsClass<typeof Element>(elClassName);
  }
  private _getRelationshipClass(relClassName: string): typeof Relationship {
    return this._iModel.getJsClass<typeof Relationship>(relClassName);
  }

  /** If a -watch file exists for this iModel, update its timestamp so watching processes can be
   * notified that we've modified the briefcase.
   * @internal Used by IModelDb on push/pull.
   */
  public touchWatchFile(): void {
    // This is an async call. We don't have any reason to await it.
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    touch(this._iModel.watchFilePathName, { nocreate: true });
  }

  /** @internal */
  protected _onBeforeOutputsHandled(elClassName: string, elId: Id64String): void {
    // as any necessary to access protected static method on Element and subclasses).
    const iModel = this._iModel;
    const indirectEditTxn = iModel.getIndirectTxn();
    assert(undefined !== indirectEditTxn);
    (this._getElementClass(elClassName) as any).onBeforeOutputsHandledArg({ elId, iModel, indirectEditTxn });
  }
  /** @internal */
  protected _onAllInputsHandled(elClassName: string, elId: Id64String): void {
    // as any necessary to access protected static method on Element and subclasses).
    const iModel = this._iModel;
    const indirectEditTxn = iModel.getIndirectTxn();
    assert(undefined !== indirectEditTxn);
    (this._getElementClass(elClassName) as any).onAllInputsHandledArg({ elId, iModel, indirectEditTxn });
  }
  /** @internal */
  protected _onRootChanged(props: RelationshipProps): void {
    const iModel = this._iModel;
    const indirectEditTxn = iModel.getIndirectTxn();
    assert(undefined !== indirectEditTxn);
    this._getRelationshipClass(props.classFullName).onRootChangedArg({ props, iModel, indirectEditTxn });
  }
  /** @internal */
  protected _onDeletedDependency(props: RelationshipProps): void {
    const iModel = this._iModel;
    const indirectEditTxn = iModel.getIndirectTxn();
    assert(undefined !== indirectEditTxn);
    this._getRelationshipClass(props.classFullName).onDeletedDependencyArg({ props, iModel, indirectEditTxn });
  }
  /** @internal */
  protected _onBeginValidate() { this.validationErrors.length = 0; }

  /** called from native code after validation of a Txn, either from saveChanges or apply changeset.
   * @internal
   */
  protected _onEndValidate() {
    ChangedEntitiesProc.process(this._iModel, this);
    this.onEndValidation.raiseEvent();
    // TODO: if (this.validationErrors.length !== 0) throw new IModelError(validation ...)
  }

  /** Called by native code during semantic rebase while reversing local changes to create instance patches to be used for reinstating changes.
   * @internal */
  protected _captureInstanceChanges(id: TxnIdString) {
    if (BriefcaseManager.semanticRebaseDataFolderExists(this._iModel, id)) return; // if folder already exists that means we have already captured the changes for this txn during this rebase so we can skip capturing again

    // We shouldn't use strict mode here because lets think of a scenario:
    // 1) an element is inserted in a txn which inserted some data in table A first row
    // 2) In second txn, importing a schema increased the number of columns of table A
    // 3) During rebase when we are reversing the schema txn, the newly added columns are not deleted
    // so using strict mode will cause error in this case when we will try to capture changes for first txn
    // because the number of columns in table A will be different than what it was when the changes were originally made.
    // So to avoid this issue we are not using strict mode here.
    using reader = ChangesetReader.openTxn({ db: this._iModel, txnId: id, rowOptions: { classIdsToClassNames: true, abbreviateBlobs: false } });
    using pcu = new PartialChangeUnifier(ChangeUnifierCache.createSqliteBackedCache());
    while (reader.step()) {
      pcu.appendFrom(reader);
    }
    BriefcaseManager.storeChangedInstancesForSemanticRebase(this._iModel, id, pcu.instances);
  }

  /** @internal */
  protected _onGeometryChanged(modelProps: ModelGeometryChangesProps[]) {
    this.onGeometryChanged.raiseEvent(modelProps);
    IpcHost.notifyEditingScope(this._iModel, "notifyGeometryChanged", modelProps); // send to frontend
  }

  /** @internal */
  protected _onGeometryGuidsChanged(changes: ModelIdAndGeometryGuid[]): void {
    this.onModelGeometryChanged.raiseEvent(changes);
    IpcHost.notifyTxns(this._iModel, "notifyGeometryGuidsChanged", changes);
  }

  /** @internal */
  protected _onCommit() {
    this.onCommit.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyCommit");
  }

  /** @internal */
  protected _onCommitted() {
    this.touchWatchFile();
    this.onCommitted.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyCommitted", this.hasPendingTxns, Date.now());
  }

  /** @internal */
  protected _onReplayExternalTxns() {
    this.onReplayExternalTxns.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyReplayExternalTxns");
  }

  /** @internal */
  protected _onReplayedExternalTxns() {
    this.onReplayedExternalTxns.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyReplayedExternalTxns");
  }

  /** @internal */
  protected _onChangesApplied() {
    // Should only clear instance caches, not all caches
    this._iModel.clearCaches({ instanceCachesOnly: true });
    this._iModel[_refreshGeographicCoordinateSystem]();
    ChangedEntitiesProc.process(this._iModel, this);
    this.onChangesApplied.raiseEvent();
    IpcHost.notifyTxns(this._iModel, "notifyChangesApplied");
  }

  /** @internal */
  protected _onBeforeUndoRedo(isUndo: boolean) {
    this.onBeforeUndoRedo.raiseEvent(isUndo);
    IpcHost.notifyTxns(this._iModel, "notifyBeforeUndoRedo", isUndo);
  }

  /** @internal */
  protected _onAfterUndoRedo(isUndo: boolean) {
    this.touchWatchFile();
    this.onAfterUndoRedo.raiseEvent(isUndo);
    IpcHost.notifyTxns(this._iModel, "notifyAfterUndoRedo", isUndo);
  }

  /** @internal */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  public _onChangesPushed(changeset: ChangesetIndexAndId) {
    this.touchWatchFile();
    this.onChangesPushed.raiseEvent(changeset);
    IpcHost.notifyTxns(this._iModel, "notifyPushedChanges", changeset);
  }

  /** @internal */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  public _onChangesPulled(changeset: ChangesetIndexAndId) {
    this.touchWatchFile();
    this.onChangesPulled.raiseEvent(changeset);
    IpcHost.notifyTxns(this._iModel, "notifyPulledChanges", changeset);
  }

  /** @internal */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  public _onChangesDiscarded(changeset: ChangesetIndexAndId) {
    this.touchWatchFile();
    this.onChangesDiscarded.raiseEvent(changeset);
    IpcHost.notifyTxns(this._iModel, "notifyChangesDiscarded", changeset);
  }

  private _onRebaseLocalTxnConflict(internalArg: DbRebaseChangesetConflictArgs): DbConflictResolution {
    const args = new RebaseChangesetConflictArgs(internalArg, this._iModel);

    const getChangeMetaData = () => {
      return {
        parent: this._iModel.changeset,
        txn: args.txn,
        table: args.tableName,
        op: args.opcode,
        cause: args.cause,
        indirect: args.indirect,
        primarykey: args.getPrimaryKeyValues(),
        fkConflictCount: args.cause === "ForeignKey" ? args.getForeignKeyConflicts() : undefined,
      };
    }

    // Build the metadata only when it gets logged, and right away rather than as a callback: args are only valid during this call.
    const logInfo = (message: string) => {
      if (Logger.isEnabled(BackendLoggerCategory.IModelDb, LogLevel.Info))
        Logger.logInfo(BackendLoggerCategory.IModelDb, message, getChangeMetaData());
    };

    // Default conflict resolution for which custom handler is never called.
    // A local txn that imported a domain replays an insert to `dgn_Domain` for a domain the
    // just-merged changesets already registered. Both rows describe the same domain, so the
    // merged row wins and the local insert is dropped. Only a primary key collision on an insert
    // is benign - an update or delete whose "before" values do not match (`Data`) describes a real
    // divergence and is left to the handlers below.
    if (args.tableName === "dgn_Domain" && args.cause === "Conflict" && args.opcode === "Inserted") {
      logInfo("dgn_Domain insert conflict during rebase. Keeping the merged row and skipping the local change.");
      return DbConflictResolution.Skip;
    }

    if (args.tableName === "sqlite_stat1" && (args.cause === "Conflict" || args.cause === "Data")) {
      logInfo("sqlite_stat1 conflict during rebase. Keeping the local statistics.");
      return DbConflictResolution.Replace;
    }

    // Where schema sync is in use, native has already resolved ec_ rows by comparing sync db
    // versions before we get here.
    if (args.cause === "Data" && !args.indirect) {
      if (args.tableName.startsWith("ec_")) {
        return DbConflictResolution.Skip;
      }
    }

    if (args.cause === "Conflict") {
      if (args.tableName.startsWith("ec_")) {
        return DbConflictResolution.Skip;
      }

      // Skip PRIMARY KEY conflicts for inserted rows that were pre-reserved via SchemaSync - these are the same shared element.
      const isReserved = (id: unknown) => typeof id === "string" && Id64.getBriefcaseId(id) === BriefcaseIdValue.SchemaSyncElementReserved;
      const pkValues = args.getPrimaryKeyValues();
      if (args.opcode === "Inserted" && pkValues.length > 0 && pkValues.every(isReserved)) {
        return DbConflictResolution.Skip;
      }
    }

    try {
      const resolution = this.rebaser.onConflict(args);
      if (resolution !== undefined)
        return resolution;
    } catch (err) {
      const msg = `Rebase failed. Custom conflict handler should not throw exception. Aborting txn. ${BentleyError.getErrorMessage(err)}`;
      Logger.logError(BackendLoggerCategory.IModelDb, msg, getChangeMetaData());
      args.setLastError(msg);
      return DbConflictResolution.Abort;
    }

    if (args.cause === "Data" && !args.indirect) {
      logInfo("UPDATE/DELETE before value do not match with one in db or CASCADE action was triggered. Local change will replace existing.");
      return DbConflictResolution.Replace;
    }

    if (args.cause === "Conflict") {
      const msg = "PRIMARY KEY insert conflict. Aborting rebase.";
      Logger.logError(BackendLoggerCategory.IModelDb, msg, getChangeMetaData());
      args.setLastError(msg);
      return DbConflictResolution.Abort;
    }

    if (args.cause === "ForeignKey") {
      const msg = `Foreign key conflicts in ChangeSet. Aborting rebase.`;
      logInfo(msg);
      args.setLastError(msg);
      return DbConflictResolution.Abort;
    }

    if (args.cause === "NotFound") {
      logInfo("PRIMARY KEY not found. Skipping local change.");
      return DbConflictResolution.Skip;
    }

    if (args.cause === "Constraint") {
      logInfo("Constraint violation detected. Generally caused by db constraints like UNIQUE index. Skipping local change.");
      return DbConflictResolution.Skip;
    }

    return DbConflictResolution.Replace;
  }


  /**
   * Retrieves the txn properties for a given txn ID.
   *
   * @param id - The unique identifier of the transaction.
   * @returns The properties of the transaction if found; otherwise, `undefined`.
   * @beta
   */
  public getTxnProps(id: TxnIdString): TxnProps | undefined {
    return this._iModel[_nativeDb].getTxnProps(id);
  }

  /**
   * Iterates over all transactions, from first to last, yielding each transaction's properties.
   *
   * @returns A generator yielding the [[TxnProps]] of each transaction.
   * @beta
   */
  public *queryTxns(): Generator<TxnProps> {
    let txn = this.getTxnProps(this.queryFirstTxnId());
    while (txn) {
      yield txn;
      txn = txn.nextId ? this.getTxnProps(txn.nextId) : undefined;
    }
  }

  /**
   * Retrieves the properties of the most recently saved txn (for example via [[EditTxn.saveChanges]]), if any.
   *
   * @returns The properties of the last saved txn, or `undefined` if none exist.
   * @beta
   */
  public getLastSavedTxnProps(): TxnProps | undefined {
    return this.getTxnProps(this.queryPreviousTxnId(this.getCurrentTxnId()));
  }

  /** Dependency handlers may call method this to report a validation error.
   * @param error The error. If error.fatal === true, saving the changes fails. Otherwise the error is a warning and the changes are saved.
   */
  public reportError(error: ValidationError) {
    this.validationErrors.push(error);
    this._nativeDb.logTxnError(error.fatal);
  }

  /** Determine whether any fatal validation errors have occurred during dependency propagation.  */
  public get hasFatalError(): boolean { return this._nativeDb.hasFatalTxnError(); }

  /** @internal */
  public readonly onEndValidation = new BeEvent<() => void>();

  /** Called after validation completes from [[IModelDb.saveChanges]].
   * The argument to the event holds the list of elements that were inserted, updated, and deleted.
   * Each changed entity includes its `id`, `classId`, and [[TxnChangedEntity.metadata]]. Use `metadata.classFullName` for an exact class match or `metadata.is` to match a class or one of its subclasses.
   * @example
   * ```ts
   * iModel.txns.onElementsChanged.addListener((changes) => {
   *   for (const change of changes.inserts) {
   *     if (change.metadata.classFullName === "MySchema:MyElement")
   *       invalidateCache();
   *   }
   *
   *   for (const change of changes.updates) {
   *     if (change.metadata.is("BisCore:GeometricElement"))
   *       invalidateGeometryCache(change.id);
   *   }
   * });
   * ```
   * @note If there are many changed elements in a single Txn, the notifications are sent in batches so this event *may be called multiple times* per Txn.
   */
  public readonly onElementsChanged = new BeEvent<(changes: TxnChangedEntitiesWithMetadata) => void>();

  /** Called after validation completes from [[IModelDb.saveChanges]].
   * The argument to the event holds the list of models that were inserted, updated, and deleted.
   * Each changed model includes its `id`, `classId`, and [[TxnChangedEntity.metadata]]. Use `metadata.classFullName` for an exact class match or `metadata.is` to match a class or one of its subclasses.
   * @note If there are many changed models in a single Txn, the notifications are sent in batches so this event *may be called multiple times* per Txn.
   */
  public readonly onModelsChanged = new BeEvent<(changes: TxnChangedEntitiesWithMetadata) => void>();

  /** Event raised after the geometry within one or more [[GeometricModel]]s is modified by applying a changeset or validation of a transaction.
   * A model's geometry can change as a result of:
   *  - Insertion or deletion of a geometric element within the model; or
   *  - Modification of an existing element's geometric properties; or
   *  - An explicit request to flag it as changed via [[IModelDb.Models.updateModel]].
   */
  public readonly onModelGeometryChanged = new BeEvent<(changes: ReadonlyArray<ModelIdAndGeometryGuid>) => void>();

  public readonly onGeometryChanged = new BeEvent<(models: ModelGeometryChangesProps[]) => void>();
  /** Event raised before a commit operation is performed. Initiated by a call to [[IModelDb.saveChanges]], unless there are no changes to save. */
  public readonly onCommit = new BeEvent<() => void>();
  /** Event raised after a commit operation has been performed. Initiated by a call to [[IModelDb.saveChanges]], even if there were no changes to save. */
  public readonly onCommitted = new BeEvent<() => void>();
  /** Event raised after a ChangeSet has been applied to this briefcase */
  public readonly onChangesApplied = new BeEvent<() => void>();
  /** Event raised before an undo/redo operation is performed. */
  public readonly onBeforeUndoRedo = new BeEvent<(isUndo: boolean) => void>();
  /** Event raised after an undo/redo operation has been performed.
   * @param _action The action that was performed.
   */
  public readonly onAfterUndoRedo = new BeEvent<(isUndo: boolean) => void>();
  /** Event raised for a read-only briefcase that was opened with the `watchForChanges` flag enabled when changes made by another connection are applied to the briefcase.
   * @see [[onReplayedExternalTxns]] for the event raised after all such changes have been applied.
   */
  public readonly onReplayExternalTxns = new BeEvent<() => void>();
  /** Event raised for a read-only briefcase that was opened with the `watchForChanges` flag enabled when changes made by another connection are applied to the briefcase.
   * @see [[onReplayExternalTxns]] for the event raised before the changes are applied.
   */
  public readonly onReplayedExternalTxns = new BeEvent<() => void>();

  /** Event raised after changes are pulled from iModelHub.
   * @see [[BriefcaseDb.pullChanges]].
   */
  public readonly onChangesPulled = new BeEvent<(parentChangeset: ChangesetIndexAndId) => void>();

  /**
   * Event raised before pushing changes to iModelHub. This is the final chance to perform any validation or
   * cancellation before the changes are sent. If a listener throws or returns a promise that rejects, the
   * push operation will be aborted. Listeners are allowed to make additional changes to the iModel if necessary,
   * and those changes will be included in the push (if it proceeds).
   *
   * If the push is happening as part of [[BriefcaseManager.pullMergePush]], and the listener throws or returns
   * a promise that rejects with an [[IModelError]] with an `errorNumber` of [[IModelHubStatus.PullIsRequired]],
   * then another pull will be attempted, following by another pre-push validation attempt. This will continue
   * as necessary up to the retry limit.
   * @see [[BriefcaseDb.pushChanges]].
   * @beta
   */
  public readonly onPrePushValidation = new BeAsyncEvent<() => Promise<void>>();

  /** Event raised after changes are pushed to iModelHub.
   * @see [[BriefcaseDb.pushChanges]].
   */
  public readonly onChangesPushed = new BeEvent<(parentChangeset: ChangesetIndexAndId) => void>();

  /** Event raised after [[BriefcaseDb.discardChanges]] permanently discards all of the briefcase's local (unpushed) changes.
   * @see [[BriefcaseDb.discardChanges]].
   * @beta
   */
  public readonly onChangesDiscarded = new BeEvent<(parentChangeset: ChangesetIndexAndId) => void>();

  /**
   * if handler is set and it does not return undefined then default handler will not be called
   * @internal
   * */
  public appCustomConflictHandler?: (args: DbRebaseChangesetConflictArgs) => DbConflictResolution | undefined;

  /**
   * Restart the current TxnManager session. This causes all Txns in the current session to no longer be undoable (as if the file was closed
   * and reopened.)
   * @note This can be quite disconcerting to the user expecting to be able to undo previously made changes. It should only be used
   * under extreme circumstances where damage to the file or session could happen if the currently committed are reversed. Use sparingly and with care.
   * Probably a good idea to alert the user it happened.
   */
  public restartSession() {
    this._nativeDb.restartTxnSession();
  }

  /** Determine whether current txn is propagating indirect changes or not. */
  public get isIndirectChanges(): boolean { return this.getMode() === "indirect" }

  /** Determine if there are currently any reversible (undoable) changes from this editing session. */
  public get isUndoPossible(): boolean { return this._nativeDb.isUndoPossible(); }

  /** Determine if there are currently any reinstatable (redoable) changes */
  public get isRedoPossible(): boolean { return this._nativeDb.isRedoPossible(); }

  /** Get the description of the operation that would be reversed by calling reverseTxns(1).
   * This is useful for showing the operation that would be undone, for example in a menu.
   */
  public getUndoString(): string { return this._nativeDb.getUndoString(); }

  /** Get a description of the operation that would be reinstated by calling reinstateTxn.
   * This is useful for showing the operation that would be redone, in a pull-down menu for example.
   */
  public getRedoString(): string { return this._nativeDb.getRedoString(); }

  /** Begin a new multi-Txn operation. This can be used to cause a series of Txns that would normally
   * be considered separate actions for undo to be grouped into a single undoable operation. This means that when reverseTxns(1) is called,
   * the entire group of changes are undone together. Multi-Txn operations can be nested and until the outermost operation is closed
   * all changes constitute a single operation.
   * @note This method must always be paired with a call to endMultiTxnAction.
   */
  public beginMultiTxnOperation(): DbResult { return this._nativeDb.beginMultiTxnOperation(); }

  /** End a multi-Txn operation */
  public endMultiTxnOperation(): DbResult { return this._nativeDb.endMultiTxnOperation(); }

  /** Return the depth of the multi-Txn stack. Generally for diagnostic use only. */
  public getMultiTxnOperationDepth(): number { return this._nativeDb.getMultiTxnOperationDepth(); }

  /** Reverse (undo) the most recent operation(s) to this IModelDb.
   * @note Consider using [[reverseTxnsAsync]] instead.
   * @param numOperations the number of operations to reverse. If this is greater than 1, the entire set of operations will
   *  be reinstated together when/if ReinstateTxn is called.
   * @note If there are any outstanding uncommitted changes, they are reversed.
   * @note The term "operation" is used rather than Txn, since multiple Txns can be grouped together via [[beginMultiTxnOperation]]. So,
   * even if numOperations is 1, multiple Txns may be reversed if they were grouped together when they were made.
   * @note If numOperations is too large only the operations are reversible are reversed.
   */
  public reverseTxns(numOperations: number): IModelStatus {
    if (this._nativeDb.hasUnsavedChanges()) {
      this._iModel.clearCaches({ instanceCachesOnly: true });
      this._nativeDb.abandonChanges();
      this._iModel[_refreshGeographicCoordinateSystem]();
    }
    return this._nativeDb.reverseTxns(numOperations);
  }

  /** Reverse the most recent operation.
   * @note Consider using [[reverseSingleTxnAsync]] instead.
   */
  public reverseSingleTxn(): IModelStatus {
    return this.reverseTxns(1);
  }

  /** Reverse all changes back to the beginning of the session.
   * @note Consider using [[reverseAllTxnsAsync]] instead.
   */
  public reverseAll(): IModelStatus {
    return this._nativeDb.reverseAll();
  }

  /** Reverse all changes back to a previously saved TxnId.
   * @note Consider using [[reverseToTxnAsync]] instead.
   * @param txnId a TxnId obtained from a previous call to GetCurrentTxnId.
   * @returns Success if the transactions were reversed, error status otherwise.
   * @see  [[getCurrentTxnId]] [[cancelTo]]
   */
  public reverseTo(txnId: TxnIdString): IModelStatus {
    return this._nativeDb.reverseTo(txnId);
  }

  /** Reverse and then cancel (make non-reinstatable) all changes back to a previous TxnId.
   * @note Consider using [[cancelToTxnAsync]] instead.
   * @param txnId a TxnId obtained from a previous call to [[getCurrentTxnId]]
   * @returns Success if the transactions were reversed and cleared, error status otherwise.
   */
  public cancelTo(txnId: TxnIdString): IModelStatus {
    return this._nativeDb.cancelTo(txnId);
  }

  /** Reverse (undo) the most recent operation(s) to this IModelDb. By default, this method also
   * abandons the locks that were acquired for those operations.
   * @beta
   * @note This method will also abandon locks associated with any later, reversed Txns, if they have not
   * already been abandoned. For example, if a call to [[reverseTxns]] reverses Txn 2 without abandoning
   * its locks, and then this method is called to reverse Txn 1, it will abandon the locks associated
   * with _both_ Txn 1 and Txn 2.
   * @note If you do not want to abandon any locks, set [ReverseTxnArgs.retainLocks]($common) to true.
   * @note If there are any outstanding uncommitted changes, they are reversed.
   * @note The term "operation" is used rather than Txn, since multiple Txns can be grouped together via [[beginMultiTxnOperation]]. So,
   * even if numOperations is 1, multiple Txns may be reversed if they were grouped together when they were made.
   * @note If numOperations is too large only the operations are reversible are reversed.
   * @param numOperations the number of operations to reverse. If this is greater than 1, the entire set of operations will
   *  be reinstated together when/if ReinstateTxn is called.
   * @param args Optional arguments to control the behavior of the reverse operation, such as whether to retain locks.
   * @returns A Promise that resolves to success if the transactions were reversed, or rejects with an IModelError otherwise.
   */
  public async reverseTxnsAsync(numOperations: number, args?: ReverseTxnArgs): Promise<void> {
    await this.withLockAbandonment(args, () => this._nativeDb.reverseTxns(numOperations));
  }

  /** Reverse (undo) the most recent operation to this IModelDb. By default, this method also
   * abandons the locks that were acquired for that operation.
   * @beta
   * @note This method will also abandon locks associated with any later, reversed Txns, if they have not
   * already been abandoned. For example, if a call to [[reverseTxns]] reverses Txn 2 without abandoning
   * its locks, and then this method is called to reverse Txn 1, it will abandon the locks associated
   * with _both_ Txn 1 and Txn 2.
   * @note If there are any outstanding uncommitted changes, they are reversed.
   * @note The term "operation" is used rather than Txn, since multiple Txns can be grouped together via [[beginMultiTxnOperation]]. So,
   * even though this method reverses only one operation, multiple Txns may be reversed if they were grouped together when they were made.
   * @note If there are no reversible operations, this method does nothing and returns Success.
   * @param args Optional arguments to control the behavior of the reverse operation, such as whether to retain locks.
   * @returns A Promise that resolves to success if the transactions were reversed, or rejects with an IModelError otherwise.
   */
  public async reverseSingleTxnAsync(args?: ReverseTxnArgs): Promise<void> {
    await this.reverseTxnsAsync(1, args);
  }

  /** Reverse (undo) all operations back to the beginning of the session. By default, this method also
   * abandons the locks that were acquired for those operations.
   * @beta
   * @note This method will also abandon locks associated with any later, reversed Txns, if they have not
   * already been abandoned. For example, if a call to [[reverseTxns]] reverses Txn 2 without abandoning
   * its locks, and then this method is called to reverse Txn 1, it will abandon the locks associated
   * with _both_ Txn 1 and Txn 2.
   * @note If there are any outstanding uncommitted changes, they are reversed.
   * @note If there are no reversible operations, this method does nothing and returns Success.
   * @param args Optional arguments to control the behavior of the reverse operation, such as whether to retain locks.
   * @returns A Promise that resolves to success if the transactions were reversed, or rejects with an IModelError otherwise.
   */
  public async reverseAllTxnsAsync(args?: ReverseTxnArgs): Promise<void> {
    await this.withLockAbandonment(args, () => this._nativeDb.reverseAll());
  }

  /** Reverse (undo) all operations back to a previously saved TxnId. By default, this method also
   * abandons the locks that were acquired for those operations.
   * @beta
   * @note This method will also abandon locks associated with any later, reversed Txns, if they have not
   * already been abandoned. For example, if a call to [[reverseTxns]] reverses Txn 2 without abandoning
   * its locks, and then this method is called to reverse Txn 1, it will abandon the locks associated
   * with _both_ Txn 1 and Txn 2.
   * @note If there are any outstanding uncommitted changes, they are reversed.
   * @param txnId a TxnId obtained from a previous call to GetCurrentTxnId.
   * @param args Optional arguments to control the behavior of the reverse operation, such as whether to abandon locks.
   * @returns A Promise that resolves to success if the transactions were reversed, or rejects with an IModelError otherwise.
   * @see  [[getCurrentTxnId]] [[cancelTo]]
   */
  public async reverseToTxnAsync(txnId: TxnIdString, args?: ReverseTxnArgs): Promise<void> {
    await this.withLockAbandonment(args, () => this._nativeDb.reverseTo(txnId));
  }

  /** Reverse and then cancel (make non-reinstatable) all operations back to a previous TxnId. By default, this
   * method also abandons the locks that were acquired for those operations.
   * @beta
   * @note This method will also abandon locks associated with any later, reversed Txns, if they have not
   * already been abandoned. For example, if a call to [[reverseTxns]] reverses Txn 2 without abandoning
   * its locks, and then this method is called to reverse Txn 1, it will abandon the locks associated
   * with _both_ Txn 1 and Txn 2.
   * @note If there are any outstanding uncommitted changes, they are reversed.
   * @param txnId a TxnId obtained from a previous call to [[getCurrentTxnId]]
   * @param args Optional arguments to control the behavior of the reverse operation, such as whether to abandon locks.
   * @returns A promise that resolves to success if the transactions were reversed and cleared, or rejects with an IModelError otherwise.
   */
  public async cancelToTxnAsync(txnId: TxnIdString, args?: ReverseTxnArgs): Promise<void> {
    // First reverse and abandon locks. Only cancel if that succeeds.
    // This is important because the locks would become unabandonable if we canceled first and
    // _then_ the abandonment failed. We expect the call to cancelTo to return "NothingToUndo",
    // but that's ok - it will still clear the already-reversed txns.
    await this.withLockAbandonment(args, () => this._nativeDb.reverseTo(txnId));
    const status = this._nativeDb.cancelTo(txnId);
    if (status !== IModelStatus.Success && status !== IModelStatus.NothingToUndo)
      throw new IModelError(status, IModelError.getErrorKey(status));
    this._iModel.locks.clearTxnLockRecords(txnId);
  }

  private async withLockAbandonment(args: ReverseTxnArgs | undefined, doReverseCallback: () => IModelStatus): Promise<void> {
    const result = doReverseCallback();
    if (result === IModelStatus.Success) {
      if (!args?.retainLocks) {
        // Abandon locks for the earliest txn, which abandons locks for the later ones, too.
        await this._iModel.locks.abandonLocksForReversedTxn(this.getCurrentTxnId());
      }
    } else {
      throw new IModelError(result, IModelError.getErrorKey(result));
    }
  }

  /** Reinstate the most recently reversed transaction. Since at any time multiple transactions can be reversed, it
   * may take multiple calls to this method to reinstate all reversed operations.
   * @returns Success if a reversed transaction was reinstated, error status otherwise.
   * @note If there are any outstanding uncommitted changes, they are canceled before the Txn is reinstated.
   * @note This method will return [[IModelStatus.LockNotHeld]] and will not reinstate the Txn if the locks
   * originally acquired by the Txn have been abandoned. Use [[reinstateTxnAsync]] to re-acquire the locks
   * and reinstate the Txn in a single operation.
   */
  public reinstateTxn(): IModelStatus {
    // Verify that the locks required by this txn have not been abandoned.
    // If so, this method has no way to re-acquire them because it is synchronous. This
    // is basically a developer error, mixing reverseTxnAsync with reinstateTxn (non-Async).
    const reinstateRange: { firstTxnId: TxnIdString, lastTxnId: TxnIdString } = this._nativeDb.getNextReinstateTxnRange();
    if (
      this.isTxnIdValid(reinstateRange.firstTxnId) &&
      !this._iModel.locks.holdsNecessaryLocksForReinstatingTxn(this.queryPreviousTxnId(reinstateRange.lastTxnId))
    ) {
      return IModelStatus.LockNotHeld;
    }

    return this._iModel.reinstateTxn();
  }

  /** Reinstate the most recently reversed transaction. This method will first attempt
   * to re-acquire the required locks, if they were abandoned after the operation was reversed.
   * Since at any time multiple transactions can be reversed, it may take multiple calls to this
   * method to reinstate all reversed operations.
   * @beta
   * @note If there are any outstanding unsaved changes, they are canceled before the Txn is reinstated. Unless
   * [ReinstateTxnArgs.retainLocks]($common) is true, the locks associated with the unsaved changes are also abandoned.
   * @param args Optional arguments to control the behavior of the reinstate operation, such as whether to retain
   * locks when abandoning unsaved changes.
   * @returns A Promise that resolves to success if a reversed transaction was reinstated, or rejects with an IModelError otherwise.
   */
  public async reinstateTxnAsync(args?: ReinstateTxnArgs): Promise<void> {
    // We must abandon any unsaved changes here because it will be too late
    // when reinstateTxn does it.
    if (this.hasUnsavedChanges) {
      this._iModel.clearCaches({ instanceCachesOnly: true });
      this._iModel[_nativeDb].abandonChanges();
      this._iModel[_refreshGeographicCoordinateSystem]();
    }

    if (!args?.retainLocks) {
      await this._iModel.locks.abandonLocksForCurrentUnsavedTxn();
    }

    const reinstateRange: { firstTxnId: TxnIdString, lastTxnId: TxnIdString } = this._nativeDb.getNextReinstateTxnRange();
    if (!this.isTxnIdValid(reinstateRange.firstTxnId)) {
      throw new IModelError(IModelStatus.NothingToRedo, IModelError.getErrorKey(IModelStatus.NothingToRedo));
    }

    // Reacquire locks for the latest txn in the range, which will reacquire locks for all earlier txns, too.
    await this._iModel.locks.acquireLocksForReinstatingTxn(this.queryPreviousTxnId(reinstateRange.lastTxnId));

    const status = this.reinstateTxn();
    if (status !== IModelStatus.Success) {
      throw new IModelError(status, IModelError.getErrorKey(status));
    }
  }

  /** Get the Id of the first transaction, if any.
   */
  public queryFirstTxnId(): TxnIdString { return this._nativeDb.queryFirstTxnId(); }

  /** Get the successor of the specified TxnId */
  public queryNextTxnId(txnId: TxnIdString): TxnIdString { return this._nativeDb.queryNextTxnId(txnId); }

  /** Get the predecessor of the specified TxnId */
  public queryPreviousTxnId(txnId: TxnIdString): TxnIdString { return this._nativeDb.queryPreviousTxnId(txnId); }

  /** Get the Id of the current (tip) transaction.  */
  public getCurrentTxnId(): TxnIdString { return this._nativeDb.getCurrentTxnId(); }

  /**
   * @alpha
   * Get the Id of the current session.
   */
  public getCurrentSessionId(): number { return this._nativeDb.currentTxnSessionId(); }

  /** Get the description that was supplied when the specified transaction was saved. */
  public getTxnDescription(txnId: TxnIdString): string { return this._nativeDb.getTxnDescription(txnId); }

  /** Test if a TxnId is valid */
  public isTxnIdValid(txnId: TxnIdString): boolean { return this._nativeDb.isTxnIdValid(txnId); }

  /** Query if there are any pending Txns in this IModelDb that are waiting to be pushed.
   * @see [[IModelDb.pushChanges]]
   */
  public get hasPendingTxns(): boolean { return this._nativeDb.hasPendingTxns(); }

  /**
   * Query if there are any changes in memory that have yet to be saved to the IModelDb.
   * @see [[IModelDb.saveChanges]]
   */
  public get hasUnsavedChanges(): boolean { return this._nativeDb.hasUnsavedChanges(); }

  /**
   * @alpha
   * Query if there are any pending schema changes in this IModelDb.
   */
  public get hasPendingSchemaChanges(): boolean { return this._nativeDb.hasPendingSchemaChanges(); }

  /**
   * Query if there are changes in memory that have not been saved to the iModelDb or if there are Txns that are waiting to be pushed.
   * @see [[IModelDb.saveChanges]]
   * @see [[IModelDb.pushChanges]]
   */
  public get hasLocalChanges(): boolean { return this.hasUnsavedChanges || this.hasPendingTxns; }

  /** Destroy the record of all local changes that have yet to be saved and/or pushed.
   * This permanently eradicates your changes - use with caution!
   * Typically, callers will want to subsequently use [[LockControl.abandonAllLocks]].
   * After calling this function, [[hasLocalChanges]], [[hasPendingTxns]], and [[hasUnsavedChanges]] will all be `false`.
   */
  public deleteAllTxns(): void {
    this._nativeDb.deleteAllTxns();
  }

  /** Obtain a list of the EC instances that have been changed locally by the [[BriefcaseDb]] associated with this `TxnManager` and have not yet been pushed to the iModel.
   * @beta
  */
  public queryLocalChanges(args?: QueryLocalChangesArgs): Iterable<ChangeInstanceKey> {
    if (!args) {
      args = { includedClasses: [], includeUnsavedChanges: false };
    }
    return this._nativeDb.getLocalChanges(args.includedClasses ?? [], args.includeUnsavedChanges ?? false);
  }

  /** Query the number of bytes of memory currently allocated by SQLite to keep track of
   * changes to the iModel, for debugging/diagnostic purposes, as reported by [sqlite3session_memory_used](https://www.sqlite.org/session/sqlite3session_memory_used.html).
   */
  public getChangeTrackingMemoryUsed(): number {
    return this._iModel[_nativeDb].getChangeTrackingMemoryUsed();
  }

  /**
   * Get the current transaction mode.
   * @returns The current [[TxnMode]], either `"direct"` or `"indirect"`.
   * @beta
   */
  public getMode(): TxnMode {
    return this._nativeDb.getTxnMode();
  }

  /**
   * Synchronously execute a series of changes with the [[TxnMode]] set to `"indirect"`, so they are recorded as indirect changes.
   * Calls may be nested; the mode reverts to `"direct"` when the outermost call returns or throws.
   * This method does not save changes.
   * @param callback The function containing the changes to make.
   * @beta
   */
  public withIndirectTxnMode(callback: () => void): void {
    if (this._withIndirectChangeRefCounter === 0) {
      this._nativeDb.setTxnMode("indirect");
    }
    this._withIndirectChangeRefCounter++;
    try {
      callback();
    } finally {
      this._withIndirectChangeRefCounter--;
      if (this._withIndirectChangeRefCounter === 0) {
        this._nativeDb.setTxnMode("direct");
      }
    }
  }

  /**
   * Asynchronously execute a series of changes with the [[TxnMode]] set to `"indirect"`, so they are recorded as indirect changes.
   * Calls may be nested with each other and with [[TxnManager.withIndirectTxnMode]]; the mode reverts to `"direct"` when the
   * outermost call completes or rejects. While the returned promise is pending, all changes to this iModel, including those made by
   * other concurrent code, are recorded as indirect. This method does not save changes.
   * @param callback The function containing the changes to make.
   * @beta
   */
  public async withIndirectTxnModeAsync(callback: () => Promise<void>): Promise<void> {
    if (this._withIndirectChangeRefCounter === 0) {
      this._nativeDb.setTxnMode("indirect");
    }
    this._withIndirectChangeRefCounter++;
    try {
      await callback();
    } finally {
      this._withIndirectChangeRefCounter--;
      if (this._withIndirectChangeRefCounter === 0) {
        this._nativeDb.setTxnMode("direct");
      }
    }
  }
}

/**
 * Customizes how each local transaction is rebased during a pull/merge. Register it via [[RebaseManager.setCustomHandler]].
 * @beta
 */
export interface RebaseHandler {
  /**
   * Determine whether the local changes of a transaction should be reinstated during a rebase operation.
   * Called for each rebased transaction before [[RebaseHandler.recompute]]. If no handler is set, changes are always reinstated.
   * @param txn The transaction being rebased.
   * @returns `true` to reinstate the transaction's original local changes; `false` to discard them.
   */
  shouldReinstate(txn: TxnProps): boolean;
  /**
   * Recompute the changes for a given transaction. Called for each rebased transaction after its local changes were
   * reinstated or discarded according to [[RebaseHandler.shouldReinstate]]. Changes made to the iModel here are folded into that transaction.
   * Throwing an error abandons the changes of this transaction and fails the pull/merge; see [[RebaseManager.resume]].
   * @param txn The transaction being rebased.
   *
   * @beta
   */
  recompute(txn: TxnProps): Promise<void>;
  /**
   * Called when the owning [[RebaseManager]] is disposed (e.g. when the iModel is closed).
   * Override this method to unsubscribe from events or release resources held by this handler.
   *
   * @beta
   */
  dispose?(): void;
}
