/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { AttributeMap } from "../../../internal/render/webgl/AttributeMap";
import { CompileStatus, ShaderProgram } from "../../../internal/render/webgl/ShaderProgram";
import { DrawParams, ShaderProgramParams } from "../../../internal/render/webgl/DrawCommand";
import { FeatureMode, TechniqueFlags } from "../../../internal/render/webgl/TechniqueFlags";
import { FragmentShaderComponent, ProgramBuilder, VariableType, VertexShaderComponent } from "../../../internal/render/webgl/ShaderBuilder";
import { SingularTechnique, Techniques } from "../../../internal/render/webgl/Technique";
import { System } from "../../../internal/render/webgl/System";
import { Target } from "../../../internal/render/webgl/Target";
import { RenderCommands } from "../../../internal/render/webgl/RenderCommands";
import { RenderPass } from "../../../internal/render/webgl/RenderFlags";
import { TechniqueId } from "../../../internal/render/webgl/TechniqueId";
import { ViewportQuadGeometry } from "../../../internal/render/webgl/CachedGeometry";
import { expectDefined, Logger, LogLevel } from "@itwin/core-bentley";
import { EmptyLocalization, Frustum } from "@itwin/core-common";
import { FrustumUniforms } from "../../../internal/render/webgl/FrustumUniforms";
import { ViewingSpace } from "../../../ViewingSpace";

function createPurpleQuadBuilder(): ProgramBuilder {
  const builder = new ProgramBuilder(AttributeMap.findAttributeMap(undefined, false));
  builder.vert.set(VertexShaderComponent.ComputePosition, "return rawPos;");
  builder.frag.set(FragmentShaderComponent.ComputeBaseColor, "return vec4(1.0, 0.0, 0.5, 1.0);");
  builder.frag.set(FragmentShaderComponent.AssignFragData, "FragColor = baseColor;");
  return builder;
}

function createPurpleQuadTechnique(): TechniqueId {
  const builder = createPurpleQuadBuilder();
  const prog = builder.buildProgram(System.instance.context);
  const technique = new SingularTechnique(prog);
  return System.instance.techniques.addDynamicTechnique(technique, "PurpleQuad");
}

function createTarget(): Target | undefined {
  let canvas = document.getElementById("WebGLTestCanvas") as HTMLCanvasElement;
  if (null === canvas) {
    canvas = document.createElement("canvas");
    if (null !== canvas) {
      canvas.id = "WebGLTestCanvas";
      document.body.appendChild(document.createTextNode("WebGL tests"));
      document.body.appendChild(canvas);
    }
  }
  canvas.width = 300;
  canvas.height = 150;
  expect(canvas).not.toBeUndefined();
  return System.instance.createTarget(canvas) as Target;
}

