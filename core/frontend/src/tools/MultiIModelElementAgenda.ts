/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tools
 */

import { assert, CompressedId64Set, Id64, Id64Arg, Id64Array, Id64String, OrderedId64Array } from "@itwin/core-bentley";
import { Transform } from "@itwin/core-geometry";
import { IModelConnection } from "../IModelConnection";
import { IModelDisplayReference } from "../IModelDisplayReference";
import { GroupMark, ModifyElementSource } from "./ElementSetTool";

/** An element in a [[MultiIModelElementAgenda]] and its optional display reference.
 * @beta
 */
export interface MultiIModelElementAgendaEntry {
  readonly elementId: Id64String;
  /** The iModel to which the element belongs. */
  readonly iModel: IModelConnection;
  /** The supplied display reference, or undefined for an unqualified entry. */
  readonly iModelRef?: IModelDisplayReference;
}

/** Element Ids and their source-to-primary transform for one iModel connection.
 * @beta
 */
export interface MultiIModelTransformedElementSet {
  /** Element Ids to query against the iModel. */
  readonly elementIds: Set<Id64String>;
  /** Transform from the iModel's coordinates to the first retained reference's parent view coordinates.
   * Undefined means identity when no reference was retained. If present, the transform is shared with the
   * reference and must not be modified.
   */
  readonly transformToParent?: Transform;
}

/** An ordered collection of elements displayed through one or more [[IModelDisplayReference]]s.
 * Each call to [[add]] or [[invert]] adds at most one operation group, even when it supplies multiple references.
 * Groups preserve the order of identification independently of the references through which elements are displayed.
 * Entries are unique by [[IModelConnection]] and element Id, not by display reference. The same Id can occur
 * in different connections, but adding it through another reference to the same connection does not add a
 * second entry. Each entry's reference, if supplied, is retained for transform information.
 *
 * The [[elements]] array contains Ids in operation order, without per-element wrapper objects. Unqualified Ids
 * belong to [[iModel]], and per-entry reference attribution is allocated only when references are added.
 * Use [[getEntries]] or [[getEntry]] for linked-aware operations, or [[getElementIds]] for connection-specific Ids.
 * @see [[ElementAgenda]] for the original single-iModel agenda.
 * @beta
 */
export class MultiIModelElementAgenda {
  /** Element Ids in operation order. The same Id can occur in different iModel connections.
   * Do not modify directly; use the agenda's mutation methods to preserve group marks and reference attribution.
   */
  public readonly elements: Id64Array = [];
  private _iModelRefs?: Array<IModelDisplayReference | undefined>;
  private readonly _groupMarks: GroupMark[] = [];
  private readonly _ids = new Map<IModelConnection, Set<Id64String>>();

  /** Whether adding and removing entries updates their iModels' hilite sets. Defaults to true.
   * Elements in an active selection set are left unchanged.
   */
  public manageHiliteState = true;

  /** Construct an agenda whose unqualified Ids belong to `iModel`.
   * The connection is fixed for the lifetime of the agenda.
   */
  public constructor(public readonly iModel: IModelConnection) { }

  /** The start and source of each operation group. Modify sources using [[setSource]]. */
  public get groupMarks(): ReadonlyArray<Readonly<GroupMark>> { return this._groupMarks; }
  /** The number of entries. */
  public get length(): number { return this.elements.length; }
  /** The number of entries in the agenda. */
  public get count(): number { return this.length; }
  /** Whether the agenda contains no entries. */
  public get isEmpty(): boolean { return this.length === 0; }
  /** The iModels for which the agenda contains entries. */
  public get iModels(): Iterable<IModelConnection> { return this._ids.keys(); }

  private createEntry(index: number): MultiIModelElementAgendaEntry {
    const iModelRef = this._iModelRefs?.[index];
    return { elementId: this.elements[index], iModel: iModelRef?.iModel ?? this.iModel, iModelRef };
  }

  /** Obtain an entry at an index in [[elements]], allocating the entry object on demand.
   * @throws RangeError if the index is not an integer within the array bounds.
   */
  public getEntry(index: number): MultiIModelElementAgendaEntry {
    if (!Number.isInteger(index) || index < 0 || index >= this.length)
      throw new RangeError("Agenda entry index must be an integer within the elements array bounds.");

    return this.createEntry(index);
  }

  /** Obtain qualified entries in the same order as [[elements]].
   * Allocates a new array and entry objects on each call.
   */
  public getEntries(): MultiIModelElementAgendaEntry[] {
    return this.elements.map((_id, index) => this.createEntry(index));
  }

  /** Iterate the Ids belonging to an iModel connection in agenda order.
   * Omitting the connection returns the Ids belonging to [[iModel]].
   */
  public *getElementIds(iModel = this.iModel): Iterable<Id64String> {
    const ids = this._ids.get(iModel);
    if (ids)
      yield* ids;
  }

