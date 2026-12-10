/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module iModels
 */

import { BriefcaseDb, IModelDb } from "./IModelDb";
import { EditTxn } from "./EditTxn";
import { assert, DbResult, Guid, Id64, Id64String, IModelStatus, ITwinError, Logger } from "@itwin/core-bentley";
import { ECJsNames, IModelError, QueryBinder, TxnProps } from "@itwin/core-common";
import { SchemaView, SchemaViewPrimitiveType, StrengthDirection, StrengthType } from "@itwin/ecschema-metadata";
import { _activeTxn, _nativeDb } from "./internal/Symbols";
import { BriefcaseManager } from "./BriefcaseManager";
import { RebaseIdentityValue, RebaseInstanceChange, RebaseInstanceMetadata, RebaseInstanceOperation, RebaseInstanceStore, RebaseNavigationRef, rebaseOwnerKey, RebaseOwnerKind } from "./internal/RebaseInstanceStore";
import { Element } from "./Element";
import { Entity } from "./Entity";
import { ClassRegistry } from "./ClassRegistry";
import { ChangesetReader } from "./ChangesetReader";
import { TxnIdString } from "./TxnManager";
import { isDeepStrictEqual } from "node:util";
import { BackendLoggerCategory } from "./BackendLoggerCategory";

/** Errors originating from the server-based implementation of the [LockControl]($backend) interface.
 * @beta
 */
export namespace InteractiveRebaseError {
  /** the ITwinError scope for `InteractiveRebaseError`s. */
  export const scope = "itwin-InteractiveRebase";

  /** Keys that identify `InteractiveRebaseError`s */
  export type Key =
    /** The specified Txn indices are invalid */
    "invalid-txn-indices" |
    /** The specified property is not a conflicting property */
    "not-conflicting-property" |
    /** The conflict does not describe our deletion */
    "not-deletion-conflict" |
    /** The replacement does not satisfy every affected relationship */
    "invalid-replacement" |
    /** The supplied values do not cover the entire unique constraint */
    "invalid-constraint-values" |
    /** The rebase process is already complete */
    "rebase-complete" |
    /** The rebase process has already moved past the last group */
    "already-past-last-group" |
    /** The rebase process has already moved past the first group */
    "already-past-first-group";

  /** Instantiate and throw an InteractiveRebaseError */
  export function throwError(key: Key, message: string): never {
    ITwinError.throwError<ITwinError>({ iTwinErrorId: { scope, key }, message });
  }
  /** Determine whether an error object is an InteractiveRebaseError */
  export function isError(error: unknown, key?: Key): error is ITwinError {
    return ITwinError.isError<ITwinError>(error, scope, key);
  }
}

/**
 * Problems detected while replaying a direct local change against the incoming changes and earlier rebase groups.
 * A single entry can describe multiple problems on the same instance:
 *
 * | Problem | Identifying fields | Initial handling |
 * | --- | --- | --- |
 * | Data conflict (Update) | `original`, `ours`, and `theirs` defined; `conflictingProperties` nonempty | Apply our changed properties, preserving their changes to untouched properties. |
 * | Instance doesn't exist (Update) | `original` and `ours` defined; `theirs` undefined | Leave the instance deleted; discard our update. |
 * | Instance already exists (Insert) | `original` undefined; `ours` and `theirs` defined | Update their existing instance if the classes match; otherwise leave it unchanged and report a replay error. |
 * | Instance doesn't exist (Delete) | `original` defined; `ours` and `theirs` undefined | Leave the instance deleted. |
 * | Data conflict (Delete) | `original` and `theirs` defined; `ours` undefined; `theirModifiedProperties` nonempty | Delete the instance, discarding their changes. |
 * | Instance is referenced (Delete) | `original` defined; `ours` undefined; `deletionEffects` nonempty | If blocked, change nothing; otherwise attempt to clear outside references and delete the owned set. |
 * | UNIQUE constraint violation | `uniqueConstraintViolations` nonempty | Substitute a non-conflicting value where possible. |
 * | Broken relationship | `brokenRelationships` nonempty | Keep their reference, use null if nullable, or leave the insert unapplied. |
 * | Replay write failure | `replayErrors` nonempty | Report the error and attempt remaining changes. |
 *
 * Constraint violations can prevent or modify the initial handling. The snapshots describe the input sides,
 * not the instance's current state after replay or subsequent resolutions. Accepting a side only changes
 * eligible conflicting properties; it never restores or deletes an instance.
 */
export interface RebaseConflict {
  /** The unique instance key, distinguishing instances such as a model and its modeled element that share an id. */
  instanceKey: string;

  /** The local instance's ECInstanceId. For a unique-aspect Insert collision or a later change to that aspect,
   * {@link theirs} may have a different id that identifies the surviving instance.
   */
  id: Id64String;
  /** The instance's schema-qualified EC class name. */
  classFullName: string;

  /**
   * The instance that was in place just before we originally modified the instance. This is the common
   * baseline between {@link theirs} and {@link ours}.
   *
   * Undefined for an Insert. Defined for an Update or Delete, even if the instance no longer exists.
   */
  original: RebaseConflictProperties | undefined;

  /**
   * The instance after applying the incoming (their) changes and any earlier rebase groups.
   * This is the state of the instance in the database just before applying our local changes.
   *
   * This property will be undefined if the instance does not exist prior to our changes, either
   * because it was deleted or because it never existed. {@link acceptTheirs} does not restore or delete
   * an instance when one side has no instance.
   */
  theirs: RebaseConflictProperties | undefined;

  /**
   * The complete instance after our original local change, before applying it to the new baseline.
   * This does not include substitutions made to resolve constraints during replay.
   *
   * This property will be undefined if our change deleted the instance. {@link acceptOurs} does not
   * restore or delete an instance when one side has no instance.
   */
  ours: RebaseConflictProperties | undefined;

  /**
   * The properties that were modified by {@link theirs} changes, relative to the {@link original} baseline.
   * Empty when either snapshot is undefined.
   *
   * Each entry is an access string into {@link original}, {@link theirs}, and {@link ours}, e.g. `code.value`.
   */
  theirModifiedProperties: string[];

  /**
   * The properties that were modified by {@link ours} changes, relative to the {@link original} baseline.
   * Empty when either snapshot is undefined.
   *
   * Each entry is an access string into {@link original}, {@link theirs}, and {@link ours}, e.g. `code.value`.
   */
  ourModifiedProperties: string[];

  /**
   * The properties that are in conflict between the incoming (their) changes and the local (our) changes.
   * These are properties touched by our Update whose incoming value differs from {@link original}.
   * A property is reported even if both sides changed it to the same value. This includes timestamp
   * properties such as `lastMod`, even when the other edits are disjoint.
   * Missing and null root property values compare equal. Objects compare recursively without regard to
   * member order, and arrays compare in order. A structured property is compared as a whole.
   *
   * If one side or the other deleted the instance, this array will be empty. Look at
   * {@link theirModifiedProperties} or {@link ourModifiedProperties} to see which properties were
   * modified by the side that did not delete the instance.
   *
   * Each entry is an access string into {@link original}, {@link theirs}, and {@link ours}, e.g. `code.value`.
   */
  conflictingProperties: string[];

  /**
   * The properties that are different between the {@link theirs} and {@link ours} instances.
   * Empty when either snapshot is undefined. For an Insert collision with matching classes, these are the
   * properties eligible for {@link acceptOurs} and {@link acceptTheirs}.
   *
   * Don't confuse this with {@link conflictingProperties}. If both "theirs" and "ours" changed a property to the
   * same value, that property will appear in {@link conflictingProperties} but not in {@link differentProperties}.
   * If either "theirs" or "ours" changed a property while the other did not, that property will appear in
   * {@link differentProperties} but not in {@link conflictingProperties}.
   *
   * Each entry is an access string into {@link original}, {@link theirs}, and {@link ours}, e.g. `code.value`.
   */
  differentProperties: string[];

  /**
   * The UNIQUE constraints that our change violated, along with the substitution that was automatically applied
   * to each so that our change could be applied anyway.
   *
   * This describes the instance's current state rather than a history: calling {@link acceptOurs} or
   * {@link acceptTheirs} discards the entries whose substituted property the resolution overwrites, and records
   * whatever violations the resolution provokes in their place. Entries obtained before such a call must not be
   * held onto across it.
   */
  uniqueConstraintViolations: UniqueConstraintViolation[];

  /**
   * The relationships that are broken by our change. A relationship is broken if the instance that it points to
   * does not exist, either because it was deleted by the incoming (their) changes or because it never existed.
   */
  brokenRelationships: BrokenRelationship[];

  /** Errors encountered while replaying this instance's change, including its deletion effects.
   * Other changes may still be replayed. Values are the original thrown errors and may not be `Error` objects.
   * Failures outside an individual replay write are thrown instead.
   */
  readonly replayErrors: ReadonlyArray<unknown>;

  /**
   * Effects of our deletion on other instances, or proposed effects if any reference blocks the deletion.
   * The outcome of each cascade or set-null describes its individual attempt, even if a later change
   * affects the same instance.
   * Effects that our original deletion also caused are not listed here. Once the deletion is no longer blocked,
   * they are replayed as our own changes to the affected instances, which can report their own conflicts.
   */
  deletionEffects: ReadonlyArray<DeletionEffect>;

  /** @deprecated Owner conflict linking has been removed. Always empty; retained until the test refactoring is complete. */
  ownerConflicts: ReadonlyArray<RebaseConflict>;

  /** @deprecated Dependent conflict linking has been removed. Always empty; retained until the test refactoring is complete. */
  dependentConflicts: ReadonlyArray<RebaseConflict>;

  /**
   * Accepts the local (our) values of the properties that conflict, without restoring or deleting the instance.
   * @param properties A subset of {@link conflictingProperties} (or {@link differentProperties} for an insert).
   * If omitted or empty, all of those properties are accepted. Other properties are ignored. Throws if no specified
   * properties are eligible for resolution, or if our source does not exist.
   * @throws InteractiveRebaseError with key `"not-conflicting-property"` if no specified properties are eligible or the source does not exist.
   */
  acceptOurs(properties?: string[]): void;

  /**
   * Accepts the upstream (their) values of the properties that conflict, without restoring or deleting the instance.
   * @param properties A subset of {@link conflictingProperties} (or {@link differentProperties} for an insert).
   * If omitted or empty, all of those properties are accepted. Other properties are ignored. Throws if no specified
   * properties are eligible for resolution, or if their source does not exist.
   * @throws InteractiveRebaseError with key `"not-conflicting-property"` if no specified properties are eligible or the source does not exist.
   */
  acceptTheirs(properties?: string[]): void;

  /**
   * Supplies values for an entire UNIQUE constraint, in `uniqueConstraintProperties` order.
   * A failed constraint write stages the values without applying automatic substitutions. A skipped Insert
   * is retried using all staged resolutions; success also retries changes waiting on that instance.
   * Unexpected database errors are thrown.
   */
  resolveUniqueConstraintViolation(violation: UniqueConstraintViolation, values: any[]): void;

  /**
   * Resolves a broken relationship by supplying a new value for the navigation property.
   *
   * If this entity already exists in the iModel, its navigation property will be updated with the
   * supplied new value. If the update succeeds, the [[BrokenRelationship]]'s
   * [[BrokenRelationship.appliedValue]] will be set to the new value and
   * [[BrokenRelationship.stagedValue]] will be set to undefined. If it fails, the
   * [[BrokenRelationship.appliedValue]] will be set to the current value in the iModel, and
   * [[BrokenRelationship.stagedValue]] will be set to the new value.
   *
   * If this entity does not exist in the iModel, i.e., because it couldn't be inserted due to a
   * broken non-nullable navigation property, then the insert will be attempted again with the
   * newly-supplied navigation property value. If the insert succeeds, [BrokenRelationship.appliedValue]]
   * will be set to the new value and [BrokenRelationship.stagedValue]] will be set to undefined.
   * If it fails because a constraint is violated, including another unresolved constraint, then
   * the [[BrokenRelationship.stagedValue]] will be set to the new value, and
   * [[BrokenRelationship.appliedValue]] will be set to undefined.
   *
   * You can call this method multiple times to fix multiple broken navigation properties.
   * Successful Inserts also retry changes waiting on this instance. Unexpected database errors are thrown.
   *
   * @param brokenRelationship The broken relationship to resolve. The relationship can be specified either
   * as an entry in [[brokenRelationships]] or as the access string for the navigation property, e.g., `"model"`.
   * @param value The new value to assign to the navigation property.
   */
  resolveBrokenRelationship(brokenRelationship: BrokenRelationship | string, value: Id64String): void;
}

/**
 * The properties involved in a rebase conflict, in the same form as the [EntityProps]($common) produced by
 * [Entity.deserialize]($backend). Properties are therefore identified by access strings like `code.value`,
 * not by the names under which they are stored (`codeValue`).
 */
export interface RebaseConflictProperties {
  [propertyName: string]: any;
}

/** The result of attempting a deletion effect during initial replay. `blocked` means a known reference blocked
 * the whole deletion. `not-attempted` means replay did not reach this effect. A `failed` attempt retains the
 * original error. This describes the attempt, not the instance's current state after subsequent changes.
 * @beta
 */
export type DeletionEffectOutcome =
  | { readonly applied: true }
  | { readonly applied: false, readonly reason: "blocked" | "not-attempted" }
  | { readonly applied: false, readonly reason: "failed", readonly error: unknown };

/** One instance affected by our deletion. If any effect blocks deletion, none of the effects are applied.
 * @beta
 */
export type DeletionEffect = DeletionEffectDetails & (
  | {
    readonly action: "set-null";
    readonly outcome: DeletionEffectOutcome;
    /** @deprecated Use `references` instead. The target id of the first reference, retained until test refactoring. */
    readonly previousValue: Id64String;
  }
  | {
    readonly action: "cascade";
    readonly outcome: DeletionEffectOutcome;
    /** The entity before the attempted referential action. */
    readonly deletedInstance: RebaseConflictProperties;
  }
  | {
    readonly action: "blocks-deletion";
  }
);

/** A navigation property on an affected instance that references a member of the deletion set.
 * @beta
 */
export interface DeletionEffectReference {
  /** Access string in EntityProps form, e.g. `typeDefinition`. */
  readonly navigationProperty: string;
  readonly relationshipClass: SchemaView.RelationshipClass;
  readonly targetId: Id64String;
  readonly targetInstanceKey: string;
}

/** The instance and references affected by our deletion.
 * @beta
 */
export interface DeletionEffectDetails {
  readonly affectedInstanceKey: string;
  readonly affectedId: Id64String;
  readonly affectedClassFullName: string;
  readonly references: ReadonlyArray<DeletionEffectReference>;
  /** Always false. Rebase no longer replaces or restores deleted instances. */
  readonly resolved: boolean;
  /** @deprecated Use `references` instead. The first reference's relationship, retained until test refactoring. */
  readonly relationshipClass: SchemaView.RelationshipClass;
  /** @deprecated Use `references` instead. The first reference's property, retained until test refactoring. */
  readonly navigationProperty: string;
  /** @deprecated Inspect the affected instance's conflict separately. Retained until test refactoring. */
  readonly affectedConflict: RebaseConflict | undefined;
}

/** A substitution automatically applied so a conflicting change can be written.
 * @deprecated Use UniqueConstraintViolation.appliedValue instead. Retained until test refactoring.
 */
export interface AppliedFix {
  /** The property whose value was substituted, as an access string into the affected instance. */
  property: string;
  /** The value assigned to {@link property} in place of the conflicting value. */
  value: any;
}

export interface UniqueConstraintViolation {
  /**
   * The properties that are part of the UNIQUE constraint that is violated, as access strings into
   * {@link conflictingInstance}, e.g. `code.value`. An indexed ECClassId is reported as `classFullName`;
   * the class and id of an existing instance cannot be changed by constraint resolution.
   */
  uniqueConstraintProperties: string[];

  /**
   * The instance that is causing the UNIQUE constraint violation. This is the instance that was
   * inserted or updated by the incoming (their) changes, which conflicts with the local (our) changes.
   */
  conflictingInstance: RebaseConflictProperties;

  /** Values actually stored, in {@link uniqueConstraintProperties} order, including unchanged members.
   * Undefined if the Insert was skipped; a null member represents a stored null.
   */
  appliedValue?: any[];

  /** Requested values awaiting a successful write, in {@link uniqueConstraintProperties} order. */
  stagedValue?: any[];

  /** @deprecated Use appliedValue instead. Retained until test refactoring. */
  appliedFix?: { property: string, value: any };
}

/**
 * The details of a relationship that is broken due to a rebase conflict.
 *
 * An instance of this interface is created and added to [[RebaseConflict.brokenRelationships]] when the
 * value that [[InteractiveRebase]] is attempting to set for a particular navigation property is not valid.
 * Usually this happens because the target of the navigation property has been deleted from the iModel.
 *
 * Despite the broken relationship, [[InteractiveRebase]] will make a best-effort attempt to apply the
 * change anyway, without violating any database constraints, by using a different value for the navigation
 * property. The [[appliedValue]] property records the value that was used.
 */
export interface BrokenRelationship {
  /**
   * The class of the relationship that is broken.
   */
  relationshipClass: SchemaView.RelationshipClass;

  /**
   * The navigation property on the instance that is broken, as an access string into {@link ours}, e.g., `parent`.
   */
  navigationProperty: string;

  /**
   * The value that was applied to the broken navigation property so that the change could be applied.
   *
   * If the entity already exists in the iModel, this will simply by the entity's pre-existing value for
   * the navigation property.
   *
   * If the entity doesn't exist yet in the iModel (i.e., this change is an INSERT), and the navigation property
   * is nullable, then this will be set to `null`.
   *
   * If the property is not nullable, then this will be undefined, indicating that this broken relationship
   * prevented the change from being applied at all. Use [[RebaseConflict.resolveBrokenRelationship]] to supply
   * a new value for the navigation property and reattempt to apply the change.
   *
   * After a successful call to [[RebaseConflict.resolveBrokenRelationship]], this property will reflect the
   * newly-applied value. If the call was not successful, this property will remain unchanged, and the
   * supplied value will be stored in [[stagedValue]] instead.
   */
  appliedValue?: any;

  /**
   * The value for this navigation property that was supplied to [[RebaseConflict.resolveBrokenRelationship]]
   * but that has not yet become the [[appliedValue]]. A value will be staged and not applied if it is invalid
   * (i.e., it violates a database constraint) or if it is valid but the entity cannot be created in the iModel
   * yet due to _other_ broken relationships.
   */
  stagedValue?: any;
}

interface UniqueIndexColumn {
  id: Id64String;
  accessString: string;
  isCurrentTimestamp: boolean;
}

interface UniqueIndex {
  key: string;
  name: string;
  tableId: Id64String;
  columns: UniqueIndexColumn[];
  classIds: Id64String[];
}

interface UniqueConstraintConflictDetail {
  index: UniqueIndex;
  uniqueConstraintProperties: string[];
  conflictingInstance: RebaseConflictProperties;
}

interface AspectIdMapping {
  targetId: Id64String;
  targetKey: string;
  classFullName: string;
  elementId: Id64String;
}

interface AspectMappingEvent {
  groupIndex: number;
  mapping: AspectIdMapping | undefined;
}

interface ConstraintError extends Error {
  errorNumber: number;
}

function isConstraintError(error: unknown): error is ConstraintError {
  return error instanceof Error && "errorNumber" in error
    && typeof error.errorNumber === "number" && (error.errorNumber & 0xff) === DbResult.BE_SQLITE_CONSTRAINT_BASE;
}

class ReplayWriteError extends Error {
  public constructor(public readonly error: unknown) {
    super("A replay write failed");
  }
}

/** The result of [[InteractiveRebase.fixUniqueConstraintViolation]]: the properties to write, plus which property
 * it substituted and the value it chose. `property` is an ECSql instance access string, not a props access string.
 */
interface UniqueConstraintFix {
  props: RebaseConflictProperties;
}

interface BrokenRelationshipDetail extends BrokenRelationship {
  jsName: string;
  nullable: boolean;
}

export interface TxnRebaseGroup {
  txns: TxnProps[];
}

