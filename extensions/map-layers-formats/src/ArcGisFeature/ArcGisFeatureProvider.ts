/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { base64StringToUint8Array, BentleyError, IModelStatus, Logger } from "@itwin/core-bentley";
import { Cartographic, ImageMapLayerSettings, ImageSource, ImageSourceFormat, ServerError } from "@itwin/core-common";
import { ArcGisErrorCode, ArcGISImageryProvider, ArcGISServiceMetadata, ArcGisUtilities, FeatureGraphicsRenderer, HitDetail, ImageryMapTileTree, MapCartoRectangle, MapFeatureInfoOptions, MapLayerAuthenticationFailedError, MapLayerFeatureInfo, MapLayerImageryProviderStatus, MapLayerUntrustedOriginError, QuadId, setRequestTimeout } from "@itwin/core-frontend";
import { Matrix4d, Point3d, Range2d, Transform } from "@itwin/core-geometry";
import { FeatureCanvasRenderer } from "../Feature/FeatureCanvasRenderer.js";
import { FeatureDefaultSymbology } from "../Feature/FeatureSymbology.js";
import { ArcGisExtent, ArcGisFeatureFormat, arcgisFeatureFormats, ArcGisFeatureQuery, ArcGisFeatureResultType, ArcGisGeometry, FeatureQueryQuantizationParams } from "./ArcGisFeatureQuery.js";
import { ArcGisFeatureReader } from "./ArcGisFeatureReader.js";
import { ArcGisFeatureResponse, ArcGisResponseData } from "./ArcGisFeatureResponse.js";
import { ArcGisJsonFeatureReader } from "./ArcGisJsonFeatureReader.js";
import { ArcGisPbfFeatureReader } from "./ArcGisPbfFeatureReader.js";
import { ArcGisSymbologyCanvasRenderer } from "./ArcGisSymbologyRenderer.js";
import { EsriPMS, EsriRenderer, EsriSFS, EsriSLS, EsriSLSProps, EsriSymbol } from "./EsriSymbology.js";

const loggerCategory = "MapLayersFormats.ArcGISFeature";

/**
* @internal
*/
interface ArcGisFeatureUrl {
  url: string;
  envelope?: ArcGisExtent;    // envelope representing the current computed URL, required to refine request.
}

/**
* @internal
*/
export class DefaultArcGiSymbology implements FeatureDefaultSymbology {
  public static readonly defaultPMS = EsriPMS.fromJSON( {
    type: "esriPMS",
    url: "",
    contentType: "image/png",
    imageData: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAmBJREFUOE+Nk01IVFEUx//n3jfvOZOaJkMtiiJ7o9RG3LgoqKhFSFJBTS1ahFBBi0ijfJXCIyQr+hBbSIsoW7iQoKKFCw2CkAI3tZAgy8Ei+xhoTCbnje/NPfHGnA816KzuPR+/c8/HJRQJE7o+VUhym0DcCOYGgBQEXjOLlyqo+nHanCkMoaL4rslKjZwOQLT4ek3Mmz3FACFNLB67ut6M1nWphbg8wI6VyJK5KEH0EQFVJRKbwzokAW++p/ErraAYSQK3u47bC3vLnA+ZB9i2gHF0oyQMCfCGNaUa+vauxs71wWz2V18cnBj8gQ8J1/eeBnHUa4sMFQDGdGno+4gwEAoQzjVUon3rqlx1KY9x7+0MWobjAPg3QJ2eZV4tAEyFNCN5FkSXyw2B3j1hRGvLcgBXMV5MptA4MOXr0gT0u5bZnAf0jBsyiSgJPAxqhON1K3FlRxUMvwFAtv7u0Wl0jvwEmJNEuOhakTt5wKEBifr6Oo14BIBRpgt07w6jcVMIngKGY7NofR5HwlF+zDcpsC193vyYB/innvHywCzdZfAR/+onX1segBTAxHzzfPE7/8yzzIPLjJE1LTixHZx5CtCK4gXLzovBiDPUsYxVM7gUkB3nWKlm6DYEnQGzXARxCOK+a1WfKtQXb6LNAvr7iCboCUA1Ocdsdv5KLPe7F6pH/w3wLbc+BwOuc5IZ1wEE/jonQbjptZn24tKKX7BgvR2r0NKZRwDvAqCI+Z30VJPTURv7P4A9psuQcYAUPwAoReBLrmX2Lmls7i8sZ7kWLwuoxA1FVJGxzMPLufi6P2r+2xFbOUjGAAAAAElFTkSuQmCC",
    width: 16,
    height: 16,
    xoffset: -8,
    yoffset: -16,
  });

