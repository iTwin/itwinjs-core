/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module IModelConnection
 */

import { assert, BeEvent, compareStrings, DbOpcode, GuidString, Id64Set, Id64String } from "@itwin/core-bentley";
import { Range3d } from "@itwin/core-geometry";
import {
  EditingScopeNotifications, ElementGeometryChange, ipcAppChannels, ModelGeometryChanges, ModelGeometryChangesProps, RemoveFunction,
} from "@itwin/core-common";
import { BriefcaseNotificationHandler } from "./BriefcaseTxns";
import { BriefcaseConnection } from "./BriefcaseConnection";
import { IpcApp } from "./IpcApp";
import { GeometryChangeEvent } from "./internal/GeometryChangeEvent";

class ModelChanges {
  public readonly elements = new Map<Id64String, ElementGeometryChange>();

  public constructor(public geometryGuid: GuidString, public readonly range: Range3d) { }

  public [Symbol.iterator]() {
    // Preserve ID order for readers without shifting the accumulated array on every edit.
    return Array.from(this.elements.values()).sort((a, b) => compareStrings(a.id, b.id))[Symbol.iterator]();
  }
}

/** Represents a period of time within an [interactive editing]($docs/learning/InteractiveEditing.md) session during which the
 * geometry of elements being displayed in one or more [[Viewport]]s is being modified. Outside of such a scope, whenever the
 * geometry within a [GeometricModel]($backend) changes new [[Tile]]s must be generated to reflect those changes in a viewport.
 * Regenerating entire tiles each time individual elements change can be time-consuming, which may introduce an unacceptable delay
 * between making a modification and seeing its result on the screen.
 *
 * Within the context of a graphical editing scope, no new tiles are generated. Instead, the geometry for any deleted or modified elements
 * is hidden in the tile graphics, and additional temporary graphics are displayed for any newly-inserted or modified elements. Only when the
 * scope exits are new tiles produced.
 *
 * The application decides when to enter and exit a graphical editing scope. A single interactive editing session may involve any number of
 * editing scopes. Typically, applications will enter a new editing scope (after first exiting a previous scope, if one exists):
 *  - When switching from a non-graphical workflow to one that involves editing geometry; or
 *  - When changing which geometric model is being edited; or
 *  - After performing an operation that creates or modifies a "large" number (perhaps hundreds?) of elements.
 *
 * An application should typically exit any graphical editing scope before:
 *  - Pulling changesets; or
 *  - Switching from a graphical editing workflow to some non-graphical workflow.
 *
 * Graphical editing scopes are only supported for [[BriefcaseConnection]]s opened in read-write mode that contain version 1.0.11 or newer of the BisCore schema.
 * @see [[BriefcaseConnection.enterEditingScope]] to create a scope for a briefcase.
 * @see [[BriefcaseConnection.editingScope]] to obtain a briefcase's current scope.
 * @see [[exit]] to terminate a scope.
 * @public
 */
export class GraphicalEditingScope extends BriefcaseNotificationHandler implements EditingScopeNotifications {
  public get briefcaseChannelName() { return ipcAppChannels.editingScope; }

  /** Maps model Id to accumulated changes to geometric elements within the associated model. */
  private readonly _geometryChanges = new Map<Id64String, ModelChanges>();
  private _disposed = false;
  private _cleanup?: RemoveFunction;
  private _dynamicGraphicsAbsolutePositionThreshold = 10_000;

  /** The connection to the iModel being edited. */
  public readonly iModel: BriefcaseConnection;

  /** The world-space coordinate magnitude, in meters, below which graphics produced for elements modified during this
   * scope encode their vertex positions as absolute float32 coordinates.
   *
   * Encoding absolute positions is more performant, but loses precision for coordinates of large magnitude. When an element's
   * graphics are centered at or beyond this threshold from the coordinate system origin (for example, when a project is
   * georeferenced far from the origin) the graphics instead use per-element `rtcCenter` centering, which preserves precision
   * (avoiding artifacts like jagged curves) at a small performance cost.
   *
   * Increase this value to favor performance (`Number.POSITIVE_INFINITY` always uses absolute positions). Decrease it (down to
   * zero, which always uses `rtcCenter` centering) to favor precision. Negative values are clamped to zero; non-finite values
   * other than `Number.POSITIVE_INFINITY` are ignored.
   *
   * This value is read once per model, when the first element in that model is modified during the scope. Set it before making
   * edits to ensure it takes effect; changes made afterward do not apply to a model until the scope is exited and re-entered.
   *
   * Defaults to 10000 (10 kilometers).
   * @beta
   */
  public get dynamicGraphicsAbsolutePositionThreshold(): number {
    return this._dynamicGraphicsAbsolutePositionThreshold;
  }
  public set dynamicGraphicsAbsolutePositionThreshold(value: number) {
    if (Number.isFinite(value) || value === Number.POSITIVE_INFINITY)
      this._dynamicGraphicsAbsolutePositionThreshold = Math.max(value, 0);
  }

  /** Event raised when a new scope is created for any [[BriefcaseConnection]].
   * @see [[onExiting]] and [[onExited]] for complementary events.
   */
  public static readonly onEnter = new BeEvent<(scope: GraphicalEditingScope) => void>();

