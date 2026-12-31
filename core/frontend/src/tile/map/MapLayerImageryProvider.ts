/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module MapLayers
 */

import { assert, BeEvent, BentleyError, Logger } from "@itwin/core-bentley";
import { Cartographic, ImageMapLayerSettings, ImageSource, ImageSourceFormat } from "@itwin/core-common";
import { Angle } from "@itwin/core-geometry";
import { IModelApp } from "../../IModelApp";
import { NotifyMessageDetails, OutputMessagePriority } from "../../NotificationManager";
import { ScreenViewport } from "../../Viewport";
import { appendQueryParams, credentialedFetchRedirect, fetchMapLayerRequest, GeographicTilingScheme, ImageryMapTile, ImageryMapTileTree, isLayerOrTrustedOrigin, isServiceOrTrustedOrigin, MapCartoRectangle, MapFeatureInfoOptions, MapLayerAccessClient, MapLayerAuthenticationFailedError, MapLayerFeatureInfo, MapLayerRequest, MapTilingScheme, QuadId, WebMercatorTilingScheme } from "../internal";
import { HitDetail } from "../../HitDetail";
import { headersIncludeAuthMethod, setBasicAuthorization, setRequestTimeout } from "../../request/utils";
import { DecorateContext } from "../../ViewContext";

/** @internal */
const tileImageSize = 256, untiledImageSize = 256;
const earthRadius = 6378137;
const doDebugToolTips = false;
const loggerCategory = "MapLayerImageryProvider";

/** Escapes HTML metacharacters so the text renders literally when passed through tooltip HTML sanitization.
 * Use for server- or user-supplied text that should display as literal text rather than formatted markup in
 * [[MapTileTreeReference.getToolTip]].
 * @internal
 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function isHtmlContentType(contentType: string | null): boolean {
  if (null === contentType)
    return false;
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}

/** Returns the origin (scheme + host + port) of the given URL, or undefined if it cannot be parsed or does
 * not denote a distinct network origin.
 *
 * Only `http:` and `https:` URLs yield an origin. Every other scheme is rejected because opaque URLs
 * — `file:`, `data:`, `about:`, `blob:null`, and the custom protocols Electron hosts commonly register —
 * all serialize to the literal string `"null"`. Comparing those would make unrelated URLs look same-origin,
 * so a single trusted entry could unlock all of them. Callers use this for credential-trust decisions, and
 * returning `undefined` keeps those decisions fail-closed.
 * @internal
 */
export function tryGetOrigin(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }

  return (parsed.protocol === "http:" || parsed.protocol === "https:") ? parsed.origin : undefined;
}

/** The status of the map layer imagery provider that lets you know if authentication is needed to request tiles.
 * @public
 */
export enum MapLayerImageryProviderStatus {
  Valid,
  RequireAuth,
  /** A request received an authentication challenge, but credentials were withheld because the request origin
   * is not trusted (see [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]]); or a request was not sent
   * because it would have carried an application API key to an origin that is neither the map service's own nor listed
   * in [[MapLayerFormatRegistry.trustedCredentialsOrigins]].
   * The blocked origins are available via [[MapLayerImageryProvider.blockedOrigins]].
   * @beta
   */
  UntrustedOrigin,
}

/** @internal */
export interface WGS84Extent
{
  longitudeLeft: number;
  longitudeRight: number;
  latitudeTop: number;
  latitudeBottom: number;
}

/** Abstract class for map layer imagery providers.
 * Map layer imagery providers request and provide tile images and other data. Each map layer from a separate source needs its own imagery provider object.
 * @beta
 */
export abstract class MapLayerImageryProvider {
  protected _hasSuccessfullyFetchedTile = false;
  public readonly onStatusChanged = new BeEvent<(provider: MapLayerImageryProvider) => void>();

  /** @internal */
  private readonly _mercatorTilingScheme = new WebMercatorTilingScheme();

  /** @internal */
  private readonly _geographicTilingScheme = new GeographicTilingScheme();

  /** @internal */
  private _status = MapLayerImageryProviderStatus.Valid;

  /** @internal */
  private readonly _blockedOrigins = new Set<string>();

  /** Origins of requests for which credentials were withheld because they are not trusted
   * (see [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]] and
   * [[MapLayerFormatRegistry.trustedCredentialsOrigins]]).
   * Populated when [[status]] transitions to [[MapLayerImageryProviderStatus.UntrustedOrigin]];
   * [[onStatusChanged]] is raised again each time a new origin is added. Cleared by [[resetStatus]].
   * @beta
   */
  public get blockedOrigins(): ReadonlyArray<string> { return [...this._blockedOrigins]; }

