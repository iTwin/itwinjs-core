/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert, dispose, expectDefined } from "@itwin/core-bentley";
import { BlurType } from "./CachedGeometry";
import { WebGLDisposable } from "./Disposable";
import { DrawCommands, DrawParams } from "./DrawCommand";
import { createAmbientOcclusionProgram } from "./glsl/AmbientOcclusion";
import { createBlurProgram } from "./glsl/Blur";
import { createEDLCalcBasicProgram, createEDLCalcFullProgram, createEDLFilterProgram, createEDLMixProgram } from "./glsl/EDL";
import { createClearPickAndColorProgram } from "./glsl/ClearPickAndColor";
import { createClearTranslucentProgram } from "./glsl/ClearTranslucent";
import { addClipping } from "./glsl/Clipping";
import { createCombine3TexturesProgram } from "./glsl/Combine3Textures";
import { createCombineTexturesProgram } from "./glsl/CombineTextures";
import { addEyeSpace, addFrustum, addShaderFlags } from "./glsl/Common";
import { createCompositeProgram } from "./glsl/Composite";
import { createCopyColorProgram } from "./glsl/CopyColor";
import { createCopyPickBuffersProgram } from "./glsl/CopyPickBuffers";
import {
  createVolClassBlendProgram, createVolClassColorUsingStencilProgram, createVolClassCopyZProgram, createVolClassSetBlendProgram,
} from "./glsl/CopyStencil";
import { createEdgeBuilder, EdgeBuilderType } from "./glsl/Edge";
import { createEVSMProgram } from "./glsl/EVSMFromDepth";
import { addFeatureId, addFeatureSymbology, addRenderOrder, addUniformFeatureSymbology, FeatureSymbologyOptions, mixFeatureColor } from "./glsl/FeatureSymbology";
import { addFragColorWithPreMultipliedAlpha, addPickBufferOutputs } from "./glsl/Fragment";
import { addLogDepth } from "./glsl/LogarithmicDepthBuffer";
import { addUnlitMonochrome } from "./glsl/Monochrome";
import createPlanarGridProgram from "./glsl/PlanarGrid";
import { createPointCloudBuilder, createPointCloudHiliter } from "./glsl/PointCloud";
import { createPointStringBuilder, createPointStringHiliter } from "./glsl/PointString";
import { createPolylineBuilder, createPolylineHiliter } from "./glsl/Polyline";
import {
  addColorOverrideMix, createClassifierRealityMeshHiliter, createRealityMeshBuilder, createRealityMeshHiliter,
} from "./glsl/RealityMesh";
import { createSkyBoxProgram } from "./glsl/SkyBox";
import { createSkySphereBuilder } from "./glsl/SkySphere";
import { createSurfaceBuilder, createSurfaceHiliter } from "./glsl/Surface";
import { addTranslucency } from "./glsl/Translucency";
import { addModelViewMatrix } from "./glsl/Vertex";
import { RenderPass } from "./RenderFlags";
import { ProgramBuilder, VertexShaderComponent } from "./ShaderBuilder";
import { CompileStatus, ShaderProgram, ShaderProgramExecutor } from "./ShaderProgram";
import { System } from "./System";
import { Target } from "./Target";
import {
  EnableAtmosphere,
  FeatureMode, IsAnimated, IsClassified, IsEdgeTestNeeded, IsInstanced, IsShadowable, IsThematic, IsWiremesh, PositionType, TechniqueFlags,
} from "./TechniqueFlags";
import { computeCompositeTechniqueId, TechniqueId } from "./TechniqueId";

/** Defines a rendering technique implemented using one or more shader programs.
 * @internal
 */
export interface Technique extends WebGLDisposable {
  getShader(flags: TechniqueFlags): ShaderProgram;
  getShaderByIndex(index: number): ShaderProgram;
  getShaderCount(): number;

  // Chiefly for tests - compiles all shader programs - more generally programs are compiled on demand.
  compileShaders(): boolean;
}

/** A rendering technique implemented using a single shader program, typically for some specialized purpose.
 * @internal
 */
export class SingularTechnique implements Technique {
  public readonly program: ShaderProgram;

  // Note: Technique assumes ownership of a program
  public constructor(program: ShaderProgram) { this.program = program; }

  public getShader(_flags: TechniqueFlags) { return this.program; }
  public getShaderByIndex(_index: number) { return this.program; }
  public getShaderCount() { return 1; }
  public compileShaders(): boolean { return this.program.compile() === CompileStatus.Success; }

  public get isDisposed(): boolean { return this.program.isDisposed; }

  public [Symbol.dispose](): void {
    this.program[Symbol.dispose]();
  }

  /** @deprecated in 5.0 - might be removed in next major version. Use [Symbol.dispose] instead. */
  public dispose(): void {
    this[Symbol.dispose]();
  }
}

function numFeatureVariants(numBaseShaders: number) {
  return numBaseShaders * 3;
}

const numHiliteVariants = 2; // instanced and non-instanced.
const featureModes = [FeatureMode.None, FeatureMode.Pick, FeatureMode.Overrides];
const scratchTechniqueFlags = new TechniqueFlags();
const logZDefaultFlags = (() => {
  const flags = new TechniqueFlags();
  flags.useLogZ = true;
  return flags;
})();

/** A technique that lazily builds a non-LogZ program and, when supported, a LogZ program. */
class LogZTechnique implements Technique {
  private readonly _supportsLogZ = System.instance.supportsLogZBuffer;
  private _basicProgram?: ShaderProgram;
  private _logZProgram?: ShaderProgram;
  private _disposed = false;

  public constructor(
    private readonly _gl: WebGL2RenderingContext,
    private readonly _createProgram: (gl: WebGL2RenderingContext, useLogZ: boolean) => ShaderProgram,
  ) { }