  /** Event raised when this scope is about to exit.
   * @see [[onEnter]] for the complementary event.
   * @see [[onExited]] for an event raised after the scope exits.
   */
  public readonly onExiting = new BeEvent<(scope: GraphicalEditingScope) => void>();

  /** Event raised when this scope has exited.
   * @see [[onEnter]] for the complementary event.
   * @see [[onExiting]] for an event raised just before the scope is exited.
   */
  public readonly onExited = new BeEvent<(scope: GraphicalEditingScope) => void>();

  /** Event raised after geometric changes are written to the iModel. */
  public readonly onGeometryChanges = new BeEvent<(changes: Iterable<ModelGeometryChanges>, scope: GraphicalEditingScope) => void>();

  /** Don't call this directly - use BriefcaseConnection.enterEditingScope.
   * @internal
   */
  public static async enter(imodel: BriefcaseConnection): Promise<GraphicalEditingScope> {
    if (imodel.editingScope)
      throw new Error("Cannot create an editing scope for an iModel that already has one");

    // Register the scope synchronously, in case enter() is called again for same iModel while awaiting asynchronous initialization.
    const scope = new GraphicalEditingScope(imodel);
    try {
      const scopeStarted = await IpcApp.appFunctionIpc.toggleGraphicalEditingScope(imodel.key, true);
      assert(scopeStarted); // If it didn't, the backend threw an error.
    } catch (e) {
      scope[Symbol.dispose]();
      throw e;
    }

    this.onEnter.raiseEvent(scope);

    return scope;
  }

  /** Exits this editing scope. The associated [[BriefcaseConnection]]'s `editingScope` will be reset to `undefined`.
   * If the backend fails to stop tracking changes, the scope stays attached and exit can be retried.
   * Retrying completes the exit rather than resuming editing. It raises [[onExiting]] again without undoing earlier listener effects.
   * @throws Error if the scope could not be exited, e.g., if it has already been exited.
   * @see [[BriefcaseConnection.enterEditingScope]] to enter an editing scope.
   */
  public async exit(): Promise<void> {
    if (this._disposed || this.iModel.editingScope !== this)
      throw new Error("Cannot exit editing scope after it is disconnected from the iModel");

    this._disposed = true;
    try {
      this.onExiting.raiseEvent(this);
    } finally {
      await this.stopTracking();
      try {
        this.onExited.raiseEvent(this);
      } finally {
        this[Symbol.dispose]();
      }
    }
  }

  private async stopTracking(): Promise<void> {
    try {
      const tracking = await IpcApp.appFunctionIpc.toggleGraphicalEditingScope(this.iModel.key, false);
      assert(!tracking);
    } catch (error) {
      if (this._cleanup)
        this._disposed = false;

      throw error;
    }
  }

  /** Obtain all geometric changes to elements within the specified model accumulated within this scope. */
  public getGeometryChangesForModel(modelId: Id64String): Iterable<ElementGeometryChange> | undefined {
    return this._geometryChanges.get(modelId);
  }

  /** Obtain all geometric changes to models accumulated within this scope. */
  public getGeometryChanges(): Iterable<ModelGeometryChanges> {
    return { [Symbol.iterator]: () => this.geometryChangeIterator() };
  }

  /** @internal */
  public get isDisposed() {
    return this._disposed;
  }

  private * geometryChangeIterator(): Iterator<ModelGeometryChanges> {
    for (const [key, value] of this._geometryChanges) {
      yield {
        id: key,
        geometryGuid: value.geometryGuid,
        range: value.range,
        elements: value,
      };
    }
  }

  private constructor(iModel: BriefcaseConnection) {
    super(iModel.key);
    this.iModel = iModel;
    this._cleanup = this.registerImpl();
  }

  private [Symbol.dispose](): void {
    this._disposed = true;

    this.onExiting.clear();
    this.onGeometryChanges.clear();
    this.onExited.clear();

    this._geometryChanges.clear();

    if (this._cleanup) {
      this._cleanup();
      this._cleanup = undefined;
    }
  }

  /** @deprecated in 5.0 - might be removed in next major version. Use [Symbol.dispose] instead. */
  public dispose() {
    this[Symbol.dispose]();
  }

  /** @internal */
  public notifyGeometryChanged(props: ModelGeometryChangesProps[]) {
    const changes = new GeometryChangeEvent(props);
    let deletedIds: Id64Set | undefined;

    for (const modelChanges of changes) {
      let list: ModelChanges | undefined;
      for (const elementChange of modelChanges.elements) {
        // Update the model once, and only if it has at least one element change.
        if (!list) {
          list = this._geometryChanges.get(modelChanges.id);
          if (list) {
            list.geometryGuid = modelChanges.geometryGuid;
            modelChanges.range.clone(list.range);
          } else {
            list = new ModelChanges(modelChanges.geometryGuid, modelChanges.range);
            this._geometryChanges.set(modelChanges.id, list);
          }
        }

        list.elements.set(elementChange.id, elementChange);
        if (DbOpcode.Delete === elementChange.type) {
          if (undefined === deletedIds)
            deletedIds = new Set<Id64String>();
          deletedIds.add(elementChange.id);
        }
      }
    }

    if (deletedIds) {
      this.iModel.selectionSet.remove(deletedIds);
      this.iModel.hilited.remove({ elements: deletedIds });
    }

    this.onGeometryChanges.raiseEvent(changes, this);
  }
}
