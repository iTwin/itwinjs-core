/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { BackgroundMapSettings, Cartographic, ColorDef, EcefLocation, TerrainHeightOriginMode } from "@itwin/core-common";
import { CoordSystem, IModelApp, IModelConnection, Viewport } from "@itwin/core-frontend";
import { XAndY } from "@itwin/core-geometry";
import { Cartesian2, Cartesian3, Clock, Color, defined, Ellipsoid, IntersectionTests, OrthographicFrustum, PerspectiveFrustum, Ray } from "@cesium/core";
import { Cesium3DTileset, createWorldImageryAsync, createWorldTerrainAsync, CustomHeightmapTerrainProvider, EllipsoidTerrainProvider, Globe, ImageryLayer, Ion, IonWorldImageryStyle, PointPrimitiveCollection, PolylineCollection, PrimitiveCollection, Scene, TerrainProvider } from "@cesium/engine";
import { Logger } from "@itwin/core-bentley";
import { createCesiumCameraProps } from "./CesiumCamera.js";
import type { CesiumTilesetSpec } from "./CesiumTilesetGraphic.js";
import { loggerCategory } from "./LoggerCategory.js";

/** Options to configure a Cesium scene.
 * @internal
 **/
export interface CesiumSceneOptions {
  clock?: Clock; // Optional clock to control time in the scene. Default: new Clock()
  shouldAnimate?: boolean; // Whether the scene should advance the simulation time. Default: false
}

/** The groups into which a viewport's decorations are sorted. Each maps to a list in [Decorations]($frontend).
 * @internal
 */
export type DecorationBucket = "world" | "normal" | "viewBackground" | "worldOverlay" | "viewOverlay";

const decorationBuckets: DecorationBucket[] = ["viewBackground", "normal", "world", "worldOverlay", "viewOverlay"];

/** The Cesium collections holding the primitives for one [[DecorationBucket]].
 * @internal
 */
export interface CesiumDecorationCollections {
  readonly pointCollection: PointPrimitiveCollection;
  readonly polylineCollection: PolylineCollection;
  readonly primitivesCollection: PrimitiveCollection;
}

const fallbackEcefLocations = new WeakMap<IModelConnection, EcefLocation>();

/** The iModel's ECEF location. An iModel that is not geolocated is placed with the center of its project extents on the ellipsoid at
 * 0 latitude, 0 longitude, which is where tilesets published from such iModels are located.
 * @internal
 */
export function getEcefLocation(iModel: IModelConnection): EcefLocation {
  if (iModel.ecefLocation)
    return iModel.ecefLocation;

  let location = fallbackEcefLocations.get(iModel);
  if (!location) {
    location = EcefLocation.createFromCartographicOrigin(Cartographic.createZero(), iModel.projectExtents.center);
    fallbackEcefLocations.set(iModel, location);
  }

  return location;
}

/** Supplies the terrain drawn when a view's background map has terrain enabled. Replaceable in tests, which must not use the network.
 * @internal
 */
export const terrainSource = {
  createWorldTerrain: async (): Promise<TerrainProvider> => createWorldTerrainAsync(),
};

/** The tallest terrain on Earth, with a margin, in meters above the ellipsoid. */
const maxTerrainHeight = 10000;

const scenesByCanvas = new WeakMap<HTMLCanvasElement, CesiumScene>();

/** Look up the [[CesiumScene]] that renders to `canvas`, if any.
 * @internal
 */
export function getCesiumSceneForCanvas(canvas: HTMLCanvasElement): CesiumScene | undefined {
  return scenesByCanvas.get(canvas);
}

/** A helper class, similar to CesiumWidget, which initializes a Cesium scene for use by iTwin.js.
 * @internal
 * */
