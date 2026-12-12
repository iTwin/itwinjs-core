/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Cartesian3 } from "@cesium/core";
import { Id64String } from "@itwin/core-bentley";
import { BatchType } from "@itwin/core-common";
import { Point3d, XAndY } from "@itwin/core-geometry";
import { _implementationProhibited, CanvasDecoration, Decorations, GraphicList, IModelDisplayFeature, IModelDisplayReference, Pixel, RenderGraphic, RenderPlan, RenderTarget, Scene, Viewport, ViewRect } from "@itwin/core-frontend";
import { findNearestPickedPixel, readTilesetFeatureProps } from "./CesiumPicking.js";
import { CesiumScene, DecorationBucket, getEcefLocation } from "./CesiumScene.js";
import { CesiumSystem } from "./System.js";
import { CesiumTilesetGraphic, CesiumTilesetSpec } from "./CesiumTilesetGraphic.js";
import { collectDecorationEntries } from "./Graphic.js";
import { addDecoration, CesiumDecoration, DecorationDrawArgs, removeDecoration } from "./decorations/DecorationPrimitives.js";
import { CesiumCameraHelpers } from "./decorations/CesiumCameraHelpers.js";

/** An element drawn at a pixel, along with the Cesium feature that drew it. */
interface PickedFeature extends IModelDisplayFeature {
  source: { show: boolean };
}

/** Reports what was drawn at, at most, one pixel. */
class PixelBuffer implements Pixel.Buffer {
  private static readonly _empty = new Pixel.Data();

  public constructor(private readonly _x?: number, private readonly _y?: number, private readonly _data = PixelBuffer._empty) { }

  public getPixel(x: number, y: number): Pixel.Data {
    return x === this._x && y === this._y ? this._data : PixelBuffer._empty;
  }
}

/** A Target that renders to a canvas on the screen using Cesium.
 * @internal
 */
export class CesiumOnScreenTarget extends RenderTarget {
  protected override readonly [_implementationProhibited] = undefined;

  private readonly _canvas: HTMLCanvasElement;
  private readonly _scene: CesiumScene;
  private readonly _decorations = new Map<DecorationBucket, Map<RenderGraphic, CesiumDecoration>>();
  private _pendingDecorations?: Decorations;
  private _canvasDecorations?: CanvasDecoration[];
  private _overlayCanvas?: HTMLCanvasElement;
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
    this._overlayCanvas?.remove();
    this._overlayCanvas = undefined;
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

