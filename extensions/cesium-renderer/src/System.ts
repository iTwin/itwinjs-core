/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Logger } from "@itwin/core-bentley";
import { ElementAlignedBox3d, RenderFeatureTable } from "@itwin/core-common";
import { Transform } from "@itwin/core-geometry";
import { BatchOptions, CreateGraphicFromTemplateArgs, CustomGraphicBuilderOptions, GraphicBranch, GraphicBranchOptions, GraphicBuilder, IModelApp, IModelConnection, InstancedGraphicParams, RenderAreaPattern, RenderGeometry, RenderGraphic, RenderSystem, RenderTarget, ViewportGraphicBuilderOptions, ViewRect } from "@itwin/core-frontend";
import { CesiumOffScreenTarget, CesiumOnScreenTarget } from "./Target.js";
import { CesiumGraphic } from "./Graphic.js";
import { loggerCategory } from "./LoggerCategory.js";
import { CesiumTilesetGraphic, computeTilesetRange, TilesetBoundsProps } from "./CesiumTilesetGraphic.js";
import { CesiumDecorationBuilder, getTemplateEntries } from "./decorations/DecorationBuilder.js";

/** @internal */
export function createCesiumRenderSystem(optionsIn?: RenderSystem.Options): RenderSystem {
  return CesiumSystem.create(optionsIn);
}

/** Arguments supplied to [[createCesiumTilesetGraphic]].
 * @alpha
 */
export interface CesiumTilesetGraphicArgs {
  /** URL of the tileset.json, including any query parameters required to access it. */
  url: URL;
  /** The parsed contents of the tileset.json. */
  json: unknown;
  /** The iModel that the tileset represents. */
  iModel: IModelConnection;
}

/** Create a graphic that, when added to a viewport's scene, has Cesium stream and draw a 3D Tiles tileset located in ECEF.
 * Pass this function as `FrontendTilesOptions.createTilesetGraphic` to `initializeFrontendTiles` to draw each iModel's published tileset.
 * @returns undefined, after logging an error, if the Cesium render system is not in use or the tileset is not 3D Tiles.
 * @alpha
 */
export function createCesiumTilesetGraphic(args: CesiumTilesetGraphicArgs): RenderGraphic | undefined {
  if (!(IModelApp.renderSystem instanceof CesiumSystem)) {
    Logger.logError(loggerCategory, "createCesiumTilesetGraphic requires the Cesium render system.");
    return undefined;
  }

  // Tilesets published for iTwin.js's own renderer use a different version, tile format and coordinate system.
  const json = args.json as (TilesetBoundsProps & { asset?: { version?: unknown } }) | null | undefined;
  const version = json?.asset?.version;
  if ("0.0" !== version && "1.0" !== version && "1.1" !== version) {
    Logger.logError(loggerCategory, `Cannot draw ${args.url.pathname}: expected 3D Tiles version 0.0, 1.0 or 1.1, not "${String(version)}".`);
    return undefined;
  }

  return new CesiumTilesetGraphic({ url: args.url.toString(), iModel: args.iModel }, computeTilesetRange(json ?? {}, args.iModel));
}

/** @internal */
export class CesiumSystem extends RenderSystem {
  private _removeEventListener?: () => void;

  public get isValid(): boolean { return true; }
  /** Override maxTextureSize to prevent VertexTable assertion errors */
  public override get maxTextureSize(): number { return 4096; }

  public static create(optionsIn?: RenderSystem.Options): CesiumSystem {
    const options: RenderSystem.Options = undefined !== optionsIn ? optionsIn : {};

    // ###TODO use new CesiumJS shared context API: https://github.com/CesiumGS/cesium/pull/12635

    return new this(options);
  }

  protected constructor(options: RenderSystem.Options) {
    super(options);

    // Make this System a subscriber to the the IModelConnection onClose event
    this._removeEventListener = IModelConnection.onClose.addListener((_model) => { /* this.removeIModelMap(imodel)); */ });
  }

  public dispose() {
    // ###TODO Implement disposal logic for Cesium System if necessary
    if (undefined !== this._removeEventListener) {
      this._removeEventListener();
      this._removeEventListener = undefined;
    }
  }

  public static get instance() { return IModelApp.renderSystem as CesiumSystem; }

  public createTarget(canvas: HTMLCanvasElement): RenderTarget {
    return new CesiumOnScreenTarget(canvas);
  }

  public createOffscreenTarget(rect: ViewRect): RenderTarget {
    return new CesiumOffScreenTarget(rect);
  }

  public doIdleWork(): boolean {
    // ###TODO - should we just remove the requirement for `doIdleWork` in a System? We are not using this anywhere anymore, right?
    return false;
  }

  public createGraphic(options: CustomGraphicBuilderOptions | ViewportGraphicBuilderOptions): GraphicBuilder {
    return new CesiumDecorationBuilder(options);
  }

  // ###TODO Only what a GraphicBuilder produces is drawn, and only as a decoration. Instances, patterns, features, clips and appearance overrides are ignored.

  public override createGraphicFromTemplate(args: CreateGraphicFromTemplateArgs): RenderGraphic {
    return new CesiumGraphic(getTemplateEntries(args.template));
  }

  public override createRenderGraphic(_geometry: RenderGeometry, _instances?: InstancedGraphicParams | RenderAreaPattern): RenderGraphic | undefined {
    return new CesiumGraphic();
  }

  public createGraphicList(primitives: RenderGraphic[]): RenderGraphic {
    return new CesiumGraphic([], primitives);
  }

  public createGraphicBranch(branch: GraphicBranch, transform: Transform, _options?: GraphicBranchOptions): RenderGraphic {
    return new CesiumGraphic([], branch.entries, transform);
  }

  public createBatch(graphic: RenderGraphic, _features: RenderFeatureTable, _range: ElementAlignedBox3d, _options?: BatchOptions): RenderGraphic {
    return new CesiumGraphic([], [graphic]);
  }
}
