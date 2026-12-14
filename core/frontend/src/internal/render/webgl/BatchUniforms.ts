/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { BatchState } from "./BatchState";
import { FeatureOverrides } from "./FeatureOverrides";
import { Batch } from "./Graphic";
import { Matrix3 } from "./Matrix";
import { TextureUnit } from "./RenderFlags";
import { System } from "./System";
import { Texture2DHandle } from "./Texture";
import { UniformHandle } from "./UniformHandle";
import { desync, sync } from "./Sync";
import { Target } from "./Target";
import { FeatureMode } from "./TechniqueFlags";
import { ThematicSensors } from "./ThematicSensors";
import { Contours } from "./Contours";
import { OvrFlags } from "../../../common/internal/render/OvrFlags";
import { FeatureAppearanceProvider } from "@itwin/core-common";
import { assert } from "@itwin/core-bentley";
import { Point3d } from "@itwin/core-geometry";
import { IModelConnection } from "../../../IModelConnection";

const scratchRgb = new Float32Array(3);
const noOverrideRgb = new Float32Array([-1.0, -1.0, -1.0]);

/** Maintains uniform variable state associated with the Batch currently being drawn by a Target.
 * @internal
 */
export class BatchUniforms {
  public readonly state: BatchState;
  private readonly _target: Target;
  private _featureMode = FeatureMode.None;
  public syncKey = 0;

  private _currentBatch?: Batch;
  private _overrides?: FeatureOverrides;
  private _sensors?: ThematicSensors;
  private _contours?: Contours;
  private _batchId = new Float32Array(4);
  private readonly _featureAnchorParams = new Float32Array(2);
  private readonly _featureAnchorOriginEye = new Float32Array(3);
  private readonly _featureAnchorViewRot = new Matrix3();
  private readonly _scratchAnchorOrigin = new Point3d(0, 0, 0);

  private _scratchBytes = new Uint8Array(4);
  private _scratchUint32 = new Uint32Array(this._scratchBytes.buffer);

  public constructor(target: Target, batchState: BatchState) {
    this.state = batchState;
    this._target = target;
  }

  public clearCurrentBatch(): void {
    this._setCurrentBatch(undefined, undefined, undefined);
  }

  public setCurrentBatch(batch: Batch, provider: FeatureAppearanceProvider, iModel: IModelConnection): void {
    this._setCurrentBatch(batch, provider, iModel);
  }

  private _setCurrentBatch(batch: Batch | undefined, provider: FeatureAppearanceProvider | undefined, iModel: IModelConnection | undefined): void {
    desync(this);
    this._currentBatch = batch;

    let overrides;
    if (undefined !== batch) {
      assert(undefined !== provider && undefined !== iModel);
      overrides = batch.getOverrides(iModel, this._target, provider);
      this.state.push(batch, false);
    } else {
      this.state.pop();
    }

    const batchId = this.state.currentBatchId;
    this._scratchUint32[0] = batchId;
    this._batchId[0] = this._scratchBytes[0];
    this._batchId[1] = this._scratchBytes[1];
    this._batchId[2] = this._scratchBytes[2];
    this._batchId[3] = this._scratchBytes[3];

    this._overrides = (undefined !== overrides && overrides.anyOverridden) ? overrides : undefined;

    let sensors: ThematicSensors | undefined;
    if (undefined !== batch && this._target.wantThematicSensors) {
      const distanceCutoff = this._target.plan.thematic?.sensorSettings.distanceCutoff ?? 0;
      if (distanceCutoff > 0) // if we have a distance cutoff, we want to create per-batch sensor textures
        sensors = batch.getThematicSensors(this._target);
    }
    this._sensors = sensors;

    if (undefined !== this._overrides)
      this._featureMode = FeatureMode.Overrides;
    else if (0 !== batchId)
      this._featureMode = FeatureMode.Pick;
    else
      this._featureMode = FeatureMode.None;

    this._contours = undefined !== batch && this.wantContourLines ? batch.getContours(this._target) : undefined;
  }

  public resetBatchState(): void {
    this.state.reset();
  }

  public get featureMode(): FeatureMode { return this._featureMode; }

  public bindNumThematicSensors(uniform: UniformHandle): void {
    if (undefined !== this._sensors)
      this._sensors.bindNumSensors(uniform);
  }

  public bindThematicSensors(uniform: UniformHandle): void {
    if (undefined !== this._sensors)
      this._sensors.bindTexture(uniform);
  }

  public get wantContourLines(): boolean {
    const contours = this._target.currentBranch.contourLine;
    return undefined !== contours && contours.displayContours && contours.groups.length > 0;
  }

  public bindContourLUT(uniform: UniformHandle): void {
    // Note we can't use sync() here because a different texture may have been assigned to the desired texture unit
    if (undefined !== this._contours)
      this._contours.bindContourLUT(uniform);
  }