const MAX_UNIQUE_CONSTRAINT_FIX_ATTEMPTS = 10;

/** A deferred write that [[breakCycle]] substitutes with a placeholder value and corrects later via
 * [[applyDeferredCorrections]] when breaking a self-contained ordering cycle.
 */
interface DeferredWrite {
  accessString: string;
  placeholderKind: "guid" | "string" | "navigation";
  realValue: any;
}

/** An edge in the per-Txn dependency graph built by [[orderNodes]], representing a constraint between
 * two nodes that determines replay order.
 */
interface ReplayEdge {
  from: DependencyNode;
  to: DependencyNode;
  /** Present only when this edge can be broken by deferring a specific write on `to` - see
   * [[breakCycle]]. Absent for an edge whose `to` is a Delete (nothing on a delete to defer), or a
   * non-nullable navigation-property requirement.
   */
  deferrable?: DeferredWrite;
  /** Set on an edge between two planned deletions (see [[InteractiveRebase.planDeletions]]). [[breakCycle]] never
   * forces a node through such an edge, because no deletion can be deferred.
   */
  deletion?: true;
}

/** A node in the per-Txn dependency graph built by [[InteractiveRebase.buildDependencyForest]].
 * Carries only lightweight metadata (never the potentially large `old`/`new` snapshots) - see
 * [[InteractiveRebase.getChange]] for loading a captured node's change on demand.
 */
interface DependencyNode {
  instanceKey: string;
  id: Id64String;
  classFullName: string;
  /** The operation its captured change represents. */
  operation: RebaseInstanceOperation;
  /** The kind of embedding owner this instance can itself be, if any. */
  ownerKind: RebaseOwnerKind | undefined;
  /** This node's schema-declared UNIQUE-constraint values and navigation-property references, extracted
   * at capture time by [[RebaseInstanceStore.set]] - consumed directly by [[orderNodes]], which never
   * needs to load this node's `old`/`new` snapshot (see [[getChange]]) just to compute its own edges. */
  identityValues?: RebaseIdentityValue[];
  navigationRefs?: RebaseNavigationRef[];
  /** Set only on a combined node that replays a cycle of planned deletions together (see
   * [[InteractiveRebase.mergeDeletionCycles]]): the Delete nodes it replaces, in stable input order.
   */
  deletions?: DependencyNode[];
}

interface DeletionNavigationProperty {
  referencingClassFullName: string;
  /** The navigation property's EC name, or `SourceECInstanceId`/`TargetECInstanceId` for a link-table relationship. */
  navigationProperty: string;
  navigationPropertyJsName: string;
  /** The ECSQL expression for the referenced id on `referencingClassFullName`. */
  referenceIdExpression: string;
  relationshipClass: SchemaView.RelationshipClass;
  direction: StrengthDirection;
  owned: boolean;
  nullable: boolean;
  /** Whether the referencing column has an SQL foreign key, so that the reference constrains the order of deletion. */
  foreignKey: boolean;
}

interface DeletionInstanceKey {
  instanceKey: string;
  id: Id64String;
  classFullName: string;
}

interface DeletionSetInstance extends DeletionInstanceKey {
  theirs: RebaseConflictProperties;
  references: { property: DeletionNavigationProperty, target: DeletionInstanceKey }[];
}

interface DeletionSetMembers {
  /** The deleted instances whose ownership closures form the set, in stable input order. */
  targets: DeletionSetInstance[];
  /** Each member precedes the members it references through an SQL foreign key, except within a cycle of such references. Includes the targets. */
  instances: DeletionSetInstance[];
  /** {@link instances} grouped into deletion steps: each cycle of SQL foreign key references is one step, deleted together. */
  steps: DeletionSetInstance[][];
  /** Maps each member's instance key to the first target whose own deletion set contains it. */
  roots: Map<string, DeletionSetInstance>;
  /** Every instance that references a member, keyed by instance key, including members and targets. */
  affected: Map<string, DeletionSetInstance>;
}

interface DeletionSet extends Omit<DeletionSetMembers, "affected"> {
  effects: (SetNullDeletionEffectImpl | CascadeDeletionEffectImpl | BlockingDeletionEffectImpl)[];
  /** Affected instances whose captured indirect change replaces an effect; SET NULLs precede cascades, which follow `instances` order. */
  lifts: DeletionSetInstance[];
}

/** A local deletion's deletion set, computed against the iModel before replay to plan its order. */
interface PlannedDeletion {
  node: DependencyNode;
  /** Instance keys of the members of the deletion set. */
  members: string[];
  /** Instance keys of the instances outside the set that reference a member non-nullably. */
  blockers: string[];
}

export class InteractiveRebase {
  private _db: BriefcaseDb;
  private _schemaView: SchemaView;
  private readonly _uniqueIndexesByClass = new Map<string, UniqueIndex[]>();
  private readonly _exclusiveRootsByClass = new Map<Id64String, Id64String>();
  private _editTxn: EditTxn | undefined;
  private _txns: TxnProps[];
  private _groups: TxnRebaseGroup[];
  private _currentGroupIndex: number = -1;
  private _conflicts: RebaseConflict[] = [];

  /** Local unique-aspect instance keys mapped to the matching upstream instance and the group that established it. */
  private readonly _aspectIdMappings = new Map<string, AspectMappingEvent[]>();
  private readonly _localAspectKeysByTarget = new Map<string, Set<string>>();

  /** The store backing the current group's replay. Disposed when moving to a new group's store, or when
   * this `InteractiveRebase` itself is disposed.
   */
  private _store: RebaseInstanceStore | undefined;

  /** Every directly captured node of the current group's dependency forest, keyed by `instanceKey`. */
  private _dependencyNodesByInstanceKey = new Map<string, DependencyNode>();

  /** Captured nodes that reference each provider through a navigation property, keyed by provider instance key. */
  private _referenceDependents = new Map<string, DependencyNode[]>();

  /** All navigation properties indexed by the classes they can reference, independently of database FKs. Also
   * indexes the source and target of each root link-table relationship class, which own their relationship instances.
   */
  private _deletionReferencesByTargetClass = new Map<string, DeletionNavigationProperty[]>();
  /** Every relationship class mapped to a link table, including derived classes. */
  private _linkTableRelationshipClasses = new Set<string>();

  /** Instances deleted by this group's replay of our deletions, including cascades. */
  private _deletedInstanceKeys = new Set<string>();
  /** Instances whose captured indirect change has already been replayed, so it is never replayed twice. */
  private _liftedInstanceKeys = new Set<string>();

  /** A placeholder value [[orderNodes]] is substituting in for a node's real value of one of its own
   * properties, keyed by `instanceKey` - see the design doc's cycle-breaking section. Consulted by
   * [[getChange]] so that the substitution is transparent to the rest of replay, and drained by
   * [[applyDeferredCorrections]] once the whole forest has been replayed.
   */
  private _pendingSubstitutions = new Map<string, { accessString: string, placeholderValue: any }[]>();
  private _deferredBaselines = new Map<string, RebaseConflictProperties | undefined>();

  /** The real values [[orderNodes]] deferred while breaking a self-contained ordering cycle, to be
   * applied for real by [[applyDeferredCorrections]] after the whole forest has been replayed.
   */
  private _deferredCorrections: { node: DependencyNode, accessString: string, realValue: any }[] = [];

  constructor(db: BriefcaseDb, txns: TxnProps[], schemaView: SchemaView) {
    this._db = db;
    this._schemaView = schemaView;
    this._txns = [];
    this._groups = [];
    this.buildDeletionReferenceIndex();
    this.initializeTxns(txns);
  }

  private buildDeletionReferenceIndex(): void {
    const classes = [...this._schemaView.getSchemas()].flatMap((schema) => [...schema.getClasses()]);
    const addReferences = (constraint: SchemaView.RelConstraint | undefined, reference: DeletionNavigationProperty): void => {
      if (constraint === undefined)
        return;
      for (const targetClass of classes) {
        if (!satisfiesConstraint(constraint, targetClass))
          continue;
        let references = this._deletionReferencesByTargetClass.get(targetClass.fullName);
        if (references === undefined)
          this._deletionReferencesByTargetClass.set(targetClass.fullName, references = []);
        references.push(reference);
      }
    };

    const nativeDb = this._db[_nativeDb];
    const foreignKeyColumns = this.queryForeignKeyPropertyMaps();
    const hasForeignKey = (schemaClass: SchemaView.Class, accessString: string) => foreignKeyColumns.has(`${schemaClass.ecInstanceId}:${accessString.toLowerCase()}`);
    for (const schemaClass of classes) {
      if (schemaClass.isRelationship() && nativeDb.isLinkTableRelationship(schemaClass.fullName) === true) {
        this._linkTableRelationshipClasses.add(schemaClass.fullName);
        // A root's polymorphic query finds the instances of every derived class, which shares its mapping.
        const baseClass = schemaClass.baseClass;
        if (baseClass !== undefined && nativeDb.isLinkTableRelationship(baseClass.fullName) === true)
          continue;
        // Each endpoint owns the instances that reference it, so that they cascade rather than block.
        for (const { constraint, direction, column, jsName } of linkTableEnds(schemaClass)) {
          addReferences(constraint, {
            referencingClassFullName: schemaClass.fullName,
            navigationProperty: column,
            navigationPropertyJsName: jsName,
            referenceIdExpression: column,
            relationshipClass: schemaClass,
            direction,
            owned: true,
            nullable: false,
            foreignKey: hasForeignKey(schemaClass, column),
          });
        }
        continue;
      }

      for (const property of schemaClass.getOwnProperties()) {
        if (!property.isNavigation())
          continue;
        const relationship = property.relationshipClass;
        const constraint = property.direction === StrengthDirection.Backward ? relationship.source : relationship.target;
        addReferences(constraint, {
          referencingClassFullName: schemaClass.fullName,
          navigationProperty: property.name,
          navigationPropertyJsName: ECJsNames.toJsName(property.name),
          referenceIdExpression: `[${property.name}].[Id]`,
          relationshipClass: relationship,
          direction: property.direction,
          owned: relationship.strength === StrengthType.Embedding && property.direction !== relationship.strengthDirection,
          nullable: constraint !== undefined && constraint.multiplicityLower === 0,
          foreignKey: hasForeignKey(schemaClass, `${property.name}.Id`),
        });
      }
    }
  }

  /** The property maps whose column has an SQL foreign key, each keyed by `${classId}:${lowercase access string}`. */
  private queryForeignKeyPropertyMaps(): Set<string> {
    return this._db.withPreparedSqliteStatement(
      `SELECT pm.ClassId, pp.AccessString FROM ec_PropertyMap pm
       JOIN ec_PropertyPath pp ON pp.Id = pm.PropertyPathId
       JOIN ec_Column c ON c.Id = pm.ColumnId
       JOIN ec_Table t ON t.Id = c.TableId
       WHERE EXISTS (SELECT 1 FROM pragma_foreign_key_list(t.Name) fk WHERE fk."from" = c.Name COLLATE NOCASE)`,
      (stmt) => {
        const result = new Set<string>();
        while (stmt.step() === DbResult.BE_SQLITE_ROW)
          result.add(`${stmt.getValueInteger(0)}:${stmt.getValueString(1).toLowerCase()}`);
        return result;
      },
    );
  }

  /** The endpoints a captured link-table relationship Delete originally referenced, so that [[orderNodes]] replays it
   * before our deletions of those endpoints, which would otherwise cascade to it and report that as a new effect.
   */
  private getLinkTableNavigationRefs(meta: RebaseInstanceMetadata): RebaseNavigationRef[] | undefined {
    if (meta.operation !== "Delete" || !this._linkTableRelationshipClasses.has(meta.classFullName))
      return undefined;
    const relationship = this._schemaView.findClass(meta.classFullName);
    const old = this._store?.get(meta.instanceKey)?.old;
    if (relationship === undefined || !relationship.isRelationship() || old === undefined)
      return undefined;
    return linkTableEnds(relationship).map(({ constraint, jsName }) => {
      const oldId = old[jsName];
      return {
        jsName,
        nullable: false,
        targetKind: constraintOwnerKind(constraint),
        oldId: typeof oldId === "string" && Id64.isValidId64(oldId) ? oldId : undefined,
      };
    });
  }

  /** @internal */
  public initializeTxns(txns: TxnProps[]): void {
    this._txns = txns;
    this._groups = txns.map(txn => ({ txns: [txn] }));
  }

  /** Called by native before reversing each local data Txn to capture the instance changes for replay. @internal */
  public onBeforeReverseLocalTxn(id: TxnIdString): void {
    if (BriefcaseManager.semanticRebaseDataFolderExists(this._db, id))
      return;

    // Do not use strict mode. A later schema Txn can add columns that remain present while an earlier
    // data Txn is captured, so its stored changeset can legitimately have fewer columns than the table.
    using reader = ChangesetReader.openTxn({
      db: this._db,
      txnId: id,
      rowOptions: {
        useJsNames: true,
        abbreviateBlobs: false,
        includeNulls: true,
        useClassFullNameInsteadofClassName: true,
      },
    });

    const dbPath = BriefcaseManager.createAndGetInteractiveRebaseChangedInstancePath(this._db, id);
    using store = RebaseInstanceStore.createNew(dbPath, this._db, this._schemaView);
    while (reader.step())
      store.appendChange(reader);
    store.completeCapture();
  }

  public [Symbol.dispose](): void {
    if (this._editTxn) {
      this._editTxn.end("abandon");
    }
    this._store?.[Symbol.dispose]();
    this._store = undefined;
  }

  /**
   * Commits the current group's [[EditTxn]] by folding its changes back into the local Txn being
   * rebased, using the same native primitive ([[TxnManager.resume]]/`resumeSemantic`) the
   * non-interactive rebase paths use. A plain `EditTxn.end("save")` is rejected by native code
   * ("Saving changes are not allowed when rebasing local changes") because a native pull-merge rebase
   * is in progress for the whole lifetime of this `InteractiveRebase`, not just while replay is running.
   */
  private commitEditTxn(): void {
    assert(this._editTxn !== undefined && this._editTxn.isActive, "commitEditTxn requires an active EditTxn");
    this._db[_nativeDb].pullMergeRebaseUpdateTxn();
    this._db[_activeTxn] = undefined;
    this._editTxn = undefined;
  }

  /**
   * Gets the EditTxn for making arbitrary edits to the iModel during the rebase process for the current group.
   *
   * @throws InteractiveRebaseError if the rebase process is already complete.
   */
  public get editTxn(): EditTxn {
    if (!this._editTxn) {
      if (this.isComplete) {
        InteractiveRebaseError.throwError("rebase-complete", "The rebase process is already complete");
      }
      this._editTxn = new EditTxn(this._db, "Interactive Rebase");
      this._editTxn.start();
    }
    return this._editTxn;
  }

  /**
   * Gets the iModel being rebased.
   */
  public get iModel(): IModelDb {
    return this._db;
  }

  public get schemaView(): SchemaView {
    return this._schemaView;
  }

  /**
   * Gets the local Txns that are being rebased.
   */
  public get txns(): ReadonlyArray<Readonly<TxnProps>> {
    return this._txns;
  }

  /**
   * Gets the groups of Txns that are being rebased. Each group is rebased as a unit, and conflicts are
   * resolved for the group as a whole.
   *
   * Initially, each Txn is in its own group. Use {@link groupTxns} or {@link groupAllTxns} to group
   * Txns together, or {@link ungroupAllTxns} to ungroup all Txns.
   */
  public get groups(): ReadonlyArray<Readonly<TxnRebaseGroup>> {
    return this._groups;
  }

  /**
   * Gets the group that is currently being rebased.
   */
  public get currentGroup(): Readonly<TxnRebaseGroup> | undefined {
    return this._currentGroupIndex >= 0 && this._currentGroupIndex < this._groups.length
      ? this._groups[this._currentGroupIndex]
      : undefined;
  }

  /**
   * Gets whether the rebase process is complete. The rebase is complete when all groups have been rebased.
   */
  public get isComplete(): boolean {
    return this._currentGroupIndex >= this._groups.length;
  }

  /**
   * Gets the conflicts that have been detected in the current group of Txns being rebased.
   */
  public get conflicts(): ReadonlyArray<RebaseConflict> {
    return this._conflicts;
  }

  /** @internal */
  /** Gets conflicts for captured nodes that reference the supplied provider through a navigation property. */
  public getReferenceDependentConflicts(providerInstanceKey: string): RebaseConflict[] {
    const dependents = this._referenceDependents.get(providerInstanceKey) ?? [];
    return dependents
      .map((node) => this._conflicts.find((conflict) => conflict.instanceKey === node.instanceKey))
      .filter((conflict): conflict is RebaseConflict => conflict !== undefined);
  }

  /**
   * Groups all Txns together. All Txns will be rebased as a single unit, and conflicts
   * will be resolved for the entire set of Txns.
   */
  public groupAllTxns(): void {
    this._groups = [{ txns: this._txns }];
  }

  /**
   * Ungroups all Txns. Each Txn will be rebased individually, and conflicts
   * will be resolved for each Txn separately.
   */
  public ungroupAllTxns(): void {
    this._groups = this._txns.map(txn => ({ txns: [txn] }));
  }

  /**
   * Group the given Txns together. Grouped Txns are rebased as one unit, and
   * conflicts are resolved for the group as a whole.
   *
   * If any of the given Txns are already in a group, they are removed from it.
   *
   * @param firstIndex The index in {@link txns} of the first Txn in the group (inclusive).
   * @param lastIndex The index in {@link txns} of the last Txn in the group (inclusive).
   */
  public groupTxns(firstIndex: number, lastIndex: number): void {
    if (firstIndex < 0 || lastIndex >= this._txns.length || firstIndex > lastIndex) {
      InteractiveRebaseError.throwError("invalid-txn-indices", "Invalid indices for grouping Txns");
    }

    const newGroup = {
      txns: this._txns.slice(firstIndex, lastIndex + 1),
    };

    // Remove these txns from any existing groups, and remove any now-empty groups
    this._groups = this._groups.map(group => ({
      txns: group.txns.filter(txn => !newGroup.txns.includes(txn)),
    })).filter(group => group.txns.length > 0);

    // Add the new group in the proper order
    if (lastIndex === this._txns.length - 1) {
      this._groups.push(newGroup);
    } else {
      const nextTxn = this._txns[lastIndex + 1];
      const nextGroupIndex = this._groups.findIndex(group => group.txns[0] === nextTxn);
      this._groups.splice(nextGroupIndex, 0, newGroup);
    }
  }

  /**
   * Save the current Txn group and move to the next group.
   *
   * @returns True if a group was found and reinstated. False once every group has already been
   * processed, meaning the rebase process is now complete - see {@link isComplete}.
   */
  public nextGroup(): boolean {
    if (this._currentGroupIndex >= this._groups.length) {
      InteractiveRebaseError.throwError("already-past-last-group", "The rebase process has already moved past the last group");
    }

    if (this._editTxn) {
      this.commitEditTxn();
    }

    this._editTxn = new EditTxn(this._db, "Interactive Rebase");
    this._editTxn.start();

    ++this._currentGroupIndex;
    const group = this.currentGroup;
    if (group === undefined) {
      return false;
    }

    const nativeDb = this._db[_nativeDb];
    const txnId = nativeDb.pullMergeRebaseNext();
    assert(txnId === group.txns[0].id, "Unexpected txn id");

    this._conflicts = [];

    // TODO: refuse to do an interactive rebase for anything other than Data txns.
    assert(group.txns[0].type === "Data", "Interactive rebase only supports Data txns");
    this.reinstateDataTxn(group.txns[0]);

    return true;
  }