  public static readonly defaultSLSProps: EsriSLSProps = {
    type: "esriSLS",
    color: [0, 0, 255, 255],
    width: 1,
    style: "esriSLSSolid",
  };
  public static readonly defaultSLS = EsriSLS.fromJSON(this.defaultSLSProps);

  public static readonly defaultSFS = EsriSFS.fromJSON({
    type: "esriSFS",
    color:  [0, 0, 255, 100],   // blue fill
    style: "esriSFSSolid",
    outline: this.defaultSLSProps,
  });

  public async initialize() {
    // Marker image need to be loaded upfront;
    await DefaultArcGiSymbology.defaultPMS.loadImage();
  }

  public getSymbology(geomType: string): EsriSymbol {
    if (geomType === "esriGeometryPoint" || geomType === "esriGeometryMultipoint") {
      return DefaultArcGiSymbology.defaultPMS;
    } else if (geomType === "esriGeometryLine" || geomType === "esriGeometryPolyline") {
      return DefaultArcGiSymbology.defaultSLS;
    } else if (geomType === "esriGeometryPolygon") {
      return DefaultArcGiSymbology.defaultSFS;
    }

    throw new Error(`Could not get default symbology for geometry type: '${geomType}'`);
  }
}

/**  Provide tiles from a ESRI ArcGIS Feature service
* @internal
*/
export class ArcGisFeatureProvider extends ArcGISImageryProvider {
  // Debug flags, should always be committed to FALSE !
  private _drawDebugInfo = false;
  private _debugFeatureGeom = false;

  private _supportsCoordinatesQuantization = false;

  private _layerId = 0;
  private _layerMetadata: any;
  private _format: ArcGisFeatureFormat | undefined;
  private _outSR = 102100;

  private _maxDepthFromLod = 0;
  private _minDepthFromLod = 0;

  private _defaultSymbol = new DefaultArcGiSymbology();
  private _renderer: EsriRenderer|undefined;
  private _symbologyRenderer: ArcGisSymbologyCanvasRenderer|undefined;

  private static readonly _nbSubTiles = 2;     // Number of subtiles for a single axis
  private static readonly _maxRefinementDepth = 2;
  private static readonly _maxRequestsPerTile = 21; // 1 + 4 + 16
  public serviceJson: any;

  public override get minimumZoomLevel(): number { return this._minDepthFromLod; }
  public override get maximumZoomLevel(): number { return this._maxDepthFromLod; }

  private static _extentCache = new Map<string, any>();

  constructor(settings: ImageMapLayerSettings) {
    super(settings, true);
  }

