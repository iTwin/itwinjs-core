/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert } from "@itwin/core-bentley";
import { FragmentShaderComponent, ProgramBuilder, ShaderType, VariableType, VertexShaderComponent } from "../ShaderBuilder";
import { System } from "../System";
import { addEyeSpace, addFrustum } from "./Common";
import { addProjectionMatrix } from "./Vertex";

// Based on http://tulrich.com/geekstuff/log_depth_buffer.txt
// Previously attempted to adjust z in vertex shader along the lines of https://outerra.blogspot.com/2013/07/logarithmic-depth-buffer-optimizations.html
// - but interpolation along triangles intersecting the near plane was far too wonky.
// u_depthBias = [orthoMeters, perspPixelSlope, maxMeters (0 = disabled, 1e20 = uncapped), slopeScale].
// Single uniform-coherent fast-path skips all bias math and derivatives on unbiased draws.
const finalizeDepth = `
  float eyeDepth = -v_eyeSpace.z;
  if (u_depthBias.z > 0.0) {
    float bias = u_depthBias.x + u_depthBias.y * eyeDepth;
    if (0.0 != u_depthBias.w)
      bias += u_depthBias.w * max(abs(dFdx(eyeDepth)), abs(dFdy(eyeDepth)));
    eyeDepth -= clamp(bias, -u_depthBias.z, u_depthBias.z);
  }
  return 0.0 == u_logZ.x ? clamp(eyeDepth / u_logZ.y, 0.0, 1.0) : clamp(log(max(1.0, eyeDepth * u_logZ.x)) / u_logZ.y, 0.0, 1.0);
`;

const linearDepthBiasFinalizePosition = `
  if (u_depthBias.z > 0.0) {
    if (kFrustumType_Perspective == u_frustum.z) {
      float eyeDepth = pos.w;
      float bias = clamp(u_depthBias.x + u_depthBias.y * eyeDepth, -u_depthBias.z, u_depthBias.z);
      float biasedEyeZ = min(-u_frustum.x, -eyeDepth + bias);
      float biasedClipZ = u_proj[2][2] * biasedEyeZ + u_proj[3][2];
      float biasedClipW = -biasedEyeZ;
      pos.z = biasedClipZ * (pos.w / biasedClipW);
    } else if (kFrustumType_Ortho3d == u_frustum.z) {
      pos.z += u_proj[2][2] * clamp(u_depthBias.x, -u_depthBias.z, u_depthBias.z);
    }
  }
  return pos;
`;

/** @internal */
export function addLogDepth(builder: ProgramBuilder): void {
  assert(System.instance.supportsLogZBuffer);

  addEyeSpace(builder);

  builder.addUniform("u_logZ", VariableType.Vec2, (prog) => {
    prog.addProgramUniform("u_logZ", (uniform, params) => {
      uniform.setUniform2fv(params.target.uniforms.frustum.logZ);
    });
  }, ShaderType.Fragment);

  builder.addUniform("u_depthBias", VariableType.Vec4, (prog) => {
    prog.addGraphicUniform("u_depthBias", (uniform, params) => {
      params.target.uniforms.branch.bindDepthBias(uniform);
    });
  }, ShaderType.Fragment);

  builder.frag.set(FragmentShaderComponent.FinalizeDepth, finalizeDepth);
}

/** Adds linear depth-bias fallback when logarithmic depth buffer is unavailable.
 * @internal
 */
export function addLinearDepthBias(builder: ProgramBuilder): void {
  const vert = builder.vert;
  addFrustum(builder);
  addProjectionMatrix(vert);
  vert.addUniform("u_depthBias", VariableType.Vec4, (prog) => {
    prog.addGraphicUniform("u_depthBias", (uniform, params) => {
      params.target.uniforms.branch.bindDepthBias(uniform);
    });
  });
  vert.set(VertexShaderComponent.FinalizePosition, linearDepthBiasFinalizePosition);
}
