/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { Id64, Id64Arg, Id64Set } from "@itwin/core-bentley";
import { _ignoreAnimationOverridesExcept, AppearanceOverrideProps, ColorDef, EmphasizeElementsProps, FeatureAppearance, FeatureOverrideType, RgbColor } from "@itwin/core-common";
import { IModelDisplayReference } from "./IModelDisplayReference";
import { FeatureSymbology } from "./render/FeatureSymbology";
import { FeatureOverrideProvider, IModelDisplayReferenceFeatureOverrideProvider } from "./FeatureOverrideProvider";
import { Viewport } from "./Viewport";

interface EmphasizeElementsState {
  defaultAppearance?: FeatureAppearance;
  unanimatedAppearance?: FeatureAppearance;
  emphasizeIsolated?: Id64Set;
  overrideAppearance?: Map<number, Id64Set>;
  wantEmphasis: boolean;
  emphasizedAppearance: FeatureAppearance;
}

const defaultEmphasizeAppearance = FeatureAppearance.fromJSON({ rgb: new RgbColor(0xe4, 0xe4, 0xe4), transparency: 0.8, nonLocatable: true });

function addFeatureOverrides(overrides: FeatureSymbology.Overrides, ref: IModelDisplayReference, state: EmphasizeElementsState): void {
  if (undefined !== state.defaultAppearance)
    overrides.setDefaultOverrides(state.defaultAppearance);

  const emphasizedElements = getEmphasizedElements(ref, state);
  if (undefined !== emphasizedElements) {
    const appearance = state.wantEmphasis ? state.emphasizedAppearance : FeatureAppearance.defaults;

    const args = { elementId: "", appearance };
    for (const elementId of emphasizedElements) {
      args.elementId = elementId;
      overrides.override(args);
    }

    overrides[_ignoreAnimationOverridesExcept](emphasizedElements);
  }

  const overriddenElements = getOverriddenElements(state);
  if (undefined !== overriddenElements) {
    const args = { elementId: "", appearance: FeatureAppearance.defaults };
    for (const [key, ids] of overriddenElements) {
      args.appearance = createAppearanceFromKey(key, state.wantEmphasis);
      for (const elementId of ids) {
        args.elementId = elementId;
        overrides.override(args);
      }
    }
  }

  if (state.unanimatedAppearance) {
    if (state.unanimatedAppearance.isFullyTransparent)
      overrides.neverDrawnAnimationNodes.add(0);
    else
      overrides.animationNodeOverrides.set(0, state.unanimatedAppearance);
  }
}

function createAppearanceFromKey(key: number, wantEmphasis: boolean): FeatureAppearance {
  let transparency: number | undefined;
  let rgb: RgbColor | undefined;

  if (key < 0) {
    transparency = Math.abs(key);
  } else {
    const color = ColorDef.fromJSON(key);
    rgb = RgbColor.fromColorDef(color);
    if (0 !== color.getAlpha())
      transparency = color.getTransparency() / 255;
  }

  const emphasized = wantEmphasis ? true : undefined;
  return FeatureAppearance.fromJSON({ rgb, transparency, emphasized });
}

function createOverrideKey(color: ColorDef, override: FeatureOverrideType): number | undefined {
  const colorValues = color.colors;
  switch (override) {
    case FeatureOverrideType.ColorAndAlpha:
      return 255 === colorValues.t ? undefined : color.tbgr;
    case FeatureOverrideType.ColorOnly:
      return ColorDef.from(colorValues.r, colorValues.g, colorValues.b, 255).tbgr;
    case FeatureOverrideType.AlphaOnly:
      return -(colorValues.t / 255);
  }
}

function getOverrideFromKey(key: number): { overrideType: FeatureOverrideType, color: ColorDef } {
  let overrideType;
  let color;

  if (key < 0) {
    color = ColorDef.from(0, 0, 0, 255 * Math.abs(key));
    overrideType = FeatureOverrideType.AlphaOnly;
  } else {
    color = ColorDef.fromJSON(key);
    if (0 === color.getAlpha()) {
      color = color.withAlpha(255);
      overrideType = FeatureOverrideType.ColorOnly;
    } else {
      overrideType = FeatureOverrideType.ColorAndAlpha;
    }
  }

  return { overrideType, color };
}

function getNeverDrawnElements(ref: IModelDisplayReference): Id64Set | undefined {
  return (undefined !== ref.neverDrawnElements && 0 !== ref.neverDrawnElements.size ? ref.neverDrawnElements : undefined);
}

function getAlwaysDrawnElements(ref: IModelDisplayReference): Id64Set | undefined {
  return (undefined !== ref.alwaysDrawnElements && 0 !== ref.alwaysDrawnElements.size ? ref.alwaysDrawnElements : undefined);
}

function getHiddenElements(ref: IModelDisplayReference): Id64Set | undefined {
  return getNeverDrawnElements(ref);
}

function getIsolatedElements(ref: IModelDisplayReference): Id64Set | undefined {
  return (ref.isAlwaysDrawnExclusive ? getAlwaysDrawnElements(ref) : undefined);
}

function getEmphasizedIsolatedElements(state: EmphasizeElementsState): Id64Set | undefined {
  return (undefined !== state.defaultAppearance && undefined !== state.emphasizeIsolated && 0 !== state.emphasizeIsolated.size ? state.emphasizeIsolated : undefined);
}

function getEmphasizedElements(ref: IModelDisplayReference, state: EmphasizeElementsState): Id64Set | undefined {
  return (undefined !== getEmphasizedIsolatedElements(state) ? state.emphasizeIsolated : (undefined !== state.defaultAppearance && !ref.isAlwaysDrawnExclusive ? getAlwaysDrawnElements(ref) : undefined));
}

function getOverriddenElements(state: EmphasizeElementsState): Map<number, Id64Set> | undefined {
  return (undefined !== state.overrideAppearance && 0 !== state.overrideAppearance.size ? state.overrideAppearance : undefined);
}

function getOverriddenElementsByKey(state: EmphasizeElementsState, key: number): Id64Set | undefined {
  return (undefined !== state.overrideAppearance ? state.overrideAppearance.get(key) : undefined);
}

function clearNeverDrawnElements(ref: IModelDisplayReference): boolean {
  if (undefined === getNeverDrawnElements(ref))
    return false;

  ref.neverDrawnElements.clear();
  ref.invalidateSymbologyOverrides();
  return true;
}

function clearAlwaysDrawnElements(ref: IModelDisplayReference): boolean {
  if (!ref.isAlwaysDrawnExclusive && undefined === getAlwaysDrawnElements(ref))
    return false;

  ref.alwaysDrawnElements.clear();
  ref.isAlwaysDrawnExclusive = false;
  ref.invalidateSymbologyOverrides();
  return true;
}

function clearHiddenElements(ref: IModelDisplayReference): boolean {
  return clearNeverDrawnElements(ref);
}

