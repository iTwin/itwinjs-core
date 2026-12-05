/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tools
 */

import { Id64, Id64Arg, Id64String } from "@itwin/core-bentley";
import { Point3d } from "@itwin/core-geometry";
import { LocateFilterStatus, LocateResponse } from "../ElementLocateManager";
import { HitDetail } from "../HitDetail";
import { IModelApp } from "../IModelApp";
import { IModelDisplayReference } from "../IModelDisplayReference";
import { NotifyMessageDetails, OutputMessagePriority } from "../NotificationManager";
import { SelectionSet } from "../SelectionSet";
import { Viewport } from "../Viewport";
import { _implementationProhibited } from "../common/internal/Symbols";
import { getAreaOrVolumeSelectionCandidates, SelectionCandidate } from "../internal/DragSelection";
import { ElementSetToolBase, ModifyElementSource } from "./ElementSetTool";
import { MultiIModelElementAgenda } from "./MultiIModelElementAgenda";
import { SelectionMethod } from "./SelectTool";
import { CoordinateLockOverrides, CoreTools } from "./Tool";

/** An element-set tool that can opt in to selecting elements through linked iModel references.
 * By default only the target view's primary iModel is used, preserving the unqualified Id path. Override
 * [[allowExternalIModels]] to opt in to linked references. Elements can be identified in other views when
 * their iModels are also displayed in the target view. Reference transforms are relative to their parent views.
 *
 * A selection set is associated with an iModel, not a display reference. Preselected linked elements are attributed to
 * the corresponding references in the target view. Subclasses are responsible for handling view changes and
 * references being unlinked from the view. [[PrimitiveTool.requireWriteableTarget]] checks only the primary iModel;
 * tools that edit linked iModels must also validate writeable targets.
 * @beta
 */
export abstract class MultiIModelElementSetTool extends ElementSetToolBase {
  /** @internal */
  protected override readonly [_implementationProhibited] = undefined;
  private _agenda?: MultiIModelElementAgenda;

  /** Whether to identify and process elements from linked iModels. Defaults to false. */
  protected get allowExternalIModels(): boolean { return false; }

  /** The tool's reference-qualified agenda. */
  protected override get agenda(): MultiIModelElementAgenda {
    if (!this._agenda) {
      if (!this.targetView)
        throw new Error("The tool must have a target viewport before creating its agenda.");

      this._agenda = new MultiIModelElementAgenda(this.targetView.iModel);
    }

    return this._agenda;
  }

  protected override get currentElementCount(): number { return this._agenda?.count ?? 0; }
  protected override clearAgenda(): void { this._agenda?.clear(); }

  protected override get isSelectionSetValid(): boolean {
    let count = 0;
    if (this.allowExternalIModels) {
      for (const iModel of this.iModels)
        count += iModel.selectionSet.elements.size;
    } else {
      count = this.iModel.selectionSet.elements.size;
    }

    return (count >= this.requiredElementCount);
  }

