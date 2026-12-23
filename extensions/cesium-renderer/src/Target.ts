/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64String } from "@itwin/core-bentley";
import { BatchType } from "@itwin/core-common";
import { Point3d } from "@itwin/core-geometry";
import { Cartesian3 } from "@cesium/core";
import { _implementationProhibited, Decorations, GraphicList, IModelApp, IModelDisplayFeature, IModelDisplayReference, Pixel, RenderPlan, RenderTarget, Scene, Viewport, ViewRect } from "@itwin/core-frontend";
import { readTilesetFeatureProps } from "./CesiumPicking.js";
import { CesiumPickRegionHit, CesiumScene, DecorationBucket, getEcefLocation } from "./CesiumScene.js";
import { CesiumSystem } from "./System.js";
import { CesiumTilesetGraphic, CesiumTilesetSpec } from "./CesiumTilesetGraphic.js";
import { PrimitiveConverterFactory } from "./decorations/PrimitiveConverterFactory.js";
import { CesiumCameraHelpers } from "./decorations/CesiumCameraHelpers.js";

/** Reports what was drawn at each pixel read. */
class PixelBuffer implements Pixel.Buffer {
  private static readonly _empty = new Pixel.Data();
  private readonly _pixels = new Map<string, Pixel.Data>();

  public has(x: number, y: number): boolean {
    return this._pixels.has(`${x},${y}`);
  }

  public set(x: number, y: number, data: Pixel.Data): void {
    this._pixels.set(`${x},${y}`, data);
  }

  public getPixel(x: number, y: number): Pixel.Data {
    return this._pixels.get(`${x},${y}`) ?? PixelBuffer._empty;
  }
}

/** A Target that renders to a canvas on the screen using Cesium.
 * @internal
 */
export class CesiumOnScreenTarget extends RenderTarget {
  protected override readonly [_implementationProhibited] = undefined;

  private readonly _canvas: HTMLCanvasElement;
  private readonly _scene: CesiumScene;
  private readonly _lastDecorationCounts = new Map<DecorationBucket, number>();
  private readonly _removeKeyboardShortcuts: () => void;
  private _viewport?: Viewport;
  private _removeViewChangedListener?: () => void;

  public get renderSystem(): CesiumSystem { return CesiumSystem.instance; }

  public get viewRect(): ViewRect {
    // ###TODO consider this a temporary solution until we have a proper ViewRect implementation for Cesium.
    const viewRect = new ViewRect();
    viewRect.init(0, 0, this._canvas.width, this._canvas.height);
    return viewRect;
  }

  public constructor(canvas: HTMLCanvasElement) {
    super();
    this._canvas = canvas;
    this._scene = new CesiumScene({
      canvas: this._canvas,
      sceneOptions: {
      }
    });
    // Add keyboard shortcuts for debugging
    this._removeKeyboardShortcuts = CesiumCameraHelpers.setupKeyboardShortcuts(this._scene);
  }

  public override [Symbol.dispose](): void {
    this._removeViewChangedListener?.();
    this._removeViewChangedListener = undefined;
    this._viewport = undefined;
    this._removeKeyboardShortcuts();
    this._scene.dispose();
  }

  public override onBeforeRender(viewport: Viewport, setSceneNeedRedraw: (redraw: boolean) => void): void {
    if (viewport !== this._viewport) {
      this._removeViewChangedListener?.();
      this._viewport = viewport;
      this._removeViewChangedListener = viewport.onViewChanged.addListener(() => this._scene.syncCamera(viewport));
      this._scene.syncCamera(viewport);
    }

    this._scene.setBackgroundMap(viewport.displayStyle.settings.backgroundMap);

    // Cesium loads tiles and imagery, and moves its own camera, without invalidating the viewport, so draw every frame.
    setSceneNeedRedraw(true);
  }

  // ###TODO getters and setters
  public get wantInvertBlackBackground() { return false; }
  public get analysisFraction() { return 0; }
  public set analysisFraction(_fraction: number) { /* no-op */ }
  public get screenSpaceEffects(): Iterable<string> { return []; }
  public set screenSpaceEffects(_effectNames: Iterable<string>) { /* no-op */ }

  public changeScene(scene: Scene) {
    // ###TODO Only tilesets are drawn. Graphics produced by iTwin.js tile trees are ignored.
    const specs: CesiumTilesetSpec[] = [];
    for (const graphics of [scene.background, scene.foreground, scene.overlay]) {
      for (const graphic of graphics) {
        if (graphic instanceof CesiumTilesetGraphic)
          specs.push(graphic.spec);
      }
    }

    this._scene.changeTilesets(specs);
  }