    if (this._pendingDecorations) {
      this.updateDecorations(this._pendingDecorations, viewport);
      this._pendingDecorations = undefined;
    }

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
    // Drawn in onBeforeRender, which supplies the viewport needed to locate them.
    this._pendingDecorations = decorations;
    this._canvasDecorations = decorations.canvasDecorations;
  }

  /** Draw `decorations`. A graphic that was also in the previous set of decorations keeps its Cesium primitives.
   * ###TODO The view background is not drawn, and nothing is drawn for a viewport's dynamics.
   */
  private updateDecorations(decorations: Decorations, viewport: Viewport): void {
    const toEcef = getEcefLocation(viewport.iModel).getTransform();
    const pixelRatio = this._canvas.clientWidth > 0 ? this._canvas.width / this._canvas.clientWidth : 1;
    const fromWorld = (point: Point3d) => {
      const ecef = toEcef.multiplyPoint3d(point);
      return new Cartesian3(ecef.x, ecef.y, ecef.z);
    };

    // View coordinates are pixels. Their depth does not matter, because overlays are drawn on top of everything.
    const fromView = (point: Point3d) => {
      const npc = viewport.viewToNpc(point);
      npc.z = 0.5;
      return fromWorld(viewport.npcToWorld(npc));
    };

    const update = (bucket: DecorationBucket, graphics: GraphicList | undefined, args: DecorationDrawArgs, reuse: boolean) => {
      const collections = this._scene.getDecorations(bucket);
      const previous = this._decorations.get(bucket) ?? new Map<RenderGraphic, CesiumDecoration>();
      const current = new Map<RenderGraphic, CesiumDecoration>();
      for (const graphic of graphics ?? []) {
        let decoration = reuse ? previous.get(graphic) : undefined;
        if (decoration)
          previous.delete(graphic);
        else if (!current.has(graphic))
          decoration = addDecoration(collectDecorationEntries(graphic), collections, args);

        if (decoration)
          current.set(graphic, decoration);
      }

      for (const decoration of previous.values())
        removeDecoration(decoration, collections);

      this._decorations.set(bucket, current);
    };

    update("normal", decorations.normal, { toCartesian: fromWorld, overlay: false, pixelRatio }, true);
    update("world", decorations.world, { toCartesian: fromWorld, overlay: false, pixelRatio }, true);
    update("worldOverlay", decorations.worldOverlay, { toCartesian: fromWorld, overlay: true, pixelRatio }, true);
    // Where a view overlay belongs in the world changes with the view.
    update("viewOverlay", decorations.viewOverlay, { toCartesian: fromView, overlay: true, pixelRatio }, false);
  }

  /** Draw the canvas decorations on a canvas of their own, over Cesium's. The viewport's canvas has a WebGL context, so it cannot also be drawn to in 2d. */
  private drawCanvasDecorations(): void {
    const decorations = this._canvasDecorations;
    let overlay = this._overlayCanvas;
    if (!overlay) {
      if (!decorations || !this._canvas.parentElement)
        return;

      overlay = this._overlayCanvas = document.createElement("canvas");
      overlay.style.position = "absolute";
      overlay.style.top = overlay.style.left = "0";
      overlay.style.width = overlay.style.height = "100%";
      overlay.style.pointerEvents = "none";
      overlay.style.zIndex = this._canvas.style.zIndex;
      this._canvas.insertAdjacentElement("afterend", overlay);
    }

    if (overlay.width !== this._canvas.width || overlay.height !== this._canvas.height) {
      overlay.width = this._canvas.width;
      overlay.height = this._canvas.height;
    }

    const context = overlay.getContext("2d");
    if (!context)
      return;

    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, overlay.width, overlay.height);

    // Canvas decorations are positioned in CSS pixels.
    const pixelRatio = this._canvas.clientWidth > 0 ? this._canvas.width / this._canvas.clientWidth : 1;
    context.scale(pixelRatio, pixelRatio);
    for (const decoration of decorations ?? []) {
      context.save();
      if (decoration.position)
        context.translate(decoration.position.x, decoration.position.y);

      decoration.drawDecoration(context);
      context.restore();
    }
  }

  public override pickOverlayDecoration(pt: XAndY): CanvasDecoration | undefined {
    // Later decorations are drawn on top.
    const decorations = this._canvasDecorations ?? [];
    for (let i = decorations.length - 1; i >= 0; --i) {
      if (decorations[i].pick?.(pt))
        return decorations[i];
    }

    return undefined;
  }

  public changeRenderPlan(plan: RenderPlan) {
    // ###TODO Only the background color and the background map view flag are applied. The plan's other view flags, colors, lighting, clipping and so on are ignored.
    this._scene.backgroundColor = plan.bgColor;
    this._scene.backgroundMapOn = plan.backgroundMapOn;
  }

  public drawFrame(_sceneMilSecElapsed?: number) {
    this._scene.render();
    this.drawCanvasDecorations();
  }

  public setViewRect(_rect: ViewRect, _temporary: boolean) {
    // ###TODO Implement view rectangle setting logic for Cesium
  }

  public updateViewRect() {
    return this._scene.resize();
  }

  public readPixels(rect: ViewRect, _selector: Pixel.Selector, receiver: Pixel.Receiver, _excludeNonLocatable: boolean, excludedElements?: Iterable<readonly [Id64String, IModelDisplayReference]>) {
    // ###TODO Only the element nearest the center of `rect` is reported, and elements that are not locatable are not excluded.
    // NB: `rect` is specified in *CSS* pixels, as are the coordinates supplied to the buffer, because this target's devicePixelRatio is 1.
    const viewport = this._viewport;
    if (!viewport || rect.isNull) {
      receiver(undefined);
      return;
    }

    const excluded = excludedElements ? Array.from(excludedElements) : [];
    const hidden: Array<{ show: boolean }> = [];
    const pickFeature = (x: number, y: number, width: number, height: number) => this.pickFeature(viewport, x, y, width, height);
    const centerX = Math.floor((rect.left + rect.right) / 2);
    const centerY = Math.floor((rect.top + rect.bottom) / 2);
    const radius = Math.floor(Math.max(rect.width, rect.height) / 2);

    let found;
    try {
      found = this._scene.withoutDecorations(() => {
        // Look behind excluded elements by hiding each one found.
        for (let attempt = 0; attempt < 16; attempt++) {
          const nearest = findNearestPickedPixel(pickFeature, centerX, centerY, radius);
          if (!nearest || !excluded.some(([elementId, iModelRef]) => elementId === nearest.value.elementId && iModelRef === nearest.value.iModelRef))
            return nearest;

          nearest.value.source.show = false;
          hidden.push(nearest.value.source);
        }

        return undefined;
      });
    } finally {
      for (const source of hidden)
        source.show = true;
    }

    if (!found) {
      receiver(new PixelBuffer());
      return;
    }

    const { source: _source, ...feature } = found.value;
    receiver(new PixelBuffer(found.x, found.y, new Pixel.Data({
      feature,
      distanceFraction: this.computeDistanceFraction(viewport, found),
      type: Pixel.GeometryType.Surface,
      planarity: Pixel.Planarity.NonPlanar,
      batchType: BatchType.Primary,
    })));
  }

  /** The element whose feature in one of the scene's tilesets is drawn nearest the center of a rectangle of pixels, if any. */
  private pickFeature(viewport: Viewport, x: number, y: number, width: number, height: number): PickedFeature | undefined {
    const picked = this._scene.pick({ x, y }, width, height);
    const props = readTilesetFeatureProps(picked);
    if (!props)
      return undefined;

    const source = picked as { show: boolean, primitive?: unknown };
    const iModel = this._scene.getTilesetSpec(source.primitive)?.iModel;
    for (const iModelRef of viewport.iModelRefs) {
      if (iModelRef.iModel === iModel)
        return { ...props, iModelRef, source };
    }

    return undefined;
  }

  /** How far into the view's volume the geometry drawn at a pixel is, as [[Pixel.Data.distanceFraction]] expresses it. */
  private computeDistanceFraction(viewport: Viewport, pixel: XAndY): number {
    const ecef = this._scene.pickPosition(pixel);
    if (!ecef)
      return 0.5; // The depth is unknown. Place the hit on the pixel's ray, midway through the volume.

    const world = getEcefLocation(viewport.iModel).getTransform().multiplyInversePoint3d(Point3d.create(ecef.x, ecef.y, ecef.z));
    if (!world)
      return 0.5;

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
