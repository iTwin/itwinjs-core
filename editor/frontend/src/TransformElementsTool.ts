/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

/** @packageDocumentation
 * @module Editing
 */

import { BentleyError, Id64, Id64Arg, Id64String, IModelStatus } from "@itwin/core-bentley";
import { GeometricElementProps, isPlacement2dProps, PersistentGraphicsRequestProps, Placement, Placement2d, Placement3d } from "@itwin/core-common";
import { AccuDrawHintBuilder, BeButtonEvent, DynamicsContext, ElementSetTool, GraphicBranch, IModelApp, IModelConnection, IpcApp, ModifyElementSource, MultiIModelElementSetTool, NotifyMessageDetails, OutputMessagePriority, readElementGraphics, RenderGraphic, RenderGraphicOwner, Viewport } from "@itwin/core-frontend";
import { Transform } from "@itwin/core-geometry";
import { editorBuiltInCmdIds } from "@itwin/editor-common";
import { EditTools } from "./EditTool";
import { basicManipulationIpc } from "./EditToolIpc";

/** Geometric element id, placement, and RenderGraphic managed by [[TransformGraphicsProvider]].
 * @beta
 */
export interface TransformGraphicsData {
  /** Element id graphics were requested from */
  id: Id64String;
  /** Placement transform applied to graphics */
  placement: Placement;
  /** The graphic representation of the element */
  graphic: RenderGraphicOwner;
  /** Optional model id generated graphics will be associated to */
  modelId?: Id64String;
}

/** A class for creating and managing RenderGraphics representing geometric elements for the purpose of interactive tool dynamics.
 * @beta
 */
export class TransformGraphicsProvider {
  public readonly iModel: IModelConnection;
  public readonly data: TransformGraphicsData[];
  public readonly pending: Map<Id64String, string>;
  public readonly prefix: string;
  /** Chord tolerance to use to stroke the element's geometry in meters. */
  public chordTolerance = 0.01;

  constructor(iModel: IModelConnection, prefix: string) {
    this.iModel = iModel;
    this.prefix = prefix;
    this.data = new Array<TransformGraphicsData>();
    this.pending = new Map<Id64String, string>();
  }

  private _generation = 0;
  private getRequestId(id: Id64String): string { return `${this.prefix}-${this._generation}-${id}`; }
  private getToleranceLog10(): number { return Math.floor(Math.log10(this.chordTolerance)); }

  private async createRequest(id: Id64String, element: GeometricElementProps, generation: number): Promise<TransformGraphicsData | undefined> {
    const placementProps = element.placement;
    if (undefined === placementProps)
      return;

    const placement = isPlacement2dProps(placementProps) ? Placement2d.fromJSON(placementProps) : Placement3d.fromJSON(placementProps);
    if (!placement.isValid)
      return; // Ignore assembly parents w/o geometry, etc...

    const requestProps: PersistentGraphicsRequestProps = {
      id: this.getRequestId(id),
      elementId: id,
      toleranceLog10: this.getToleranceLog10(),
    };

    this.pending.set(id, requestProps.id); // keep track of requests so they can be cancelled...

    const graphicData = await IModelApp.tileAdmin.requestElementGraphics(this.iModel, requestProps);
    if (!graphicData || generation !== this._generation)
      return;

    const modelId = element.model;
    const graphic = await readElementGraphics(graphicData, this.iModel, modelId, placement.is3d, { noFlash: true, noHilite: true });
    if (undefined === graphic)
      return;

    if (generation !== this._generation) {
      graphic[Symbol.dispose]();
      return;
    }

    return { id, placement, graphic: IModelApp.renderSystem.createGraphicOwner(graphic), modelId };
  }

  private disposeOfGraphics(): void {
    this.data.forEach((data) => {
      data.graphic.disposeGraphic();
    });

    this.data.length = 0;
  }

  private async cancelPendingRequests(): Promise<void> {
    if (0 === this.pending.size)
      return;

    const requests = Array.from(this.pending.values());
    this.pending.clear();

    return IpcApp.appFunctionIpc.cancelElementGraphicsRequests(this.iModel.key, requests);
  }