  /** Origins for which a previous SSO handshake (i.e. Windows Authentication) succeeded.
   * Browser credentials are only included for subsequent requests targeting these origins,
   * so that a successful handshake with one host does not leak credentials to other hosts
   * this provider may contact.
   * @internal
   */
  private readonly _ssoSucceededOrigins = new Set<string>();

  /** Returns true if browser credentials should be included for the given URL because a previous
   * SSO handshake succeeded for its origin AND the origin is still allowed by the current policy
   * (see [[MapLayerFormatRegistry.isSsoAllowed]]). Re-checking the policy ensures a handshake recorded
   * while enforcement was disabled — or before an origin was removed from
   * [[MapLayerFormatRegistry.trustedCredentialsOrigins]] — does not keep latching credentials on.
   * @internal
   */
  protected includeUserCredentials(url: string): boolean {
    const origin = tryGetOrigin(url);
    return origin !== undefined && this._ssoSucceededOrigins.has(origin) && this.isSsoAllowed(url);
  }

  /** Records that an SSO handshake succeeded for the given URL's origin, so subsequent requests
   * to that origin include browser credentials without going through another 401 challenge.
   * @internal
   */
  protected recordSsoSucceeded(url: string): void {
    const origin = tryGetOrigin(url);
    if (origin !== undefined)
      this._ssoSucceededOrigins.add(origin);
  }

  /** @internal */
  protected readonly onFirstRequestCompleted = new BeEvent<() => void>();

  /** @internal */
  protected _firstRequestPromise: Promise<void>|undefined;

  /**
   * The status of the map layer imagery provider.
   * @public @preview
   */
  public get status() { return this._status; }

  /** Determine if this provider supports map feature info.
   * For example, this can be used to show the map feature info tool only when a provider is registered to support it.
   * @returns true if provider supports map feature info else return false.
   * @public
   */
  public get supportsMapFeatureInfo(): boolean { return false; }

  /** Reset the provider's status to [[MapLayerImageryProviderStatus.Valid]] and clear the list of
   * [[blockedOrigins]] accumulated while in the [[MapLayerImageryProviderStatus.UntrustedOrigin]] state.
   * Raises [[onStatusChanged]] if the status actually changes.
   * Typically called after the user has provided credentials or the application has updated
   * [[MapLayerFormatRegistry.trustedCredentialsOrigins]], so that subsequent requests are re-attempted.
   * @beta
   */
  public resetStatus() {
    this._blockedOrigins.clear();
    this.setStatus(MapLayerImageryProviderStatus.Valid);
  }

  /** @internal */
  public get tileSize(): number { return this._usesCachedTiles ? tileImageSize : untiledImageSize; }

  /** @internal */
  public get maximumScreenSize() { return 2 * this.tileSize; }

  public get minimumZoomLevel(): number { return this.defaultMinimumZoomLevel; }

  public get maximumZoomLevel(): number { return this.defaultMaximumZoomLevel; }

  /** @internal */
  public get usesCachedTiles() { return this._usesCachedTiles; }

  public get mutualExclusiveSubLayer(): boolean { return false; }

  /** @internal */
  public get useGeographicTilingScheme() { return false; }

  private _cartoRange?: MapCartoRectangle;

  /** Validates a cartographic range for NaN and infinite values.
   * @param range The cartographic range to validate.
   * @returns true if the range is valid, false otherwise.
   * @internal
   */
  private static isRangeValid(range: MapCartoRectangle | undefined): boolean {
    if (!range) {
      return false;
    }

    return !Number.isNaN(range.low.x) && !Number.isNaN(range.low.y) &&
           !Number.isNaN(range.high.x) && !Number.isNaN(range.high.y) &&
           Number.isFinite(range.low.x) && Number.isFinite(range.low.y) &&
           Number.isFinite(range.high.x) && Number.isFinite(range.high.y);
  }

  /** Gets or sets the cartographic range for this provider.
   * When setting, if the range is invalid (contains NaN or infinite values), it will be stored as undefined.
   * When getting, returns undefined if the range was set to an invalid value.
   */
  public get cartoRange(): MapCartoRectangle | undefined {
    return this._cartoRange;
  }

  public set cartoRange(range: MapCartoRectangle | undefined) {
    this._cartoRange = MapLayerImageryProvider.isRangeValid(range) ? range : undefined;
  }

  /**
   * This value is used internally for various computations, this should not get overriden.
   * @internal
   */
  protected readonly defaultMinimumZoomLevel = 0;

  /**
   * This value is used internally for various computations, this should not get overriden.
   * @internal
   */
  protected readonly defaultMaximumZoomLevel = 22;

  /** @internal */
  protected get _filterByCartoRange() { return true; }

  constructor(protected readonly _settings: ImageMapLayerSettings, protected _usesCachedTiles: boolean) {
    this._mercatorTilingScheme = new WebMercatorTilingScheme();
    this._geographicTilingScheme = new GeographicTilingScheme(2, 1, true);
  }

