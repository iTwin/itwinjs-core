/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert, expectDefined } from "@itwin/core-bentley";
import { ClipVector, Matrix3d, Matrix4d, Point3d, Transform, XYAndZ, XYZ } from "@itwin/core-geometry";
import { ClipStyle, ContourDisplay, HiddenLine, ViewFlags } from "@itwin/core-common";
import { FeatureSymbology } from "../../../render/FeatureSymbology";
import { DepthBias, DepthBiasContext, DepthBiasProvider } from "../../../render/GraphicBranch";
import { BranchState } from "./BranchState";
import { BranchStack } from "./BranchStack";
import { BatchState } from "./BatchState";
import { CachedGeometry } from "./CachedGeometry";
import { FrustumUniformType } from "./FrustumUniforms";
import { Branch } from "./Graphic";
import { UniformHandle } from "./UniformHandle";
import { Matrix3, Matrix4 } from "./Matrix";
import { RenderCommands } from "./RenderCommands";
import { RenderPass } from "./RenderFlags";
import { desync, sync, SyncToken } from "./Sync";
import { Target } from "./Target";
import { ClipStack } from "./ClipStack";
import { IModelApp } from "../../../IModelApp";

function equalXYZs(a: XYZ | undefined, b: XYZ | undefined): boolean {
  if (a === b)
    return true;

  if ((undefined === a) !== (undefined === b))
    return false;

  if (undefined !== a && undefined !== b)
    return a.isExactEqual(b);

  assert(undefined === a && undefined === b);
  return true;
}

/** Maintains uniform variable state associated with the Branch currently being drawn by a Target.
 * @internal
 */
export class BranchUniforms {
  public readonly clipStack: ClipStack;
  private _viewClipEnabled = false;

  // The model-view and model-view-projection matrices depend on the frustum.
  public syncToken?: SyncToken;
  public syncKey = 0;
  private readonly _stack: BranchStack;
  private readonly _target: Target;

  // Parameters that affect synchronization.
  private _isInstanced = false;
  private _viewIndependentOrigin?: Point3d;

  // CPU state
  private readonly _mv = Matrix4d.createIdentity();
  private readonly _mvp = Matrix4d.createIdentity();

  // GPU state
  private readonly _mv32 = new Matrix4();
  private readonly _mvp32 = new Matrix4();
  private readonly _m32 = new Matrix4();
  private readonly _v32 = new Matrix3();
  private readonly _depthBias32 = new Float32Array(4);
  private readonly _occlusionAnchor32 = new Float32Array(4);
  private _cachedBiasSpec?: DepthBias | DepthBiasProvider;
  private _cachedBiasFrustumKey = -1;
  private _cachedBiasViewRectKey = -1;
  private _cachedBiasIs3d = false;
  private readonly _scratchViewZ = { x: 0, y: 0, z: 1 };
  private readonly _depthBiasContext: DepthBiasContext;

  // Working state
  private readonly _scratchTransform = Transform.createIdentity();
  private readonly _scratchTransform2 = Transform.createIdentity();
  private readonly _scratchViewToWorld = Matrix3d.createIdentity();
  private readonly _scratchVIModelMatrix = Transform.createIdentity();
  private readonly _zeroPoint = new Point3d(0, 0, 0);
  private readonly _scratchAnchorPoint = new Point3d(0, 0, 0);

  public get stack(): BranchStack { return this._stack; }

  public constructor(target: Target) {
    this._target = target;
    this._stack = new BranchStack((source) => target.getSymbologyOverrides(source));
    this.clipStack = new ClipStack(
      () => target.uniforms.frustum.viewMatrix,
      () => this._viewClipEnabled && this.top.viewFlags.clipVolume,
    );
    const scratchViewZ = this._scratchViewZ;
    this._depthBiasContext = {
      viewZ: scratchViewZ,
      get isPerspective(): boolean {
        return target.uniforms.frustum.type === FrustumUniformType.Perspective;
      },
      getPixelSizeAtPoint: (worldPoint?: XYAndZ): number => {
        const frustum = target.uniforms.frustum;
        const vpWidth = target.uniforms.viewRect.width;
        const planes = frustum.planes;
        const planeWidth = planes[3] - planes[2];
        if (vpWidth <= 0 || planeWidth <= 0)
          return 1.0;
        if (frustum.type === FrustumUniformType.Perspective && frustum.nearPlane > 0) {
          const pt = worldPoint ?? frustum.planFrustum.getCenter();
          const vm = frustum.viewMatrix;
          const rot = vm.matrix;
          const eyeZ = rot.at(2, 0) * pt.x + rot.at(2, 1) * pt.y + rot.at(2, 2) * pt.z + vm.origin.z;
          const eyeDepth = Math.max(frustum.nearPlane, -eyeZ);
          return eyeDepth * (planeWidth / (frustum.nearPlane * vpWidth));
        }
        return planeWidth / vpWidth;
      },
    };
  }

