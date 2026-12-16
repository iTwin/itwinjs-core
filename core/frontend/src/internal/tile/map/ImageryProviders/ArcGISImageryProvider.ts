/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import { ImageMapLayerSettings } from "@itwin/core-common";
import { ArcGisErrorCode, ArcGISServiceMetadata, ArcGisUtilities, credentialedFetchRedirect, fetchMapLayerRequest, MapLayerAccessClient, MapLayerAccessToken, MapLayerAuthenticationFailedError, MapLayerFetchResult, MapLayerImageryProvider, MapLayerImageryProviderStatus, MapLayerRequest, MapLayerUntrustedOriginError, tryGetOrigin } from "../../../../tile/internal";
import { IModelApp } from "../../../../IModelApp";
import { NotifyMessageDetails, OutputMessagePriority } from "../../../../NotificationManager";
import { headersIncludeAuthMethod } from "../../../../request/utils";

function urlHasTokenParam(urlString: string): boolean {
  try {
    const parsed = new URL(urlString, typeof document !== "undefined" ? document.baseURI : undefined);
    for (const key of parsed.searchParams.keys()) {
      if (key.toLowerCase() === "token")
        return true;
    }
  } catch {
  }
  return false;
}

/** Base class for ArcGIS map-layer imagery providers.
 *
 * The initial purpose of this class is to offer shared methods
 * to query ArcGIS services and apply the appropriate security token.
 * @see [[ArcGISMapLayerImageryProvider]]
 * @internal
 */
export abstract class ArcGISImageryProvider extends MapLayerImageryProvider {

  protected _accessClient: MapLayerAccessClient|undefined;
  protected _lastAccessToken: MapLayerAccessToken|undefined;

  /** Flag indicating if access token should be added to request.
  * @note We assume a service to require access token for the entire viewing session.
  */
  protected _accessTokenRequired = false;

  protected _querySupported = false;

  /** Responses of [[fetch]] managed by a fetch handler (see [[MapLayerFetchResult.managedByHandler]]). */
  private readonly _handlerManagedFetchResponses = new WeakSet<Response>();

  public override get supportsMapFeatureInfo() { return this._querySupported;}

  constructor(settings: ImageMapLayerSettings, usesCachedTiles: boolean) {
    super(settings, usesCachedTiles);
    this._accessClient = IModelApp.mapLayerFormatRegistry?.getAccessClient(settings.formatId);
  }

  /** Updates the accessClient token state whenever the status of the provider change.
   * */
  protected override onStatusUpdated(status: MapLayerImageryProviderStatus) {
    if (status === MapLayerImageryProviderStatus.RequireAuth) {

      // Invalidate the token, so a new one get generated
      if (this._accessClient?.invalidateToken !== undefined && this._lastAccessToken !== undefined) {
        this._accessClient.invalidateToken(this._lastAccessToken);
      }

      // Make sure we don't re-use this token again (i.e force login process)
      this._lastAccessToken = undefined;
    }
  }

  /**
   * Fetch an ArcGIS service metadata, and returns its JSON representation.
   * This wrapper maintains token state and should be used instead of the the ArcGisUtilities version.
  */
  protected async getServiceJson() {
    let metadata: ArcGISServiceMetadata|undefined;
    try {
      metadata = await ArcGisUtilities.getServiceJson({url: this._settings.url, layerProperties: this._settings.properties, formatId: this._settings.formatId, userName: this._settings.userName, password: this._settings.password, queryParams: this._settings.collectQueryParams()});

    } catch (err) {
      if (err instanceof MapLayerUntrustedOriginError)
        this.reportBlockedOrigin(err.url);
      else if (err instanceof MapLayerAuthenticationFailedError)
        this.setStatus(MapLayerImageryProviderStatus.RequireAuth);
    }
    if (metadata && metadata.accessTokenRequired) {
      const accessClient = IModelApp.mapLayerFormatRegistry.getAccessClient(this._settings.formatId);
      if (accessClient) {
        try {
          // Keep track of last used access token, so we can invalidate it later when an errors occurs
          const accessToken = await accessClient.getAccessToken({mapLayerUrl: new URL(this._settings.url)});
          this._lastAccessToken = accessToken;
        } catch {
        }
      }
      // By turning this ON, tiles requests will include security token
      this._accessTokenRequired = metadata.accessTokenRequired;
    }
    return metadata;
  }

