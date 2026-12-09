/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tools
 */

import { Id64, Id64Set } from "@itwin/core-bentley";
import { ColorDef, FeatureAppearance } from "@itwin/core-common";
import { EmphasizeIModelElements, IModelApp, IModelConnection, IModelDisplayReference, QueryVisibleFeaturesOptions, ScreenViewport, Tool, Viewport } from "@itwin/core-frontend";
import { parseArgs } from "./parseArgs";

const emphasizedViewports = new Set<Viewport>();
interface EmphasisState {
  emphasize: boolean;
  colorize: boolean;
  anyEmphasized: boolean;
  idsByIModel: Map<IModelConnection, Id64Set>;
  originalAppearances: Map<IModelDisplayReference, FeatureAppearance | undefined>;
  appearanceRefs: Set<IModelDisplayReference>;
}
const stateByViewport = new WeakMap<Viewport, EmphasisState>();
const isolationByViewport = new WeakMap<Viewport, Map<IModelConnection, Id64Set>>();

function configureReference(ref: IModelDisplayReference, state: EmphasisState): boolean {
  const ids = state.idsByIModel.get(ref.iModel);
  if (ids?.size) {
    const emphasis = EmphasizeIModelElements.getOrCreate(ref);
    if (!state.colorize || emphasis.overrideElements(ids, ColorDef.white, undefined, true)) {
      emphasis.wantEmphasis = state.emphasize;
      return emphasis.emphasizeElements(ids, undefined, true);
    }
  }

  if (!state.originalAppearances.has(ref))
    state.originalAppearances.set(ref, ref.overrides.defaultFeatureAppearance);
  state.appearanceRefs.add(ref);
  return false;
}

function clearEmphasis(vp: Viewport): void {
  const state = stateByViewport.get(vp);
  isolationByViewport.delete(vp);
  for (const ref of vp.iModelRefs)
    EmphasizeIModelElements.clear(ref);

  if (state) {
    for (const [ref, appearance] of state.originalAppearances)
      ref.overrides.defaultFeatureAppearance = appearance;
  }

  stateByViewport.delete(vp);
  vp.isFadeOutActive = false;
}

function isolateReference(ref: IModelDisplayReference, idsByIModel: Map<IModelConnection, Id64Set>): void {
  const ids = idsByIModel.get(ref.iModel);
  const emph = EmphasizeIModelElements.getOrCreate(ref);
  if (ids?.size) {
    emph.isolateElements(ids);
  } else {
    ref.alwaysDrawnElements.clear();
    ref.isAlwaysDrawnExclusive = true;
    ref.invalidateSymbologyOverrides();
  }
}

function applyEmphasis(vp: Viewport, idsByIModel: Map<IModelConnection, Id64Set>, emphasize: boolean, colorize: boolean): void {
  const state: EmphasisState = {
    emphasize,
    colorize,
    idsByIModel,
    anyEmphasized: false,
    originalAppearances: new Map(),
    appearanceRefs: new Set(),
  };
  stateByViewport.set(vp, state);
  for (const ref of vp.iModelRefs)
    state.anyEmphasized = configureReference(ref, state) || state.anyEmphasized;

  vp.isFadeOutActive = state.anyEmphasized;
  updateDefaultAppearances(state);
}

function updateDefaultAppearances(state: EmphasisState): void {
  for (const ref of state.appearanceRefs)
    ref.overrides.defaultFeatureAppearance = state.anyEmphasized ? EmphasizeIModelElements.defaultAppearance : state.originalAppearances.get(ref);
}

function getSelectedIds(vp: Viewport): Map<IModelConnection, Id64Set> {
  const idsByIModel = new Map<IModelConnection, Id64Set>();
  for (const ref of vp.iModelRefs) {
    if (!idsByIModel.has(ref.iModel) && ref.iModel.selectionSet.elements.size > 0)
      idsByIModel.set(ref.iModel, new Set(ref.iModel.selectionSet.elements));
  }

  return idsByIModel;
}

function registerViewport(vp: Viewport): void {
  if (!emphasizedViewports.has(vp)) {
    emphasizedViewports.add(vp);
    const removeLinkedListener = vp.iModelRefs.isSpatial
      ? vp.iModelRefs.onLinked.addListener((ref) => {
        const isolation = isolationByViewport.get(vp);
        if (isolation) {
          isolateReference(ref, isolation);
          return;
        }

        const state = stateByViewport.get(vp);
        if (!state)
          return;

        state.anyEmphasized = configureReference(ref, state) || state.anyEmphasized;
        vp.isFadeOutActive = state.anyEmphasized;
        updateDefaultAppearances(state);
      })
      : undefined;
    const removeUnlinkedListener = vp.iModelRefs.isSpatial
      ? vp.iModelRefs.onUnlinked.addListener((ref) => {
        const state = stateByViewport.get(vp);
        if (!state && !isolationByViewport.has(vp))
          return;

        EmphasizeIModelElements.clear(ref);
        if (state) {
          if (state.originalAppearances.has(ref))
            ref.overrides.defaultFeatureAppearance = state.originalAppearances.get(ref);
          state.originalAppearances.delete(ref);
          state.appearanceRefs.delete(ref);
          state.anyEmphasized = [...vp.iModelRefs].some((remaining) => !!state.idsByIModel.get(remaining.iModel)?.size);
          vp.isFadeOutActive = state.anyEmphasized;
          updateDefaultAppearances(state);
        }
      })
      : undefined;

    vp.onDisposed.addOnce(() => {
      removeLinkedListener?.();
      removeUnlinkedListener?.();
      stateByViewport.delete(vp);
      isolationByViewport.delete(vp);
      emphasizedViewports.delete(vp);
    });
  }

}