  /**
   * Abandon all conflict resolutions and edits in the current Txn group and move back to the previous one,
   * reverting the previous group's committed changes and redoing its replay from scratch.
   */
  public previousGroup(): void {
    if (this._currentGroupIndex < 0) {
      InteractiveRebaseError.throwError("already-past-first-group", "The rebase process has already moved past the first group");
    }

    if (this._editTxn) {
      this._editTxn.end("abandon");
      this._editTxn = undefined;
    }

    --this._currentGroupIndex;
    this.discardAspectMappingsFrom(this._currentGroupIndex);
    const group = this.currentGroup;
    if (group === undefined) {
      return;
    }

    // Reverses the previous group's already-committed Txn at the native/row level (see
    // TxnManager::PullMergeRebasePrevious) instead of trying to reconstruct its conflicts from anything
    // kept in memory - a large changeset makes an in-memory record of every group's conflicts unaffordable.
    const nativeDb = this._db[_nativeDb];
    const txnId = nativeDb.pullMergeRebasePrevious();
    assert(txnId === group.txns[0].id, "Unexpected txn id");

    this._editTxn = new EditTxn(this._db, "Interactive Rebase");
    this._editTxn.start();

    this._conflicts = [];
    this.reinstateDataTxn(group.txns[0]);
  }

  /**
   * Abandon all edits in the current Txn group and restart the group's rebase process from the beginning.
   */
  public restartGroup(): void {
    if (this.currentGroup === undefined) {
      if (this._currentGroupIndex >= this.groups.length)
        InteractiveRebaseError.throwError("already-past-last-group", "There is no current group to restart because the rebase process has already moved past the last group");
      else
        InteractiveRebaseError.throwError("already-past-first-group", "There is no current group to restart because the rebase process has not yet begun the first group");
    }

    if (this._editTxn) {
      this._editTxn.end("abandon");
      this._editTxn = undefined;
    }

    this.discardAspectMappingsFrom(this._currentGroupIndex);
    this._editTxn = new EditTxn(this._db, "Interactive Rebase");
    this._editTxn.start();

    this._conflicts = [];
    this.reinstateDataTxn(this.currentGroup.txns[0]);
  }

  /**
   * Completely abandons the current rebase process and restarts it from the beginning.
   * After this call, the [[currentGroup]] will be undefined because the cursor will be before the
   * first group. Call [[nextGroup]] to begin rebasing the first group.
   */
  public restartAll(): void {
    if (this._editTxn) {
      this._editTxn.end("abandon");
      this._editTxn = undefined;
    }

    const nativeDb = this._db[_nativeDb];
    while (this._currentGroupIndex >= 0) {
      nativeDb.pullMergeRebasePrevious();
      --this._currentGroupIndex;
    }
    this._currentGroupIndex = -1;
    this.discardAspectMappingsFrom(0);
  }

  private discardAspectMappingsFrom(groupIndex: number): void {
    for (const [instanceKey, events] of this._aspectIdMappings) {
      const current = events[events.length - 1];
      if (current.groupIndex < groupIndex)
        continue;
      if (current.mapping !== undefined)
        this.unindexAspectMapping(instanceKey, current.mapping);
      while (events.length > 0 && events[events.length - 1].groupIndex >= groupIndex)
        events.pop();
      const restored = events.at(-1)?.mapping;
      if (events.length === 0)
        this._aspectIdMappings.delete(instanceKey);
      else if (restored !== undefined)
        this.indexAspectMapping(instanceKey, restored);
    }
  }

  private getAspectMapping(instanceKey: string): AspectIdMapping | undefined {
    return this._aspectIdMappings.get(instanceKey)?.at(-1)?.mapping;
  }

  private recordAspectMapping(instanceKey: string, mapping: AspectIdMapping | undefined): void {
    let events = this._aspectIdMappings.get(instanceKey);
    if (events === undefined)
      this._aspectIdMappings.set(instanceKey, events = []);
    const previous = events.at(-1)?.mapping;
    if (previous !== undefined)
      this.unindexAspectMapping(instanceKey, previous);
    events.push({ groupIndex: this._currentGroupIndex, mapping });
    if (mapping !== undefined)
      this.indexAspectMapping(instanceKey, mapping);
  }

  private indexAspectMapping(instanceKey: string, mapping: AspectIdMapping): void {
    let localKeys = this._localAspectKeysByTarget.get(mapping.targetKey);
    if (localKeys === undefined)
      this._localAspectKeysByTarget.set(mapping.targetKey, localKeys = new Set());
    localKeys.add(instanceKey);
  }

  private unindexAspectMapping(instanceKey: string, mapping: AspectIdMapping): void {
    const localKeys = this._localAspectKeysByTarget.get(mapping.targetKey);
    localKeys?.delete(instanceKey);
    if (localKeys?.size === 0)
      this._localAspectKeysByTarget.delete(mapping.targetKey);
  }

  /**
   * Applies the given Data txn's previously-captured instance changes (see [[RebaseInstanceStore]]),
   * detecting and recording conflicts by comparing the captured "old" (pre-local-change) baseline
   * against the current row (which already reflects the incoming "their" changes) instead of relying
   * on the native changeset-apply conflict callback.
   *
   * Replay is ordered by [[orderNodes]]'s topological sort over the directly captured changes.
   */
  private reinstateDataTxn(txnProps: TxnProps): void {
    this._deletedInstanceKeys.clear();
    this._liftedInstanceKeys.clear();
    this._deferredBaselines.clear();
    if (!BriefcaseManager.semanticRebaseDataFolderExists(this._db, txnProps.id)) {
      throw new IModelError(IModelStatus.BadRequest, `Local folder does not exist for transaction ${txnProps.id}`);
    }

    this._store?.[Symbol.dispose]();
    const dbPath = BriefcaseManager.createAndGetInteractiveRebaseChangedInstancePath(this._db, txnProps.id);
    this._store = RebaseInstanceStore.openForReplay(dbPath);
    this.buildDependencyForest(this._store);
    this.replayNodes();
    this.applyDeferredCorrections();
    this._db.clearCaches({ instanceCachesOnly: true });
  }

  /** Loads a node's change from the [[RebaseInstanceStore]].
   *
   * If [[orderNodes]] deferred one of `node`'s own properties as part of breaking a self-contained
   * ordering cycle (see [[_pendingSubstitutions]]), the returned change's `new` side carries the
   * placeholder value in place of the real one - transparently, so every other caller (including replay
   * itself) just sees the value it's supposed to write right now. [[applyDeferredCorrections]] writes the
   * real value once the whole forest has been replayed.
   */
  private getChange(node: DependencyNode): RebaseInstanceChange {
    assert(this._store !== undefined, "getChange requires an active replay (see reinstateDataTxn)");
    const change = this._store.get(node.instanceKey);
    assert(change !== undefined, "a captured node must have a row in the store");

    const substitutions = this._pendingSubstitutions.get(node.instanceKey);
    if (substitutions === undefined || change.new === undefined)
      return change;

    const substitutedNew = { ...change.new };
    for (const { accessString, placeholderValue } of substitutions)
      setPropertyValue(substitutedNew, accessString, placeholderValue);
    return { ...change, new: substitutedNew };
  }

  /** Builds the current group's dependency graph from directly captured changes. Indirect changes are
   * shared with the automatic semantic-rebase path, so they are excluded here rather than at capture time.
   * Instead, the identity values freed by an indirect Delete are attributed to the direct Delete nodes that
   * originally cascaded to it (see [[attributeIndirectlyFreedIdentityValues]]).
   */
  private buildDependencyForest(store: RebaseInstanceStore): void {
    this._store = store;
    this._dependencyNodesByInstanceKey.clear();
    const deletionsByOwnerKey = new Map<string, RebaseInstanceMetadata>();
    const indirectDeletions: RebaseInstanceMetadata[] = [];
    for (const meta of store.allMetadata()) {
      if (meta.operation === "Delete" && meta.ownerKind !== undefined)
        deletionsByOwnerKey.set(rebaseOwnerKey(meta.ownerKind, meta.id), meta);
      if (meta.isIndirect) {
        if (meta.operation === "Delete" && meta.identityValues?.some((identity) => identity.old !== undefined))
          indirectDeletions.push(meta);
        continue;
      }
      const node: DependencyNode = {
        instanceKey: meta.instanceKey,
        id: meta.id,
        classFullName: meta.classFullName,
        operation: meta.operation,
        ownerKind: meta.ownerKind,
        identityValues: meta.identityValues,
        navigationRefs: meta.navigationRefs ?? this.getLinkTableNavigationRefs(meta),
      };
      this._dependencyNodesByInstanceKey.set(node.instanceKey, node);
    }
    this.attributeIndirectlyFreedIdentityValues(indirectDeletions, deletionsByOwnerKey);
  }

  /** Attributes the identity values freed by each indirect Delete to the nearest direct Delete along each of its
   * captured owner chains, i.e. a deletion whose original cascade removed it, so that [[orderNodes]] replays that
   * deletion before any node claiming those values. When the deletion is replayed, it lifts the indirect Delete
   * (see [[liftIndirectChanges]]) or, if blocked, leaves the value in place, so the claim must wait in either case.
   */
  private attributeIndirectlyFreedIdentityValues(indirectDeletions: RebaseInstanceMetadata[], deletionsByOwnerKey: Map<string, RebaseInstanceMetadata>): void {
    for (const indirect of indirectDeletions) {
      const freed = indirect.identityValues!.filter((identity) => identity.old !== undefined).map((identity) => ({ ...identity, new: undefined }));
      const visited = new Set<string>();
      const pending = [...indirect.owners];
      while (pending.length > 0) {
        const owner = pending.pop()!;
        const ownerKey = rebaseOwnerKey(owner.kind, owner.id);
        if (visited.has(ownerKey))
          continue;
        visited.add(ownerKey);
        const deletion = deletionsByOwnerKey.get(ownerKey);
        if (deletion === undefined)
          continue;
        if (deletion.isIndirect) {
          pending.push(...deletion.owners);
          continue;
        }
        const node = this._dependencyNodesByInstanceKey.get(deletion.instanceKey)!;
        node.identityValues = [...(node.identityValues ?? []), ...freed];
      }
    }
  }

  /** Replays the directly captured changes in the order [[orderNodes]] computes. */
  private replayNodes(): void {
    for (const node of this.orderNodes([...this._dependencyNodesByInstanceKey.values()]))
      this.applyNode(node);
  }

  /**
   * Orders every node of the current group's dependency forest (see [[buildDependencyForest]]) for replay by
   * a topological sort over three kinds of real dependency edges between them - there is no other
   * justification for preferring one node's replay order over another's, so nodes with no edges between
   * them keep their original (stable) input order. Every edge is built directly from each node's own
   * lightweight fields (identity values and `navigationRefs`) - all extracted once at capture
   * time by [[RebaseInstanceStore.set]] - so this never needs [[getChange]] to load a node's `old`/`new`
   * snapshot, nor any schema/[[SchemaView]] lookup, just to compute its edges:
   *
   * - An identity-value edge: any node that frees up a `federationGuid` or `code` (by deleting the
   *   instance, or updating it away) must be replayed before any other node that claims that same value
   *   (by inserting it, or updating into it), or the claim would collide with the not-yet-removed row. A direct
   *   Delete also frees the values of the indirect Deletes it originally cascaded to (see
   *   [[attributeIndirectlyFreedIdentityValues]]).
   * - A navigation-property existence edge: any node that starts existing as a result of this replay (an
   *   Insert) must be replayed before any other node whose write references it by a navigation property
   *   (Parent, TypeDefinition, an aspect's owning Element property, etc. - the same navigation-property
   *   enumeration [[findBrokenRelationships]] uses, extracted per instance into `navigationRefs` by
   *   [[RebaseInstanceStore.set]]), and any node that stops referencing a value (an Update that changes a
   *   navigation property away, or a Delete) must be replayed before any other node whose write removes
   *   that value (a Delete), or the reference/removal would hit a FOREIGNKEY violation against a row
   *   that (respectively) doesn't exist yet, or still has something pointing at it. This is also what
   *   gives owner/dependent pairs their correct relative order for free - an owning navigation property
   *   (Element.Parent, an aspect's Element property, etc.) is an ordinary FK-backed navigation property
   *   like any other, so a captured dependent's edge to/from its owner falls out of this same scan with
   *   no extra logic. Relationship (link-table) instances need no special-casing here - BIS deliberately
   *   gives them no real foreign key into `bis_Element`, so [[RebaseInstanceStore.set]] never populates
   *   their `navigationRefs` in the first place.
   * Every schema-declared UNIQUE constraint (single-property or composite, declared on the class itself
   * or any base class) is discovered and extracted at capture time - see
   * [[RebaseInstanceStore.getIdentityGroups]] - so this is not limited to `federationGuid`/`code` the way
   * it once was; only a custom schema's own UNIQUE index that isn't declared through the standard
   * `ECDbMap:PropertyMap`/`ECDbMap:DbIndexList` custom attributes could still escape this and surface
   * instead as a (harmlessly auto-fixed) UNIQUE constraint violation - see [[fixUniqueConstraintViolation]].
   *
   * When Kahn's algorithm stalls, the stalled nodes form a *self-contained* cycle - by construction,
   * every edge among them is satisfied by another stalled node, never by anything external to this
   * batch - so it's always safe to break automatically, with no reported conflict: [[breakCycle]] defers
   * one stalled node's specific claimed/required property (writing a safe placeholder now instead),
   * which [[applyDeferredCorrections]] corrects to the real value once the whole forest has been
   * replayed. A navigation property can only be deferred this way if it's nullable; if breaking the
   * cycle would require deferring a non-nullable one, that edge is simply left unresolved and the write
   * proceeds anyway, falling through to the existing (already safe) FOREIGNKEY-conflict path - a cycle
   * of non-nullable references could never have been created in the first place, so this is not a bug to
   * chase.
   *
   * Planned deletion edges (see [[planDeletions]]) order local deletions whose blockers other local deletions
   * remove; cycles among deletions are merged into combined nodes (see [[mergeDeletionCycles]]) rather than
   * broken.
   */
  private orderNodes(nodes: DependencyNode[]): DependencyNode[] {
    this._pendingSubstitutions = new Map();
    this._deferredCorrections = [];
    this._referenceDependents = new Map();

    const inputIndex = new Map<DependencyNode, number>(nodes.map((node, i) => [node, i]));

    const edges: ReplayEdge[] = [];

    // "group key|value" -> every node that frees/claims it, computed directly from each node's own
    // capture-time-extracted `identityValues` (no store access needed). `identityValues` already carries
    // which single property to defer (and with what kind of placeholder) if this group participates in a
    // cycle - see [[RebaseInstanceStore.buildIdentityConstraintGroup]].
    type IdentityEntry = { node: DependencyNode, identity: RebaseIdentityValue };
    const freedByValue = new Map<string, IdentityEntry[]>();
    const claimedByValue = new Map<string, IdentityEntry[]>();
    const addIdentityValue = (map: Map<string, IdentityEntry[]>, identityKey: string, node: DependencyNode, identity: RebaseIdentityValue): void => {
      const entries = map.get(identityKey);
      if (entries === undefined)
        map.set(identityKey, [{ node, identity }]);
      else
        entries.push({ node, identity });
    };
    for (const node of nodes) {
      if (node.identityValues === undefined)
        continue;
      for (const identity of node.identityValues) {
        if (identity.old === identity.new)
          continue;
        if (identity.old !== undefined)
          addIdentityValue(freedByValue, `${identity.key}|${identity.old}`, node, identity);
        if (identity.new !== undefined)
          addIdentityValue(claimedByValue, `${identity.key}|${identity.new}`, node, identity);
      }
    }
    for (const [valueKey, freerEntries] of freedByValue) {
      const claimerEntries = claimedByValue.get(valueKey);
      if (claimerEntries === undefined)
        continue;
      for (const { node: freer } of freerEntries) {
        for (const { node: claimer, identity } of claimerEntries) {
          if (claimer === freer)
            continue;
          // The claimer's own entry for this group - not the freer's, or any other node's - since it's
          // specifically the claimer's write that would need its real value deferred if this edge is
          // part of a cycle (see [[breakCycle]]).
          edges.push({
            from: freer, to: claimer,
            deferrable: { accessString: identity.accessString, placeholderKind: identity.placeholderKind, realValue: identity.new },
          });
        }
      }
    }

    // Navigation-property existence edges: an Insert "provides" its own id, a Delete "removes" its own
    // id, and each captured node's `navigationRefs` "require" (`newId`) or "free" (`oldId`, no longer
    // `newId`) whatever ids they reference - but only ids that belong to another node in this same batch
    // (an id already existing untouched, or belonging to something outside this batch, needs no edge -
    // ordering can't help or hurt it).
    // NOTE: These maps are keyed by ECInstanceId, which a Model shares with its modeled Element (and arbitrary
    // element IDs may collide with arbitrary aspect IDs), so a reference only matches the nodes of the kind its
    // relationship constraint names, when it names one.
    const providesById = new Map<Id64String, DependencyNode[]>();
    const removesById = new Map<Id64String, DependencyNode[]>();
    for (const node of nodes) {
      const map = node.operation === "Insert" ? providesById : node.operation === "Delete" ? removesById : undefined;
      if (map === undefined)
        continue;
      const entries = map.get(node.id);
      if (entries === undefined)
        map.set(node.id, [node]);
      else
        entries.push(node);
    }
    const findReferenced = (map: Map<Id64String, DependencyNode[]>, id: Id64String, targetKind: RebaseOwnerKind | undefined): DependencyNode[] =>
      (map.get(id) ?? []).filter((candidate) => targetKind === undefined || candidate.ownerKind === targetKind);

    for (const node of nodes) {
      if (node.navigationRefs === undefined)
        continue;
      for (const { jsName, nullable, targetKind, oldId, newId } of node.navigationRefs) {
        if (newId !== undefined) {
          for (const provider of findReferenced(providesById, newId, targetKind)) {
            if (provider === node)
              continue;
            edges.push({
              from: provider, to: node,
              deferrable: nullable ? { accessString: jsName, placeholderKind: "navigation", realValue: newId } : undefined,
            });
            let dependents = this._referenceDependents.get(provider.instanceKey);
            if (dependents === undefined)
              this._referenceDependents.set(provider.instanceKey, dependents = []);
            if (!dependents.includes(node))
              dependents.push(node);
          }
        }
        if (oldId !== undefined && oldId !== newId) {
          for (const remover of findReferenced(removesById, oldId, targetKind)) {
            if (remover !== node)
              edges.push({ from: node, to: remover }); // Nothing to defer - a Delete has no property to null.
          }
        }
      }
    }

    const { feasible, edges: deletionEdges } = this.planDeletions(nodes);
    edges.push(...deletionEdges);
    const merged = this.mergeDeletionCycles(nodes, edges, feasible, inputIndex);
    return this.sortNodes(merged.nodes, merged.edges, inputIndex);
  }

  /** Topologically sorts `nodes` by `edges` using Kahn's algorithm, breaking ties by stable input order and
   * stalls with [[breakCycle]].
   */
  private sortNodes(nodes: DependencyNode[], edges: ReplayEdge[], inputIndex: Map<DependencyNode, number>): DependencyNode[] {
    // Kahn's algorithm, breaking ties (including nodes with no edges at all) by stable input order.
    const mustFollow = new Map<DependencyNode, DependencyNode[]>();
    const incomingEdges = new Map<DependencyNode, ReplayEdge[]>();
    const inDegree = new Map<DependencyNode, number>(nodes.map((node) => [node, 0]));
    for (const edge of edges) {
      let followers = mustFollow.get(edge.from);
      if (followers === undefined)
        mustFollow.set(edge.from, followers = []);
      followers.push(edge.to);
      inDegree.set(edge.to, inDegree.get(edge.to)! + 1);

      let incoming = incomingEdges.get(edge.to);
      if (incoming === undefined)
        incomingEdges.set(edge.to, incoming = []);
      incoming.push(edge);
    }

    const ordered: DependencyNode[] = [];
    const remaining = new Set(nodes);
    // Nodes freed by the batch currently being placed; they become ready only once it is fully placed,
    // so a node never jumps ahead of an already-ready node with a later input index.
    let nextLevel: DependencyNode[] = [];
    const place = (node: DependencyNode): void => {
      ordered.push(node);
      remaining.delete(node);
      for (const follower of mustFollow.get(node) ?? []) {
        inDegree.set(follower, inDegree.get(follower)! - 1);
        if (inDegree.get(follower) === 0 && remaining.has(follower))
          nextLevel.push(follower);
      }
    };

    let currentLevel = nodes.filter((node) => inDegree.get(node) === 0);
    while (remaining.size > 0) {
      if (currentLevel.length === 0) {
        // Every remaining root is stalled on some other stalled root - a self-contained cycle. Break it
        // by forcing one root through regardless of its unmet incoming edges (see [[breakCycle]]).
        place(this.breakCycle(remaining, incomingEdges, inputIndex));
      } else {
        currentLevel.sort((a, b) => inputIndex.get(a)! - inputIndex.get(b)!);
        for (const node of currentLevel)
          place(node);
      }
      currentLevel = nextLevel;
      nextLevel = [];
    }
    return ordered;
  }

