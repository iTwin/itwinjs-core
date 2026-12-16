/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module MapLayers
 */

import { BeTimePoint } from "@itwin/core-bentley";
import { ImageMapLayerSettings, ImageSource } from "@itwin/core-common";
import { CesiumAssetAttribution, CesiumAssetEndpoint } from "../../../../CesiumAccessClient";
import { IModelApp } from "../../../../IModelApp";
import { ScreenViewport } from "../../../../Viewport";
import { sanitizeHtml } from "../../../SanitizeHtml";
import {
  computeCesiumTokenTimeoutInterval,
  credentialedFetchRedirect,
  fetchMapLayerRequest,
  MapCartoRectangle,
  MapLayerAuthenticationFailedError,
  MapLayerImageryProvider,
  MapLayerImageryProviderStatus,
  MapLayerSourceStatus,
  MapLayerSourceValidation,
  resolveCesiumAssetEndpoint,
} from "../../../../tile/internal";
import { WebMercator } from "./WebMercator";

const cesiumIonAssetPrefix = "$CesiumIonAsset=";

const profileToUseGeographic: Readonly<Record<string, boolean>> = {
  "mercator": false,
  "global-mercator": false,
  "geodetic": true,
  "global-geodetic": true,
};

const srsToUseGeographic: Readonly<Record<string, boolean>> = {
  "EPSG:3857": false,
  "EPSG:900913": false,
  "OSGEO:41001": false,
  "EPSG:4326": true,
  "CRS:84": true,
};

class UnsupportedCesiumCoordinateSystemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedCesiumCoordinateSystemError";
  }
}

interface TileMapResourceMetadata {
  useGeographic: boolean;
  cartoRange?: MapCartoRectangle;
  minZoom: number;
  maxZoom?: number;
  tileExtension: string;
  tileSize: number;
}

