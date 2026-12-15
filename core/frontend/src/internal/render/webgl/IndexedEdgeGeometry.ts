/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert, dispose, expectDefined } from "@itwin/core-bentley";
import { EdgeAppearanceOverrides, RenderMode } from "@itwin/core-common";
import { RenderMemory } from "../../../render/RenderMemory";
import { TileContentStatistics } from "../TileContentStatistics";
import { TextureHandle } from "./Texture";
import { BufferHandle, BufferParameters, BuffersContainer } from "./AttributeBuffers";
import { WebGLDisposable } from "./Disposable";
import { MeshData } from "./MeshData";
import { MeshGeometry } from "./MeshGeometry";
import { AttributeMap } from "./AttributeMap";
import { TechniqueId } from "./TechniqueId";
import { GL } from "./GL";
import { System } from "./System";
import { Target } from "./Target";
import { ShaderProgramParams } from "./DrawCommand";
import { RenderOrder } from "./RenderFlags";
import { EdgeTable, IndexedEdgeParams } from "../../../common/internal/render/EdgeParams";
import { ColorInfo } from "./ColorInfo";
import { lineCodeFromLinePixels } from "../../../common/internal/render/LineCode";

/** @see [[EdgeTable]]
 * @internal
 */
export class EdgeLUT implements WebGLDisposable {
  private _texture?: TextureHandle;
  private _data?: Uint8Array;
  private readonly _width: number;
  private readonly _height: number;
  public readonly numSegments: number;
  public readonly silhouettePadding: number;

  public constructor(table: EdgeTable) {
    this._width = table.width;
    this._height = table.height;
    this.numSegments = table.numSegments;
    this.silhouettePadding = table.silhouettePadding;
    // A subarray can otherwise pin the entire decoded tile until edges are displayed.
    this._data = table.data.byteLength === table.data.buffer.byteLength ? table.data : table.data.slice();
  }

  public get texture(): TextureHandle { return expectDefined(this._texture); }
  public get isDisposed(): boolean { return !this._data && !this._texture; }

  public ensureTexture(): boolean {
    if (this._data) {
      this._texture = TextureHandle.createForData(this._width, this._height, this._data);
      if (this._texture)
        this._data = undefined;
    }
    return undefined !== this._texture;
  }

  public collectStatistics(stats: RenderMemory.Statistics): void {
    if (this._texture)
      stats.addEdgeTable(this._texture.bytesUsed);
    else if (this._data && stats instanceof TileContentStatistics)
      stats.addDeferredEdgeTable(this._data.byteLength);
  }

  public [Symbol.dispose](): void {
    this._data = undefined;
    this._texture = dispose(this._texture);
  }
}

/** @see [[IndexedEdgeParams]]
 * @internal
 */
export class IndexedEdgeGeometry extends MeshGeometry {
  private readonly _buffers: BuffersContainer;
  private readonly _indices?: BufferHandle;
  public get hasExplicitIndices() { return this._indices !== undefined; }
  private readonly _colorInfo: ColorInfo;
  private readonly _width: number;
  private readonly _lineCode: number;
  public readonly edgeLut: EdgeLUT;

  public get lutBuffers() { return this._buffers; }
  public override get asIndexedEdge() { return this; }

  private constructor(mesh: MeshData, indices: BufferHandle | undefined, numIndices: number, lut: EdgeLUT, appearance: EdgeAppearanceOverrides | undefined) {
    super(mesh, numIndices);
    this.edgeLut = lut;
    this._buffers = BuffersContainer.create();
    if (indices) {
      const attrPos = AttributeMap.findAttribute("a_pos", TechniqueId.IndexedEdge, false);
      assert(undefined !== attrPos);
      this._buffers.addBuffer(indices, [BufferParameters.create(attrPos.location, 3, GL.DataType.UnsignedByte, false, 0, 0, false)]);
      this._indices = indices;
    }

    this._colorInfo = appearance?.color ? ColorInfo.createFromColorDef(appearance.color) : mesh.lut.colorInfo;
    this._width = appearance?.width ?? mesh.edgeWidth;
    this._lineCode = appearance?.linePixels ? lineCodeFromLinePixels(appearance?.linePixels) : mesh.edgeLineCode;
  }

  public [Symbol.dispose](): void {
    dispose(this._buffers);
    dispose(this._indices);
    dispose(this.edgeLut);
  }

  public get isDisposed(): boolean {
    return this._buffers.isDisposed && (!this._indices || this._indices.isDisposed) && this.edgeLut.isDisposed;
  }

  public static create(mesh: MeshData, params: IndexedEdgeParams): IndexedEdgeGeometry | undefined {
    // Six consecutive vertices of a quad all address the same edge. Only upload a mapping for non-sequential edges.
    const { indices } = params;
    let indexBuffer;
    for (let i = 0; i < indices.length; i += 6) {
      if (indices.decodeIndex(i) * 6 !== i) {
        indexBuffer = BufferHandle.createArrayBuffer(indices.data);
        if (!indexBuffer)
          return undefined;

        break;
      }
    }

    return new IndexedEdgeGeometry(mesh, indexBuffer, indices.length, new EdgeLUT(params.edges), params.appearance);
  }

  public collectStatistics(stats: RenderMemory.Statistics): void {
    if (this._indices)
      stats.addIndexedEdges(this._indices.bytesUsed);
    this.edgeLut.collectStatistics(stats);
  }

  protected _draw(numInstances: number, instances?: BuffersContainer): void {
    const bufs = instances ?? this._buffers;
    bufs.bind();
    System.instance.drawArrays(GL.PrimitiveType.Triangles, 0, this._numIndices, numInstances);
    bufs.unbind();
  }

  protected _wantWoWReversal(): boolean { return true; }

  protected override _getLineCode(params: ShaderProgramParams): number {
    return params.target.computeEdgeLineCode(params.renderPass, this._lineCode);
  }

  protected override _getLineWeight(params: ShaderProgramParams): number {
    return params.target.computeEdgeWeight(params.renderPass, this._width);
  }

  public override getColor(target: Target) {
    return target.computeEdgeColor(this._colorInfo);
  }

  public get techniqueId() { return TechniqueId.IndexedEdge; }
  public override getPass(target: Target) { return this.computeEdgePass(target); }
  public get renderOrder() { return this.isPlanar ? RenderOrder.PlanarEdge : RenderOrder.Edge; }
  public override wantMonochrome(target: Target) { return target.currentViewFlags.renderMode === RenderMode.Wireframe; }
}
