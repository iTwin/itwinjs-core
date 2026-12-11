/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64String, Logger, OrderedId64Iterable } from "@itwin/core-bentley";
import {
  AttachToViewportArgs, createSpatialTileTreeReferences, IModelConnection, SceneContext, SpatialIModelDisplayReference, SpatialTileTreeReferences,
  TileTreeLoadStatus, TileTreeOwner, TileTreeReference,
} from "@itwin/core-frontend";
import { Point3d, Range3d, Transform } from "@itwin/core-geometry";
import { getEcefLocation } from "./CesiumScene.js";
import { CesiumTilesetGraphic } from "./CesiumTilesetGraphic.js";
import { loggerCategory } from "./LoggerCategory.js";

/** Options supplied to [[initializeCesiumTilesets]].
 * @alpha
 */
export interface CesiumTilesetsOptions {
  /** Provides the base URL of the published tileset representing all of the spatial models in an iModel, or `undefined` if it has none.
   * The tileset is expected to reside at "baseUrl/tileset.json", to have been produced by the [mesh export service](https://developer.bentley.com/apis/mesh-export/),
   * and to be located in ECEF. Query parameters on the base URL are used to request the tileset and its tiles.
   */
  computeSpatialTilesetBaseUrl: (iModel: IModelConnection) => Promise<URL | undefined>;
}

/** Draw the spatial models of each iModel using its published 3D Tiles tileset, streamed and rendered by Cesium, instead of tiles produced by iTwin.js.
 * An iModel with no published tileset is unaffected. Requires the Cesium render system.
 * @alpha
 */
export function initializeCesiumTilesets(options: CesiumTilesetsOptions): void {
  SpatialTileTreeReferences.create = (iModelRef: SpatialIModelDisplayReference) => createCesiumSpatialTileTreeReferences(iModelRef, options.computeSpatialTilesetBaseUrl);
}

/** A published tileset and what a view needs to know about it before Cesium loads it. */
interface TilesetInfo {
  readonly graphic: CesiumTilesetGraphic;
  /** The tileset's bounds in the iModel's spatial coordinates. Null if they could not be determined. */
  readonly range: Range3d;
}

/** The subset of tileset.json needed to determine a tileset's bounds. */
interface TilesetJson {
  root?: {
    transform?: number[];
    boundingVolume?: { box?: number[], sphere?: number[] };
  };
}

/** Compute the bounds of a tileset's root tile in the iModel's spatial coordinates. The root's volume is often much looser than its contents,
 * so the result is limited to the project extents if the two overlap.
 * @internal
 */
export function computeTilesetRange(json: TilesetJson, iModel: IModelConnection): Range3d {
  const range = Range3d.createNull();
  const root = json.root;
  const { box, sphere } = root?.boundingVolume ?? {};
  const corners: Point3d[] = [];
  if (box?.length === 12) {
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        for (const z of [-1, 1])
          corners.push(new Point3d(box[0] + x * box[3] + y * box[6] + z * box[9], box[1] + x * box[4] + y * box[7] + z * box[10], box[2] + x * box[5] + y * box[8] + z * box[11]));
      }
    }
  } else if (sphere?.length === 4) {
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        for (const z of [-1, 1])
          corners.push(new Point3d(sphere[0] + x * sphere[3], sphere[1] + y * sphere[3], sphere[2] + z * sphere[3]));
      }
    }
  }

  const ecefToSpatial = getEcefLocation(iModel).getTransform().inverse();
  if (!ecefToSpatial)
    return range;

  // 3D Tiles stores matrices in column-major order.
  const t = root?.transform;
  const tileToEcef = t?.length === 16 ? Transform.createRowValues(t[0], t[4], t[8], t[12], t[1], t[5], t[9], t[13], t[2], t[6], t[10], t[14]) : undefined;
  const tileToSpatial = tileToEcef ? ecefToSpatial.multiplyTransformTransform(tileToEcef) : ecefToSpatial;
  for (const corner of corners)
    range.extendPoint(tileToSpatial.multiplyPoint3d(corner));

  const clipped = range.intersect(iModel.projectExtents);
  return clipped.isNull ? range : clipped;
}

const tilesetsByIModel = new Map<IModelConnection, TilesetInfo | null | Promise<TilesetInfo | null>>();

async function fetchTilesetInfo(iModel: IModelConnection, computeBaseUrl: CesiumTilesetsOptions["computeSpatialTilesetBaseUrl"]): Promise<TilesetInfo | null> {
  try {
    const baseUrl = await computeBaseUrl(iModel);
    if (!baseUrl)
      return null;

    const url = new URL("tileset.json", baseUrl);
    url.search = baseUrl.search;
    const response = await fetch(url.toString());
    const json = await response.json() as TilesetJson;
    return { graphic: new CesiumTilesetGraphic({ url: url.toString() }), range: computeTilesetRange(json, iModel) };
  } catch (err) {
    Logger.logError(loggerCategory, `Failed to obtain tileset: ${String(err)}`);
    return null;
  }
}

/** Never supplies an iTwin.js tile tree, because Cesium does the streaming and drawing. */
function createTreeOwner(iModel: IModelConnection, loadStatus: TileTreeLoadStatus): TileTreeOwner {
  return {
    iModel,
    tileTree: undefined,
    loadStatus,
    load: () => undefined,
    [Symbol.dispose]: () => { },
    loadTree: async () => Promise.resolve(undefined),
  };
}

