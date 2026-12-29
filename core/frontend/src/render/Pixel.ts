/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { Id64, Id64String } from "@itwin/core-bentley";
import { BatchType, Feature, GeometryClass } from "@itwin/core-common";
import { HitPath, HitPriority } from "../HitDetail";
import { IModelDisplayFeature, IModelDisplayReference } from "../IModelDisplayReference";
import type { IModelConnection } from "../IModelConnection";
import type { Viewport } from "../Viewport";

/** The feature stored on a [[Pixel.Data]]: a genuine [Feature]($common) - preserving `instanceof`, `equals`, `compare`,
 * and `isDefined`/`isUndefined` for pre-existing consumers - augmented with the [[ModelFeature.modelId]] and the
 * [[IModelDisplayReference]] through which the geometry was displayed.
 */
class PixelFeature extends Feature implements IModelDisplayFeature {
  public readonly modelId: Id64String;
  public readonly iModelRef: IModelDisplayReference;

  public constructor(feature: IModelDisplayFeature) {
    super(feature.elementId, feature.subCategoryId, feature.geometryClass);
    this.modelId = feature.modelId;
    this.iModelRef = feature.iModelRef;
  }
}

/** Describes aspects of a pixel as read from a [[Viewport]].
 * @see [[Viewport.readPixels]].
 * @public
 * @extensions
 */
export namespace Pixel {
  /** Describes a single pixel within a [[Pixel.Buffer]]. */
  export class Data {
    /** The feature that produced the pixel.
     * The value is an instance of the [Feature]($common) class - as it was before iModel display references were
     * introduced - augmented with the [[ModelFeature.modelId]] and [[IModelDisplayFeature.iModelRef]] identifying
     * the model and display reference from which the geometry originated.
     * @beta
     */
    public readonly feature?: Feature & IModelDisplayFeature;
    /** The Id of the model containing this pixel's [[feature]]. */
    public get modelId(): Id64String | undefined { return this.feature?.modelId; }
    /** The iModel from which the geometry producing the pixel originated.
     * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[feature]]'s [[IModelDisplayFeature.iModelRef]] instead.
     * @note Previously, this was defined only for geometry originating from an iModel other than the [[Viewport]]'s own.
     * It is now defined for every pixel produced by a feature, including those originating from the viewport's primary iModel.
     */
    public get iModel(): IModelConnection | undefined { return this.feature?.iModelRef.iModel; }
    /** The pixel's depth in [[CoordSystem.Npc]] coordinates (0 to 1), or -1 if depth was not written or not requested. */
    public readonly distanceFraction: number;
    /** The type of geometry that produced the pixel. */
    public readonly type: GeometryType;
    /** The planarity of the geometry that produced the pixel. */
    public readonly planarity: Planarity;
    /** @internal */
    public readonly batchType?: BatchType;
    /** @internal */
    public readonly tileId?: string;
    /** The Id of the [ViewAttachment]($backend), if any, from which the pixel originated.
     * @beta
     */
    public readonly viewAttachmentId?: Id64String;
    /** True if the pixel originated from a [[SpatialViewState]] attached via a [SectionDrawing]($backend).
     * @beta
     */
    public readonly inSectionDrawingAttachment: boolean;
    /** @internal */
    public get isClassifier(): boolean {
      return undefined !== this.batchType && BatchType.Primary !== this.batchType;
    }

    /** @internal */
    public constructor(args?: {
      feature?: IModelDisplayFeature;
      distanceFraction?: number;
      type?: GeometryType;
      planarity?: Planarity;
      batchType?: BatchType;
      tileId?: string;
      viewAttachmentId?: string;
      inSectionDrawingAttachment?: boolean;
    }) {
      this.distanceFraction = args?.distanceFraction ?? -1;
      this.type = args?.type ?? GeometryType.Unknown;
      this.planarity = args?.planarity ?? Planarity.Unknown;
      this.inSectionDrawingAttachment = true === args?.inSectionDrawingAttachment;

      if (!args) {
        return;
      }

      if (args.feature)
        this.feature = new PixelFeature(args.feature);

      this.tileId = args.tileId;
      this.viewAttachmentId = args.viewAttachmentId;
    }