  private getBasic(): ShaderProgram {
    assert(!this._disposed);
    return this._basicProgram ??= this._createProgram(this._gl, false);
  }

  private getLogZ(): ShaderProgram {
    assert(!this._disposed && this._supportsLogZ);
    return this._logZProgram ??= this._createProgram(this._gl, true);
  }

  public getShader(flags: TechniqueFlags): ShaderProgram {
    return flags.useLogZ && this._supportsLogZ ? this.getLogZ() : this.getBasic();
  }

  public getShaderByIndex(index: number): ShaderProgram {
    return 1 === index && this._supportsLogZ ? this.getLogZ() : this.getBasic();
  }

  public getShaderCount(): number {
    return this._disposed ? 0 : (this._supportsLogZ ? 2 : 1);
  }

  public compileShaders(): boolean {
    let allCompiled = this.getBasic().compile() === CompileStatus.Success;
    if (this._supportsLogZ && this.getLogZ().compile() !== CompileStatus.Success)
      allCompiled = false;
    return allCompiled;
  }

  public get isDisposed(): boolean { return this._disposed; }

  public [Symbol.dispose](): void {
    this._basicProgram = dispose(this._basicProgram);
    this._logZProgram = dispose(this._logZProgram);
    this._disposed = true;
  }
}

/** Register canonical flags by index, but build each program only on its first use. Draw flags
 * can include irrelevant options or alias a different feature mode, so never build from them.
 */
abstract class MultipleTechnique implements Technique {
  private readonly _canonicalFlags: TechniqueFlags[];
  private readonly _basicPrograms: Array<ShaderProgram | undefined> = [];
  private readonly _clippingPrograms?: Array<ShaderProgram | undefined>;
  private readonly _logZBasicPrograms?: Array<ShaderProgram | undefined>;
  private readonly _logZClippingPrograms?: Array<ShaderProgram | undefined>;

  protected constructor(protected readonly gl: WebGL2RenderingContext, numPrograms: number, supportsClipping: boolean, private readonly _supportsLogZ = false) {
    this._canonicalFlags = new Array<TechniqueFlags>(numPrograms);
    if (supportsClipping)
      this._clippingPrograms = [];
    if (_supportsLogZ) {
      this._logZBasicPrograms = [];
      if (supportsClipping)
        this._logZClippingPrograms = [];
    }
  }

  protected abstract computeShaderIndex(flags: TechniqueFlags): number;
  protected abstract buildProgram(flags: TechniqueFlags, clipped: boolean, useLogZ: boolean): ShaderProgram;

  private getShaderIndex(flags: TechniqueFlags) {
    assert(!flags.isHilite || (!flags.isTranslucent && (flags.isClassified === IsClassified.Yes || flags.hasFeatures)), "invalid technique flags");
    const index = this.computeShaderIndex(flags);
    assert(index >= 0 && index < this._canonicalFlags.length, "shader index out of bounds");
    return index;
  }

  protected registerShader(flags: TechniqueFlags): void {
    const index = this.getShaderIndex(flags);
    assert(undefined === this._canonicalFlags[index], "duplicate shader index");
    this._canonicalFlags[index] = flags;
  }

  protected finishConstruction(): void {
    const missing = this._canonicalFlags.findIndex((flags) => undefined === flags);
    assert(missing === -1, `Shader index ${missing} is undefined in ${this.constructor.name}`);
  }

  private getProgram(index: number, programs: Array<ShaderProgram | undefined>, clipped: boolean, useLogZ: boolean): ShaderProgram {
    return programs[index] ??= this.buildProgram(expectDefined(this._canonicalFlags[index]), clipped, useLogZ);
  }

  public getShader(flags: TechniqueFlags): ShaderProgram {
    const clipped = flags.hasClip && undefined !== this._clippingPrograms;
    const useLogZ = flags.useLogZ && this._supportsLogZ;
    const programs = useLogZ
      ? (clipped ? expectDefined(this._logZClippingPrograms) : expectDefined(this._logZBasicPrograms))
      : (clipped ? expectDefined(this._clippingPrograms) : this._basicPrograms);
    return this.getProgram(this.getShaderIndex(flags), programs, clipped, useLogZ);
  }

  // Indexed access for idle compilation warms the non-LogZ basic shaders.
  public getShaderByIndex(index: number): ShaderProgram {
    return this.getProgram(index, this._basicPrograms, false, false);
  }

  public getShaderCount(): number { return this._canonicalFlags.length; }

  public forEachProgram(func: (program: ShaderProgram) => void): void {
    for (let i = 0; i < this._canonicalFlags.length; i++)
      func(this.getShaderByIndex(i));

    if (this._clippingPrograms) {
      for (let i = 0; i < this._canonicalFlags.length; i++)
        func(this.getProgram(i, this._clippingPrograms, true, false));
    }

    if (this._logZBasicPrograms) {
      for (let i = 0; i < this._canonicalFlags.length; i++)
        func(this.getProgram(i, this._logZBasicPrograms, false, true));
    }

    if (this._logZClippingPrograms) {
      for (let i = 0; i < this._canonicalFlags.length; i++)
        func(this.getProgram(i, this._logZClippingPrograms, true, true));
    }
  }

  public compileShaders(): boolean {
    let allCompiled = true;
    this.forEachProgram((program) => {
      if (program.compile() !== CompileStatus.Success)
        allCompiled = false;
    });

    return allCompiled;
  }

  public get isDisposed(): boolean { return this._canonicalFlags.length === 0; }

  public [Symbol.dispose](): void {
    for (const programs of [this._basicPrograms, this._clippingPrograms, this._logZBasicPrograms, this._logZClippingPrograms]) {
      if (!programs)
        continue;
      for (const program of programs)
        program?.[Symbol.dispose]();
      programs.length = 0;
    }

    this._canonicalFlags.length = 0;
  }
}

