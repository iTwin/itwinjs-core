/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from "vitest";
import { ByteStream } from "@itwin/core-bentley";
import { GltfV2ChunkTypes, GltfVersions, RealityModelDisplaySettings, TileFormat, TileReadStatus } from "@itwin/core-common";
import { Angle, Matrix3d, Point3d, PolyfaceBuilder, Range3d, StrokeOptions, Transform } from "@itwin/core-geometry";
import { IModelConnection } from "../../IModelConnection";
import { IModelApp } from "../../IModelApp";
import { HitDetail, HitPriority, HitSource } from "../../HitDetail";
import { MockRender } from "../../internal/render/MockRender";
import { RealityDataSource } from "../../RealityDataSource";
import { RenderMemory } from "../../render/RenderMemory";
import {
  B3dmReader, BatchedTileIdMap, GltfGraphicsReader, RealityTile, RealityTileGeometry, RealityTileLoader, RealityTileTree, RealityTreeReference,
  Tile, TileDrawArgs, TileLoadPriority, TileRequest, TileRequestChannel, TileTreeLoadStatus, TraversalSelectionContext,
} from "../../tile/internal";
import { createBlankConnection } from "../createBlankConnection";
import { testBlankViewportAsync } from "../openBlankViewport";

class TestRealityTile extends RealityTile {
  private readonly _contentSize: number;
  public visible = true;
  public override transformToRoot?: Transform | undefined;

  public constructor(tileTree: RealityTileTree, contentSize: number, reprojectTransform?: Transform, transformToRoot?: Transform, contentUrl?: string) {
    super({
      contentId: contentSize.toString(),
      range: new Range3d(0, 0, 0, 1, 1, 1),
      maximumSize: 42,
      contentUrl,
    }, tileTree);

    this._contentSize = contentSize;

    if (contentSize === 0)
      this.setIsReady();

    this._reprojectionTransform = reprojectTransform;
    this.transformToRoot = transformToRoot;
  }

  protected override _loadChildren(resolve: (children: Tile[] | undefined) => void): void {
    resolve([]);
  }

  public override get channel() {
    return IModelApp.tileAdmin.channels.getForHttp("test-tile");
  }

  public override async requestContent(): Promise<TileRequest.Response> {
    return Promise.resolve("root tile content");
  }

  public computeBytesUsed(): number {
    const stats = new RenderMemory.Statistics();
    this.collectStatistics(stats);
    return stats.totalBytes;
  }
}

class TestRealityTileLoader extends RealityTileLoader {
  public get priority(): TileLoadPriority { return TileLoadPriority.Primary; }
  public get clipLowResolutionTiles(): boolean { return true; }
  protected _applyLights = false;

  public constructor() {
    super();
  }

  public get maxDepth(): number { return 1; }
  public get minDepth(): number { return 0; }

  public isTileAvailable(_tile: RealityTile): boolean {
    return true; // For testing, assume all tiles are available
  }

  public async requestTileContent(_tile: TestRealityTile, _isCanceled: () => boolean): Promise<TileRequest.Response> {
    if (_isCanceled())
      return undefined;
    return Promise.resolve("content");
  }

  public override async loadChildren(_tile: RealityTile): Promise<Tile[] | undefined> {
    return new Promise((resolve) => {
      // Simulate loading children by resolving with an empty array
      resolve([]);
    });
  }

  public override getRequestChannel(_tile: Tile): TileRequestChannel {
    // For testing, return a channel that does not require any special handling
    return IModelApp.tileAdmin.channels.getForHttp("test-tile");
  }
}

class TestRealityTree extends RealityTileTree {
  private static _nextId = 0;
  public readonly treeId: number;
  public readonly contentSize: number;
  protected override readonly _rootTile: TestRealityTile;

