/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { disposeArray, Id64String } from "@itwin/core-bentley";
import {
  ContourDisplay,
  FeatureAppearanceProvider, HiddenLine, RealityModelDisplaySettings, ViewFlagOverrides, ViewFlags,
} from "@itwin/core-common";
import { FeatureSymbology } from "./FeatureSymbology";
import { RenderClipVolume } from "./RenderClipVolume";
import { RenderGraphic } from "./RenderGraphic";
import { RenderMemory } from "./RenderMemory";
import { RenderPlanarClassifier } from "../internal/render/RenderPlanarClassifier";
import { RenderTextureDrape } from "../internal/render/RenderTextureDrape";
import { Geometry, Range3d, Transform, XYAndZ } from "@itwin/core-geometry";
import { AnimationNodeId } from "../common/internal/render/AnimationNodeId";
import { GraphicBranchFrustum } from "../internal/render/GraphicBranchFrustum";
import { IModelDisplayReference } from "../IModelDisplayReference";
import { IModelConnection } from "../IModelConnection";

/**
 * A node in a scene graph. The branch itself is not renderable. Instead it contains a list of RenderGraphics,
 * and a transform, symbology overrides, and clip volume which are to be applied when rendering them.
 * Branches can be nested to build an arbitrarily-complex scene graph.
 * @see [[RenderSystem.createBranch]]
 * @public
 * @extensions
 */
export class GraphicBranch implements Disposable /* , RenderMemory.Consumer */ {
  /** The child nodes of this branch */
  public readonly entries: RenderGraphic[] = [];
  /** If true, when the branch is disposed of, the RenderGraphics in its entries array will also be disposed */
  public readonly ownsEntries: boolean;
  /** Selectively overrides the view's [ViewFlags]($common) while drawing graphics within this branch. The default overrides nothing.
   * @see [[setViewFlagOverrides]].
   */
  public viewFlagOverrides: ViewFlagOverrides = {};
  /** Controls how reality models are displayed within this branch.
   * @beta
   */
  public realityModelDisplaySettings?: RealityModelDisplaySettings;
  /** @internal */
  public realityModelRange?: Range3d;
  /** Optional symbology overrides to be applied to all graphics in this branch */
  public symbologyOverrides?: FeatureSymbology.Overrides;
  /** The iModel reference whose symbology overrides the renderer applies to all graphics in this branch, looked up when the branch is drawn.
   * Ignored if [[symbologyOverrides]] is defined.
   * @internal
   */
  public symbologyOverridesSource?: IModelDisplayReference;
  /** Optional animation branch Id that incorporates the model Id and, for element timelines, the batch Id.
   * @internal
   */
  public animationId?: string;
  /** Identifies the node in the [RenderSchedule.Script]($backend) with which this branch is associated.
   * @internal
   */
  public animationNodeId?: AnimationNodeId | number;

  /** Identifies the "group" to which this branch belongs.
   * Groups represent cross-cutting subsets of a tile tree's contents.
   * For example, if a tile tree contains geometry from multiple models, each model (or smaller groups of multiple models) could be considered a group.
   * The top-level branches containing graphics from multiple tiles will each specify the group they represent, and the child branches within each
   * tile will likewise specify the group to which they belong.
   * When drawing, only the graphics within a tile that correlate with the current group will be drawn.
   * Groups cannot nest.
   * @internal
   */
  public groupNodeId?: number;

  /** Constructor
   * @param ownsEntries If true, when this branch is [[dispose]]d, all of the [[RenderGraphic]]s it contains will also be disposed.
   */
  public constructor(ownsEntries: boolean = false) {
    this.ownsEntries = ownsEntries;
  }

  /** Add a graphic to this branch. */
  public add(graphic: RenderGraphic): void {
    this.entries.push(graphic);
  }

  /** Compute the view flags that result from applying this branch's [[viewFlagOverrides]] to the input flags.
   * @param flags The input view flags, e.g., from the view's [[DisplayStyleState]].
   * @returns The result of applying [[viewFlagOverrides]] to `flags`.
   */
  public getViewFlags(flags: ViewFlags): ViewFlags {
    return flags.override(this.viewFlagOverrides);
  }