/** A rendering technique implemented using multiple shader programs, selected based on TechniqueFlags.
 * @internal
 */
export abstract class VariedTechnique extends MultipleTechnique {
  private readonly _workaroundForHilite: boolean;

  protected constructor(gl: WebGL2RenderingContext, numPrograms: number, hiliteWritesDepthWithoutDiscard = false) {
    super(gl, numPrograms, true, System.instance.supportsLogZBuffer);
    // Buggy Intel HD 620/630 drivers incorrectly apply early-Z to shaders writing depth without a discard.
    this._workaroundForHilite = hiliteWritesDepthWithoutDiscard && !!System.instance.fragDepthDoesNotDisableEarlyZ;
  }

  /** @deprecated in 5.0 - might be removed in next major version. Use [Symbol.dispose] instead. */
  public dispose(): void {
    this[Symbol.dispose]();
  }

  protected abstract get _debugDescription(): string;
  protected abstract createBuilder(flags: TechniqueFlags, useLogZ?: boolean): ProgramBuilder;

  protected buildProgram(flags: TechniqueFlags, clipped: boolean, useLogZ: boolean): ShaderProgram {
    const builder = this.createBuilder(flags, useLogZ);
    builder.setDebugDescription(`${this._debugDescription}: ${flags.buildDescription()}${clipped ? "-Clip" : ""}${useLogZ ? "-LogZ" : ""}`);
    if (useLogZ) {
      addLogDepth(builder);
      // Clipping always includes a discard, even for hilite shaders.
      builder.frag.requiresEarlyZWorkaround = !clipped && flags.isHilite && this._workaroundForHilite;
    }

    if (clipped)
      addClipping(builder);

    return builder.buildProgram(this.gl);
  }

  protected registerHilite(instanced: IsInstanced, classified: IsClassified, posType: PositionType): void {
    const flags = new TechniqueFlags();
    flags.initForHilite(0, instanced, classified, posType);
    this.registerShader(flags);
  }

  protected addFeatureId(builder: ProgramBuilder, feat: FeatureMode) {
    const frag = builder.frag;
    if (FeatureMode.None === feat) {
      addFragColorWithPreMultipliedAlpha(frag);
    } else {
      const vert = builder.vert;
      addFrustum(builder);
      addEyeSpace(builder);
      addModelViewMatrix(vert);
      addRenderOrder(frag);
      addFeatureId(builder, false);
      addPickBufferOutputs(frag);
    }
  }
}

const positionTypes: PositionType[] = ["quantized", "unquantized"];

class SurfaceTechnique extends VariedTechnique {
  private static readonly _kOpaque = 0;
  private static readonly _kTranslucent = 1;
  private static readonly _kInstanced = 2;
  private static readonly _kAnimated = 4;
  private static readonly _kWiremesh = 8;
  private static readonly _kShadowable = 16;
  private static readonly _kThematic = 32;
  private static readonly _kFeature = 48;

  private static readonly _kEdgeTestNeeded = SurfaceTechnique._kFeature * 3; // only when hasFeatures
  private static readonly _kHilite = SurfaceTechnique._kEdgeTestNeeded + SurfaceTechnique._kFeature * 2;

  // Classifiers are never animated or instanced. They do support shadows, thematic display, and translucency.
  // There are 3 base variations - 1 per feature mode - each with translucent/shadowed/thematic variants; plus 1 for hilite.
  private static readonly _kClassified = SurfaceTechnique._kHilite + numHiliteVariants;

  // 3 base classified variations - 1 per feature mode.
  // Plus thematic variant of each and shadowable variant of each = 9
  // Plus translucent variant of each of those = 18
  // Plus 1 hilite shader = 19
  private static readonly _kUnquantized = SurfaceTechnique._kClassified + 19;