  /**
   * Initialize the provider by loading the first tile at its default maximum zoom level.
   * @beta
   */
  public async initialize(): Promise<void> {
    this.loadTile(0, 0, this.defaultMaximumZoomLevel).then((tileData: ImageSource | undefined) => { // eslint-disable-line @typescript-eslint/no-floating-promises
      if (tileData !== undefined)
        this._missingTileData = tileData.data as Uint8Array;
    });
  }

  public abstract constructUrl(row: number, column: number, zoomLevel: number): Promise<string>;

  public get tilingScheme(): MapTilingScheme { return this.useGeographicTilingScheme ? this._geographicTilingScheme : this._mercatorTilingScheme; }

  /** @deprecated in 5.0 - might be removed in next major version. Use [addAttributions] instead. */
  public addLogoCards(_cards: HTMLTableElement, _viewport: ScreenViewport): void { }

  /**
   * Add attribution logo cards for the data supplied by this provider to the [[Viewport]]'s logo div.
   * @param _cards Logo cards HTML element that may contain custom data attributes.
   * @param _viewport Viewport to add logo cards to.
   * @beta
   */
  public async addAttributions(cards: HTMLTableElement, vp: ScreenViewport): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return Promise.resolve(this.addLogoCards(cards, vp));
  }

  /** @internal */
  protected _missingTileData?: Uint8Array;

  /** @internal */
  public get transparentBackgroundString(): string { return this._settings.transparentBackground ? "true" : "false"; }

  /** @internal */
  protected async _areChildrenAvailable(_tile: ImageryMapTile): Promise<boolean> { return true; }

  /** @internal */
  public getPotentialChildIds(quadId: QuadId): QuadId[] {
    const childLevel = quadId.level + 1;
    return quadId.getChildIds(this.tilingScheme.getNumberOfXChildrenAtLevel(childLevel), this.tilingScheme.getNumberOfYChildrenAtLevel(childLevel));
  }

  /**
   * Get child IDs of a quad and generate tiles based on these child IDs.
   * See [[ImageryTileTree._loadChildren]] for the definition of `resolveChildren` where this function is commonly called.
   * @param quadId quad to generate child IDs for.
   * @param resolveChildren Function that creates tiles from child IDs.
   * @beta
   */
  protected _generateChildIds(quadId: QuadId, resolveChildren: (childIds: QuadId[]) => void) {
    resolveChildren(this.getPotentialChildIds(quadId));
  }

  /** @internal */
  public generateChildIds(tile: ImageryMapTile, resolveChildren: (childIds: QuadId[]) => void) {
    if (tile.depth >= this.maximumZoomLevel || (undefined !== this.cartoRange && this._filterByCartoRange && !this.cartoRange.intersectsRange(tile.rectangle))) {
      tile.setLeaf();
      return;
    }
    this._generateChildIds(tile.quadId, resolveChildren);
  }

  /**
   * Get tooltip text for a specific quad and cartographic position.
   * @param strings List of strings to contain tooltip text.
   * @param quadId Quad ID to get tooltip for.
   * @param _carto Cartographic that may be used to retrieve and/or format tooltip text.
   * @param tree Tree associated with the quad to get the tooltip for.
   * @internal
   */
  public async getToolTip(strings: string[], quadId: QuadId, _carto: Cartographic, tree: ImageryMapTileTree): Promise<void> {
    if (doDebugToolTips) {
      const range = quadId.getLatLongRangeDegrees(tree.tilingScheme);
      strings.push(`QuadId: ${quadId.debugString}, Lat: ${range.low.x} - ${range.high.x} Long: ${range.low.y} - ${range.high.y}`);
    }
  }

  /** @internal */
  public async getFeatureInfo(featureInfos: MapLayerFeatureInfo[], _quadId: QuadId, _carto: Cartographic, _tree: ImageryMapTileTree, _hit: HitDetail, _options?: MapFeatureInfoOptions): Promise<void> {
    // default implementation; simply return an empty feature info
    featureInfos.push({ layerName: this._settings.name });
  }

  /** @internal */
  public  decorate(_context: DecorateContext): void {
  }

  /** @internal */
  protected async getImageFromTileResponse(tileResponse: Response, zoomLevel: number) {
    const arrayBuffer = await tileResponse.arrayBuffer();
    const byteArray: Uint8Array = new Uint8Array(arrayBuffer);
    if (!byteArray || (byteArray.length === 0))
      return undefined;
    if (this.matchesMissingTile(byteArray) && zoomLevel > 8)
      return undefined;

    const contentType = tileResponse.headers.get("content-type")?.toLowerCase();
    let imageFormat: ImageSourceFormat | undefined;
    if (contentType) {
      // Note: 'includes' is used here instead of exact comparison because we encountered
      // some servers that would give content type such as 'image/png;charset=UTF-8'.
      if (contentType.includes("image/jpeg"))
        imageFormat = ImageSourceFormat.Jpeg;
      else if (contentType.includes("image/png"))
        imageFormat = ImageSourceFormat.Png;
    }

    if (imageFormat !== undefined)
      return new ImageSource(byteArray, imageFormat);

    assert(false, "Invalid tile content type");
    return undefined;
  }

  /**
   * Change the status of this provider.
   * Sub-classes should override 'onStatusUpdated' instead of this method.
   * @internal
   */
  public setStatus(status: MapLayerImageryProviderStatus) {
    if (this._status !== status) {
      this.onStatusUpdated(status);
      this._status = status;
      this.onStatusChanged.raiseEvent(this);
    }
  }

  /** Method called whenever the status changes, giving the opportunity to sub-classes to have a custom behavior.
   *  @internal
   */
  protected onStatusUpdated(_newStatus: MapLayerImageryProviderStatus) { }

  /** Transitions to [[MapLayerImageryProviderStatus.RequireAuth]] after a [[MapLayerFetchHandler]] reported an
   * unrecoverable authentication failure. The user is notified once per transition, and only if tiles had
   * loaded before: an initialization failure was already reported through source validation.
   * @internal
   */
  protected reportAuthenticationFailure(): void {
    const alreadyReported = this._status === MapLayerImageryProviderStatus.RequireAuth;
    this.setStatus(MapLayerImageryProviderStatus.RequireAuth);
    if (alreadyReported || !this._hasSuccessfullyFetchedTile)
      return;

    const msg = IModelApp.localization.getLocalizedString("iModelJs:MapLayers.Messages.LoadTileTokenError", { layerName: this._settings.name });
    IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Warning, msg));
  }

  /** @internal */
  protected setRequestAuthorization(headers: Headers) {
    if (this._settings.userName && this._settings.password) {
      setBasicAuthorization(headers, this._settings.userName, this._settings.password);
    }
  }

  /** The access client registered for this layer's format, if any.
   * @internal
   */
  protected get accessClient(): MapLayerAccessClient | undefined {
    return IModelApp.mapLayerFormatRegistry?.getAccessClient(this._settings.formatId);
  }

  /** True while at least one [[MapLayerFetchHandler]] is registered via [[MapLayerFormatRegistry.addMapLayerFetchHandler]].
   * @internal
   */
  protected get hasFetchHandler(): boolean {
    return (IModelApp.mapLayerFormatRegistry?.mapLayerFetchHandlers.length ?? 0) > 0;
  }

  /** Returns true if the given URL has the same origin as this layer's settings URL.
   * Used to avoid leaking credentials to third-party hosts.
   * @internal
   */
  protected matchesSettingsUrlOrigin(url: string): boolean {
    const origin = tryGetOrigin(url);
    return origin !== undefined && origin === tryGetOrigin(this._settings.url);
  }

  /** Returns true if the basic-auth credentials from the layer settings may be attached to a request to the given URL.
   * Always true unless [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]] is enabled (opt-in).
   * When enabled, the origin of this layer's settings URL is implicitly trusted (the credentials belong to that
   * server); other origins must be listed in [[MapLayerFormatRegistry.trustedCredentialsOrigins]].
   * See [[MapLayerFormatRegistry.isCredentialsSharingAllowed]].
   * @internal
   */
  protected isCredentialsSharingAllowed(url: string): boolean {
    return IModelApp.mapLayerFormatRegistry?.isCredentialsSharingAllowed(url, this._settings.url) ?? true;
  }

  /** Returns true if a request to the given URL may be retried with browser credentials included
   * (i.e. SSO / Windows Authentication) after an NTLM or Negotiate http 401 challenge.
   * See [[MapLayerFormatRegistry.isSsoAllowed]].
   * @internal
   */
  protected isSsoAllowed(url: string): boolean {
    return IModelApp.mapLayerFormatRegistry?.isSsoAllowed(url) ?? true;
  }

  /** @internal */
  public async makeTileRequest(url: string, timeoutMs?: number, authorization?: string): Promise<Response> {

    // We want to complete the first request before letting other requests go;
    // this done to avoid flooding server with requests missing credentials
    if (!this._firstRequestPromise)
      this._firstRequestPromise  = new Promise<void>((resolve: any) => this.onFirstRequestCompleted.addOnce(()=>resolve()));
    else
      await this._firstRequestPromise;

    let response: Response|undefined;
    try {
      response = await this.makeRequest(url, timeoutMs, authorization);
    } finally {
      this.onFirstRequestCompleted.raiseEvent();
    }

    if (response === undefined)
      throw new Error("fetch call failed");

    return response;
  }

  /** Records the given URL's origin and transitions the status to [[MapLayerImageryProviderStatus.UntrustedOrigin]].
   * Called when a request received an authentication challenge that could not be answered because the origin
   * is not trusted (see [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]]).
   * Raises [[onStatusChanged]] on the status transition, and again whenever a new origin is added.
   * @internal
   */
  protected reportBlockedOrigin(url: string): void {
    const origin = tryGetOrigin(url) ?? url;
    const isNewOrigin = !this._blockedOrigins.has(origin);
    this._blockedOrigins.add(origin);

    if (this._status !== MapLayerImageryProviderStatus.UntrustedOrigin)
      this.setStatus(MapLayerImageryProviderStatus.UntrustedOrigin);
    else if (isNewOrigin)
      this.onStatusChanged.raiseEvent(this);   // status unchanged, but a new origin was blocked
  }

  /** Origins trusted by the application, other than the map service's own, to which an API key was allowed. */
  private readonly _apiKeyProxyOrigins = new Set<string>();

  /** Returns true if the application's API key for a commercial map service may be sent to `requestUrl`
   * (see [[isServiceOrTrustedOrigin]]). Otherwise logs an error once per origin, reports the origin through
   * [[blockedOrigins]], and returns false: the caller must then not issue the request.
   * This check does not depend on [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]].
   * @param requestUrl The final request URL, including the key.
   * @param serviceOrigins The origins of the map service that issued the key.
   * @internal
   */
  protected checkApiKeyAllowed(requestUrl: string, serviceOrigins: ReadonlyArray<string>): boolean {
    if (isServiceOrTrustedOrigin(requestUrl, serviceOrigins)) {
      const origin = tryGetOrigin(requestUrl);
      if (origin !== undefined && !serviceOrigins.includes(origin))
        this._apiKeyProxyOrigins.add(origin);

      return true;
    }

    // Report the settings URL, never `requestUrl`: the latter contains the key, possibly even in its host name.
    const blockedOrigin = tryGetOrigin(this._settings.url) ?? "invalid URL";
    if (!this._blockedOrigins.has(blockedOrigin)) {
      Logger.logError(loggerCategory, `Map layer '${this._settings.name}' (${this._settings.formatId}) was not requested because its API key may not be sent to '${blockedOrigin}'. `
        + `Allowed origins are ${serviceOrigins.join(", ")} and HTTPS origins listed in MapLayerFormatRegistry.trustedCredentialsOrigins.`);
    }

    this.reportBlockedOrigin(blockedOrigin);
    return false;
  }

  /** The redirect policy for a request carrying an API key allowed by [[checkApiKeyAllowed]]. Redirects from an
   * application-trusted proxy are refused: the redirect target could receive the key, and is not itself validated.
   * @internal
   */
  protected apiKeyRedirect(requestUrl: string): RequestRedirect | undefined {
    const origin = tryGetOrigin(requestUrl);
    return origin !== undefined && this._apiKeyProxyOrigins.has(origin) ? "error" : undefined;
  }

  /** Logs a warning (once per origin, app-wide) when credentials are sent to an origin that would be blocked
   * if [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]] were enabled.
   * Helps applications discover the origins they need to whitelist before opting in to the restriction.
   * See [[MapLayerFormatRegistry.logUntrustedOriginUse]].
   * @internal
   */
  protected logUntrustedOriginUse(url: string): void {
    IModelApp.mapLayerFormatRegistry?.logUntrustedOriginUse(url);
  }

  /** Detects that a request carrying browser credentials (see [[includeUserCredentials]]) was transparently
   * redirected to a different origin, and reports or logs that origin.
   *
   * This is a **best-effort, after-the-fact** signal used only while
   * [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]] is disabled, where credentialed requests
   * still follow redirects (see [[credentialedFetchRedirect]]). It cannot prevent the exposure — the credentials
   * have already been sent — and it does not fire at all when the destination denies CORS, because `fetch`
   * then rejects instead of returning a `Response`. The destination origin is never latched as SSO-succeeded,
   * so credentials do not keep flowing to it.
   * @internal
   */
  protected checkCredentialedRedirect(requestedUrl: string, response: Response): void {
    const finalOrigin = tryGetOrigin(response.url);
    if (!response.url || finalOrigin === undefined || finalOrigin === tryGetOrigin(requestedUrl))
      return;

    if (!this.isSsoAllowed(response.url))
      this.reportBlockedOrigin(response.url);
    else
      this.logUntrustedOriginUse(response.url);   // no-op when the restriction is enabled
  }

  /** The default send for [[makeRequest]]: legacy redirect policy, NTLM/SSO handling and origin-trust
   * checks for one request. The SSO retry never applies to sends a fetch handler modified.
   */
  private async sendDefaultRequest(request: MapLayerRequest, credentialed: boolean, hasCreds: boolean, hasSettingsCreds: boolean, timeoutMs?: number): Promise<Response> {
    const requestUrl = request.url;
    const includeCredentials = this.includeUserCredentials(requestUrl);
    const apiKeyRedirect = this.apiKeyRedirect(requestUrl);
    const opts: RequestInit = {
      method: "GET",
      headers: request.headers,
      credentials: includeCredentials ? "include" : undefined,
      // Sends the handler modified may carry injected secrets: same redirect policy as credentialed ones.
      redirect: apiKeyRedirect ?? ((includeCredentials || credentialed) ? credentialedFetchRedirect() : undefined),
    };

    if (timeoutMs !== undefined)
      setRequestTimeout(opts, timeoutMs);

    let rsp = await fetch(requestUrl, opts);

    if (includeCredentials || credentialed)
      this.checkCredentialedRedirect(requestUrl, rsp);

    // fetch follows redirects transparently, so all trust decisions below target the final
    // (post-redirect) URL reported by the response, not the URL we asked for.
    const challengedUrl = rsp.url || requestUrl;

    if (rsp.status === 401
          && headersIncludeAuthMethod(rsp.headers, ["ntlm", "negotiate"])
          && !includeCredentials
          && !hasCreds
          && !credentialed
    ) {
      if (this.isSsoAllowed(challengedUrl)) {
        // Removed the previous headers and make sure "include" credentials is set
        opts.headers = undefined;
        opts.credentials = "include";
        // A Negotiate/NTLM handshake is normally a same-URL 401 round-trip, but in legacy mode we preserve
        // the previous behavior and allow the browser to follow redirects after the authenticated retry.
        opts.redirect = IModelApp.mapLayerFormatRegistry.restrictCredentialsToTrustedOrigins ? "error" : apiKeyRedirect;
        this.logUntrustedOriginUse(challengedUrl);

        // We got a http 401 challenge, lets try again with SSO enabled (i.e. Windows Authentication)
        rsp = await fetch(challengedUrl, opts);
        if (rsp.status === 200) {
          this.recordSsoSucceeded(challengedUrl);    // avoid going through 401 challenges over and over for this origin
        }
      } else {
        this.reportBlockedOrigin(challengedUrl);
      }
    } else if ((rsp.status === 401 || rsp.status === 403) && hasSettingsCreds && !credentialed && !this.isCredentialsSharingAllowed(challengedUrl)) {
      // Some servers answer an unauthenticated request with 403 (Forbidden) rather than a 401 challenge;
      // since this request could not present its credentials to the challenging origin, either status most
      // likely results from that (never on a send the handler modified: the handler classifies those).
      // The permission is recomputed for the challenged URL rather than reusing the
      // decision made for the requested one: `fetch` strips the Authorization header when it follows a
      // cross-origin redirect, so a trusted request can still arrive unauthenticated at an untrusted origin,
      // and conversely a request that started out untrusted may end up at an origin that is trusted.
      this.reportBlockedOrigin(challengedUrl);
    }

    return rsp;
  }

  /** @internal */
  public async makeRequest(url: string, timeoutMs?: number, authorization?: string): Promise<Response> {

    let headers: Headers | undefined;
    let hasCreds = false;
    // Whether this request had basic-auth credentials of its own to offer. Requests carrying a caller-supplied
    // `authorization` are excluded: those bypass the origin policy entirely.
    const hasSettingsCreds = !authorization && !!this._settings.userName && !!this._settings.password;
    if (authorization) {
      headers = new Headers();
      headers.set("Authorization", authorization);
    } else if (hasSettingsCreds) {
      if (this.isCredentialsSharingAllowed(url)) {
        hasCreds = true;
        headers = new Headers();
        this.setRequestAuthorization(headers);
        if (!this.matchesSettingsUrlOrigin(url))
          this.logUntrustedOriginUse(url);
      }
    }

    // Route the request through the registered fetch handler (if any), which has full control: it may
    // send a copy with other query parameters and headers, retry, or short-circuit. Handler failures propagate: the
    // request must never silently degrade to an unauthenticated one.
    try {
      const { response, managedByHandler } = await fetchMapLayerRequest({
        url,
        formatId: this._settings.formatId,
        layerUrl: this._settings.url,
        layerProperties: this._settings.properties,
        headers,
        send: async (request, credentialed) => this.sendDefaultRequest(request, credentialed, hasCreds, hasSettingsCreds, timeoutMs),
      });
      if (managedByHandler)
        this._handlerManagedResponses.add(response);
      return response;
    } catch (error) {
      if (error instanceof MapLayerAuthenticationFailedError)
        this.reportAuthenticationFailure();
      throw error;
    }
  }

  /** Responses of [[makeRequest]] managed by a fetch handler (see [[MapLayerFetchResult.managedByHandler]]). */
  private readonly _handlerManagedResponses = new WeakSet<Response>();

  /** Returns true if a fetch handler returned this [[makeRequest]] response as its own, in which case the
   * provider applies none of its default response handling (status-code or protocol-error classification):
   * the handler reports authentication failures by throwing [[MapLayerAuthenticationFailedError]] instead.
   * @internal
   */
  protected isManagedByHandler(response: Response): boolean {
    return this._handlerManagedResponses.has(response);
  }

  /** Returns a map layer tile at the specified settings. */
  public async loadTile(row: number, column: number, zoomLevel: number): Promise<ImageSource | undefined> {

    try {
      const tileUrl: string = await this.constructUrl(row, column, zoomLevel);
      if (tileUrl.length === 0)
        return undefined;

      const tileResponse: Response = await this.makeTileRequest(tileUrl);

      if (!this._hasSuccessfullyFetchedTile) {
        this._hasSuccessfullyFetchedTile = true;
      }

      return await this.getImageFromTileResponse(tileResponse, zoomLevel);
    } catch (error: any) {
      if (error?.status === 401) {
        this.setStatus(MapLayerImageryProviderStatus.RequireAuth);

        // Only report error to end-user if we were previously able to fetch tiles
        // and then encountered an error, otherwise I assume an error was already reported
        // through the source validation process.
        if (this._hasSuccessfullyFetchedTile) {
          const msg = IModelApp.localization.getLocalizedString("iModelJs:MapLayers.Messages.LoadTileTokenError", { layerName: this._settings.name });
          IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Warning, msg));
        }

      }
      return undefined;
    }
  }

  /** @internal */
  protected async toolTipFromUrl(strings: string[], url: string): Promise<void> {
    let headers: Headers | undefined;
    if (this.isCredentialsSharingAllowed(url)) {
      headers = new Headers();
      this.setRequestAuthorization(headers);
    }

    let response: Response;
    try {
      ({ response } = await fetchMapLayerRequest({
        url,
        formatId: this._settings.formatId,
        layerUrl: this._settings.url,
        layerProperties: this._settings.properties,
        headers,
        send: async (request, credentialed) => {
          const requestUrl = request.url;
          const includeCredentials = this.includeUserCredentials(requestUrl);
          const rsp = await fetch(requestUrl, {
            method: "GET",
            headers: request.headers,
            credentials: includeCredentials ? "include" : undefined,
            redirect: (includeCredentials || credentialed) ? credentialedFetchRedirect() : undefined,
          });
          if (includeCredentials || credentialed)
            this.checkCredentialedRedirect(requestUrl, rsp);
          return rsp;
        },
      }));
    } catch (error) {
      // Never degrade to an unauthenticated request or reject (getToolTip callers do not catch); skip the tooltip.
      // The status transition the handler asked for still applies.
      if (error instanceof MapLayerAuthenticationFailedError)
        this.reportAuthenticationFailure();
      if (this.hasFetchHandler)
        Logger.logWarning(loggerCategory, `Map-layer fetch handler failed for tooltip request: ${BentleyError.getErrorMessage(error)}`);
      return;
    }

    try {
      let text = await response.text();
      if (text) {
        // Non-HTML responses (e.g. text/plain or XML/GML) and responses whose final origin is disallowed by
        // the credential policy are escaped as literal text; MapTileTreeReference.getToolTip sanitizes any remaining HTML.
        if (!isHtmlContentType(response.headers.get("Content-Type")) || !this.isCredentialsSharingAllowed(response.url || url))
          text = escapeHtml(text);
        strings.push(text);
      }
    } catch {
    }
  }

  /** @internal */
  public matchesMissingTile(tileData: Uint8Array): boolean {
    if (!this._missingTileData)
      return false;
    if (tileData.length !== this._missingTileData.length)
      return false;
    for (let i: number = 0; i < tileData.length; i += 10) {
      if (this._missingTileData[i] !== tileData[i]) {
        return false;
      }
    }
    return true;
  }

  /**
   * Calculates the projected x cartesian coordinate in EPSG:3857 from the longitude in EPSG:4326 (WGS84)
   * @param longitude Longitude in EPSG:4326 (WGS84)
   * @internal
   */
  public getEPSG3857X(longitude: number): number {
    return longitude * 20037508.34 / 180.0;
  }

  /**
   * Calculates the projected y cartesian coordinate in EPSG:3857 from the latitude in EPSG:4326 (WGS84)
   * @param latitude Latitude in EPSG:4326 (WGS84)
   * @internal
   */
  public getEPSG3857Y(latitude: number): number {
    const y = Math.log(Math.tan((90.0 + latitude) * Math.PI / 360.0)) / (Math.PI / 180.0);
    return y * 20037508.34 / 180.0;
  }

  /**
   * Calculates the longitude in EPSG:4326 (WGS84) from the projected x cartesian coordinate in EPSG:3857
   * @param x3857 Projected x cartesian coordinate in EPSG:3857
   * @internal
   */
  public getEPSG4326Lon(x3857: number): number {
    return Angle.radiansToDegrees(x3857 / earthRadius);
  }

  /**
   * Calculates the latitude in EPSG:4326 (WGS84) from the projected y cartesian coordinate in EPSG:3857
   * @param y3857 Projected y cartesian coordinate in EPSG:3857
   * @internal
   */
  public getEPSG4326Lat(y3857: number): number {
    const y = 2 * Math.atan(Math.exp(y3857 / earthRadius)) - (Math.PI / 2);
    return Angle.radiansToDegrees(y);
  }

  /**
   * Get the bounding box/extents of a tile in EPSG:4326 (WGS84) format.
   * Map tile providers like Bing and Mapbox allow the URL to be constructed directly from the zoom level and tile coordinates.
   * However, WMS-based servers take a bounding box instead. This method can help get that bounding box from a tile.
   * @param row Row of the tile
   * @param column Column of the tile
   * @param zoomLevel Desired zoom level of the tile
   * @internal
   */
  public getEPSG4326Extent(row: number, column: number, zoomLevel: number): WGS84Extent {
    // Shift left (this.tileSize << zoomLevel) overflow when using 512 pixels tile at higher resolution,
    // so use Math.pow instead (I assume the performance lost to be minimal)
    const mapSize = this.tileSize * Math.pow(2, zoomLevel);
    const leftGrid = this.tileSize * column;
    const topGrid = this.tileSize * row;

    const longitudeLeft = 360 * ((leftGrid / mapSize) - 0.5);
    const y0 = 0.5 - ((topGrid + this.tileSize) / mapSize);
    const latitudeBottom = 90.0 - 360.0 * Math.atan(Math.exp(-y0 * 2 * Math.PI)) / Math.PI;

    const longitudeRight = 360 * (((leftGrid + this.tileSize) / mapSize) - 0.5);
    const y1 = 0.5 - (topGrid / mapSize);
    const latitudeTop = 90.0 - 360.0 * Math.atan(Math.exp(-y1 * 2 * Math.PI)) / Math.PI;

    return { longitudeLeft, longitudeRight, latitudeTop, latitudeBottom };
  }

  /**
   * Get the bounding box/extents of a tile in EPSG:3857 format.
   * @param row Row of the tile
   * @param column Column of the tile
   * @param zoomLevel Desired zoom level of the tile
   * @internal
   */
  public getEPSG3857Extent(row: number, column: number, zoomLevel: number): { left: number, right: number, top: number, bottom: number } {
    const epsg4326Extent = this.getEPSG4326Extent(row, column, zoomLevel);

    const left = this.getEPSG3857X(epsg4326Extent.longitudeLeft);
    const right = this.getEPSG3857X(epsg4326Extent.longitudeRight);
    const bottom = this.getEPSG3857Y(epsg4326Extent.latitudeBottom);
    const top = this.getEPSG3857Y(epsg4326Extent.latitudeTop);

    return { left, right, bottom, top };
  }

  /** @internal */
  public getEPSG3857ExtentString(row: number, column: number, zoomLevel: number) {
    const tileExtent = this.getEPSG3857Extent(row, column, zoomLevel);
    return `${tileExtent.left.toFixed(2)},${tileExtent.bottom.toFixed(2)},${tileExtent.right.toFixed(2)},${tileExtent.top.toFixed(2)}`;
  }

  /** @internal */
  public getEPSG4326TileExtentString(row: number, column: number, zoomLevel: number, latLongAxisOrdering: boolean) {
    const tileExtent = this.getEPSG4326Extent(row, column, zoomLevel);
    return this.getEPSG4326ExtentString(tileExtent, latLongAxisOrdering);

  }

  /** @internal */
  public getEPSG4326ExtentString(tileExtent: WGS84Extent, latLongAxisOrdering: boolean) {

    if (latLongAxisOrdering) {
      return `${tileExtent.latitudeBottom.toFixed(8)},${tileExtent.longitudeLeft.toFixed(8)},${tileExtent.latitudeTop.toFixed(8)},${tileExtent.longitudeRight.toFixed(8)}`;
    } else {
      return `${tileExtent.longitudeLeft.toFixed(8)},${tileExtent.latitudeBottom.toFixed(8)},${tileExtent.longitudeRight.toFixed(8)},${tileExtent.latitudeTop.toFixed(8)}`;
    }
  }

  /** Append custom parameters for settings to provided URL object when targeting the layer's origin or a trusted origin.
   * @internal
   */
  protected appendCustomParams(url: string) {
    if (!isLayerOrTrustedOrigin(url, this._settings.url))
      return url;

    return appendQueryParams(url, this._settings.collectQueryParams());
  }
}