  public override async initialize(): Promise<void> {
    const metadata = await this.getServiceJson();
    const json = metadata?.content;

    if (json === undefined) {
      // By returning (i.e., not throwing), we ensure the tile tree gets created and the current provider is preserved to report status.
      if (this.status === MapLayerImageryProviderStatus.UntrustedOrigin || this.status === MapLayerImageryProviderStatus.RequireAuth)
        return;
      Logger.logError(loggerCategory, "Could not get service JSON");
      throw new ServerError(IModelStatus.ValidationFailed, "");
    }

    const errorCode = metadata?.errorCode;
    if (errorCode === ArcGisErrorCode.TokenRequired
      || errorCode === ArcGisErrorCode.InvalidToken
      || errorCode === ArcGisErrorCode.MissingPermissions
    ) {
      // Check again layer status, it might have change during await.
      if (this.status === MapLayerImageryProviderStatus.Valid) {
        this.setStatus(MapLayerImageryProviderStatus.RequireAuth);
        return;
      }
    }

    if (json.capabilities) {
      this._querySupported = json.capabilities.indexOf("Query") >= 0;
      if (!this._querySupported)
        throw new ServerError(IModelStatus.ValidationFailed, "");
    }

    this.serviceJson = json;

    let foundVisibleSubLayer = false;
    if (this._settings.subLayers.length >= 0) {
      // There is more than sub-layer for this layer, pick the first visible one.
      for (const layer of this._settings.subLayers) {
        if (layer.visible && typeof layer.id === "number") {
          this._layerId = layer.id;
          foundVisibleSubLayer = true;
          break;
        }
      }
    }

    if (!foundVisibleSubLayer && json !== undefined) {
      // No suitable sublayer was specified on the layerSettings object, lets find a default one in the capabilities

      // Check layer metadata
      if (Array.isArray(this.serviceJson.layers) && this.serviceJson.layers.length >= 1) {

        const hasDefaultVisibility = Object.keys(this.serviceJson.layers[0]).includes("defaultVisibility");
        if (hasDefaultVisibility) {
          for (const layer of this.serviceJson.layers) {
            if (layer.defaultVisibility) {
              this._layerId = layer.id;
              break;
            }
          }
        } else {
          // On some older servers, the default visiblity is on the layer capabilities (i.e. not the service capabilities)
          for (const layer of this.serviceJson.layers) {
            const layerJson = await this.getLayerMetadata(layer.id);
            if (!layerJson) {
              continue;
            }

            if (layerJson.defaultVisibility) {
              this._layerId = layer.id;
              this._layerMetadata = layerJson;
              break;
            }
          }
        }

      } else {
        // There is no layer to publish? Something is off with this server..
        throw new ServerError(IModelStatus.ValidationFailed, "");
      }
    }

    // Make sure we cache layer info (i.e. rendering info)
    if (!this._layerMetadata) {

      this._layerMetadata = await this.getLayerMetadata(this._layerId);
      if (!this._layerMetadata) {
        // By returning (i.e., not throwing), we ensure the tile tree gets created and the current provider is preserved to report status.
        if (this.status === MapLayerImageryProviderStatus.UntrustedOrigin || this.status === MapLayerImageryProviderStatus.RequireAuth)
          return;
        Logger.logError(loggerCategory, "Could not layer metadata");
        throw new ServerError(IModelStatus.ValidationFailed, "");
      }
    }

    // Parse server version
    let majorVersion: number | undefined;
    if (this.serviceJson?.currentVersion) {
      try {
        majorVersion = Math.trunc(this.serviceJson?.currentVersion);
      } catch {
      }
    }

    // Coordinates Quantization:  If supported, server will transform for us the coordinates in the Tile coordinate space (pixels, origin = upper left corner
    // If not supported, transformation will be applied client side.
    // Note: For some reasons, even though 'supportsCoordinatesQuantization' is set to 'true' on the layer metadata, server will give an error message for server version < 11
    if (majorVersion && majorVersion >= 11 && this._layerMetadata.supportsCoordinatesQuantization) {
      this._supportsCoordinatesQuantization = true;
    }

    // Check supported query formats: JSON and PBF are currently implemented by this provider
    // Note: needs to be checked on the layer metadata, service metadata advertises a different set of formats
    //       Also, since PBF format does not support floating points, there is no point using this format if supportsCoordinatesQuantization is not available.
    if (this._layerMetadata.supportedQueryFormats) {
      const formats: string[] = this._layerMetadata.supportedQueryFormats.split(",").map((s: string) => s.trim().toLowerCase());
      if (formats.includes(arcgisFeatureFormats.pbf) && this._supportsCoordinatesQuantization) {
        this._format = arcgisFeatureFormats.pbf;
      } else if (formats.includes(arcgisFeatureFormats.json)) {
        this._format = arcgisFeatureFormats.json;
      }
    }

    if (!this._format) {
      Logger.logError(loggerCategory, "Could not get request format from service JSON");
      throw new ServerError(IModelStatus.ValidationFailed, "");
    }

    // Read range using full extent from service metadata
    if (this._layerMetadata?.extent) {
      const layerExtent = this._layerMetadata.extent;
      if (layerExtent.spatialReference.latestWkid === 3857 || layerExtent.spatialReference.wkid === 102100) {
        this.setCartoRangeFromExtentJson(layerExtent);
      }
    }

    if (!this.cartoRange) {
      // Range could not be found (or is not in a coordinate system we support), make a request to compute the extent
      try {
        const extentJson = await this.fetchLayerExtent();

        if (extentJson)
          this.setCartoRangeFromExtentJson(extentJson);
        else
          Logger.logWarning(loggerCategory, `Could not get features extent, disabling extent filtering`);
      } catch {
        Logger.logError(loggerCategory, `Could not get feature extent`);
      }
    }

    // Check for minScale / max scale
    const minScale = this._layerMetadata?.minScale || undefined;  // undefined, 0 -> undefined
    const maxScale = this._layerMetadata?.maxScale || undefined;  // undefined, 0 -> undefined
    const scales = ArcGisUtilities.getZoomLevelsScales(this.defaultMaximumZoomLevel, this.tileSize, minScale, maxScale, 1.0);
    if (scales.minLod)
      this._minDepthFromLod = scales.minLod;

    // Some servers advertises a max LOD of 0, it should be interpreted as 'not defined' (otherwise a max lod of 0 would would mean never display anything)
    this._maxDepthFromLod = (scales.maxLod ? scales.maxLod : this.defaultMaximumZoomLevel);

    try {
      this._renderer = EsriRenderer.fromJSON(this._layerMetadata?.drawingInfo?.renderer);
      await this._renderer.initialize();
    } catch (e) {
      Logger.logError(loggerCategory, `Could not initialize symbology renderer for '${this._settings.name}': ${BentleyError.getErrorMessage(e)}`);
    }

    // Sanity check: make sure we got default symbology for this geometry type
    // if not, it will throw
    this._defaultSymbol.getSymbology(this._layerMetadata?.geometryType);
    await this._defaultSymbol.initialize(); // images must be loaded upfront
    this._symbologyRenderer = ArcGisSymbologyCanvasRenderer.create(this._renderer, this._defaultSymbol, this._layerMetadata?.geometryType);
  }