  public constructor(gl: WebGL2RenderingContext) {
    super(gl, SurfaceTechnique._kUnquantized * 2, true);

    for (const posType of positionTypes) {
      for (let instanced = IsInstanced.No; instanced <= IsInstanced.Yes; instanced++) {
        this.registerHilite(instanced, IsClassified.No, posType);
        for (let iAnimate = IsAnimated.No; iAnimate <= IsAnimated.Yes; iAnimate++) {
          for (let shadowable = IsShadowable.No; shadowable <= IsShadowable.Yes; shadowable++) {
            for (let wiremesh = IsWiremesh.No; wiremesh <= IsWiremesh.Yes; wiremesh++) {
              for (let thematic = IsThematic.No; thematic <= IsThematic.Yes; thematic++) {
                for (let edgeTestNeeded = IsEdgeTestNeeded.No; edgeTestNeeded <= IsEdgeTestNeeded.Yes; edgeTestNeeded++) {
                  for (const featureMode of featureModes) {
                    for (let iTranslucent = 0; iTranslucent <= 1; iTranslucent++) {
                      if (FeatureMode.None !== featureMode || IsEdgeTestNeeded.No === edgeTestNeeded) {
                        if (IsThematic.Yes === thematic && IsShadowable.Yes === shadowable)
                          continue; // currently this combination is disallowed.

                        const flags = new TechniqueFlags();
                        flags.reset(featureMode, instanced, shadowable, thematic, posType);
                        flags.isAnimated = iAnimate;
                        flags.isEdgeTestNeeded = edgeTestNeeded;
                        flags.isTranslucent = 1 === iTranslucent;
                        flags.isWiremesh = wiremesh;
                        this.registerShader(flags);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    for (const posType of positionTypes) {
      this.registerHilite(IsInstanced.No, IsClassified.Yes, posType);
      for (let translucent = 0; translucent < 2; translucent++) {
        for (let shadowable = IsShadowable.No; shadowable <= IsShadowable.Yes; shadowable++) {
          for (let thematic = IsThematic.No; thematic <= IsThematic.Yes; thematic++) {
            for (const featureMode of featureModes) {
              if (IsThematic.Yes === thematic && IsShadowable.Yes === shadowable)
                continue; // currently this combination is disallowed.

              const flags = new TechniqueFlags();
              flags.reset(featureMode, IsInstanced.No, shadowable, thematic, posType);
              flags.isClassified = IsClassified.Yes;
              flags.isTranslucent = (0 !== translucent);
              this.registerShader(flags);
            }
          }
        }
      }
    }

    this.finishConstruction();
  }

  protected get _debugDescription() { return "Surface"; }

  protected createBuilder(flags: TechniqueFlags, useLogZ = false): ProgramBuilder {
    if (flags.isHilite)
      return createSurfaceHiliter(flags.isInstanced, flags.isClassified, flags.positionType, useLogZ);

    const builder = createSurfaceBuilder(flags);
    if (flags.isClassified && flags.isTranslucent)
      addTranslucency(builder);

    return builder;
  }

  public computeShaderIndex(flags: TechniqueFlags): number {
    assert(!(flags.isThematic && flags.isShadowable));

    const idxOffset = flags.positionType === "unquantized" ? SurfaceTechnique._kUnquantized : 0;
    if (flags.isClassified) {
      assert(!flags.isAnimated);
      assert(!flags.isInstanced);
      assert(!flags.isEdgeTestNeeded);

      // First classified shader is for hilite
      if (flags.isHilite)
        return SurfaceTechnique._kClassified + idxOffset;

      // The rest are organized in 3 groups of 6 - one group per feature mode.
      // Each group contains opaque, translucent, opaque+thematic, translucent+thematic, opaque+shadowable, and translucent+shadowable variants.
      let baseIndex = SurfaceTechnique._kClassified + 1;
      if (flags.isTranslucent)
        baseIndex += 1;
      if (flags.isShadowable)
        baseIndex += 2;
      if (flags.isThematic)
        baseIndex += 4;

      const featureOffset = 6 * flags.featureMode;
      return baseIndex + featureOffset + idxOffset;
    } else if (flags.isHilite) {
      assert(flags.hasFeatures);
      return SurfaceTechnique._kHilite + flags.isInstanced + idxOffset;
    }

    assert(flags.hasFeatures || flags.isEdgeTestNeeded === IsEdgeTestNeeded.No);
    let index = flags.isTranslucent ? SurfaceTechnique._kTranslucent : SurfaceTechnique._kOpaque;
    index += SurfaceTechnique._kInstanced * flags.isInstanced;
    index += SurfaceTechnique._kAnimated * flags.isAnimated;
    index += SurfaceTechnique._kShadowable * flags.isShadowable;
    index += SurfaceTechnique._kThematic * flags.isThematic;
    index += SurfaceTechnique._kWiremesh * flags.isWiremesh;

    if (flags.isEdgeTestNeeded)
      index += SurfaceTechnique._kEdgeTestNeeded + (flags.featureMode - 1) * SurfaceTechnique._kFeature;
    else
      index += SurfaceTechnique._kFeature * flags.featureMode;

    return index + idxOffset;
  }
}

abstract class LinearTechnique extends VariedTechnique {
  protected registerLinearShaders(instanced: IsInstanced, posType: PositionType, animated = IsAnimated.No): void {
    for (const featureMode of featureModes) {
      for (const translucent of [false, true]) {
        const flags = new TechniqueFlags(translucent);
        flags.featureMode = featureMode;
        flags.isInstanced = instanced;
        flags.positionType = posType;
        flags.isAnimated = animated;
        this.registerShader(flags);
      }
    }
  }

  protected finishLinearBuilder(builder: ProgramBuilder, flags: TechniqueFlags, symbology: FeatureSymbologyOptions): ProgramBuilder {
    addUnlitMonochrome(builder.frag);
    // Translucent shaders need overrides but not element IDs.
    if (flags.featureMode === FeatureMode.Overrides)
      addFeatureSymbology(builder, flags.featureMode, symbology);
    else if (!flags.isTranslucent)
      addFeatureSymbology(builder, flags.featureMode, FeatureSymbologyOptions.None);

    if (flags.isTranslucent)
      addTranslucency(builder);
    else
      this.addFeatureId(builder, flags.featureMode);

    return builder;
  }
}

class PolylineOrPointStringTechnique extends LinearTechnique {
  private static readonly _kOpaque = 0;
  private static readonly _kTranslucent = 1;
  private static readonly _kInstanced = 2;
  private static readonly _kFeature = 4;
  private static readonly _kHilite = numFeatureVariants(PolylineOrPointStringTechnique._kFeature);
  private static readonly _kUnquantized = PolylineOrPointStringTechnique._kHilite + numHiliteVariants;

  public constructor(gl: WebGL2RenderingContext, private readonly _type: "Polyline" | "PointString") {
    super(gl, PolylineOrPointStringTechnique._kUnquantized * 2, _type === "Polyline");

    for (const posType of positionTypes) {
      for (let instanced = IsInstanced.No; instanced <= IsInstanced.Yes; instanced++) {
        this.registerHilite(instanced, IsClassified.No, posType);
        this.registerLinearShaders(instanced, posType);
      }
    }

    this.finishConstruction();
  }

  protected get _debugDescription() { return this._type; }

  protected createBuilder(flags: TechniqueFlags): ProgramBuilder {
    const isPolyline = this._type === "Polyline";
    if (flags.isHilite) {
      const createHiliter = isPolyline ? createPolylineHiliter : createPointStringHiliter;
      return createHiliter(flags.isInstanced, flags.positionType);
    }

    const create = isPolyline ? createPolylineBuilder : createPointStringBuilder;
    const symbology = isPolyline ? FeatureSymbologyOptions.Linear : FeatureSymbologyOptions.Point;
    return this.finishLinearBuilder(create(flags.isInstanced, flags.positionType), flags, symbology);
  }

  public computeShaderIndex(flags: TechniqueFlags): number {
    const idxOffset = flags.positionType === "unquantized" ? PolylineOrPointStringTechnique._kUnquantized : 0;
    if (flags.isHilite) {
      assert(flags.hasFeatures);
      return PolylineOrPointStringTechnique._kHilite + flags.isInstanced + idxOffset;
    }

    let index = flags.isTranslucent ? PolylineOrPointStringTechnique._kTranslucent : PolylineOrPointStringTechnique._kOpaque;
    index += PolylineOrPointStringTechnique._kFeature * flags.featureMode;
    index += PolylineOrPointStringTechnique._kInstanced * flags.isInstanced;
    return index + idxOffset;
  }
}

class EdgeTechnique extends LinearTechnique {
  private static readonly _kOpaque = 0;
  private static readonly _kTranslucent = 1;
  private static readonly _kAnimated = 2;
  private static readonly _kInstanced = 4;
  private static readonly _kFeature = 8;
  private static readonly _kUnquantized = numFeatureVariants(EdgeTechnique._kFeature);

  public constructor(gl: WebGL2RenderingContext, private readonly _type: EdgeBuilderType) {
    super(gl, EdgeTechnique._kUnquantized * 2);

    for (const posType of positionTypes) {
      for (let instanced = IsInstanced.No; instanced <= IsInstanced.Yes; instanced++) {
        for (let animated = IsAnimated.No; animated <= IsAnimated.Yes; animated++)
          this.registerLinearShaders(instanced, posType, animated);
      }
    }

    this.finishConstruction();
  }

  protected get _debugDescription() { return this._type; }

  protected createBuilder(flags: TechniqueFlags): ProgramBuilder {
    const builder = createEdgeBuilder(this._type, flags.isInstanced, flags.isAnimated, flags.positionType);
    return this.finishLinearBuilder(builder, flags, FeatureSymbologyOptions.Linear);
  }

  public computeShaderIndex(flags: TechniqueFlags): number {
    let index = flags.isTranslucent ? EdgeTechnique._kTranslucent : EdgeTechnique._kOpaque;
    index += EdgeTechnique._kFeature * flags.featureMode;
    if (flags.isAnimated)
      index += EdgeTechnique._kAnimated;

    if (flags.isInstanced)
      index += EdgeTechnique._kInstanced;

    if ("unquantized" === flags.positionType)
      index += EdgeTechnique._kUnquantized;

    return index;
  }
}

class PointCloudTechnique extends VariedTechnique {
  private static readonly _kHilite = 8;

  public constructor(gl: WebGL2RenderingContext) {
    super(gl, PointCloudTechnique._kHilite + 2);

    for (let classified = IsClassified.No; classified <= IsClassified.Yes; classified++) {
      this.registerHilite(IsInstanced.No, classified, "quantized");
      for (let thematic = IsThematic.No; thematic <= IsThematic.Yes; thematic++) {
        for (const featureMode of [FeatureMode.None, FeatureMode.Overrides]) {
          const flags = new TechniqueFlags();
          flags.reset(featureMode, IsInstanced.No, IsShadowable.No, thematic, "quantized");
          flags.isClassified = classified;
          this.registerShader(flags);
        }
      }
    }

    this.finishConstruction();
  }

  protected get _debugDescription() { return "PointCloud"; }

  protected createBuilder(flags: TechniqueFlags): ProgramBuilder {
    if (flags.isHilite)
      return createPointCloudHiliter(flags.isClassified);

    const builder = createPointCloudBuilder(flags.isClassified, flags.featureMode, flags.isThematic);
    if (FeatureMode.Overrides === flags.featureMode) {
      addUniformFeatureSymbology(builder, true);
      addColorOverrideMix(builder.vert);
      builder.vert.set(VertexShaderComponent.ApplyFeatureColor, mixFeatureColor);
    }

    this.addFeatureId(builder, flags.featureMode);
    return builder;
  }

  public computeShaderIndex(flags: TechniqueFlags): number {
    assert(flags.positionType === "quantized", "Unquantized point cloud positions not currently supported");
    if (flags.isHilite)
      return PointCloudTechnique._kHilite + flags.isClassified;
    else {
      let ndx = 0;
      if (flags.isClassified)
        ndx++;
      if (flags.featureMode !== FeatureMode.None)
        ndx += 2;
      if (flags.isThematic)
        ndx += 4;
      return ndx;
    }
  }
}

class RealityMeshTechnique extends VariedTechnique {
  private static readonly _numVariants = 194;

  public constructor(gl: WebGL2RenderingContext) {
    super(gl, RealityMeshTechnique._numVariants, true);

    this.registerHilite(IsInstanced.No, IsClassified.No, "quantized");
    this.registerHilite(IsInstanced.No, IsClassified.Yes, "quantized");
    for (let iClassified = IsClassified.No; iClassified <= IsClassified.Yes; iClassified++) {
      for (let iTranslucent = 0; iTranslucent <= 1; iTranslucent++) {
        for (let shadowable = IsShadowable.No; shadowable <= IsShadowable.Yes; shadowable++) {
          for (let thematic = IsThematic.No; thematic <= IsThematic.Yes; thematic++) {
            for (let wiremesh = IsWiremesh.No; wiremesh <= IsWiremesh.Yes; wiremesh++) {
              for (let enableAtmosphere = EnableAtmosphere.No; enableAtmosphere <= EnableAtmosphere.Yes; enableAtmosphere++) {
                for (const featureMode of featureModes) {
                  const flags = new TechniqueFlags();
                  flags.reset(featureMode, IsInstanced.No, shadowable, thematic, "quantized");
                  flags.isClassified = iClassified;
                  flags.isWiremesh = wiremesh;
                  flags.isTranslucent = 1 === iTranslucent;
                  flags.enableAtmosphere = enableAtmosphere;
                  this.registerShader(flags);
                }
              }
            }
          }
        }
      }
    }

    this.finishConstruction();
  }

  protected get _debugDescription() { return "RealityMesh"; }

  protected createBuilder(flags: TechniqueFlags): ProgramBuilder {
    if (flags.isHilite)
      return flags.isClassified ? createClassifierRealityMeshHiliter() : createRealityMeshHiliter();

    const builder = createRealityMeshBuilder(flags);
    if (flags.isTranslucent) {
      addShaderFlags(builder);
      addTranslucency(builder);
    } else
      this.addFeatureId(builder, flags.featureMode);

    return builder;
  }

  public computeShaderIndex(flags: TechniqueFlags): number {
    assert("quantized" === flags.positionType, "Unquantized reality mesh positions not currently supported.");

    if (flags.isHilite)
      return flags.isClassified ? 1 : 0;
    let ndx = 2;
    if (flags.isClassified)
      ndx++;
    if (flags.isShadowable)
      ndx += 2;
    if (flags.isTranslucent)
      ndx += 4;
    ndx += 8 * flags.featureMode;
    if (flags.isThematic)
      ndx += 24;
    if (flags.isWiremesh)
      ndx += 48;
    if (flags.enableAtmosphere)
      ndx += 96;
    return ndx;
  }
}

class SkySphereTechnique extends MultipleTechnique {
  public constructor(gl: WebGL2RenderingContext, private readonly _isGradient: boolean) {
    super(gl, 2, false);

    for (let enableAtmosphere = EnableAtmosphere.No; enableAtmosphere <= EnableAtmosphere.Yes; enableAtmosphere++) {
      const flags = new TechniqueFlags();
      flags.enableAtmosphere = enableAtmosphere;
      this.registerShader(flags);
    }

    this.finishConstruction();
  }

  protected buildProgram(flags: TechniqueFlags): ShaderProgram {
    const builder = createSkySphereBuilder(this._isGradient, flags);
    builder.setDebugDescription(`SkySphere-${this._isGradient ? "Gradient" : "Texture"}: ${flags.buildDescription()}`);
    return builder.buildProgram(this.gl);
  }

  public computeShaderIndex(flags: TechniqueFlags): number {
    let index = 0;
    if (flags.enableAtmosphere)
      index += 1 << 0;

    return index;
  }
}

interface PrioritizedShaderVariation {
  featureMode: FeatureMode;
  isInstanced: IsInstanced;
  isShadowable: IsShadowable;
  isEdgeTestedNeeded: IsEdgeTestNeeded;
  isTranslucent: boolean;
}

interface PrioritizedTechniqueOrShader {
  techniqueId: TechniqueId;
  specificShader?: PrioritizedShaderVariation; // if defined, only compile this specific shader variation for the technique; otherwise, compile all uncompiled shader variations for the technique
}

const techniquesByPriority: PrioritizedTechniqueOrShader[] = [
  // Compile these specific shader variations first because they seem most likely to be used immediately upon opening a file.
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.None, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.No, isTranslucent: false } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Pick, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.No, isTranslucent: false } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Pick, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.Yes, isTranslucent: false } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Overrides, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.No, isTranslucent: false } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Overrides, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.Yes, isTranslucent: false } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.None, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.No, isTranslucent: true } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Pick, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.No, isTranslucent: true } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Pick, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.Yes, isTranslucent: true } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Overrides, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.No, isTranslucent: true } },
  { techniqueId: TechniqueId.Surface, specificShader: { featureMode: FeatureMode.Overrides, isInstanced: IsInstanced.No, isShadowable: IsShadowable.No, isEdgeTestedNeeded: IsEdgeTestNeeded.Yes, isTranslucent: true } },