export class CesiumScene {
  private readonly _canvas: HTMLCanvasElement;
  private readonly _scene: Scene;
  private readonly _clock: Clock;
  private readonly _tilesets = new PrimitiveCollection();
  private readonly _sceneTilesets = new Map<CesiumTilesetSpec, Cesium3DTileset | undefined>();
  private readonly _decorations = new Map<DecorationBucket, CesiumDecorationCollections>();
  private readonly _decorationGroups: PrimitiveCollection[] = [];
  private _isDisposed = false;
  private _groundBias = 0;
  private _applyTerrain = false;
  private _terrainRequest = 0;
  private _isSpatial = true;
  private _backgroundMapOn = true;
  private _canvasClientWidth: number = 0;
  private _canvasClientHeight: number = 0;
  private _lastDevicePixelRatio: number = 1;

  /** Get access to the underlying CesiumJS Scene for advanced operations */
  public get cesiumScene(): Scene {
    return this._scene;
  }

  public get isDisposed(): boolean {
    return this._isDisposed;
  }

  /** Draw the globe as the view's background map settings describe: with terrain, or as a smooth surface `groundBias` meters above the ellipsoid.
   * As in iTwin.js, a smooth map without [BackgroundMapSettings.useDepthBuffer]($common) is a backdrop that never hides the model.
   * ###TODO Terrain exaggeration and height origin are not applied, and the map is drawn even if the view's background map is turned off.
   */
  public setBackgroundMap(settings: BackgroundMapSettings): void {
    const globe = this._scene.globe;
    globe.depthTestAgainstTerrain = settings.applyTerrain || settings.useDepthBuffer;
    if (settings.applyTerrain === this._applyTerrain && settings.groundBias === this._groundBias)
      return;

    this._applyTerrain = settings.applyTerrain;
    this._groundBias = settings.groundBias;
    const request = ++this._terrainRequest;
    if (!settings.applyTerrain) {
      globe.terrainProvider = this.createSmoothTerrain(settings.groundBias);
      return;
    }

    const terrain = settings.terrainSettings;
    if (1 !== terrain.exaggeration || 0 !== terrain.heightOrigin || TerrainHeightOriginMode.Geodetic !== terrain.heightOriginMode)
      Logger.logWarning(loggerCategory, "Terrain exaggeration and height origin are not supported. Terrain is drawn at its true height.");

    terrainSource.createWorldTerrain().then((provider) => {
      if (request === this._terrainRequest && !this._isDisposed)
        globe.terrainProvider = provider;
    }).catch((err) => {
      // The globe stays as it was.
      Logger.logError(loggerCategory, `Failed to load terrain: ${String(err)}`);
    });
  }

  /** Whether the view's background map is turned on. The globe is drawn only if it is. */
  public set backgroundMapOn(on: boolean) {
    this._backgroundMapOn = on;
    this.updateGlobeVisibility();
  }

  /** The color drawn where nothing else is.
   * ###TODO The view's sky box or gradient is not drawn.
   */
  public set backgroundColor(color: ColorDef) {
    const { r, g, b } = color.colors;
    Color.fromBytes(r, g, b, 255, this._scene.backgroundColor);
  }

  private updateGlobeVisibility(): void {
    this._scene.globe.show = this._isSpatial && this._backgroundMapOn;
  }

  private createSmoothTerrain(height: number): TerrainProvider {
    if (0 === height)
      return new EllipsoidTerrainProvider();

    const size = 16;
    const heights = new Float32Array(size * size).fill(height);
    return new CustomHeightmapTerrainProvider({ width: size, height: size, callback: () => heights });
  }

  /** Add a tileset to the scene. The scene takes ownership of it. */
  public addTileset(tileset: Cesium3DTileset): void {
    this._tilesets.add(tileset);
  }

  /** Remove and destroy a tileset previously passed to [[addTileset]].
   * @returns false if the tileset is not in the scene.
   */
  public removeTileset(tileset: Cesium3DTileset): boolean {
    return !this._isDisposed && this._tilesets.remove(tileset);
  }