  public createBatchState(): BatchState {
    return new BatchState(this._stack);
  }

  public createRenderCommands(batchState: BatchState): RenderCommands {
    return new RenderCommands(this._target, this._stack, batchState);
  }

  public get modelViewMatrix(): Matrix4d {
    return this._mv;
  }

  public get top(): BranchState {
    return this._stack.top;
  }

  public get length(): number {
    return this._stack.length;
  }

  public pushBranch(branch: Branch): void {
    desync(this);
    this._stack.pushBranch(branch);

    this.setClipStyle(this.top.disableClipStyle);
    if (this.top.clipVolume)
      this.clipStack.push(this.top.clipVolume);

    if (branch.branch.realityModelDisplaySettings)
      this._target.uniforms.realityModel.update(branch.branch.realityModelDisplaySettings);
  }

  public pushState(state: BranchState): void {
    desync(this);
    this._stack.pushState(state);
    if (this.top.clipVolume)
      this.clipStack.push(this.top.clipVolume);

    if (state.realityModelDisplaySettings)
      this._target.uniforms.realityModel.update(state.realityModelDisplaySettings);
  }

  public pop(): void {
    desync(this);
    if (this.top.clipVolume)
      this.clipStack.pop();

    this._stack.pop();
    this.setClipStyle(this.top.disableClipStyle);
  }

  public pushViewClip(): void {
    assert(!this._viewClipEnabled);
    this._viewClipEnabled = true;

    // Target.readPixels() pushes another BranchState before pushing view clip...
    assert((this._target.isReadPixelsInProgress ? 2 : 1) === this._stack.length);
  }

  public popViewClip(): void {
    assert(this._viewClipEnabled);
    this._viewClipEnabled = false;
    assert((this._target.isReadPixelsInProgress ? 2 : 1) === this._stack.length);
  }

  public changeRenderPlan(vf: ViewFlags, is3d: boolean, hline: HiddenLine.Settings | undefined, contourLine?: ContourDisplay | undefined): void {
    this._stack.changeRenderPlan(vf, is3d, hline, contourLine);
  }

  public updateViewClip(clip: ClipVector | undefined, style: ClipStyle): void {
    this.clipStack.setViewClip(clip, style);
  }

  public overrideFeatureSymbology(ovr: FeatureSymbology.Overrides): void {
    this._stack.setSymbologyOverrides(ovr);
  }

  public bindModelViewMatrix(uniform: UniformHandle, geom: CachedGeometry, isViewCoords: boolean): void {
    if (this.update(uniform, geom, isViewCoords))
      uniform.setMatrix4(this._mv32);
  }

  public bindModelViewProjectionMatrix(uniform: UniformHandle, geom: CachedGeometry, isViewCoords: boolean): void {
    if (this.update(uniform, geom, isViewCoords))
      uniform.setMatrix4(this._mvp32);
  }

  public bindModelToWorldTransform(uniform: UniformHandle, geom: CachedGeometry, isViewCoords: boolean) {
    if (this.update(uniform, geom, isViewCoords))
      uniform.setMatrix4(this._m32);
  }

  public bindWorldToViewNTransform(uniform: UniformHandle, geom: CachedGeometry, isViewCoords: boolean) {
    if (this.update(uniform, geom, isViewCoords))
      uniform.setMatrix3(this._v32);
  }