    /** The Id of the element that produced the pixel. */
    public get elementId(): Id64String | undefined {
      return this.feature?.elementId;
    }

    /** The Id of the [SubCategory]($backend) that produced the pixel. */
    public get subCategoryId(): Id64String | undefined {
      return this.feature?.subCategoryId;
    }

    /** The class of geometry that produced the pixel. */
    public get geometryClass(): GeometryClass | undefined {
      return this.feature?.geometryClass;
    }

    /** Computes the [[HitPriority]] of this pixel based on its [[type]] and [[planarity]]. */
    public computeHitPriority(): HitPriority {
      switch (this.type) {
        case Pixel.GeometryType.Surface:
          return Pixel.Planarity.Planar === this.planarity ? HitPriority.PlanarSurface : HitPriority.NonPlanarSurface;
        case Pixel.GeometryType.Linear:
          return HitPriority.WireEdge;
        case Pixel.GeometryType.Edge:
          return Pixel.Planarity.Planar === this.planarity ? HitPriority.PlanarEdge : HitPriority.NonPlanarEdge;
        case Pixel.GeometryType.Silhouette:
          return HitPriority.SilhouetteEdge;
        default:
          return HitPriority.Unknown;
      }
    }

    /** Convert this pixel to a [[Pixel.HitProps]] suitable for constructing a [[HitDetail]].
     * @param viewport The viewport in which the hit originated.
     */
    public toHitProps(viewport: Viewport): Pixel.HitProps {
      let path: HitPath | undefined;
      if (this.viewAttachmentId) {
        const attachmentViewport = viewport.view.getAttachmentViewport({ viewAttachmentId: this.viewAttachmentId });
        if (attachmentViewport) {
          path = {
            viewAttachment: {
              viewport: attachmentViewport,
              id: this.viewAttachmentId,
            },
          };
        }
      }

      if (this.inSectionDrawingAttachment) {
        const checkVp = path?.viewAttachment?.viewport ?? viewport;
        const attachVp = checkVp.view.getAttachmentViewport({ inSectionDrawingAttachment: true });
        if (attachVp) {
          path = path ?? {};
          path.sectionDrawingAttachment = { viewport: attachVp };
        }
      }

      const feature = this.feature ?? {
        elementId: Id64.invalid,
        subCategoryId: Id64.invalid,
        modelId: Id64.invalid,
        geometryClass: GeometryClass.Primary,
        iModelRef: viewport.iModelRefs.primary,
      };

      return {
        feature,
        /* eslint-disable @typescript-eslint/no-deprecated -- populated for backward compatibility until removal */
        sourceId: this.elementId ?? Id64.invalid,
        subCategoryId: this.subCategoryId,
        geometryClass: this.geometryClass,
        modelId: this.modelId,
        /* eslint-enable @typescript-eslint/no-deprecated */
        priority: this.computeHitPriority(),
        distFraction: this.distanceFraction,
        tileId: this.tileId,
        isClassifier: this.isClassifier,
        path,
      };
    }
  }