  // Next, compile all shaders in specific techniques.
  // Do surfaces first because (1) they are the most commonly used and (2) they take longer to compile.
  { techniqueId: TechniqueId.Surface },
  { techniqueId: TechniqueId.Edge },
  { techniqueId: TechniqueId.SilhouetteEdge },
  { techniqueId: TechniqueId.Polyline },
  { techniqueId: TechniqueId.PointString },
  { techniqueId: TechniqueId.PointCloud },
  { techniqueId: TechniqueId.RealityMesh },

  // The following techniques take a trivial amount of time to compile - do them last
  { techniqueId: TechniqueId.OITClearTranslucent },
  { techniqueId: TechniqueId.CopyPickBuffers },
  { techniqueId: TechniqueId.CopyColor },
  { techniqueId: TechniqueId.CopyColorNoAlpha },
  { techniqueId: TechniqueId.ClearPickAndColor },
  { techniqueId: TechniqueId.CompositeTranslucent },
  { techniqueId: TechniqueId.CompositeHilite },
  { techniqueId: TechniqueId.CompositeHiliteAndTranslucent },
  { techniqueId: TechniqueId.CompositeOcclusion },
  { techniqueId: TechniqueId.CompositeTranslucentAndOcclusion },
  { techniqueId: TechniqueId.CompositeHiliteAndOcclusion },
  { techniqueId: TechniqueId.CompositeAll },
  { techniqueId: TechniqueId.VolClassColorUsingStencil },
  { techniqueId: TechniqueId.EVSMFromDepth },
  { techniqueId: TechniqueId.SkyBox },
  { techniqueId: TechniqueId.SkySphereGradient },
  { techniqueId: TechniqueId.SkySphereTexture },
  { techniqueId: TechniqueId.AmbientOcclusion },
  { techniqueId: TechniqueId.Blur },
  { techniqueId: TechniqueId.BlurTestOrder },
  { techniqueId: TechniqueId.CombineTextures },
  { techniqueId: TechniqueId.VolClassCopyZ },
  { techniqueId: TechniqueId.VolClassSetBlend },
  { techniqueId: TechniqueId.VolClassBlend },
  { techniqueId: TechniqueId.Combine3Textures },
  { techniqueId: TechniqueId.PlanarGrid },
  { techniqueId: TechniqueId.EDLCalcBasic },
  { techniqueId: TechniqueId.EDLCalcFull },
  { techniqueId: TechniqueId.EDLFilter },
  { techniqueId: TechniqueId.EDLMix },
];
const numTechniquesByPriority = techniquesByPriority.length;