describe("Techniques", () => {
  beforeAll(async () => {
    await IModelApp.startup({
      renderSys: { errorOnMissingUniform: true },
      localization: new EmptyLocalization(),
    });
    Logger.initializeToConsole();
    Logger.setLevel("core-frontend.Render", LogLevel.Error);
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  it("should produce a simple dynamic rendering technique", () => {
    const target = createTarget();
    expect(target).toBeDefined();

    const techId = createPurpleQuadTechnique();
    expect(techId).toEqual(TechniqueId.NumBuiltIn);
  });

  it("should render a purple quad", () => {
    const target = createTarget();
    expect(target).toBeDefined();
    if (undefined === target) {
      return;
    }

    const techId = createPurpleQuadTechnique();
    const geom = ViewportQuadGeometry.create(techId);
    expect(geom).toBeDefined();

    const progParams = new ShaderProgramParams();
    progParams.init(target);
    const drawParams = new DrawParams();
    drawParams.init(progParams, geom!);
    target.techniques.draw(drawParams);
  });

  it("compiles all basic, clipped, and LogZ variants in order even after a failure", () => {
    using techniques = Techniques.create(System.instance.context);
    const pointCloud = techniques.getTechnique(TechniqueId.PointCloud);
    const count = pointCloud.getShaderCount();
    const supportsLogZ = System.instance.supportsLogZBuffer;
    using compile = vi.spyOn(ShaderProgram.prototype, "compile").mockReturnValue(CompileStatus.Success).mockReturnValueOnce(CompileStatus.Failure);
    expect(pointCloud.compileShaders()).toBe(false);
    expect(compile).toHaveBeenCalledTimes((supportsLogZ ? 4 : 2) * count);
    for (let i = 0; i < count; i++) {
      const basic = pointCloud.getShaderByIndex(i);
      expect(compile.mock.contexts[i]).toBe(basic);
      expect(compile.mock.contexts[i + count]).toHaveProperty("description", `${basic.description}-Clip`);
      if (supportsLogZ) {
        expect(compile.mock.contexts[i + 2 * count]).toHaveProperty("description", `${basic.description}-LogZ`);
        expect(compile.mock.contexts[i + 3 * count]).toHaveProperty("description", `${basic.description}-LogZ-Clip`);
      }
    }
  });

  it("preserves logarithmic depth for perspective point clouds sharing the scene depth buffer", () => {
    using target = expectDefined(createTarget());
    target.changeFrustum(new Frustum(), 0.01, true);
    expect(target.useLogZ).toBe(false);
    using pointClouds = vi.spyOn(RenderCommands.prototype, "hasCommands").mockImplementation((pass) => pass === RenderPass.PointClouds);
    expect(target.useLogZ).toBe(System.instance.supportsLogZBuffer);
    target.changeFrustum(new Frustum(), 1, true);
    expect(target.useLogZ).toBe(false);
    expect(pointClouds).toHaveBeenCalledTimes(System.instance.supportsLogZBuffer ? 1 : 0);
  });

  it("enables LogZ shaders only when frustum depth ratio requires logarithmic depth", () => {
    const uniforms = new FrustumUniforms();
    const box = new Frustum();

    // 2D and orthographic 3D views have linear hardware depth and never need LogZ.
    uniforms.changeFrustum(box, 1.0, false);
    expect(uniforms.needsLogZ).toBe(false);
    uniforms.changeFrustum(box, 1.0, true);
    expect(uniforms.needsLogZ).toBe(false);

    // Perspective view with modest far/near ratio (near/far = 0.01 >= nearScaleNonLog24) keeps Early-Z.
    const modestFraction = 0.01;
    expect(modestFraction).toBeGreaterThanOrEqual(ViewingSpace.nearScaleNonLog24);
    uniforms.changeFrustum(box, modestFraction, true);
    expect(uniforms.needsLogZ).toBe(false);

    // Perspective view with extreme far/near ratio (near/far = 1e-5 < nearScaleNonLog24) enables LogZ.
    const extremeFraction = 1e-5;
    expect(extremeFraction).toBeLessThan(ViewingSpace.nearScaleNonLog24);
    uniforms.changeFrustum(box, extremeFraction, true);
    expect(uniforms.needsLogZ).toBe(true);

    const logZFlags = TechniqueFlags.fromDescription("Opaque-LogZ");
    expect(logZFlags.useLogZ).toBe(true);
    expect(logZFlags.buildDescription()).toBe("Opaque-LogZ");
    expect(logZFlags.equals(TechniqueFlags.fromDescription("Opaque"))).toBe(false);

    // Verify Surface, PlanarGrid, and AmbientOcclusion select non-LogZ vs LogZ programs cleanly.
    using techniques = Techniques.create(System.instance.context);
    const surface = techniques.getTechnique(TechniqueId.Surface);
    const flags = new TechniqueFlags();
    flags.useLogZ = false;
    const nonLogZSurface = surface.getShader(flags);
    expect(nonLogZSurface.fragSource.includes("gl_FragDepth")).toBe(false);
    expect(nonLogZSurface.compile()).toBe(CompileStatus.Success);

    if (System.instance.supportsLogZBuffer) {
      flags.useLogZ = true;
      const logZSurface = surface.getShader(flags);
      expect(logZSurface).not.toBe(nonLogZSurface);
      expect(logZSurface.fragSource.includes("gl_FragDepth")).toBe(true);
      expect(logZSurface.compile()).toBe(CompileStatus.Success);

      const grid = techniques.getTechnique(TechniqueId.PlanarGrid);
      flags.useLogZ = false;
      const nonLogZGrid = grid.getShader(flags);
      expect(nonLogZGrid.fragSource.includes("gl_FragDepth")).toBe(false);
      flags.useLogZ = true;
      const logZGrid = grid.getShader(flags);
      expect(logZGrid.fragSource.includes("gl_FragDepth")).toBe(true);

      const ao = techniques.getTechnique(TechniqueId.AmbientOcclusion);
      flags.useLogZ = false;
      const nonLogZAo = ao.getShader(flags);
      expect(nonLogZAo.fragSource.includes("u_depthBuffer")).toBe(false);
      flags.useLogZ = true;
      const logZAo = ao.getShader(flags);
      expect(logZAo.fragSource.includes("u_depthBuffer")).toBe(true);
    }
  });

  async function compileAllShaders(): Promise<void> {
    expect(System.instance.techniques.compileShaders()).toBe(true);
  }

  // NB: compiling all shaders can potentially take a long time, especially on our mac build machines.
  // A timeout of zero means no timeout.
  it("should compile all shader programs", { timeout: 0 }, async () => {
    await compileAllShaders();
  });

  it("should successfully compile surface shader with clipping planes", () => {
    const flags = new TechniqueFlags(true);
    flags.numClipPlanes = 6;
    flags.featureMode = FeatureMode.Overrides;

    const tech = System.instance.techniques.getTechnique(TechniqueId.Surface);
    const prog = tech.getShader(flags);
    expect(prog.compile() === CompileStatus.Success).toBe(true);
  });

  it("should produce exception on syntax error", () => {
    const builder = createPurpleQuadBuilder();
    builder.vert.headerComment = "// My Naughty Program";
    builder.frag.set(FragmentShaderComponent.ComputeBaseColor, "blah blah blah");
    const prog = builder.buildProgram(System.instance.context);
    let compiled = false;
    let ex: Error | undefined;
    try {
      compiled = prog.compile() === CompileStatus.Success;
    } catch (err: any) {
      ex = err;
    }

    expect(compiled).toBe(false);
    expect(ex).toBeDefined();
    const msg = ex!.toString();
    expect(msg.includes("blah")).toBe(true);
    expect(msg.includes("Fragment shader failed to compile")).toBe(true);
    expect(msg.includes("Program description: // My Naughty Program")).toBe(true);
  });

  // NB: We may run across some extremely poor webgl implementation that fails to remove clearly-unused uniforms, which would cause this test to fail.
  // If such an implementation exists, we'd like to know about it.
  it("should produce exception on unused uniform", () => {
    const builder = createPurpleQuadBuilder();
    builder.frag.addUniform("u_unused", VariableType.Float, (prog) => {
      prog.addProgramUniform("u_unused", (uniform, _params) => {
        uniform.setUniform1f(123.45);
      });
    });

    const program = builder.buildProgram(System.instance.context);
    let compiled = false;
    let ex: Error | undefined;
    try {
      compiled = program.compile() === CompileStatus.Success;
    } catch (err: any) {
      ex = err;
    }

    expect(compiled).toBe(false);
    expect(ex).toBeDefined();
    expect(ex!.toString().includes("uniform u_unused not found")).toBe(true);
  });

  describe("Number of varying vectors", () => {
    const buildProgram = ProgramBuilder.prototype.buildProgram; // eslint-disable-line @typescript-eslint/unbound-method
    afterAll(() => (ProgramBuilder.prototype.buildProgram = buildProgram));

    it("does not exceed minimum guaranteed", () => {
      // GL_MAX_VARYING_VECTORS must be at least 8 on WebGL 1 and 15 on WebGL 2.
      // iOS's WebGL 1 implementation gives us only the minimum 8.
      // Our wiremesh shaders use 9, but they are only ever produced for WebGL 2, because they use gl_VertexID which is only supported in WebGL 2.
      const minGuaranteed = 15;

      let numBuilt = 0;
      let maxNumVaryings = 0;
      ProgramBuilder.prototype.buildProgram = function (gl) {
        ++numBuilt;
        const numVaryings = this.vert.computeNumVaryingVectors(this.frag.buildSource());
        expect(numVaryings).most(minGuaranteed);
        maxNumVaryings = Math.max(numVaryings, maxNumVaryings);
        return buildProgram.apply(this, [gl]);
      };

      Techniques.create(System.instance.context);
      expect(numBuilt).least(100);
      expect(maxNumVaryings).least(8);
    });
  });
});
