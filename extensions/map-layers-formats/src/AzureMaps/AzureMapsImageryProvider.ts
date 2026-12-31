/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module MapLayersFormats
 */

import { ImageMapLayerSettings, type ImageSource, type MapLayerKey } from "@itwin/core-common";
import { IModelApp, MapLayerImageryProvider, MapLayerImageryProviderStatus, NotifyMessageDetails, OutputMessagePriority, ScreenViewport } from "@itwin/core-frontend";

/** @internal */
export const azureMapsSubscriptionKeyParameter = "subscription-key";

/** The origins to which the Azure Maps subscription key may be sent: the global, geographic and Azure Government
 * endpoints. See https://learn.microsoft.com/azure/azure-maps/geographic-scope.
 * @internal
 */
export const azureMapsOrigins: ReadonlyArray<string> = [
  "https://atlas.microsoft.com",
  "https://us.atlas.microsoft.com",
  "https://eu.atlas.microsoft.com",
  "https://atlas.azure.us",
];

/** @internal */
export function getAzureMapsSubscriptionKey(accessKey: MapLayerKey | undefined, fallbackSubscriptionKey?: string): string | undefined {
  // A layer access key takes precedence, but an empty value falls through to the configured fallback
  // rather than disabling auth outright.
  if (accessKey !== undefined && accessKey.value.length > 0)
    return accessKey.value;

  return fallbackSubscriptionKey !== undefined && fallbackSubscriptionKey.length > 0 ? fallbackSubscriptionKey : undefined;
}

class AzureMapsRequireAuthError extends Error {
  public constructor() {
    super(`Azure Maps requires a non-empty ${azureMapsSubscriptionKeyParameter} credential`);
  }
}

/**
 * Azure Maps imagery provider.
 * @beta
 */
export class AzureMapsLayerImageryProvider extends MapLayerImageryProvider {
  public constructor(settings: ImageMapLayerSettings, private readonly _subscriptionKey?: string) {
    super(settings, true);
  }

  private reportAzureAuthFailure(): void {
    this.setStatus(MapLayerImageryProviderStatus.RequireAuth);
    if (this._hasSuccessfullyFetchedTile) {
      const msg = IModelApp.localization.getLocalizedString("iModelJs:MapLayers.Messages.LoadTileTokenError", { layerName: this._settings.name });
      IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Warning, msg));
    }
  }

  // The base loadTile marks `_hasSuccessfullyFetchedTile` as soon as a response is received, before
  // inspecting its status. Azure returns 401/403 for missing/invalid credentials, so this override
  // detects that before the success is recorded, ensuring no spurious token warning on the first fetch.
  public override async loadTile(row: number, column: number, zoomLevel: number): Promise<ImageSource | undefined> {
    try {
      const tileUrl = await this.constructUrl(row, column, zoomLevel);
      if (tileUrl.length === 0)
        return undefined;

      const tileResponse = await this.makeTileRequest(tileUrl);
      // A status in a response managed by the fetch handler is not classified here.
      if (!this.isManagedByHandler(tileResponse) && (tileResponse.status === 401 || tileResponse.status === 403)) {
        this.reportAzureAuthFailure();
        return undefined;
      }

      this._hasSuccessfullyFetchedTile = true;
      return await this.getImageFromTileResponse(tileResponse, zoomLevel);
    } catch (error) {
      if (error instanceof AzureMapsRequireAuthError)
        this.reportAzureAuthFailure();

      return undefined;
    }
  }

  public override async constructUrl(y: number, x: number, zoom: number): Promise<string> {
    const subscriptionKey = getAzureMapsSubscriptionKey(this._settings.accessKey, this._subscriptionKey);
    if (undefined === subscriptionKey)
      throw new AzureMapsRequireAuthError();

    const url = `${this._settings.url}&${azureMapsSubscriptionKeyParameter}=${encodeURIComponent(subscriptionKey)}&api-version=2.0&zoom=${zoom}&x=${x}&y=${y}`;

    // The settings URL may come from a persisted display style, so make sure it does not direct the key elsewhere.
    return this.checkApiKeyAllowed(url, azureMapsOrigins) ? url : "";
  }

  /** @deprecated in 5.0 - might be removed in next major version. Use [addAttributions] instead. */
  public override addLogoCards(cards: HTMLTableElement): void {
    if (!cards.dataset.azureMapsLogoCard) {
      cards.dataset.azureMapsLogoCard = "true";
      cards.appendChild(IModelApp.makeLogoCard({ heading: "Azure Maps", notice: IModelApp.localization.getLocalizedString("iModelJs:BackgroundMap.AzureMapsCopyright") }));
    }
  }

  public override async addAttributions(cards: HTMLTableElement, _vp: ScreenViewport): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return Promise.resolve(this.addLogoCards(cards));
  }
}
