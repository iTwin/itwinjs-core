/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { ArcType, BoundingSphere, Cartesian3, Color, ColorGeometryInstanceAttribute, ComponentDatatype, Geometry, GeometryAttribute, GeometryInstance, PolylineGeometry, PrimitiveType } from "@cesium/core";
import { BlendingState, PerInstanceColorAppearance, PointPrimitive, PolylineColorAppearance, Primitive } from "@cesium/engine";
import { ColorDef } from "@itwin/core-common";
import { Point3d } from "@itwin/core-geometry";
import { CesiumDecorationCollections } from "../CesiumScene.js";
import { DecorationEntry } from "./DecorationTypes.js";

/** How to draw a decoration graphic's geometry.
 * @internal
 */
export interface DecorationDrawArgs {
  /** Converts a point from the graphic's coordinate system to ECEF. */
  toCartesian(point: Point3d): Cartesian3;
  /** Draw on top of everything else, as iTwin.js does world and view overlays. */
  overlay: boolean;
  /** Device pixels per CSS pixel. Widths are in CSS pixels. */
  pixelRatio: number;
}

/** What Cesium draws for one decoration graphic.
 * @internal
 */
export interface CesiumDecoration {
  points: PointPrimitive[];
  primitives: Primitive[];
}

function toColor(color: ColorDef): Color {
  const { r, g, b, t } = color.colors;
  return Color.fromBytes(r, g, b, 255 - t);
}

function createRenderState(translucent: boolean, overlay: boolean) {
  return {
    depthTest: { enabled: !overlay },
    depthMask: !translucent,
    blending: translucent ? BlendingState.ALPHA_BLEND : BlendingState.DISABLED,
  };
}

function createPrimitive(geometryInstances: GeometryInstance[], lines: boolean, translucent: boolean, overlay: boolean): Primitive {
  const renderState = createRenderState(translucent, overlay);
  return new Primitive({
    geometryInstances,
    appearance: lines ? new PolylineColorAppearance({ translucent, renderState }) : new PerInstanceColorAppearance({ flat: true, translucent, renderState }),
    asynchronous: false,
    allowPicking: false,
  });
}

function createMesh(positions: Cartesian3[]): Geometry {
  const values = new Float64Array(positions.length * 3);
  positions.forEach((position, i) => values.set([position.x, position.y, position.z], i * 3));
  return new Geometry({
    attributes: { position: new GeometryAttribute({ componentDatatype: ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values }) } as any,
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: BoundingSphere.fromPoints(positions),
  });
}

/** Add to `collections` the Cesium primitives that draw `entries`.
 * @internal
 */
export function addDecoration(entries: DecorationEntry[], collections: CesiumDecorationCollections, args: DecorationDrawArgs): CesiumDecoration {
  const decoration: CesiumDecoration = { points: [], primitives: [] };
  const lines: GeometryInstance[] = [];
  const meshes: GeometryInstance[] = [];

  // An overlay is drawn with the translucent geometry, which is after everything opaque.
  let translucentLines = args.overlay;
  let translucentMeshes = args.overlay;

  for (const entry of entries) {
    const color = toColor(entry.color);
    const translucent = color.alpha < 1;
    const attributes = { color: ColorGeometryInstanceAttribute.fromColor(color) };
    const positions = entry.points.map((point) => args.toCartesian(point));

    switch (entry.kind) {
      case "points":
        for (const position of positions) {
          decoration.points.push(collections.pointCollection.add({
            position,
            color,
            pixelSize: Math.max(1, entry.width) * args.pixelRatio,
            disableDepthTestDistance: args.overlay ? Number.POSITIVE_INFINITY : 0,
          }));
        }
        break;
      case "line": {
        const distinct = positions.filter((position, i) => 0 === i || !Cartesian3.equals(position, positions[i - 1]));
        if (distinct.length < 2)
          break;

        translucentLines ||= translucent;
        lines.push(new GeometryInstance({
          geometry: new PolylineGeometry({ positions: distinct, width: Math.max(1, entry.width) * args.pixelRatio, arcType: ArcType.NONE, vertexFormat: PolylineColorAppearance.VERTEX_FORMAT }),
          attributes,
        }));
        break;
      }
      case "mesh":
        translucentMeshes ||= translucent;
        meshes.push(new GeometryInstance({ geometry: createMesh(positions), attributes }));
        break;
    }
  }

  // Meshes first, so that a region's outline is drawn over its fill.
  if (meshes.length > 0)
    decoration.primitives.push(collections.primitivesCollection.add(createPrimitive(meshes, false, translucentMeshes, args.overlay)));

  if (lines.length > 0)
    decoration.primitives.push(collections.primitivesCollection.add(createPrimitive(lines, true, translucentLines, args.overlay)));

  return decoration;
}

/** Remove and destroy what [[addDecoration]] added.
 * @internal
 */
export function removeDecoration(decoration: CesiumDecoration, collections: CesiumDecorationCollections): void {
  for (const point of decoration.points)
    collections.pointCollection.remove(point);

  for (const primitive of decoration.primitives)
    collections.primitivesCollection.remove(primitive);
}
