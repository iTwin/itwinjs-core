/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert } from "@itwin/core-bentley";
import { TextureUnit } from "../RenderFlags";
import { FragmentShaderComponent, ProgramBuilder, ShaderType, VariablePrecision, VariableType, VertexShaderComponent } from "../ShaderBuilder";
import { System } from "../System";
import { Texture2DHandle } from "../Texture";
import { addEyeSpace, addFrustum } from "./Common";
import { addModelViewMatrix, addProjectionMatrix } from "./Vertex";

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

function buildOcclusionCullFinalizePosition(useLogDepth: boolean, hasFeatures: boolean): string {
  const resolveBranchAnchorEye = `u_occlusionAnchor.w > 2.5 ? (MAT_MV * vec4(u_occlusionAnchor.xyz, 1.0)).xyz : (u_occlusionAnchor.w > 1.5 ? u_occlusionAnchor.xyz : (MAT_MV * vec4(0.0, 0.0, 0.0, 1.0)).xyz)`;
  const resolveAnchorEye = hasFeatures
    ? `
    vec3 anchorEye;
    if (u_featureAnchorParams.y > 0.5) {
      int fIdx = int(getFeatureIndex());
      int w = int(u_featureAnchorParams.x);
      vec3 localOffset = texelFetch(u_featureAnchors, ivec2(fIdx % w, fIdx / w), 0).xyz;
      anchorEye = u_featureAnchorOriginEye + u_featureAnchorViewRot * localOffset;
    } else {
      anchorEye = ${resolveBranchAnchorEye};
    }`
    : `
    vec3 anchorEye = ${resolveBranchAnchorEye};`;

  const computeAnchorDepth = useLogDepth
    ? `
      float anchorEyeDepth = -anchorEye.z;
      if (u_depthBias.z > 0.0) {
        float anchorBias = clamp(u_depthBias.x + u_depthBias.y * anchorEyeDepth, -u_depthBias.z, u_depthBias.z);
        anchorEyeDepth -= anchorBias;
      }
      float anchorDepth = 0.0 == u_logZ.x
        ? clamp(anchorEyeDepth / u_logZ.y, 0.0, 1.0)
        : clamp(log(max(1.0, anchorEyeDepth * u_logZ.x)) / u_logZ.y, 0.0, 1.0);`
    : `
      float anchorDepth = anchorNdc.z * 0.5 + 0.5;`;

  return `
  v_occlusionAlpha = 1.0;
  if (u_occlusionAnchor.w > 0.5) {${resolveAnchorEye}
    vec4 anchorClip = u_proj * vec4(anchorEye, 1.0);
    if (anchorClip.w <= 0.0)
      return vec4(0.0);
    vec3 anchorNdc = anchorClip.xyz / anchorClip.w;
    vec2 anchorUv = anchorNdc.xy * 0.5 + 0.5;
    if (anchorUv.x >= 0.0 && anchorUv.x <= 1.0 && anchorUv.y >= 0.0 && anchorUv.y <= 1.0) {
      ivec2 depthSize = textureSize(u_sceneDepth, 0);
      ivec2 maxCoord = depthSize - ivec2(1);
      ivec2 c = clamp(ivec2(anchorUv * vec2(depthSize)), ivec2(0), maxCoord);
      ${computeAnchorDepth}
      // Vectorized 5-tap (+-1px cross) + depth-margin soft fade:
      // Fully exposed = 1.0, partially occluded = 0.2..0.8, fully buried = collapsed to vec4(0.0).
      float d0 = texelFetch(u_sceneDepth, c, 0).r;
      vec4 dN = vec4(
        texelFetch(u_sceneDepth, ivec2(max(c.x - 1, 0), c.y), 0).r,
        texelFetch(u_sceneDepth, ivec2(min(c.x + 1, maxCoord.x), c.y), 0).r,
        texelFetch(u_sceneDepth, ivec2(c.x, max(c.y - 1, 0)), 0).r,
        texelFetch(u_sceneDepth, ivec2(c.x, min(c.y + 1, maxCoord.y)), 0).r
      );
      float v0 = d0 >= 0.99999 ? 1.0 : (1.0 - smoothstep(1.0e-4, 5.0e-4, anchorDepth - d0));
      vec4 vN = mix(1.0 - smoothstep(vec4(1.0e-4), vec4(5.0e-4), vec4(anchorDepth) - dN), vec4(1.0), step(vec4(0.99999), dN));
      v_occlusionAlpha = (v0 + dot(vN, vec4(1.0))) * 0.2;
      if (v_occlusionAlpha <= 0.005)
        return vec4(0.0);
    }
  }
  return pos;
`;
}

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