  public constructor(contentSize: number, iModel: IModelConnection, loader: TestRealityTileLoader, reprojectGeometry: boolean, reprojectTransform?: Transform, iModelTransform?: Transform, baseUrl?: string, contentUrl?: string) {
    super({
      loader,
      rootTile: {
        contentId: contentSize.toString(),
        range: new Range3d(0, 0, 0, 1, 1, 1),
        maximumSize: 42,
      },
      id: (++TestRealityTree._nextId).toString(),
      modelId: "0",
      location: iModelTransform ?? Transform.createIdentity(),
      priority: TileLoadPriority.Primary,
      iModel,
      gcsConverterAvailable: false,
      reprojectGeometry,
      rootToEcef: Transform.createIdentity(),
      baseUrl,
    });

    this.treeId = TestRealityTree._nextId;
    this.contentSize = contentSize;

    this._rootTile = new TestRealityTile(this, contentSize, reprojectTransform, undefined, contentUrl);
  }

  public override get rootTile(): TestRealityTile { return this._rootTile; }
  public override get is3d() { return true; }
  public override get maxDepth() { return 1; }
  public override get viewFlagOverrides() { return { }; }

  protected override _selectTiles(args: TileDrawArgs): Tile[] {
    const tiles = [];
    const tile = this.rootTile;
    if (tile.visible) {
      if (tile.isReady)
        tiles.push(tile);
      else
        args.insertMissing(tile);
    }

    return tiles;
  }

  public override draw(args: TileDrawArgs) {
    const tiles = this.selectTiles(args);
    for (const tile of tiles)
      tile.drawGraphics(args);

    args.drawGraphics();
  }

  public override prune() { }
}

class TestB3dmReader extends B3dmReader {
  public override async readGltfAndCreateGeometry(transformToRoot?: Transform, _needNormals?: boolean, _needParams?: boolean): Promise<RealityTileGeometry> {
    // Create mock geometry data with a simple polyface
    const options = StrokeOptions.createForFacets();
    const polyBuilder = PolyfaceBuilder.create(options);
    polyBuilder.addPolygon([
      Point3d.create(0, 0, 0),
      Point3d.create(1, 0, 0),
      Point3d.create(1, 1, 0)
    ]);
    let originalPolyface = polyBuilder.claimPolyface();
    if (transformToRoot) {
      originalPolyface = originalPolyface.cloneTransformed(transformToRoot);
    }
    const mockGeometry = { polyfaces: [originalPolyface] };
    return mockGeometry;
  }
}

/** Creates a minimal valid GLB (binary glTF) for testing. */
function createMinimalGlb(): Uint8Array {
  const json = JSON.stringify({ asset: { version: "2.0" }, meshes: [] });
  const jsonBytes = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
  const numBytes = 12 + 8 + jsonBytes.length; // header + JSON chunk header + JSON data

  const glb = new Uint8Array(numBytes);
  const view = new DataView(glb.buffer);

  view.setUint32(0, TileFormat.Gltf, true);
  view.setUint32(4, GltfVersions.Version2, true);
  view.setUint32(8, numBytes, true);

  view.setUint32(12, jsonBytes.length, true);
  view.setUint32(16, GltfV2ChunkTypes.JSON, true);
  glb.set(jsonBytes, 20);

  return glb;
}

/** Creates a minimal JSON-text glTF (a `.gltf` file rather than a binary `.glb`) for testing. */
function createJsonGltf(): Uint8Array {
  const json = JSON.stringify({ asset: { version: "2.0" }, meshes: [] });
  return new TextEncoder().encode(json);
}

function expectPointToEqual(point: Point3d, x: number, y: number, z: number) {
  expect(point.x).toEqual(x);
  expect(point.y).toEqual(y);
  expect(point.z).toEqual(z);
}

let imodel: IModelConnection;
let reader: TestRealityTileLoader;
let reprojectionTransform: Transform;
let streamBuffer: ByteStream;
let createGeometrySpy: MockInstance;