  /** Make the tilesets drawn as part of the viewport's scene match `specs`: load those that are new, and destroy those no longer present. */
  public changeTilesets(specs: Iterable<CesiumTilesetSpec>): void {
    const wanted = new Set(specs);
    for (const [spec, tileset] of this._sceneTilesets) {
      if (wanted.has(spec))
        continue;

      this._sceneTilesets.delete(spec);
      if (tileset)
        this.removeTileset(tileset);
    }

    for (const spec of wanted) {
      if (!this._sceneTilesets.has(spec)) {
        this._sceneTilesets.set(spec, undefined);
        void this.loadTileset(spec);
      }
    }
  }

  private async loadTileset(spec: CesiumTilesetSpec): Promise<void> {
    let tileset;
    try {
      tileset = await Cesium3DTileset.fromUrl(spec.url);
    } catch (err) {
      // The spec stays registered so the failed load is not retried every time the scene changes.
      Logger.logError(loggerCategory, `Failed to load tileset: ${String(err)}`);
      return;
    }

    // The spec may have left the scene, or left and returned, while loading.
    if (this._isDisposed || !this._sceneTilesets.has(spec) || this._sceneTilesets.get(spec)) {
      tileset.destroy();
      return;
    }

    this._sceneTilesets.set(spec, tileset);
    this.addTileset(tileset);
  }

  /** The collections to which the primitives for `bucket` are added. */
  public getDecorations(bucket: DecorationBucket): CesiumDecorationCollections {
    const collections = this._decorations.get(bucket);
    if (!collections)
      throw new Error(`Unknown decoration bucket: ${bucket}`);

    return collections;
  }

  /** Remove and destroy the primitives for `bucket`, or for every bucket if omitted. */
  public clearDecorations(bucket?: DecorationBucket): void {
    for (const [key, collections] of this._decorations) {
      if (bucket && bucket !== key)
        continue;

      collections.pointCollection.removeAll();
      collections.polylineCollection.removeAll();
      collections.primitivesCollection.removeAll();
    }
  }

  /** What Cesium drew nearest the center of a rectangle of pixels, as returned by its `Scene.pick`: a `Cesium3DTileFeature`, an object with a
   * `primitive` property, or undefined if nothing is there. Each call draws that part of the scene again.
   * @param point Any point within the pixel at the center of the rectangle, in CSS pixels relative to the canvas.
   * @param width Width of the rectangle in CSS pixels. Should be odd.
   * @param height Height of the rectangle in CSS pixels. Should be odd.
   */
  public pick(point: XAndY, width = 1, height = 1): unknown {
    const scale = this._canvas.clientWidth > 0 ? this._canvas.width / this._canvas.clientWidth : 1;
    return this._scene.pick(this.getPixelCenter(point), width * scale, height * scale);
  }

  /** The position in ECEF of whatever was most recently drawn at `point`, in CSS pixels relative to the canvas. */
  public pickPosition(point: XAndY): Cartesian3 | undefined {
    const center = this.getPixelCenter(point);
    const camera = this._scene.camera;

    // Cesium's Scene.pickPosition reads the depth of the last frame drawn, which is fast, but for an orthographic frustum it does not return
    // the position of what was drawn. There, draw what lies along the ray through the pixel instead. Scene.pickFromRay is not public API.
    if (camera.frustum instanceof PerspectiveFrustum)
      return this._scene.pickPositionSupported ? this._scene.pickPosition(center) : undefined;

    const ray = camera.getPickRay(center);
    const scene = this._scene as unknown as { pickFromRay?: (ray: Ray) => { position?: Cartesian3 } | undefined };
    return ray ? scene.pickFromRay?.(ray)?.position : undefined;
  }

  private getPixelCenter(point: XAndY): Cartesian2 {
    return new Cartesian2(Math.floor(point.x) + 0.5, Math.floor(point.y) + 0.5);
  }