  /** Plans the group's local deletions against the current iModel, returning the feasible deletions and
   * the edges that order each before the deletions whose blockers it removes.
   *
   * A deletion is feasible if every blocker of its deletion set is a member of some feasible deletion's set.
   * The largest feasible set is found by propagation: a deletion is ruled out once one of its blockers is
   * covered by no remaining deletion, and each ruled-out deletion uncovers its members, which in turn rule
   * out the deletions they block. Each deletion is ruled out at most once.
   */
  private planDeletions(nodes: DependencyNode[]): { feasible: Set<DependencyNode>, edges: ReplayEdge[] } {
    const planned: PlannedDeletion[] = [];
    for (const node of nodes) {
      if (node.operation !== "Delete")
        continue;
      const theirs = this.tryReadReplayInstance(node.instanceKey, node.id, node.classFullName);
      if (theirs === undefined)
        continue;
      const { roots, affected } = this.collectDeletionSet([{ instanceKey: node.instanceKey, id: theirs.id, classFullName: node.classFullName, theirs, references: [] }]);
      const blockers: string[] = [];
      for (const entry of affected.values()) {
        if (!roots.has(entry.instanceKey) && entry.references.some((reference) => !reference.property.nullable && !this.isReferenceMovedAway(entry, reference)))
          blockers.push(entry.instanceKey);
      }
      planned.push({ node, members: [...roots.keys()], blockers });
    }

    const containing = new Map<string, PlannedDeletion[]>();
    const blockedBy = new Map<string, PlannedDeletion[]>();
    const addTo = (map: Map<string, PlannedDeletion[]>, instanceKey: string, deletion: PlannedDeletion): void => {
      const entries = map.get(instanceKey);
      if (entries === undefined)
        map.set(instanceKey, [deletion]);
      else
        entries.push(deletion);
    };
    for (const deletion of planned) {
      deletion.members.forEach((member) => addTo(containing, member, deletion));
      deletion.blockers.forEach((blocker) => addTo(blockedBy, blocker, deletion));
    }

    const coverCount = new Map<string, number>([...containing].map(([instanceKey, deletions]) => [instanceKey, deletions.length]));
    const feasible = new Set(planned);
    const ruledOut: PlannedDeletion[] = [];
    const ruleOut = (deletion: PlannedDeletion): void => {
      if (feasible.delete(deletion))
        ruledOut.push(deletion);
    };
    for (const deletion of planned) {
      if (deletion.blockers.some((blocker) => !coverCount.has(blocker)))
        ruleOut(deletion);
    }
    while (ruledOut.length > 0) {
      for (const member of ruledOut.pop()!.members) {
        const count = coverCount.get(member)! - 1;
        coverCount.set(member, count);
        if (count === 0)
          blockedBy.get(member)?.forEach(ruleOut);
      }
    }

    const edges: ReplayEdge[] = [];
    for (const deletion of feasible) {
      const predecessors = new Set<PlannedDeletion>();
      for (const blocker of deletion.blockers) {
        for (const remover of containing.get(blocker)!) {
          if (feasible.has(remover))
            predecessors.add(remover);
        }
      }
      for (const predecessor of predecessors)
        edges.push({ from: predecessor.node, to: deletion.node, deletion: true });
    }
    return { feasible: new Set([...feasible].map((deletion) => deletion.node)), edges };
  }

  /** Whether `entry` has a captured Update that changes `reference` away from its target. Such an Update is
   * replayed before the target's deletion, so the reference does not block that deletion.
   */
  private isReferenceMovedAway(entry: DeletionSetInstance, reference: DeletionSetInstance["references"][number]): boolean {
    const node = this._dependencyNodesByInstanceKey.get(entry.instanceKey);
    return node?.operation === "Update" && node.navigationRefs?.some((ref) =>
      ref.jsName === reference.property.navigationPropertyJsName && ref.oldId === reference.target.id && ref.newId !== reference.target.id) === true;
  }

  /** Replaces each cycle of feasible deletions with a combined node that replays them together, so that
   * [[breakCycle]] never has to force a deletion through. The cycles are found among the planned deletion
   * edges and the existing edges between Delete nodes; the combined node inherits its members' other edges.
   */
  private mergeDeletionCycles(nodes: DependencyNode[], edges: ReplayEdge[], feasible: Set<DependencyNode>, inputIndex: Map<DependencyNode, number>): { nodes: DependencyNode[], edges: ReplayEdge[] } {
    const successors = new Map<DependencyNode, DependencyNode[]>();
    for (const edge of edges) {
      if (!feasible.has(edge.from) || !feasible.has(edge.to))
        continue;
      let followers = successors.get(edge.from);
      if (followers === undefined)
        successors.set(edge.from, followers = []);
      followers.push(edge.to);
    }

    const combinedByMember = new Map<DependencyNode, DependencyNode>();
    for (const component of stronglyConnectedComponents([...feasible], successors)) {
      if (component.length < 2)
        continue;
      component.sort((a, b) => inputIndex.get(a)! - inputIndex.get(b)!);
      const combined: DependencyNode = { ...component[0], deletions: component };
      inputIndex.set(combined, inputIndex.get(component[0])!);
      component.forEach((member) => combinedByMember.set(member, combined));
    }
    if (combinedByMember.size === 0)
      return { nodes, edges };

    return {
      nodes: nodes.flatMap((node) => {
        const combined = combinedByMember.get(node);
        return combined === undefined ? [node] : combined.deletions![0] === node ? [combined] : [];
      }),
      edges: edges
        .map((edge) => ({ ...edge, from: combinedByMember.get(edge.from) ?? edge.from, to: combinedByMember.get(edge.to) ?? edge.to }))
        .filter((edge) => edge.from !== edge.to),
    };
  }

  /** Forces one node out of a stalled (self-contained cycle of) `remaining` nodes through, deferring
   * whichever of its own claimed/required properties are the reason it's stalled - see [[orderNodes]]'s
   * cycle-breaking design and [[applyDeferredCorrections]]. Prefers (in stable input order) a node that
   * has at least one deferrable incoming edge, so the cycle is actually broken open rather than merely
   * papered over; if none exists (every stalled edge is either a non-deferrable navigation requirement
   * or a Delete waiting on a free), the first node in stable order that is not waiting on a planned deletion
   * edge is forced through unresolved instead, leaving its write to fall through to the existing
   * conflict-recording path if it genuinely fails.
   */
  private breakCycle(remaining: Set<DependencyNode>, incomingEdges: Map<DependencyNode, ReplayEdge[]>, inputIndex: Map<DependencyNode, number>): DependencyNode {
    const stalled = [...remaining].sort((a, b) => inputIndex.get(a)! - inputIndex.get(b)!);

    let chosen: DependencyNode | undefined;
    let deferrableIncoming: { deferrable: DeferredWrite }[] = [];
    for (const node of stalled) {
      const incoming = (incomingEdges.get(node) ?? [])
        .filter((edge): edge is typeof edge & { deferrable: NonNullable<typeof edge.deferrable> } => remaining.has(edge.from) && edge.deferrable !== undefined);
      if (incoming.length > 0) {
        chosen = node;
        deferrableIncoming = incoming;
        break;
      }
    }
    // Planned deletion edges are acyclic once [[mergeDeletionCycles]] has run, so some stalled node never waits on one.
    chosen ??= stalled.find((node) => !(incomingEdges.get(node) ?? []).some((edge) => edge.deletion && remaining.has(edge.from)));
    assert(chosen !== undefined, "A stalled cycle must not consist only of planned deletion edges.");

    for (const { deferrable } of deferrableIncoming) {
      let substitutions = this._pendingSubstitutions.get(chosen.instanceKey);
      if (substitutions === undefined)
        this._pendingSubstitutions.set(chosen.instanceKey, substitutions = []);
      substitutions.push({ accessString: deferrable.accessString, placeholderValue: this.createPlaceholderValue(deferrable.placeholderKind) });
      this._deferredCorrections.push({ node: chosen, accessString: deferrable.accessString, realValue: deferrable.realValue });
    }
    return chosen;
  }

  /** A safe temporary value to substitute in for a deferred property (see [[breakCycle]]) - one that is
   * (virtually) guaranteed not to collide with any other row while the real value's own conflicting
   * write is pending replay.
   */
  private createPlaceholderValue(kind: DeferredWrite["placeholderKind"]): any {
    switch (kind) {
      case "guid": return Guid.createValue();
      case "string": return `RebasePlaceholder-${Guid.createValue()}`;
      case "navigation": return null;
    }
  }

  /** After [[replayNodes]] finishes, applies each identity-value/navigation-property write that
   * [[orderNodes]] deferred as a safe placeholder while breaking a self-contained ordering cycle. Grouped
   * per node, so a cycle involving several deferred properties on the same node produces a single
   * additional write. This should never collide - whatever the placeholder stood in for has, by
   * construction, already been freed by the time this runs - but if it somehow still does (a genuine
   * external conflict, independent of the cycle that was broken), it is reported and merged into this
   * instance's existing conflict entry (if any) via the normal [[applyOrRecordConstraintConflict]] path,
   * rather than inventing a new conflict shape for it.
   */
  private applyDeferredCorrections(): void {
    if (this._deferredCorrections.length === 0)
      return;

    const byInstanceKey = new Map<string, { node: DependencyNode, accessString: string, realValue: any }[]>();
    for (const correction of this._deferredCorrections) {
      let corrections = byInstanceKey.get(correction.node.instanceKey);
      if (corrections === undefined)
        byInstanceKey.set(correction.node.instanceKey, corrections = []);
      corrections.push(correction);
    }
    this._deferredCorrections = [];
    this._pendingSubstitutions = new Map();

    const nativeDb = this._db[_nativeDb];
    for (const [instanceKey, corrections] of byInstanceKey) {
      const node = corrections[0].node;
      const change = this._store!.get(instanceKey);
      if (change?.new === undefined)
        continue; // The node that owned this deferral was always captured with a "new" side.
      const { $meta: _meta, ...newProps } = change.new;

      const conflict = this._conflicts.find((candidate) => candidate.instanceKey === instanceKey);
      const targetId = conflict instanceof RebaseConflictImpl ? conflict.targetId : this.getAspectMapping(instanceKey)?.targetId ?? node.id;
      const propsToWrite: RebaseConflictProperties = { id: targetId, classFullName: node.classFullName };
      for (const correction of corrections)
        setPropertyValue(propsToWrite, correction.accessString, correction.realValue);

      // Not an Insert (the placeholder-substituted row was already written during replay) - pass a
      // defined `oldProps` so a UNIQUE violation isn't misclassified as a colliding primary-key insert.
      let original: RebaseConflictProperties | undefined;
      if (change.old !== undefined) {
        const { $meta: _oldMeta, ...props } = change.old;
        original = props;
      }
      const oldProps = original ?? { id: targetId, classFullName: node.classFullName };
      const theirs = this._deferredBaselines.get(instanceKey);
      try {
        this.applyOrRecordConstraintConflict(instanceKey, targetId, node.classFullName, oldProps, newProps, () => {
          const result = nativeDb.updateInstance(propsToWrite, { useJsNames: true });
          if (!result)
            throw new IModelError(IModelStatus.BadRequest, `Failed to apply deferred correction to ${node.classFullName} ${targetId}`);
        }, propsToWrite);
      } catch (error) {
        if (!(error instanceof ReplayWriteError))
          throw error;
        RebaseConflictImpl.recordReplayError(this, this._conflicts, instanceKey, original, theirs, newProps, error.error);
      }
    }
    this._deferredBaselines.clear();
  }

  /** Applies a single node's change in the order computed by [[orderNodes]]. */
  private applyNode(node: DependencyNode): void {
    if (node.deletions !== undefined) {
      this.applyInteractiveDeletes(node.deletions.map((deletion) => {
        const { $meta: _oldMeta, ...oldProps } = this.getChange(deletion).old!;
        return { instanceKey: deletion.instanceKey, oldProps };
      }));
      return;
    }
    const change = this.getChange(node);
    this.applyInteractiveInstanceChange(change);
  }

  /** Applies a single instance's captured old/new snapshot pair, inferring Insert/Update/Delete from
   * which of "old"/"new" were captured, and detecting conflicts against the current row.
   */
  private applyInteractiveInstanceChange(change: RebaseInstanceChange): void {
    if (change.new) {
      const { $meta: _newMeta, ...newProps } = change.new;
      let oldProps: RebaseConflictProperties | undefined;
      if (change.old !== undefined) {
        const { $meta: _oldMeta, ...props } = change.old;
        oldProps = props;
      }
      if (oldProps === undefined && change.new.$meta.exclusiveRootClassId === undefined)
        Logger.logWarning(BackendLoggerCategory.IModelDb, `InteractiveRebase: no exclusive root class for ${newProps.classFullName} ${newProps.id}; looking up the original class only.`);
      if (oldProps === undefined && this.getAspectMapping(change.instanceKey) !== undefined)
        this.recordAspectMapping(change.instanceKey, undefined);
      let theirs = oldProps === undefined && change.new.$meta.exclusiveRootClassId !== undefined
        ? this.tryReadCurrentInstanceInFamily(newProps.id, change.new.$meta.exclusiveRootClassId)
        : oldProps === undefined ? this.tryReadCurrentInstance(newProps.id, newProps.classFullName)
          : this.tryReadReplayInstance(change.instanceKey, newProps.id, newProps.classFullName);
      const existingAspect = oldProps === undefined && theirs === undefined ? this.tryReadExistingUniqueAspect(newProps) : undefined;
      theirs ??= existingAspect;
      if (this._pendingSubstitutions.has(change.instanceKey))
        this._deferredBaselines.set(change.instanceKey, theirs);
      try {
        if (oldProps !== undefined)
          this.applyInteractiveUpdate(change.instanceKey, oldProps, newProps, change.changedProperties, theirs);
        else if (existingAspect !== undefined)
          this.applyInsertCollision(change.instanceKey, newProps, existingAspect);
        else
          this.applyInteractiveInsert(change.instanceKey, newProps, change.new.$meta.exclusiveRootClassId);
      } catch (error) {
        if (!(error instanceof ReplayWriteError))
          throw error;
        const originalChange = this._pendingSubstitutions.has(change.instanceKey) ? this._store?.get(change.instanceKey)?.new : undefined;
        const { $meta: _originalMeta, ...ours } = originalChange ?? newProps;
        RebaseConflictImpl.recordReplayError(this, this._conflicts, change.instanceKey, oldProps, theirs, ours, error.error);
      }
    } else if (change.old) {
      const { $meta: _oldMeta, ...oldProps } = change.old;
      this.applyInteractiveDeletes([{ instanceKey: change.instanceKey, oldProps }]);
    }
  }

  private applyInteractiveUpdate(instanceKey: string, oldProps: RebaseConflictProperties, newProps: RebaseConflictProperties, changedProperties: string[] | undefined, theirs: RebaseConflictProperties | undefined): void {
    const nativeDb = this._db[_nativeDb];
    if (theirs === undefined) {
      RebaseConflictImpl.recordTheirDeleteOurUpdate(this, this._conflicts, instanceKey, oldProps, newProps);
      return;
    }

    const touched = new Set(changedProperties ?? [...Object.keys(oldProps), ...Object.keys(newProps)]);
    const conflictingProperties = computeChangedProperties(oldProps, theirs).filter((property) => touched.has(property));
    if (conflictingProperties.length > 0)
      RebaseConflictImpl.recordUpdate(this, this._conflicts, instanceKey, oldProps, theirs, newProps, conflictingProperties);

    // Native always applies `updateInstance` incrementally (properties omitted from the write are left
    // as-is), so restricting the write to just the touched properties avoids clobbering any upstream
    // change to a property our local change never touched.
    // A property our change cleared is missing from `newProps` rather than null.
    const propsToWrite: RebaseConflictProperties = changedProperties === undefined
      ? { ...newProps, id: theirs.id }
      : { ...pickProperties(withMissingAsNull(newProps, oldProps), changedProperties), id: theirs.id, classFullName: newProps.classFullName };
    this.applyOrRecordConstraintConflict(instanceKey, propsToWrite.id, propsToWrite.classFullName, oldProps, newProps, () => {
      if (!nativeDb.updateInstance(propsToWrite, { useJsNames: true }))
        throw new IModelError(IModelStatus.BadRequest, `Failed to update ${propsToWrite.classFullName} ${propsToWrite.id}`);
    }, propsToWrite);
  }

  /** Replays our deletion of one instance, or of several together that form a cycle of planned deletions
   * (see [[mergeDeletionCycles]]), against their union deletion set recomputed from the current iModel.
   */
  private applyInteractiveDeletes(deletions: { instanceKey: string, oldProps: RebaseConflictProperties }[]): void {
    const present: { oldProps: RebaseConflictProperties, target: DeletionSetInstance }[] = [];
    for (const { instanceKey, oldProps } of deletions) {
      // Read before replay so the conflict retains their values even after our delete succeeds.
      const theirs = this.tryReadReplayInstance(instanceKey, oldProps.id, oldProps.classFullName);
      if (theirs === undefined) {
        // If an earlier deletion in this group removed it, that deletion reports the effects.
        if (!this._deletedInstanceKeys.has(instanceKey))
          RebaseConflictImpl.recordBothDeleted(this, this._conflicts, instanceKey, oldProps);
        continue;
      }
      present.push({ oldProps, target: { instanceKey, id: theirs.id, classFullName: oldProps.classFullName, theirs, references: [] } });
    }
    if (present.length === 0)
      return;

    let deletionSet = this.computeDeletionSet(present.map(({ target }) => target));
    const blocked = deletionSet.effects.some((effect) => effect.action === "blocks-deletion");
    if (!blocked)
      deletionSet = this.liftIndirectChanges(deletionSet);
    else {
      for (const effect of deletionSet.effects) {
        if (effect.action !== "blocks-deletion")
          effect.outcome = { applied: false, reason: "blocked" };
      }
    }
    const effectsByTarget = attributeDeletionEffects(deletionSet);
    const conflictsByTarget = new Map<string, RebaseConflictImpl>();
    for (const { oldProps, target } of present) {
      const effects = effectsByTarget.get(target.instanceKey) ?? [];
      // Every member of a blocked combined deletion is left in place, even one the blockers are not attributed to.
      if (effects.length > 0 || blocked || computeChangedProperties(oldProps, target.theirs).length > 0) {
        const conflict = RebaseConflictImpl.recordTheirUpdateOurDelete(this, this._conflicts, target.instanceKey, oldProps, target.theirs);
        conflict.deletionEffects.push(...effects);
        conflictsByTarget.set(target.instanceKey, conflict);
      }
    }

    if (!blocked) {
      for (const { targetKey, error } of this.applyDeletionSet(deletionSet, effectsByTarget)) {
        let conflict = conflictsByTarget.get(targetKey);
        if (conflict === undefined) {
          const entry = present.find(({ target }) => target.instanceKey === targetKey);
          assert(entry !== undefined, "A deletion failure must belong to a target");
          conflict = RebaseConflictImpl.recordTheirUpdateOurDelete(this, this._conflicts, targetKey, entry.oldProps, entry.target.theirs);
          conflictsByTarget.set(targetKey, conflict);
        }
        conflict.replayErrors.push(error);
      }
    }
  }