  public bindDepthBias(uniform: UniformHandle): void {
    const spec = this.top.depthBias;
    const frustum = this._target.uniforms.frustum;
    const viewRect = this._target.uniforms.viewRect;
    const is3d = !frustum.is2d && this.top.is3d;

    // Cache resolved vec4 per (spec, frustum, viewRect, is3d) so multi-primitive branches invoke
    // DepthBiasProvider callbacks at most once per frame.
    if (
      spec === this._cachedBiasSpec &&
      frustum.syncKey === this._cachedBiasFrustumKey &&
      viewRect.syncKey === this._cachedBiasViewRectKey &&
      is3d === this._cachedBiasIs3d
    ) {
      uniform.setUniform4fv(this._depthBias32);
      return;
    }

    this._cachedBiasSpec = spec;
    this._cachedBiasFrustumKey = frustum.syncKey;
    this._cachedBiasViewRectKey = viewRect.syncKey;
    this._cachedBiasIs3d = is3d;

    let bias: DepthBias | undefined;
    if (is3d && undefined !== spec) {
      if (typeof spec === "function") {
        const rot = frustum.viewMatrix.matrix;
        this._scratchViewZ.x = rot.at(2, 0);
        this._scratchViewZ.y = rot.at(2, 1);
        this._scratchViewZ.z = rot.at(2, 2);
        bias = spec(this._depthBiasContext);
      } else {
        bias = spec;
      }
    }

    if (!bias) {
      this._depthBias32[0] = 0.0;
      this._depthBias32[1] = 0.0;
      this._depthBias32[2] = 0.0;
      this._depthBias32[3] = 0.0;
    } else {
      let dirScale = 1.0;
      const dir = bias.direction;
      if (dir) {
        const lenSq = dir.x * dir.x + dir.y * dir.y + dir.z * dir.z;
        if (lenSq > 1.0e-12) {
          const rot = frustum.viewMatrix.matrix;
          const dirEyeZ = (rot.at(2, 0) * dir.x + rot.at(2, 1) * dir.y + rot.at(2, 2) * dir.z) / Math.sqrt(lenSq);
          // Smoothly transition sign within +-1 deg of the horizon while preserving full bias at oblique angles.
          dirScale = Math.max(-1.0, Math.min(1.0, dirEyeZ * 50.0));
        }
      }

      const pixels = bias.pixels * dirScale;
      const slopeScale = (bias.slopeScale ?? 0.0) * dirScale;
      // Encode active+uncapped as a huge positive limit (1e20) so the shader uses a single uniform fast-path branch
      // (`u_depthBias.z > 0.0`) and a branchless `clamp(bias, -u_depthBias.z, u_depthBias.z)`.
      const maxMeters = bias.maxMeters !== undefined && bias.maxMeters > 0 ? bias.maxMeters : 1.0e20;
      const vpWidth = viewRect.width;
      const planes = frustum.planes; // [top, bottom, left, right]
      const planeWidth = planes[3] - planes[2];
      if (pixels !== 0.0 && vpWidth > 0 && planeWidth > 0) {
        if (frustum.type === FrustumUniformType.Perspective && frustum.nearPlane > 0) {
          // Perspective: meters-per-pixel at eye depth d is d * (nearWidth / (near * vpWidth)).
          this._depthBias32[0] = 0.0;
          this._depthBias32[1] = pixels * planeWidth / (frustum.nearPlane * vpWidth);
        } else {
          // Orthographic: meters-per-pixel is constant across the frustum.
          this._depthBias32[0] = pixels * (planeWidth / vpWidth);
          this._depthBias32[1] = 0.0;
        }
      } else {
        this._depthBias32[0] = 0.0;
        this._depthBias32[1] = 0.0;
      }
      this._depthBias32[2] = (pixels !== 0.0 || slopeScale !== 0.0) ? maxMeters : 0.0;
      this._depthBias32[3] = slopeScale;
    }

    uniform.setUniform4fv(this._depthBias32);
  }

  public bindOcclusionAnchor(uniform: UniformHandle, renderPass: RenderPass): void {
    const cull = this.top.cullWhenOccluded;
    const frustum = this._target.uniforms.frustum;
    if (renderPass !== RenderPass.WorldAnnotation || cull === false || frustum.is2d || !this.top.is3d) {
      this._occlusionAnchor32[0] = 0.0;
      this._occlusionAnchor32[1] = 0.0;
      this._occlusionAnchor32[2] = 0.0;
      this._occlusionAnchor32[3] = 0.0;
    } else if (typeof cull === "object" && cull.localAnchor) {
      this._occlusionAnchor32[0] = cull.localAnchor.x;
      this._occlusionAnchor32[1] = cull.localAnchor.y;
      this._occlusionAnchor32[2] = cull.localAnchor.z;
      this._occlusionAnchor32[3] = 3.0;
    } else if (typeof cull === "object" && cull.anchor) {
      frustum.viewMatrix.multiplyPoint3d(cull.anchor, this._scratchAnchorPoint);
      this._occlusionAnchor32[0] = this._scratchAnchorPoint.x;
      this._occlusionAnchor32[1] = this._scratchAnchorPoint.y;
      this._occlusionAnchor32[2] = this._scratchAnchorPoint.z;
      this._occlusionAnchor32[3] = 2.0;
    } else {
      this._occlusionAnchor32[0] = 0.0;
      this._occlusionAnchor32[1] = 0.0;
      this._occlusionAnchor32[2] = 0.0;
      this._occlusionAnchor32[3] = 1.0;
    }

    uniform.setUniform4fv(this._occlusionAnchor32);
  }

