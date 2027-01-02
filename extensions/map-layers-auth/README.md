# @itwin/map-layers-auth

Copyright © Bentley Systems, Incorporated. All rights reserved. See LICENSE.md for license terms and full copyright notice.

## Description

The __@itwin/map-layers-auth__ package contains classes for enabling various authentification methods, such as OAuth2.

## ArcGIS OAuth2 support

To enable the ArcGIS OAuth2 support, an 'ArcGisAccessClient' object needs to be created and registered in the MapLayerFormatRegistry from __@itwin/imodeljs-frontend__ for the 'ArcGIS' format.

Also the following configuration will be required:

1. __Callback URL__\
Hosting application needs to implement its own callback page, and sets its corresponding public URL on the  `ArcGisAccessClient` object.\
Following code demonstrates how a callback page can be implemented as a simple React hook:

```
import * as React from "react";
export function ArcGisOauthRedirect() {
  const completeLogin = () => {
    if (window.opener) {
      const opener = (window.opener);
      if (opener?.arcGisOAuth2Callback) {
        opener.arcGisOAuth2Callback(window.location);
      }
    }
  };
  React.useEffect(() => {
    completeLogin();
  }, []);
}
```

1. __Client IDs__\
The hosting application must be registered in either the ArcGIS Online server (cloud offering) or in ArcGIS enterprise server (on-premise). The registered application must then provide its associated clientID and redirectUri to the `ArcGisAccessClient` object.  The ui-test-app application provides a complete sample configuration.
The map-layers widget has also been updated to support OAuth2: if needed, a popup window will be displayed to trigger the external OAuth process with the remote ArcGIS server. When the process completes, the focus returns to the map-layers widget and layer is ready to be added/displayed.\
\
More details on how to configure the ArcGis Server can be found in the [ESRI documentation](https://developers.arcgis.com/documentation/mapping-apis-and-services/security/tutorials/register-your-application/)\
\
`ArcGisAccessClient` initialization example:

```ts
  const enterpriseClientIds = [{
      serviceBaseUrl: SampleAppIModelApp.testAppConfiguration.arcGisEnterpriseBaseUrl,
      clientId: SampleAppIModelApp.testAppConfiguration?.arcGisEnterpriseClientId,
      // Optional: when a federated ArcGIS Server runs on a different origin than the Enterprise portal,
      // explicitly list the trusted ArcGIS Server origins allowed to use tokens from this portal:
      // allowedServiceOrigins: ["https://gisserver.example.com"],
    }];
  const accessClient = new ArcGisAccessClient();
  const initStatus = accessClient.initialize({
    redirectUri: "http://localhost:3000/esri-oauth2-callback",
    clientIds: {
      arcgisOnlineClientId: SampleAppIModelApp?.testAppConfiguration?.arcGisOnlineClientId,
      enterpriseClientIds,
    },
    // Optional: when a federated ArcGIS Server advertises a separate portal origin for legacy generateToken POSTs:
    // trustedTokenServiceOrigins: ["https://portal.example.com"],
  });
  IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", accessClient);
```

By default, Enterprise `tokenServicesUrl` metadata must match the map layer URL's origin and match a configured `enterpriseClientIds` entry (and may never point to ArcGIS Online). For split-origin federated ArcGIS Enterprise deployments, configure `allowedServiceOrigins` on the corresponding `ArcGisEnterpriseClientId` entry.

By default, legacy ArcGIS `generateToken` credential `POST` requests require `tokenServicesUrl` to use `https:` (except same-origin loopback `http://localhost` / `127.0.0.1` / `[::1]` during local development) and match the map layer URL's origin. For federated deployments where `/rest/info` advertises a separate portal origin, configure `trustedTokenServiceOrigins` on `ArcGisAccessClient` or `ArcGisOAuthConfig`.

3. __Session isolation and sign-out__\
Each `ArcGisAccessClient` instance keeps its own legacy and OAuth2 token caches, in memory only: tokens are never written to `window.sessionStorage` or `window.localStorage`, so users sign in again after a page reload. Call `accessClient.unInitialize()` (or `accessClient.clearTokens()`) on sign-out or account change.