beforeEach(async () => {
  await MockRender.App.startup();
  IModelApp.stopEventLoop();
  imodel = createBlankConnection("imodel");
  reader = new TestRealityTileLoader();
  reprojectionTransform = Transform.createTranslationXYZ(5, 5, 5);

  // Create a ByteStream with B3dm format header
  const buffer = new Uint8Array(16);
  const view = new DataView(buffer.buffer);
  view.setUint32(0, TileFormat.B3dm, true);
  streamBuffer = ByteStream.fromUint8Array(buffer);

  const b3dmProps = { version: 1, glTF: {}, yAxisUp: true };
  const testReader = new TestB3dmReader(b3dmProps, imodel, "0", true, IModelApp.renderSystem, Range3d.createNull(), true, 0);

  vi.spyOn(B3dmReader, "create").mockReturnValue(testReader);
  createGeometrySpy = vi.spyOn(testReader, "readGltfAndCreateGeometry");
});

afterEach(async () => {
  await imodel.close();
  if (IModelApp.initialized)
    await MockRender.App.shutdown();

  vi.restoreAllMocks();
});

describe("Reality tree tooltip", () => {
  it("renders the model name and batch metadata as literal text", async () => {
    await testBlankViewportAsync(async (vp) => {
      const name = "<strong>Reality model</strong>";
      const property = "<b>Parcel</b>";
      const value = "<em>42</em>";
      const batches = new BatchedTileIdMap(vp.iModel);
      const sourceId = batches.getBatchId({ [property]: value });
      vi.spyOn(reader, "getBatchIdMap").mockReturnValue(batches);
      const loader = Object.assign(reader, { tree: { dataSource: { realityDataType: undefined } } });
      using tree = new TestRealityTree(0, vp.iModel, loader, false);
      const ref = new RealityTreeReference({
        iModel: vp.iModel,
        source: vp.displayStyle,
        modelId: tree.modelId,
        rdSourceKey: RealityDataSource.createKeyFromUrl("https://test.invalid/tileset.json"),
        name,
        getDisplaySettings: () => RealityModelDisplaySettings.defaults,
      });
      vi.spyOn(ref, "treeOwner", "get").mockReturnValue({
        iModel: vp.iModel,
        tileTree: tree,
        loadStatus: TileTreeLoadStatus.Loaded,
        load: () => tree,
        loadTree: async () => tree,
        [Symbol.dispose]: () => {},
      });

      const point = Point3d.createZero();
      const hit = new HitDetail({ viewport: vp, sourceId, testPoint: point, hitPoint: point, hitSource: HitSource.MotionLocate, priority: HitPriority.NonPlanarSurface, distXY: 0, distFraction: 0 });
      const tooltip = await ref.getToolTip(hit);
      if (!(tooltip instanceof HTMLElement))
        throw new Error("Expected an HTML reality tree tooltip");

      expect(tooltip.textContent).toContain(name);
      expect(tooltip.textContent).toContain(`${property}: ${JSON.stringify(value)}`);
      expect(Array.from(tooltip.children, (child) => child.tagName)).toEqual(["BR"]);
    });
  });
});