  public bindContourLUTWidth(uniform: UniformHandle): void {
    if (!sync(this, uniform)) {
      if (undefined === this._contours)
        uniform.setUniform1ui(0);
      else
        this._contours.bindContourLUTWidth(uniform);
    }
  }

  public bindLUT(uniform: UniformHandle): void {
    // Note we can't use sync() here because a different texture may have been assigned to the desired texture unit
    if (undefined !== this._overrides)
      this._overrides.bindLUT(uniform);
  }

  public bindLUTParams(uniform: UniformHandle): void {
    if (undefined !== this._overrides && !sync(this, uniform))
      this._overrides.bindLUTParams(uniform);
  }

  public bindUniformSymbologyFlags(uniform: UniformHandle): void {
    if (sync(this, uniform))
      return;

    if (undefined !== this._overrides)
      this._overrides.bindUniformSymbologyFlags(uniform);
    else
      uniform.setUniform1f(0);
  }

  public bindBatchId(uniform: UniformHandle): void {
    if (!sync(this, uniform))
      uniform.setUniform4fv(this._batchId);
  }

  public bindOcclusionAnchors(uniform: UniformHandle): void {
    const tex = this._currentBatch?.getOcclusionAnchorTexture();
    const handle = tex?.getHandle() ?? System.instance.lineCodeTexture?.getHandle();
    if (undefined !== handle)
      Texture2DHandle.bindSampler(uniform, handle, TextureUnit.FeatureAnchors);
  }

  public bindOcclusionAnchorParams(uniform: UniformHandle): void {
    const tex = this._currentBatch?.getOcclusionAnchorTexture();
    if (undefined !== tex) {
      this._featureAnchorParams[0] = tex.width;
      this._featureAnchorParams[1] = 1.0;
    } else {
      this._featureAnchorParams[0] = 1.0;
      this._featureAnchorParams[1] = 0.0;
    }
    uniform.setUniform2fv(this._featureAnchorParams);
  }

  public bindOcclusionAnchorOriginEye(uniform: UniformHandle): void {
    const origin = this._currentBatch?.occlusionAnchorOrigin;
    if (undefined !== origin) {
      this._target.uniforms.frustum.viewMatrix.multiplyPoint3d(origin, this._scratchAnchorOrigin);
      this._featureAnchorOriginEye[0] = this._scratchAnchorOrigin.x;
      this._featureAnchorOriginEye[1] = this._scratchAnchorOrigin.y;
      this._featureAnchorOriginEye[2] = this._scratchAnchorOrigin.z;
    } else {
      this._featureAnchorOriginEye[0] = 0.0;
      this._featureAnchorOriginEye[1] = 0.0;
      this._featureAnchorOriginEye[2] = 0.0;
    }
    uniform.setUniform3fv(this._featureAnchorOriginEye);
  }

  public bindOcclusionAnchorViewRot(uniform: UniformHandle): void {
    this._featureAnchorViewRot.initFromMatrix3d(this._target.uniforms.frustum.viewMatrix.matrix);
    uniform.setMatrix3(this._featureAnchorViewRot);
  }

  public bindUniformColorOverride(uniform: UniformHandle): void {
    if (sync(this, uniform))
      return;

    if (undefined !== this._overrides) {
      const uo = this._overrides.getUniformOverrides();
      if (uo[0] & OvrFlags.Rgb) {
        scratchRgb[0] = uo[4] / 255.0;
        scratchRgb[1] = uo[5] / 255.0;
        scratchRgb[2] = uo[6] / 255.0;
        uniform.setUniform3fv(scratchRgb);
      } else {
        uniform.setUniform3fv(noOverrideRgb);
      }
    } else {
      uniform.setUniform3fv(noOverrideRgb);
    }
  }

  public bindUniformTransparencyOverride(uniform: UniformHandle): void {
    if (sync(this, uniform))
      return;

    if (undefined !== this._overrides) {
      const uo = this._overrides.getUniformOverrides();
      if (uo[0] & OvrFlags.Alpha) {
        uniform.setUniform1f(uo[7]/255.0);
      } else {
        uniform.setUniform1f(-1.0);
      }
    } else {
      uniform.setUniform1f(-1.0);
    }
  }

  public bindUniformNonLocatable(uniform: UniformHandle, ignoreNonLocatable: boolean): void {
    if (sync(this, uniform))
      return;

    let nonLocatable = 0;
    if (!ignoreNonLocatable && undefined !== this._overrides) {
      const uo = this._overrides.getUniformOverrides();
      nonLocatable = (uo[0] & OvrFlags.NonLocatable) ? 1 : 0;
    }
    uniform.setUniform1i(nonLocatable);
  }
}