  /** Set [[viewFlagOverrides]] to override **all** ViewFlags as specified by `flags`. */
  public setViewFlags(flags: ViewFlags): void {
    this.viewFlagOverrides = { ...flags };
  }

  /** Change [[viewFlagOverrides]]. */
  public setViewFlagOverrides(ovr: ViewFlagOverrides): void {
    this.viewFlagOverrides = { ...ovr };
  }

  /** Disposes of all graphics in this branch, if and only if [[ownsEntries]] is true. */
  public [Symbol.dispose]() {
    this.clear();
  }

  /** @deprecated in 5.0 - might be removed in next major version. Use [Symbol.dispose] instead. */
  public dispose() {
    this[Symbol.dispose]();
  }

  /** Returns true if this branch contains no graphics. */
  public get isEmpty(): boolean {
    return 0 === this.entries.length;
  }

  /** Empties the list of [[RenderGraphic]]s contained in this branch, and if the [[ownsEntries]] flag is set, also disposes of them. */
  public clear(): void {
    if (this.ownsEntries)
      disposeArray(this.entries);
    else
      this.entries.length = 0;
  }

  /** @internal */
  public collectStatistics(stats: RenderMemory.Statistics): void {
    for (const entry of this.entries)
      entry.collectStatistics(stats);
  }
}

/** Configures eye-space depth biasing for graphics within a [[GraphicBranch]], shifting fragment depth
 * along the view ray toward the camera (positive) or away from it (negative) without altering
 * screen-space XY projection. Works with both logarithmic and linear depth buffers.
 * @beta
 */
export interface DepthBias {
  /** View-adaptive eye-space offset in screen pixels at each fragment's depth (positive pulls closer to the camera).
   * Scales automatically with zoom level and perspective distance, making it well suited for contours, decals,
   * and lane markings drawn over LOD-decimated tile meshes.
   */
  readonly pixels: number;
  /** Optional maximum magnitude of the eye-space bias in meters (default: unbounded).
   * Caps the pixel-scaled bias when zoomed far out so biased graphics (e.g., terrain contours or road markings)
   * do not pull in front of elevated structures such as buildings or bridges.
   */
  readonly maxMeters?: number;
  /** Optional slope-scale factor (analogous to OpenGL's `glPolygonOffset` factor, default: 0).
   * Adds `slopeScale * max(|dFdx(eyeDepth)|, |dFdy(eyeDepth)|)` in the fragment shader so oblique/grazing
   * surfaces receive extra bias proportional to view-ray foreshortening without over-biasing head-on geometry.
   */
  readonly slopeScale?: number;
  /** Optional world-space preferred front-side direction (e.g., `Vector3d.unitZ()` for upward-facing terrains
   * and roadways). When specified, the bias pulls toward the camera when viewing from the front side of `direction`
   * and reverses (pushes away from the camera) when viewing from the back side — preventing contours, decals, and
   * annotations from bleeding through the underside of 0-thickness single-sheet surfaces without adding any XY drift.
   */
  readonly direction?: XYAndZ;
}

/** Live frustum metrics supplied to a [[DepthBiasProvider]] at draw time (reused per frame with zero allocations).
 * @beta
 */
export interface DepthBiasContext {
  /** World-space camera +Z axis (unit vector pointing from target toward the camera). */
  readonly viewZ: Readonly<XYAndZ>;
  /** True if the active frustum is perspective; false if orthographic. */
  readonly isPerspective: boolean;
  /** Approximate size of one screen pixel in meters at `worldPoint` (or the frustum center if omitted). */
  getPixelSizeAtPoint(worldPoint?: XYAndZ): number;
}

/** Callback evaluated at draw time (at most once per branch per frame) to compute view-dependent [[DepthBias]]
 * without requiring cached [[GraphicBranch]]es or decorations to be rebuilt on zoom/orbit.
 * @beta
 */
export type DepthBiasProvider = (context: DepthBiasContext) => DepthBias | undefined;

/** Options for [[DepthBias.createAdaptive]].
 * @beta
 */
