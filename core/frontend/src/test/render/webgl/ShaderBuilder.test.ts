/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { ShaderProgram } from "../../../internal/render/webgl/ShaderProgram";
import {
  ProgramBuilder, ShaderType, ShaderVariable, ShaderVariables, VariablePrecision, VariableScope, VariableType,
} from "../../../internal/render/webgl/ShaderBuilder";
import { EmptyLocalization } from "@itwin/core-common";

describe("ShaderBuilder", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  it("should convert ShaderVariable to glsl declaration", () => {
    let variable = ShaderVariable.createGlobal("x", VariableType.Float, "1.0", true);
    expect(variable.buildDeclaration(true)).toEqual("const float x = 1.0;");

    variable = ShaderVariable.createGlobal("x", VariableType.Vec3, "vec3(1.0, 0.5, 0.0)");
    expect(variable.buildDeclaration(true)).toEqual("vec3 x = vec3(1.0, 0.5, 0.0);");

    variable = ShaderVariable.createGlobal("x", VariableType.Mat4);
    expect(variable.buildDeclaration(true)).toEqual("mat4 x;");

    variable = ShaderVariable.create("x", VariableType.Vec2, VariableScope.Varying);
    expect(variable.buildDeclaration(true)).toEqual("out vec2 x;");
    expect(variable.buildDeclaration(false)).toEqual("in vec2 x;");

    variable = ShaderVariable.create("x", VariableType.Sampler2D, VariableScope.Uniform, undefined, VariablePrecision.Medium);
    expect(variable.buildDeclaration(true)).toEqual("uniform mediump sampler2D x;");
  });

  it("should convert contents of ShaderVariables to glsl declaration", () => {
    const vars = new ShaderVariables();
    const fakeBinding = (_prog: ShaderProgram) => {};

    vars.addUniform("x", VariableType.Float, fakeBinding, VariablePrecision.High);
    vars.addVarying("z", VariableType.Int);
    vars.addGlobal("w", VariableType.Int, "123", true);

    const expectedDecls = [
      "uniform highp float x;",
      "const int w = 123;",
      "out int z;\n",
    ].join("\n");

    expect(vars.buildDeclarations(true)).toEqual(expectedDecls);
  });

  it("should preserve uniform declarations and register each binding once on a cloned program", () => {
    const builder = new ProgramBuilder();
    const graphic = vi.fn();
    const program = vi.fn();
    builder.addGraphicUniform("shared", VariableType.Float, graphic);
    builder.addProgramUniform("fragment", VariableType.Float, program, ShaderType.Fragment);
    builder.frag.addGraphicUniform("precise", VariableType.Float, graphic, VariablePrecision.High);
    builder.frag.addProgramUniform("local", VariableType.Float, program);

    const { vert, frag } = builder.clone();
    expect(frag.find("shared")).toBeDefined();
    expect(vert.find("fragment")).toBeUndefined();
    expect(frag.find("precise")?.buildDeclaration(false)).toEqual("uniform highp float precise;");

    const registrations = vi.fn();
    const prog = {
      addGraphicUniform(name, bind) { registrations("graphic", name, bind); },
      addProgramUniform(name, bind) { registrations("program", name, bind); },
    } as ShaderProgram;
    vert.find("shared")?.addBinding(prog);
    frag.addBindings(prog, vert);
    expect(registrations.mock.calls).toEqual([
      ["graphic", "shared", graphic],
      ["program", "fragment", program],
      ["graphic", "precise", graphic],
      ["program", "local", program],
    ]);
    expect(graphic).not.toHaveBeenCalled();
    expect(program).not.toHaveBeenCalled();
  });

  it("should not allow 2 variables with same name", () => {
    const vars = new ShaderVariables();
    expect(vars.length).toEqual(0);
    vars.addGlobal("x", VariableType.Float);
    expect(vars.length).toEqual(1);
    vars.addGlobal("x", VariableType.Float);
    expect(vars.length).toEqual(1);
  });

  it("should find variables", () => {
    const vars = new ShaderVariables();
    expect(vars.find("x")).toEqual(undefined);
    vars.addGlobal("x", VariableType.Int);
    const found = vars.find("x");
    expect(found).not.toBeUndefined();
    expect(found!.name).toEqual("x");
  });
});
