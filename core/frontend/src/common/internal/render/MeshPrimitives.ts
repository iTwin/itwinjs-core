/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { assert } from "@itwin/core-bentley";
import { AuxChannel, AuxChannelData, Point2d, Point3d, Range3d } from "@itwin/core-geometry";
import {
    ColorDef,
  ColorIndex, EdgeArgs, Feature, FeatureIndex, FeatureIndexType, FeatureTable, LinePixels, MeshEdges, MeshPolyline, MeshPolylineList,
  OctEncodedNormal, PolylineEdgeArgs, PolylineFlags, PolylineTypeFlags, QParams3d, QPoint3dList,
  SilhouetteEdgeArgs,
} from "@itwin/core-common";
import { ColorMap } from "./ColorMap";
import { DisplayParams } from "./DisplayParams";
import { MeshPointList, MeshPrimitiveType, Point3dList } from "./MeshPrimitive";
import { Triangle, TriangleList } from "./Primitives";
import { VertexKeyProps } from "./VertexKey";
import { MeshArgs } from "../../../render/MeshArgs";
import { PolylineArgs } from "../../../render/PolylineArgs";

export function createPolylineArgs(mesh: Mesh): PolylineArgs | undefined {
  if (!mesh.polylines || mesh.polylines.length === 0)
    return undefined;

  const polylines = [];
  for (const polyline of mesh.polylines)
    if (polyline.indices.length > 0)
      polylines.push(polyline.indices);

  if (polylines.length === 0)
    return undefined;

  const flags: PolylineFlags = {
    is2d: mesh.is2d,
    isPlanar: mesh.isPlanar,
    isDisjoint: mesh.type === MeshPrimitiveType.Point,
  };

  if (mesh.displayParams.regionEdgeType === DisplayParams.RegionEdgeType.Outline) {
    // This polyline is behaving as the edges of a region surface.
    if (!mesh.displayParams.gradient || mesh.displayParams.gradient.isOutlined)
      flags.type = PolylineTypeFlags.Edge;
    else
      flags.type = PolylineTypeFlags.Outline; // edges only displayed if fill undisplayed
  }

  const colors = new ColorIndex();
  mesh.colorMap.toColorIndex(colors, mesh.colors);

  const features = new FeatureIndex();
  mesh.toFeatureIndex(features);

  return {
    width: mesh.displayParams.width,
    linePixels: mesh.displayParams.linePixels,
    flags,
    polylines,
    points: mesh.points,
    colors,
    features,
    cumulativeDistances: mesh.cumulativeDistances,
  };
}

/** The vertices of the edges are shared with those of the surface. */
export class MeshArgsEdges {
  public edges = new EdgeArgs();
  public silhouettes = new SilhouetteEdgeArgs();
  public polylines = new PolylineEdgeArgs();
  public width = 0;
  public linePixels = LinePixels.Solid;
  public color?: ColorDef;

  public clear(): void {
    this.edges.clear();
    this.silhouettes.clear();
    this.polylines.clear();
    this.width = 0;
    this.linePixels = LinePixels.Solid;
  }
  public get isValid(): boolean { return this.edges.isValid || this.silhouettes.isValid || this.polylines.isValid; }
}

export function createMeshArgs(mesh: Mesh): MeshArgs | undefined {
  if (!mesh.triangles || mesh.triangles.isEmpty || mesh.points.length === 0)
    return undefined;

  const texture = mesh.displayParams.textureMapping?.texture;
  const useConstantLod = mesh.displayParams.textureMapping?.params?.useConstantLod;
  const constantLodParams = mesh.displayParams.textureMapping?.params?.constantLodParams;
  const textureMapping = texture && mesh.uvParams.length > 0 ? { texture, uvParams: mesh.uvParams, useConstantLod, constantLodParams } : undefined;

  const colors = new ColorIndex();
  mesh.colorMap.toColorIndex(colors, mesh.colors);

  const features = new FeatureIndex();
  mesh.toFeatureIndex(features);

  let edges;
  if (mesh.edges) {
    edges = new MeshArgsEdges();
    edges.width = mesh.edges.appearance?.width ?? mesh.displayParams.width;
    edges.linePixels = mesh.edges.appearance?.linePixels ?? mesh.displayParams.linePixels;
    edges.edges.init(mesh.edges);
    edges.silhouettes.init(mesh.edges);
    edges.color = mesh.edges.appearance?.color;

    edges.polylines.init(mesh.edges.polylineGroups);
  }

  return {
    vertIndices: mesh.triangles.indices,
    points: mesh.points,
    normals: !mesh.displayParams.ignoreLighting && mesh.normals.length > 0 ? mesh.normals : undefined,
    textureMapping,
    colors,
    features,
    material: mesh.displayParams.material,
    fillFlags: mesh.displayParams.fillFlags,
    isPlanar: mesh.isPlanar,
    is2d: mesh.is2d,
    hasBakedLighting: true === mesh.hasBakedLighting,
    isVolumeClassifier: true === mesh.isVolumeClassifier,
    edges,
    auxChannels: mesh.auxChannels,
  };
}

