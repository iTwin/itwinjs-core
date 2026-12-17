/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import { assert, BeEvent } from "@itwin/core-bentley";
import { MapLayerAccessClient, MapLayerAccessToken, MapLayerAccessTokenParams, MapLayerTokenEndpoint } from "@itwin/core-frontend";
import { ArcGisOAuth2Endpoint, ArcGisOAuth2EndpointType } from "./ArcGisOAuth2Endpoint.js";
import { ArcGisOAuth2Token, ArcGisTokenClientType, ArcGisTokenGenerator } from "./ArcGisTokenGenerator.js";
import { ArcGisTokenManager } from "./ArcGisTokenManager.js";
import { ArcGisUrl } from "./ArcGisUrl.js";

/** @beta */
export interface ArcGisEnterpriseClientId {
  /* Oauth API endpoint base URL (i.e. https://hostname/portal/sharing/oauth2/authorize)
  used to identify uniquely each enterprise server. */
  serviceBaseUrl: string;

  /* Application's clientId for this enterprise server.*/
  clientId: string;

  /** Optional list of ArcGIS Server origins (for example `"https://gisserver.example.com"`) federated with this
   * Enterprise portal that are permitted to delegate OAuth authentication across origins via `tokenServicesUrl`.
   * When omitted, `tokenServicesUrl` must share the same origin as the map layer URL.
   */
  allowedServiceOrigins?: string[];
}

/** @beta */
export interface ArcGisOAuthClientIds {
  /* Application's OAuth clientId in ArcGIS online */
  arcgisOnlineClientId?: string;

  /* Application's OAuth clientId for each enterprise server used. */
  enterpriseClientIds?: ArcGisEnterpriseClientId[];
}

/** @beta
 * ArcGIS OAuth configurations parameters.
 * See https://developers.arcgis.com/documentation/mapping-apis-and-services/security/arcgis-identity/serverless-web-apps/
 * more details.
*/
export interface ArcGisOAuthConfig {
  /* URL to which a user is sent once they complete sign in authorization.
    Must match a URI you define in the developer dashboard, otherwise, the authorization will be rejected.
  */
  redirectUri: string;

  /* Optional expiration after which the token will expire. Defined in minutes with a maximum of two weeks (20160 minutes)*/
  tokenExpiration?: number;

  /* Application client Ids */
  clientIds: ArcGisOAuthClientIds;

  /** Optional list of trusted token-service origins (for example `"https://portal.example.com"`) permitted to receive
   * cross-origin ArcGIS `generateToken` credential POST requests when a federated server advertises a separate portal origin.
   * When omitted, `tokenServicesUrl` must share the map layer URL's origin and use `https:` (or loopback `http:` when the map layer URL also uses `http:`).
   */
  trustedTokenServiceOrigins?: string[];
}

type MapLayerUrl = string;

/** @beta */
export class ArcGisAccessClient implements MapLayerAccessClient {
  public readonly onOAuthProcessEnd = new BeEvent();
  private _redirectUri: string | undefined;
  private _expiration: number | undefined;
  private _clientIds: ArcGisOAuthClientIds | undefined;
  private _tokenManager = new ArcGisTokenManager();
  private _oauthCallback: ((redirectLocation?: Location) => void) | undefined;
  private _oauthStateNonce: string | undefined;
  private _trustedTokenServiceOrigins: string[] | undefined;

  // Should be kept to 'false'. Debugging purposes only.
  private _forceLegacyToken = false;

  public constructor() {
  }

  private static createOAuthStateNonce(): string {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    let hex = "";
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  }