  /** Finds the members of the union of the targets' deletion sets and every instance that references them. */
  private collectDeletionSet(targets: DeletionSetInstance[]): DeletionSetMembers {
    const targetCopies = targets.map((target): DeletionSetInstance => ({ ...target, references: [] }));
    const affected = new Map<string, DeletionSetInstance>(targetCopies.map((target) => [target.instanceKey, target]));
    const roots = new Map<string, DeletionSetInstance>();
    const instances: DeletionSetInstance[] = [];
    const visit = (member: DeletionSetInstance, root: DeletionSetInstance): void => {
      roots.set(member.instanceKey, root);
      for (const property of this._deletionReferencesByTargetClass.get(member.classFullName) ?? []) {
        const rows = this._db.withQueryReader(
          `SELECT ECInstanceId, ECClassId, ec_classname(ECClassId, 's:c')
           FROM ${property.referencingClassFullName}
           WHERE ${property.referenceIdExpression} = ?`,
          (reader) => {
            const result: { id: Id64String, instanceKey: string, classFullName: string }[] = [];
            for (const row of reader) {
              const id = row[0] as Id64String;
              result.push({ id, instanceKey: `${id}-${row[1]}`, classFullName: row[2] as string });
            }
            return result;
          },
          new QueryBinder().bindId(1, member.id),
        );
        for (const row of rows) {
          let entry = affected.get(row.instanceKey);
          if (entry === undefined) {
            const theirs = this.tryReadCurrentInstance(row.id, row.classFullName);
            assert(theirs !== undefined, "A referencing instance must exist while computing the deletion set.");
            const instanceKey = this.capturedKeyForCurrentInstance(row.instanceKey, theirs);
            entry = affected.get(instanceKey);
            if (entry === undefined) {
              entry = { ...row, instanceKey, theirs, references: [] };
              affected.set(instanceKey, entry);
            }
          }
          if (!entry.references.some((reference) => reference.property.navigationPropertyJsName === property.navigationPropertyJsName && reference.target.instanceKey === member.instanceKey))
            entry.references.push({ property, target: member });
          if (property.owned && !roots.has(entry.instanceKey))
            visit(entry, root);
        }
      }
      instances.push(member);
    };
    for (const target of targetCopies) {
      if (!roots.has(target.instanceKey))
        visit(target, target);
    }
    const steps = orderReferencersFirst(instances);
    return { targets: targetCopies, instances: steps.flat(), steps, roots, affected };
  }

  private computeDeletionSet(targets: DeletionSetInstance[]): DeletionSet {
    const { affected, ...members } = this.collectDeletionSet(targets);
    const targetKeys = new Set(targets.map((target) => target.instanceKey));
    const effects: DeletionSet["effects"] = [];
    const lifts: DeletionSetInstance[] = [];
    const liftedCascades = new Set<string>();
    for (const entry of affected.values()) {
      if (targetKeys.has(entry.instanceKey))
        continue;
      const action = members.roots.has(entry.instanceKey) ? "cascade"
        : entry.references.some((reference) => !reference.property.nullable) ? "blocks-deletion" : "set-null";
      if (action !== "blocks-deletion" && this.isLiftable(entry, action)) {
        if (this._liftedInstanceKeys.has(entry.instanceKey))
          continue;
        if (action === "cascade")
          liftedCascades.add(entry.instanceKey);
        else
          lifts.push(entry);
        continue;
      }
      effects.push(action === "cascade" ? new CascadeDeletionEffectImpl(this, entry)
        : action === "blocks-deletion" ? new BlockingDeletionEffectImpl(this, entry) : new SetNullDeletionEffectImpl(this, entry));
    }
    lifts.push(...members.instances.filter((instance) => liftedCascades.has(instance.instanceKey)));
    return { ...members, effects, lifts };
  }

  /** Whether our original change made the same referential action on `entry` through an indirect change. */
  private isLiftable(entry: DeletionSetInstance, action: "cascade" | "set-null"): boolean {
    const meta = this._store?.getMetadata(entry.instanceKey);
    if (meta === undefined || !meta.isIndirect)
      return false;
    if (action === "cascade")
      return meta.operation === "Delete";
    // Novelty depends only on the affected instance, not on which deletion's member it referenced.
    return meta.operation === "Update" && entry.references.every(({ property }) => meta.navigationRefs?.some((ref) =>
      ref.jsName === property.navigationPropertyJsName && ref.oldId !== undefined && ref.newId === undefined) === true);
  }

  /** Replays the captured indirect changes that replace effects of an unblocked deletion, returning the set that remains. */
  private liftIndirectChanges(deletionSet: DeletionSet): DeletionSet {
    let lifted = false;
    for (const entry of deletionSet.lifts) {
      if (this._liftedInstanceKeys.has(entry.instanceKey))
        continue;
      this._liftedInstanceKeys.add(entry.instanceKey);
      // An earlier lift may have already cascaded this instance away.
      if (this.tryReadCurrentInstance(entry.id, entry.classFullName) === undefined)
        continue;
      const change = this._store?.get(entry.instanceKey);
      assert(change !== undefined, "a liftable instance must have a row in the store");
      this.applyInteractiveInstanceChange(change);
      lifted = true;
    }
    if (!lifted)
      return deletionSet;
    return this.computeDeletionSet(deletionSet.targets);
  }

  private applyDeletionSet(deletionSet: DeletionSet, effectsByTarget: Map<string, DeletionSet["effects"]>): { targetKey: string, error: unknown }[] {
    assert(deletionSet.lifts.length === 0, "indirect changes must be lifted before applying a deletion set");
    const nativeDb = this._db[_nativeDb];
    const failures: { targetKey: string, error: unknown }[] = [];
    const targetKeys = new Set(deletionSet.targets.map((target) => target.instanceKey));
    const targetByEffect = new Map([...effectsByTarget].flatMap(([target, effects]) => effects.map((effect) => [effect, target] as const)));
    const cascadeByInstance = new Map(deletionSet.effects.filter((effect): effect is CascadeDeletionEffectImpl => effect.action === "cascade")
      .map((effect) => [effect.affectedInstanceKey, effect]));
    for (const effect of deletionSet.effects) {
      if (effect.action !== "set-null")
        continue;
      const props: RebaseConflictProperties = { id: effect.affectedId, classFullName: effect.affectedClassFullName };
      const classDef = lookupClass(this, effect.affectedClassFullName);
      for (const reference of effect.references)
        setPropertyValue(props, classDef.toInstanceAccessString(reference.navigationProperty), null);
      try {
        const result = nativeDb.updateInstance(props, { useJsNames: true, useIncrementalUpdate: true });
        if (!result)
          throw new IModelError(IModelStatus.BadRequest, `Failed to clear references on ${effect.affectedClassFullName} ${effect.affectedId}`);
        effect.outcome = { applied: true };
      } catch (error) {
        effect.outcome = { applied: false, reason: "failed", error };
        const targetKey = targetByEffect.get(effect);
        assert(targetKey !== undefined, "A deletion effect must belong to a target");
        failures.push({ targetKey, error });
      }
    }
    for (const step of deletionSet.steps) {
      let outcome: DeletionEffectOutcome;
      try {
        if (step.length === 1) {
          const [instance] = step;
          const result = nativeDb.deleteInstance({ id: instance.id, classFullName: instance.classFullName }, { useJsNames: true });
          if (!result)
            throw new IModelError(IModelStatus.BadRequest, `Failed to delete ${instance.classFullName} ${instance.id}`);
        } else {
          const { status } = nativeDb.deleteInstancesDeferringForeignKeys(
            step.map((instance) => ({ id: instance.id, classFullName: instance.classFullName })), { useJsNames: true });
          if (status !== "deleted")
            throw new IModelError(IModelStatus.ForeignKeyConstraint, `Failed to delete a cycle of foreign key references among ${step.map((instance) => `${instance.classFullName} ${instance.id}`).join(", ")}: ${status}`);
        }
        outcome = { applied: true };
      } catch (error) {
        outcome = { applied: false, reason: "failed", error };
        const targets = new Set(step.map((instance) => {
          const effect = cascadeByInstance.get(instance.instanceKey);
          const targetKey = targetKeys.has(instance.instanceKey) ? instance.instanceKey
            : effect === undefined ? deletionSet.roots.get(instance.instanceKey)?.instanceKey : targetByEffect.get(effect);
          assert(targetKey !== undefined, "A deleted instance must belong to a target");
          return targetKey;
        }));
        for (const targetKey of targets)
          failures.push({ targetKey, error });
      }
      for (const instance of step) {
        const effect = cascadeByInstance.get(instance.instanceKey);
        if (effect !== undefined)
          effect.outcome = outcome;
        if (outcome.applied)
          this._deletedInstanceKeys.add(instance.instanceKey);
      }
    }
    this._db.clearCaches({ instanceCachesOnly: true });
    return failures;
  }

  private navigationTargetExists(relationship: SchemaView.RelationshipClass, direction: StrengthDirection, id: Id64String): boolean {
    const constraint = direction === StrengthDirection.Backward ? relationship.source : relationship.target;
    if (constraint === undefined)
      return false;
    const classes = constraint.constraintClasses.length > 0 ? constraint.constraintClasses
      : constraint.abstractConstraint === undefined ? [] : [constraint.abstractConstraint];
    return classes.some((schemaClass) => this._db.withQueryReader(
      `SELECT 1 FROM ${constraint.polymorphic ? "" : "ONLY "}${schemaClass.fullName} WHERE ECInstanceId = ? LIMIT 1`,
      (reader) => reader.step(), new QueryBinder().bindId(1, id),
    ));
  }

  private applyInteractiveInsert(instanceKey: string, newProps: RebaseConflictProperties, exclusiveRootClassId: Id64String | undefined): void {
    const nativeDb = this._db[_nativeDb];
    this.applyOrRecordConstraintConflict(instanceKey, newProps.id, newProps.classFullName, undefined, newProps, () => {
      const id = nativeDb.insertInstance(newProps, { forceUseId: true, useJsNames: true });
      if (!Id64.isValidId64(id)) {
        throw new IModelError(IModelStatus.BadRequest, `Failed to insert instance with id ${newProps.id}`);
      }
    }, newProps, exclusiveRootClassId);
  }

  private applyInsertCollision(instanceKey: string, ours: RebaseConflictProperties, theirs: RebaseConflictProperties): void {
    const originalChange = this._pendingSubstitutions.has(instanceKey) ? this._store?.get(instanceKey)?.new : undefined;
    const { $meta: _meta, ...reportedOurs } = originalChange ?? ours;
    RebaseConflictImpl.recordInsert(this, this._conflicts, instanceKey, reportedOurs, theirs);
    if (theirs.classFullName !== ours.classFullName)
      throw new ReplayWriteError(new Error(`Cannot replay insert of ${ours.classFullName} ${ours.id}: existing instance has class ${theirs.classFullName}`));

    if (ours.id !== theirs.id) {
      const separator = instanceKey.indexOf("-");
      assert(separator > 0 && Id64.isValidId64(ours.element?.id), "A unique-aspect collision must have an instance key and owner");
      const targetKey = `${theirs.id}${instanceKey.slice(separator)}`;
      this.recordAspectMapping(instanceKey, { targetId: theirs.id, targetKey, classFullName: ours.classFullName, elementId: ours.element.id });
    }

    const props = { ...ours, id: theirs.id };
    this.applyOrRecordConstraintConflict(instanceKey, theirs.id, ours.classFullName, theirs, ours,
      () => this.writeConstraintRetry(theirs, props), props);
  }

  /**
   * Runs `apply`, and on a UNIQUE/PRIMARYKEY or FOREIGNKEY constraint failure, records the appropriate
   * conflict instead of letting the exception propagate, returning `undefined` in that case. When
   * oldProps is undefined (indicating an Insert), a UNIQUE/PRIMARYKEY failure is first checked against
   * an id collision with an existing row (recorded via [[RebaseConflictImpl.recordInsert]] and retried as
   * an Update when the classes match) before diagnosing and recording UNIQUE constraint violations;
   * Update retries overlay only `propsToWrite` on the current row, preserving upstream-only changes.
   * The complete `newProps` snapshot is retained for conflict reporting.
   */
  private applyOrRecordConstraintConflict<T>(instanceKey: string, id: Id64String, classFullName: string, oldProps: RebaseConflictProperties | undefined, newProps: RebaseConflictProperties | undefined, apply: () => T, propsToWrite = newProps, exclusiveRootClassId?: Id64String): T | undefined {
    try {
      return apply();
    } catch (err) {
      if (!isConstraintError(err) || newProps === undefined
        || err.errorNumber !== DbResult.BE_SQLITE_CONSTRAINT_FOREIGNKEY && err.errorNumber !== DbResult.BE_SQLITE_CONSTRAINT_UNIQUE && err.errorNumber !== DbResult.BE_SQLITE_CONSTRAINT_PRIMARYKEY)
        throw new ReplayWriteError(err);
      const current = oldProps === undefined && exclusiveRootClassId !== undefined
        ? this.tryReadCurrentInstanceInFamily(id, exclusiveRootClassId)
        : this.tryReadCurrentInstance(id, classFullName);
      if (oldProps === undefined && current !== undefined && err.errorNumber !== DbResult.BE_SQLITE_CONSTRAINT_FOREIGNKEY) {
        this.applyInsertCollision(instanceKey, newProps, current);
        return undefined;
      }
      const retryProps = { ...current, ...propsToWrite };
      let unique: UniqueConstraintConflictDetail[];
      try {
        unique = this.findUniqueConstraintConflicts(retryProps, current);
      } catch (error) {
        throw new ReplayWriteError(error);
      }
      if (err.errorNumber !== DbResult.BE_SQLITE_CONSTRAINT_FOREIGNKEY && unique.length === 0)
        throw new ReplayWriteError(new Error(`Unable to diagnose unique constraint failure for ${classFullName} ${id}: ${err.message}`));
      const conflict = err.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_FOREIGNKEY
        ? RebaseConflictImpl.recordForeignKeyConstraint(this, this._conflicts, instanceKey, oldProps, newProps, current, this.findBrokenRelationships(retryProps))
        : RebaseConflictImpl.recordUniqueConstraint(this, this._conflicts, instanceKey, oldProps, newProps, current, unique[0]);
      for (const detail of unique)
        conflict.upsertUniqueConstraintViolation(detail);
      this.writeConstraintChange(conflict, retryProps, current, true, err, true);
      return undefined;
    }
  }

  private writeConstraintChange(conflict: RebaseConflictImpl, initialProps: RebaseConflictProperties, current: RebaseConflictProperties | undefined, automatic: boolean, initialError?: ConstraintError, duringReplay = false): boolean {
    let props = initialProps;
    let error = initialError;
    const attempted = new Set<string>();
    let applied = false;
    const refreshConstraintValues = () => {
      const written = this.tryReadCurrentInstance(conflict.targetId, conflict.classFullName);
      conflict.setRetryProps(written === undefined ? props : undefined);
      conflict.refreshConstraintValues(written, applied);
    };
    try {
      while (true) {
        if (error !== undefined) {
          const unique = error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_FOREIGNKEY || error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_UNIQUE || error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_PRIMARYKEY
            ? this.findUniqueConstraintConflicts(props, current) : [];
          for (const detail of unique)
            conflict.upsertUniqueConstraintViolation(detail);
          if (error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_UNIQUE || error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_PRIMARYKEY) {
            if (unique.length === 0)
              throw duringReplay ? new ReplayWriteError(new Error(`Unable to diagnose unique constraint failure: ${error.message}`)) : error;
          }
          if (automatic) {
            let failed = false;
            for (const detail of unique) {
              if (this.findUniqueIndexConflict(props, detail.index, current) === undefined)
                continue;
              const fix = this.fixUniqueConstraintViolation(props, detail, current);
              if (fix === undefined) {
                failed = true;
                break;
              }
              props = fix.props;
            }
            if (failed)
              break;
          }
          if (error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_FOREIGNKEY) {
            const broken = this.findBrokenRelationships(props);
            if (broken.length === 0)
              throw duringReplay ? new ReplayWriteError(error) : error;
            conflict.addBrokenRelationships(broken);
            if (!automatic)
              break;
            const fallback = this.fixBrokenNavigationProperties(props, broken, current);
            if (fallback === undefined)
              break;
            props = fallback;
          } else if (error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_UNIQUE || error.errorNumber === DbResult.BE_SQLITE_CONSTRAINT_PRIMARYKEY) {
            if (!automatic)
              break;
          } else {
            if (automatic)
              throw duringReplay ? new ReplayWriteError(error) : error;
            break;
          }
        }
        const signature = JSON.stringify(props);
        if (attempted.has(signature))
          break;
        attempted.add(signature);
        try {
          this.writeConstraintRetry(current, props);
          applied = true;
          break;
        } catch (err) {
          if (!isConstraintError(err))
            throw duringReplay ? new ReplayWriteError(err) : err;
          error = err;
        }
      }
    } catch (err) {
      refreshConstraintValues();
      throw duringReplay && !(err instanceof ReplayWriteError) ? new ReplayWriteError(err) : err;
    }
    refreshConstraintValues();
    return applied;
  }

  /** Writes a constraint-retry row using the operation represented by its captured old side. */
  private writeConstraintRetry(oldProps: RebaseConflictProperties | undefined, props: RebaseConflictProperties): void {
    if (oldProps === undefined)
      this._db[_nativeDb].insertInstance(props, { forceUseId: true, useJsNames: true });
    else {
      const result = this._db[_nativeDb].updateInstance(props, { useJsNames: true });
      if (!result)
        throw new IModelError(IModelStatus.BadRequest, `Failed to update ${props.classFullName} ${props.id} while resolving constraints`);
    }
  }

  /** Finds non-colliding values for `uniqueConstraintProperties`, returning `props` with the substitutions
   * applied. Returns `undefined` if no fallback could be found.
   */
  private fixUniqueConstraintViolation(props: RebaseConflictProperties, detail: UniqueConstraintConflictDetail, current?: RebaseConflictProperties): UniqueConstraintFix | undefined {
    const uniqueConstraintProperties = detail.uniqueConstraintProperties;
    const classFullName = props.classFullName;
    if (typeof classFullName !== "string")
      return undefined;

    const supportedProperties = uniqueConstraintProperties.filter((accessString) => {
      const property = resolveSchemaViewProperty(this._schemaView, classFullName, accessString);
      return property !== undefined && !property.isArray();
    });
    const tryValue = (accessString: string, value: any): UniqueConstraintFix | undefined => {
      const fixedProps = { ...props };
      setPropertyValue(fixedProps, accessString, value);
      return this.findUniqueIndexConflict(fixedProps, detail.index, current) !== undefined ? undefined : { props: fixedProps };
    };
    const stringProperty = supportedProperties.find((accessString) => {
      const property = resolveSchemaViewProperty(this._schemaView, classFullName, accessString);
      return property?.isPrimitive() === true && property.primitiveType === SchemaViewPrimitiveType.String;
    });
    const guidProperty = supportedProperties.find((accessString) => {
      const property = resolveSchemaViewProperty(this._schemaView, classFullName, accessString);
      return property?.isPrimitive() === true && property.primitiveType === SchemaViewPrimitiveType.Binary && property.extendedTypeName === "BeGuid";
    });
    if (guidProperty !== undefined) {
      const fix = tryValue(guidProperty, Guid.createValue());
      if (fix !== undefined)
        return fix;
    }
    if (stringProperty !== undefined) {
      const value = getPropertyValue(props, stringProperty);
      const base = typeof value === "string" ? value : "";
      for (let attempt = 0; attempt < MAX_UNIQUE_CONSTRAINT_FIX_ATTEMPTS; ++attempt) {
        const newValue = attempt === 0
          ? `${base} (Conflict)`
          : `${base} (Conflict ${attempt})`;
        const numberedFix = tryValue(stringProperty, newValue);
        if (numberedFix !== undefined)
          return numberedFix;
      }
      const fix = tryValue(stringProperty, `${base} (Conflict ${Guid.createValue()})`);
      if (fix !== undefined)
        return fix;
    }
    for (const accessString of supportedProperties) {
      if (this.isConstraintPropertyNullable(classFullName, accessString)) {
        const fix = tryValue(accessString, null);
        if (fix !== undefined)
          return fix;
      }
    }
    if (current !== undefined) {
      const fixedProps = { ...props };
      for (const property of supportedProperties)
        setPropertyValue(fixedProps, property, getPropertyValue(current, property) ?? null);
      if (this.findUniqueIndexConflict(fixedProps, detail.index, current) === undefined)
        return { props: fixedProps };
    }
    return undefined;
  }