  private async fetchLayerExtent() {
    let extentJson: any;
    const tmpUrl = new URL(this._settings.url);
    tmpUrl.pathname = `${tmpUrl.pathname}/${this._layerId}/query`;
    tmpUrl.searchParams.append("where", "1=1");
    tmpUrl.searchParams.append("outSR", "3857");
    tmpUrl.searchParams.append("returnExtentOnly", "true");
    tmpUrl.searchParams.append("f", arcgisFeatureFormats.json);
    // The cache is keyed by URL only, so responses customized by the fetch handler (e.g.
    // header-authenticated) must not be shared with or served from differently-customized requests.
    // Reads are skipped on registration state; writes on the actual provenance of the response, since a
    // handler may be registered while the request awaits token acquisition or the first-request gate.
    const cached = this.hasFetchHandler ? undefined : ArcGisFeatureProvider._extentCache.get(tmpUrl.toString());
    if (cached) {
      extentJson = cached;
    } else {
      // Some server are struggling computing the extent for a layer (outdated spatial index I presume), lets wait 10s max.
      // Worst case scenario we will end up with a map-layer with no 'Zoom-To-Layer' functionality.
      const opts: RequestInit = { method: "GET" };
      setRequestTimeout(opts, 10000);
      const response = await this.fetch(tmpUrl, opts);

      extentJson = await response.json();
      if (!this.isManagedByHandler(response))
        ArcGisFeatureProvider._extentCache.set(tmpUrl.toString(), extentJson);
    }
    return (extentJson ? extentJson.extent : undefined);
  }

  private setCartoRangeFromExtentJson(extent: any) {
    const range3857 = Range2d.createFrom({
      low: { x: extent.xmin, y: extent.ymin },
      high: { x: extent.xmax, y: extent.ymax },
    });

    const west = this.getEPSG4326Lon(range3857.xLow);
    const south = this.getEPSG4326Lat(range3857.yLow);
    const east = this.getEPSG4326Lon(range3857.xHigh);
    const north = this.getEPSG4326Lat(range3857.yHigh);
    this.cartoRange = MapCartoRectangle.fromDegrees(west, south, east, north);
  }

