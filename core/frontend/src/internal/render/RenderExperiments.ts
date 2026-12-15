/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { IModelApp } from "../../IModelApp";
import type { RenderTarget } from "../../render/RenderTarget";
import type { ScreenViewport } from "../../Viewport";
import type { Tile } from "../../tile/Tile";
import type { SelectedAndReadyTiles } from "../../tile/TileAdmin";

/** Opt-in DTA experiments; no viewport enables these by default. @internal */
export interface RenderExperimentOptions {
  motionLod?: boolean;
  motionResolution?: boolean;
  /** Soft target for selected and ready tile contents, in bytes. */
  tileBudget?: number;
  depthPrepass?: boolean;
  occlusion?: boolean;
  nativeOitClear?: boolean;
}

const experiments = new WeakMap<RenderTarget, RenderTrial>();

/** @internal */
export function getRenderTrial(target: RenderTarget) {
  return experiments.get(target);
}

/** Change one level at a time. Don't relax the budget on a partially loaded view. @internal */
export function budgetLevel(level: number, bytes: number, budget: number, settled: boolean, mayRefine: boolean): number {
  // After the first reduction, let the coarser tiles replace their fallbacks before acting again.
  if (bytes > budget && (level === 0 || settled))
    return Math.min(level + 1, 3);
  if (settled && mayRefine && bytes < budget / 2)
    return Math.max(level - 1, 0);
  return level;
}

function tileBytes(tiles?: SelectedAndReadyTiles): number {
  let bytes = 0;
  if (tiles) {
    for (const tile of tiles.selected)
      bytes += tile.bytesUsed;
    for (const tile of tiles.ready)
      if (!tiles.selected.has(tile))
        bytes += tile.bytesUsed;
  }
  return bytes;
}

class RenderTrial {
  public readonly counts = { motionFrames: 0, maxLod: 1, minDpr: 0, budgetLevel: 0, prepasses: 0, oitClears: 0, queries: 0, resolved: 0, culled: 0 };
  public invalidateQueries?: () => void;
  private readonly _remove: VoidFunction[] = [];
  private readonly _target: RenderTarget;
  private readonly _initialDpr: number;
  private readonly _initialOverride?: number;
  private readonly _initialLod: number;
  private _lastSelection?: Set<Tile>;
  private _timer?: ReturnType<typeof setTimeout>;
  private _lastMotionFrame = 0;
  private _motionLevel = 0;
  private _fastFrames = 0;
  private _canRefine = false;

  public constructor(private readonly _vp: ScreenViewport, public readonly options: RenderExperimentOptions, signal?: AbortSignal) {
    this._target = _vp.target;
    this._initialLod = _vp.tileSizeModifier;
    this._initialOverride = _vp.target.debugControl?.devicePixelRatioOverride;
    this.counts.minDpr = this._initialDpr = _vp.devicePixelRatio;
    const stop = () => this.dispose();
    this._remove.push(_vp.onDisposed.addOnce(stop));
    if (signal) {
      signal.addEventListener("abort", stop, { once: true });
      this._remove.push(() => signal.removeEventListener("abort", stop));
    }

    if (options.motionLod || options.motionResolution || options.tileBudget) {
      let pose = _vp.view.savePose();
      this._remove.push(_vp.onViewChanged.addListener(() => {
        if (pose.equalState(_vp.view))
          return;
        pose = _vp.view.savePose();
        this._canRefine = true;
        if (options.motionLod || options.motionResolution)
          this.beginMotion();
      }), _vp.onRender.addListener(() => this.afterDraw()));
    }
  }

  private beginMotion(): void {
    clearTimeout(this._timer);
    if (!this._motionLevel) {
      this._motionLevel = 1;
      this.apply();
    }
    this._timer = setTimeout(() => {
      this._motionLevel = this._lastMotionFrame = this._fastFrames = 0;
      this._timer = undefined;
      this.apply();
    }, 250);
  }

  private afterDraw(): void {
    if (this._motionLevel) {
      const now = performance.now();
      const elapsed = now - this._lastMotionFrame;
      ++this.counts.motionFrames;
      // Aim for 30 FPS. Require sustained headroom before reallocating the larger framebuffer.
      this._fastFrames = elapsed < 24 ? this._fastFrames + 1 : 0;
      if (this._lastMotionFrame && elapsed > 40 && this._motionLevel === 1) {
        this._motionLevel = 2;
        this.apply();
      } else if (this._fastFrames >= 12 && this._motionLevel === 2) {
        this._motionLevel = 1;
        this.apply();
      }
      this._lastMotionFrame = now;
    }

    const budget = this.options.tileBudget;
    if (!budget)
      return;
    const tiles = IModelApp.tileAdmin.getTilesForUser(this._vp);
    if (!tiles || tiles.selected === this._lastSelection)
      return;
    this._lastSelection = tiles.selected;
    const settled = !this._vp.numRequestedTiles;
    const level = budgetLevel(this.counts.budgetLevel, tileBytes(tiles), budget, settled, this._canRefine && !this._motionLevel);
    if (settled && !this._motionLevel)
      this._canRefine = false;
    if (level !== this.counts.budgetLevel) {
      this.counts.budgetLevel = level;
      this.apply();
    }
  }

  private apply(): void {
    const vp = this._vp;
    const level = Math.max(this.options.motionLod ? this._motionLevel : 0, this.counts.budgetLevel);
    if (this.options.motionLod || this.options.tileBudget) {
      const lod = this._initialLod * (2 ** level);
      this.counts.maxLod = Math.max(this.counts.maxLod, lod);
      if (lod !== vp.tileSizeModifier)
        vp.setTileSizeModifier(lod === IModelApp.tileAdmin.defaultTileSizeModifier ? undefined : lod);
    }
    const debug = vp.target.debugControl;
    if (this.options.motionResolution && debug) {
      const dpr = this._motionLevel ? this._initialDpr * (this._motionLevel === 1 ? 0.75 : 0.5) : this._initialOverride;
      if (debug.devicePixelRatioOverride !== dpr) {
        debug.devicePixelRatioOverride = dpr;
        this.counts.minDpr = Math.min(this.counts.minDpr, vp.devicePixelRatio);
        vp.invalidateScene();
      }
    }
  }

  public dispose(): void {
    experiments.delete(this._target);
    clearTimeout(this._timer);
    for (const remove of this._remove)
      remove();
    this.invalidateQueries?.();
    if (!this._vp.isDisposed) {
      this._motionLevel = this.counts.budgetLevel = 0;
      this.apply();
      this._vp.invalidateScene();
    }
  }
}

/** Replace the experiments for a viewport (empty options disable them), or inspect counters if omitted.
 * @internal
 */
export function configureRenderExperiments(vp: ScreenViewport, options?: RenderExperimentOptions, signal?: AbortSignal) {
  if (options) {
    if (undefined !== options.tileBudget && (!Number.isFinite(options.tileBudget) || options.tileBudget <= 0))
      throw new RangeError("Tile budget must be a positive number of bytes");

    experiments.get(vp.target)?.dispose();
    if (!signal?.aborted && Object.values(options).some(Boolean)) {
      experiments.set(vp.target, new RenderTrial(vp, { ...options }, signal));
      vp.invalidateScene();
    }
  }
  const trial = experiments.get(vp.target);
  return { active: !!trial, tileSizeModifier: vp.tileSizeModifier, dpr: vp.devicePixelRatio, tileBytes: tileBytes(IModelApp.tileAdmin.getTilesForUser(vp)), ...trial?.counts };
}