// Accepts "$CesiumIonAsset=<id>:" or "$CesiumIonAsset=<id>" and rejects embedded keys after the colon.
function parseCesiumIonAssetUrl(url: string): string | undefined {
  if (!url.startsWith(cesiumIonAssetPrefix))
    return undefined;

  const rest = url.slice(cesiumIonAssetPrefix.length);
  const parts = rest.split(":");
  if (parts.length > 2)
    return undefined;

  // Reject any embedded key after the colon.
  if (parts.length === 2 && parts[1].length > 0)
    return undefined;

  const idStr = parts[0];
  if (!/^\d+$/.test(idStr))
    return undefined;

  const id = Number(idStr);
  if (!Number.isSafeInteger(id) || id <= 0)
    return undefined;

  return idStr;
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function resolveUseGeographic(profile: string | undefined, srs: string | undefined): boolean {
  const normSrs = srs?.trim().toUpperCase();

  const fromProfile = profile ? profileToUseGeographic[profile] : undefined;
  if (profile && fromProfile === undefined)
    throw new UnsupportedCesiumCoordinateSystemError(`Unsupported tiling profile '${profile}'. Only mercator and geodetic profiles are supported.`);

  const fromSrs = normSrs ? srsToUseGeographic[normSrs] : undefined;
  if (normSrs && fromSrs === undefined)
    throw new UnsupportedCesiumCoordinateSystemError(`Unsupported SRS '${srs}'. Only EPSG:3857 and EPSG:4326 are supported.`);

  if (fromProfile !== undefined && fromSrs !== undefined && fromProfile !== fromSrs)
    throw new UnsupportedCesiumCoordinateSystemError(`SRS '${srs}' does not match tiling profile '${profile}'.`);

  const resolved = fromProfile ?? fromSrs;
  if (resolved === undefined)
    throw new UnsupportedCesiumCoordinateSystemError("Missing tiling profile and SRS in tilemapresource.xml.");

  return resolved;
}

function extensionFromMimeType(mimeType: string | null): string | undefined {
  if (!mimeType)
    return undefined;
  const lower = mimeType.toLowerCase();
  if (lower.includes("image/jpeg") || lower.includes("image/jpg"))
    return "jpg";
  if (lower.includes("image/png"))
    return "png";
  return undefined;
}

function parseBoundingBox(bboxElem: Element | undefined, useGeographic: boolean, profile: string | undefined): MapCartoRectangle | undefined {
  if (!bboxElem)
    return undefined;

  const minx = Number(bboxElem.getAttribute("minx"));
  const miny = Number(bboxElem.getAttribute("miny"));
  const maxx = Number(bboxElem.getAttribute("maxx"));
  const maxy = Number(bboxElem.getAttribute("maxy"));

  if (!Number.isFinite(minx) || !Number.isFinite(miny) || !Number.isFinite(maxx) || !Number.isFinite(maxy))
    return undefined;

  if (minx >= maxx || miny >= maxy)
    return undefined;

  // GDAL's "mercator" profile uses degrees, but some maps use the same name for projected meters.
  const inDegrees = profile === "mercator" && minx >= -180 && maxx <= 180 && miny >= -90 && maxy <= 90;
  if (useGeographic || inDegrees)
    return MapCartoRectangle.fromDegrees(minx, miny, maxx, maxy);

  return MapCartoRectangle.fromDegrees(
    WebMercator.getEPSG4326Lon(minx),
    WebMercator.getEPSG4326Lat(miny),
    WebMercator.getEPSG4326Lon(maxx),
    WebMercator.getEPSG4326Lat(maxy),
  );
}

function parseTileMapResourceXml(xmlText: string): TileMapResourceMetadata {
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  if (doc.getElementsByTagName("parsererror").length > 0)
    throw new Error("Failed to parse tilemapresource.xml.");

  const tileMap = doc.getElementsByTagName("TileMap")[0];
  if (!tileMap)
    throw new Error("Invalid tilemapresource.xml: missing <TileMap> element.");

  const tileSetsElem = tileMap.getElementsByTagName("TileSets")[0];
  const srsElem = tileMap.getElementsByTagName("SRS")[0];
  const profile = tileSetsElem?.getAttribute("profile")?.trim().toLowerCase();
  const useGeographic = resolveUseGeographic(profile, srsElem?.textContent ?? undefined);
  const bboxElem = tileMap.getElementsByTagName("BoundingBox")[0];
  const cartoRange = parseBoundingBox(bboxElem, useGeographic, profile);

  const tileFormatElem = tileMap.getElementsByTagName("TileFormat")[0];
  const rawExt = tileFormatElem?.getAttribute("extension")?.trim().replace(/^\./, "").toLowerCase();
  const tileExtension = (rawExt && rawExt.length > 0)
    ? rawExt
    : (extensionFromMimeType(tileFormatElem?.getAttribute("mime-type") ?? null) ?? "png");

  const widthAttr = Number(tileFormatElem?.getAttribute("width"));
  const tileSize = Number.isInteger(widthAttr) && widthAttr > 0 ? widthAttr : 256;

  let minZoom: number | undefined;
  let maxZoom: number | undefined;
  if (tileSetsElem) {
    const tileSetElems = Array.from(tileSetsElem.getElementsByTagName("TileSet"));
    for (const elem of tileSetElems) {
      const rawOrder = elem.getAttribute("order") ?? elem.getAttribute("href");
      if (rawOrder === null)
        continue;
      const order = parseInt(rawOrder, 10);
      if (!Number.isFinite(order) || order < 0)
        continue;
      minZoom = minZoom === undefined ? order : Math.min(minZoom, order);
      maxZoom = maxZoom === undefined ? order : Math.max(maxZoom, order);
    }
  }

  return {
    useGeographic,
    cartoRange,
    minZoom: minZoom ?? 0,
    maxZoom,
    tileExtension,
    tileSize,
  };
}

// Drop <img> tags from attribution HTML to comply with strict img-src CSPs.
function sanitizeCesiumAttributionHtml(html: string): HTMLElement | undefined {
  const fragment = sanitizeHtml(html);
  for (const img of Array.from(fragment.querySelectorAll("img")))
    img.remove();

  // sanitizeHtml strips `target`, so reopen links in a new tab to keep the viewer open.
  for (const anchor of Array.from(fragment.querySelectorAll("a"))) {
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
  }

  const text = fragment.textContent?.trim();
  if (!text)
    return undefined;

  const span = IModelApp.makeHTMLElement("span");
  span.appendChild(fragment);
  return span;
}

function validateEndpointForImagery(assetId: string, endpoint: CesiumAssetEndpoint): string | undefined {
  if (endpoint.type !== undefined && endpoint.type !== "IMAGERY")
    return `Cesium ion asset '${assetId}' has type '${endpoint.type}', expected 'IMAGERY'.`;

  return undefined;
}

type TokenRefreshResult = "refreshed" | "authFailed" | "unavailable";

const unavailableRefreshRetries = 2;
const unavailableRefreshRetryDelayMs = 1000;

/** Map layer imagery provider for Cesium ion-hosted TMS raster imagery assets.
 * @internal
 */
export class CesiumIonImageryProvider extends MapLayerImageryProvider {
  private _assetId = "";
  private _baseUrl = "";
  private readonly _previousBaseUrls = new Set<string>();
  private _accessToken = "";
  private _tokenTimeOut = BeTimePoint.now();
  private _refreshPromise?: Promise<TokenRefreshResult>;
  private _attributions?: CesiumAssetAttribution[];

  private _useGeographic = false;
  private _tileExtension = "png";
  private _tileSize = 256;
  private _minZoom = 0;
  private _maxZoom: number;

  constructor(settings: ImageMapLayerSettings) {
    super(settings, true);
    this._maxZoom = this.defaultMaximumZoomLevel;
  }

  public override get useGeographicTilingScheme(): boolean { return this._useGeographic; }
  public override get minimumZoomLevel(): number { return this._minZoom; }
  public override get maximumZoomLevel(): number { return this._maxZoom; }
  public override get tileSize(): number { return this._tileSize; }

  private applyEndpoint(endpoint: CesiumAssetEndpoint): void {
    const nextBaseUrl = stripTrailingSlash(endpoint.url);
    if (this._baseUrl && this._baseUrl !== nextBaseUrl)
      this._previousBaseUrls.add(this._baseUrl);
    this._previousBaseUrls.delete(nextBaseUrl);
    this._baseUrl = nextBaseUrl;
    this._accessToken = endpoint.accessToken;
    this._tokenTimeOut = BeTimePoint.now().plus(computeCesiumTokenTimeoutInterval(endpoint.expiresAt));
    this._attributions = endpoint.attributions;
  }

  private extractRelativePath(url: string): string | undefined {
    let matchedBase: string | undefined;
    const consider = (base: string) => {
      if (base && url.startsWith(`${base}/`) && (!matchedBase || base.length > matchedBase.length))
        matchedBase = base;
    };

    consider(this._baseUrl);
    for (const prevBase of this._previousBaseUrls)
      consider(prevBase);

    return matchedBase ? url.slice(matchedBase.length) : undefined;
  }

  private async refreshToken(): Promise<TokenRefreshResult> {
    // Share the entire retry sequence so concurrent tiles do not start separate retries.
    if (this._refreshPromise)
      return this._refreshPromise;

    this._refreshPromise = (async (): Promise<TokenRefreshResult> => {
      try {
        for (let attempt = 0; ; attempt++) {
          const result = await resolveCesiumAssetEndpoint(this._assetId);
          if (!("failure" in result)) {
            this.applyEndpoint(result.endpoint);
            return "refreshed";
          }

          if (result.failure !== "unavailable")
            return "authFailed";

          if (attempt >= unavailableRefreshRetries)
            return "unavailable";

          await new Promise<void>((resolve) => setTimeout(resolve, unavailableRefreshRetryDelayMs));
        }
      } finally {
        this._refreshPromise = undefined;
      }
    })();

    return this._refreshPromise;
  }

  private async sendAuthenticatedRequest(buildUrl: () => string, timeoutMs?: number): Promise<Response> {
    let proactiveRefreshResult: TokenRefreshResult | undefined;
    if (BeTimePoint.now().milliseconds >= this._tokenTimeOut.milliseconds)
      proactiveRefreshResult = await this.refreshToken();

    const tokenUsed = this._accessToken;
    const baseUrlUsed = this._baseUrl;
    let response = await super.makeRequest(buildUrl(), timeoutMs, `Bearer ${tokenUsed}`);

    if (response.status === 401 && !this.isManagedByHandler(response)) {
      const endpointUpdated = this._accessToken !== tokenUsed || this._baseUrl !== baseUrlUsed;
      const refreshResult: TokenRefreshResult = endpointUpdated
        ? "refreshed"
        : (proactiveRefreshResult && proactiveRefreshResult !== "refreshed"
          ? proactiveRefreshResult
          : await this.refreshToken());

      if (refreshResult === "unavailable")
        throw new Error(`Cesium ion endpoint refresh for asset '${this._assetId}' is temporarily unavailable.`);

      if (refreshResult === "refreshed")
        response = await super.makeRequest(buildUrl(), timeoutMs, `Bearer ${this._accessToken}`);
    }

    return response;
  }

  private async makeSerializedEndpointRequest(relativePath: string): Promise<Response> {
    if (!this._firstRequestPromise)
      this._firstRequestPromise = new Promise<void>((resolve) => this.onFirstRequestCompleted.addOnce(() => resolve()));
    else
      await this._firstRequestPromise;

    try {
      return await this.sendAuthenticatedRequest(() => `${this._baseUrl}${relativePath}`);
    } finally {
      this.onFirstRequestCompleted.raiseEvent();
    }
  }

  public override async initialize(): Promise<void> {
    const assetId = parseCesiumIonAssetUrl(this._settings.url);
    if (!assetId)
      throw new Error(`Invalid Cesium ion imagery URL '${this._settings.url}'. Expected '$CesiumIonAsset=<id>:'.`);

    this._assetId = assetId;

    const result = await resolveCesiumAssetEndpoint(assetId);
    if ("failure" in result)
      throw new Error(`Failed to resolve Cesium ion asset '${assetId}': ${result.failure}.`);

    const endpointError = validateEndpointForImagery(assetId, result.endpoint);
    if (endpointError)
      throw new Error(endpointError);

    this.applyEndpoint(result.endpoint);

    const response = await this.sendAuthenticatedRequest(() => `${this._baseUrl}/tilemapresource.xml`);
    if (!response.ok)
      throw new Error(`Failed to fetch tilemapresource.xml for Cesium ion asset '${assetId}' (HTTP ${response.status}).`);

    const xmlText = await response.text();
    const metadata = parseTileMapResourceXml(xmlText);

    this._useGeographic = metadata.useGeographic;
    this._tileExtension = metadata.tileExtension;
    this._tileSize = metadata.tileSize;
    // ImageryMapTileTree compares tile.depth (root = 0) against min/max zoom, while loadTile
    // receives quadId.level. GeographicTilingScheme starts at rootLevel = -1 (depth = level + 1).
    const depthOffset = -this.tilingScheme.rootLevel;
    this._minZoom = metadata.minZoom + depthOffset;
    this._maxZoom = metadata.maxZoom !== undefined
      ? metadata.maxZoom + depthOffset
      : this.defaultMaximumZoomLevel;
    this.cartoRange = metadata.cartoRange;
  }

  private getTileRelativePath(row: number, column: number, zoomLevel: number): string {
    const y = this.tilingScheme.getNumberOfYTilesAtLevel(zoomLevel) - 1 - row;
    return `/${zoomLevel}/${column}/${y}.${this._tileExtension}`;
  }

  public override async constructUrl(row: number, column: number, zoomLevel: number): Promise<string> {
    if (!this._baseUrl)
      return "";

    return `${this._baseUrl}${this.getTileRelativePath(row, column, zoomLevel)}`;
  }

  public override async makeRequest(url: string, timeoutMs?: number, authorization?: string): Promise<Response> {
    if (authorization !== undefined)
      return super.makeRequest(url, timeoutMs, authorization);

    const relativePath = this.extractRelativePath(url);
    const buildUrl = relativePath !== undefined ? () => `${this._baseUrl}${relativePath}` : () => url;
    return this.sendAuthenticatedRequest(buildUrl, timeoutMs);
  }

  public override async loadTile(row: number, column: number, zoomLevel: number): Promise<ImageSource | undefined> {
    if (this.status === MapLayerImageryProviderStatus.RequireAuth || !this._baseUrl)
      return undefined;

    try {
      const relativePath = this.getTileRelativePath(row, column, zoomLevel);
      const tileResponse = await this.makeSerializedEndpointRequest(relativePath);
      if (!tileResponse.ok) {
        if (tileResponse.status === 401 && !this.isManagedByHandler(tileResponse))
          this.reportAuthenticationFailure();
        return undefined;
      }

      if (!this._hasSuccessfullyFetchedTile)
        this._hasSuccessfullyFetchedTile = true;

      return await this.getImageFromTileResponse(tileResponse, zoomLevel);
    } catch {
      return undefined;
    }
  }

  public override async addAttributions(cards: HTMLTableElement, _vp: ScreenViewport): Promise<void> {
    const cardKey = `cesiumIonImagery_${this._assetId}`;
    if (cards.dataset[cardKey])
      return;

    cards.dataset[cardKey] = "true";

    const noticeLines: HTMLElement[] = [];
    if (this._attributions) {
      for (const attr of this._attributions) {
        const sanitized = sanitizeCesiumAttributionHtml(attr.html);
        if (sanitized)
          noticeLines.push(sanitized);
      }
    }

    const card = IModelApp.makeLogoCard({
      iconSrc: `${IModelApp.publicPath}images/cesium-ion.svg`,
      heading: "Cesium ion",
      noticeLines: noticeLines.length > 0 ? noticeLines : undefined,
    });
    cards.appendChild(card);
  }

  /** Validate a Cesium ion imagery source before attaching it as a map layer. */
  public static async validateSource(url: string): Promise<MapLayerSourceValidation> {
    const assetId = parseCesiumIonAssetUrl(url);
    if (!assetId)
      return { status: MapLayerSourceStatus.InvalidUrl };

    const result = await resolveCesiumAssetEndpoint(assetId);
    if ("failure" in result) {
      switch (result.failure) {
        case "missingKey":
          return { status: MapLayerSourceStatus.RequireAuth };
        case "rejected":
          return { status: MapLayerSourceStatus.InvalidCredentials };
        case "unavailable":
          return { status: MapLayerSourceStatus.InvalidUrl };
      }
    }

    if (validateEndpointForImagery(assetId, result.endpoint))
      return { status: MapLayerSourceStatus.IncompatibleFormat };

    const baseUrl = stripTrailingSlash(result.endpoint.url);
    const xmlUrl = `${baseUrl}/tilemapresource.xml`;
    const headers = new Headers({ authorization: `Bearer ${result.endpoint.accessToken}` });

    let response: Response;
    let managedByHandler: boolean;
    try {
      ({ response, managedByHandler } = await fetchMapLayerRequest({
        url: xmlUrl,
        formatId: "CesiumIonImagery",
        layerUrl: url,
        headers,
        send: async (request, credentialed) => fetch(request.url, {
          method: "GET",
          headers: request.headers,
          redirect: credentialed ? credentialedFetchRedirect() : undefined,
        }),
      }));
    } catch (err) {
      if (err instanceof MapLayerAuthenticationFailedError)
        return { status: MapLayerSourceStatus.RequireAuth };
      return { status: MapLayerSourceStatus.InvalidUrl };
    }

    if (!managedByHandler && (response.status === 401 || response.status === 403))
      return { status: MapLayerSourceStatus.InvalidCredentials };

    if (!response.ok)
      return { status: MapLayerSourceStatus.InvalidUrl };

    try {
      const xmlText = await response.text();
      parseTileMapResourceXml(xmlText);
      return { status: MapLayerSourceStatus.Valid };
    } catch (err) {
      if (err instanceof UnsupportedCesiumCoordinateSystemError)
        return { status: MapLayerSourceStatus.InvalidCoordinateSystem };
      return { status: MapLayerSourceStatus.InvalidFormat };
    }
  }
}