  /** Call to request a RenderGraphic for the supplied element id.
 * @see [[cleanupGraphics]] Must be called when the tool exits.
 */
  public async createSingleGraphic(id: Id64String): Promise<boolean> {
    const generation = this._generation;
    try {
      const [element] = await this.iModel.elements.getProps(id);
      return element && generation === this._generation ? this.loadGraphic(id, element as GeometricElementProps, generation) : false;
    } catch {
      return false;
    }
  }

  private async loadGraphic(id: Id64String, element: GeometricElementProps, generation: number): Promise<boolean> {
    try {
      const info = await this.createRequest(id, element, generation);
      if (!info)
        return false;

      if (generation !== this._generation) {
        info.graphic.disposeGraphic();
        return false;
      }

      this.data.push(info);
      return true;
    } catch {
      return false;
    } finally {
      if (generation === this._generation)
        this.pending.delete(id);
    }
  }

  private async loadGroup(ids: Id64String[], generation: number): Promise<void> {
    try {
      const elements = await this.iModel.elements.getProps(ids);
      if (generation !== this._generation)
        return;

      // Missing elements are omitted from a multi-ID response. Match by ID, not array position.
      for (const element of elements)
        void this.loadGraphic(element.id, element as GeometricElementProps, generation);
    } catch {
      if (generation === this._generation)
        for (const id of ids)
          void this.createSingleGraphic(id);
    }
  }

  /** Call to request RenderGraphics for the supplied element ids. Does not wait for results as
   * generating graphics for a large number of elements can take time. Instead an array of [[RenderGraphicOwner]]
   * is populated as requests are resolved and the current dynamics frame displays what is available.
   * @see [[cleanupGraphics]] Must be called when the tool exits.
   */
  public createGraphics(elements: Id64Arg): void {
    const ids = Array.from(Id64.iterable(elements));
    // Start the first preview independently of the larger property responses.
    if (ids.length)
      void this.createSingleGraphic(ids[0]);

    const groupSize = 32;
    for (let i = 1; i < ids.length; i += groupSize)
      void this.loadGroup(ids.slice(i, i + groupSize), this._generation);
  }

  /** Call to dispose of [[RenderGraphic]] held by [[RenderGraphicOwner]] and cancel requests that are still pending.
   * @note Must be called when the tool exits to avoid leaks of graphics memory or other webgl resources.
   */
  public async cleanupGraphics(): Promise<void> {
    ++this._generation;
    this.disposeOfGraphics();
    await this.cancelPendingRequests();
  }

  private isOverlayModel(vp: Viewport, modelId?: Id64String): boolean {
    return undefined !== modelId && vp.view.is3d()
      && !!vp.view.displayStyle.settings.getPlanProjectionSettings(modelId)?.overlay && Id64.isValidId64(modelId);
  }

  public addSingleGraphic(graphic: RenderGraphic, transform: Transform, context: DynamicsContext): void {
    const branch = new GraphicBranch(false);
    branch.add(graphic);

    const branchGraphic = context.createBranch(branch, transform);
    context.addGraphic(branchGraphic);
  }

  public addSingleOverlayGraphic(graphic: RenderGraphic, transform: Transform, context: DynamicsContext): void {
    const branch = new GraphicBranch(false);
    branch.add(graphic);

    const branchGraphic = context.createBranch(branch, transform);
    context.addOverlay(branchGraphic);
  }

  public addSingleGraphicData(data: TransformGraphicsData, transform: Transform, context: DynamicsContext): void {
    const isOverlay = this.isOverlayModel(context.viewport, data.modelId);

    if (isOverlay)
      this.addSingleOverlayGraphic(data.graphic, transform, context);
    else
      this.addSingleGraphic(data.graphic, transform, context);
  }