export class Mesh {
  private readonly _data: TriangleList | MeshPolylineList;
  public readonly points: MeshPointList;
  public readonly normals: OctEncodedNormal[] = [];
  public readonly uvParams: Point2d[] = [];
  public readonly colorMap: ColorMap = new ColorMap(); // used to be called ColorTable
  public colors: number[] = [];
  public cumulativeDistances?: Float32Array;
  public edges?: MeshEdges;
  public readonly features?: Mesh.Features;
  public readonly type: MeshPrimitiveType;
  public readonly is2d: boolean;
  public readonly isPlanar: boolean;
  public readonly hasBakedLighting: boolean;
  public readonly isVolumeClassifier: boolean;
  public displayParams: DisplayParams;
  private _auxChannels?: AuxChannel[];

  private constructor(props: Mesh.Props) {
    const { displayParams, features, type, range, is2d, isPlanar } = props;
    this._data = MeshPrimitiveType.Mesh === type ? new TriangleList() : [];
    this.displayParams = displayParams;
    this.features = features ? new Mesh.Features(features) : undefined;
    this.type = type;
    this.is2d = is2d;
    this.isPlanar = isPlanar;
    this.hasBakedLighting = (true === props.hasBakedLighting);
    this.isVolumeClassifier = (true === props.isVolumeClassifier);
    if (props.quantizePositions) {
      this.points = new QPoint3dList(QParams3d.fromRange(range));
    } else {
      const points = [] as unknown as Point3dList;
      points.range = range;
      const center = range.center;
      points.add = (pt: Point3d) => {
        // assert(range.containsPoint(pt)); rounding error triggers this sometimes...
        points.push(pt.minus(center));
      };
      this.points = points;
    }
  }

  public static create(props: Mesh.Props): Mesh { return new Mesh(props); }

  public get triangles(): TriangleList | undefined {
    return MeshPrimitiveType.Mesh === this.type ? this._data as TriangleList : undefined;
  }

  public get polylines(): MeshPolylineList | undefined {
    return MeshPrimitiveType.Mesh !== this.type ? this._data as MeshPolylineList : undefined;
  }

  public get auxChannels(): ReadonlyArray<AuxChannel> | undefined {
    return this._auxChannels;
  }

  public addAuxChannels(channels: ReadonlyArray<AuxChannel>, srcIndex: number): void {
    // The native version of this function appears to assume that all polyfaces added to the Mesh will have
    // the same number + type of aux channels.
    // ###TODO We should really produce a separate Mesh for each unique combination. For now just bail on mismatch.
    if (this._auxChannels) {
      if (this._auxChannels.length !== channels.length)
        return;

      for (let i = 0; i < channels.length; i++) {
        const src = channels[i];
        const dst = this._auxChannels[i];
        if (src.dataType !== dst.dataType || src.name !== dst.name || src.inputName !== dst.inputName)
          return;
      }
    }

    if (!this._auxChannels) {
      // Copy the channels, leaving each AuxData's values array empty.
      this._auxChannels = channels.map((x) => new AuxChannel(x.data.map((y) => new AuxChannelData(y.input, [])), x.dataType, x.name, x.inputName));
    }

    // Append the value at srcIndex from each source channel's data to our channels.
    for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
      const srcChannel = channels[channelIndex];
      const dstChannel = this._auxChannels[channelIndex];
      const dstIndex = dstChannel.valueCount;
      for (let dataIndex = 0; dataIndex < srcChannel.data.length; dataIndex++) {
        const dstData = dstChannel.data[dataIndex];
        dstData.copyValues(srcChannel.data[dataIndex], dstIndex, srcIndex, dstChannel.entriesPerValue);
      }
    }
  }

  public toFeatureIndex(index: FeatureIndex): void {
    if (undefined !== this.features)
      this.features.toFeatureIndex(index);
  }

  public toMeshArgs(): MeshArgs | undefined {
    return createMeshArgs(this);
  }

  public toPolylineArgs(): PolylineArgs | undefined {
    return createPolylineArgs(this);
  }

  public addPolyline(poly: MeshPolyline): void {
    const { type, polylines } = this;

    assert(MeshPrimitiveType.Polyline === type || MeshPrimitiveType.Point === type);
    assert(undefined !== polylines);

    if (MeshPrimitiveType.Polyline === type && poly.indices.length < 2)
      return;

    if (undefined !== polylines)
      polylines.push(poly);
  }

  public addTriangle(triangle: Triangle): void {
    const { triangles, type } = this;

    assert(MeshPrimitiveType.Mesh === type);
    assert(undefined !== triangles);

    if (undefined !== triangles)
      triangles.addTriangle(triangle);
  }

  public addVertex(props: VertexKeyProps): number {
    const { feature, position, normal, uvParam, fillColor } = props;

    this.points.add(position);

    if (undefined !== normal)
      this.normals.push(normal);

    if (undefined !== uvParam)
      this.uvParams.push(uvParam);

    if (feature) {
      assert(undefined !== this.features);
      this.features.add(feature, this.points.length);
    }

    // Don't allocate color indices until we have non-uniform colors
    if (0 === this.colorMap.length) {
      this.colorMap.insert(fillColor);
      assert(this.colorMap.isUniform);
      assert(0 === this.colorMap.indexOf(fillColor));
    } else if (!this.colorMap.isUniform || !this.colorMap.hasColor(fillColor)) {
      // Back-fill uniform value (index=0) for existing vertices if previously uniform
      if (0 === this.colors.length)
        this.colors.length = this.points.length - 1;

      this.colors.push(this.colorMap.insert(fillColor));
      assert(!this.colorMap.isUniform);
    }

    return this.points.length - 1;
  }
}