  /** Obtain the transform of the first retained reference for `iModel`.
   * Returns undefined if no reference was retained or if the iModel has no entries.
   * The returned transform is shared with the reference and must not be modified.
   */
  public getTransformToParent(iModel = this.iModel): Transform | undefined {
    return this._iModelRefs?.find((ref) => ref?.iModel === iModel)?.linearTransformToParent;
  }

  /** Group entries by iModel connection for backend queries, using the first retained reference's transform.
   * If no reference was retained, the transform is undefined (identity). The returned Id sets are snapshots; transforms are shared.
   */
  public getOperationSets(): Map<IModelConnection, MultiIModelTransformedElementSet> {
    const sets = new Map<IModelConnection, MultiIModelTransformedElementSet>();
    for (const [iModel, ids] of this._ids) {
      const transformToParent = this.getTransformToParent(iModel);
      assert(iModel === this.iModel || undefined !== transformToParent);

      sets.set(iModel, {
        elementIds: new Set(ids),
        transformToParent,
      });
    }

    return sets;
  }

  /** Whether this agenda contains the specified Id in the specified (or default) iModel connection. */
  public has(id: Id64String, iModel = this.iModel): boolean {
    return this._ids.get(iModel)?.has(id) ?? false;
  }

  /** Whether this agenda contains the specified Id in the specified (or default) iModel connection. */
  public find(id: Id64String, iModel = this.iModel): boolean {
    return this.has(id, iModel);
  }

  /** Obtain the source of the last operation group, or Unknown if empty. */
  public getSource(): ModifyElementSource {
    return this._groupMarks[this._groupMarks.length - 1]?.source ?? ModifyElementSource.Unknown;
  }

  /** Set the source of the last operation group, if any. */
  public setSource(source: ModifyElementSource): void {
    const mark = this._groupMarks[this._groupMarks.length - 1];
    if (mark)
      mark.source = source;
  }

  /** Obtain the ordered Ids for the specified (or default) iModel connection. */
  public orderIds(iModel = this.iModel): OrderedId64Array {
    const ids = new OrderedId64Array();
    for (const id of this.getElementIds(iModel))
      ids.insert(id);

    return ids;
  }

  /** Obtain the compressed Ids for the specified (or default) iModel connection. */
  public compressIds(iModel = this.iModel): CompressedId64Set {
    return CompressedId64Set.sortAndCompress(this.getElementIds(iModel));
  }

  private append(id: Id64String, iModelRef?: IModelDisplayReference): void {
    const iModel = iModelRef?.iModel ?? this.iModel;
    let ids = this._ids.get(iModel);
    if (!ids)
      this._ids.set(iModel, ids = new Set());

    if (ids.has(id))
      return;

    ids.add(id);
    if (iModelRef && !this._iModelRefs)
      this._iModelRefs = new Array<IModelDisplayReference | undefined>(this.length);

    this._iModelRefs?.push(iModelRef);
    this.elements.push(id);
  }

  private finishGroup(start: number): boolean {
    if (start === this.length)
      return false;

    this._groupMarks.push({ start, source: ModifyElementSource.Unknown });
    this.setEntriesHiliteState(true, start, this.length);
    return true;
  }

  /** Add Ids belonging to the specified reference or default iModel as a single operation group. */
  public add(arg: Id64Arg, iModelRef?: IModelDisplayReference): boolean;
  /** Add Ids from multiple references as a single operation group. An undefined key identifies the default iModel. */
  public add(arg: ReadonlyMap<IModelDisplayReference | undefined, Id64Arg>): boolean;
  public add(arg: Id64Arg | ReadonlyMap<IModelDisplayReference | undefined, Id64Arg>, iModelRef?: IModelDisplayReference): boolean {
    const start = this.length;
    if (typeof arg !== "string" && "get" in arg) {
      for (const [ref, ids] of arg)
        for (const id of Id64.iterable(ids))
          this.append(id, ref);
    } else {
      for (const id of Id64.iterable(arg))
        this.append(id, iModelRef);
    }

    return this.finishGroup(start);
  }

  private setEntriesHiliteState(on: boolean, start: number, end: number): void {
    if (!this.manageHiliteState)
      return;

    if (this._ids.size === 1) {
      const iModel = this._ids.keys().next().value;
      assert(undefined !== iModel);
      const elements: Id64Array = [];
      const selected = iModel.selectionSet.elements;
      for (let i = start; i < end; ++i) {
        const id = this.elements[i];
        if (!selected.has(id))
          elements.push(id);
      }

      if (elements.length > 0)
        iModel.hilited[on ? "add" : "remove"]({ elements });

      return;
    }

    const byIModel = new Map<IModelConnection, Set<Id64String>>();
    for (let i = start; i < end; ++i) {
      const id = this.elements[i];
      const iModel = this._iModelRefs?.[i]?.iModel ?? this.iModel;
      if (iModel.selectionSet.elements.has(id))
        continue;

      let ids = byIModel.get(iModel);
      if (!ids)
        byIModel.set(iModel, ids = new Set());

      ids.add(id);
    }

    for (const [iModel, elements] of byIModel)
      iModel.hilited[on ? "add" : "remove"]({ elements });
  }

