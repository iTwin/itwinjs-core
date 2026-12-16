/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { MapLayerTokenEndpoint } from "@itwin/core-frontend";

/** @internal */
export enum ArcGisOAuth2EndpointType {Authorize,Token}

/** @internal */
export class ArcGisOAuth2Endpoint implements MapLayerTokenEndpoint {
  private _url: string;
  private _loginUrl: string;
  private _isArcgisOnline: boolean;
  private _sessionNonce: string | undefined;

  constructor(url: string, loginUrl: string, isArcgisOnline: boolean, sessionNonce?: string) {
    this._url = url;
    this._loginUrl = loginUrl;
    this._isArcgisOnline = isArcgisOnline;
    this._sessionNonce = sessionNonce;
  }

  // Returns the actual endpoint url
  public getUrl() {
    return this._url;
  }

  /**
   * Returns the URL used to login and generate the Oauth token.
   * @param stateData Custom JSON data that will sent back by once the Oauth process completes
   * @returns Promise resolves after the defaults are setup.
   * @internal
   */
  public getLoginUrl(stateData?: any) {
    const urlObj = new URL(this._loginUrl);

    const data: { endpointOrigin: string; customData?: any; sessionNonce?: string } = {
      endpointOrigin: new URL(this._url).origin,    // arcGisOAuth2Callback depends on this
      customData: stateData,                        // caller's data
    };
    if (this._sessionNonce !== undefined) {
      data.sessionNonce = this._sessionNonce;
    }

    let stateStr;
    try {
      stateStr = JSON.stringify(data);
    } catch {

    }
    if (stateStr !== undefined) {
      urlObj.searchParams.set("state", stateStr);
    }

    return urlObj.toString();
  }

  public get isArcgisOnline() {return this._isArcgisOnline;}

}