  /** Call `func` with decorations hidden from picking. */
  public withoutDecorations<T>(func: () => T): T {
    for (const group of this._decorationGroups)
      group.show = false;

    try {
      return func();
    } finally {
      for (const group of this._decorationGroups)
        group.show = true;
    }
  }

  /** The spec from which a tileset in the viewport's scene was loaded. */
  public getTilesetSpec(tileset: unknown): CesiumTilesetSpec | undefined {
    for (const [spec, loaded] of this._sceneTilesets) {
      if (loaded === tileset)
        return spec;
    }

    return undefined;
  }

  public constructor(args: { canvas: HTMLCanvasElement, sceneOptions?: CesiumSceneOptions }) {
    const sceneOpts = args.sceneOptions ?? {};

    this._canvas = args.canvas;
    scenesByCanvas.set(this._canvas, this);
    this._clock = sceneOpts.clock ?? new Clock();
    this._clock.shouldAnimate = sceneOpts.shouldAnimate ?? false;

    this.configureCanvasSize();

    // ###TODO make this creditContainer actually be shown on screen
    // Converge it with iTwin.js credit display?
    const creditContainer = document.createElement("div") as any;
    creditContainer.style.position = "absolute";
    creditContainer.style.bottom = "0";
    creditContainer.style["text-shadow"] = "0 0 2px #000000";
    creditContainer.style.color = "#ffffff";
    creditContainer.style["font-size"] = "10px";
    creditContainer.style["padding-right"] = "5px";

    // see: https://cesium.com/learn/ion-sdk/ref-doc/Scene.html
    // also see: https://sandcastle.cesium.com/?src=Cesium%20Widget.html
    // source found here: https://github.com/CesiumGS/cesium/blob/main/packages/engine/Source/Widget/CesiumWidget.js

    this._scene = new Scene({
      canvas: this._canvas,
      creditContainer,
      contextOptions : {
        allowTextureFilterAnisotropic : false
      }
    });
    this._scene.camera.constrainedAxis = Cartesian3.UNIT_Z;

    this.configureCameraFrustum();

    this._scene.globe = new Globe(Ellipsoid.default);

    // The iTwin.js background map is not tinted with distance.
    this._scene.fog.enabled = false;
    this._scene.globe.showGroundAtmosphere = false;
    this._scene.debugShowFramesPerSecond = true;

    const cesiumKey = IModelApp.tileAdmin.cesiumIonKey;
    if (cesiumKey) {
      Ion.defaultAccessToken = cesiumKey;
    }

    const imageryProvider = createWorldImageryAsync({ style: IonWorldImageryStyle.AERIAL_WITH_LABELS });
    const imageryLayer = ImageryLayer.fromProviderAsync(imageryProvider);
    this._scene.imageryLayers.add(imageryLayer);

    // Tilesets draw first, then decorations by bucket.
    this._scene.primitives.add(this._tilesets);
    for (const bucket of decorationBuckets) {
      const group = new PrimitiveCollection();
      const collections: CesiumDecorationCollections = {
        pointCollection: group.add(new PointPrimitiveCollection()),
        polylineCollection: group.add(new PolylineCollection()),
        primitivesCollection: group.add(new PrimitiveCollection()),
      };
      this._decorations.set(bucket, collections);
      this._decorationGroups.push(group);
      this._scene.primitives.add(group);
    }

    // iTwin.js tools own input. Cesium's camera controller listens for pointer events on the canvas and calls preventDefault on
    // pointerdown, which suppresses the mouse events iTwin.js relies on. The controller only updates in Scene.initializeFrame,
    // which we never call, so its listeners are pure interference: remove them. No public API exists for this.
    (this._scene.screenSpaceCameraController as unknown as { _aggregator?: { destroy(): void } })._aggregator?.destroy(); // eslint-disable-line @typescript-eslint/naming-convention

    const onRenderError = function (_scene: any, error: any) {
      const title =
        "An error occurred while rendering. Rendering has stopped.";
      // eslint-disable-next-line no-console
      console.log(title, error);
    };
    this._scene.renderError.addEventListener(onRenderError);
  }