  private update(uniform: UniformHandle, geometry: CachedGeometry, isViewCoords: boolean): boolean {
    const uniforms = this._target.uniforms[isViewCoords ? "viewRect" : "frustum"];
    if (!sync(uniforms, this))
      desync(this);

    const instancedGeom = geometry.asInstanced;
    if (undefined !== instancedGeom || this._isInstanced) {
      this._isInstanced = undefined !== instancedGeom;
      desync(this);
    }

    const vio = geometry.viewIndependentOrigin;
    if (!equalXYZs(vio, this._viewIndependentOrigin)) {
      this._viewIndependentOrigin = vio;
      desync(this);
    }

    if (sync(this, uniform))
      return false;

    let mv;
    const modelMatrix = this._target.currentTransform;
    if (isViewCoords) {
      // Zero out Z for silly clipping tools...
      mv = modelMatrix.clone(this._scratchTransform);
      mv.matrix.coffs[2] = mv.matrix.coffs[5] = mv.matrix.coffs[8] = 0.0;
      if (instancedGeom)
        mv = instancedGeom.getRtcModelTransform(mv);

      // Scale based on device-pixel ratio.
      const scale = this._target.devicePixelRatio;
      const viewMatrix = Transform.createScaleAboutPoint(this._zeroPoint, scale, this._scratchTransform2);
      viewMatrix.multiplyTransformTransform(mv, mv);
    } else {
      const viewMatrix = this._target.uniforms.frustum.viewMatrix;

      if (undefined !== instancedGeom) {
        // For instanced geometry, the "model view" matrix is really a transform from center of instanced geometry range to view.
        // Shader will compute final model-view matrix based on this and the per-instance transform.
        if (vio) {
          const viewToWorldRot = expectDefined(viewMatrix.matrix.inverse(this._scratchViewToWorld));
          const rotateAboutOrigin = Transform.createFixedPointAndMatrix(vio, viewToWorldRot, this._scratchTransform2);
          const viModelMatrix = rotateAboutOrigin.multiplyTransformTransform(instancedGeom.getRtcModelTransform(modelMatrix), this._scratchVIModelMatrix);
          mv = viewMatrix.multiplyTransformTransform(viModelMatrix, this._scratchTransform);
        } else {
          mv = viewMatrix.multiplyTransformTransform(instancedGeom.getRtcModelTransform(modelMatrix), this._scratchTransform);
        }
      } else {
        if (undefined !== vio) {
          const viewToWorldRot = expectDefined(viewMatrix.matrix.inverse(this._scratchViewToWorld));
          const rotateAboutOrigin = Transform.createFixedPointAndMatrix(vio, viewToWorldRot, this._scratchTransform2);
          const viModelMatrix = rotateAboutOrigin.multiplyTransformTransform(modelMatrix, this._scratchVIModelMatrix);
          mv = viewMatrix.multiplyTransformTransform(viModelMatrix, this._scratchTransform);
        } else {
          mv = viewMatrix.multiplyTransformTransform(modelMatrix, this._scratchTransform);
        }
      }
    }

    if (this._target.wantThematicDisplay) {
      this._m32.initFromTransform(modelMatrix);
      this._v32.initFromMatrix3d(this._target.uniforms.frustum.viewMatrix.matrix);
    } else if (undefined !== geometry.asSurface?.mesh.constantLodVParams || this._target.uniforms.batch.wantContourLines) {
      this._m32.initFromTransform(modelMatrix);
    }

    Matrix4d.createTransform(mv, this._mv);
    this._mv32.initFromTransform(mv);

    // Don't bother computing mvp for instanced geometry - it's not used.
    if (!this._isInstanced) {
      uniforms.projectionMatrix.multiplyMatrixMatrix(this._mv, this._mvp);
      this._mvp32.initFromMatrix4d(this._mvp);
    }

    return true;
  }

  // set the clip style based on disableClipStyle
  private setClipStyle(disableClipStyle: true | undefined) {
    const vp = IModelApp.viewManager.selectedView;
    if (vp) {
      const style = vp.view.displayStyle.settings.clipStyle;
      this.clipStack.insideColor.alpha = disableClipStyle ? 0 : (style.insideColor ? 1 : 0);
      this.clipStack.outsideColor.alpha = disableClipStyle ? 0 : (style.outsideColor ? 1 : 0);
      this.clipStack.intersectionStyle.alpha = disableClipStyle ? 0 : (style.intersectionStyle ? style.intersectionStyle.width : 0);
    }
  }
}