  public addGraphics(transform: Transform, context: DynamicsContext): void {
    if (0 === this.data.length)
      return;

    const view = context.viewport.view;
    const checkOverlays = view.is3d() && view.displayStyle.settings.planProjectionSettings.size > 0;
    let branch: GraphicBranch | undefined;
    let overlayBranch: GraphicBranch | undefined;
    let previousModel: Id64String | undefined;
    let overlay = false;
    for (const { modelId, graphic } of this.data) {
      // Settings can change between frames, but consecutive elements often share a model.
      if (checkOverlays && modelId !== previousModel) {
        previousModel = modelId;
        overlay = this.isOverlayModel(context.viewport, modelId);
      }

      if (overlay)
        (overlayBranch ??= new GraphicBranch(false)).add(graphic);
      else
        (branch ??= new GraphicBranch(false)).add(graphic);
    }

    if (overlayBranch)
      context.addOverlay(context.createBranch(overlayBranch, transform));
    if (branch)
      context.addGraphic(context.createBranch(branch, transform));
  }
}

// Only the built-in agenda path can assume exclusive ownership of these previews.
class AgendaGraphicsProvider extends TransformGraphicsProvider {
  private readonly _removeListeners: Array<() => void> = [];
  private _expected?: number;
  private _tolerance?: number;
  private _revision = 0;

  public constructor(iModel: IModelConnection, prefix: string) {
    super(iModel, prefix);
    if (iModel.isBriefcaseConnection()) {
      // A change to a shared geometry part can affect elements not listed in the notification.
      const invalidate = () => { this._expected = undefined; };
      const txns = iModel.txns;
      this._removeListeners.push(
        txns.onCommit.addListener(invalidate), txns.onChangesApplied.addListener(invalidate), txns.onChangesDiscarded.addListener(invalidate),
        txns.onElementsChanged.addListener(invalidate), txns.onModelsChanged.addListener(invalidate), txns.onModelGeometryChanged.addListener(invalidate),
      );
    }
  }

  public override async cleanupGraphics(): Promise<void> {
    ++this._revision;
    for (const remove of this._removeListeners)
      remove();
    this._removeListeners.length = 0;
    await super.cleanupGraphics();
  }

  public async update(ids: Id64String[]): Promise<void> {
    const revision = ++this._revision;
    let missing = ids;
    const canReuse = () => this._removeListeners.length && this.iModel.isOpen && this._expected !== undefined && this._tolerance === this.chordTolerance;
    if (canReuse()) {
      const wanted = new Set(ids);
      // Keep owners out of cleanup while it fences late replies, including outstanding property reads.
      const incomplete = this._expected !== this.data.length;
      const completed = incomplete ? this.data.splice(0) : this.data;
      const cancellation = incomplete ? super.cleanupGraphics() : undefined;
      let retained = 0;
      for (const entry of completed) {
        if (wanted.delete(entry.id))
          this.data[retained++] = entry;
        else
          entry.graphic.disposeGraphic();
      }
      this.data.length = retained;
      if (cancellation) {
        await cancellation;
        if (revision !== this._revision)
          return;
      }
      missing = [...wanted];
    }

    // A transaction or tolerance change during cancellation also invalidates retained owners.
    if (revision > 1 && !canReuse()) {
      missing = ids;
      await super.cleanupGraphics();
      if (revision !== this._revision)
        return;
    }

    this._expected = ids.length;
    this._tolerance = this.chordTolerance;
    if (ids.length === 1 && missing.length)
      await this.createSingleGraphic(ids[0]);
    else if (missing.length)
      this.createGraphics(missing);
  }
}

/** Edit tool base class for applying a transform to element placements.
 * Example of a tool that would translate elements:
 * ```ts
 * class SampleMoveElementsTool extends TransformElementsTool {
 *   public static override toolId = "SampleMoveElements";
 *   public static override iconSpec = "icon-move";
 *   protected calculateTransform(ev: BeButtonEvent): Transform | undefined {
 *     return (this.anchorPoint ? Transform.createTranslation(ev.point.minus(this.anchorPoint)) : undefined);
 *   }
 *   public async onRestartTool(): Promise<void> {
 *     const tool = new SampleMoveElementsTool();
 *     if (!await tool.run()) return this.exitTool();
 *   }
 * }
 * ```
 * @beta
 * @deprecated Use [[TransformElementsToolBase]] instead.
 */