/** A collection of rendering techniques accessed by ID.
 * @internal
 */
export class Techniques implements WebGLDisposable {
  private readonly _list = new Array<Technique>(); // indexed by TechniqueId, which may exceed TechniqueId.NumBuiltIn for dynamic techniques.
  private readonly _dynamicTechniqueIds = new Map<string, TechniqueId>();
  private _warmup?: number;
  private _techniqueByPriorityIndex = 0;
  private _shaderIndex = 0;

  public static create(gl: WebGL2RenderingContext): Techniques {
    const techs = new Techniques();
    techs.initializeBuiltIns(gl);
    return techs;
  }

  public getTechnique(id: TechniqueId): Technique {
    assert(id < this._list.length, "technique index out of bounds");
    return this._list[id];
  }

  public get numTechniques(): number {
    return this._list.length;
  }

  public addDynamicTechnique(technique: Technique, name: string): TechniqueId {
    const id = this.getDynamicTechniqueId(name);
    if (undefined !== id)
      return id;

    const assigned = this._list.push(technique) - 1;
    this._dynamicTechniqueIds.set(name, assigned);
    return assigned;
  }

  public getDynamicTechniqueId(name: string): TechniqueId | undefined {
    return this._dynamicTechniqueIds.get(name);
  }

  /** Execute each command in the list */
  public execute(target: Target, commands: DrawCommands, renderPass: RenderPass) {
    assert(RenderPass.None !== renderPass, "invalid render pass");

    using executor = new ShaderProgramExecutor(target, renderPass);
    for (const command of commands)
      command.execute(executor);

    System.instance.frameBufferStack.markTargetsDirty();
  }