  public changeDynamics(_foreground: GraphicList | undefined, _overlay: GraphicList | undefined) {
    // ###TODO Implement dynamics change logic for Cesium
  }

  public changeDecorations(decorations: Decorations) {
    const converter = PrimitiveConverterFactory.getConverter();
    if (!converter) {
      return;
    }

    const currentIModel = IModelApp.viewManager.selectedView?.iModel;
    let anyActive = false;

    const processType = (type: DecorationBucket, graphics: GraphicList | undefined, options?: { alwaysRefresh?: boolean }) => {
      const currentCount = graphics?.length ?? 0;
      const prevCount = this._lastDecorationCounts.get(type) ?? 0;
      const alwaysRefresh = options?.alwaysRefresh === true;

      if (currentCount === 0) {
        if (prevCount !== 0) {
          this._scene.clearDecorations(type);
          this._lastDecorationCounts.set(type, 0);
        }
        return;
      }

      anyActive = true;
      const shouldClear = alwaysRefresh || prevCount !== currentCount;
      if (!shouldClear && !alwaysRefresh) {
        this._lastDecorationCounts.set(type, currentCount);
        return;
      }

      converter.convertDecorationType(graphics, type, this._scene, currentIModel, { clear: shouldClear });
      this._lastDecorationCounts.set(type, currentCount);
    };

    processType("world", decorations.world, { alwaysRefresh: false });
    processType("normal", decorations.normal, { alwaysRefresh: false });
    processType("viewBackground", decorations.viewBackground ? [decorations.viewBackground] : undefined, { alwaysRefresh: false });
    processType("worldOverlay", decorations.worldOverlay, { alwaysRefresh: true });
    processType("viewOverlay", decorations.viewOverlay, { alwaysRefresh: true });

    if (!anyActive) {
      this._scene.clearDecorations();
    }
  }

  public changeRenderPlan(_plan: RenderPlan) {
    // ###TODO Implement render plan change logic for Cesium
  }

  public drawFrame(_sceneMilSecElapsed?: number) {
    this._scene.render();
  }

  public setViewRect(_rect: ViewRect, _temporary: boolean) {
    // ###TODO Implement view rectangle setting logic for Cesium
  }

  public updateViewRect() {
    return this._scene.resize();
  }

  public readPixels(rect: ViewRect, _selector: Pixel.Selector, receiver: Pixel.Receiver, _excludeNonLocatable: boolean, excludedElements?: Iterable<readonly [Id64String, IModelDisplayReference]>) {
    // ###TODO Elements that are not locatable are not excluded.
    // NB: `rect` is specified in *CSS* pixels, as are the coordinates supplied to the buffer, because this target's devicePixelRatio is 1.
    const viewport = this._viewport;
    if (!viewport || rect.isNull) {
      receiver(undefined);
      return;
    }

    const excluded = excludedElements ? Array.from(excludedElements) : [];
    const isExcluded = (feature: IModelDisplayFeature) => excluded.some(([elementId, iModelRef]) => elementId === feature.elementId && iModelRef === feature.iModelRef);
    const features = new Map<unknown, IModelDisplayFeature | undefined>();
    const getFeature = (object: unknown) => {
      if (!features.has(object))
        features.set(object, this.getFeature(viewport, object));

      return features.get(object);
    };

    // Excluded elements are only known once seen. Hide those found and read again, so whatever is behind them is reported.
    const center = { x: Math.floor((rect.left + rect.right) / 2), y: Math.floor((rect.top + rect.bottom) / 2) };
    const exclude: object[] = [];
    let hits: CesiumPickRegionHit[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const read = this._scene.pickRegion(center, rect.width, rect.height, exclude);
      if (!read) {
        receiver(undefined);
        return;
      }

      hits = read;
      const found = new Set<object>();
      for (const hit of hits) {
        const feature = getFeature(hit.object);
        if (feature && isExcluded(feature))
          found.add(hit.object as object);
      }

      if (found.size === 0)
        break;

      exclude.push(...found);
    }

    const buffer = new PixelBuffer();
    for (const hit of hits) {
      const x = Math.floor(hit.windowPosition.x);
      const y = Math.floor(hit.windowPosition.y);
      if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom || buffer.has(x, y))
        continue;

      const feature = getFeature(hit.object);
      if (!feature || isExcluded(feature))
        continue;

      buffer.set(x, y, new Pixel.Data({
        feature,
        distanceFraction: this.computeDistanceFraction(viewport, hit.position),
        type: hit.isEdge ? Pixel.GeometryType.Edge : Pixel.GeometryType.Surface,
        planarity: Pixel.Planarity.Unknown,
        batchType: BatchType.Primary,
      }));
    }