export namespace Mesh {
  export class Features {
    public readonly table: FeatureTable;
    public indices: number[] = [];
    public uniform = 0;
    public initialized = false;

    public constructor(table: FeatureTable) { this.table = table; }

    public add(feat: Feature, numVerts: number): void {
      const index = this.table.insert(feat);
      if (!this.initialized) {
        // First feature - uniform.
        this.uniform = index;
        this.initialized = true;
      } else if (0 < this.indices.length) {
        // Already non-uniform
        this.indices.push(index);
      } else {
        // Second feature - back-fill uniform for existing verts
        while (this.indices.length < numVerts - 1)
          this.indices.push(this.uniform);

        this.indices.push(index);
      }
    }

    public setIndices(indices: number[]) {
      this.indices.length = 0;
      this.uniform = 0;
      this.initialized = 0 < indices.length;

      assert(0 < indices.length);
      if (1 === indices.length)
        this.uniform = indices[0];
      else if (1 < indices.length)
        this.indices = indices;
    }

    public toFeatureIndex(output?: FeatureIndex): FeatureIndex {
      const index = output ?? new  FeatureIndex();
      if (!this.initialized) {
        index.type = FeatureIndexType.Empty;
      } else if (this.indices.length === 0) {
        index.type = FeatureIndexType.Uniform;
        index.featureID = this.uniform;
      } else {
        index.type = FeatureIndexType.NonUniform;
        index.featureIDs = new Uint32Array(this.indices);
      }

      return index;
    }
  }

  export interface Props {
    displayParams: DisplayParams;
    features?: FeatureTable;
    type: MeshPrimitiveType;
    range: Range3d;
    quantizePositions: boolean;
    is2d: boolean;
    isPlanar: boolean;
    hasBakedLighting?: boolean;
    isVolumeClassifier?: boolean;
  }
}

export class MeshList extends Array<Mesh> {
  public readonly features?: FeatureTable;
  public readonly range?: Range3d;
  constructor(features?: FeatureTable, range?: Range3d) {
    super();
    this.features = features;
    this.range = range;
  }

  /** Move a nonempty builder's meshes into local coordinates and return the translation back to model space. */
  public extractOrigin(): Point3d {
    const first = this[0].points;
    if (first instanceof QPoint3dList) {
      // Apply the common origin in the transform to avoid losing precision far from the origin.
      const origin = first.params.origin.clone();
      for (const { points } of this) {
        assert(points instanceof QPoint3dList && points.params.origin.isAlmostEqual(origin));
        points.params.origin.setZero();
      }

      return origin;
    }

    // Unquantized positions are already centered. All meshes share one range, so offset it just once.
    assert(() => this.every(({ points }) => !(points instanceof QPoint3dList) && points.range === this.range));
    const center = first.range.center;
    this.range?.low.subtractInPlace(center);
    this.range?.high.subtractInPlace(center);
    return center;
  }
}