/** Adds a tileset to the scene as a placeholder graphic for the Cesium render target to resolve. */
class TilesetTreeReference extends TileTreeReference {
  private readonly _treeOwner: TileTreeOwner;

  public constructor(iModel: IModelConnection, private readonly _info: TilesetInfo) {
    super();
    this._treeOwner = createTreeOwner(iModel, TileTreeLoadStatus.NotFound);
  }

  public override get treeOwner() { return this._treeOwner; }

  public override addToScene(context: SceneContext): void {
    context.outputGraphic(this._info.graphic);
  }

  public override unionFitRange(union: Range3d): void {
    union.extendRange(this._info.range);
  }
}

/** Stands in while the tileset's URL is being obtained, so the view is not considered fully loaded. */
class LoadingTreeReference extends TileTreeReference {
  private readonly _treeOwner: TileTreeOwner;

  public constructor(iModel: IModelConnection) {
    super();
    this._treeOwner = createTreeOwner(iModel, TileTreeLoadStatus.NotLoaded);
  }

  public override get treeOwner() { return this._treeOwner; }
}

class TilesetTileTreeReferences implements SpatialTileTreeReferences {
  private readonly _ref: TilesetTreeReference;

  public constructor(iModel: IModelConnection, info: TilesetInfo) {
    this._ref = new TilesetTreeReference(iModel, info);
  }

  public *[Symbol.iterator](): Iterator<TileTreeReference> {
    yield this._ref;
  }

  // ###TODO The whole tileset is always drawn, regardless of which models and categories the view displays.
  public update(): void { }
  public setDeactivated(): void { }
  public attachToViewport(_args: AttachToViewportArgs): void { }
  public detachFromViewport(): void { }
  public collectMaskRefs(_modelIds: OrderedId64Iterable, _maskTreeRefs: TileTreeReference[], _maskRange: Range3d): void { }
  public getModelsNotInMask(_maskModels: OrderedId64Iterable | undefined, _useVisible: boolean): Id64String[] | undefined { return undefined; }
}

/** Stands in until we know whether the iModel has a tileset, then forwards to the real references. */
class PendingTileTreeReferences implements SpatialTileTreeReferences {
  private _impl?: SpatialTileTreeReferences;
  private readonly _loadingRef: LoadingTreeReference;
  private _attachArgs?: AttachToViewportArgs;

  public constructor(iModelRef: SpatialIModelDisplayReference, info: Promise<TilesetInfo | null>) {
    this._loadingRef = new LoadingTreeReference(iModelRef.iModel);
    void info.then((result) => this.setImpl(createResolvedReferences(iModelRef, result)));
  }

  private setImpl(impl: SpatialTileTreeReferences): void {
    this._impl = impl;
    if (this._attachArgs) {
      impl.attachToViewport(this._attachArgs);
      this._attachArgs.invalidateScene();
      this._attachArgs = undefined;
    }
  }

  public *[Symbol.iterator](): Iterator<TileTreeReference> {
    if (this._impl)
      yield* this._impl;
    else
      yield this._loadingRef;
  }

  public update(): void {
    this._impl?.update();
  }

  public setDeactivated(modelIds: Id64String | Id64String[] | undefined, deactivated: boolean | undefined, refs: "all" | "animated" | "primary" | "section" | number[]): void {
    this._impl?.setDeactivated(modelIds, deactivated, refs);
  }

  public attachToViewport(args: AttachToViewportArgs): void {
    if (this._impl)
      this._impl.attachToViewport(args);
    else
      this._attachArgs = args;
  }

  public detachFromViewport(): void {
    if (this._impl)
      this._impl.detachFromViewport();
    else
      this._attachArgs = undefined;
  }

  public collectMaskRefs(modelIds: OrderedId64Iterable, maskTreeRefs: TileTreeReference[], maskRange: Range3d): void {
    this._impl?.collectMaskRefs(modelIds, maskTreeRefs, maskRange);
  }

  public getModelsNotInMask(maskModels: OrderedId64Iterable | undefined, useVisible: boolean): Id64String[] | undefined {
    return this._impl?.getModelsNotInMask(maskModels, useVisible);
  }
}

function createResolvedReferences(iModelRef: SpatialIModelDisplayReference, info: TilesetInfo | null): SpatialTileTreeReferences {
  return info ? new TilesetTileTreeReferences(iModelRef.iModel, info) : createSpatialTileTreeReferences(iModelRef);
}

function createCesiumSpatialTileTreeReferences(iModelRef: SpatialIModelDisplayReference, computeBaseUrl: CesiumTilesetsOptions["computeSpatialTilesetBaseUrl"]): SpatialTileTreeReferences {
  const iModel = iModelRef.iModel;
  let entry = tilesetsByIModel.get(iModel);
  if (undefined === entry) {
    const promise = entry = fetchTilesetInfo(iModel, computeBaseUrl);
    tilesetsByIModel.set(iModel, promise);
    iModel.onClose.addOnce(() => tilesetsByIModel.delete(iModel));
    void promise.then((info) => {
      if (tilesetsByIModel.has(iModel))
        tilesetsByIModel.set(iModel, info);
    });
  }

  return entry instanceof Promise ? new PendingTileTreeReferences(iModelRef, entry) : createResolvedReferences(iModelRef, entry);
}