  protected async getLayerMetadata(layerId: number) {
    let metadata: ArcGISServiceMetadata | undefined;
    try {
      const url = new URL(this._settings.url);
      url.pathname = `${url.pathname}/${layerId}`;
      metadata = await ArcGisUtilities.getServiceJson({
        url: url.toString(), layerUrl: this._settings.url, layerProperties: this._settings.properties, formatId: this._settings.formatId,
        userName: this._settings.userName, password: this._settings.password,
        queryParams: this._settings.collectQueryParams(), requireToken: this._accessTokenRequired});
    } catch (err) {
      // Same status transitions as for the root service metadata; anything else yields no metadata.
      if (err instanceof MapLayerAuthenticationFailedError)
        this.reportAuthenticationFailure();
      else if (err instanceof MapLayerUntrustedOriginError)
        this.reportBlockedOrigin(err.url);
    }
    return metadata?.content;
  }

  public override get tileSize(): number { return 512; }
  public get format(): ArcGisFeatureFormat | undefined { return this._format; }

  // We don't use this method inside this provider (see constructFeatureUrl), but since this is an abstract method, we need to define something
  public async constructUrl(_row: number, _column: number, _zoomLevel: number): Promise<string> {
    return "";
  }

  public constructFeatureUrl(row: number, column: number, zoomLevel: number, format: ArcGisFeatureFormat, resultType: ArcGisFeatureResultType, geomOverride?: ArcGisGeometry, outFields?: string, tolerance?: number, returnGeometry?: boolean, maxAllowableOffset?: number): ArcGisFeatureUrl | undefined {

    const tileExtent = this.getEPSG3857Extent(row, column, zoomLevel);
    const tileEnvelope = {
      xmin: tileExtent.left, ymin: tileExtent.bottom,
      xmax: tileExtent.right, ymax: tileExtent.top,
      spatialReference: { wkid: 102100, latestWkid: 3857 },
    };

    // Actual spatial filter.
    // By default, we request the tile extent.  If 'cartoPoint' is specified,
    // we restrict the spatial to specific point. (i.e. GetFeatureInfo requests)
    // If envelope is provided, it has the priority over 'cartoPoint'
    let geometry: ArcGisGeometry | undefined;
    if (geomOverride) {
      geometry = geomOverride;
    } else {
      geometry = { geom: tileEnvelope, type: "esriGeometryEnvelope" };
    }

    let quantizationParameters: FeatureQueryQuantizationParams | undefined;
    const toleranceWorld = (tileExtent.top - tileExtent.bottom) / this.tileSize;
    if (resultType === "tile" && this._supportsCoordinatesQuantization) {
      quantizationParameters = {
        mode: "view",
        originPosition: "upperLeft",
        tolerance: toleranceWorld, // pixel size in world units
        extent: tileEnvelope,
      };
    }
    const url = new ArcGisFeatureQuery(
      this._settings.url,
      this._layerId,
      format,
      this._outSR,
      {
        geometry,
        geometryType: "esriGeometryEnvelope",
        returnExceededLimitFeatures: false,
        maxRecordCountFactor: 3,    // This was grabbed from the ESRI web viewer request, not sure where this factor come from
        resultType,
        quantizationParameters,
        outFields,
        returnGeometry,
        distance: (tolerance ? tolerance * toleranceWorld : undefined),
        maxAllowableOffset,
      });

    let envelope: ArcGisExtent | undefined;
    if (geomOverride && geomOverride.type === "esriGeometryEnvelope") {
      envelope = geomOverride.geom as ArcGisExtent;
    } else {
      envelope = tileEnvelope;
    }

    return { url: url.toString(), envelope };

  }