  /** Execute the commands for a single given classification primitive (the first 3 commands should be a push, the primitive, then a pop) */
  public executeForIndexedClassifier(target: Target, cmdsByIndex: DrawCommands, renderPass: RenderPass) {
    // ###TODO: Disable shadows. Probably in the ClassifierTileTree's ViewFlagOverrides.
    this.execute(target, cmdsByIndex, renderPass);
  }

  /** Draw a single primitive. Usually used for special-purpose rendering techniques. */
  public draw(params: DrawParams): void {
    const tech = this.getTechnique(params.geometry.techniqueId);
    const program = tech.getShader(params.target.useLogZ ? logZDefaultFlags : TechniqueFlags.defaults);

    using executor = new ShaderProgramExecutor(params.target, params.renderPass, program);
    assert(executor.isValid);
    if (executor.isValid) {
      executor.draw(params);
    }
    System.instance.frameBufferStack.markTargetsDirty();
  }

  public get isDisposed(): boolean { return 0 === this._list.length; }

  public [Symbol.dispose](): void {
    if (undefined !== this._warmup)
      cancelIdleCallback(this._warmup);
    this._warmup = undefined;
    for (const tech of this._list)
      dispose(tech);
    this._list.length = 0;
  }

  /** @deprecated in 5.0 - might be removed in next major version. Use [Symbol.dispose] instead. */
  public dispose(): void {
    this[Symbol.dispose]();
  }

  // Chiefly for tests - compiles all shader programs - more generally programs are compiled on demand.
  public compileShaders(): boolean {
    let allCompiled = true;

    for (const tech of this._list) {
      if (!tech.compileShaders())
        allCompiled = false;
    }

    return allCompiled;
  }

  private prioritizedShader(tech: Technique, variation: PrioritizedShaderVariation, useLogZ: boolean): ShaderProgram {
    const flags = scratchTechniqueFlags;
    flags.reset(variation.featureMode, variation.isInstanced, variation.isShadowable, IsThematic.No, "quantized");
    flags.isEdgeTestNeeded = variation.isEdgeTestedNeeded;
    flags.isTranslucent = variation.isTranslucent;
    flags.useLogZ = useLogZ;
    return tech.getShader(flags);
  }

  /** During loading, submit only the prioritized surface variants, including their pick and LogZ paths. */
  public warmUpSurfaces(gl: WebGL2RenderingContext): void {
    if (typeof requestIdleCallback !== "function" || !gl.getExtension("KHR_parallel_shader_compile"))
      return;

    let index = 0;
    const submit = (deadline: IdleDeadline) => {
      this._warmup = undefined;
      if (this.isDisposed || gl.isContextLost())
        return;

      do {
        const entry = techniquesByPriority[index++];
        if (!entry?.specificShader)
          return; // The rest of the list includes entire techniques. Keep those lazy.

        const tech = this.getTechnique(entry.techniqueId);
        this.prioritizedShader(tech, entry.specificShader, false).beginCompile();
        if (System.instance.supportsLogZBuffer)
          this.prioritizedShader(tech, entry.specificShader, true).beginCompile();
      } while (deadline.timeRemaining() > 2);

      this._warmup = requestIdleCallback(submit);
    };
    this._warmup = requestIdleCallback(submit);
  }

