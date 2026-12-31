/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module MapLayersFormats
 */

import { ImageMapLayerSettings } from "@itwin/core-common";
import { ImageryMapLayerFormat, IModelApp, isServiceOrTrustedOrigin, MapLayerImageryProvider, MapLayerSourceStatus, type MapLayerSourceValidation, type ValidateSourceArgs } from "@itwin/core-frontend";
import { MapLayersFormats } from "../mapLayersFormats.js";
import { AzureMapsLayerImageryProvider, azureMapsOrigins, getAzureMapsSubscriptionKey } from "./AzureMapsImageryProvider.js";

/**
 * Azure Maps imagery layer format.
 * @beta
 */
export class AzureMapsMapLayerFormat extends ImageryMapLayerFormat {
  /** Azure Maps imagery layer format.
   * @beta
   */
  public static override formatId = "AzureMaps";

  private static validateAzureSourceUrl(url: string): MapLayerSourceStatus {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return MapLayerSourceStatus.InvalidUrl;
    }

    if (parsedUrl.protocol !== "https:")
      return MapLayerSourceStatus.InvalidUrl;

    if (parsedUrl.pathname !== "/map/tile")
      return MapLayerSourceStatus.IncompatibleFormat;

    const hasTilesetId = parsedUrl.searchParams.has("tilesetId");
    // An Azure Maps URL on another origin: tell the application that the origin must be trusted, rather than that the URL is wrong.
    if (!isServiceOrTrustedOrigin(url, azureMapsOrigins))
      return hasTilesetId ? MapLayerSourceStatus.UntrustedOrigin : MapLayerSourceStatus.IncompatibleFormat;

    return hasTilesetId ? MapLayerSourceStatus.Valid : MapLayerSourceStatus.InvalidUrl;
  }

  public static override async validate(args: ValidateSourceArgs): Promise<MapLayerSourceValidation> {
    const urlStatus = AzureMapsMapLayerFormat.validateAzureSourceUrl(args.source.url);
    if (urlStatus !== MapLayerSourceStatus.Valid)
      return { status: urlStatus };

    const accessKey = IModelApp.mapLayerFormatRegistry.configOptions.AzureMaps;
    if (undefined === getAzureMapsSubscriptionKey(accessKey, MapLayersFormats.azureMapsOpts?.subscriptionKey))
      return { status: MapLayerSourceStatus.RequireAuth };

    return { status: MapLayerSourceStatus.Valid };
  }

  /** @internal */
  public static override createImageryProvider(settings: ImageMapLayerSettings): MapLayerImageryProvider | undefined {
    return new AzureMapsLayerImageryProvider(settings, MapLayersFormats.azureMapsOpts?.subscriptionKey);
  }
}