// eslint-disable-next-line @typescript-eslint/no-deprecated
export abstract class TransformElementsTool extends ElementSetTool {
  protected override get allowSelectionSet(): boolean { return true; }
  protected override get allowGroups(): boolean { return true; }
  protected override get allowDragSelect(): boolean { return true; }
  protected override get controlKeyContinuesSelection(): boolean { return true; }
  protected override get wantAccuSnap(): boolean { return true; }
  protected override get wantDynamics(): boolean { return true; }
  protected get wantMakeCopy(): boolean { return false; }
  protected get wantRepeatOperation(): boolean { return this.wantMakeCopy && !this.agenda.isEmpty; }
  protected _graphicsProvider?: TransformGraphicsProvider;
  protected _startedCmd?: string;

  protected abstract calculateTransform(ev: BeButtonEvent): Transform | undefined;

  protected async createAgendaGraphics(changed: boolean): Promise<void> {
    if (changed) {
      if (undefined === this._graphicsProvider)
        return; // Not yet needed...
    } else {
      if (undefined !== this._graphicsProvider)
        return; // Use existing graphics...
    }

    if (this._graphicsProvider instanceof AgendaGraphicsProvider && this._graphicsProvider.iModel !== this.iModel)
      await this.clearAgendaGraphics();

    this._graphicsProvider ??= new AgendaGraphicsProvider(this.iModel, this.toolId);
    if (this._graphicsProvider instanceof AgendaGraphicsProvider)
      return this._graphicsProvider.update(this.agenda.elements);

    await this._graphicsProvider.cleanupGraphics();
    if (1 === this.agenda.length) {
      await this._graphicsProvider.createSingleGraphic(this.agenda.elements[0]);
      return;
    }

    this._graphicsProvider.createGraphics(this.agenda.elements);
  }

  protected async clearAgendaGraphics(): Promise<void> {
    if (undefined === this._graphicsProvider)
      return;
    await this._graphicsProvider.cleanupGraphics();
    this._graphicsProvider = undefined;
  }

  protected override async onAgendaModified(): Promise<void> {
    await this.createAgendaGraphics(true);
  }

  protected override async initAgendaDynamics(): Promise<boolean> {
    await this.createAgendaGraphics(false);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return super.initAgendaDynamics();
  }

  protected transformAgendaDynamics(transform: Transform, context: DynamicsContext): void {
    if (undefined !== this._graphicsProvider)
      this._graphicsProvider.addGraphics(transform, context);
  }

  public override onDynamicFrame(ev: BeButtonEvent, context: DynamicsContext): void {
    const transform = this.calculateTransform(ev);
    if (undefined === transform)
      return;
    this.transformAgendaDynamics(transform, context);
  }

  protected updateAnchorLocation(transform: Transform): void {
    // Update anchor point to support creating additional copies (repeat vs. restart)...
    if (undefined === this.anchorPoint)
      return;

    transform.multiplyPoint3d(this.anchorPoint, this.anchorPoint);

    const hints = new AccuDrawHintBuilder();
    hints.setOrigin(this.anchorPoint);
    hints.sendHints();
  }

  protected async startCommand(): Promise<string> {
    if (undefined !== this._startedCmd)
      return this._startedCmd;
    return EditTools.startCommand<string>({ commandId: editorBuiltInCmdIds.cmdBasicManipulation, iModelKey: this.iModel.key });
  }

  protected async replaceAgenda(newIds: Id64Arg | undefined): Promise<void> {
    this.agenda.clear();

    if (undefined !== newIds)
      this.agenda.add(newIds);

    if (this.isSelectionSetModify) {
      if (this.agenda.isEmpty)
        this.iModel.selectionSet.emptyAll();
      else
        this.iModel.selectionSet.replace(this.agenda.elements);

      this.agenda.setSource(ModifyElementSource.SelectionSet);
      this.setPreferredElementSource(); // Update "use selection set" flag...
    }

    return this.onAgendaModified();
  }

