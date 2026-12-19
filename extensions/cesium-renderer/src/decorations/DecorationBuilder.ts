/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { FillFlags, Gradient, GraphicParams } from "@itwin/core-common";
import { _implementationProhibited, CustomGraphicBuilderOptions, GraphicBuilder, GraphicTemplate, RenderGraphic, ViewportGraphicBuilderOptions } from "@itwin/core-frontend";
import { Angle, Arc3d, LineSegment3d, LineString3d, Loop, Path, Point3d, Polyface, PolyfaceBuilder, SolidPrimitive, StrokeOptions, SweepContour } from "@itwin/core-geometry";
import { CesiumGraphic } from "../Graphic.js";
import { DecorationEntry } from "./DecorationTypes.js";

const templateEntries = new WeakMap<GraphicTemplate, DecorationEntry[]>();

/** The geometry captured by the builder that produced `template`.
 * @internal
 */
export function getTemplateEntries(template: GraphicTemplate): DecorationEntry[] {
  return templateEntries.get(template) ?? [];
}

function createStrokeOptions(): StrokeOptions {
  // An angle, not a chord height, because a builder's placement may scale its geometry.
  const options = new StrokeOptions();
  options.angleTol = Angle.createDegrees(7.5);
  return options;
}

/** Reduces the geometry added to it to points, lines and triangles in the builder's coordinate system, for Cesium to draw.
 * ###TODO Line patterns, gradients, materials, textures and lighting are ignored.
 * @internal
 */
export class CesiumDecorationBuilder extends GraphicBuilder {
  public override readonly [_implementationProhibited] = undefined;
  private readonly _entries: DecorationEntry[] = [];
  private _params = new GraphicParams();

  public constructor(options: ViewportGraphicBuilderOptions | CustomGraphicBuilderOptions) {
    super(options);
  }

  protected override resolveGradient(_gradient: Gradient.Symb): undefined {
    return undefined;
  }

  public override activateGraphicParams(graphicParams: GraphicParams): void {
    super.activateGraphicParams(graphicParams);
    this._params = graphicParams.clone();
  }

  // The 2d variants, and the other ways to add geometry, are implemented by the base class in terms of the functions below.

  public override addPointString(points: Point3d[]): void {
    if (points.length > 0)
      this._entries.push({ kind: "points", points: this.place(points), color: this._params.lineColor, width: this._params.rasterWidth });
  }

  public override addLineString(points: Point3d[]): void {
    if (2 === points.length && points[0].isAlmostEqual(points[1]))
      this.addPointString([points[0]]);
    else if (points.length > 1)
      this._entries.push({ kind: "line", points: this.place(points), color: this._params.lineColor, width: this._params.rasterWidth, linePixels: this._params.linePixels });
  }

  public override addShape(points: Point3d[]): void {
    this.addLoop(Loop.create(LineString3d.create(points)));
  }

  public override addArc(arc: Arc3d, isEllipse: boolean, filled: boolean): void {
    if (!isEllipse && !filled) {
      this.addPath(Path.create(arc));
      return;
    }

    const loop = Loop.create(arc);
    if (!isEllipse && !arc.sweep.isFullCircle)
      loop.children.push(LineSegment3d.create(arc.startPoint(), arc.endPoint()));

    this.addLoop(loop);
  }

  public override addPath(path: Path): void {
    const strokes = path.getPackedStrokes(createStrokeOptions());
    if (strokes)
      this.addLineString(strokes.getPoint3dArray());
  }

  public override addLoop(loop: Loop): void {
    const options = createStrokeOptions();
    const builder = PolyfaceBuilder.create(options);
    SweepContour.createForLinearSweep(loop)?.emitFacets(builder, false);
    this.addPolyface(builder.claimPolyface());

    // As in iTwin.js, a region whose fill differs from its line color is outlined, unless it is a blanking fill.
    const isBlanking = FillFlags.Blanking === (this._params.fillFlags & FillFlags.Blanking);
    if (!isBlanking && !this._params.fillColor.equals(this._params.lineColor)) {
      const strokes = loop.getPackedStrokes(options);
      if (strokes)
        this.addLineString(strokes.getPoint3dArray());
    }
  }

  public override addPolyface(polyface: Polyface, _filled = false): void {
    const points: Point3d[] = [];
    const visitor = polyface.createVisitor(0);
    while (visitor.moveToNextFacet()) {
      for (let i = 1; i + 1 < visitor.point.length; i++)
        points.push(visitor.point.getPoint3dAtUncheckedPointIndex(0), visitor.point.getPoint3dAtUncheckedPointIndex(i), visitor.point.getPoint3dAtUncheckedPointIndex(i + 1));
    }

    if (points.length > 0)
      this._entries.push({ kind: "mesh", points: this.place(points), color: this._params.fillColor });
  }

  public override addSolidPrimitive(primitive: SolidPrimitive): void {
    const builder = PolyfaceBuilder.create(createStrokeOptions());
    builder.addGeometryQuery(primitive);
    this.addPolyface(builder.claimPolyface());
  }

  public override finish(): RenderGraphic {
    return new CesiumGraphic(this._entries);
  }

  public override finishTemplate(): GraphicTemplate {
    const template = {} as GraphicTemplate;
    templateEntries.set(template, this._entries);
    return template;
  }

  private place(points: Point3d[]): Point3d[] {
    return this.placement.multiplyPoint3dArray(points);
  }
}