  /** Draw the scene. */
  public render(): void {
    // ###TODO figure out how to handle the need to call `initializeFrame` in Cesium.
    // That function inside Cesium has the following comment: "Destroy released shaders and textures once every 120 frames to avoid thrashing the cache"
    // That seems important.
    // this._scene.initializeFrame();

    const currentTime = this._clock.tick();
    this._scene.render(currentTime);
  }

  /** Update the Cesium camera to match the viewport's view.
   * ###TODO A view whose eye point is not centered on its extents is drawn as if it were.
   */
  public syncCamera(viewport: Viewport): void {
    // ###TODO Drawings and sheets have no place on the globe. Only decorations could be drawn for them, and those are not positioned for 2d views.
    const isSpatial = viewport.view.isSpatialView();
    this._isSpatial = isSpatial;
    this.updateGlobeVisibility();
    if (!isSpatial)
      return;

    const imodelEcef = getEcefLocation(viewport.iModel);
    const cesiumCam = createCesiumCameraProps({
      viewDefinition: viewport.view.toJSON(),
      ecefLoc: imodelEcef
    });

    const aspectRatio = this._canvas.width / this._canvas.height;
    const { fov, width } = cesiumCam.frustum;
    if (fov) {
      // The view's field of view is horizontal. Cesium expects the vertical angle when the canvas is taller than it is wide.
      this._scene.camera.frustum = new PerspectiveFrustum({
        fov: aspectRatio >= 1 ? fov : 2 * Math.atan(Math.tan(fov / 2) / aspectRatio),
        aspectRatio,
      });
    } else {
      this._scene.camera.frustum = new OrthographicFrustum({ width, aspectRatio });
    }

    // Set the camera's vectors directly instead of calling Camera.setView. setView converts the orientation to heading, pitch and roll, and discards
    // the roll when the view looks within a few degrees of straight up or down. It also resizes an orthographic frustum to the camera's height above the globe.
    const camera = this._scene.camera;
    const { position, direction, up } = cesiumCam;
    Cartesian3.fromElements(position.x, position.y, position.z, camera.position);
    Cartesian3.normalize(Cartesian3.fromElements(direction.x, direction.y, direction.z, camera.direction), camera.direction);
    // An iModel's transform to ECEF may scale its axes unequally, leaving up not quite perpendicular to direction. Cesium assumes it is,
    // so make it so, or whatever is nearer or farther than the camera's position is drawn shifted up or down.
    Cartesian3.fromElements(up.x, up.y, up.z, camera.up);
    Cartesian3.normalize(Cartesian3.cross(camera.direction, camera.up, camera.right), camera.right);
    Cartesian3.cross(camera.right, camera.direction, camera.up);

    if (!fov && width !== undefined)
      this.backOffOrthographicCamera(viewport, width, width / aspectRatio);
  }