export interface AdaptiveDepthBiasOptions {
  /** Base pixel bias at head-on viewing angle (default: `4.0`). */
  readonly basePixels?: number;
  /** Optional world-space reference point (or callback returning a clamped point) for sampling pixel size.
   * When omitted, samples at the frustum center.
   */
  readonly referencePoint?: XYAndZ | ((context: DepthBiasContext) => XYAndZ | undefined);
  /** Minimum eye-space bias cap in meters when zoomed close (default: `0.35`). */
  readonly minMeters?: number;
  /** Maximum eye-space bias cap in meters when zoomed far out (default: `1.75`). */
  readonly maxMeters?: number;
  /** Maximum pixel bias after oblique/zoom scaling (default: `12.0`). */
  readonly maxPixels?: number;
  /** Maximum slope-scale factor at grazing viewing angles (default: `2.5`). */
  readonly maxSlopeScale?: number;
  /** Minimum slope-scale factor at head-on viewing angles (default: `0.5`). */
  readonly minSlopeScale?: number;
  /** Extra additive pixel margin (useful for annotations anchored on biased contours, default: `0`). */
  readonly extraPixels?: number;
  /** Optional world-space preferred front-side direction (e.g., `Vector3d.unitZ()`). */
  readonly direction?: XYAndZ;
}

/** Options for [[DepthBias.fromChordTolerance]].
 * @beta
 */
export interface TileDepthBiasOptions {
  /** Maximum geometric chord/decimation error of the underlying surface tile in meters
   * (for an iTwin.js [[Tile]], `tile.radius / tile.maximumSize`).
   */
  readonly chordTolerance: number;
  /** Approximate size of one screen pixel in meters at the tile's closest point to the camera
   * (e.g., `TileDrawArgs.getPixelSizeInMetersAtClosestPoint(tile)` or `Viewport.getPixelSizeAtPoint(center)`).
   */
  readonly pixelSize: number;
  /** Optional maximum eye-space bias cap in meters (defaults to `clamp(chordTolerance * 3, 0.35, 1.75)`). */
  readonly maxMeters?: number;
  /** Optional slope-scale factor for grazing surfaces (default: `1.0`). */
  readonly slopeScale?: number;
  /** Optional world-space preferred front-side direction (e.g., `Vector3d.unitZ()`). */
  readonly direction?: XYAndZ;
}

/** Factory helpers for constructing view-adaptive [[DepthBiasProvider]]s and tile-calibrated [[DepthBias]] values.
 * @beta
 */
export namespace DepthBias {
  /** Computes a static [[DepthBias]] calibrated to a tile's geometric `chordTolerance` and current `pixelSize`.
   * Intended for tile trees (e.g., custom contour/marking tile trees) and persisted elements where each tile
   * already knows its LOD chord tolerance, avoiding any per-frame callback.
   */
  export function fromChordTolerance(options: TileDepthBiasOptions): DepthBias {
    const chordPixels = options.pixelSize > 1.0e-6 ? (options.chordTolerance / options.pixelSize) : 0;
    const pixels = Geometry.clamp(chordPixels * 1.5 + 2.0, 2.0, 12.0);
    const maxMeters = options.maxMeters ?? Geometry.clamp(options.chordTolerance * 3.0, 0.35, 1.75);
    return {
      pixels,
      maxMeters,
      slopeScale: options.slopeScale ?? 1.0,
      direction: options.direction,
    };
  }

  /** Convenience wrapper over [[fromChordTolerance]] for an iTwin.js [[Tile]] (`chordTolerance = tile.radius / tile.maximumSize`). */
  export function fromTile(
    tile: { readonly radius: number, readonly maximumSize: number },
    pixelSize: number,
    options?: Omit<TileDepthBiasOptions, "chordTolerance" | "pixelSize">,
  ): DepthBias {
    const chordTolerance = tile.maximumSize > 0 ? tile.radius / tile.maximumSize : 0;
    return fromChordTolerance({ ...options, chordTolerance, pixelSize });
  }