  private isConstraintPropertyNullable(classFullName: string, accessString: string): boolean {
    const property = resolveSchemaViewProperty(this._schemaView, classFullName, accessString);
    if (property === undefined)
      return false;
    if (property.isNavigation()) {
      const constraint = property.direction === StrengthDirection.Backward ? property.relationshipClass.source : property.relationshipClass.target;
      if (constraint === undefined || constraint.multiplicityLower > 0)
        return false;
    }
    const explicitlyRequired = this._db.withQueryReader(
      `SELECT ca.Instance FROM meta.PropertyCustomAttribute ca
       JOIN meta.ECClassDef c ON ca.CustomAttributeClass.Id = c.ECInstanceId
       JOIN meta.ECSchemaDef s ON c.Schema.Id = s.ECInstanceId
       WHERE ca.Property.Id = ? AND c.Name = 'PropertyMap' AND s.Name = 'ECDbMap'`,
      (reader) => {
        for (const row of reader)
          return JSON.parse(row[0] as string).PropertyMap?.IsNullable === false;
        return false;
      },
      new QueryBinder().bindId(1, Id64.fromLocalAndBriefcaseIds(property.ecInstanceId, 0)),
    );
    if (explicitlyRequired)
      return false;
    return this._db.withPreparedSqliteStatement(
      `SELECT MAX(c.NotNullConstraint) FROM ec_PropertyMap pm
       JOIN ec_PropertyPath p ON p.Id = pm.PropertyPathId JOIN ec_Column c ON c.Id = pm.ColumnId
       WHERE pm.ClassId = ? AND p.AccessString = ? COLLATE NOCASE`,
      (stmt) => {
        const schemaClass = this._schemaView.findClass(classFullName);
        assert(schemaClass !== undefined);
        stmt.bindInteger(1, schemaClass.ecInstanceId);
        stmt.bindString(2, property.isNavigation() && !accessString.endsWith(".id") ? `${accessString}.Id` : accessString);
        assert(stmt.step() === DbResult.BE_SQLITE_ROW);
        return !stmt.getValue(0).isNull && stmt.getValueInteger(0) === 0;
      },
    );
  }

  /** @internal */
  public isNavigationProperty(classFullName: string, accessString: string): boolean {
    return resolveSchemaViewProperty(this._schemaView, classFullName, accessString)?.isNavigation() === true;
  }

  private getUniqueIndexes(classFullName: string): UniqueIndex[] {
    const cached = this._uniqueIndexesByClass.get(classFullName);
    if (cached !== undefined)
      return cached;

    const schemaClass = this._schemaView.findClass(classFullName);
    if (schemaClass === undefined)
      throw new Error(`Cannot determine unique indexes: class ${classFullName} is not in the schema view`);
    const classId = Id64.fromLocalAndBriefcaseIds(schemaClass.ecInstanceId, 0);
    const indexes = new Map<string, { name: string, tableId: Id64String, columns: Array<{ id: Id64String, accessString?: string, isCurrentTimestamp: boolean }> }>();
    this._db.withPreparedSqliteStatement(
      `SELECT i.Id, i.Name, i.TableId, ic.ColumnId, pp.AccessString, COALESCE(c.DefaultConstraint = 'julianday(''now'')', 0)
       FROM ec_Index i JOIN ec_cache_ClassHasTables ct ON ct.TableId=i.TableId AND ct.ClassId=?
       JOIN ec_IndexColumn ic ON ic.IndexId=i.Id
       JOIN ec_Column c ON c.Id=ic.ColumnId
       LEFT JOIN ec_PropertyMap pm ON pm.ClassId=ct.ClassId AND pm.ColumnId=ic.ColumnId
       LEFT JOIN ec_PropertyPath pp ON pp.Id=pm.PropertyPathId
       WHERE i.IsUnique=1 ORDER BY i.Id, ic.Ordinal`,
      (stmt) => {
        stmt.bindId(1, classId);
        let status: DbResult;
        while ((status = stmt.step()) === DbResult.BE_SQLITE_ROW) {
          const id = stmt.getValueId(0);
          let index = indexes.get(id);
          if (index === undefined) {
            index = { name: stmt.getValueString(1), tableId: stmt.getValueId(2), columns: [] };
            indexes.set(id, index);
          }
          const columnId = stmt.getValueId(3);
          const accessString = stmt.isValueNull(4) ? undefined : stmt.getValueString(4);
          const isCurrentTimestamp = stmt.getValueInteger(5) !== 0;
          const existing = index.columns.find((column) => column.id === columnId);
          if (existing === undefined)
            index.columns.push({ id: columnId, accessString, isCurrentTimestamp });
          else if (existing.accessString !== accessString)
            throw new Error(`Ambiguous property mapping for index ${index.name}, column ${columnId}`);
        }
        if (status !== DbResult.BE_SQLITE_DONE)
          throw new IModelError(status, `Failed to discover unique indexes for ${classFullName}`);
      },
    );

    const result: UniqueIndex[] = [];
    const addIndex = (name: string, tableId: Id64String, columns: Array<{ id: Id64String, accessString?: string, isCurrentTimestamp: boolean }>, classIds: Id64String[]) => {
      if (!classIds.includes(classId))
        return;
      const mappedColumns: UniqueIndexColumn[] = columns.map((column) => {
        if (column.accessString === undefined)
          throw new Error(`Cannot map column ${column.id} of unique index ${name} to ${classFullName}`);
        return { id: column.id, accessString: column.accessString, isCurrentTimestamp: column.isCurrentTimestamp };
      });
      const key = `${tableId}:${mappedColumns.map((column) => column.id).sort().join(",")}:${[...classIds].sort().join(",")}`;
      if (!result.some((index) => index.key === key))
        result.push({ key, name, tableId, columns: mappedColumns, classIds });
    };
    for (const index of indexes.values())
      addIndex(index.name, index.tableId, index.columns, this._db[_nativeDb].getUniqueIndexClassScope(index.name));

    this._db.withPreparedSqliteStatement(
      `SELECT c.Id, c.TableId, pp.AccessString, COALESCE(c.DefaultConstraint = 'julianday(''now'')', 0)
       FROM ec_Column c JOIN ec_cache_ClassHasTables ct ON ct.TableId=c.TableId AND ct.ClassId=?
       LEFT JOIN ec_PropertyMap pm ON pm.ClassId=ct.ClassId AND pm.ColumnId=c.Id
       LEFT JOIN ec_PropertyPath pp ON pp.Id=pm.PropertyPathId
       WHERE c.UniqueConstraint=1`,
      (stmt) => {
        stmt.bindId(1, classId);
        let status: DbResult;
        while ((status = stmt.step()) === DbResult.BE_SQLITE_ROW) {
          const columnId = stmt.getValueId(0);
          const tableId = stmt.getValueId(1);
          const accessString = stmt.isValueNull(2) ? undefined : stmt.getValueString(2);
          const isCurrentTimestamp = stmt.getValueInteger(3) !== 0;
          const classIds = this._db.withPreparedSqliteStatement(
            "SELECT ClassId FROM ec_cache_ClassHasTables WHERE TableId=?",
            (classStmt) => {
              const ids: Id64String[] = [];
              classStmt.bindId(1, tableId);
              let classStatus: DbResult;
              while ((classStatus = classStmt.step()) === DbResult.BE_SQLITE_ROW)
                ids.push(classStmt.getValueId(0));
              if (classStatus !== DbResult.BE_SQLITE_DONE)
                throw new IModelError(classStatus, `Failed to determine class scope of column ${columnId}`);
              return ids;
            },
          );
          addIndex(`column ${columnId}`, tableId, [{ id: columnId, accessString, isCurrentTimestamp }], classIds);
        }
        if (status !== DbResult.BE_SQLITE_DONE)
          throw new IModelError(status, `Failed to discover unique columns for ${classFullName}`);
      },
    );
    this._uniqueIndexesByClass.set(classFullName, result);
    return result;
  }

  private indexColumnMappings(classId: Id64String, index: UniqueIndex): Map<Id64String, string> {
    const mappings = new Map<Id64String, string>();
    this._db.withPreparedSqliteStatement(
      `SELECT pm.ColumnId, pp.AccessString FROM ec_PropertyMap pm
       JOIN ec_PropertyPath pp ON pp.Id=pm.PropertyPathId WHERE pm.ClassId=? AND pm.ColumnId IN (${index.columns.map(() => "?").join(",")})`,
      (stmt) => {
        stmt.bindId(1, classId);
        index.columns.forEach((column, i) => stmt.bindId(i + 2, column.id));
        let status: DbResult;
        while ((status = stmt.step()) === DbResult.BE_SQLITE_ROW) {
          const columnId = stmt.getValueId(0);
          const path = stmt.getValueString(1);
          const existing = mappings.get(columnId);
          if (existing !== undefined && existing !== path)
            throw new Error(`Ambiguous property mapping for index ${index.name}, column ${columnId}`);
          mappings.set(columnId, path);
        }
        if (status !== DbResult.BE_SQLITE_DONE)
          throw new IModelError(status, `Failed to map columns for unique index ${index.name}`);
      },
    );
    return mappings;
  }

  private findUniqueIndexConflict(props: RebaseConflictProperties, index: UniqueIndex, current?: RebaseConflictProperties): RebaseConflictProperties | undefined {
    const schemaClass = this._schemaView.findClass(props.classFullName);
    if (schemaClass === undefined)
      throw new Error(`Cannot diagnose unique index ${index.name}: class ${props.classFullName} is not in the schema view`);
    const nativeDb = this._db[_nativeDb];
    const sourceClassId = Id64.fromLocalAndBriefcaseIds(schemaClass.ecInstanceId, 0);
    const classIds = index.columns.some((column) => column.accessString === "ECClassId")
      ? index.classIds.filter((id) => id === sourceClassId) : index.classIds;
    const scope = classIds.map((id) => {
      const name = nativeDb.classIdToName(id);
      const candidate = name === undefined ? undefined : this._schemaView.findClass(name);
      if (candidate === undefined)
        throw new Error(`Cannot diagnose unique index ${index.name}: class ${id} is not in the schema view`);
      return candidate;
    });

    const values = index.columns.map((column) => {
      if (column.isCurrentTimestamp)
        throw new Error(`Cannot diagnose database-generated timestamp in unique index ${index.name}: ${column.accessString}`);
      const accessString = column.accessString === "ECClassId" ? "classFullName" : ECJsNames.toJsName(column.accessString);
      const property = resolveSchemaViewProperty(this._schemaView, props.classFullName, accessString);
      if (property?.isPrimitive() && (property.primitiveType === SchemaViewPrimitiveType.IGeometry || property.extendedTypeName === "GeometryStream"))
        throw new Error(`Cannot diagnose geometry value in unique index ${index.name}: ${column.accessString}`);
      const value = getPropertyValue(current !== undefined && property?.isReadOnly ? current : props, accessString);
      if (value === undefined && (column.accessString.endsWith(".RelECClassId") || column.accessString === "SourceECClassId" || column.accessString === "TargetECClassId"))
        throw new Error(`Cannot determine relationship class for unique index ${index.name}: ${column.accessString}`);
      return value;
    });
    if (values.some((value) => value === undefined || value === null))
      return undefined;

    let commonClass: SchemaView.Class | undefined = schemaClass;
    while (commonClass !== undefined) {
      const id = Id64.fromLocalAndBriefcaseIds(commonClass.ecInstanceId, 0);
      const mappings = this.indexColumnMappings(id, index);
      const ancestor = commonClass;
      if (scope.every((candidate) => candidate.is(ancestor))
        && index.columns.every((column) => mappings.get(column.id) === column.accessString))
        break;
      commonClass = commonClass.baseClass;
    }

    const candidates = commonClass === undefined ? scope : [commonClass];
    for (const candidate of candidates) {
      const candidateId = Id64.fromLocalAndBriefcaseIds(candidate.ecInstanceId, 0);
      const mappings = this.indexColumnMappings(candidateId, index);
      const binder = new QueryBinder();
      const predicates: string[] = [];
      for (let i = 0; i < index.columns.length; i++) {
        const source = index.columns[i].accessString;
        const target = mappings.get(index.columns[i].id);
        if (target === undefined)
          throw new Error(`Cannot map column ${index.columns[i].id} of unique index ${index.name} to ${candidate.fullName}`);
        const sourceProperty = resolveSchemaViewProperty(this._schemaView, props.classFullName, ECJsNames.toJsName(source));
        const targetProperty = resolveSchemaViewProperty(this._schemaView, candidate.fullName, ECJsNames.toJsName(target));
        const isSystemId = (path: string) => path === "ECInstanceId" || path === "ECClassId"
          || path === "SourceECInstanceId" || path === "TargetECInstanceId" || path === "SourceECClassId" || path === "TargetECClassId";
        const sourceIsId = isSystemId(source) || sourceProperty?.isNavigation() === true && (source.endsWith(".Id") || source.endsWith(".RelECClassId"));
        const targetIsId = isSystemId(target) || targetProperty?.isNavigation() === true && (target.endsWith(".Id") || target.endsWith(".RelECClassId"));
        if (sourceIsId !== targetIsId || !sourceIsId && (sourceProperty === undefined || targetProperty === undefined
          || !sourceProperty.isPrimitive() || !targetProperty.isPrimitive()
          || sourceProperty.primitiveType !== targetProperty.primitiveType
          || sourceProperty.extendedTypeName !== targetProperty.extendedTypeName))
          throw new Error(`Incompatible property mappings for index ${index.name}: ${source} and ${target}`);

        predicates.push(`${target.split(".").map((token) => `[${token}]`).join(".")} = ?`);
        const bindingIndex = i + 1;
        const value = values[i];
        if (sourceIsId) {
          const isClassId = source === "ECClassId" || source === "SourceECClassId" || source === "TargetECClassId" || source.endsWith(".RelECClassId");
          const id = isClassId && !Id64.isValidId64(value) ? nativeDb.classNameToId(value) : value;
          if (typeof id !== "string" || !Id64.isValidId64(id))
            throw new Error(`Invalid identifier for index ${index.name}: ${source}`);
          binder.bindId(bindingIndex, id);
        } else if (sourceProperty?.isPrimitive()) {
          const type = sourceProperty.primitiveType;
          if ((type === SchemaViewPrimitiveType.Point2d || type === SchemaViewPrimitiveType.Point3d) && typeof value === "number")
            binder.bindDouble(bindingIndex, value);
          else if (type === SchemaViewPrimitiveType.Binary && value instanceof Uint8Array)
            binder.bindBlob(bindingIndex, value);
          else if ((type === SchemaViewPrimitiveType.String || type === SchemaViewPrimitiveType.DateTime
            || type === SchemaViewPrimitiveType.Binary && sourceProperty.extendedTypeName === "BeGuid") && typeof value === "string")
            binder.bindString(bindingIndex, value);
          else if (type === SchemaViewPrimitiveType.Integer && typeof value === "number")
            binder.bindInt(bindingIndex, value);
          else if (type === SchemaViewPrimitiveType.Long && typeof value === "number")
            binder.bindLong(bindingIndex, value);
          else if (type === SchemaViewPrimitiveType.Double && typeof value === "number")
            binder.bindDouble(bindingIndex, value);
          else if (type === SchemaViewPrimitiveType.Boolean && typeof value === "boolean")
            binder.bindBoolean(bindingIndex, value);
          else
            throw new Error(`Unsupported value for unique index ${index.name}: ${source}`);
        }
      }
      let parameter = index.columns.length;
      if (current !== undefined) {
        predicates.push("ECInstanceId <> ?");
        binder.bindId(++parameter, current.id);
      }
      if (commonClass !== undefined) {
        predicates.push("InVirtualSet(?, ECClassId)");
        binder.bindIdSet(++parameter, index.classIds);
      }
      const result = this._db.withQueryReader(
        `SELECT ECInstanceId, ec_classname(ECClassId, 's:c') FROM ${commonClass === undefined ? "ONLY " : ""}${candidate.fullName} WHERE ${predicates.join(" AND ")} LIMIT 1`,
        (reader) => reader.step() ? { id: reader.current[0] as Id64String, classFullName: reader.current[1] as string } : undefined,
        binder,
      );
      if (result !== undefined)
        return this.readCurrentInstance(result.id, result.classFullName);
    }
    return undefined;
  }

  private findUniqueConstraintConflicts(props: RebaseConflictProperties, current?: RebaseConflictProperties): UniqueConstraintConflictDetail[] {
    const details: UniqueConstraintConflictDetail[] = [];
    for (const index of this.getUniqueIndexes(props.classFullName)) {
      const conflictingInstance = this.findUniqueIndexConflict(props, index, current);
      if (conflictingInstance === undefined)
        continue;
      const uniqueConstraintProperties: string[] = [];
      for (const column of index.columns) {
        const property = column.accessString === "ECClassId" ? "classFullName" : ECJsNames.toJsName(column.accessString.split(".")[0]);
        if (!uniqueConstraintProperties.includes(property))
          uniqueConstraintProperties.push(property);
      }
      details.push({ index, uniqueConstraintProperties, conflictingInstance });
    }
    return details;
  }

  private readCurrentInstance(id: Id64String, classFullName: string): RebaseConflictProperties {
    return this._db[_nativeDb].readInstance({ id, classFullName }, { useJsNames: true, wantGeometry: true }) as RebaseConflictProperties;
  }

  private tryReadExistingUniqueAspect(props: RebaseConflictProperties): RebaseConflictProperties | undefined {
    const schemaClass = this._schemaView.findClass(props.classFullName);
    if (schemaClass === undefined)
      throw new Error(`Cannot locate class ${props.classFullName}`);
    if (!schemaClass.is("BisCore:ElementUniqueAspect") || !Id64.isValidId64(props.element?.id))
      return undefined;

    // Match AspectBatch::FindUniqueAspect: the incoming class is queried polymorphically.
    const existing = this._db.withQueryReader(
      `SELECT ECInstanceId, ec_classname(ECClassId, 's:c') FROM ${schemaClass.fullName} WHERE Element.Id = ?`,
      (reader) => reader.step() ? { id: reader.current[0] as Id64String, classFullName: reader.current[1] as string } : undefined,
      new QueryBinder().bindId(1, props.element.id),
    );
    return existing === undefined ? undefined : this.readCurrentInstance(existing.id, existing.classFullName);
  }

  private tryReadCurrentInstance(id: Id64String, classFullName: string): RebaseConflictProperties | undefined {
    const exists = this._db.withQueryReader(
      `SELECT 1 FROM ${classFullName} WHERE ECInstanceId = ? LIMIT 1`,
      (reader) => reader.step(), new QueryBinder().bindId(1, id),
    );
    return exists ? this.readCurrentInstance(id, classFullName) : undefined;
  }

  private tryReadReplayInstance(instanceKey: string, id: Id64String, classFullName: string): RebaseConflictProperties | undefined {
    const mapping = this.getAspectMapping(instanceKey);
    if (mapping === undefined)
      return this.tryReadCurrentInstance(id, classFullName);
    const current = this.tryReadCurrentInstance(mapping.targetId, mapping.classFullName);
    return current?.classFullName === mapping.classFullName && current.element?.id === mapping.elementId ? current : undefined;
  }

  private capturedKeyForCurrentInstance(targetKey: string, current: RebaseConflictProperties): string {
    const localKeys = this._localAspectKeysByTarget.get(targetKey);
    if (localKeys === undefined)
      return targetKey;
    let capturedKey = this._store?.getMetadata(targetKey) === undefined ? undefined : targetKey;
    for (const localKey of localKeys) {
      const mapping = this.getAspectMapping(localKey);
      if (mapping === undefined || mapping.classFullName !== current.classFullName || mapping.elementId !== current.element?.id
        || this._store?.getMetadata(localKey) === undefined)
        continue;
      if (capturedKey !== undefined && capturedKey !== localKey)
        throw new Error(`Multiple captured instances map to ${targetKey}`);
      capturedKey = localKey;
    }
    return capturedKey ?? targetKey;
  }

