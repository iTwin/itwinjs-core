/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { MapLayerAccessToken } from "@itwin/core-frontend";

/** @packageDocumentation
 * @module Tiles
 */

/** @internal */
export interface ArcGisOAuth2Token extends MapLayerAccessToken {

  // The expiration time of the token in milliseconds (UNIX time)
  expiresAt: number;

  // This property will show as true if the token must always pass over ssl.
  ssl: boolean;

  // Username associated with this token
  userName: string;

  // A Binary value that, if true, implies that the user had checked "Keep me signed in"
  persist?: boolean;
}

/** @internal */
export interface ArcGisToken extends MapLayerAccessToken {
  // The expiration time of the token in milliseconds since January 1, 1970 (UTC).
  expires: number;

  // This property will show as true if the token must always pass over ssl.
  ssl: boolean;
}

// client application's base URL, a user-specified IP address, or the IP address that is making the request.
/** @internal */
export enum ArcGisTokenClientType {
  ip,
  referer,
  requestIp,
}

/** @internal */
export interface ArcGisGenerateTokenOptions {

  // The client type that will be granted access to the token.
  // Users will be able to specify whether the token will be generated for a client application's base URL,
  // a user-specified IP address, or the IP address that is making the request.
  client: ArcGisTokenClientType;

  // The IP address that will be using the created token for access.
  // On the Generate Token page, the IP address is specified in the IP Address field. This is required when client has been set as ip.
  // Example ip=11.11.111.111
  ip?: string;

  // The base URL of the client application that will use the token.
  // On the Generate Token page, the referrer URL is specified in the Webapp URL field.
  // Defaults to location.origin if undefined and client = referer.
  // This is required when client has been set as referer.
  // Example : referer=https://myserver/mywebapp
  referer?: string;

  // The token expiration time in minutes. The default is 60 minutes (one hour).
  // The maximum expiration period is 15 days. The maximum value of the expiration time is controlled by the server.
  // Requests for tokens larger than this time will be rejected.
  // Applications are responsible for renewing expired tokens;
  // expired tokens will be rejected by the server on subsequent requests that use the token.
  expiration?: number;   // in minutes, defaults to 60 minutes

  // Optional normalized origins explicitly trusted to receive cross-origin generateToken credential POSTs.
  trustedTokenServiceOrigins?: readonly string[];
}

/** @internal */
export class ArcGisTokenGenerator {
  private static readonly restApiPath = "/rest/";
  private static readonly restApiInfoPath = "info?f=pjson";

  // Cache info url to avoid fetching/parsing twice for the same base url.
  private static _tokenServiceUrlCache = new Map<string, string>();

  public static clearTokenServiceUrlCache(): void {
    ArcGisTokenGenerator._tokenServiceUrlCache.clear();
  }

  private static isLoopbackHost(hostname: string): boolean {
    const lower = hostname.toLowerCase();
    return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
  }

  private static hasHttpAuthorityScheme(url: string): boolean {
    return /^https?:\/\//i.test(url.trim());
  }

  public static isTokenServiceUrlAllowed(
    tokenServicesUrl: string,
    arcGisRestServiceUrl: string,
    trustedTokenServiceOrigins?: readonly string[],
  ): boolean {
    if (!ArcGisTokenGenerator.hasHttpAuthorityScheme(tokenServicesUrl) || !ArcGisTokenGenerator.hasHttpAuthorityScheme(arcGisRestServiceUrl)) {
      return false;
    }

    let tokenUrl: URL;
    let serviceUrl: URL;
    try {
      tokenUrl = new URL(tokenServicesUrl);
      serviceUrl = new URL(arcGisRestServiceUrl);
    } catch {
      return false;
    }

    if (tokenUrl.username !== "" || tokenUrl.password !== "") {
      return false;
    }

    const isHttps = tokenUrl.protocol === "https:";
    const isAllowedLoopbackHttp =
      tokenUrl.protocol === "http:" &&
      serviceUrl.protocol === "http:" &&
      ArcGisTokenGenerator.isLoopbackHost(tokenUrl.hostname);
    if (!isHttps && !isAllowedLoopbackHttp) {
      return false;
    }

    if (tokenUrl.origin === serviceUrl.origin) {
      return true;
    }

    if (!trustedTokenServiceOrigins || trustedTokenServiceOrigins.length === 0) {
      return false;
    }

    return trustedTokenServiceOrigins.some((trustedOrigin) => {
      try {
        return new URL(trustedOrigin).origin === tokenUrl.origin;
      } catch {
        return false;
      }
    });
  }