function clearIsolatedElements(ref: IModelDisplayReference, state: EmphasizeElementsState): boolean {
  if (!ref.isAlwaysDrawnExclusive)
    return false;
  if (clearEmphasizedIsolatedElements(ref, state, true))
    return true;
  return clearAlwaysDrawnElements(ref);
}

function clearEmphasizedElements(ref: IModelDisplayReference, state: EmphasizeElementsState): boolean {
  if (undefined === getEmphasizedElements(ref, state))
    return false;

  if (clearEmphasizedIsolatedElements(ref, state, false))
    return true;

  if (!clearAlwaysDrawnElements(ref))
    return false;

  state.defaultAppearance = undefined;
  ref.invalidateSymbologyOverrides();
  return true;
}

function clearEmphasizedIsolatedElements(ref: IModelDisplayReference, state: EmphasizeElementsState, setToAlwaysDrawn: boolean): boolean {
  const emphasizedIsolated = getEmphasizedIsolatedElements(state);
  state.emphasizeIsolated = undefined;
  if (undefined === emphasizedIsolated)
    return false;

  if (setToAlwaysDrawn && setAlwaysDrawnElements(emphasizedIsolated, ref, false))
    return true;

  state.defaultAppearance = undefined;
  ref.invalidateSymbologyOverrides();
  return true;
}

function clearOverriddenElements(ref: IModelDisplayReference, state: EmphasizeElementsState, keyOrIds?: number | Id64Arg): boolean {
  if (undefined === state.overrideAppearance)
    return false;

  if (undefined !== keyOrIds) {
    if (typeof keyOrIds === "number") {
      if (!state.overrideAppearance.delete(keyOrIds))
        return false;
    } else {
      let changed = false;

      for (const [otherKey, otherIds] of state.overrideAppearance) {
        const oldSize = otherIds.size;
        for (const id of Id64.iterable(keyOrIds))
          otherIds.delete(id);

        if (oldSize !== otherIds.size)
          changed = true;

        if (0 === otherIds.size)
          state.overrideAppearance.delete(otherKey);
      }

      if (!changed)
        return false;
    }
  } else {
    state.overrideAppearance = undefined;
  }
  ref.invalidateSymbologyOverrides();
  return true;
}

function updateIdSet(ids: Id64Arg, replace: boolean, existingIds?: Id64Set): Id64Set | undefined {
  const newIds = new Set<string>();
  for (const id of Id64.iterable(ids))
    newIds.add(id);

  if (0 === newIds.size)
    return undefined;

  const oldSize = (!replace && undefined !== existingIds ? existingIds.size : 0);
  if (0 !== oldSize && undefined !== existingIds)
    for (const id of existingIds)
      newIds.add(id);

  if (oldSize === newIds.size)
    return undefined;

  return newIds;
}

function setNeverDrawnElements(ids: Id64Arg, ref: IModelDisplayReference, replace: boolean = true): boolean {
  const hiddenIds = updateIdSet(ids, replace, ref.neverDrawnElements);
  if (undefined === hiddenIds)
    return false;

  ref.neverDrawnElements.clear();
  ref.neverDrawnElements.addAll(hiddenIds);
  ref.invalidateSymbologyOverrides();
  return true;
}

// Pass JSON's empty-exclusive state through the legacy virtual setter without changing normal empty-input calls.
class RestoredAlwaysDrawnIds extends Set<string> { }

function setAlwaysDrawnElements(ids: Id64Arg, ref: IModelDisplayReference, exclusive: boolean = true, replace: boolean = true): boolean {
  if (replace && exclusive && ids instanceof RestoredAlwaysDrawnIds && !ids.size)
    return setEmptyExclusive(ref);
  const visibleIds = updateIdSet(ids, replace, ref.alwaysDrawnElements);
  if (undefined === visibleIds)
    return false;

  ref.alwaysDrawnElements.clear();
  ref.alwaysDrawnElements.addAll(visibleIds);
  ref.isAlwaysDrawnExclusive = exclusive;
  ref.invalidateSymbologyOverrides();
  return true;
}

function hideElements(ids: Id64Arg, ref: IModelDisplayReference, replace: boolean = false): boolean {
  return setNeverDrawnElements(ids, ref, replace);
}

function isolateElements(ids: Id64Arg, ref: IModelDisplayReference, state: EmphasizeElementsState, replace: boolean = true): boolean {
  const wasEmphasized = (undefined !== getEmphasizedElements(ref, state));
  if (!setAlwaysDrawnElements(ids, ref, true, replace))
    return false;

  if (wasEmphasized)
    state.defaultAppearance = state.emphasizeIsolated = undefined;

  return true;
}

function isolateSelectedElements(ref: IModelDisplayReference, state: EmphasizeElementsState, replace: boolean = true, clearSelection: boolean = true): boolean {
  const selection = ref.iModel.selectionSet;
  if (!selection.isActive || !isolateElements(selection.elements, ref, state, replace))
    return false;
  if (clearSelection)
    selection.emptyAll();
  return true;
}

function emphasizeElements(ids: Id64Arg, ref: IModelDisplayReference, state: EmphasizeElementsState, defaultAppearance?: FeatureAppearance, replace: boolean = true): boolean {
  if (undefined !== getIsolatedElements(ref)) {
    const emphasizeIds = updateIdSet(ids, replace, state.emphasizeIsolated);
    if (undefined === emphasizeIds)
      return false;

    state.emphasizeIsolated = emphasizeIds;
    ref.invalidateSymbologyOverrides();
  } else {
    if (!setAlwaysDrawnElements(ids, ref, false, replace))
      return false;

    state.emphasizeIsolated = undefined;
  }

  state.defaultAppearance = defaultAppearance ?? defaultEmphasizeAppearance;
  return true;
}

function emphasizeSelectedElements(ref: IModelDisplayReference, state: EmphasizeElementsState, defaultAppearance?: FeatureAppearance, replace: boolean = true, clearSelection: boolean = true): boolean {
  const selection = ref.iModel.selectionSet;
  if (!selection.isActive || !emphasizeElements(selection.elements, ref, state, defaultAppearance, replace))
    return false;

  if (clearSelection)
    selection.emptyAll();

  return true;
}

function updateElementOverrides(state: EmphasizeElementsState, key: number, requestedIds: Id64Set, existingIds?: Id64Set): boolean {
  const overrideIds = new Set(requestedIds);
  const oldSize = existingIds?.size ?? 0;
  if (existingIds)
    for (const id of existingIds)
      overrideIds.add(id);
  if (oldSize === overrideIds.size)
    return false;

  state.overrideAppearance ??= new Map<number, Id64Set>();
  for (const [otherKey, otherIds] of state.overrideAppearance) {
    if (otherKey === key)
      continue;
    for (const id of requestedIds)
      otherIds.delete(id);
    if (0 === otherIds.size)
      state.overrideAppearance.delete(otherKey);
  }
  state.overrideAppearance.set(key, overrideIds);
  return true;
}