  protected async transformAndCopyAgenda(_transform: Transform): Promise<Id64Arg | undefined> {
    return undefined;
  }

  protected async transformAgenda(transform: Transform): Promise<void> {
    try {
      this._startedCmd = await this.startCommand();
      if (IModelStatus.Success === await basicManipulationIpc.transformPlacement(this.agenda.compressIds(), transform.toJSON()))
        await basicManipulationIpc.saveChanges(this.flyover);
    } catch (err) {
      IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Error, BentleyError.getErrorMessage(err) || "An unknown error occurred."));
    }
  }

  public override async processAgenda(ev: BeButtonEvent): Promise<void> {
    const transform = this.calculateTransform(ev);
    if (undefined === transform)
      return;

    if (this.wantMakeCopy)
      await this.replaceAgenda(await this.transformAndCopyAgenda(transform));
    else
      await this.transformAgenda(transform);

    this.updateAnchorLocation(transform);
  }

  public override async onProcessComplete(): Promise<void> {
    if (this.wantRepeatOperation)
      return; // Continue with current agenda instead of restarting (ex. create additional copies)
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return super.onProcessComplete();
  }

  public override async onCleanup() {
    await this.clearAgendaGraphics();
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return super.onCleanup();
  }
}

/** Base class for transforming elements in the primary iModel.
 * Linked iModels are not assumed to be writable. By default, graphics and
 * the example operation use only primary-iModel agenda entries.
 *
 * Subclasses may opt in to linked elements, for example to copy them into
 * the primary iModel. They must handle linked entries and their transforms
 * explicitly, including any linked-element dynamics.
 *
 * Example of a tool that would translate elements:
 * ```ts
 * export const sampleManipulationIpc = makeEditToolIpc<BasicManipulationCommandIpc>();
 *
 * class SampleMoveElementsTool extends TransformElementsToolBase {
 *   public static override toolId = "SampleMoveElements";
 *   public static override iconSpec = "icon-move";
 *
 *   protected override calculateTransform(ev: BeButtonEvent): Transform | undefined {
 *     return (this.anchorPoint ? Transform.createTranslation(ev.point.minus(this.anchorPoint)) : undefined);
 *   }
 *
 *   protected override async beginChanges(): Promise<void> {
 *     await EditTools.startCommand<string>({ commandId: editorBuiltInCmdIds.cmdBasicManipulation, iModelKey: this.iModel.key });
 *   }
 *
 *   protected override async endChanges(): Promise<void> {
 *     return sampleManipulationIpc.saveChanges(this.flyover);
 *   }
 *
 *   protected override async transformAndCopyAgenda(_transform: Transform): Promise<Id64Arg | undefined> { return undefined; }
 *
 *   protected override async transformAgenda(transform: Transform): Promise<void> {
 *     await sampleManipulationIpc.transformPlacement(this.agenda.compressIds(), transform.toJSON());
 *   }
 *
 *   public override async onRestartTool(): Promise<void> {
 *     const tool = new SampleMoveElementsTool();
 *     if (!await tool.run()) return this.exitTool();
 *   }
 * }
 * ```
 * @beta
 */
export abstract class TransformElementsToolBase extends MultiIModelElementSetTool {
  protected override get allowSelectionSet(): boolean { return true; }
  protected override get allowGroups(): boolean { return true; }
  protected override get allowDragSelect(): boolean { return true; }
  protected override get controlKeyContinuesSelection(): boolean { return true; }
  protected override get wantAccuSnap(): boolean { return true; }
  protected override get wantDynamics(): boolean { return true; }
  protected get wantMakeCopy(): boolean { return false; }
  protected get wantRepeatOperation(): boolean { return this.wantMakeCopy && !this.agenda.isEmpty; }
  protected _graphicsProvider?: TransformGraphicsProvider;

  protected abstract calculateTransform(ev: BeButtonEvent): Transform | undefined;