  /** Creates a reusable [[DepthBiasProvider]] that adapts `pixels`, `slopeScale`, and `maxMeters` per frame
   * based on live pixel size and camera obliqueness, keeping cached [[GraphicBranch]]es static across zoom/orbit.
   * @note Reuses a single internal result object across invocations to avoid per-frame allocations.
   */
  export function createAdaptive(options?: AdaptiveDepthBiasOptions): DepthBiasProvider {
    const basePixels = options?.basePixels ?? 4.0;
    const minMeters = options?.minMeters ?? 0.35;
    const maxMeters = options?.maxMeters ?? 1.75;
    const maxPixels = options?.maxPixels ?? 12.0;
    const minSlopeScale = options?.minSlopeScale ?? 0.5;
    const maxSlopeScale = options?.maxSlopeScale ?? 2.5;
    const extraPixels = options?.extraPixels ?? 0.0;
    const direction = options?.direction;
    const refPointOpt = options?.referencePoint;
    let dirLen = 0;
    if (direction) {
      const lenSq = direction.x * direction.x + direction.y * direction.y + direction.z * direction.z;
      if (lenSq > 1.0e-12)
        dirLen = Math.sqrt(lenSq);
    }

    // Reused mutable result to avoid per-frame allocations in the hot render loop.
    const result: { pixels: number, maxMeters: number, slopeScale: number, direction?: XYAndZ } = {
      pixels: basePixels,
      maxMeters,
      slopeScale: minSlopeScale,
      direction,
    };

    return (ctx: DepthBiasContext): DepthBias => {
      const refPt = typeof refPointOpt === "function" ? refPointOpt(ctx) : refPointOpt;
      const pixelSize = Math.max(1.0e-4, ctx.getPixelSizeAtPoint(refPt));
      const vz = ctx.viewZ;
      const cosTilt = dirLen > 0 && direction
        ? Math.abs((vz.x * direction.x + vz.y * direction.y + vz.z * direction.z) / dirLen)
        : Math.abs(vz.z);
      const tiltFactor = 1.0 / Math.max(0.45, cosTilt);

      const closeZoomExtra = pixelSize < 0.06 ? Geometry.clamp(Math.log2(0.06 / pixelSize) * 0.75, 0, 2.5) : 0;
      const farZoomExtra = pixelSize > 0.15 ? Geometry.clamp(Math.log2(pixelSize / 0.15) * 0.5, 0, 2.0) : 0;
      const pixels = Geometry.clamp(basePixels * tiltFactor + closeZoomExtra + farZoomExtra + extraPixels, 2.0, maxPixels);
      const slopeScale = Geometry.clamp((1.0 - cosTilt) * maxSlopeScale, minSlopeScale, maxSlopeScale);
      const cap = Geometry.clamp(Math.max(minMeters, pixelSize * pixels * 1.25), minMeters, maxMeters);

      result.pixels = pixels;
      result.maxMeters = cap;
      result.slopeScale = slopeScale;
      result.direction = direction;
      return result;
    };
  }
}

/** Configures GPU anchor-point occlusion culling for [[GraphicType.WorldAnnotation]] graphics (e.g., elevation
 * labels, billboards, callouts, leader lines, and pins).
 *
 * Instead of per-pixel depth testing (which can partially clip text or icons on curved slopes),
 * the vertex shader tests a single 3D anchor point against the opaque scene depth buffer.
 * If the anchor is occluded (e.g., beneath a proposed surface, wall, or building), the entire
 * annotation is atomically culled on the GPU with zero CPU readback; otherwise it renders unclipped.
 *
 * Combine with [[GraphicBranchOptions.depthBias]] so an anchor lying directly on a decimated mesh
 * is not self-occluded while still being occluded by geometry above it.
 * @beta
 */
export interface OcclusionCulling {
  /** World-space 3D anchor point to test against the opaque scene depth buffer.
   * When both `anchor` and `localAnchor` are omitted, tests the branch's local origin `(0, 0, 0)` (or each
   * instance's transform origin for instanced graphics, or [[BatchOptions.occlusionAnchors]] for batched graphics).
   */
  readonly anchor?: XYAndZ;
  /** Local-space 3D anchor point transformed by the branch's (and each instance's) model-view matrix before
   * testing against the opaque scene depth buffer. Useful when a template or branch's transform origin is at
   * a billboard/rotation pivot rather than the surface contact point (e.g., `{ x: 0, y: 0, z: -2.5 }`).
   * Takes precedence over `anchor` when both are specified.
   */
  readonly localAnchor?: XYAndZ;
}