  /** When linked iModels are enabled, gather selection sets from the target view instead of the supplied set. */
  protected override async buildSelectionSetAgenda(ss: SelectionSet): Promise<boolean> {
    if (!this.allowExternalIModels)
      return super.buildSelectionSetAgenda(ss);

    let count = 0;
    const candidates = new Map<IModelDisplayReference | undefined, Id64Arg>();

    if (undefined !== this.targetView) {
      for (const ref of this.targetView.iModelRefs) {
        const selectionSet = ref.iModel.selectionSet;
        if (!selectionSet.isActive)
          continue;

        const ids = await this.getSelectionSetCandidates(selectionSet);
        count += Id64.sizeOf(ids);
        candidates.set(ref.iModel === this.iModel ? undefined : ref, ids);
      }
    }

    const agenda = this.agenda;
    if (count < this.requiredElementCount || !agenda.add(candidates)) {
      IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Info, CoreTools.translate("ElementSet.Error.NoSSElems")));
      return false;
    }

    agenda.setSource(ModifyElementSource.SelectionSet);
    await this.onAgendaModified();
    return true;
  }

  /** Query assembly members in the specified reference's iModel or the agenda's default iModel. */
  protected override async getGroupIds(id: Id64String, iModelRef?: IModelDisplayReference): Promise<Id64Arg> {
    return this.getElementGroupIds(iModelRef?.iModel ?? this.agenda.iModel, id);
  }

  /** The reference used for a located hit in the agenda.
   * Hits from the primary iModel default to no reference; override to retain an attachment reference.
   * Attachment reference transforms are relative to the attached view, not necessarily the target view.
   */
  protected getAgendaIModelRef(hit: HitDetail): IModelDisplayReference | undefined {
    if (hit.iModel === this.iModel)
      return undefined;

    return hit.feature.iModelRef;
  }

  protected override async getLocateCandidates(hit: HitDetail): Promise<Id64Arg> {
    return this.allowGroups ? this.getGroupIds(hit.sourceId, this.getAgendaIModelRef(hit)) : hit.sourceId;
  }

  protected override async buildLocateAgenda(hit: HitDetail): Promise<boolean> {
    const agenda = this.agenda;
    const ref = this.getAgendaIModelRef(hit);
    if (agenda.has(hit.sourceId, ref?.iModel ?? agenda.iModel)) {
      if (this.isControlDown && this.controlKeyInvertsSelection && agenda.remove(hit.sourceId, ref)) {
        await this.onAgendaModified();
        return true;
      }

      return false;
    }

    const candidates = await this.getLocateCandidates(hit);
    if (!agenda.add(candidates, ref))
      return false;

    agenda.setSource(ModifyElementSource.Selected);
    await this.onAgendaModified();
    return true;
  }

  public override async filterHit(hit: HitDetail, out?: LocateResponse): Promise<LocateFilterStatus> {
    if (!hit.isFromRegisteredIModel)
      return LocateFilterStatus.Reject;

    if (this.allowExternalIModels ? ![...this.iModels].includes(hit.iModel) : hit.iModel !== this.iModel)
      return LocateFilterStatus.Reject;

    if (this._agenda?.has(hit.sourceId, hit.iModel)) {
      const status = (this.isControlDown || !this.controlKeyInvertsSelection) ? LocateFilterStatus.Accept : LocateFilterStatus.Reject;
      if (out && status === LocateFilterStatus.Reject)
        out.explanation = CoreTools.translate("ElementSet.Error.AlreadySelected");

      return status;
    }

    return await this.isElementValidForOperation(hit, out) ? LocateFilterStatus.Accept : LocateFilterStatus.Reject;
  }

  protected override agendaHasHit(hit: HitDetail): boolean {
    return this.agenda.has(hit.sourceId, hit.iModel);
  }

  /** Obtain reference-qualified drag-selection candidates.
   * Override to apply reference-specific filtering. When linked support is disabled, [[ElementSetToolBase.getDragSelectCandidates]]
   * is used instead. References must be registered in their parent views and their iModels must be displayed
   * in both the viewport and the target view.
   */
  protected async getMultiIModelDragSelectCandidates(vp: Viewport, origin: Point3d, corner: Point3d, method: SelectionMethod, overlap: boolean): Promise<ReadonlyMap<IModelDisplayReference, Id64Arg>> {
    const filter = (elem: SelectionCandidate) => { return this.isElementIdValid(elem.id, ModifyElementSource.DragSelect); };
    return getAreaOrVolumeSelectionCandidates(vp, origin, corner, method, overlap, true, filter, IModelApp.locateManager.options.allowDecorations);
  }

  protected override async buildDragSelectAgenda(vp: Viewport, origin: Point3d, corner: Point3d, method: SelectionMethod, overlap: boolean): Promise<boolean> {
    if (vp.iModel !== this.agenda.iModel)
      return false;

    const agenda = this.agenda;
    let changed: boolean;
    if (this.allowExternalIModels) {
      const candidates = await this.getMultiIModelDragSelectCandidates(vp, origin, corner, method, overlap);
      const validCandidates = new Map<IModelDisplayReference | undefined, Set<Id64String>>();
      const viewRefs = new Set(vp.iModelRefs);
      const viewIModels = new Set(vp.iModelRefs.iModels);
      const targetIModels = new Set(this.iModels);
      for (const [ref, ids] of candidates) {
        if (!viewIModels.has(ref.iModel) || !targetIModels.has(ref.iModel) || (!viewRefs.has(ref) && ![...ref.parent].includes(ref)))
          continue;

        const agendaRef = ref.iModel === agenda.iModel ? undefined : ref;
        let validIds = validCandidates.get(agendaRef);
        if (!validIds)
          validCandidates.set(agendaRef, validIds = new Set());

        for (const id of Id64.iterable(ids))
          validIds.add(id);
      }

      changed = this.isControlDown && this.controlKeyInvertsSelection ? agenda.invert(validCandidates) : agenda.add(validCandidates);
    } else {
      const ids = await this.getDragSelectCandidates(vp, origin, corner, method, overlap);
      changed = this.isControlDown && this.controlKeyInvertsSelection ? agenda.invert(ids) : agenda.add(ids);
    }

    if (!changed)
      return false;

    if (agenda.getSource() === ModifyElementSource.Unknown)
      agenda.setSource(ModifyElementSource.DragSelect);

    await this.onAgendaModified();
    return true;
  }

  public override initLocateElements(enableLocate: boolean = true, enableSnap?: boolean, cursor?: string, coordLockOvr?: CoordinateLockOverrides): void {
    super.initLocateElements(enableLocate, enableSnap, cursor, coordLockOvr);
    IModelApp.locateManager.options.allowExternalIModels = this.allowExternalIModels;
  }

  public override isCompatibleViewport(vp: Viewport | undefined, isSelectedViewChange: boolean): boolean {
    const primary = this._agenda?.iModel ?? this.targetView?.iModel;
    if (isSelectedViewChange && primary && vp?.iModel !== primary)
      return false;

    return super.isCompatibleViewport(vp, isSelectedViewChange);
  }
}