  // Makes an identify request to ESRI MapService , and return it as a list MapLayerFeatureInfo object
  public override async getFeatureInfo(featureInfos: MapLayerFeatureInfo[], quadId: QuadId, carto: Cartographic, _tree: ImageryMapTileTree, hit: HitDetail, options?: MapFeatureInfoOptions): Promise<void> {
    if (!this._querySupported || this.format === undefined)
      return;

    const epsg3857X = this.getEPSG3857X(carto.longitudeDegrees);
    const epsg3857Y = this.getEPSG3857Y(carto.latitudeDegrees);

    const tileExtent = this.getEPSG3857Extent(quadId.row, quadId.column, quadId.level);
    const tilePixelSize = (tileExtent.top - tileExtent.bottom) / this.tileSize;
    const tolerancePixel = options?.tolerance ?? 7;
    const toleranceWorld = tilePixelSize * tolerancePixel;

    // Note: We used to pass a single point as the query 'geometry' and leverage the 'distance' parameter, turns
    // out that approach was a lot slower on some server compared to using a single envelope.
    const queryEnvelope: ArcGisGeometry = {
      type: "esriGeometryEnvelope",
      geom: {
        xmin: epsg3857X - toleranceWorld, ymin: epsg3857Y - toleranceWorld,
        xmax: epsg3857X + toleranceWorld, ymax: epsg3857Y + toleranceWorld,
        spatialReference: { wkid: 102100, latestWkid: 3857 },
      }};

    const doFeatureInfoQuery = async (format: ArcGisFeatureFormat, outFields?: string, returnGeometry?: boolean) => {
      const infoUrl = this.constructFeatureUrl(quadId.row, quadId.column, quadId.level, format, "standard", queryEnvelope,
        outFields, undefined, returnGeometry, tilePixelSize);

      if (!infoUrl || infoUrl.url.length === 0) {
        Logger.logError(loggerCategory, `Could not construct feature info query URL`);
        return undefined;
      }

      const response = this.fetch(new URL(infoUrl.url), { method: "GET" });

      const featureResponse = new ArcGisFeatureResponse(format, response);
      return featureResponse.getResponseData();
    };

    if (this._debugFeatureGeom) {
      try {
        let responseData = await doFeatureInfoQuery(arcgisFeatureFormats.pbf, "", true);
        if (responseData) {
          const json = JSON.stringify(responseData.data.toObject());
          Logger.logInfo(loggerCategory, json);
        }
        responseData = await doFeatureInfoQuery(arcgisFeatureFormats.json, "", true);
        if (responseData) {
          const json = JSON.stringify(responseData.data);
          Logger.logInfo(loggerCategory, json);
        }
      } catch (e) {
        Logger.logInfo(loggerCategory, `Error occurred with debug FeatureInfo: ${BentleyError.getErrorMessage(e)}`);
      }
    }

    try {
      // Feature Info requests are always made in JSON for now.
      const responseData = await doFeatureInfoQuery(arcgisFeatureFormats.json, "*", true);
      if (!responseData) {
        Logger.logError(loggerCategory, `Could not get feature info data`);
        return;
      }
      if (responseData.exceedTransferLimit) {
        Logger.logError(loggerCategory, `Could not get feature info : transfer limit exceeded.`);
        return;
      }

      const featureReader = new ArcGisJsonFeatureReader(this._settings, this._layerMetadata);

      const renderer = new FeatureGraphicsRenderer({viewport: hit.viewport, crs: "webMercator"});
      await featureReader.readFeatureInfo(responseData, featureInfos, renderer);

    } catch (e) {
      Logger.logError(loggerCategory, `Exception occurred while loading feature info data : ${BentleyError.getErrorMessage(e)}`);
      return;
    }

    return;
  }

  private async fetchTile(row: number, column: number, zoomLevel: number, refineEnvelope?: ArcGisExtent): Promise<ArcGisFeatureResponse | undefined> {
    if (!this.format) {
      return undefined;
    }

    const geomOverride: ArcGisGeometry | undefined = (refineEnvelope ? { geom: refineEnvelope, type: "esriGeometryEnvelope" } : undefined);
    const fields = this._renderer?.fields;
    const outFields = fields ? fields.join(",") : undefined;
    const tileUrl = this.constructFeatureUrl(row, column, zoomLevel, this.format, "tile", geomOverride, outFields);
    if (!tileUrl || tileUrl.url.length === 0) {
      Logger.logError(loggerCategory, `Could not construct feature query URL for tile ${zoomLevel}/${row}/${column}`);
      return undefined;
    }

    const response = this.fetch(new URL(tileUrl.url), { method: "GET" });
    return new ArcGisFeatureResponse(this.format, response, tileUrl.envelope);
  }