  /** Compile shader of next highest priority. Called when possible during an idle situation before any viewports exist. */
  public idleCompileNextShader(): boolean {
    let compileStatus = CompileStatus.Success;
    let wasPreviouslyCompiled = false;

    do {
      if (this._techniqueByPriorityIndex >= numTechniquesByPriority)
        return false;

      let shader: ShaderProgram;
      let numShaders = 0;

      const pTech = techniquesByPriority[this._techniqueByPriorityIndex];
      const tech = this._list[pTech.techniqueId];

      if (pTech.specificShader !== undefined) { // if this entry consists of a specific shader, just compile that
        shader = this.prioritizedShader(tech, pTech.specificShader, false);
      } else { // if this entry only contains a techniqueId, then compile all uncompiled shaders for that technique
        shader = tech.getShaderByIndex(this._shaderIndex);
        this._shaderIndex++;
        numShaders = tech.getShaderCount();
      }

      if (shader.isCompiled)
        wasPreviouslyCompiled = true;
      else {
        compileStatus = shader.compile();
        wasPreviouslyCompiled = false;
      }

      if (this._shaderIndex >= numShaders) {
        this._techniqueByPriorityIndex++;
        this._shaderIndex = 0;
      }
    } while (wasPreviouslyCompiled);

    return compileStatus === CompileStatus.Success;
  }

  /** For tests. */
  public forEachVariedProgram(func: (program: ShaderProgram) => void): void {
    for (const technique of this._list)
      if (technique instanceof VariedTechnique)
        technique.forEachProgram(func);
  }

  private constructor() { }

  private initializeBuiltIns(gl: WebGL2RenderingContext): void {
    this._list[TechniqueId.OITClearTranslucent] = new SingularTechnique(createClearTranslucentProgram(gl));
    this._list[TechniqueId.ClearPickAndColor] = new SingularTechnique(createClearPickAndColorProgram(gl));
    this._list[TechniqueId.CopyColor] = new SingularTechnique(createCopyColorProgram(gl));
    this._list[TechniqueId.CopyColorNoAlpha] = new SingularTechnique(createCopyColorProgram(gl, false));
    this._list[TechniqueId.CopyPickBuffers] = new SingularTechnique(createCopyPickBuffersProgram(gl));
    this._list[TechniqueId.EVSMFromDepth] = new SingularTechnique(createEVSMProgram(gl));
    this._list[TechniqueId.SkyBox] = new SingularTechnique(createSkyBoxProgram(gl));
    this._list[TechniqueId.SkySphereGradient] = new SkySphereTechnique(gl, true);
    this._list[TechniqueId.SkySphereTexture] = new SkySphereTechnique(gl, false);
    this._list[TechniqueId.AmbientOcclusion] = new LogZTechnique(gl, createAmbientOcclusionProgram);
    this._list[TechniqueId.Blur] = new SingularTechnique(createBlurProgram(gl, BlurType.NoTest));
    this._list[TechniqueId.BlurTestOrder] = new SingularTechnique(createBlurProgram(gl, BlurType.TestOrder));
    this._list[TechniqueId.CombineTextures] = new SingularTechnique(createCombineTexturesProgram(gl));
    this._list[TechniqueId.Combine3Textures] = new SingularTechnique(createCombine3TexturesProgram(gl));
    this._list[TechniqueId.Surface] = new SurfaceTechnique(gl);
    this._list[TechniqueId.Edge] = new EdgeTechnique(gl, "SegmentEdge");
    this._list[TechniqueId.SilhouetteEdge] = new EdgeTechnique(gl, "Silhouette");
    this._list[TechniqueId.Polyline] = new PolylineOrPointStringTechnique(gl, "Polyline");
    this._list[TechniqueId.PointString] = new PolylineOrPointStringTechnique(gl, "PointString");
    this._list[TechniqueId.PointCloud] = new PointCloudTechnique(gl);
    this._list[TechniqueId.RealityMesh] = new RealityMeshTechnique(gl);
    this._list[TechniqueId.PlanarGrid] = new LogZTechnique(gl, createPlanarGridProgram);
    this._list[TechniqueId.EDLCalcBasic] = new SingularTechnique(createEDLCalcBasicProgram(gl));
    this._list[TechniqueId.EDLCalcFull] = new SingularTechnique(createEDLCalcFullProgram(gl));
    this._list[TechniqueId.EDLFilter] = new SingularTechnique(createEDLFilterProgram(gl));
    this._list[TechniqueId.EDLMix] = new SingularTechnique(createEDLMixProgram(gl));

    this._list[TechniqueId.IndexedEdge] = new EdgeTechnique(gl, "IndexedEdge");

    this._list[TechniqueId.VolClassCopyZ] = new SingularTechnique(createVolClassCopyZProgram(gl));
    this._list[TechniqueId.VolClassSetBlend] = new SingularTechnique(createVolClassSetBlendProgram(gl));
    this._list[TechniqueId.VolClassBlend] = new SingularTechnique(createVolClassBlendProgram(gl));
    this._list[TechniqueId.VolClassColorUsingStencil] = new SingularTechnique(createVolClassColorUsingStencilProgram(gl));

    for (let compositeFlags = 1; compositeFlags <= 7; compositeFlags++) {
      const techId = computeCompositeTechniqueId(compositeFlags);
      this._list[techId] = new SingularTechnique(createCompositeProgram(compositeFlags, gl));
    }

    assert(this._list.length === TechniqueId.NumBuiltIn, "unexpected number of built-in techniques");
  }
}