  /** The default send for [[fetch]]: legacy redirect policy and origin-trust checks for one target.
   * The NTLM/SSO retry applies only when `allowSsoRetry` (the initial request of an operation), and
   * never to sends a fetch handler modified.
   */
  private async sendArcGisRequest(request: MapLayerRequest, credentialed: boolean, allowSsoRetry: boolean, options?: RequestInit): Promise<Response> {
    const includeCredentials = this.includeUserCredentials(request.url);
    const hasToken = urlHasTokenParam(request.url);
    const isCredentialed = includeCredentials || credentialed || hasToken;
    let rsp = await fetch(request.url, {
      ...options,
      headers: request.headers,
      credentials: includeCredentials ? "include" : undefined,
      // Sends carrying browser credentials, handler-injected values, or an ArcGIS token query parameter share the same redirect policy.
      redirect: isCredentialed ? (credentialedFetchRedirect() ?? options?.redirect) : options?.redirect,
    });

    if (isCredentialed)
      this.checkCredentialedRedirect(request.url, rsp);

    if (allowSsoRetry && rsp.status === 401 && !this._lastAccessToken && !isCredentialed && headersIncludeAuthMethod(rsp.headers, ["ntlm", "negotiate"])) {
      // fetch follows redirects transparently, so trust decisions target the final (post-redirect) URL.
      const challengedUrl = rsp.url || request.url;
      if (this.isSsoAllowed(challengedUrl)) {
        // We got a http 401 challenge, lets try again with SSO enabled (i.e. Windows Authentication).
        this.logUntrustedOriginUse(challengedUrl);
        rsp = await fetch(challengedUrl, {
          ...options,
          credentials: "include",
          redirect: IModelApp.mapLayerFormatRegistry.restrictCredentialsToTrustedOrigins ? "error" : undefined,
        });
        if (rsp.status === 200) {
          this.recordSsoSucceeded(challengedUrl);    // avoid going through 401 challenges over and over for this origin
        }
      } else {
        this.reportBlockedOrigin(challengedUrl);
      }
    }

    return rsp;
  }

  /** Routes one request - initial, HTML fallback or token retry - through the registered fetch handler
   * (if any), with fresh headers per request so injected values are neither accumulated nor exposed to
   * cross-origin redirects.
   */
  private async requestViaHandler(target: URL, allowSsoRetry: boolean, options?: RequestInit): Promise<MapLayerFetchResult> {
    return fetchMapLayerRequest({
      url: target.toString(),
      formatId: this._settings.formatId,
      layerUrl: this._settings.url,
      layerProperties: this._settings.properties,
      headers: new Headers(options?.headers),
      send: async (request, credentialed) => this.sendArcGisRequest(request, credentialed, allowSsoRetry, options),
    });
  }