  private tryReadCurrentInstanceInFamily(id: Id64String, rootClassId: Id64String): RebaseConflictProperties | undefined {
    const rootClassName = this._db[_nativeDb].classIdToName(rootClassId);
    if (rootClassName === undefined)
      throw new Error(`Cannot locate existing instance ${id}: exclusive root class ${rootClassId} is unknown`);

    return this._db.withQueryReader(
      `SELECT ECClassId, ec_classname(ECClassId, 's:c') FROM ${rootClassName} WHERE ECInstanceId = ?`,
      (reader) => {
        let found: RebaseConflictProperties | undefined;
        while (reader.step()) {
          const classId = reader.current[0] as Id64String;
          // A subclass of an OwnTable class can map to a separate table (using OwnTable or starting
          // a TPH hierarchy). Both tables can contain the same ID, but their exclusive roots differ.
          if (this.getExclusiveRootForClass(classId) !== rootClassId)
            continue;
          if (found !== undefined)
            throw new Error(`Multiple instances with id ${id} in exclusive root class ${rootClassId}`);
          found = this.readCurrentInstance(id, reader.current[1] as string);
        }
        return found;
      }, new QueryBinder().bindId(1, id),
    );
  }

  private getExclusiveRootForClass(classId: Id64String): Id64String {
    const cached = this._exclusiveRootsByClass.get(classId);
    if (cached !== undefined)
      return cached;

    const root = this._db.withPreparedSqliteStatement(
      `WITH RECURSIVE ancestors(Id, ParentTableId, ExclusiveRootClassId) AS (
         SELECT t.Id, t.ParentTableId, t.ExclusiveRootClassId
         FROM ec_PropertyMap pm JOIN ec_PropertyPath pp ON pp.Id=pm.PropertyPathId
         JOIN ec_Column c ON c.Id=pm.ColumnId JOIN ec_Table t ON t.Id=c.TableId
         WHERE pm.ClassId=? AND pp.AccessString='ECInstanceId'
         UNION
         SELECT t.Id, t.ParentTableId, t.ExclusiveRootClassId
         FROM ec_Table t JOIN ancestors a ON a.ParentTableId=t.Id
       )
       SELECT DISTINCT ExclusiveRootClassId FROM ancestors WHERE ParentTableId IS NULL`,
      (stmt) => {
        stmt.bindId(1, classId);
        let rootClassId: Id64String | undefined;
        let status: DbResult;
        while ((status = stmt.step()) === DbResult.BE_SQLITE_ROW) {
          const candidate = stmt.getValueId(0);
          if (!Id64.isValidId64(candidate) || rootClassId !== undefined && rootClassId !== candidate)
            throw new Error(`Invalid exclusive root mapping for class ${classId}`);
          rootClassId = candidate;
        }
        if (status !== DbResult.BE_SQLITE_DONE)
          throw new IModelError(status, `Failed to find exclusive root for class ${classId}`);
        if (rootClassId === undefined)
          throw new Error(`No exclusive root mapping for class ${classId}`);
        return rootClassId;
      },
    );
    this._exclusiveRootsByClass.set(classId, root);
    return root;
  }

  private findBrokenRelationships(props: RebaseConflictProperties): BrokenRelationshipDetail[] {
    const classFullName = props.classFullName;
    if (typeof classFullName !== "string")
      return [];

    const schemaClassDef = this._schemaView.findClass(classFullName);
    if (schemaClassDef === undefined)
      return [];

    const jsClassDef = lookupClass(this, classFullName);
    const broken: BrokenRelationshipDetail[] = [];
    for (const prop of schemaClassDef.getProperties()) {
      if (!prop.isNavigation())
        continue;

      // 1. Convert the ECProperty name (e.g. "Parent") to the JS property name used on `props` (e.g. "parent")
      // using standard `ECJsNames.toJsName`.
      const jsName = ECJsNames.toJsName(prop.name);
      const navValue = getPropertyValue(props, jsName);
      const navId = typeof navValue === "string" ? navValue : (typeof navValue?.id === "string" ? navValue.id : undefined);
      if (typeof navId !== "string" || !Id64.isValidId64(navId))
        continue;

      // 2. Translate `jsName` (instance access string) to the access string into `ours` (deserialized props).
      const propsAccessString = jsClassDef.toPropsAccessString(jsName);

      // 3. Determine the targeted constraint based on the navigation property's relationship direction:
      // - Forward direction points to the relationship's target constraint.
      // - Backward direction points to the relationship's source constraint.
      const relConstraint = prop.direction === StrengthDirection.Backward
        ? prop.relationshipClass.source
        : prop.relationshipClass.target;
      const exists = this.navigationTargetExists(prop.relationshipClass, prop.direction, navId);

      if (!exists) {
        broken.push({
          relationshipClass: prop.relationshipClass,
          navigationProperty: propsAccessString,
          jsName,
          nullable: relConstraint === undefined || relConstraint.multiplicityLower === 0,
        });
      }
    }
    return broken;
  }

  private fixBrokenNavigationProperties(props: RebaseConflictProperties, brokenRelationships: BrokenRelationshipDetail[], currentProps: RebaseConflictProperties | undefined): RebaseConflictProperties | undefined {
    const fallbackProps = { ...props };
    for (const relationship of brokenRelationships) {
      const theirValue = currentProps === undefined ? undefined : getPropertyValue(currentProps, relationship.jsName);
      const theirId = typeof theirValue === "string" ? theirValue : theirValue?.id;
      if (theirId === undefined && !relationship.nullable)
        return undefined;
      const value = theirId !== undefined ? theirValue : null;
      setPropertyValue(fallbackProps, relationship.jsName, value);
    }

    return fallbackProps;
  }

  /** Applies a conflict resolution to the selected properties of an existing instance.
   * @internal
   */
  public applyConflictResolution(conflict: RebaseConflict, props: RebaseConflictProperties, properties: string[]): void {
    const conflictImpl = conflict as RebaseConflictImpl;
    const current = this.tryReadCurrentInstance(conflictImpl.targetId, conflict.classFullName);
    if (current === undefined)
      return;
    conflictImpl.clearSupersededConstraintFixes(properties);
    this.writeConstraintChange(conflictImpl, { ...current, ...props }, current, true);
    this._db.clearCaches({ instanceCachesOnly: true });
  }

  /** @internal */
  public resolveConstraint(conflict: RebaseConflictImpl, stage: () => void): void {
    if (this.currentGroup === undefined || !this._conflicts.includes(conflict))
      InteractiveRebaseError.throwError("not-conflicting-property", "The conflict is not in the current group");
    stage();
    const current = this.tryReadCurrentInstance(conflict.targetId, conflict.classFullName);
    const props = conflict.getRetryProps(current);
    if (!this.writeConstraintChange(conflict, props, current, false))
      return;
    if (current === undefined)
      this.retryWaitingChanges(conflict);
    this._db.clearCaches({ instanceCachesOnly: true });
  }

  private retryWaitingChanges(provider: RebaseConflictImpl): void {
    const providers = [provider];
    for (const restored of providers) {
      for (const dependent of this._conflicts) {
        if (!(dependent instanceof RebaseConflictImpl) || dependent === restored || !dependent.stageRestoredReferences(restored.id))
          continue;
        const current = this.tryReadCurrentInstance(dependent.targetId, dependent.classFullName);
        const props = dependent.getRetryProps(current);
        if (this.writeConstraintChange(dependent, props, current, false) && current === undefined)
          providers.push(dependent);
      }
    }
  }
}

/** Whether instances of `schemaClass` can be referenced through `constraint`. */
function satisfiesConstraint(constraint: SchemaView.RelConstraint, schemaClass: SchemaView.Class): boolean {
  const constraintClasses = constraint.constraintClasses.length > 0 ? constraint.constraintClasses
    : constraint.abstractConstraint === undefined ? [] : [constraint.abstractConstraint];
  return constraintClasses.some((constraintClass) => schemaClass.fullName === constraintClass.fullName || (constraint.polymorphic && schemaClass.is(constraintClass)));
}

/** Whether `constraint` references Elements or Models, when all of its classes agree. */
function constraintOwnerKind(constraint: SchemaView.RelConstraint | undefined): RebaseOwnerKind | undefined {
  const constraintClasses = constraint === undefined ? [] : constraint.constraintClasses.length > 0 ? constraint.constraintClasses
    : constraint.abstractConstraint === undefined ? [] : [constraint.abstractConstraint];
  for (const kind of ["element", "model"] as const) {
    const baseClass = kind === "element" ? "BisCore:Element" : "BisCore:Model";
    if (constraintClasses.length > 0 && constraintClasses.every((constraintClass) => constraintClass.is(baseClass)))
      return kind;
  }
  return undefined;
}

/** The source and target ends of a link-table relationship class. */
function linkTableEnds(relationship: SchemaView.RelationshipClass) {
  return [
    { constraint: relationship.source, direction: StrengthDirection.Backward, column: "SourceECInstanceId", jsName: "sourceId" },
    { constraint: relationship.target, direction: StrengthDirection.Forward, column: "TargetECInstanceId", jsName: "targetId" },
  ];
}

/** Orders the members of a deletion set so that each is deleted before the members it references through an SQL
 * foreign key, keeping their relative order otherwise, and groups them into deletion steps. Each cycle of such
 * references among members is a single step, which must be deleted with foreign key checks deferred; every other
 * step has one member. References without an SQL foreign key do not constrain the order.
 */
function orderReferencersFirst(members: DeletionSetInstance[]): DeletionSetInstance[][] {
  const memberKeys = new Set(members.map((member) => member.instanceKey));
  const foreignKeyTargets = new Map(members.map((member) => [member.instanceKey, member.references
    .filter(({ property, target }) => property.foreignKey && memberKeys.has(target.instanceKey))
    .map(({ target }) => target.instanceKey)]));
  const position = new Map(members.map((member, i) => [member.instanceKey, i]));
  const componentOf = new Map<string, DeletionSetInstance[]>();
  for (const keys of stronglyConnectedComponents([...memberKeys], foreignKeyTargets)) {
    keys.sort((a, b) => position.get(a)! - position.get(b)!);
    const component = keys.map((key) => members[position.get(key)!]);
    for (const key of keys)
      componentOf.set(key, component);
  }

  const referencers = new Map<string, DeletionSetInstance[]>();
  for (const member of members) {
    for (const targetKey of foreignKeyTargets.get(member.instanceKey)!) {
      const entries = referencers.get(targetKey);
      if (entries === undefined)
        referencers.set(targetKey, [member]);
      else if (!entries.includes(member))
        entries.push(member);
    }
  }
  const ordered: DeletionSetInstance[][] = [];
  const visited = new Set<DeletionSetInstance[]>();
  const visit = (member: DeletionSetInstance): void => {
    const component = componentOf.get(member.instanceKey)!;
    if (visited.has(component))
      return;
    visited.add(component);
    for (const componentMember of component)
      referencers.get(componentMember.instanceKey)?.forEach(visit);
    ordered.push(component);
  };
  members.forEach(visit);
  return ordered;
}

/** Groups the effects of a deletion set by the target whose conflict reports each. An effect is attributed to
 * the first target, in stable input order, whose own deletion set contains an instance the affected instance
 * references.
 */
function attributeDeletionEffects(deletionSet: DeletionSet): Map<string, DeletionSet["effects"]> {
  const order = new Map(deletionSet.targets.map((target, i) => [target.instanceKey, i]));
  const effectsByTarget = new Map<string, DeletionSet["effects"]>();
  for (const effect of deletionSet.effects) {
    let attributed: string | undefined;
    for (const reference of effect.references) {
      const root = deletionSet.roots.get(reference.targetInstanceKey)!.instanceKey;
      if (attributed === undefined || order.get(root)! < order.get(attributed)!)
        attributed = root;
    }
    assert(attributed !== undefined, "A deletion effect must reference a member of the deletion set.");
    const effects = effectsByTarget.get(attributed);
    if (effects === undefined)
      effectsByTarget.set(attributed, [effect]);
    else
      effects.push(effect);
  }
  return effectsByTarget;
}

/** Finds the strongly connected components of a directed graph with Tarjan's algorithm, iteratively so that
 * long chains cannot overflow the call stack.
 */
function stronglyConnectedComponents<T>(vertices: T[], successors: Map<T, T[]>): T[][] {
  const index = new Map<T, number>();
  const lowLink = new Map<T, number>();
  const stack: T[] = [];
  const onStack = new Set<T>();
  const components: T[][] = [];
  const work: { vertex: T, next: number }[] = [];
  const open = (vertex: T): void => {
    index.set(vertex, index.size);
    lowLink.set(vertex, index.get(vertex)!);
    stack.push(vertex);
    onStack.add(vertex);
    work.push({ vertex, next: 0 });
  };
  for (const root of vertices) {
    if (index.has(root))
      continue;
    open(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const next = successors.get(frame.vertex)?.[frame.next++];
      if (next !== undefined) {
        if (!index.has(next))
          open(next);
        else if (onStack.has(next))
          lowLink.set(frame.vertex, Math.min(lowLink.get(frame.vertex)!, index.get(next)!));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1].vertex;
        lowLink.set(parent, Math.min(lowLink.get(parent)!, lowLink.get(frame.vertex)!));
      }
      if (lowLink.get(frame.vertex) === index.get(frame.vertex)) {
        const component: T[] = [];
        let member: T;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame.vertex);
        components.push(component);
      }
    }
  }
  return components;
}

/** Computes which properties differ between two snapshots, excluding identity properties. */
function computeChangedProperties(baseline: RebaseConflictProperties, compare: RebaseConflictProperties): string[] {
  return [...new Set([...Object.keys(baseline), ...Object.keys(compare)])].filter((prop) =>
    prop !== "id" && prop !== "classFullName" && !isDeepStrictEqual(baseline[prop] ?? null, compare[prop] ?? null));
}

/** Returns a copy of `props` with an explicit `null` for each property of `other` that `props` lacks. */
function withMissingAsNull(props: RebaseConflictProperties, other: RebaseConflictProperties): RebaseConflictProperties {
  const result = { ...props };
  for (const key of Object.keys(other)) {
    if (!(key in result))
      result[key] = null;
  }
  return result;
}

/** Restricts `props` down to just `keys` (a plain key filter - no value comparison), or returns `props`
 * unchanged when `keys` is `undefined` (nothing to narrow down, e.g. an Insert/Delete's raw changeset
 * row already carries every column).
 */
function pickProperties(props: RebaseConflictProperties, keys: string[] | undefined): RebaseConflictProperties {
  if (keys === undefined)
    return props;

  const result: RebaseConflictProperties = {};
  for (const key of keys) {
    if (key in props)
      result[key] = props[key];
  }
  return result;
}

/** Reads the value identified by a (possibly dotted) access string, e.g. `code.value`. */
function getPropertyValue(props: RebaseConflictProperties, accessString: string): any {
  let value: any = props;
  for (const token of accessString.split(".")) {
    if (value === undefined || value === null)
      return undefined;
    value = value[token];
  }
  return value;
}

function resolveSchemaViewProperty(schemaView: SchemaView, classFullName: string, accessString: string): SchemaView.Property | undefined {
  let classDef: SchemaView.Class | undefined = schemaView.findClass(classFullName);
  if (classDef === undefined)
    return undefined;

  const tokens = accessString.split(".");
  for (let index = 0; index < tokens.length; index++) {
    const property: SchemaView.Property | undefined = classDef.getProperty(tokens[index]);
    if (property === undefined)
      return undefined;

    if (index === tokens.length - 1 || !property.isStruct())
      return property;

    classDef = property.structClass;
  }

  return undefined;
}

/** Writes the value identified by a (possibly dotted) access string, shallow-copying each object along the
 * way so that objects shared with the conflict's own snapshots are never mutated.
 */
function setPropertyValue(props: RebaseConflictProperties, accessString: string, value: any): void {
  const tokens = accessString.split(".");
  let target = props;
  for (const token of tokens.slice(0, -1)) {
    target[token] = { ...target[token] };
    target = target[token];
  }
  target[tokens[tokens.length - 1]] = value;
}

/** Appends the properties translated from ECSql instance access strings (e.g. `codeSpec.id`)
 * to the access strings by which the same values are identified in the deserialized props (e.g. `code.spec`).
 * Several instance properties can map onto a single props property, so duplicates are discarded.
 */
function addPropsAccessStrings(target: string[], classDef: typeof Entity, instanceAccessStrings: string[]): void {
  for (const instanceAccessString of instanceAccessStrings) {
    const propsAccessString = classDef.toPropsAccessString(instanceAccessString);
    if (!target.includes(propsAccessString))
      target.push(propsAccessString);
  }
}

/** Resolves conflicting properties from one side, using the native row shape stored by
 * [[RebaseConflictImpl.getRaw]] to avoid a deserialize-then-reserialize round-trip.
 */
function applyResolution(
  rebase: InteractiveRebase,
  conflict: RebaseConflictImpl,
  side: "ours" | "theirs",
  requestedProperties?: string[],
): void {
  if (conflict.theirs === undefined || conflict.ours === undefined)
    InteractiveRebaseError.throwError("not-conflicting-property", `Cannot use acceptOurs or acceptTheirs on a conflict where one side does not exist`);
  if (conflict.theirs.classFullName !== conflict.ours.classFullName)
    InteractiveRebaseError.throwError("not-conflicting-property", "Cannot resolve properties of instances with different classes");
  const source = conflict.getRaw(side);
  if (source === undefined)
    InteractiveRebaseError.throwError("not-conflicting-property", `Cannot accept ${side}: the source does not exist for this conflict`);

  const conflictingProperties = conflict.original === undefined ? conflict.differentProperties : conflict.conflictingProperties;
  const properties = requestedProperties !== undefined && requestedProperties.length > 0
    ? conflictingProperties.filter((property) => requestedProperties.includes(property))
    : conflictingProperties;
  if (requestedProperties !== undefined && requestedProperties.length > 0 && properties.length === 0)
    InteractiveRebaseError.throwError("not-conflicting-property", "None of the specified properties can be resolved for this conflict");
  if (properties.length === 0)
    return;

  const classDef = lookupClass(rebase, conflict.classFullName);
  const updateProps: RebaseConflictProperties = { id: conflict.targetId, classFullName: conflict.classFullName };
  for (const prop of properties) {
    const instanceAccessString = lookupClass(rebase, conflict.classFullName).toInstanceAccessString(prop);
    const value = getPropertyValue(source, instanceAccessString);
    setPropertyValue(updateProps, instanceAccessString, value === undefined ? null : value);
  }
  rebase.applyConflictResolution(conflict, updateProps, properties);
}

/** Uses raw EC property names for classes outside the registered Entity hierarchies, such as CodeSpec.
 * @internal
 */
function lookupClass(rebase: InteractiveRebase, classFullName: string): typeof Entity {
  let schemaClass = rebase.schemaView.findClass(classFullName);
  assert(schemaClass !== undefined, `Class ${classFullName} must exist in the schema view.`);
  while (schemaClass !== undefined) {
    if (rebase.iModel.jsClassMap.get(schemaClass.fullName.toLowerCase()) !== undefined || ClassRegistry.findRegisteredClass(schemaClass.fullName) !== undefined)
      return rebase.iModel.getJsClass(classFullName);
    schemaClass = schemaClass.baseClass;
  }
  return Entity;
}

abstract class DeletionEffectImpl implements DeletionEffectDetails {
  public abstract readonly action: "cascade" | "set-null" | "blocks-deletion";
  public readonly affectedInstanceKey: string;
  public readonly affectedId: Id64String;
  public readonly affectedClassFullName: string;
  public readonly references: DeletionEffectReference[];
  public readonly resolved = false;

  public constructor(protected readonly _rebase: InteractiveRebase, public readonly entry: DeletionSetInstance) {
    this.affectedInstanceKey = entry.instanceKey;
    this.affectedId = entry.id;
    this.affectedClassFullName = entry.classFullName;
    const classDef = lookupClass(this._rebase, entry.classFullName);
    this.references = entry.references.map(({ property, target }) => ({
      navigationProperty: classDef.toPropsAccessString(property.navigationPropertyJsName),
      relationshipClass: property.relationshipClass,
      targetId: target.id,
      targetInstanceKey: target.instanceKey,
    }));
  }