function overrideElements(ids: Id64Arg, ref: IModelDisplayReference, state: EmphasizeElementsState, color: ColorDef, override: FeatureOverrideType = FeatureOverrideType.ColorOnly, replace: boolean = false): boolean {
  const key = createOverrideKey(color, override);
  if (undefined === key)
    return false;
  const requestedIds = Id64.toIdSet(ids, true);
  if (0 === requestedIds.size)
    return false;
  const changed = updateElementOverrides(state, key, requestedIds, replace ? undefined : getOverriddenElementsByKey(state, key));
  if (changed)
    ref.invalidateSymbologyOverrides();
  return changed;
}

function overrideSelectedElements(ref: IModelDisplayReference, state: EmphasizeElementsState, color: ColorDef, override: FeatureOverrideType = FeatureOverrideType.ColorOnly, replace: boolean = false, clearSelection: boolean = true): boolean {
  const selection = ref.iModel.selectionSet;
  if (!selection.isActive || !overrideElements(selection.elements, ref, state, color, override, replace))
    return false;
  if (clearSelection)
    selection.emptyAll();
  return true;
}

function isActive(ref: IModelDisplayReference, state: EmphasizeElementsState): boolean {
  return ref.isAlwaysDrawnExclusive || undefined !== state.defaultAppearance || undefined !== getNeverDrawnElements(ref) || undefined !== getAlwaysDrawnElements(ref) || undefined !== getOverriddenElements(state);
}

function toJSON(ref: IModelDisplayReference, state: EmphasizeElementsState): EmphasizeElementsProps {
  const props: EmphasizeElementsProps = {};
  const neverDrawn = getNeverDrawnElements(ref);
  if (undefined !== neverDrawn)
    props.neverDrawn = [...neverDrawn];

  const alwaysDrawn = getAlwaysDrawnElements(ref);
  if (undefined !== alwaysDrawn)
    props.alwaysDrawn = [...alwaysDrawn];

  if (ref.isAlwaysDrawnExclusive)
    props.isAlwaysDrawnExclusive = true;

  const alwaysDrawnExclusiveEmphasized = getEmphasizedIsolatedElements(state);
  if (undefined !== alwaysDrawnExclusiveEmphasized)
    props.alwaysDrawnExclusiveEmphasized = [...alwaysDrawnExclusiveEmphasized];

  if (undefined !== state.defaultAppearance)
    props.defaultAppearance = state.defaultAppearance;

  if (state.unanimatedAppearance)
    props.unanimatedAppearance = state.unanimatedAppearance;

  const overriddenElements = getOverriddenElements(state);
  if (undefined !== overriddenElements) {
    const appearanceOverride: AppearanceOverrideProps[] = [];
    for (const [key, ovrIds] of overriddenElements) {
      const { color, overrideType } = { ...getOverrideFromKey(key) };
      const ids = [...ovrIds];
      appearanceOverride.push({ overrideType, color: color.toJSON(), ids });
    }

    props.appearanceOverride = appearanceOverride;
  }

  if (state.wantEmphasis)
    props.wantEmphasis = true;

  return props;
}

// Empty ID arrays are omitted from JSON, but exclusive + empty means hide everything.
function setEmptyExclusive(ref: IModelDisplayReference): boolean {
  if (ref.isAlwaysDrawnExclusive && !ref.alwaysDrawnElements.size)
    return false;
  ref.alwaysDrawnElements.clear();
  ref.isAlwaysDrawnExclusive = true;
  return true;
}

function fromJSON(props: EmphasizeElementsProps, ref: IModelDisplayReference, state: EmphasizeElementsState): boolean {
  let changed = false;
  if (undefined !== props.neverDrawn && setNeverDrawnElements(new Set<string>(props.neverDrawn), ref, true))
    changed = true;

  if ((props.alwaysDrawn || props.isAlwaysDrawnExclusive) && setAlwaysDrawnElements(new RestoredAlwaysDrawnIds(props.alwaysDrawn), ref, true === props.isAlwaysDrawnExclusive))
    changed = true;

  if (undefined !== props.alwaysDrawnExclusiveEmphasized)
    state.emphasizeIsolated = new Set<string>(props.alwaysDrawnExclusiveEmphasized);

  if (undefined !== props.defaultAppearance) {
    const defaultAppearance = FeatureAppearance.fromJSON(props.defaultAppearance);
    if (undefined === state.defaultAppearance || !state.defaultAppearance.equals(defaultAppearance))
      changed = true;
    state.defaultAppearance = defaultAppearance;
  }

  if (props.unanimatedAppearance)
    state.unanimatedAppearance = FeatureAppearance.fromJSON(props.unanimatedAppearance);

  if (undefined !== props.appearanceOverride) {
    for (const ovrApp of props.appearanceOverride) {
      if (undefined === ovrApp.ids)
        continue;

      if (overrideElements(new Set<string>(ovrApp.ids), ref, state, ColorDef.fromJSON(ovrApp.color), ovrApp.overrideType, true))
        changed = true;
    }
  }

  const wantEmphasis = true === props.wantEmphasis;
  if (wantEmphasis !== state.wantEmphasis) {
    state.wantEmphasis = wantEmphasis;
    changed = true;
  }

  return changed;
}

/** An implementation of [[FeatureOverrideProvider]] for emphasizing selected elements through simple color/transparency appearance overrides.
 * @public
 * @extensions
 * @deprecated Use [[EmphasizeIModelElements]] instead.
 */