  /**
   * Make a request to an ArcGIS service using the provided URL and init parameters.
   * @param url URL to query
   * @param options Custom settings to apply to the request.
   * Refer to fetch API for more details (https://developer.mozilla.org/en-US/docs/Web/API/fetch)
   */
  protected async fetch(url: URL, options?: RequestInit) {

    let errorCode: number | undefined;
    const queryParams = this._settings.collectQueryParams();
    const buildRequestUrl = (): URL => {
      const requestUrl = new URL(url);
      Object.keys(queryParams).forEach((paramKey) => {
        if (!requestUrl.searchParams.has(paramKey))
          requestUrl.searchParams.append(paramKey, queryParams[paramKey]);
      });
      return requestUrl;
    };
    const accessTokenParams = {
      mapLayerUrl: new URL(this._settings.url),
      portal: typeof this._settings.properties?.portal === "string" ? this._settings.properties.portal : undefined,
      userName: this._settings.userName,
      password: this._settings.password,
    };

    const urlObj = buildRequestUrl();
    const isAuthorizedTokenTarget = (targetUrl: URL) => {
      const targetOrigin = tryGetOrigin(targetUrl.toString());
      return targetOrigin !== undefined && (
        this.matchesSettingsUrlOrigin(targetUrl.toString())
        || Boolean(IModelApp.mapLayerFormatRegistry?.trustedCredentialsOrigins.includes(targetOrigin))
      );
    };
    const tokenWithheldForUntrustedOrigin = this._accessTokenRequired && Boolean(this._accessClient) && !isAuthorizedTokenTarget(urlObj);
    if (this._accessTokenRequired && this._accessClient && !tokenWithheldForUntrustedOrigin) {
      this._lastAccessToken = await ArcGisUtilities.appendSecurityToken(urlObj, this._accessClient, accessTokenParams);
    }

    // We want to complete the first request before letting other requests go;
    // this done to avoid flooding server with requests missing credentials
    if (!this._firstRequestPromise)
      this._firstRequestPromise  = new Promise<void>((resolve: any) => this.onFirstRequestCompleted.addOnce(()=>resolve()));
    else
      await this._firstRequestPromise;

    let response: Response|undefined;
    let managedByHandler = false;
    try {
      ({ response, managedByHandler } = await this.requestViaHandler(urlObj, true, options));

      // A request whose token was withheld is answered as is: the fallback below would return the layer's
      // own root service response, obtained with the token, in place of the other origin's response.
      if (!tokenWithheldForUntrustedOrigin
       && ((this._lastAccessToken && response.status === 400)
        || response.headers.get("content-type")?.toLowerCase().includes("htm"))) {
      // For some reasons when we make a request with the fetch() api and there is a token error
      // we receive a status 400 instead of proper json response. (i.e doing the same request in the browser gives a different response)
      // For some other request, we also seen error message  in html.
      // When it occurs, we fall back to root service request so we get a proper JSON response with error code.
        const tmpUrl = new URL(this._settings.url);
        if (this._lastAccessToken && this._accessTokenRequired && isAuthorizedTokenTarget(tmpUrl))
          tmpUrl.searchParams.append("token", this._lastAccessToken.token);
        tmpUrl.searchParams.append("f","json");
        ({ response, managedByHandler } = await this.requestViaHandler(tmpUrl, false, options));
      }

      errorCode = await ArcGisUtilities.checkForResponseErrorCode(response);

      if (errorCode !== undefined &&
       (   errorCode === ArcGisErrorCode.TokenRequired
        || errorCode === ArcGisErrorCode.InvalidToken
        || errorCode === ArcGisErrorCode.MissingPermissions
       ) ) {

        if (this._settings.userName && this._settings.userName.length > 0 && this._lastAccessToken && !tokenWithheldForUntrustedOrigin) {
        // **** Legacy token ONLY ***

          // Token might have expired, make a second attempt by forcing new token.
          if (this._accessClient?.invalidateToken !== undefined && this._lastAccessToken !== undefined)
            this._accessClient.invalidateToken(this._lastAccessToken);

          // A fresh URL: the expired token must not remain as a first `token` parameter.
          const retryUrl = buildRequestUrl();
          if (this._accessClient) {
            try {
              this._lastAccessToken = await ArcGisUtilities.appendSecurityToken(retryUrl, this._accessClient, accessTokenParams);
            } catch {
            }
          }

          // Make a second attempt with refreshed token
          ({ response, managedByHandler } = await this.requestViaHandler(retryUrl, false, options));
          errorCode  = await ArcGisUtilities.checkForResponseErrorCode(response);
        }

        // An error code in a response managed by the fetch handler is not classified here.
        if (!managedByHandler && errorCode !== undefined &&
          (   errorCode === ArcGisErrorCode.TokenRequired
           || errorCode === ArcGisErrorCode.InvalidToken
           || errorCode === ArcGisErrorCode.MissingPermissions
          ) ) {
          if (tokenWithheldForUntrustedOrigin) {
            this.reportBlockedOrigin(urlObj.toString());
          } else if (this.status === MapLayerImageryProviderStatus.Valid ) {
            // Only report new status change to avoid spamming the UI
            this.setStatus(MapLayerImageryProviderStatus.RequireAuth);
            this.onStatusChanged.raiseEvent(this);
            const msg = IModelApp.localization.getLocalizedString("iModelJs:MapLayers.Messages.FetchTooltipTokenError", { layerName: this._settings.name });
            IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Warning, msg));
          }
        }
      }
    } catch (error) {
      if (error instanceof MapLayerAuthenticationFailedError)
        this.reportAuthenticationFailure();
      throw error;
    } finally {
      this.onFirstRequestCompleted.raiseEvent();
    }

    if (response === undefined)
      throw new Error("fetch call failed");

    if (managedByHandler)
      this._handlerManagedFetchResponses.add(response);
    return response;
  }

  /** Also true for responses of [[fetch]] a handler returned as its own. */
  protected override isManagedByHandler(response: Response): boolean {
    return this._handlerManagedFetchResponses.has(response) || super.isManagedByHandler(response);
  }
}