  /** @deprecated Use `references` instead. */
  public get relationshipClass(): SchemaView.RelationshipClass { return this.references[0].relationshipClass; }
  /** @deprecated Use `references` instead. */
  public get navigationProperty(): string { return this.references[0].navigationProperty; }
  /** @deprecated Inspect the affected instance's conflict separately. */
  public get affectedConflict(): RebaseConflict | undefined { return this._rebase.conflicts.find((conflict) => conflict.instanceKey === this.affectedInstanceKey); }

  protected deserialize(raw: RebaseConflictProperties): RebaseConflictProperties {
    return lookupClass(this._rebase, this.affectedClassFullName).deserialize({ row: raw, iModel: this._rebase.iModel });
  }
}

class SetNullDeletionEffectImpl extends DeletionEffectImpl {
  public readonly action = "set-null";
  public outcome: DeletionEffectOutcome = { applied: false, reason: "not-attempted" };

  /** @deprecated Use `references` instead. */
  public get previousValue(): Id64String { return this.references[0].targetId; }
}

class CascadeDeletionEffectImpl extends DeletionEffectImpl {
  public readonly action = "cascade";
  public outcome: DeletionEffectOutcome = { applied: false, reason: "not-attempted" };
  public readonly rawDeletedInstance: RebaseConflictProperties;

  public constructor(rebase: InteractiveRebase, entry: DeletionSetInstance) {
    super(rebase, entry);
    this.rawDeletedInstance = entry.theirs;
  }

  public get deletedInstance(): RebaseConflictProperties { return this.deserialize(this.rawDeletedInstance); }
}

class BlockingDeletionEffectImpl extends DeletionEffectImpl {
  public readonly action = "blocks-deletion";
}

/** Implements {@link RebaseConflict}, merging detections for the same instance into a single entry. */
class RebaseConflictImpl implements RebaseConflict {
  public readonly instanceKey: string;
  public readonly id: Id64String;
  public readonly classFullName: string;
  private _targetId: Id64String | undefined;
  private _insertCollision = false;
  public get targetId(): Id64String { return this._targetId ?? this.id; }

  /** Raw (native, not yet deserialized) `original`/`theirs`/`ours` rows - see the public getters below. */
  private _original: RebaseConflictProperties | undefined = undefined;
  private _theirs: RebaseConflictProperties | undefined = undefined;
  private _ours: RebaseConflictProperties | undefined = undefined;
  private _retryProps: RebaseConflictProperties | undefined;

  /** Deserializes {@link _original}/{@link _theirs}/{@link _ours} into the public {@link RebaseConflictProperties}
   * shape on every access rather than at record time, so a conflict nobody inspects never pays for it, and a
   * conflict that is inspected doesn't retain both the raw and deserialized forms for the group's whole lifetime.
   */
  public get original(): RebaseConflictProperties | undefined { return this.deserialize(this._original); }
  public get theirs(): RebaseConflictProperties | undefined { return this.deserialize(this._theirs); }
  public get ours(): RebaseConflictProperties | undefined { return this.deserialize(this._ours); }

  public readonly theirModifiedProperties: string[] = [];
  public readonly ourModifiedProperties: string[] = [];
  public readonly conflictingProperties: string[] = [];
  public readonly differentProperties: string[] = [];
  public readonly uniqueConstraintViolations: UniqueConstraintViolation[] = [];
  public readonly brokenRelationships: BrokenRelationship[] = [];
  public readonly replayErrors: unknown[] = [];
  public readonly deletionEffects: DeletionEffect[] = [];
  /** @deprecated Owner conflict linking has been removed. Always empty; retained until the test refactoring is complete. */
  public readonly ownerConflicts: ReadonlyArray<RebaseConflict> = [];
  /** @deprecated Dependent conflict linking has been removed. Always empty; retained until the test refactoring is complete. */
  public readonly dependentConflicts: ReadonlyArray<RebaseConflict> = [];

  private constructor(private readonly _rebase: InteractiveRebase, instanceKey: string, id: Id64String, classFullName: string) {
    this.instanceKey = instanceKey;
    this.id = id;
    this.classFullName = classFullName;
  }

  private static getOrCreate(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, id: Id64String, classFullName: string): RebaseConflictImpl {
    let conflict = conflicts.find((c) => c.instanceKey === instanceKey) as RebaseConflictImpl | undefined;
    if (conflict === undefined) {
      conflict = new RebaseConflictImpl(rebase, instanceKey, id, classFullName);
      conflicts.push(conflict);
    }
    return conflict;
  }

  public static recordReplayError(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties | undefined, theirs: RebaseConflictProperties | undefined, ours: RebaseConflictProperties, error: unknown): void {
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, ours.id, ours.classFullName);
    const classDef = lookupClass(rebase, ours.classFullName);
    if (original !== undefined) {
      const ourChanges = computeChangedProperties(original, ours);
      addPropsAccessStrings(conflict.ourModifiedProperties, classDef, ourChanges);
      if (theirs !== undefined) {
        const theirChanges = computeChangedProperties(original, theirs);
        addPropsAccessStrings(conflict.theirModifiedProperties, classDef, theirChanges);
        addPropsAccessStrings(conflict.conflictingProperties, classDef, ourChanges.filter((property) => theirChanges.includes(property)));
      }
    }
    if (theirs !== undefined)
      addPropsAccessStrings(conflict.differentProperties, classDef, computeChangedProperties(theirs, ours));
    if (original !== undefined && theirs !== undefined && theirs.classFullName === ours.classFullName)
      conflict._targetId = theirs.id;
    conflict._original ??= original;
    conflict._theirs ??= theirs;
    conflict._ours = ours;
    conflict.replayErrors.push(error);
  }

  /** Deserializes a raw row (one of {@link _original}/{@link _theirs}/{@link _ours}) into the public
   * {@link RebaseConflictProperties} shape, or undefined if `raw` is undefined.
   */
  private deserialize(raw: RebaseConflictProperties | undefined): RebaseConflictProperties | undefined {
    if (raw === undefined)
      return undefined;
    return lookupClass(this._rebase, raw.classFullName).deserialize({ row: raw, iModel: this._rebase.iModel });
  }

  /** The raw (native, not yet deserialized) form of `side`, for internal write-back paths that would
   * otherwise read the deserialized {@link ours}/{@link theirs} only to immediately reserialize it back
   * to this same raw shape.
   * @internal
   */
  public getRaw(side: "ours" | "theirs"): RebaseConflictProperties | undefined {
    return side === "ours" ? this._ours : this._theirs;
  }

  /** Both the incoming (their) changes and the local (our) changes modified the same instance. */
  public static recordUpdate(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties, theirs: RebaseConflictProperties, ours: RebaseConflictProperties, conflictingProperties: string[]): void {
    const classDef = lookupClass(rebase, original.classFullName);
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, original.id, original.classFullName);

    addPropsAccessStrings(conflict.conflictingProperties, classDef, conflictingProperties);
    addPropsAccessStrings(conflict.theirModifiedProperties, classDef, computeChangedProperties(original, theirs));
    addPropsAccessStrings(conflict.ourModifiedProperties, classDef, computeChangedProperties(original, ours));
    addPropsAccessStrings(conflict.differentProperties, classDef, computeChangedProperties(theirs, ours));

    conflict._original = original;
    conflict._theirs = theirs;
    conflict._ours = ours;
    conflict._targetId = theirs.id;
  }

  /** The incoming (their) changes modified properties on an instance that was deleted by the local (our) changes. */
  public static recordTheirUpdateOurDelete(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties, theirs: RebaseConflictProperties): RebaseConflictImpl {
    const classDef = lookupClass(rebase, original.classFullName);
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, original.id, original.classFullName);

    addPropsAccessStrings(conflict.theirModifiedProperties, classDef, computeChangedProperties(original, theirs));

    conflict._original = original;
    conflict._theirs = theirs;
    return conflict;
  }

  /** The incoming (their) changes deleted an instance that was modified by the local (our) changes. */
  public static recordTheirDeleteOurUpdate(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties, ours: RebaseConflictProperties): void {
    const classDef = lookupClass(rebase, original.classFullName);
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, original.id, original.classFullName);

    addPropsAccessStrings(conflict.ourModifiedProperties, classDef, computeChangedProperties(original, ours));

    conflict._original = original;
    conflict._ours = ours;
  }

  /** Both sides deleted an instance that existed in the original baseline. */
  public static recordBothDeleted(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties): RebaseConflictImpl {
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, original.id, original.classFullName);
    conflict._original = original;
    return conflict;
  }

  /** Both the incoming and local changes inserted an instance with the same identity. */
  public static recordInsert(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, ours: RebaseConflictProperties, theirs: RebaseConflictProperties): void {
    const classDef = lookupClass(rebase, ours.classFullName);
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, ours.id, ours.classFullName);

    addPropsAccessStrings(conflict.differentProperties, classDef, computeChangedProperties(ours, theirs));

    conflict._insertCollision = true;
    if (ours.classFullName === theirs.classFullName)
      conflict._targetId = theirs.id;
    conflict._theirs = theirs;
    conflict._ours = ours;
  }

  /** Our change (insert or update) violated a UNIQUE constraint against some other, unrelated instance. */
  public static recordUniqueConstraint(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties | undefined, ours: RebaseConflictProperties, theirs: RebaseConflictProperties | undefined, detail: UniqueConstraintConflictDetail): RebaseConflictImpl {
    const instanceId = ours.id ?? original?.id;
    const classFullName = ours.classFullName ?? original?.classFullName;
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, instanceId, classFullName);

    if (original !== undefined && conflict._original === undefined && !conflict._insertCollision) {
      conflict._original = original;
    }
    if (theirs !== undefined && conflict._theirs === undefined) {
      conflict._theirs = theirs;
    }
    if (original !== undefined && theirs !== undefined && theirs.classFullName === classFullName)
      conflict._targetId = theirs.id;
    conflict._ours ??= ours;
    conflict.upsertUniqueConstraintViolation(detail);
    return conflict;
  }

  /** Our change (insert or update) violated a FOREIGN KEY constraint, e.g. referencing a deleted instance. */
  public static recordForeignKeyConstraint(rebase: InteractiveRebase, conflicts: RebaseConflict[], instanceKey: string, original: RebaseConflictProperties | undefined, ours: RebaseConflictProperties | undefined, theirs: RebaseConflictProperties | undefined, brokenRelationships: BrokenRelationship[]): RebaseConflictImpl {
    const instanceId = ours?.id ?? original?.id ?? theirs?.id;
    const classFullName = ours?.classFullName ?? original?.classFullName ?? theirs?.classFullName;
    const conflict = this.getOrCreate(rebase, conflicts, instanceKey, instanceId!, classFullName!);

    if (original !== undefined && conflict._original === undefined && !conflict._insertCollision) {
      conflict._original = original;
    }
    if (theirs !== undefined && conflict._theirs === undefined) {
      conflict._theirs = theirs;
    }
    if (original !== undefined && theirs !== undefined && theirs.classFullName === classFullName)
      conflict._targetId = theirs.id;
    conflict._ours ??= ours;

    conflict.addBrokenRelationships(brokenRelationships);
    return conflict;
  }

  public addBrokenRelationships(brokenRelationships: BrokenRelationship[]): void {
    for (const broken of brokenRelationships) {
      if (!this.brokenRelationships.some((b) => b.navigationProperty === broken.navigationProperty && b.relationshipClass.fullName === broken.relationshipClass.fullName)) {
        this.brokenRelationships.push({
          navigationProperty: broken.navigationProperty,
          relationshipClass: broken.relationshipClass,
        });
      }
    }
  }

  public setRetryProps(props: RebaseConflictProperties | undefined): void {
    this._retryProps = props;
  }

  public getRetryProps(current: RebaseConflictProperties | undefined): RebaseConflictProperties {
    const props = { ...(current ?? this._retryProps ?? this._ours) };
    for (const violation of this.uniqueConstraintViolations) {
      const stagedValue = violation.stagedValue;
      if (stagedValue === undefined)
        continue;
      violation.uniqueConstraintProperties.forEach((property, index) =>
        this.setConstraintPropertyValue(props, property, stagedValue[index]));
    }
    for (const relationship of this.brokenRelationships) {
      if (relationship.stagedValue === undefined)
        continue;
      this.setConstraintPropertyValue(props, relationship.navigationProperty, relationship.stagedValue);
    }
    return props;
  }

  public refreshConstraintValues(current: RebaseConflictProperties | undefined, applied: boolean): void {
    for (const violation of this.uniqueConstraintViolations) {
      violation.appliedValue = current === undefined ? undefined : violation.uniqueConstraintProperties
        .map((property) => this.getConstraintPropertyValue(current, property) ?? null);
      let compatibilityFix: { property: string, value: any } | undefined;
      if (violation.appliedValue !== undefined) {
        const values = violation.appliedValue;
        const index = violation.uniqueConstraintProperties.findIndex((property, i) =>
          JSON.stringify(this.getConstraintPropertyValue(this._ours ?? {}, property) ?? null) !== JSON.stringify(values[i]));
        if (index >= 0)
          compatibilityFix = { property: violation.uniqueConstraintProperties[index], value: values[index] };
      }
      if (violation instanceof UniqueConstraintViolationImpl)
        violation.setCompatibilityFix(compatibilityFix);
      if (applied)
        violation.stagedValue = undefined;
    }
    for (const relationship of this.brokenRelationships) {
      relationship.appliedValue = current === undefined ? undefined : this.getConstraintPropertyValue(current, relationship.navigationProperty) ?? null;
      if (applied)
        relationship.stagedValue = undefined;
    }
  }

  private getConstraintPropertyValue(props: RebaseConflictProperties, property: string): any {
    const value = getPropertyValue(props, lookupClass(this._rebase, this.classFullName).toInstanceAccessString(property));
    return typeof value === "object" && value !== null && "id" in value ? value.id : value;
  }

  private setConstraintPropertyValue(props: RebaseConflictProperties, property: string, value: any): void {
    const accessString = lookupClass(this._rebase, this.classFullName).toInstanceAccessString(property);
    const current = getPropertyValue(props, accessString);
    const navigation = typeof current === "object" && current !== null && "id" in current
      || this._rebase.isNavigationProperty(this.classFullName, accessString);
    setPropertyValue(props, accessString, value === null || !navigation || accessString.endsWith(".id") ? value : { ...current, id: value });
  }

  public stageRestoredReferences(id: Id64String): boolean {
    const classDef = lookupClass(this._rebase, this.classFullName);
    let staged = false;
    for (const relationship of this.brokenRelationships) {
      const value = getPropertyValue(this._ours ?? {}, classDef.toInstanceAccessString(relationship.navigationProperty));
      const targetId = typeof value === "string" ? value : value?.id;
      if ((relationship.stagedValue ?? targetId) !== id || relationship.appliedValue === id)
        continue;
      relationship.stagedValue = id;
      staged = true;
    }
    return staged;
  }

  /** Returns the entry describing `detail`'s constraint, creating it if this is the first time that constraint has
   * been violated for this instance. Re-violating an already-recorded constraint refreshes the existing entry
   * rather than appending, since {@link uniqueConstraintViolations} describes the instance's current state.
   */
  public upsertUniqueConstraintViolation(detail: UniqueConstraintConflictDetail): UniqueConstraintViolation {
    const classDef = lookupClass(this._rebase, this.classFullName);

    const uniqueConstraintProperties: string[] = [];
    addPropsAccessStrings(uniqueConstraintProperties, classDef, detail.uniqueConstraintProperties);

    const existing = this.uniqueConstraintViolations.find((other) =>
      other instanceof UniqueConstraintViolationImpl && other.indexKey === detail.index.key) as UniqueConstraintViolationImpl | undefined;

    const conflictingInstanceRaw = detail.conflictingInstance;
    if (existing !== undefined) {
      existing.setRaw(conflictingInstanceRaw);
      return existing;
    }

    const violation = new UniqueConstraintViolationImpl(this._rebase, detail.index.key, uniqueConstraintProperties, conflictingInstanceRaw);
    this.uniqueConstraintViolations.push(violation);
    return violation;
  }

  public clearSupersededConstraintFixes(properties: string[]): void {
    for (let i = this.uniqueConstraintViolations.length - 1; i >= 0; --i) {
      const violation = this.uniqueConstraintViolations[i];
      const overwritten = violation.uniqueConstraintProperties.some((property) => properties.includes(property));
      if (overwritten)
        this.uniqueConstraintViolations.splice(i, 1);
    }
    for (let i = this.brokenRelationships.length - 1; i >= 0; --i) {
      if (properties.includes(this.brokenRelationships[i].navigationProperty))
        this.brokenRelationships.splice(i, 1);
    }
  }

  public acceptOurs(properties?: string[]): void {
    applyResolution(this._rebase, this, "ours", properties);
  }

  public acceptTheirs(properties?: string[]): void {
    applyResolution(this._rebase, this, "theirs", properties);
  }

  public resolveUniqueConstraintViolation(violation: UniqueConstraintViolation, values: any[]): void {
    if (!this.uniqueConstraintViolations.includes(violation))
      InteractiveRebaseError.throwError("not-conflicting-property", "The UNIQUE constraint is not a violation for this conflict");
    if (!Array.isArray(values) || values.length === 0 || values.length !== violation.uniqueConstraintProperties.length || Array.from(values).some((value) => value === undefined))
      InteractiveRebaseError.throwError("invalid-constraint-values", "Supply a value (or null) for every property in the UNIQUE constraint");
    const classIndex = violation.uniqueConstraintProperties.indexOf("classFullName");
    if (classIndex >= 0 && (typeof values[classIndex] !== "string" || values[classIndex].toLowerCase() !== this.classFullName.toLowerCase()))
      InteractiveRebaseError.throwError("invalid-constraint-values", "The class of an instance cannot be changed");
    const idIndex = violation.uniqueConstraintProperties.indexOf("id");
    if (idIndex >= 0 && values[idIndex] !== this.id)
      InteractiveRebaseError.throwError("invalid-constraint-values", "The id of an instance cannot be changed");
    this._rebase.resolveConstraint(this, () => { violation.stagedValue = [...values]; });
  }

  public resolveBrokenRelationship(brokenRelationship: BrokenRelationship | string, value: Id64String): void {
    const relationship = typeof brokenRelationship === "string"
      ? this.brokenRelationships.find((candidate) => candidate.navigationProperty === brokenRelationship)
      : this.brokenRelationships.find((candidate) => candidate === brokenRelationship);
    if (relationship === undefined) {
      InteractiveRebaseError.throwError(
        "not-conflicting-property",
        `The navigation property ${typeof brokenRelationship === "string" ? brokenRelationship : brokenRelationship.navigationProperty} is not a broken relationship for this conflict`);
    }

    this._rebase.resolveConstraint(this, () => { relationship.stagedValue = value; });
  }
}

/** Implements {@link UniqueConstraintViolation}, deserializing {@link conflictingInstance} on access
 * rather than at record time - see [[RebaseConflictImpl.deserialize]] for why.
 */
class UniqueConstraintViolationImpl implements UniqueConstraintViolation {
  public readonly uniqueConstraintProperties: string[];
  public appliedValue?: any[];
  public stagedValue?: any[];
  private _compatibilityFix?: { property: string, value: any };
  /** @deprecated Use appliedValue instead. */
  public get appliedFix(): { property: string, value: any } | undefined { return this._compatibilityFix; }

  public setCompatibilityFix(fix: { property: string, value: any } | undefined): void {
    this._compatibilityFix = fix;
  }
  private _conflictingInstance: RebaseConflictProperties;

  public constructor(private readonly _rebase: InteractiveRebase, public readonly indexKey: string, uniqueConstraintProperties: string[], conflictingInstance: RebaseConflictProperties) {
    this.uniqueConstraintProperties = uniqueConstraintProperties;
    this._conflictingInstance = conflictingInstance;
  }

  public get conflictingInstance(): RebaseConflictProperties {
    return lookupClass(this._rebase, this._conflictingInstance.classFullName).deserialize({ row: this._conflictingInstance, iModel: this._rebase.iModel });
  }

  /** Updates the raw conflicting-instance row when this same constraint is re-violated (see
   * [[RebaseConflictImpl.upsertUniqueConstraintViolation]]).
   * @internal
   */
  public setRaw(conflictingInstance: RebaseConflictProperties): void {
    this._conflictingInstance = conflictingInstance;
  }
}