// eslint-disable-next-line @typescript-eslint/no-deprecated
export class EmphasizeElements implements FeatureOverrideProvider {
  // Preserve virtual dispatch through legacy instance methods; applications subclass this provider.
  readonly #state: EmphasizeElementsState = {
    emphasizedAppearance: FeatureAppearance.fromJSON({ emphasized: true }),
    wantEmphasis: false,
  };

  public static get defaultAppearance() { return defaultEmphasizeAppearance; }

  /** If true, all overridden and emphasized elements will also have the "emphasis" effect applied to them. This causes them to be hilited using the current [[Viewport.emphasisSettings]]. */
  public wantEmphasis = false;

  /** Establish active feature overrides to emphasize elements and apply color/transparency overrides.
   * @see [[Viewport.addFeatureOverrideProvider]]
   */
  public addFeatureOverrides(overrides: FeatureSymbology.Overrides, vp: Viewport): void {
    const defaultAppearance = this.defaultAppearance;
    if (defaultAppearance)
      overrides.setDefaultOverrides(defaultAppearance);

    const emphasized = this.getEmphasizedElements(vp);
    if (emphasized) {
      const appearance = this.wantEmphasis ? this.#state.emphasizedAppearance : FeatureAppearance.defaults;
      const overrideArgs = { elementId: "", appearance };
      for (const elementId of emphasized) {
        overrideArgs.elementId = elementId;
        overrides.override(overrideArgs);
      }

      overrides[_ignoreAnimationOverridesExcept](emphasized);
    }

    const overridden = this.getOverriddenElements();
    if (overridden) {
      const overrideArgs = { elementId: "", appearance: FeatureAppearance.defaults };
      for (const [key, ids] of overridden) {
        overrideArgs.appearance = this.createAppearanceFromKey(key);
        for (const elementId of ids) {
          overrideArgs.elementId = elementId;
          overrides.override(overrideArgs);
        }
      }
    }

    const unanimated = this.unanimatedAppearance;
    if (unanimated) {
      if (unanimated.isFullyTransparent)
        overrides.neverDrawnAnimationNodes.add(0);
      else
        overrides.animationNodeOverrides.set(0, unanimated);
    }
  }

  /** @internal */
  protected createAppearanceFromKey(key: number): FeatureAppearance {
    const { color, overrideType } = this.getOverrideFromKey(key);
    return FeatureAppearance.fromJSON({
      rgb: overrideType === FeatureOverrideType.AlphaOnly ? undefined : RgbColor.fromColorDef(color),
      transparency: overrideType === FeatureOverrideType.ColorOnly ? undefined : color.getTransparency() / 255,
      emphasized: this.wantEmphasis || undefined,
    });
  }

  /** Get override key from color and override type */
  public createOverrideKey(color: ColorDef, override: FeatureOverrideType): number | undefined {
    return createOverrideKey(color, override);
  }

  /** Get color and override type for the given key. */
  public getOverrideFromKey(key: number): { overrideType: FeatureOverrideType, color: ColorDef } {
    return getOverrideFromKey(key);
  }

  /** Establish a default appearance to apply to elements without overrides. If changing the default appearance
   * without also calling emphasizeElements/overrideElements, an explicit refresh must be requested for the change to take effect.
   * @note Setting this to `undefined` to undo [[emphasizeElements]] or [[isolateElements]] leaves the always-drawn/isolated
   * element IDs in place but invisible to [[getEmphasizedElements]], [[getEmphasizedIsolatedElements]], and [[clearEmphasizedElements]].
   * Prefer [[clearEmphasizedElements]] or [[clearEmphasizedIsolatedElements]] to undo emphasis, which clear both together.
   * @see [[Viewport.setFeatureOverrideProviderChanged]]
   */
  public get defaultAppearance(): FeatureAppearance | undefined { return this.#state.defaultAppearance; }
  public set defaultAppearance(appearance: FeatureAppearance | undefined) { this.#state.defaultAppearance = appearance; }

  /** Establish a default appearance to apply to elements that are not animated by the view's [RenderSchedule.Script]($common).
   * @note If this is the only change made to EmphasizeElements, you must call [[Viewport.setFeatureOverrideProviderChanged]] for
   * the change to take immediate effect.
   * @see [[createDefaultAppearance]] to create an appearance suitable for de-emphasizing the non-animated elements.
   */
  public get unanimatedAppearance(): FeatureAppearance | undefined {
    return this.#state.unanimatedAppearance;
  }
  public set unanimatedAppearance(appearance: FeatureAppearance | undefined) {
    this.#state.unanimatedAppearance = appearance;
  }

  /** Create default appearance to use for emphasizeElements when not supplied by caller. */
  public createDefaultAppearance(): FeatureAppearance {
    return FeatureAppearance.fromJSON({
      rgb: new RgbColor(0xe4, 0xe4, 0xe4),
      transparency: 0.8,
      nonLocatable: true,
    });
  }

  /** Get the IDs of the currently never drawn elements. */
  public getNeverDrawnElements(vp: Viewport): Id64Set | undefined {
    return getNeverDrawnElements(vp.primaryIModelRef);
  }

  /** Get the IDs of the currently always drawn elements. */
  public getAlwaysDrawnElements(vp: Viewport): Id64Set | undefined {
    return getAlwaysDrawnElements(vp.primaryIModelRef);
  }

  /** Get the IDs of the currently hidden elements. */
  public getHiddenElements(vp: Viewport): Id64Set | undefined {
    return this.getNeverDrawnElements(vp);
  }

  /** Get the IDs of the currently isolated elements. */
  public getIsolatedElements(vp: Viewport): Id64Set | undefined {
    return vp.primaryIModelRef.isAlwaysDrawnExclusive ? this.getAlwaysDrawnElements(vp) : undefined;
  }

  /** Get the IDs of the currently emphasized isolated elements. */
  public getEmphasizedIsolatedElements(): Id64Set | undefined {
    return this.defaultAppearance && this.#state.emphasizeIsolated?.size ? this.#state.emphasizeIsolated : undefined;
  }

  /** Get the IDs of the currently emphasized elements. */
  public getEmphasizedElements(vp: Viewport): Id64Set | undefined {
    return this.getEmphasizedIsolatedElements() ?? (this.defaultAppearance && !vp.primaryIModelRef.isAlwaysDrawnExclusive ? this.getAlwaysDrawnElements(vp) : undefined);
  }

  /** Get the map of current elements with color/transparency overrides. */
  public getOverriddenElements(): Map<number, Id64Set> | undefined {
    return getOverriddenElements(this.#state);
  }

  /** Get the IDs of current elements with the specified color/transparency override. */
  public getOverriddenElementsByKey(key: number): Id64Set | undefined {
    return getOverriddenElementsByKey(this.#state, key);
  }

  /** Clear never drawn elements.
   * @return false if nothing to clear.
   */
  public clearNeverDrawnElements(vp: Viewport): boolean {
    if (undefined === this.getNeverDrawnElements(vp))
      return false;

    vp.primaryIModelRef.neverDrawnElements.clear();
    vp.primaryIModelRef.invalidateSymbologyOverrides();
    return true;
  }

  /** Clear always drawn elements.
   * @return false if nothing to clear.
   */
  public clearAlwaysDrawnElements(vp: Viewport): boolean {
    if (!vp.primaryIModelRef.isAlwaysDrawnExclusive && undefined === this.getAlwaysDrawnElements(vp))
      return false;

    vp.primaryIModelRef.alwaysDrawnElements.clear();
    vp.primaryIModelRef.isAlwaysDrawnExclusive = false;
    vp.primaryIModelRef.invalidateSymbologyOverrides();
    return true;
  }

  /** Clear hidden elements.
   * @return false if nothing to clear.
   */
  public clearHiddenElements(vp: Viewport): boolean {
    return this.clearNeverDrawnElements(vp);
  }

  /** Clear isolated elements.
   * @return false if nothing to clear.
   */
  public clearIsolatedElements(vp: Viewport): boolean {
    if (undefined === this.getIsolatedElements(vp) && !(vp.primaryIModelRef.isAlwaysDrawnExclusive && !vp.primaryIModelRef.alwaysDrawnElements.size))
      return false;

    return this.clearEmphasizedIsolatedElements(vp, true) || this.clearAlwaysDrawnElements(vp);
  }

  /** Clear emphasized elements.
   * @return false if nothing to clear.
   */
  public clearEmphasizedElements(vp: Viewport): boolean {
    if (undefined === this.getEmphasizedElements(vp))
      return false;
    if (this.clearEmphasizedIsolatedElements(vp, false))
      return true;
    if (!this.clearAlwaysDrawnElements(vp))
      return false;

    this.defaultAppearance = undefined;
    return this.#notifyIfChanged(vp, true);
  }

  /** Clear emphasized isolated elements.
   * @return false if nothing to clear.
   */
  public clearEmphasizedIsolatedElements(vp: Viewport, setToAlwaysDrawn: boolean): boolean {
    const emphasized = this.getEmphasizedIsolatedElements();
    this.#state.emphasizeIsolated = undefined;
    if (undefined === emphasized)
      return false;
    if (setToAlwaysDrawn && this.setAlwaysDrawnElements(emphasized, vp, false))
      return this.#notifyIfChanged(vp, true);

    this.defaultAppearance = undefined;
    return this.#notifyIfChanged(vp, true);
  }

  /** Clear color/transparency overrides from elements. Removes all overrides when keyOrIds isn't supplied.
   * @param keyOrIds Specify a key value from [[EmphasizeElements.getOverriddenElements]] or [[EmphasizeElements.createOverrideKey]]
   * to remove a single color/transparency override for the corresponding elements or specify the IDs of elements to
   * remove any color/transparency override from.
   * @return false if nothing to clear.
   */
  public clearOverriddenElements(vp: Viewport, keyOrIds?: number | Id64Arg): boolean {
    return this.#notifyIfChanged(vp, clearOverriddenElements(vp.primaryIModelRef, this.#state, keyOrIds));
  }

  /** Notifies the viewport that this provider's state changed, so that [[Viewport.onFeatureOverridesChanged]] and
   * [[Viewport.onFeatureOverrideProviderChanged]] are raised for the change.
   */
  #notifyIfChanged(vp: Viewport, changed: boolean): boolean {
    if (changed)
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      vp.setFeatureOverrideProviderChanged();

    return changed;
  }

  /** @internal */
  protected updateIdSet(ids: Id64Arg, replace: boolean, existingIds?: Id64Set): Id64Set | undefined {
    return updateIdSet(ids, replace, existingIds);
  }

  /** Set the element IDs to be never drawn.
   * @param ids The IDs of the elements to never draw.
   * @param vp The viewport.
   * @param replace true to replace currently hidden elements (if any) or false to add to the existing set.
   * @return true if overrides were changed.
   * @see [[Viewport.neverDrawn]]
   * @internal
   */
  public setNeverDrawnElements(ids: Id64Arg, vp: Viewport, replace: boolean = true): boolean {
    const hidden = this.updateIdSet(ids, replace, vp.primaryIModelRef.neverDrawnElements);
    if (undefined === hidden)
      return false;

    if (hidden !== vp.primaryIModelRef.neverDrawnElements) {
      vp.primaryIModelRef.neverDrawnElements.clear();
      vp.primaryIModelRef.neverDrawnElements.addAll(hidden);
    }
    vp.primaryIModelRef.invalidateSymbologyOverrides();
    return true;
  }

  /** Set the element IDs to be always drawn.
   * @param ids The IDs of the elements to always draw.
   * @param vp The viewport.
   * @param exclusive If true, *only* the specified elements will be drawn.
   * @param replace true to replace currently always drawn elements (if any) or false to add to the existing set.
   * @return true if overrides were changed.
   * @see [[Viewport.alwaysDrawn]]
   * @see [[Viewport.isAlwaysDrawnExclusive]]
   * @internal
   */
  public setAlwaysDrawnElements(ids: Id64Arg, vp: Viewport, exclusive: boolean = true, replace: boolean = true): boolean {
    if (replace && exclusive && ids instanceof RestoredAlwaysDrawnIds && !ids.size)
      return setEmptyExclusive(vp.primaryIModelRef);
    const visible = this.updateIdSet(ids, replace, vp.primaryIModelRef.alwaysDrawnElements);
    if (undefined === visible)
      return false;

    if (visible !== vp.primaryIModelRef.alwaysDrawnElements) {
      vp.primaryIModelRef.alwaysDrawnElements.clear();
      vp.primaryIModelRef.alwaysDrawnElements.addAll(visible);
    }
    vp.primaryIModelRef.isAlwaysDrawnExclusive = exclusive;
    vp.primaryIModelRef.invalidateSymbologyOverrides();
    return true;
  }

  /** Set the element IDs to be never drawn.
   * @param ids The IDs of the elements to never draw.
   * @param vp The viewport.
   * @param replace true to replace currently hidden elements (if any) or false to add to the existing set.
   * @return true if overrides were changed.
   * @see [[Viewport.neverDrawn]]
   */
  public hideElements(ids: Id64Arg, vp: Viewport, replace: boolean = false): boolean {
    return this.setNeverDrawnElements(ids, vp, replace);
  }

  /** Set the currently selected elements to be never drawn.
   * @param vp The viewport.
   * @param replace true to replace currently hidden elements (if any) or false to add to the existing set.
   * @param clearSelection true to clear current selection after setting appearance override, false to leave selected.
   * @return true if overrides were changed.
   * @see [[Viewport.neverDrawn]]
   */
  public hideSelectedElements(vp: Viewport, replace: boolean = false, clearSelection: boolean = true): boolean {
    const selection = vp.iModel.selectionSet;
    if (!selection.isActive || !this.hideElements(selection.elements, vp, replace))
      return false;
    if (clearSelection)
      selection.emptyAll();
    return true;
  }

  /** Set the element IDs to be always drawn exclusively.
   * @param ids The IDs of the elements to always draw.
   * @param vp The viewport.
   * @param replace true to replace currently isolated elements (if any) or false to add to the existing set.
   * @return true if overrides were changed.
   * @see [[Viewport.alwaysDrawn]]
   * @see [[Viewport.isAlwaysDrawnExclusive]]
   */
  public isolateElements(ids: Id64Arg, vp: Viewport, replace: boolean = true): boolean {
    const wasEmphasized = undefined !== this.getEmphasizedElements(vp);
    if (!this.setAlwaysDrawnElements(ids, vp, true, replace))
      return false;
    if (wasEmphasized) {
      this.defaultAppearance = undefined;
      this.#state.emphasizeIsolated = undefined;
    }
    return true;
  }

  /** Set the currently selected elements to be always drawn exclusively.
   * @param vp The viewport.
   * @param replace true to replace currently isolated elements (if any) or false to add to the existing set.
   * @param clearSelection true to clear current selection after setting appearance override, false to leave selected.
   * @return true if overrides were changed.
   * @see [[Viewport.alwaysDrawn]]
   * @see [[Viewport.isAlwaysDrawnExclusive]]
   */
  public isolateSelectedElements(vp: Viewport, replace: boolean = true, clearSelection: boolean = true): boolean {
    const selection = vp.iModel.selectionSet;
    if (!selection.isActive || !this.isolateElements(selection.elements, vp, replace))
      return false;
    if (clearSelection)
      selection.emptyAll();
    return true;
  }

  /** Set the element IDs to be always drawn normally with all other elements in the view overridden to draw using a default appearance.
   * @param ids The IDs of the elements to always draw.
   * @param vp The viewport.
   * @param defaultAppearance Optional default appearance, uses non-locatable transparent grey if not specified.
   * @param replace true to replace currently overridden elements (if any) or false to add to the existing set.
   * @return true if overrides were changed.
   * @see [[Viewport.alwaysDrawn]]
   * @see [[Viewport.isAlwaysDrawnExclusive]]
   */
  public emphasizeElements(ids: Id64Arg, vp: Viewport, defaultAppearance?: FeatureAppearance, replace: boolean = true): boolean {
    if (undefined !== this.getIsolatedElements(vp)) {
      const emphasized = this.updateIdSet(ids, replace, this.#state.emphasizeIsolated);
      if (undefined === emphasized)
        return false;
      this.#state.emphasizeIsolated = emphasized;
    } else {
      if (!this.setAlwaysDrawnElements(ids, vp, false, replace))
        return false;
      this.#state.emphasizeIsolated = undefined;
    }
    this.defaultAppearance = defaultAppearance ?? this.createDefaultAppearance();
    return this.#notifyIfChanged(vp, true);
  }

  /** Set the currently selected elements to be always drawn normally with all other elements in the view overridden to draw using a default appearance.
   * @param vp The viewport.
   * @param defaultAppearance Optional default appearance, uses transparent grey if not specified.
   * @param replace true to replace currently overridden elements (if any) or false to add to the existing set.
   * @param clearSelection true to clear current selection after setting appearance override, false to leave selected.
   * @return true if overrides were changed.
   * @see [[Viewport.alwaysDrawn]]
   * @see [[Viewport.isAlwaysDrawnExclusive]]
   */
  public emphasizeSelectedElements(vp: Viewport, defaultAppearance?: FeatureAppearance, replace: boolean = true, clearSelection: boolean = true): boolean {
    const selection = vp.iModel.selectionSet;
    if (!selection.isActive || !this.emphasizeElements(selection.elements, vp, defaultAppearance, replace))
      return false;
    if (clearSelection)
      selection.emptyAll();
    return true;
  }

  /** Set the element IDs to display with a color/transparency override.
   * @param ids The IDs of the elements.
   * @param vp The viewport.
   * @param color ColorDef to specify override rgb and alpha.
   * @param override Whether to use color and alpha, only color, or only alpha from the supplied ColorDef.
   * @param replace true to replace currently overridden elements (if any) or false to add to the existing set.
   * @return true if overrides were changed.
   * @see [[Viewport.addFeatureOverrideProvider]]
   */
  public overrideElements(ids: Id64Arg, vp: Viewport, color: ColorDef, override: FeatureOverrideType = FeatureOverrideType.ColorOnly, replace: boolean = false): boolean {
    const key = this.createOverrideKey(color, override);
    if (undefined === key)
      return false;
    const requestedIds = Id64.toIdSet(ids, true);
    if (0 === requestedIds.size)
      return false;
    const changed = updateElementOverrides(this.#state, key, requestedIds, replace ? undefined : this.getOverriddenElementsByKey(key));
    return this.#notifyIfChanged(vp, changed);
  }

  /** Set the currently selected elements to display with a color/transparency override.
   * @param vp The viewport.
   * @param color ColorDef to specify override rgb and alpha.
   * @param override Whether to use color and alpha, only color, or only alpha from the supplied ColorDef.
   * @param replace true to replace currently overridden elements (if any) or false to add to the existing set.
   * @param clearSelection true to clear current selection after setting appearance override, false to leave selected.
   * @return true if overrides were changed.
   * @see [[Viewport.addFeatureOverrideProvider]]
   */
  public overrideSelectedElements(vp: Viewport, color: ColorDef, override: FeatureOverrideType = FeatureOverrideType.ColorOnly, replace: boolean = false, clearSelection: boolean = true): boolean {
    const selection = vp.iModel.selectionSet;
    if (!selection.isActive || !this.overrideElements(selection.elements, vp, color, override, replace))
      return false;
    if (clearSelection)
      selection.emptyAll();
    return true;
  }

  /** @return true if provider is currently overriding the display of any elements. */
  public isActive(vp: Viewport): boolean {
    return vp.primaryIModelRef.isAlwaysDrawnExclusive || undefined !== this.defaultAppearance || undefined !== this.getNeverDrawnElements(vp)
      || undefined !== this.getAlwaysDrawnElements(vp) || undefined !== this.getOverriddenElements();
  }

  /** Serialize to JSON representation.
   * @see [[EmphasizeElements.fromJSON]]
   */
  public toJSON(vp: Viewport): EmphasizeElementsProps {
    const props: EmphasizeElementsProps = {};
    const neverDrawn = this.getNeverDrawnElements(vp);
    if (neverDrawn)
      props.neverDrawn = [...neverDrawn];
    const alwaysDrawn = this.getAlwaysDrawnElements(vp);
    if (alwaysDrawn)
      props.alwaysDrawn = [...alwaysDrawn];
    if (vp.primaryIModelRef.isAlwaysDrawnExclusive)
      props.isAlwaysDrawnExclusive = true;
    const emphasized = this.getEmphasizedIsolatedElements();
    if (emphasized)
      props.alwaysDrawnExclusiveEmphasized = [...emphasized];
    const defaultAppearance = this.defaultAppearance;
    if (defaultAppearance)
      props.defaultAppearance = defaultAppearance;
    if (this.unanimatedAppearance)
      props.unanimatedAppearance = this.unanimatedAppearance;
    const overridden = this.getOverriddenElements();
    if (overridden)
      props.appearanceOverride = [...overridden].map(([key, ids]) => {
        const { color, overrideType } = this.getOverrideFromKey(key);
        return { color: color.toJSON(), overrideType, ids: [...ids] };
      });
    if (this.wantEmphasis)
      props.wantEmphasis = true;
    return props;
  }

  /** Initialize from JSON representation.
   * @see [[EmphasizeElements.toJSON]]
   */
  public fromJSON(props: EmphasizeElementsProps, vp: Viewport): boolean {
    let changed = false;
    if (props.neverDrawn && this.setNeverDrawnElements(new Set(props.neverDrawn), vp, true))
      changed = true;
    if ((props.alwaysDrawn || props.isAlwaysDrawnExclusive) && this.setAlwaysDrawnElements(new RestoredAlwaysDrawnIds(props.alwaysDrawn), vp, true === props.isAlwaysDrawnExclusive))
      changed = true;
    if (props.alwaysDrawnExclusiveEmphasized)
      this.#state.emphasizeIsolated = new Set(props.alwaysDrawnExclusiveEmphasized);
    if (props.defaultAppearance) {
      const appearance = FeatureAppearance.fromJSON(props.defaultAppearance);
      if (!this.defaultAppearance?.equals(appearance))
        changed = true;
      this.defaultAppearance = appearance;
    }
    if (props.unanimatedAppearance)
      this.unanimatedAppearance = FeatureAppearance.fromJSON(props.unanimatedAppearance);
    if (props.appearanceOverride)
      for (const override of props.appearanceOverride)
        if (override.ids && this.overrideElements(new Set(override.ids), vp, ColorDef.fromJSON(override.color), override.overrideType, true))
          changed = true;
    const wantEmphasis = true === props.wantEmphasis;
    if (wantEmphasis !== this.wantEmphasis) {
      this.wantEmphasis = wantEmphasis;
      changed = true;
    }
    return this.#notifyIfChanged(vp, changed);
  }

  /** Return the EmphasizeElements provider currently registered with the specified Viewport, if one is already registered. */
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  public static get(vp: Viewport): EmphasizeElements | undefined {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return vp.findFeatureOverrideProviderOfType<EmphasizeElements>(EmphasizeElements);
  }

  /** Return the EmphasizeElements provider currently registered with the specified Viewport, or register a new one and return it. */
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  public static getOrCreate(vp: Viewport): EmphasizeElements {
    let provider = this.get(vp);
    if (!provider) {
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      provider = new EmphasizeElements();
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      vp.addFeatureOverrideProvider(provider);
    }

    return provider;
  }

  /** Drop the EmphasizeElements provider currently registered with the specified Viewport, if any is registered. */
  public static clear(vp: Viewport, inactiveOnly: boolean = false) {
    const provider = this.get(vp);

    if (undefined === provider || (inactiveOnly && provider.isActive(vp)))
      return;

    const ref = vp.primaryIModelRef;
    ref.neverDrawnElements.clear();
    ref.alwaysDrawnElements.clear();
    // Isolation leaves exclusivity enabled; an empty exclusive set would draw no elements at all.
    ref.isAlwaysDrawnExclusive = false;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    vp.dropFeatureOverrideProvider(provider);
  }
}

/** An implementation of [[IModelDisplayReferenceFeatureOverrideProvider]] for emphasizing selected elements through simple color/transparency appearance overrides.
 * @beta
 */
export class EmphasizeIModelElements implements IModelDisplayReferenceFeatureOverrideProvider {
  readonly #iModelRef: IModelDisplayReference;
  readonly #state: EmphasizeElementsState = {
    emphasizedAppearance: FeatureAppearance.fromJSON({ emphasized: true }),
    wantEmphasis: false,
  };

  private constructor(iModelRef: IModelDisplayReference) {
    this.#iModelRef = iModelRef;
  }

  public static get defaultAppearance() { return defaultEmphasizeAppearance; }

  /** If true, all overridden and emphasized elements will also have the "emphasis" effect applied to them. */
  public get wantEmphasis(): boolean { return this.#state.wantEmphasis; }
  public set wantEmphasis(value: boolean) { this.#state.wantEmphasis = value; }

  /** Establish active feature overrides to emphasize elements and apply color/transparency overrides. */
  public addFeatureOverrides(overrides: FeatureSymbology.Overrides): void {
    addFeatureOverrides(overrides, this.#iModelRef, this.#state);
  }

  /** @internal */
  public createAppearanceFromKey(key: number): FeatureAppearance {
    return createAppearanceFromKey(key, this.wantEmphasis);
  }

  /** Get override key from color and override type */
  public createOverrideKey(color: ColorDef, override: FeatureOverrideType): number | undefined {
    return createOverrideKey(color, override);
  }

  /** Get color and override type for the given key. */
  public getOverrideFromKey(key: number): { overrideType: FeatureOverrideType, color: ColorDef } {
    return getOverrideFromKey(key);
  }

  /** Establish a default appearance to apply to elements without overrides.
   * without also calling emphasizeElements/overrideElements, an explicit refresh must be requested for the change to take effect.
   * @note Setting this to `undefined` to undo [[emphasizeElements]] or [[isolateElements]] leaves the always-drawn/isolated
   * element IDs in place but invisible to [[getEmphasizedElements]], [[getEmphasizedIsolatedElements]], and [[clearEmphasizedElements]].
   * Prefer [[clearEmphasizedElements]] or [[clearEmphasizedIsolatedElements]] to undo emphasis, which clear both together.
   * @see [[IModelDisplayReference.invalidateSymbologyOverrides]].
   */
  public get defaultAppearance(): FeatureAppearance | undefined { return this.#state.defaultAppearance; }
  public set defaultAppearance(appearance: FeatureAppearance | undefined) { this.#state.defaultAppearance = appearance; }

  /** Establish a default appearance to apply to elements that are not animated by the view's [RenderSchedule.Script]($common). */
  public get unanimatedAppearance(): FeatureAppearance | undefined {
    return this.#state.unanimatedAppearance;
  }
  public set unanimatedAppearance(appearance: FeatureAppearance | undefined) {
    this.#state.unanimatedAppearance = appearance;
  }

  /** Create default appearance to use for emphasizeElements when not supplied by caller. */
  public createDefaultAppearance(): FeatureAppearance {
    return FeatureAppearance.fromJSON({
      rgb: new RgbColor(0xe4, 0xe4, 0xe4),
      transparency: 0.8,
      nonLocatable: true,
    });
  }

  /** Get the IDs of the currently never drawn elements. */
  public getNeverDrawnElements(): Id64Set | undefined {
    return getNeverDrawnElements(this.#iModelRef);
  }

  /** Get the IDs of the currently always drawn elements. */
  public getAlwaysDrawnElements(): Id64Set | undefined {
    return getAlwaysDrawnElements(this.#iModelRef);
  }

  /** Get the IDs of the currently hidden elements. */
  public getHiddenElements(): Id64Set | undefined {
    return getHiddenElements(this.#iModelRef);
  }

  /** Get the IDs of the currently isolated elements. */
  public getIsolatedElements(): Id64Set | undefined {
    return getIsolatedElements(this.#iModelRef);
  }

  /** Get the IDs of the currently emphasized isolated elements. */
  public getEmphasizedIsolatedElements(): Id64Set | undefined {
    return getEmphasizedIsolatedElements(this.#state);
  }

  /** Get the IDs of the currently emphasized elements. */
  public getEmphasizedElements(): Id64Set | undefined {
    return getEmphasizedElements(this.#iModelRef, this.#state);
  }

  /** Get the map of current elements with color/transparency overrides. */
  public getOverriddenElements(): Map<number, Id64Set> | undefined {
    return getOverriddenElements(this.#state);
  }

  /** Get the IDs of current elements with the specified color/transparency override. */
  public getOverriddenElementsByKey(key: number): Id64Set | undefined {
    return getOverriddenElementsByKey(this.#state, key);
  }

  /** Clear never drawn elements. */
  public clearNeverDrawnElements(): boolean {
    return clearNeverDrawnElements(this.#iModelRef);
  }

  /** Clear always drawn elements. */
  public clearAlwaysDrawnElements(): boolean {
    return clearAlwaysDrawnElements(this.#iModelRef);
  }

  /** Clear hidden elements. */
  public clearHiddenElements(): boolean {
    return clearHiddenElements(this.#iModelRef);
  }

  /** Clear isolated elements. */
  public clearIsolatedElements(): boolean {
    return clearIsolatedElements(this.#iModelRef, this.#state);
  }

  /** Clear emphasized elements. */
  public clearEmphasizedElements(): boolean {
    return clearEmphasizedElements(this.#iModelRef, this.#state);
  }

  /** Clear emphasized isolated elements. */
  public clearEmphasizedIsolatedElements(setToAlwaysDrawn: boolean): boolean {
    return clearEmphasizedIsolatedElements(this.#iModelRef, this.#state, setToAlwaysDrawn);
  }

  /** Clear color/transparency overrides from elements. */
  public clearOverriddenElements(keyOrIds?: number | Id64Arg): boolean {
    return clearOverriddenElements(this.#iModelRef, this.#state, keyOrIds);
  }

  /** @internal */
  public updateIdSet(ids: Id64Arg, replace: boolean, existingIds?: Id64Set): Id64Set | undefined {
    return updateIdSet(ids, replace, existingIds);
  }

  /** Set the element IDs to be never drawn. */
  public setNeverDrawnElements(ids: Id64Arg, replace: boolean = true): boolean {
    return setNeverDrawnElements(ids, this.#iModelRef, replace);
  }

  /** Set the element IDs to be always drawn. */
  public setAlwaysDrawnElements(ids: Id64Arg, exclusive: boolean = true, replace: boolean = true): boolean {
    return setAlwaysDrawnElements(ids, this.#iModelRef, exclusive, replace);
  }

  /** Set the element IDs to be never drawn. */
  public hideElements(ids: Id64Arg, replace: boolean = false): boolean {
    return hideElements(ids, this.#iModelRef, replace);
  }

  /** Set the element IDs to be always drawn exclusively. */
  public isolateElements(ids: Id64Arg, replace: boolean = true): boolean {
    return isolateElements(ids, this.#iModelRef, this.#state, replace);
  }

  /** Set the element IDs to be always drawn normally with all other elements in the view overridden to draw using a default appearance. */
  public emphasizeElements(ids: Id64Arg, defaultAppearance?: FeatureAppearance, replace: boolean = true): boolean {
    return emphasizeElements(ids, this.#iModelRef, this.#state, defaultAppearance ?? this.createDefaultAppearance(), replace);
  }

  /** Set the element IDs to display with a color/transparency override. */
  public overrideElements(ids: Id64Arg, color: ColorDef, override: FeatureOverrideType = FeatureOverrideType.ColorOnly, replace: boolean = false): boolean {
    return overrideElements(ids, this.#iModelRef, this.#state, color, override, replace);
  }

  /** Set the currently selected elements to be always drawn exclusively. */
  public isolateSelectedElements(ref: IModelDisplayReference, replace: boolean = true, clearSelection: boolean = true): boolean {
    return isolateSelectedElements(ref, this.#state, replace, clearSelection);
  }

  /** Set the currently selected elements to be always drawn normally with all other elements in the view overridden to draw using a default appearance. */
  public emphasizeSelectedElements(ref: IModelDisplayReference, defaultAppearance?: FeatureAppearance, replace: boolean = true, clearSelection: boolean = true): boolean {
    return emphasizeSelectedElements(ref, this.#state, defaultAppearance ?? this.createDefaultAppearance(), replace, clearSelection);
  }

  /** Set the currently selected elements to display with a color/transparency override. */
  public overrideSelectedElements(ref: IModelDisplayReference, color: ColorDef, override: FeatureOverrideType = FeatureOverrideType.ColorOnly, replace: boolean = false, clearSelection: boolean = true): boolean {
    return overrideSelectedElements(ref, this.#state, color, override, replace, clearSelection);
  }

  /** @return true if provider is currently overriding the display of any elements. */
  public get isActive(): boolean {
    return isActive(this.#iModelRef, this.#state);
  }

  /** Serialize to JSON representation. */
  public toJSON(): EmphasizeElementsProps {
    return toJSON(this.#iModelRef, this.#state);
  }

  /** Initialize from JSON representation. */
  public fromJSON(props: EmphasizeElementsProps): boolean {
    const changed = fromJSON(props, this.#iModelRef, this.#state);
    // Some properties (e.g., defaultAppearance, wantEmphasis) live purely in this provider's state - mutating them
    // raises no event on the reference, so invalidate its cached overrides for the change to take effect.
    if (changed)
      this.#iModelRef.invalidateSymbologyOverrides();

    return changed;
  }

  /** Return the EmphasizeIModelElements provider currently registered with the specified IModelDisplayReference, if one is already registered. */
  public static get(ref: IModelDisplayReference): EmphasizeIModelElements | undefined {
    for (const provider of ref.featureOverrideProviders)
      if (provider instanceof EmphasizeIModelElements)
        return provider;

    return undefined;
  }

  /** Return the EmphasizeIModelElements provider currently registered with the specified IModelDisplayReference, or register a new one and return it. */
  public static getOrCreate(ref: IModelDisplayReference): EmphasizeIModelElements {
    let provider = this.get(ref);
    if (!provider) {
      provider = new EmphasizeIModelElements(ref);
      ref.featureOverrideProviders.add(provider);
    }

    return provider;
  }

  /** Drop the EmphasizeIModelElements provider currently registered with the specified IModelDisplayReference, if any is registered. */
  public static clear(ref: IModelDisplayReference, inactiveOnly: boolean = false): void {
    const provider = this.get(ref);

    if (undefined === provider || (inactiveOnly && provider.isActive))
      return;

    ref.neverDrawnElements.clear();
    ref.alwaysDrawnElements.clear();
    // Isolation leaves exclusivity enabled; an empty exclusive set would draw no elements at all.
    ref.isAlwaysDrawnExclusive = false;
    ref.featureOverrideProviders.delete(provider);
  }
}