  /** Describes a subset of [[HitDetailFeatureProps]] computed from a [[Pixel.Data]], suitable for constructing a [[HitDetail]].
   * For example, the following function creates a `HitDetail` from a `Pixel.Data` and other hit information:
   * ```ts
   *  function makeHitDetail(pixel: Pixel.Data, viewport: ScreenViewport, testPoint: Point3d, hitSource: HitSource, hitPoint: Point3d, distXY: number): HitDetail {
   *    return new HitDetail({
   *      ...pixel.toHitProps(viewport),
   *      viewport, testPoint, hitSource, hitPoint, distXY,
   *    };
   *  }
   * ```
   * @see [[Data.toHitProps]] to convert a [[Pixel.Data]] to a `HitProps`.
   * @public
   */
  export interface HitProps {
    /** The source of the geometry. This may be a persistent element Id, or a transient Id used for, e.g., pickable decorations.
     * @beta
     */
    feature: IModelDisplayFeature;
    /** The source of the geometry. This may be a persistent element Id, or a transient Id used for, e.g., pickable decorations.
     * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[feature]]'s [[ModelFeature.elementId]] instead.
     */
    sourceId: Id64String;
    /** The [SubCategory]($backend) to which the hit geometry belongs.
     * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[feature]]'s [[ModelFeature.subCategoryId]] instead.
     */
    subCategoryId?: Id64String;
    /** The class of the hit geometry.
     * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[feature]]'s [[ModelFeature.geometryClass]] instead.
     */
    geometryClass?: GeometryClass;
    /** The Id of the [[ModelState]] from which the hit originated.
     * @deprecated in 5.16.0 - will not be removed until after 2027-12-03. Use [[feature]]'s [[ModelFeature.modelId]] instead.
     */
    modelId?: Id64String;
    /** The hit geometry priority/classification. */
    priority: HitPriority;
    /** The distance in view coordinates between the hit and the near plane. */
    distFraction: number;
    /** @internal chiefly for debugging */
    tileId?: string;
    /** True if the hit originated from a reality model classifier.
     * @alpha
     */
    isClassifier?: boolean;
    /** Path through which the hit was located.
     * @beta
     */
    path?: HitPath;
  }

  /** Describes the type of geometry that produced the [[Pixel.Data]]. */
  export enum GeometryType {
    /** [[Pixel.Selector.GeometryAndDistance]] was not specified, or the type could not be determined. */
    Unknown, // Geometry was not selected, or type could not be determined
    /** No geometry was rendered to this pixel. */
    None,
    /** A surface produced this pixel. */
    Surface,
    /** A point primitive or polyline produced this pixel. */
    Linear,
    /** This pixel was produced by an edge of a surface. */
    Edge,
    /** This pixel was produced by a silhouette edge of a curved surface. */
    Silhouette,
  }

  /** Describes the planarity of the foremost geometry which produced the pixel. */
  export enum Planarity {
    /** [[Pixel.Selector.GeometryAndDistance]] was not specified, or the planarity could not be determined. */
    Unknown,
    /** No geometry was rendered to this pixel. */
    None,
    /** Planar geometry produced this pixel. */
    Planar,
    /** Non-planar geometry produced this pixel. */
    NonPlanar,
  }

  /**
   * Bit-mask by which callers of [[Viewport.readPixels]] specify which aspects are of interest.
   * Aspects not specified will be omitted from the returned data.
   */
  export enum Selector {
    None = 0,
    /** Select the [[Feature]] which produced each pixel. */
    // eslint-disable-next-line @typescript-eslint/no-shadow -- pre-existing public enum member; renaming would break the API.
    Feature = 1 << 0,
    /** Select the type and planarity of geometry which produced each pixel as well as the fraction of its distance between the near and far planes. */
    GeometryAndDistance = 1 << 2,
    /** Select all aspects of each pixel. */
    All = GeometryAndDistance | Feature,
  }

  /** A rectangular array of pixels as read from a [[Viewport]]'s frame buffer. Each pixel is represented as a [[Pixel.Data]] object.
   * The contents of the pixel buffer will be specified using device pixels, not CSS pixels. See [[Viewport.devicePixelRatio]] and [[Viewport.cssPixelsToDevicePixels]].
   * @see [[Viewport.readPixels]].
   */
  export interface Buffer {
    /** Retrieve the data associated with the pixel at (x,y) in view coordinates. */
    getPixel(x: number, y: number): Data;
  }

  /** A function which receives the results of a call to [[Viewport.readPixels]].
   * @note The contents of the buffer become invalid once the Receiver function returns. Do not store a reference to it.
   */
  export type Receiver = (pixels: Buffer | undefined) => void;
}