    receiver(buffer);
  }

  /** The element that a feature of one of the scene's tilesets belongs to, if `object` is one. */
  private getFeature(viewport: Viewport, object: unknown): IModelDisplayFeature | undefined {
    const props = readTilesetFeatureProps(object);
    if (!props)
      return undefined;

    const iModel = this._scene.getTilesetSpec((object as { primitive?: unknown }).primitive)?.iModel;
    for (const iModelRef of viewport.iModelRefs) {
      if (iModelRef.iModel === iModel)
        return { ...props, iModelRef };
    }

    return undefined;
  }

  /** How far into the view's volume `ecef` is, as [[Pixel.Data.distanceFraction]] expresses it, or -1 if unknown.
   * Every iModel is drawn in ECEF and the view's world coordinates are its iModel's, so this holds for linked iModels too.
   */
  private computeDistanceFraction(viewport: Viewport, ecef?: Cartesian3): number {
    if (!ecef)
      return -1;

    const world = getEcefLocation(viewport.iModel).getTransform().multiplyInversePoint3d(Point3d.create(ecef.x, ecef.y, ecef.z));
    if (!world)
      return -1;

    // Viewport.getPixelDataNpcPoint converts the fraction to NPC like so when the camera is on: npc = z * f / (1 + z * (f - 1)). Invert that.
    const npc = viewport.worldToNpc(world).z;
    const frustFraction = viewport.frustFraction;
    const fraction = frustFraction < 1 ? npc / (frustFraction + npc * (1 - frustFraction)) : npc;

    // A fraction of zero or less means nothing was drawn.
    return Math.min(1, Math.max(1e-9, fraction));
  }
}

/** A Target that renders to an offscreen buffer using Cesium.
 * @internal
 */
export class CesiumOffScreenTarget extends RenderTarget {
  protected override readonly [_implementationProhibited] = undefined;

  private readonly _rect: ViewRect

  public get renderSystem(): CesiumSystem { return CesiumSystem.instance; }

  public get viewRect(): ViewRect {
    return this._rect;
  }

  public constructor(rect: ViewRect) {
    super();
    this._rect = rect;
  }

  // ###TODO getters and setters
  public get wantInvertBlackBackground() { return false; }
  public get analysisFraction() { return 0; }
  public set analysisFraction(_fraction: number) { /* no-op */ }
  public get screenSpaceEffects(): Iterable<string> { return []; }
  public set screenSpaceEffects(_effectNames: Iterable<string>) { /* no-op */ }

  public changeScene(_scene: Scene) {
    // ###TODO Implement scene change logic for Cesium
  }

  public changeDynamics(_foreground: GraphicList | undefined, _overlay: GraphicList | undefined) {
    // ###TODO Implement dynamics change logic for Cesium
  }

  public changeDecorations(_decorations: Decorations) {
    // ###TODO Implement decoration change logic for Cesium
  }

  public changeRenderPlan(_plan: RenderPlan) {
    // ###TODO Implement render plan change logic for Cesium
  }

  public drawFrame(_sceneMilSecElapsed?: number) {
    // ###TODO Implement frame drawing logic for Cesium
  }

  public setViewRect(_rect: ViewRect, _temporary: boolean) {
    // ###TODO Implement view rectangle setting logic for Cesium
  }

  public updateViewRect() {
    // Cesium handles resizing, and an offscreen target also will not resize the view rect
    // See core/frontend/src/internal/render/webgl/Target.ts - OffScreenTarget.updateViewRect()
    return false;
  }

  public readPixels(_rect: ViewRect, _selector: Pixel.Selector, receiver: Pixel.Receiver, _excludeNonLocatable: boolean, _excludedElements?: Iterable<readonly [Id64String, IModelDisplayReference]>) {
    // ###TODO Implement pixel reading logic for Cesium
    // NB: `rect` is specified in *CSS* pixels.
    receiver(undefined);
  }
}
