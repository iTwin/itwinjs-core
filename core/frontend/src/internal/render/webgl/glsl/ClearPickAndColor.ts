/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { FragmentShaderComponent, VariableType } from "../ShaderBuilder";
import { ShaderProgram } from "../ShaderProgram";
import { createViewportQuadBuilder } from "./ViewportQuad";

const computeBaseColor = "return u_bgColor;";

const assignFragData = `
  FragColor0 = baseColor;
  FragColor1 = vec4(0.0);
  FragColor2 = vec4(0.0);
`;

/** @internal */
export function createClearPickAndColorProgram(context: WebGL2RenderingContext): ShaderProgram {
  const builder = createViewportQuadBuilder(false);
  const frag = builder.frag;
  frag.addProgramUniform("u_bgColor", VariableType.Vec4, (uniform, params) => {
    params.target.uniforms.style.bindBackgroundRgba(uniform);
  });

  frag.set(FragmentShaderComponent.ComputeBaseColor, computeBaseColor);

  frag.addDrawBuffersExtension(3);
  frag.set(FragmentShaderComponent.AssignFragData, assignFragData);

  builder.vert.headerComment = "//!V! ClearPickAndColor";
  builder.frag.headerComment = "//!F! ClearPickAndColor";

  return builder.buildProgram(context);
}
