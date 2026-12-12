/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { Gradient, PackedFeatureTable, QPoint3dList, RenderTexture } from "@itwin/core-common";
import { CustomGraphicBuilderOptions, GraphicBuilder, ViewportGraphicBuilderOptions } from "../../render/GraphicBuilder";
import { RenderGraphic } from "../../render/RenderGraphic";
import { RenderSystem } from "../../render/RenderSystem";
import { GeometryAccumulator } from "../../common/internal/render/GeometryAccumulator";
import { _accumulator, _implementationProhibited } from "../../common/internal/Symbols";
import { createGraphicTemplate, GraphicTemplateBatch } from "../../internal/render/GraphicTemplateImpl";
import { GraphicTemplate } from "../../render/GraphicTemplate";
import { RenderGeometry } from "./RenderGeometry";

/** @internal */
export class PrimitiveBuilder extends GraphicBuilder {
  public readonly [_implementationProhibited] = undefined;
  public readonly system: RenderSystem;
  public primitives: RenderGraphic[] = [];
  private readonly _options: CustomGraphicBuilderOptions | ViewportGraphicBuilderOptions;
  private readonly _viewIndependentOrigin?: Point3d;

  public constructor(system: RenderSystem, options: ViewportGraphicBuilderOptions | CustomGraphicBuilderOptions) {
    super(options);
    this.system = system;
    this._options = options;
    this._viewIndependentOrigin = options.viewIndependentOrigin?.clone();
  }

  public override finish(tolerance?: number): RenderGraphic {
    const template = this.toTemplate(false, tolerance);
    const graphic = this.system.createGraphicFromTemplate({ template });
    return graphic ?? this.system.createGraphicList([]);
  }

  public override finishTemplate(): GraphicTemplate {
    return this.toTemplate(true);
  }

  private toTemplate(noDispose: boolean, tolerance = this.computeTolerance()): GraphicTemplate {
    const accum = this[_accumulator];
    const result = this.saveToTemplate(tolerance, noDispose);
    accum.clear();

    return result ?? createGraphicTemplate({ nodes: [], noDispose });
  }

  public computeTolerance(accum: GeometryAccumulator = this[_accumulator]): number {
    return this._computeChordTolerance({
      graphic: this,
      computeRange: () => accum.geometries.computeRange(),
    });
  }

  protected override resolveGradient(gradient: Gradient.Symb): RenderTexture | undefined {
    return this.system.getGradientTexture(gradient, this.iModel);
  }

  private saveToTemplate(tolerance: number, noDispose: boolean): GraphicTemplate | undefined {
    const meshes = this[_accumulator].toMeshes(this, tolerance, this.pickable);
    if (0 === meshes.length)
      return undefined;

    const origin = meshes.extractOrigin();
    const geometry: RenderGeometry[] = [];
    for (const mesh of meshes) {
      const geom = this.system.createGeometryFromMesh(mesh, this._viewIndependentOrigin);
      if (geom)
        geometry.push(geom);
    }

    const transform = Transform.createTranslation(origin);
    // Unlike a worker description, a graphic batch needs its model-space range for locate.
    if (!(meshes[0].points instanceof QPoint3dList)) {
      meshes.range?.low.addInPlace(origin);
      meshes.range?.high.addInPlace(origin);
    }

    let batch: GraphicTemplateBatch | undefined;
    if (meshes.features?.anyDefined) {
      batch = {
        featureTable: PackedFeatureTable.pack(meshes.features),
        range: meshes.range ?? new Range3d(),
        options: this._options.pickable,
      };
    }

    return createGraphicTemplate({
      batch,
      nodes: [{ geometry, transform }],
      noDispose,
    });
  }
}