  /** An orthographic view has no eye point, so the camera's distance does not affect the image, but Cesium clips whatever is behind the camera.
   * Move the camera back until the view's contents and the part of the globe it shows are in front of it. It is moved no farther than needed,
   * because depth precision is spread over the distance from the camera.
   */
  private backOffOrthographicCamera(viewport: Viewport, width: number, height: number): void {
    const camera = this._scene.camera;
    const { position, direction, right, up } = camera;
    const offset = new Cartesian3();
    let backOff = 0;

    // iTwin.js extends the front of the view's volume to enclose the contents when it draws.
    const toEcef = getEcefLocation(viewport.iModel).getTransform();
    for (const corner of viewport.getFrustum(CoordSystem.World, true).points) {
      const ecef = toEcef.multiplyPoint3d(corner);
      Cartesian3.subtract(Cartesian3.fromElements(ecef.x, ecef.y, ecef.z, offset), position, offset);
      backOff = Math.max(backOff, -Cartesian3.dot(offset, direction));
    }

    // Where the globe is seen through each corner of the view. Looking toward the horizon, that is far in front of the contents.
    // With terrain, the surface may be anywhere up to the height of the tallest mountain.
    const { x: a, y: b, z: c } = Ellipsoid.default.radii;
    const surface = this._applyTerrain ? maxTerrainHeight : this._groundBias;
    const ground = new Ellipsoid(a + surface, b + surface, c + surface);
    const farBehind = 4 * Ellipsoid.default.maximumRadius;
    const ray = new Ray(undefined, direction);
    for (const x of [-0.5, 0.5]) {
      for (const y of [-0.5, 0.5]) {
        Cartesian3.multiplyByScalar(right, x * width, ray.origin);
        Cartesian3.add(ray.origin, Cartesian3.multiplyByScalar(up, y * height, offset), ray.origin);
        Cartesian3.add(ray.origin, position, ray.origin);
        Cartesian3.subtract(ray.origin, Cartesian3.multiplyByScalar(direction, farBehind, offset), ray.origin);
        const hit = IntersectionTests.rayEllipsoid(ray, ground);
        if (hit)
          backOff = Math.max(backOff, farBehind - hit.start);
      }
    }

    // Leave room for the near plane.
    backOff += 2 * camera.frustum.near;
    Cartesian3.subtract(position, Cartesian3.multiplyByScalar(direction, backOff, offset), position);
  }

  /** Destroy the Cesium scene along with its tilesets and decorations. */
  public dispose(): void {
    if (this._isDisposed)
      return;

    this._isDisposed = true;
    if (scenesByCanvas.get(this._canvas) === this)
      scenesByCanvas.delete(this._canvas);

    // The constructor already destroyed the aggregator; clear it so Scene.destroy does not destroy it a second time, which throws.
    (this._scene.screenSpaceCameraController as unknown as { _aggregator?: unknown })._aggregator = undefined; // eslint-disable-line @typescript-eslint/naming-convention
    this._scene.destroy();
  }

  private configurePixelRatio() {
    const pixelRatio = window.devicePixelRatio;
    // ###TODO pixelRatio is private on Scene!
    // this._scene.pixelRatio = pixelRatio;
    return pixelRatio;
  }

  private configureCanvasSize() {
    const canvas = this._canvas;
    let width = canvas.clientWidth;
    let height = canvas.clientHeight;
    const pixelRatio = this.configurePixelRatio();

    this._canvasClientWidth = width;
    this._canvasClientHeight = height;

    width *= pixelRatio;
    height *= pixelRatio;

    canvas.width = width;
    canvas.height = height;

    this._lastDevicePixelRatio = window.devicePixelRatio;
  }

  /** Match the drawing buffer to the canvas's displayed size.
   * @returns true if the size changed.
   */
  public resize(): boolean {
    const canvas = this._canvas;
    if (
      this._canvasClientWidth === canvas.clientWidth &&
      this._canvasClientHeight === canvas.clientHeight &&
      this._lastDevicePixelRatio === window.devicePixelRatio
    ) {
      return false;
    }

    this.configureCanvasSize();
    this.configureCameraFrustum();

    this._scene.requestRender();
    return true;
  }

  // ###TODO -- do we need better typing in Cesium for frustum properties? I needed to cast frustum as any, below, because Cesium relies on the defined() macro to check for existence of properties like aspectRatio, right, top, etc.
  private configureCameraFrustum() {
    const canvas = this._canvas;
    const width = canvas.width;
    const height = canvas.height;
    if (width !== 0 && height !== 0) {
      const frustum = this._scene.camera.frustum as any;
      if (defined(frustum.aspectRatio)) {
        frustum.aspectRatio = width / height;
      } else {
        frustum.top = frustum.right * (height / width);
        frustum.bottom = -frustum.top;
      }
    }
  }
}