describe("RealityTile", () => {
  it("protects selected tiles by identity and preloads missing siblings in traversal order", () => {
    using tree = new TestRealityTree(0, imodel, reader, false);
    const args = { markUsed: vi.fn() } as unknown as TileDrawArgs;
    const selected = Array.from({ length: 128 }, () => new TestRealityTile(tree, 0));
    const first = new TestRealityTile(tree, 1);
    const second = new TestRealityTile(tree, 2);
    const branch = new TestRealityTile(tree, 0);
    vi.spyOn(branch, "realityChildren", "get").mockReturnValue([first, selected[127], second]);
    vi.spyOn(tree.rootTile, "realityChildren", "get").mockReturnValue([...selected.slice(0, -1), branch]);

    const context = new TraversalSelectionContext([...selected, selected[0]], []);
    expect(tree.rootTile.preloadProtectedTiles(args, context)).toBe(true);
    expect([...context.preloaded]).toEqual([first, second]);
    expect(context.missing).toEqual([first, second]);
    expect(context.selected).toEqual([...selected, selected[0]]);
    expect(new TestRealityTile(tree, 0).preloadProtectedTiles(args, context)).toBe(false);

    const empty = new TraversalSelectionContext([], []);
    expect(tree.rootTile.preloadProtectedTiles(args, empty)).toBe(true);
    expect([...empty.preloaded]).toEqual([tree.rootTile]);
    expect(empty.missing).toEqual([]);
  });

  it("should apply reprojection transform to geometry in loadGeometryFromStream", async () => {
    // Create a test tree with reprojectGeometry = true
    const tree = new TestRealityTree(0, imodel, reader, true, reprojectionTransform);
    const tile = tree.rootTile;
    const result = await reader.loadGeometryFromStream(tile, streamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);

    if (result.geometry?.polyfaces) {
      const polyface = result.geometry.polyfaces[0];
      const points = polyface.data.point.getPoint3dArray();

      // Check that the points have been reprojected
      expectPointToEqual(points[0], 5, 5, 5);
      expectPointToEqual(points[1], 6, 5, 5);
      expectPointToEqual(points[2], 6, 6, 5);
    }
  });

  it("should not apply reprojection transform when reprojectGeometry is false", async () => {
    // Create a test tree with reprojectGeometry = false
    const tree = new TestRealityTree(0, imodel, reader, false, reprojectionTransform);
    const tile = tree.rootTile;
    const result = await reader.loadGeometryFromStream(tile, streamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);

    if (result.geometry?.polyfaces) {
      const polyface = result.geometry.polyfaces[0];
      const points = polyface.data.point.getPoint3dArray();

      // Check that the points have not been reprojected
      expectPointToEqual(points[0], 0, 0, 0);
      expectPointToEqual(points[1], 1, 0, 0);
      expectPointToEqual(points[2], 1, 1, 0);
    }
  });

  it("should not apply reprojection transform when no transform is present", async () => {
    // Create a test tree with reprojectGeometry = true but no reprojection transform
    const tree = new TestRealityTree(0, imodel, reader, true, undefined);
    const tile = tree.rootTile;
    const result = await reader.loadGeometryFromStream(tile, streamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);

    if (result.geometry?.polyfaces) {
      const polyface = result.geometry.polyfaces[0];
      const points = polyface.data.point.getPoint3dArray();

      // Check that the points have not been reprojected
      expectPointToEqual(points[0], 0, 0, 0);
      expectPointToEqual(points[1], 1, 0, 0);
      expectPointToEqual(points[2], 1, 1, 0);
    }
  });

  it("should not apply reprojection transform twice", async () => {
    // Create a test tree with reprojectGeometry = true
    const tree = new TestRealityTree(0, imodel, reader, true, reprojectionTransform);
    const tile = tree.rootTile;

    // Loop to call loadGeometryFromStream twice
    for (let i = 0; i < 2; i++) {
      const result = await reader.loadGeometryFromStream(tile, streamBuffer, IModelApp.renderSystem);

      expect(result.geometry).to.not.be.undefined;
      expect(result.geometry?.polyfaces).to.have.length(1);

      if (result.geometry?.polyfaces) {
        const polyface = result.geometry.polyfaces[0];
        const points = polyface.data.point.getPoint3dArray();

        // Check that the points have been reprojected only once
        expectPointToEqual(points[0], 5, 5, 5);
        expectPointToEqual(points[1], 6, 5, 5);
        expectPointToEqual(points[2], 6, 6, 5);
      }
    }
  });
});