  protected async createAgendaGraphics(changed: boolean): Promise<void> {
    if (changed) {
      if (undefined === this._graphicsProvider)
        return; // Not yet needed...
    } else {
      if (undefined !== this._graphicsProvider)
        return; // Use existing graphics...
    }

    if (this._graphicsProvider instanceof AgendaGraphicsProvider && this._graphicsProvider.iModel !== this.iModel)
      await this.clearAgendaGraphics();

    this._graphicsProvider ??= new AgendaGraphicsProvider(this.iModel, this.toolId);
    const ids = [...this.agenda.getElementIds()];
    if (this._graphicsProvider instanceof AgendaGraphicsProvider)
      return this._graphicsProvider.update(ids);

    await this._graphicsProvider.cleanupGraphics();
    if (1 === ids.length) {
      await this._graphicsProvider.createSingleGraphic(ids[0]);
      return;
    }

    this._graphicsProvider.createGraphics(ids);
  }

  protected async clearAgendaGraphics(): Promise<void> {
    if (undefined === this._graphicsProvider)
      return;
    await this._graphicsProvider.cleanupGraphics();
    this._graphicsProvider = undefined;
  }

  protected override async onAgendaModified(): Promise<void> {
    await this.createAgendaGraphics(true);
  }

  protected override async initAgendaDynamics(): Promise<boolean> {
    await this.createAgendaGraphics(false);
    return super.initAgendaDynamics();
  }

  protected transformAgendaDynamics(transform: Transform, context: DynamicsContext): void {
    if (undefined !== this._graphicsProvider)
      this._graphicsProvider.addGraphics(transform, context);
  }

  public override onDynamicFrame(ev: BeButtonEvent, context: DynamicsContext): void {
    const transform = this.calculateTransform(ev);
    if (undefined === transform)
      return;
    this.transformAgendaDynamics(transform, context);
  }

  protected updateAnchorLocation(transform: Transform): void {
    // Update anchor point to support creating additional copies (repeat vs. restart)...
    if (undefined === this.anchorPoint)
      return;

    transform.multiplyPoint3d(this.anchorPoint, this.anchorPoint);

    const hints = new AccuDrawHintBuilder();
    hints.setOrigin(this.anchorPoint);
    hints.sendHints();
  }

  protected async replaceAgenda(newIds: Id64Arg | undefined): Promise<void> {
    this.agenda.clear();

    if (undefined !== newIds)
      this.agenda.add(newIds);

    if (this.isSelectionSetModify) {
      // Replace or empty ALL selections, not just primary...
      for (const iModel of this.iModels) {
        if (iModel === this.agenda.iModel && !this.agenda.isEmpty)
          iModel.selectionSet.replace(this.agenda.elements);
        else
          iModel.selectionSet.emptyAll();
      }

      this.agenda.setSource(ModifyElementSource.SelectionSet);
      this.setPreferredElementSource(); // Update "use selection set" flag...
    }

    return this.onAgendaModified();
  }

  protected abstract transformAndCopyAgenda(_transform: Transform): Promise<Id64Arg | undefined>;
  protected abstract transformAgenda(_transform: Transform): Promise<void>;

  protected async beginChanges(): Promise<void> { }
  protected async endChanges(): Promise<void> { }

  public override async processAgenda(ev: BeButtonEvent): Promise<void> {
    const transform = this.calculateTransform(ev);
    if (undefined === transform)
      return;

    await this.beginChanges();

    let newIds;
    if (this.wantMakeCopy)
      newIds = await this.transformAndCopyAgenda(transform);
    else
      await this.transformAgenda(transform);

    await this.endChanges();

    if (this.wantMakeCopy)
      await this.replaceAgenda(newIds);

    this.updateAnchorLocation(transform);
  }

  public override async onProcessComplete(): Promise<void> {
    if (this.wantRepeatOperation)
      return; // Continue with current agenda instead of restarting (ex. create additional copies)
    return super.onProcessComplete();
  }

  public override async onCleanup() {
    await this.clearAgendaGraphics();
    return super.onCleanup();
  }
}
