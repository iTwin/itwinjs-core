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
import { EDLCalcFullGeometry, IndexedGeometryParams, ViewportQuadGeometry } from "../../../internal/render/webgl/CachedGeometry";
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

  it("retains each dynamic technique's assigned ID across name lookups and duplicate registrations", () => {
    const gl = System.instance.context;
    using techniques = Techniques.create(gl);
    for (const name of ["first", "second", "third"]) {
      const technique = new SingularTechnique(createPurpleQuadBuilder().buildProgram(gl));
      const id = techniques.addDynamicTechnique(technique, name);
      expect(techniques.getDynamicTechniqueId(name)).toBe(id);
      expect(techniques.getTechnique(id)).toBe(technique);
      expect(techniques.addDynamicTechnique(technique, name)).toBe(id);
    }
    expect(techniques.numTechniques).toBe(TechniqueId.NumBuiltIn + 3);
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

  it("allocates independent viewport quads after a failed allocation", () => {
    const color = expectDefined(System.instance.lineCodeTexture?.getHandle());
    const depth = expectDefined(System.instance.noiseTexture?.getHandle());
    using createParams = vi.spyOn(IndexedGeometryParams, "create");
    createParams.mockReturnValueOnce(undefined);
    expect(EDLCalcFullGeometry.createGeometry(color, depth, 2, 8, 4)).toBeUndefined();

    using quad = expectDefined(EDLCalcFullGeometry.createGeometry(color, depth, 2, 8, 4));
    expect(quad).toBeInstanceOf(EDLCalcFullGeometry);
    expect(quad.techniqueId).toBe(TechniqueId.EDLCalcFull);
    expect(quad.colorTexture).toBe(color);
    expect(quad.depthTexture).toBe(depth);
    expect(quad.texInfo).toEqual(new Float32Array([1 / 8, 1 / 4, 2]));

    const other = expectDefined(ViewportQuadGeometry.create(TechniqueId.ClearPickAndColor));
    other[Symbol.dispose]();
    expect(quad.isDisposed).toBe(false);
  });

  it("builds only the requested surface variant and lets idle compilation warm its basic counterpart", () => {
    using build = vi.spyOn(ProgramBuilder.prototype, "buildProgram");
    using techniques = Techniques.create(System.instance.context);
    build.mockClear();

    const surface = techniques.getTechnique(TechniqueId.Surface);
    const flags = new TechniqueFlags();
    flags.numClipPlanes = 1;
    const clipped = surface.getShader(flags);
    flags.numClipPlanes = 6;
    expect(surface.getShader(flags)).toBe(clipped);
    expect(build).toHaveBeenCalledTimes(1);

    expect(techniques.idleCompileNextShader()).toBe(true);
    flags.numClipPlanes = 0;
    const basic = surface.getShader(flags);
    expect(surface.getShaderByIndex(0)).toBe(basic);
    expect(basic.isCompiled).toBe(true);
    expect(clipped.isCompiled).toBe(false);
    expect(build).toHaveBeenCalledTimes(2);

    techniques[Symbol.dispose]();
    expect(clipped.isDisposed).toBe(true);
    expect(basic.isDisposed).toBe(true);
    expect(surface.getShaderCount()).toBe(0);
    expect(() => surface.getShaderByIndex(0)).toThrow();
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("builds the canonical point cloud overrides shader even when pick is requested first", () => {
    using techniques = Techniques.create(System.instance.context);
    const pointCloud = techniques.getTechnique(TechniqueId.PointCloud);
    const flags = TechniqueFlags.fromDescription("Opaque-Pick-Clip");
    const clipped = pointCloud.getShader(flags);
    expect(clipped.description).toContain("PointCloud: Opaque-Overrides-Clip");
    flags.featureMode = FeatureMode.Overrides;
    expect(pointCloud.getShader(flags)).toBe(clipped);
    flags.numClipPlanes = 0;
    expect(`${pointCloud.getShader(flags).description}-Clip`).toBe(clipped.description);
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
        expect(compile.mock.contexts[i + 3 * count]).toHaveProperty("description", `${basic.description}-Clip-LogZ`);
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

    // Verify Surface, PlanarGrid, and AmbientOcclusion select non-LogZ vs LogZ programs cleanly.
    const surface = System.instance.techniques.getTechnique(TechniqueId.Surface);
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

      const grid = System.instance.techniques.getTechnique(TechniqueId.PlanarGrid);
      flags.useLogZ = false;
      const nonLogZGrid = grid.getShader(flags);
      expect(nonLogZGrid.fragSource.includes("gl_FragDepth")).toBe(false);
      flags.useLogZ = true;
      const logZGrid = grid.getShader(flags);
      expect(logZGrid.fragSource.includes("gl_FragDepth")).toBe(true);

      const ao = System.instance.techniques.getTechnique(TechniqueId.AmbientOcclusion);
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

  it("submits a warmup link once and waits for its status only on use", () => {
    const gl = System.instance.context;
    using program = createPurpleQuadBuilder().buildProgram(gl);
    using link = vi.spyOn(gl, "linkProgram");
    using status = vi.spyOn(gl, "getProgramParameter");
    program.beginCompile();
    program.beginCompile();
    expect(link).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalled();
    expect(program.compile(true)).toBe(CompileStatus.Success);
    expect(status).toHaveBeenCalledTimes(1);
    expect(link).toHaveBeenCalledTimes(1);
  });

  it("submits both shaders and links before checking status on a successful draw", () => {
    const gl = System.instance.context;
    using program = createPurpleQuadBuilder().buildProgram(gl);
    using compile = vi.spyOn(gl, "compileShader");
    using link = vi.spyOn(gl, "linkProgram");
    using status = vi.spyOn(gl, "getProgramParameter");
    using shaderStatus = vi.spyOn(gl, "getShaderParameter");
    using log = vi.spyOn(gl, "getProgramInfoLog");
    expect(program.compile(true)).toBe(CompileStatus.Success);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(compile.mock.invocationCallOrder[1]).toBeLessThan(link.mock.invocationCallOrder[0]);
    expect(link.mock.invocationCallOrder[0]).toBeLessThan(status.mock.invocationCallOrder[0]);
    expect(shaderStatus).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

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

      using compile = vi.spyOn(ShaderProgram.prototype, "compile").mockReturnValue(CompileStatus.Success);
      using techniques = Techniques.create(System.instance.context);
      techniques.compileShaders();
      expect(compile).toHaveBeenCalledTimes(numBuilt);
      expect(numBuilt).least(100);
      expect(maxNumVaryings).least(8);
    });
  });
});