  public drawTileDebugInfo(row: number, column: number, zoomLevel: number, context: CanvasRenderingContext2D) {
    context.fillStyle = "cyan";
    context.strokeRect(0, 0, this.tileSize, this.tileSize);
    context.font = "30px Arial";
    context.lineWidth = 5;
    context.fillText(`${zoomLevel}-${row}-${column}`, 10, 50);
  }

  // Compute transform that provides coordinates in the canvas coordinate system (pixels, origin = top-left)
  // from coordinate in world (i.e EPSG:3857)
  protected computeTileWorld2CanvasTransform(row: number, column: number, zoomLevel: number) {

    const tileExtentWorld3857 = this.getEPSG3857Extent(row, column, zoomLevel);
    const worldTileWidth = tileExtentWorld3857.right - tileExtentWorld3857.left;
    const canvasTileWidth = this.tileSize;
    const world2CanvasRatio = canvasTileWidth / worldTileWidth;
    const worldTileOrigin = Point3d.create(tileExtentWorld3857.left, tileExtentWorld3857.bottom);
    const worldTileExtent = Point3d.create(tileExtentWorld3857.right, tileExtentWorld3857.top);
    const canvasTileOriginOffset = worldTileOrigin.clone();
    const canvasTileExtentOffset = worldTileExtent.clone();
    canvasTileOriginOffset.scaleInPlace(world2CanvasRatio);
    canvasTileExtentOffset.scaleInPlace(world2CanvasRatio);
    const xTranslate = -1 * canvasTileOriginOffset.x;

    // Canvas origin is uppler left corner, so we need to flip the y axsis
    const yTranslate = canvasTileExtentOffset.y;     // y-axis flip
    const yWorld2CanvasRatio = -1 * world2CanvasRatio; // y-axis flip

    const matrix = Matrix4d.createTranslationAndScaleXYZ(xTranslate, yTranslate, 0, world2CanvasRatio, yWorld2CanvasRatio, 1);
    return matrix.asTransform;
  }

