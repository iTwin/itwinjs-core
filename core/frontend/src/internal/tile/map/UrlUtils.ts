/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { IModelApp } from "../../../IModelApp";
import { tryGetOrigin } from "../../../tile/internal";

/** Returns true if `url` targets the http(s) origin of `layerUrl`, or an origin listed in
 * [[MapLayerFormatRegistry.trustedCredentialsOrigins]]. False when either URL has no http(s) origin.
 * Layer-scoped values such as custom query parameters and access tokens are only sent to URLs that pass this check.
 * @internal
 */
export function isLayerOrTrustedOrigin(url: string, layerUrl: string): boolean {
  const origin = tryGetOrigin(url);
  const layerOrigin = tryGetOrigin(layerUrl);
  if (origin === undefined || layerOrigin === undefined)
    return false;

  return origin === layerOrigin || (IModelApp.mapLayerFormatRegistry?.trustedCredentialsOrigins ?? []).includes(origin);
}

/** Returns true if an application-wide API key for a commercial map service may be sent to `url`: its HTTPS origin must be
 * one of the service's own `serviceOrigins`, or be listed in [[MapLayerFormatRegistry.trustedCredentialsOrigins]].
 *
 * Unlike [[isLayerOrTrustedOrigin]], the layer URL's origin is NOT implicitly trusted. The key belongs to the
 * application rather than to the layer, and the layer URL may come from a persisted display style that someone else
 * edited. Always pass the final request URL, so that no later string manipulation can change its host.
 * @internal
 */
export function isServiceOrTrustedOrigin(url: string, serviceOrigins: ReadonlyArray<string>): boolean {
  const origin = tryGetOrigin(url);
  if (!origin?.startsWith("https:"))
    return false;

  return serviceOrigins.includes(origin) || (IModelApp.mapLayerFormatRegistry?.trustedCredentialsOrigins ?? []).includes(origin);
}

/** Append custom parameters for settings to provided URL object.
   *  Make sure custom parameters do no override query parameters already part of the URL (lower case comparison)
   * @internal
   */
export function appendQueryParams(url: string, queryParams?: {[key: string]: string}) {
  if (!queryParams || Object.keys(queryParams).length === 0)
    return url;

  // create a lower-case array of keys
  const currentParams: string[] = [];
  const currentUrl = new URL(url);
  currentUrl.searchParams.forEach((_value, key, _parent) => {
    currentParams.push(key.toLowerCase());
  });

  const urlParamsFromIndexArray = (indexArray?: {[key: string]: string}, result?: URLSearchParams): URLSearchParams  => {
    const urlParams = (result ? result : new URLSearchParams());
    if (!indexArray)
      return urlParams;
    Object.keys(indexArray).forEach((key) => {
      if (!currentParams.includes(key.toLowerCase()))
        urlParams.append(key, indexArray[key]);
    });
    return urlParams;
  };

  const params = urlParamsFromIndexArray(queryParams);

  const getSeparator = (u: string) => {
    let separator = "&";
    if (u.includes("?")) {
      if (u.endsWith("?"))
        separator = "";
    } else {
      separator = "?";
    }
    return separator;
  };
  if ( params.size > 0) {
    url = `${url}${getSeparator(url)}${params.toString()}`;
  }

  return url;
}