describe("RealityTileLoader", () => {
  it("when loading geometry should apply both tile tree's iModelTransform and tile's transformToRoot", async () => {
    const tree = new TestRealityTree(0, imodel, reader, false, undefined, Transform.createTranslationXYZ(2, 2, 2));
    const tile = tree.rootTile;
    tile.transformToRoot = Transform.createTranslationXYZ(10, 10, 10);

    const expectedTransform = Transform.createTranslationXYZ(2, 2, 2).multiplyTransformTransform(Transform.createTranslationXYZ(10, 10, 10));
    await reader.loadGeometryFromStream(tile, streamBuffer, IModelApp.renderSystem);

    expect(createGeometrySpy).toHaveBeenCalledOnce();

    const geometryTransform = createGeometrySpy.mock.calls[0][0];
    expect(geometryTransform).toEqual(expectedTransform);
  });

  it("when loading geometry should use only iModelTransform when transformToRoot is undefined", async () => {
    const tree = new TestRealityTree(0, imodel, reader, false, undefined, Transform.createTranslationXYZ(2, 2, 2));
    const tile = tree.rootTile;
    tile.transformToRoot = undefined;

    const expectedTransform = Transform.createTranslationXYZ(2, 2, 2);
    await reader.loadGeometryFromStream(tile, streamBuffer, IModelApp.renderSystem);

    expect(createGeometrySpy).toHaveBeenCalledOnce();

    const geometryTransform = createGeometrySpy.mock.calls[0][0];
    expect(geometryTransform).toEqual(expectedTransform);
  });

  it("should apply reprojection transform correctly when tile tree's CRS differs from iModel CRS", async () => {
    // iModelTransform: 90 degree rotation around Z, scale by 2, translate by (10, 20, 30)
    const rotation = Matrix3d.createRotationAroundAxisIndex(2, Angle.createDegrees(90));
    const rotationAndScale = rotation.scale(2);
    const iModelTransform = Transform.createOriginAndMatrix(Point3d.create(10, 20, 30), rotationAndScale);

    // Reprojection transform: translation of (1, 0, 0) in root tile CRS
    const reprojectTransform = Transform.createTranslationXYZ(1, 0, 0);

    const tree = new TestRealityTree(0, imodel, reader, true, reprojectTransform, iModelTransform);
    const result = await reader.loadGeometryFromStream(tree.rootTile, streamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);

    if (result.geometry?.polyfaces) {
      const polyface = result.geometry.polyfaces[0];
      const points = polyface.data.point.getPoint3dArray();

      // Step 1: readGltfAndCreateGeometry applies iModelTransform to original points
      // 90 degree rotation around Z + scale 2: (x,y,z) → (-2y, 2x, 2z) + origin (10,20,30)
      // (0,0,0) → (10,20,30), (1,0,0) → (10,22,30), (1,1,0) → (8,22,30)
      //
      // Step 2: Conjugated reprojection: iModelTransform * xForm * iModelTransform.inverse()
      // xForm Translation(1,0,0) in root tile CRS → (0,2,0) in iModel CRS after conjugation
      // Final: (10,22,30), (10,24,30), (8,24,30)
      expectPointToEqual(points[0], 10, 22, 30);
      expectPointToEqual(points[1], 10, 24, 30);
      expectPointToEqual(points[2], 8, 24, 30);
    }
  });

  it("should apply reprojection transform correctly when tile tree's iModelTransform is identity", async () => {
    const iModelTransform = Transform.createIdentity();

    // Reprojection transform is a translation
    const reprojectTransform = Transform.createTranslationXYZ(3, 4, 5);

    const tree = new TestRealityTree(0, imodel, reader, true, reprojectTransform, iModelTransform);
    const result = await reader.loadGeometryFromStream(tree.rootTile, streamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);

    if (result.geometry?.polyfaces) {
      const polyface = result.geometry.polyfaces[0];
      const points = polyface.data.point.getPoint3dArray();

      // With identity iModelTransform, conjugation has no effect - xForm is applied directly
      // Original points: (0,0,0), (1,0,0), (1,1,0)
      // After reprojection: shift by (3,4,5)
      expectPointToEqual(points[0], 3, 4, 5);
      expectPointToEqual(points[1], 4, 4, 5);
      expectPointToEqual(points[2], 4, 5, 5);
    }
  });

  it("should skip reprojection when tile tree's iModelTransform is not invertible", async () => {
    // Create a singular (non-invertible) transform by scaling X to 0
    const singularMatrix = Matrix3d.createScale(0, 1, 1);
    const nonInvertibleTransform = Transform.createOriginAndMatrix(Point3d.createZero(), singularMatrix);

    // Reprojection transform that would shift points if applied
    const reprojectTransform = Transform.createTranslationXYZ(100, 100, 100);

    const tree = new TestRealityTree(0, imodel, reader, true, reprojectTransform, nonInvertibleTransform);
    const result = await reader.loadGeometryFromStream(tree.rootTile, streamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);

    if (result.geometry?.polyfaces) {
      const polyface = result.geometry.polyfaces[0];
      const points = polyface.data.point.getPoint3dArray();

      // iModelTransform scales X to 0, so all X coordinates become 0
      // Since iModelTransform.inverse() returns undefined, reprojection is skipped
      // Original points: (0,0,0), (1,0,0), (1,1,0)
      // After non-invertible iModelTransform: (0,0,0), (0,0,0), (0,1,0)
      // Reprojection NOT applied (would have added 100,100,100)
      expectPointToEqual(points[0], 0, 0, 0);
      expectPointToEqual(points[1], 0, 0, 0);
      expectPointToEqual(points[2], 0, 1, 0);
    }
  });

  it("should load geometry from tiles in glTF format", async () => {
    const gltfStreamBuffer = ByteStream.fromUint8Array(createMinimalGlb());

    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockResolvedValue({ polyfaces: [mockPolyface] });

    const tree = new TestRealityTree(0, imodel, reader, false);
    const tile = tree.rootTile;

    const result = await reader.loadGeometryFromStream(tile, gltfStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.not.be.undefined;
    expect(result.geometry?.polyfaces).to.have.length(1);
  });

  it("should load geometry from tiles in JSON glTF format", async () => {
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockResolvedValue({ polyfaces: [mockPolyface] });

    for (const contentUrl of ["8/130/85.gltf", "8/130/85.GLTF", "8/130/85.gltf?token=abc"]) {
      const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, undefined, contentUrl);
      const tile = tree.rootTile;

      const jsonGltfStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
      const result = await reader.loadGeometryFromStream(tile, jsonGltfStreamBuffer, IModelApp.renderSystem);

      expect(result.geometry).to.not.be.undefined;
      expect(result.geometry?.polyfaces).to.have.length(1);
    }
  });

  it("should discard JSON content that is not identified as glTF by its content URL", async () => {
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockResolvedValue({ polyfaces: [PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface()] });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, undefined, "8/130/85.json");
    const tile = tree.rootTile;

    const jsonStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
    const result = await reader.loadGeometryFromStream(tile, jsonStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.be.undefined;
  });

  it("should resolve glTF external image URLs against the tile content URL", async () => {
    let readerBaseUrl: string | undefined;
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerBaseUrl = (this as any)._baseUrl?.toString();
        return { polyfaces: [mockPolyface] };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, "https://example.com/tileset-root/tileset.json", "8/130/85.gltf");
    const tile = tree.rootTile;

    const jsonGltfStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
    const result = await reader.loadGeometryFromStream(tile, jsonGltfStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry?.polyfaces).to.have.length(1);
    expect(readerBaseUrl).to.equal("https://example.com/tileset-root/8/130/85.gltf");
  });

  it("should preserve the tileset's query/authentication parameters in the glTF reader base URL", async () => {
    let readerBaseUrl: string | undefined;
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerBaseUrl = (this as any)._baseUrl?.toString();
        return { polyfaces: [mockPolyface] };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, "https://example.com/tileset-root/tileset.json?sig=abc", "8/130/85.gltf");
    const tile = tree.rootTile;

    const jsonGltfStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
    const result = await reader.loadGeometryFromStream(tile, jsonGltfStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry?.polyfaces).to.have.length(1);
    expect(readerBaseUrl).to.equal("https://example.com/tileset-root/8/130/85.gltf?sig=abc");
  });

  it("should not override a tile content URL's own query with the tileset's query", async () => {
    let readerBaseUrl: string | undefined;
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerBaseUrl = (this as any)._baseUrl?.toString();
        return { polyfaces: [mockPolyface] };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, "https://example.com/tileset-root/tileset.json?sig=abc", "8/130/85.gltf?token=xyz");
    const tile = tree.rootTile;

    const jsonGltfStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
    const result = await reader.loadGeometryFromStream(tile, jsonGltfStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry?.polyfaces).to.have.length(1);
    expect(readerBaseUrl).to.equal("https://example.com/tileset-root/8/130/85.gltf?token=xyz");
  });

  it("should not forward the tileset's query to a cross-origin content URL or its relative resources", async () => {
    let readerBaseUrl: string | undefined;
    let bufferUrl: string | undefined;
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerBaseUrl = (this as any)._baseUrl?.toString();
        bufferUrl = (this as any).resolveUrl("buffer.bin");
        return { polyfaces: [mockPolyface] };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, "https://example.com/tileset-root/tileset.json?sig=abc", "https://evil.example.com/model.gltf");
    const tile = tree.rootTile;

    const jsonGltfStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
    await reader.loadGeometryFromStream(tile, jsonGltfStreamBuffer, IModelApp.renderSystem);

    expect(readerBaseUrl).to.equal("https://evil.example.com/model.gltf");
    expect(bufferUrl).to.equal("https://evil.example.com/buffer.bin");
  });

  it("should route JSON glTF content through the render path with the correct base URL via the real content-loading entrypoint", async () => {
    let readerBaseUrl: string | undefined;
    vi.spyOn(GltfGraphicsReader.prototype, "read")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerBaseUrl = (this as any)._baseUrl?.toString();
        return { readStatus: TileReadStatus.Success, isLeaf: true };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, "https://example.com/tileset-root/tileset.json?sig=abc", "8/130/85.gltf");
    const tile = tree.rootTile;

    await reader.loadTileContent(tile, createJsonGltf(), IModelApp.renderSystem);

    expect(readerBaseUrl).to.equal("https://example.com/tileset-root/8/130/85.gltf?sig=abc");
  });

  it("should resolve binary glTF (.glb) external image URLs against the tile content URL, preserving the tileset query", async () => {
    let readerBaseUrl: string | undefined;
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerBaseUrl = (this as any)._baseUrl?.toString();
        return { polyfaces: [mockPolyface] };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, "https://example.com/tileset-root/tileset.json?sig=abc", "8/130/85.glb");
    const tile = tree.rootTile;

    const glbStreamBuffer = ByteStream.fromUint8Array(createMinimalGlb());
    const result = await reader.loadGeometryFromStream(tile, glbStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry?.polyfaces).to.have.length(1);
    expect(readerBaseUrl).to.equal("https://example.com/tileset-root/8/130/85.glb?sig=abc");
  });

  it("should leave the glTF reader base URL undefined for sources with no tree base URL (e.g. ContextShare/SAS), without failing the load", async () => {
    let readerBaseUrl: string | undefined;
    let readerCalled = false;
    const mockPolyface = PolyfaceBuilder.create(StrokeOptions.createForFacets()).claimPolyface();
    vi.spyOn(GltfGraphicsReader.prototype, "readGltfAndCreateGeometry")
      .mockImplementation(async function (this: GltfGraphicsReader) {
        readerCalled = true;
        readerBaseUrl = (this as any)._baseUrl?.toString();
        return { polyfaces: [mockPolyface] };
      });

    const tree = new TestRealityTree(0, imodel, reader, false, undefined, undefined, undefined, "8/130/85.gltf");
    const tile = tree.rootTile;

    const jsonGltfStreamBuffer = ByteStream.fromUint8Array(createJsonGltf());
    const result = await reader.loadGeometryFromStream(tile, jsonGltfStreamBuffer, IModelApp.renderSystem);

    expect(readerCalled).to.be.true;
    expect(result.geometry?.polyfaces).to.have.length(1);
    expect(readerBaseUrl).to.be.undefined;
  });

  it("should return empty content for unsupported tile format", async () => {
    const buffer = new Uint8Array(16);
    const view = new DataView(buffer.buffer);
    view.setUint32(0, 0x12345678, true);
    const invalidStreamBuffer = ByteStream.fromUint8Array(buffer);

    const tree = new TestRealityTree(0, imodel, reader, false);
    const tile = tree.rootTile;

    const result = await reader.loadGeometryFromStream(tile, invalidStreamBuffer, IModelApp.renderSystem);

    expect(result.geometry).to.be.undefined;
  });
});