/** Adds GPU anchor-point occlusion culling exclusively to WorldAnnotation technique vertex shaders.
 * Supports per-feature [[BatchOptions.occlusionAnchors]], explicit [[OcclusionCulling.anchor]], and automatic
 * branch/instance origin testing against the resolved opaque scene depth buffer.
 * @internal
 */
export function addAnnotationOcclusion(builder: ProgramBuilder, useLogDepth: boolean, hasFeatures: boolean): void {
  const vert = builder.vert;
  addModelViewMatrix(vert);
  addProjectionMatrix(vert);

  if (useLogDepth) {
    vert.addUniform("u_logZ", VariableType.Vec2, (prog) => {
      prog.addProgramUniform("u_logZ", (uniform, params) => {
        uniform.setUniform2fv(params.target.uniforms.frustum.logZ);
      });
    });
    vert.addUniform("u_depthBias", VariableType.Vec4, (prog) => {
      prog.addGraphicUniform("u_depthBias", (uniform, params) => {
        params.target.uniforms.branch.bindDepthBias(uniform);
      });
    });
  }

  vert.addUniform("u_occlusionAnchor", VariableType.Vec4, (prog) => {
    prog.addGraphicUniform("u_occlusionAnchor", (uniform, params) => {
      params.target.uniforms.branch.bindOcclusionAnchor(uniform, params.renderPass);
    });
  });

  vert.addUniform("u_sceneDepth", VariableType.Sampler2D, (prog) => {
    prog.addGraphicUniform("u_sceneDepth", (uniform, params) => {
      const tex = params.target.compositor.sceneDepthTexture?.getHandle() ?? System.instance.lineCodeTexture?.getHandle();
      if (undefined !== tex)
        Texture2DHandle.bindSampler(uniform, tex, TextureUnit.SceneDepth);
    });
  }, VariablePrecision.High);

  if (hasFeatures) {
    vert.addUniform("u_featureAnchors", VariableType.Sampler2D, (prog) => {
      prog.addGraphicUniform("u_featureAnchors", (uniform, params) => {
        params.target.uniforms.batch.bindOcclusionAnchors(uniform);
      });
    }, VariablePrecision.High);

    vert.addUniform("u_featureAnchorParams", VariableType.Vec2, (prog) => {
      prog.addGraphicUniform("u_featureAnchorParams", (uniform, params) => {
        params.target.uniforms.batch.bindOcclusionAnchorParams(uniform);
      });
    });

    vert.addUniform("u_featureAnchorOriginEye", VariableType.Vec3, (prog) => {
      prog.addGraphicUniform("u_featureAnchorOriginEye", (uniform, params) => {
        params.target.uniforms.batch.bindOcclusionAnchorOriginEye(uniform);
      });
    });

    vert.addUniform("u_featureAnchorViewRot", VariableType.Mat3, (prog) => {
      prog.addGraphicUniform("u_featureAnchorViewRot", (uniform, params) => {
        params.target.uniforms.batch.bindOcclusionAnchorViewRot(uniform);
      });
    });
  }

  builder.addVarying("v_occlusionAlpha", VariableType.Float);
  vert.set(VertexShaderComponent.FinalizePosition, buildOcclusionCullFinalizePosition(useLogDepth, hasFeatures));

  const prevAssign = builder.frag.get(FragmentShaderComponent.AssignFragData);
  if (undefined !== prevAssign)
    builder.frag.set(FragmentShaderComponent.AssignFragData, `baseColor.a *= v_occlusionAlpha;\n${prevAssign}`);
}