  private static normalizeTrustedOrigins(origins: readonly string[] | undefined): string[] | undefined {
    if (origins === undefined) {
      return undefined;
    }

    const normalized: string[] = [];
    for (const entry of origins) {
      try {
        const parsed = new URL(entry);
        if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !normalized.includes(parsed.origin)) {
          normalized.push(parsed.origin);
        }
      } catch {
        // Ignore malformed origin entries.
      }
    }
    return normalized;
  }

  /** Origins explicitly trusted to receive cross-origin ArcGIS `generateToken` credential POST requests. */
  public get trustedTokenServiceOrigins(): readonly string[] | undefined {
    return this._trustedTokenServiceOrigins;
  }

  public set trustedTokenServiceOrigins(origins: readonly string[] | undefined) {
    const normalized = ArcGisAccessClient.normalizeTrustedOrigins(origins);
    const previous = this._trustedTokenServiceOrigins ?? [];
    const changed = previous.length !== (normalized?.length ?? 0) || previous.some((origin) => !normalized?.includes(origin));
    this._trustedTokenServiceOrigins = normalized;
    // Tokens obtained under the previous list must not outlive it.
    if (changed)
      this._tokenManager.clearLegacyTokens();
  }

  public initialize(oAuthConfig?: ArcGisOAuthConfig): boolean {
    this._tokenManager.clearAll();
    this._endPointsCache.clear();

    if (oAuthConfig) {
      this._redirectUri = oAuthConfig.redirectUri;
      this._expiration = oAuthConfig.tokenExpiration;
      this._clientIds = oAuthConfig.clientIds;
      this._oauthStateNonce = ArcGisAccessClient.createOAuthStateNonce();
      this.trustedTokenServiceOrigins = oAuthConfig.trustedTokenServiceOrigins;

      this.initOauthCallbackFunction();
    } else {
      this._redirectUri = undefined;
      this._expiration = undefined;
      this._clientIds = undefined;
      this._oauthStateNonce = undefined;
      this.releaseOAuthCallback();
    }
    return true;
  }

  private releaseOAuthCallback(): void {
    if ((globalThis as any).arcGisOAuth2Callback === this._oauthCallback) {
      (globalThis as any).arcGisOAuth2Callback = undefined;
    }
    this._oauthCallback = undefined;
  }

  private initOauthCallbackFunction() {
    const callback = (redirectLocation?: Location) => {
      if (this._oauthCallback !== callback || this._oauthStateNonce === undefined) {
        return;
      }

      let eventSuccess = false;
      let stateData;

      if (redirectLocation && redirectLocation.hash.length > 0) {
        const locationHash = redirectLocation.hash;
        const hashParams = new URLSearchParams(locationHash.substring(1));
        const token = hashParams.get("access_token") ?? undefined;
        const expiresInStr = hashParams.get("expires_in") ?? undefined;
        const userName = hashParams.get("username") ?? undefined;
        const ssl = hashParams.get("ssl") === "true";
        const stateStr = hashParams.get("state") ?? undefined;
        const persist = hashParams.get("persist") === "true";
        if (token !== undefined && expiresInStr !== undefined && userName !== undefined && stateStr !== undefined) {
          let normalizedOrigin: string | undefined;
          let stateNonceMatches = false;
          try {
            const state = JSON.parse(stateStr);
            stateNonceMatches = typeof state?.sessionNonce === "string" && state.sessionNonce === this._oauthStateNonce;
            if (stateNonceMatches) {
              stateData = state?.customData;
              if (typeof state?.endpointOrigin === "string" && state.endpointOrigin.length > 0) {
                const parsedOriginUrl = new URL(state.endpointOrigin);
                if (parsedOriginUrl.protocol === "https:" || parsedOriginUrl.protocol === "http:") {
                  normalizedOrigin = parsedOriginUrl.origin;
                }
              }
            }
          } catch {
          }
          const expiresIn = Number(expiresInStr);
          if (stateNonceMatches && normalizedOrigin !== undefined && Number.isFinite(expiresIn) && expiresIn > 0) {
            const expiresAt = (expiresIn * 1000) + (+new Date());   // Converts the token expiration delay (seconds) into a timestamp (UNIX time)
            this._tokenManager.setClientOAuth2Token(normalizedOrigin, { token, expiresAt, ssl, userName, persist });
            eventSuccess = true;
          }

        }
      }
      this.onOAuthProcessEnd.raiseEvent(eventSuccess, stateData);
    };
    this._oauthCallback = callback;
    (globalThis as any).arcGisOAuth2Callback = callback;
  }

  /** Clears all cached legacy and OAuth2 tokens owned by this access client, and purges any legacy unpartitioned browser storage entries. */
  public clearTokens(): void {
    this._tokenManager.clearAll();
    this._endPointsCache.clear();
    if (this._oauthCallback !== undefined) {
      this._oauthStateNonce = ArcGisAccessClient.createOAuthStateNonce();
    }
  }

  public unInitialize() {
    this.clearTokens();
    this._redirectUri = undefined;
    this._expiration = undefined;
    this._clientIds = undefined;
    this._oauthStateNonce = undefined;
    this.releaseOAuthCallback();
    this.trustedTokenServiceOrigins = undefined;
    ArcGisTokenGenerator.clearTokenServiceUrlCache();
  }

  public async getAccessToken(params: MapLayerAccessTokenParams): Promise<MapLayerAccessToken | undefined> {
    // First lookup Oauth2 tokens, otherwise check try "legacy tokens" if credentials were provided

    if (!this._forceLegacyToken) {
      const oauth2Token = await this.getOAuthTokenForMapLayerUrl(params.mapLayerUrl.toString());
      if (oauth2Token)
        return oauth2Token;
    }

    if (params.userName && params.password) {
      return this._tokenManager.getClientToken(params.mapLayerUrl.toString(), params.userName, params.password, {
        client: ArcGisTokenClientType.referer,
        trustedTokenServiceOrigins: this._trustedTokenServiceOrigins,
      });
    }

    return undefined;
  }

  /** @internal */
  public static async validateOAuth2Endpoint(endpointUrl: string): Promise<boolean> {
    const data = await fetch(endpointUrl, { method: "GET" });
    return data.status === 400;    // Oauth2 API returns 400 (Bad Request) when there are missing parameters
  }

  public async getTokenServiceEndPoint(mapLayerUrl: string): Promise<MapLayerTokenEndpoint | undefined> {
    if (!this._forceLegacyToken) {
      return this.getOAuth2Endpoint(mapLayerUrl, ArcGisOAuth2EndpointType.Authorize);
    }

    return undefined;
  }

  public invalidateToken(token: MapLayerAccessToken): boolean {
    let found = this._tokenManager.invalidateClientToken(token);
    if (!found) {
      found = this._tokenManager.invalidateClientOAuth2Token(token);
    }
    return found;
  }

  public get redirectUri() {
    return this._redirectUri;
  }

  private getMatchingEnterpriseClientEntry(url: string): ArcGisEnterpriseClientId | undefined {
    const clientIds = this.arcGisEnterpriseClientIds;
    if (!clientIds) {
      return undefined;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(url);
    } catch {
      return undefined;
    }

    if ((targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:") || this.isArcGisOnlineHost(targetUrl)) {
      return undefined;
    }

    const targetPath = targetUrl.pathname.replace(/\/+$/, "").toLowerCase();
    let matchedEntry: ArcGisEnterpriseClientId | undefined;
    let defaultEntry: ArcGisEnterpriseClientId | undefined;
    for (const entry of clientIds) {
      if (entry.serviceBaseUrl === "") {
        defaultEntry = entry;
      } else {
        try {
          const baseUrl = new URL(entry.serviceBaseUrl);
          if (targetUrl.origin !== baseUrl.origin) {
            continue;
          }
          const basePath = baseUrl.pathname.replace(/\/+$/, "").toLowerCase();
          if (basePath === "" || targetPath === basePath || targetPath.startsWith(`${basePath}/`)) {
            matchedEntry = entry;
          }
        } catch {
          continue;
        }
      }
    }

    // If we could not find a match with serviceBaseUrl, and a default clientId
    // was specified (i.e empty url), then use default clientId
    return matchedEntry ?? defaultEntry;
  }

  public getMatchingEnterpriseClientId(url: string) {
    return this.getMatchingEnterpriseClientEntry(url)?.clientId;
  }

  public get expiration() {
    return this._expiration;
  }

  public get arcGisOnlineClientId() {
    return this._clientIds?.arcgisOnlineClientId;
  }

  public set arcGisOnlineClientId(clientId: string | undefined) {
    if (this._clientIds === undefined) {
      this._clientIds = { arcgisOnlineClientId: clientId };
    }
    this._clientIds.arcgisOnlineClientId = clientId;
    this._endPointsCache.clear();
  }

  public get arcGisEnterpriseClientIds() {
    return this._clientIds?.enterpriseClientIds;
  }

  public setEnterpriseClientId(serviceBaseUrl: string, clientId: string, allowedServiceOrigins?: string[]) {
    this._endPointsCache.clear();
    if (this._clientIds?.enterpriseClientIds) {
      const foundIdx = this._clientIds.enterpriseClientIds.findIndex((entry) => entry.serviceBaseUrl === serviceBaseUrl);
      if (foundIdx !== -1) {
        this._clientIds.enterpriseClientIds[foundIdx].clientId = clientId;
        if (allowedServiceOrigins !== undefined) {
          this._clientIds.enterpriseClientIds[foundIdx].allowedServiceOrigins = allowedServiceOrigins;
        }
      } else {
        this._clientIds.enterpriseClientIds.push({
          serviceBaseUrl,
          clientId,
          ...(allowedServiceOrigins !== undefined ? { allowedServiceOrigins } : {}),
        });
      }
    } else {
      if (this._clientIds === undefined) {
        this._clientIds = {};
      }
      this._clientIds.enterpriseClientIds = [{
        serviceBaseUrl,
        clientId,
        ...(allowedServiceOrigins !== undefined ? { allowedServiceOrigins } : {}),
      }];
    }
  }

  public removeEnterpriseClientId(clientId: ArcGisEnterpriseClientId) {
    this._endPointsCache.clear();
    if (this._clientIds?.enterpriseClientIds) {
      this._clientIds.enterpriseClientIds = this._clientIds?.enterpriseClientIds?.filter((item) => item.serviceBaseUrl !== clientId.serviceBaseUrl);
    }

  }

  /// //////////
  /** @internal */
  private async getOAuthTokenForMapLayerUrl(mapLayerUrl: string): Promise<ArcGisOAuth2Token | undefined> {
    try {
      const mapLayerUrlObj = new URL(mapLayerUrl);
      const oauthEndpoint = await this.getOAuth2Endpoint(mapLayerUrl, ArcGisOAuth2EndpointType.Authorize);
      if (oauthEndpoint !== undefined) {
        const oauthEndpointUrl = new URL(oauthEndpoint.getUrl());
        const isAllowed = oauthEndpoint.isArcgisOnline
          ? this.isArcGisHostValid(mapLayerUrlObj)
          : this.isEnterpriseEndpointAllowedForLayer(mapLayerUrlObj, oauthEndpointUrl);
        if (!isAllowed) {
          return undefined;
        }

        const cachedToken = this._tokenManager.getClientOAuth2Token(oauthEndpointUrl.origin);
        if (cachedToken?.ssl && mapLayerUrlObj.protocol !== "https:") {
          return undefined;
        }
        return cachedToken;
      }
    } catch { }
    return undefined;
  }

  // Mapping between a map-layer URL and its corresponding Oauth endpoint
  // i.e. 	  https://hostname/server/rest/services/NewYork/NewYork3857/MapServer
  //      =>  https://hostname/portal/sharing/oauth2/authorize

  // A key mapped to undefined records a lookup that found no endpoint, so it is not repeated.
  private _endPointsCache = new Map<string, ArcGisOAuth2Endpoint | undefined>();

  private static getEndpointCacheKey(url: MapLayerUrl, endpointType: ArcGisOAuth2EndpointType): string {
    return `${endpointType}\0${url}`;
  }

  /**
 * Get OAuth2 endpoint that must be cause to get the Oauth2 token
 * @internal
 */
  private cacheEndpoint(url: MapLayerUrl, endpointType: ArcGisOAuth2EndpointType, endPoint: ArcGisOAuth2Endpoint) {
    this._endPointsCache.set(ArcGisAccessClient.getEndpointCacheKey(url, endpointType), endPoint);
  }

  /**
 * Get OAuth2 endpoint that must be cause to get the Oauth2 token
 * @internal
 */
  private async createEndpoint(mapLayerUrl: MapLayerUrl, oauthEndpointUrl: string, endpointType: ArcGisOAuth2EndpointType): Promise<ArcGisOAuth2Endpoint | undefined> {
    const mapLayerUrlObj = new URL(mapLayerUrl);
    const oauthEndpointUrlObj = new URL(oauthEndpointUrl);
    if (!this.isEnterpriseEndpointAllowedForLayer(mapLayerUrlObj, oauthEndpointUrlObj)) {
      return undefined;
    }

    // Validate the URL we just composed
    const oauthEndpoint = new ArcGisOAuth2Endpoint(oauthEndpointUrl, this.constructLoginUrl(oauthEndpointUrl, false), false, this._oauthStateNonce);
    this.cacheEndpoint(mapLayerUrl, endpointType, oauthEndpoint);
    return oauthEndpoint;
  }

  private isArcGisOnlineHost(url: URL): boolean {
    const lowerHost = url.hostname.toLowerCase();
    return lowerHost === "arcgis.com" || lowerHost.endsWith(".arcgis.com");
  }

  private isEnterpriseEndpointAllowedForLayer(mapLayerUrl: URL, oauthEndpointUrl: URL): boolean {
    if ((mapLayerUrl.protocol !== "https:" && mapLayerUrl.protocol !== "http:") ||
      (oauthEndpointUrl.protocol !== "https:" && oauthEndpointUrl.protocol !== "http:")) {
      return false;
    }

    if (mapLayerUrl.protocol === "https:" && oauthEndpointUrl.protocol !== "https:") {
      return false;
    }

    if (oauthEndpointUrl.username !== "" || oauthEndpointUrl.password !== "" || this.isArcGisOnlineHost(oauthEndpointUrl)) {
      return false;
    }

    const matchingEntry = this.getMatchingEnterpriseClientEntry(oauthEndpointUrl.toString());
    if (!matchingEntry || !matchingEntry.clientId) {
      return false;
    }

    if (mapLayerUrl.origin === oauthEndpointUrl.origin) {
      return true;
    }

    // Cross-origin tokenServicesUrl delegation requires an explicit portal entry that allowlists the map layer's origin.
    if (matchingEntry.serviceBaseUrl === "" || !matchingEntry.allowedServiceOrigins) {
      return false;
    }

    return matchingEntry.allowedServiceOrigins.some((allowedOrigin) => {
      try {
        return new URL(allowedOrigin).origin === mapLayerUrl.origin;
      } catch {
        return false;
      }
    });
  }

  /**
  * Returns whether the ArcGis host is valid
  * @internal
  */
  private isArcGisHostValid(url: URL): boolean {
    return url.protocol === "https:"
      && (url.port === "" || url.port === "443")
      && url.username === ""
      && url.password === ""
      && this.isArcGisOnlineHost(url);
  }

  private async validateEndpointUrl(url: string) {
    let valid: boolean|undefined;
    try {
      valid = await ArcGisAccessClient.validateOAuth2Endpoint(url.toString());
    } catch {
      // If we reach here, this means we could not validate properly the endpoint;
      // we cannot conclude the endpoint is invalid though; it might happen endpoint doesn't support CORS requests,
      // but still valid for Oauth process.
    }
    return valid;
  }

  /**
 * Get OAuth2 endpoint that must be cause to get the Oauth2 token
 * @internal
 */
  private async getOAuth2Endpoint(mapLayerUrl: string, endpointType: ArcGisOAuth2EndpointType): Promise<ArcGisOAuth2Endpoint | undefined> {
    // Return from cache if available
    const cacheKey = ArcGisAccessClient.getEndpointCacheKey(mapLayerUrl, endpointType);
    if (this._endPointsCache.has(cacheKey)) {
      return this._endPointsCache.get(cacheKey);
    }

    const endpointStr = (endpointType === ArcGisOAuth2EndpointType.Authorize ? "authorize" : "token");

    const urlObj = new URL(mapLayerUrl);

    if (this.isArcGisHostValid(urlObj)) {
      // ArcGIS Online (fixed)
      // Doc: https://developers.arcgis.com/documentation/mapping-apis-and-services/security/oauth-2.0/

      if (this.arcGisOnlineClientId === undefined) {
        return undefined;
      }

      const oauth2Url = `https://www.arcgis.com/sharing/rest/oauth2/${endpointStr}`;
      return new ArcGisOAuth2Endpoint(oauth2Url, this.constructLoginUrl(oauth2Url, true), true, this._oauthStateNonce);
    } else {

      // First attempt: derive the Oauth2 token URL from the 'tokenServicesUrl', exposed by the 'info request'
      try {
        const restUrlFromTokenService = await ArcGisUrl.getRestUrlFromGenerateTokenUrl(urlObj);

        if (restUrlFromTokenService === undefined) {
          // We could not derive the token endpoint from 'tokenServicesUrl'.
          // ArcGIS Enterprise Format https://<host>:<port>/<subdirectory>/sharing/rest/oauth2/authorize
          const regExMatch = mapLayerUrl.match(new RegExp(/([^&\/]+)\/rest\/services\/.*/, "i"));
          if (regExMatch !== null && regExMatch.length >= 2) {
            const subdirectory = regExMatch[1];
            const newUrlObj = new URL(`${urlObj.origin}/${subdirectory}/sharing/rest/oauth2/${endpointStr}`);

            if (this.isEnterpriseEndpointAllowedForLayer(urlObj, newUrlObj)) {
              // Check again the URL we just composed
              const isValidUrl = await this.validateEndpointUrl(newUrlObj.toString());
              if (isValidUrl === undefined || isValidUrl ) {
                const endpoint = await this.createEndpoint(mapLayerUrl, newUrlObj.toString(), endpointType);
                if (endpoint)
                  return endpoint;
              }
            }
          }
        } else {
          const oauthEndpointUrlObj = new URL(`${restUrlFromTokenService.toString()}oauth2/${endpointStr}`);
          if (this.isEnterpriseEndpointAllowedForLayer(urlObj, oauthEndpointUrlObj)) {
            const oauthEndpointUrl = oauthEndpointUrlObj.toString();
            const isValidUrl = await this.validateEndpointUrl(oauthEndpointUrl);
            if (isValidUrl === undefined || isValidUrl ) {
              const endpoint = await this.createEndpoint(mapLayerUrl, oauthEndpointUrl, endpointType);
              if (endpoint)
                return endpoint;
            }
          }
        }
      } catch {
      }
    }

    // If we reach here, we were not successful creating an endpoint
    this._endPointsCache.set(cacheKey, undefined);  // Cache the failed lookup, and avoid making repeated failing requests.

    return undefined;   // we could not find any valid oauth2 endpoint
  }

  /**
 * Construct the complete Authorize url to starts the Oauth process
 * @internal
 */
  private constructLoginUrl(url: string, isArcgisOnline: boolean) {
    const urlObj = new URL(url);

    // Set the client id
    if (isArcgisOnline) {
      const clientId = this.arcGisOnlineClientId;
      assert(clientId !== undefined);
      if (clientId === undefined) {
        throw new Error("Missing ArcGIS Online OAuth clientId");
      }
      urlObj.searchParams.set("client_id", clientId);

    } else {
      const clientId = this.getMatchingEnterpriseClientId(url);
      assert(clientId !== undefined);
      if (undefined === clientId) {
        throw new Error("Missing ArcGIS Enterprise OAuth clientId");
      }
      urlObj.searchParams.set("client_id", clientId);
    }

    urlObj.searchParams.set("response_type", "token");
    if (this.expiration !== undefined) {
      urlObj.searchParams.set("expiration", `${this.expiration}`);
    }

    if (this.redirectUri)
      urlObj.searchParams.set("redirect_uri", this.redirectUri);

    return urlObj.toString();
  }

}