/** Base for applying reference-scoped emphasis operations to the selected viewport.
 * @beta
 */
export abstract class EmphasizeIModelElementsTool extends Tool {
  protected abstract execute(vp: ScreenViewport): void;

  public override async run(..._args: any[]): Promise<boolean> {
    const vp = IModelApp.viewManager.selectedView;
    if (vp)
      this.execute(vp);

    return true;
  }
}

/** Emphasize selections in all iModels displayed by the selected viewport.
 * @beta
 */
export class EmphasizeSelectedIModelElementsTool extends EmphasizeIModelElementsTool {
  public static override toolId = "EmphasizeSelectedIModelElements";
  public static override get minArgs() { return 0; }
  public static override get maxArgs() { return 1; }
  private _emphasize = false;
  private _colorize = false;

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    let emphasize, colorize;
    if (1 === args.length) {
      switch (args[0].toLowerCase()[0]) {
        case "n":
          break;
        case "c":
          colorize = true;
          break;
        case "e":
          emphasize = true;
          break;
        case "b":
          colorize = emphasize = true;
          break;
      }
    }

    return this.run(emphasize, colorize);
  }

  public override async run(emphasize = false, colorize = false): Promise<boolean> {
    this._emphasize = emphasize;
    this._colorize = colorize;
    return super.run();
  }

  protected execute(vp: ScreenViewport): void {
    registerViewport(vp);
    const idsByIModel = getSelectedIds(vp);
    clearEmphasis(vp);
    applyEmphasis(vp, idsByIModel, this._emphasize, this._colorize);
    for (const iModel of idsByIModel.keys())
      iModel.selectionSet.emptyAll();
  }
}

/** Clear reference-scoped emphasis in the selected viewport.
 * @beta
 */
export class ClearEmphasizedIModelElementsTool extends EmphasizeIModelElementsTool {
  public static override toolId = "ClearEmphasizedIModelElements";

  protected execute(vp: ScreenViewport): void {
    clearEmphasis(vp);
  }
}

/** Isolate the selections from all iModels displayed by the selected viewport.
 * @beta
 */
export class IsolateSelectedIModelElementsTool extends EmphasizeIModelElementsTool {
  public static override toolId = "IsolateSelectedIModelElements";

  protected execute(vp: ScreenViewport): void {
    registerViewport(vp);
    const idsByIModel = getSelectedIds(vp);

    if (!idsByIModel.size)
      return;

    clearEmphasis(vp);
    isolationByViewport.set(vp, idsByIModel);
    for (const ref of vp.iModelRefs)
      isolateReference(ref, idsByIModel);

    for (const iModel of idsByIModel.keys())
      iModel.selectionSet.emptyAll();
  }
}

/** Clear isolation across all displayed iModels.
 * @beta
 */
export class ClearIsolatedIModelElementsTool extends EmphasizeIModelElementsTool {
  public static override toolId = "ClearIsolatedIModelElements";

  protected execute(vp: ScreenViewport): void {
    isolationByViewport.delete(vp);
    for (const ref of vp.iModelRefs)
      EmphasizeIModelElements.getOrCreate(ref).clearIsolatedElements();
  }
}

/** Emphasize visible elements across all displayed iModels.
 * @beta
 */
export class EmphasizeVisibleIModelElementsTool extends EmphasizeIModelElementsTool {
  public static override toolId = "EmphasizeVisibleIModelElements";
  public static override get minArgs() { return 1; }
  public static override get maxArgs() { return 2; }
  private _options: QueryVisibleFeaturesOptions = { source: "screen" };

  public override async parseAndRun(...input: string[]): Promise<boolean> {
    const args = parseArgs(input);
    let source: "screen" | "tiles";
    switch (input[0].toLowerCase()) {
      case "screen":
        source = "screen";
        break;
      case "tiles":
        source = "tiles";
        break;
      default:
        return false;
    }

    this._options = { source, includeNonLocatable: args.getBoolean("n") };
    return this.run();
  }

  protected execute(vp: ScreenViewport): void {
    registerViewport(vp);
    clearEmphasis(vp);
    const idsByIModel = new Map<IModelConnection, Id64Set>();
    vp.queryVisibleFeatures(this._options, (features) => {
      for (const feature of features) {
        if (!Id64.isValid(feature.elementId))
          continue;

        let ids = idsByIModel.get(feature.iModel);
        if (!ids) {
          ids = new Set();
          idsByIModel.set(feature.iModel, ids);
        }

        ids.add(feature.elementId);
      }
    });

    applyEmphasis(vp, idsByIModel, true, false);
  }
}