  public static async fetchTokenServiceUrl(arcGisRestServiceUrl: string): Promise<string | undefined> {
    const lowerUrl = arcGisRestServiceUrl.toLowerCase();
    const restApiIdx = lowerUrl.indexOf(ArcGisTokenGenerator.restApiPath);
    if (restApiIdx === -1)
      return undefined;
    const infoUrl = arcGisRestServiceUrl.substring(0, restApiIdx + ArcGisTokenGenerator.restApiPath.length) + ArcGisTokenGenerator.restApiInfoPath;

    let tokenServicesUrl: string | undefined;
    try {
      const response = await fetch(infoUrl, { method: "GET" });
      const json = await response.json();
      tokenServicesUrl = ArcGisTokenGenerator.getTokenServiceFromInfoJson(json);
    } catch { }
    return tokenServicesUrl;
  }

  public static getTokenServiceFromInfoJson(json: any): string | undefined {
    const candidate = json?.authInfo?.isTokenBasedSecurity ? json?.authInfo?.tokenServicesUrl : undefined;
    return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
  }

  public async getTokenServiceUrl(baseUrl: string): Promise<string | undefined> {
    const cached = ArcGisTokenGenerator._tokenServiceUrlCache.get(baseUrl);
    if (cached !== undefined)
      return cached;

    const tokenServiceUrl = await ArcGisTokenGenerator.fetchTokenServiceUrl(baseUrl);
    if (tokenServiceUrl !== undefined && ArcGisTokenGenerator.hasHttpAuthorityScheme(tokenServiceUrl)) {
      try {
        const parsed = new URL(tokenServiceUrl.trim());
        if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "") {
          const canonicalUrl = parsed.href;
          ArcGisTokenGenerator._tokenServiceUrlCache.set(baseUrl, canonicalUrl);
          return canonicalUrl;
        }
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  // base url:  ArcGis REST service base URL (format must be "https://<host>/<instance>/rest/")
  public async generate(arcGisRestServiceUrl: string, userName: string, password: string, options: ArcGisGenerateTokenOptions): Promise<any> {
    const tokenServiceUrl = await this.getTokenServiceUrl(arcGisRestServiceUrl);
    if (!tokenServiceUrl)
      return undefined;

    if (!ArcGisTokenGenerator.isTokenServiceUrlAllowed(tokenServiceUrl, arcGisRestServiceUrl, options.trustedTokenServiceOrigins))
      return undefined;

    let token: undefined;
    try {
      const encodedUsername = encodeURIComponent(userName);
      const encodedPassword = encodeURIComponent(password);

      // Compose the expiration param
      let expirationStr = "";
      if (options.expiration) {
        expirationStr = `&expiration=${options.expiration}`;
      }

      // Compose the client param
      let clientStr = "";
      if (options.client === ArcGisTokenClientType.referer) {
        const refererOrigin = options.referer ?? globalThis.location?.origin;
        if (!refererOrigin)
          return undefined;
        const refererStr = encodeURIComponent(refererOrigin);

        clientStr = `&client=referer&referer=${refererStr}`;
      } else if (options.client === ArcGisTokenClientType.ip) {
        if (options.ip === undefined)
          return token;
        clientStr = `&client=ip&ip=${options.ip}`;
      } else if (options.client === ArcGisTokenClientType.requestIp) {
        clientStr = `&client=requestip&ip=`;
      }

      const httpRequestOptions: RequestInit = {
        method: "POST",
        body: `username=${encodedUsername}&password=${encodedPassword}${clientStr}${expirationStr}&f=pjson`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        redirect: "error",
      };

      const response = await fetch(tokenServiceUrl, httpRequestOptions);

      // Check a token was really generated (an error could be part of the body)
      token = await response.json();

    } catch { }
    return token;
  }

  // Encode following 'application/x-www-form-urlencoded' standard (https://www.w3.org/TR/html401/interact/forms.html#h-17.13.3.3)
  // Also mentioned here: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/encodeURIComponent
  public static formEncode(str: string): string {
    return ArcGisTokenGenerator.rfc1738Encode(str).replace(/%20/g, "+");
  }

  // Encode following RFC1738 standard (https://www.ietf.org/rfc/rfc1738.txt)
  // Code from https://locutus.io/php/url/rawurlencode/
  public static rfc1738Encode(str: string): string {
    return encodeURIComponent(str)
      .replace(/!/g, "%21")
      .replace(/'/g, "%27")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29")
      .replace(/\*/g, "%2A");
  }
}
