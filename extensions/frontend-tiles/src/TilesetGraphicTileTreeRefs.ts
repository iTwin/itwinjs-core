/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64String, Logger, OrderedId64Iterable } from "@itwin/core-bentley";
import {
  IModelConnection, RenderGraphic, SceneContext, SpatialIModelDisplayReference, SpatialTileTreeReferences, TileTreeLoadStatus, TileTreeOwner, TileTreeReference,
} from "@itwin/core-frontend";
import { Range3d } from "@itwin/core-geometry";
import { createFallbackTileTreeReferences, fetchTilesetJson, ProxySpatialTileTreeReferences } from "./BatchedSpatialTileTreeRefs.js";
import { ComputeSpatialTilesetBaseUrl, CreateTilesetGraphic } from "./FrontendTiles.js";
import { loggerCategory } from "./LoggerCategory.js";

/** Adds a tileset to the scene as a graphic that streams and draws it. No iTwin.js tile tree is involved. */
class TilesetGraphicReference extends TileTreeReference {
  private readonly _treeOwner: TileTreeOwner;

  public constructor(iModel: IModelConnection, private readonly _graphic: RenderGraphic) {
    super();
    this._treeOwner = {
      iModel,
      tileTree: undefined,
      loadStatus: TileTreeLoadStatus.NotFound,
      load: () => undefined,
      [Symbol.dispose]: () => { },
      loadTree: async () => Promise.resolve(undefined),
    };
  }

  public override get treeOwner() { return this._treeOwner; }

  public override addToScene(context: SceneContext): void {
    context.outputGraphic(this._graphic);
  }

  public override unionFitRange(union: Range3d): void {
    this._graphic.unionRange(union);
  }
}

// ###TODO The whole tileset is always drawn, regardless of which models and categories the view displays, and models it omits are not drawn.
class TilesetGraphicTileTreeReferences implements SpatialTileTreeReferences {
  private readonly _ref: TilesetGraphicReference;

  public constructor(iModel: IModelConnection, graphic: RenderGraphic) {
    this._ref = new TilesetGraphicReference(iModel, graphic);
  }

  public *[Symbol.iterator](): Iterator<TileTreeReference> {
    yield this._ref;
  }

  public update(): void { }
  public setDeactivated(): void { }
  public attachToViewport(): void { }
  public detachFromViewport(): void { }
  public collectMaskRefs(_modelIds: OrderedId64Iterable, _maskTreeRefs: TileTreeReference[], _maskRange: Range3d): void { }
  public getModelsNotInMask(_maskModels: OrderedId64Iterable | undefined, _useVisible: boolean): Id64String[] | undefined { return undefined; }
}

const iModelToTilesetGraphic = new Map<IModelConnection, RenderGraphic | null | Promise<RenderGraphic | null>>();

async function createTilesetGraphic(iModel: IModelConnection, computeBaseUrl: ComputeSpatialTilesetBaseUrl, createGraphic: CreateTilesetGraphic): Promise<RenderGraphic | null> {
  try {
    const tileset = await fetchTilesetJson(iModel, computeBaseUrl);
    if (!tileset)
      return null;

    const graphic = createGraphic({ url: tileset.url, json: tileset.json, iModel });
    if (!graphic)
      Logger.logError(loggerCategory, `No graphic was supplied to draw the tileset at ${tileset.url.pathname}.`);

    return graphic ?? null;
  } catch (err) {
    Logger.logError(loggerCategory, err);
    return null;
  }
}

/** Draws the tileset published for an iModel using a graphic supplied by [[FrontendTilesOptions.createTilesetGraphic]].
 * @internal
 */
export function createTilesetGraphicTileTreeReferences(iModelRef: SpatialIModelDisplayReference, computeBaseUrl: ComputeSpatialTilesetBaseUrl, createGraphic: CreateTilesetGraphic, nopFallback: boolean): SpatialTileTreeReferences {
  const iModel = iModelRef.iModel;
  let entry = iModelToTilesetGraphic.get(iModel);
  if (undefined === entry) {
    const promise = entry = createTilesetGraphic(iModel, computeBaseUrl, createGraphic);
    iModelToTilesetGraphic.set(iModel, promise);
    iModel.onClose.addOnce(() => iModelToTilesetGraphic.delete(iModel));
    void promise.then((graphic) => {
      if (iModelToTilesetGraphic.has(iModel))
        iModelToTilesetGraphic.set(iModel, graphic);
    });
  }

  const createRefs = (graphic: RenderGraphic | null) => graphic ? new TilesetGraphicTileTreeReferences(iModel, graphic) : createFallbackTileTreeReferences(iModelRef, nopFallback);
  return entry instanceof Promise ? new ProxySpatialTileTreeReferences(iModel, entry.then(createRefs)) : createRefs(entry);
}