/** Options passed to [[RenderSystem.createGraphicBranch]].
 * @public
 * @extensions
 */
export interface GraphicBranchOptions {
  /** Clip applied to the graphics in the branch. */
  clipVolume?: RenderClipVolume;
  /** @internal */
  classifierOrDrape?: RenderPlanarClassifier | RenderTextureDrape;
  /** Optionally replaces the view's hidden line settings when drawing the branch. */
  hline?: HiddenLine.Settings;
  /** The iModel reference from which these graphics originate. If unspecified, the iModel reference from any parent [[GraphicBranch]] is inherited by this branch.
   * Otherwise, it defaults to the view's primary iModel reference ([[IModelDisplayReferences.primary]]).
   * @beta
   */
  iModelRef?: IModelDisplayReference;
  /** The iModel from which the graphics originate, if different than that associated with the view.
   * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[iModelRef]] instead. When this property is supplied without [[iModelRef]], the graphics are
   * attributed to the view's [[IModelDisplayReference]] displaying this iModel if one exists, or otherwise to a reference
   * identifying it as a foreign iModel. If both are supplied, [[iModelRef]] takes precedence.
   */
  iModel?: IModelConnection;
  /** An optional transform from the coordinate system of [[iModel]] to those of a different [[IModelConnection]].
   * This is used by [[AccuSnap]] when displaying one iModel in the context of another iModel (i.e., the iModel associated
   * with the [[Viewport]]).
   * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[iModelRef]] instead - the transform is supplied by [[IModelDisplayReference.linearTransformToParent]].
   * When this property is supplied along with [[iModel]] and without [[iModelRef]], the graphics are attributed to a
   * reference whose `linearTransformToParent` is this transform.
   */
  transformFromIModel?: Transform;
  /** @internal */
  frustum?: GraphicBranchFrustum;
  /** Supplements the view's [[FeatureSymbology.Overrides]] for graphics in the branch. */
  appearanceProvider?: FeatureAppearanceProvider;
  /** @internal Secondary planar classifiers (map layers) */
  secondaryClassifiers?: Map<number, RenderPlanarClassifier>;
  /** The Id of the [ViewAttachment]($backend) from which this branch's graphics originated.
   * @internal
   */
  viewAttachmentId?: Id64String;
  /** @internal */
  inSectionDrawingAttachment?: boolean;
  /** If true, the view's [DisplayStyleSettings.clipStyle]($common) will be disabled for this branch.
   * No [ClipStyle.insideColor]($common), [ClipStyle.outsideColor]($common), or [ClipStyle.intersectionStyle]($common) will be applied.
   */
  disableClipStyle?: true;
  /** Optional eye-space depth bias applied to all graphics in this branch (positive values pull closer to the camera
   * without shifting screen-space XY coordinates). Accepts a number in screen pixels, a static [[DepthBias]],
   * or a [[DepthBiasProvider]] callback (such as [[DepthBias.createAdaptive]]) evaluated once per branch per frame.
   * @beta
   */
  depthBias?: number | DepthBias | DepthBiasProvider;
  /** Controls GPU anchor-point occlusion culling for [[GraphicType.WorldAnnotation]] graphics.
   * Occlusion culling is enabled by default in [[GraphicType.WorldAnnotation]] (testing each feature's
   * [[BatchOptions.occlusionAnchors]], an explicit [[OcclusionCulling.anchor]], or the branch/instance origin);
   * pass `false` to disable occlusion culling for a sub-branch, or pass an [[OcclusionCulling]] with an explicit
   * world-space `anchor`.
   * @beta
   */
  cullWhenOccluded?: boolean | OcclusionCulling;
  /** @internal */
  contours?: ContourDisplay;
}