  public override async loadTile(row: number, column: number, zoomLevel: number): Promise<ImageSource | undefined> {

    if ((this.status === MapLayerImageryProviderStatus.RequireAuth)) {
      return undefined;
    }
    const canvas = document.createElement("canvas");
    canvas.width = this.tileSize;
    canvas.height = this.tileSize;

    const ctx = canvas.getContext("2d");
    if (ctx == null) {
      Logger.logError(loggerCategory, "No canvas context available for loading tile.");
      return undefined;
    }

    try {

      // Compute transform if CoordinatesQuantization is not supported by service
      let transfo: Transform | undefined;
      if (!this._supportsCoordinatesQuantization) {
        transfo = this.computeTileWorld2CanvasTransform(row, column, zoomLevel);
        if (!transfo) {
          Logger.logError(loggerCategory, `Could not compute data transformation for tile (${zoomLevel}/${row}/${column})`);
        }
      }

      // Create the renderer
      if (!this._symbologyRenderer) {
        Logger.logError(loggerCategory, `Unable to load tile: symbology renderer not aailable.`);
        return undefined;
      }

      const renderer = new FeatureCanvasRenderer(ctx, this._symbologyRenderer, transfo);
      const featureReader: ArcGisFeatureReader = this.format === arcgisFeatureFormats.pbf
      ? new ArcGisPbfFeatureReader(this._settings, this._layerMetadata)
      : new ArcGisJsonFeatureReader(this._settings, this._layerMetadata);

      let requestCount = 0;
      let loggedRefinementLimit = false;
      let minSubEnvelopeWidth: number | undefined;
      let minSubEnvelopeHeight: number | undefined;

      const logCannotRefine = () => {
        if (!loggedRefinementLimit) {
          loggedRefinementLimit = true;
          Logger.logError(loggerCategory, `Request exceeded transfer limit, could not refine request`);
        }
      };

      const getSubEnvelopes = (envelope: ArcGisExtent): ArcGisExtent[] | undefined => {
        const width = envelope.xmax - envelope.xmin;
        const height = envelope.ymax - envelope.ymin;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
          return undefined;

        if (minSubEnvelopeWidth === undefined || minSubEnvelopeHeight === undefined) {
          minSubEnvelopeWidth = width / this.tileSize;
          minSubEnvelopeHeight = height / this.tileSize;
        }

        const dx = width * 0.5;
        const dy = height * 0.5;
        if (dx < minSubEnvelopeWidth || dy < minSubEnvelopeHeight)
          return undefined;

        const spatialReference = envelope.spatialReference ?? { wkid: 102100, latestWkid: 3857 };
        const subEnvelopes: ArcGisExtent[] = [];
        for (let posX = 0; posX < ArcGisFeatureProvider._nbSubTiles; posX++) {
          for (let posY = 0; posY < ArcGisFeatureProvider._nbSubTiles; posY++) {
            subEnvelopes.push({
              xmin: envelope.xmin + (dx * posX), ymin: envelope.ymin + (dy * posY),
              xmax: envelope.xmin + (dx * (posX + 1)), ymax: envelope.ymin + (dy * (posY + 1)),
              spatialReference: { ...spatialReference },
            });
          }
        }
        return subEnvelopes;
      };

      // The strategy here is simple: we make a request for an area that represents the current tile (i.e envelope),
      // the server will either return the requested data OR a 'exceedTransferLimit' message (too much data to transfers).
      // In the latter case, we subdivide the previous request envelope into 4 sub-envelopes up to a bounded depth and request budget.
      const renderData = async (envelope?: ArcGisExtent, depth = 0) => {
        if (requestCount >= ArcGisFeatureProvider._maxRequestsPerTile) {
          logCannotRefine();
          return;
        }
        requestCount++;

        let response: ArcGisFeatureResponse | undefined;
        let responseData: ArcGisResponseData | undefined;
        try {
          response = await this.fetchTile(row, column, zoomLevel, envelope);

          if (!response) {
            Logger.logError(loggerCategory, `Error occurred while fetching tile (${zoomLevel}/${row}/${column})`);
            return;
          }

          responseData = await response.getResponseData();
          if (!responseData) {
            Logger.logError(loggerCategory, `Could not get response data for tile (${zoomLevel}/${row}/${column})`);
            return;
          }
        } catch (e) {
          Logger.logError(loggerCategory, `Exception occurred while loading tile (${zoomLevel}/${row}/${column}) : ${BentleyError.getErrorMessage(e)}`);
          return;
        }

        if (responseData.exceedTransferLimit) {
          const subEnvelopes = (depth < ArcGisFeatureProvider._maxRefinementDepth && response.envelope)
            ? getSubEnvelopes(response.envelope)
            : undefined;
          if (subEnvelopes && requestCount + subEnvelopes.length <= ArcGisFeatureProvider._maxRequestsPerTile) {
            await Promise.all(subEnvelopes.map(async (subEnvelope) => renderData(subEnvelope, depth + 1)));
          } else {
            logCannotRefine();
          }
        } else {
          await featureReader.readAndRender(responseData, renderer);
        }
      };
      await renderData();
      if (this._drawDebugInfo)
        this.drawTileDebugInfo(row, column, zoomLevel, ctx);
    } catch (e) {
      Logger.logError(loggerCategory, `Exception occurred while loading tile (${zoomLevel}/${row}/${column}) : ${BentleyError.getErrorMessage(e)}`);
    }

    try {
      const dataUrl = canvas.toDataURL("image/png");
      const header = "data:image/png;base64,";
      const dataUrl2 = dataUrl.substring(header.length);
      return new ImageSource(base64StringToUint8Array(dataUrl2), ImageSourceFormat.Png);
    } catch (e) {
      Logger.logError(loggerCategory, `Exception occurred while rendering tile (${zoomLevel}/${row}/${column}) : ${BentleyError.getErrorMessage(e)}.`);
    }

    return undefined;
  }

}