  private erase(start: number, end: number): void {
    this.setEntriesHiliteState(false, start, end);

    if (start === 0 && end === this.length) {
      this._ids.clear();
      this.elements.length = 0;
      this._iModelRefs = undefined;
      return;
    }

    for (let i = start; i < end; ++i) {
      const iModel = this._iModelRefs?.[i]?.iModel ?? this.iModel;
      const ids = this._ids.get(iModel);
      assert(undefined !== ids);
      ids.delete(this.elements[i]);
      if (ids.size === 0)
        this._ids.delete(iModel);
    }

    this.elements.splice(start, end - start);
    this._iModelRefs?.splice(start, end - start);
    if (this._iModelRefs && !this._iModelRefs.some((ref) => undefined !== ref))
      this._iModelRefs = undefined;
  }

  /** Empty the agenda and clear its hilite state, except for elements in selection sets. */
  public clear(): void {
    this.erase(0, this.length);
    this._groupMarks.length = 0;
  }

  /** Remove the most recently added operation group, across all of its references. */
  public popGroup(): void {
    const mark = this._groupMarks.pop();
    if (mark)
      this.erase(mark.start, this.length);
  }

  private removeOne(id: Id64String, iModel: IModelConnection): boolean {
    if (!this.has(id, iModel))
      return false;

    const index = this.elements.findIndex((entry, i) => entry === id && (this._iModelRefs?.[i]?.iModel ?? this.iModel) === iModel);
    let group = this._groupMarks.length - 1;
    while (this._groupMarks[group].start > index)
      --group;

    const mark = this._groupMarks[group];
    const groupEnd = this._groupMarks[group + 1]?.start ?? this.length;
    const single = mark.source === ModifyElementSource.DragSelect;
    const start = single ? index : mark.start;
    const end = single ? index + 1 : groupEnd;
    this.erase(start, end);
    for (let i = group + 1; i < this._groupMarks.length; ++i)
      this._groupMarks[i].start -= end - start;

    if (!single || groupEnd === mark.start + 1)
      this._groupMarks.splice(group, 1);

    return true;
  }

  /** Remove matching entries by Id and iModel connection, regardless of which reference was retained.
   * Removing a drag-selected entry removes only that entry; otherwise it removes its entire operation group,
   * including entries from other references.
   */
  public remove(arg: Id64Arg, iModel: IModelConnection): boolean;
  /** Remove matching entries using a reference to their iModel, or the default iModel if omitted.
   * Removal uses the same group semantics as the connection overload.
   */
  public remove(arg: Id64Arg, iModelRef?: IModelDisplayReference): boolean;
  /** Remove matching entries from multiple references. An undefined key identifies the default iModel. */
  public remove(arg: ReadonlyMap<IModelDisplayReference | undefined, Id64Arg>): boolean;
  public remove(arg: Id64Arg | ReadonlyMap<IModelDisplayReference | undefined, Id64Arg>, iModelOrRef?: IModelConnection | IModelDisplayReference): boolean {
    let changed = false;
    if (typeof arg !== "string" && "get" in arg) {
      for (const [ref, ids] of arg)
        for (const id of Id64.iterable(ids))
          changed = this.removeOne(id, ref?.iModel ?? this.iModel) || changed;
    } else {
      const iModel = iModelOrRef instanceof IModelConnection ? iModelOrRef : iModelOrRef?.iModel ?? this.iModel;
      for (const id of Id64.iterable(arg))
        changed = this.removeOne(id, iModel) || changed;
    }

    return changed;
  }

  /** Toggle Ids in the specified reference's iModel or default iModel, regardless of which reference was retained.
   * Removals use [[remove]]'s group semantics; all additions form one new operation group.
   */
  public invert(arg: Id64Arg, iModelRef?: IModelDisplayReference): boolean;
  /** Toggle Ids from multiple references. An undefined key identifies the default iModel. */
  public invert(arg: ReadonlyMap<IModelDisplayReference | undefined, Id64Arg>): boolean;
  public invert(arg: Id64Arg | ReadonlyMap<IModelDisplayReference | undefined, Id64Arg>, iModelRef?: IModelDisplayReference): boolean {
    const adds = new Map<IModelDisplayReference | undefined, Set<Id64String>>();
    const removes = new Map<IModelDisplayReference | undefined, Set<Id64String>>();
    const partition = (ids: Id64Arg, ref?: IModelDisplayReference) => {
      for (const id of Id64.iterable(ids)) {
        const target = this.has(id, ref?.iModel ?? this.iModel) ? removes : adds;
        let entries = target.get(ref);
        if (!entries)
          target.set(ref, entries = new Set());

        entries.add(id);
      }
    };

    if (typeof arg !== "string" && "get" in arg) {
      for (const [ref, ids] of arg)
        partition(ids, ref);
    } else {
      partition(arg, iModelRef);
    }

    const removed = this.remove(removes);
    return this.add(adds) || removed;
  }
}
