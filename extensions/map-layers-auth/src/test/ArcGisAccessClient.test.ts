/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import fetchMock from "fetch-mock";
import sinon from "sinon";
import { ArcGisAccessClient, ArcGisOAuth2Endpoint, ArcGisTokenManager, ArcGisUrl } from "../map-layers-auth.js";

describe("ArcGisUtilities tests", () => {
  const sandbox = sinon.createSandbox();
  let fakeAccessClient: ArcGisAccessClient | undefined;

  beforeEach(async () => {
    fakeAccessClient = new ArcGisAccessClient();
    fakeAccessClient.initialize({
      redirectUri: "https://test.com/oauth-redirect",
      clientIds: {
        arcgisOnlineClientId: "dummy_clientId1",
        enterpriseClientIds: [{
          serviceBaseUrl: "https://dtlgeoarcgis.adtl.com",
          clientId: "dummy_clientId2",
        }],
      },
    });

    fetchMock.mock("*",  {
      status: 400,
      headers: {"Content-Type": "application/json"},
      body: {},
    });

  });

  afterEach(async () => {
    (ArcGisTokenManager as any)._oauth2Cache = undefined;
    sandbox.restore();
    fetchMock.restore();
    fakeAccessClient = undefined;
  });

  const sampleOnPremiseHostName = "https://dtlgeoarcgis.adtl.com";
  const sampleOnPremiseMapServer = `${sampleOnPremiseHostName}/server/rest/services/NewYork/NewYork3857/MapServer`;
  const sampleOnPremiseMapServerRestUrl = `${sampleOnPremiseHostName}/portal/sharing/rest/`;
  const sampleOnPremiseMapServerAuthorizeUrl = `${sampleOnPremiseMapServerRestUrl}oauth2/authorize`;
  const sampleOnPremiseMapServerFallbackAuthorizeUrl = `${sampleOnPremiseHostName}/server/sharing/rest/oauth2/authorize`;

  const sampleOnlineAuthorize1 = "https://www.arcgis.com/sharing/rest/oauth2/authorize";

  it("should find the matching enterprise client id ", async () => {

    let clientId = (fakeAccessClient as any)!.getMatchingEnterpriseClientId(sampleOnPremiseHostName);
    expect(clientId).to.not.undefined;
    expect(clientId === fakeAccessClient?.arcGisEnterpriseClientIds![0].clientId);

    // Check it returns undefined if no match (and not default value set)
    clientId = (fakeAccessClient as any).getMatchingEnterpriseClientId("https://yyz.com");
    expect(clientId === undefined);

    // Check it uses the default value, if specified
    fakeAccessClient?.setEnterpriseClientId("", "dummy_clientId1");
    clientId = (fakeAccessClient as any).getMatchingEnterpriseClientId("https://yyz.com");
    expect(clientId === undefined);

  });
  it("should construct the proper login Url from a enterprise token url", async () => {

    const loginURl = (fakeAccessClient as any).constructLoginUrl(sampleOnPremiseMapServerAuthorizeUrl, false);

    const refLoginUrl = new URL(sampleOnPremiseMapServerAuthorizeUrl);
    refLoginUrl.searchParams.append("client_id", fakeAccessClient!.getMatchingEnterpriseClientId("https://dtlgeoarcgis.adtl.com")!);
    refLoginUrl.searchParams.append("response_type", "token");
    refLoginUrl.searchParams.append("redirect_uri", fakeAccessClient!.redirectUri!);

    expect(loginURl).to.equals(refLoginUrl.toString());
  });

  it("should construct the proper login Url from arcgis online token url", async () => {

    const loginURl = (fakeAccessClient as any).constructLoginUrl(sampleOnlineAuthorize1, true);

    const refLoginUrl = new URL(sampleOnlineAuthorize1);
    refLoginUrl.searchParams.append("client_id", fakeAccessClient!.arcGisOnlineClientId!);
    refLoginUrl.searchParams.append("response_type", "token");
    refLoginUrl.searchParams.append("redirect_uri", fakeAccessClient!.redirectUri!);

    expect(loginURl).to.equals(refLoginUrl.toString());
  });

  it("should build proper OAuth2 enterprise endpoint URL using generateTokenUrl", async () => {

    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").callsFake(async function _(_url: URL) {
      return Promise.resolve(new URL(sampleOnPremiseMapServerRestUrl));
    });

    const validateOAuth2EndpointSpy = sandbox.spy(ArcGisAccessClient, "validateOAuth2Endpoint");
    const onPremiseEndpoint = await fakeAccessClient?.getTokenServiceEndPoint(sampleOnPremiseMapServer);
    let acOnPremiseEndpoint;
    if (onPremiseEndpoint instanceof ArcGisOAuth2Endpoint)
      acOnPremiseEndpoint = onPremiseEndpoint;

    expect(validateOAuth2EndpointSpy.called).to.be.true;
    expect(validateOAuth2EndpointSpy.args[0][0]).to.be.equals(sampleOnPremiseMapServerAuthorizeUrl);
    expect(acOnPremiseEndpoint).to.not.undefined;
    expect(acOnPremiseEndpoint?.isArcgisOnline).to.false;
    expect(acOnPremiseEndpoint?.getUrl()).to.equals(sampleOnPremiseMapServerAuthorizeUrl);

  });

  it("should only allow URLs with valid host", async () => {
    const validUrls = [
      "https://arcgis.com/sharing/rest/services/World/MapServer",
      "https://www.arcgis.com/sharing/rest/services/World/MapServer",
      "https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer",
      "https://org.maps.arcgis.com/arcgis/rest/services/Sample/MapServer",
      "https://services7.ArcGis.Com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer",
      "https://services7.arcgis.com:443/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer",
    ];
    for (const urlStr of validUrls) {
      expect((fakeAccessClient as any).isArcGisHostValid(new URL(urlStr)), urlStr).to.be.true;
    }

    const invalidUrls = [
      "https://services7.randomurl.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer",
      "https://attackerarcgis.com/rest/services/controlled/MapServer",
      "https://notreallyarcgis.com/rest/services/controlled/MapServer",
      "https://arcgis.com.attacker.invalid/rest/services/controlled/MapServer",
      "https://xn--rcgis-3ve.com/rest/services/controlled/MapServer",
      "https://\u0430rcgis.com/rest/services/controlled/MapServer",
      "https://services7.arcgis.com./nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer",
      "http://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer",
      "https://services7.arcgis.com:8443/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer",
      "https://user:pass@services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer",
    ];
    for (const urlStr of invalidUrls) {
      expect((fakeAccessClient as any).isArcGisHostValid(new URL(urlStr)), urlStr).to.be.false;
    }
  });

  it("should not return a cached ArcGIS Online OAuth token to similar-looking, non-HTTPS, or alternate-port hosts", async () => {
    sandbox.stub(ArcGisTokenManager, "loadFromBrowserStorage");
    sandbox.stub(ArcGisTokenManager, "saveToBrowserStorage");
    ArcGisTokenManager.setOAuth2Token("https://www.arcgis.com", {
      token: "online-oauth-token",
      expiresAt: Date.now() + 3600_000,
      ssl: true,
      userName: "alice",
    });

    const onlineToken = await fakeAccessClient!.getAccessToken({
      mapLayerUrl: new URL("https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer"),
    });
    expect(onlineToken?.token).to.equal("online-oauth-token");

    const restUrlStub = sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(undefined);
    const validateStub = sandbox.stub(ArcGisAccessClient, "validateOAuth2Endpoint").resolves(false);

    const otherUrls = [
      "https://attackerarcgis.com/rest/services/controlled/MapServer",
      "https://arcgis.com.attacker.invalid/rest/services/controlled/MapServer",
      "https://\u0430rcgis.com/rest/services/controlled/MapServer",
      "https://services7.arcgis.com./rest/services/controlled/MapServer",
      "http://services7.arcgis.com/rest/services/controlled/MapServer",
      "https://services7.arcgis.com:8443/rest/services/controlled/MapServer",
    ];
    for (const urlStr of otherUrls) {
      expect(await fakeAccessClient!.getTokenServiceEndPoint(urlStr), `endpoint for ${urlStr}`).to.be.undefined;
      expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(urlStr) }), `token for ${urlStr}`).to.be.undefined;
    }

    // A catch-all Enterprise client ID must not apply to arcgis.com hosts, whatever their scheme, port, or userinfo.
    fakeAccessClient!.setEnterpriseClientId("", "wildcard_enterprise_client");
    for (const urlStr of [
      "http://services7.arcgis.com/sharing/rest/oauth2/authorize",
      "https://services7.arcgis.com:8443/sharing/rest/oauth2/authorize",
      "https://user@www.arcgis.com/sharing/rest/oauth2/authorize",
    ]) {
      expect(fakeAccessClient!.getMatchingEnterpriseClientId(urlStr), urlStr).to.be.undefined;
    }

    // A tokenServicesUrl carrying userinfo must not resolve to an endpoint or to the cached ArcGIS Online token.
    restUrlStub.resolves(new URL("https://user@www.arcgis.com/sharing/rest/"));
    validateStub.resolves(true);
    const otherLayer = "https://other.example.com/arcgis/rest/services/Sample/MapServer";
    expect(await fakeAccessClient!.getTokenServiceEndPoint(otherLayer)).to.be.undefined;
    expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(otherLayer) })).to.be.undefined;
  });

  it("should reject an Enterprise OAuth endpoint URL that carries userinfo", async () => {
    const layerUrl = new URL(sampleOnPremiseMapServer);
    const isAllowed = (endpoint: string) => (fakeAccessClient as any).isEnterpriseEndpointAllowedForLayer(layerUrl, new URL(endpoint));
    expect(isAllowed(sampleOnPremiseMapServerAuthorizeUrl)).to.be.true;
    expect(isAllowed(sampleOnPremiseMapServerAuthorizeUrl.replace("https://", "https://user:pass@"))).to.be.false;
  });

  it("should cache authorize and token endpoints separately and remember failed lookups", async () => {
    const restUrlStub = sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(new URL(sampleOnPremiseMapServerRestUrl));
    const getEndpoint = async (url: string, type: number) => (fakeAccessClient as any).getOAuth2Endpoint(url, type) as Promise<ArcGisOAuth2Endpoint | undefined>;

    const authorizeEndpoint = await getEndpoint(sampleOnPremiseMapServer, 0);
    const tokenEndpoint = await getEndpoint(sampleOnPremiseMapServer, 1);
    expect(authorizeEndpoint?.getUrl()).to.equal(sampleOnPremiseMapServerAuthorizeUrl);
    expect(tokenEndpoint?.getUrl()).to.equal(`${sampleOnPremiseMapServerRestUrl}oauth2/token`);
    expect(restUrlStub.callCount).to.equal(2);

    expect(await getEndpoint(sampleOnPremiseMapServer, 0)).to.equal(authorizeEndpoint);
    expect(restUrlStub.callCount).to.equal(2);

    const unconfiguredLayer = "https://unconfigured.example.com/server/rest/services/Sample/MapServer";
    expect(await getEndpoint(unconfiguredLayer, 0)).to.be.undefined;
    expect(await getEndpoint(unconfiguredLayer, 0)).to.be.undefined;
    expect(restUrlStub.callCount).to.equal(3);
  });

  it("should build proper OAuth2 enterprise endpoint URL if no generateTokenUrl response", async () => {

    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").callsFake(async function _(_url: URL) {
      return Promise.resolve(undefined);
    });

    const onPremiseEndpoint = await fakeAccessClient?.getTokenServiceEndPoint(sampleOnPremiseMapServer);
    let acOnPremiseEndpoint;
    if (onPremiseEndpoint instanceof ArcGisOAuth2Endpoint)
      acOnPremiseEndpoint = onPremiseEndpoint;

    expect(acOnPremiseEndpoint).to.not.undefined;
    expect(acOnPremiseEndpoint?.isArcgisOnline).to.false;
    expect(acOnPremiseEndpoint?.getUrl()).to.equals(sampleOnPremiseMapServerFallbackAuthorizeUrl);

  });

  it("should not disclose cached ArcGIS Online OAuth token when untrusted layer metadata points tokenServicesUrl to arcgis.com", async () => {
    sandbox.stub(ArcGisTokenManager, "loadFromBrowserStorage");
    sandbox.stub(ArcGisTokenManager, "saveToBrowserStorage");
    ArcGisTokenManager.setOAuth2Token("https://www.arcgis.com", {
      token: "secret-agol-oauth-token",
      expiresAt: Date.now() + 3600_000,
      ssl: true,
      userName: "victim",
    });

    const evilLayerUrl = "https://evil.example.com/arcgis/rest/services/Trap/MapServer";
    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(new URL("https://www.arcgis.com/sharing/rest/"));
    const validateSpy = sandbox.spy(ArcGisAccessClient, "validateOAuth2Endpoint");

    const endpoint = await fakeAccessClient!.getTokenServiceEndPoint(evilLayerUrl);
    expect(endpoint).to.be.undefined;
    expect(validateSpy.called).to.be.false;

    const leakedToken = await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(evilLayerUrl) });
    expect(leakedToken).to.be.undefined;
  });

  it("should reject cross-origin Enterprise tokenServicesUrl unless layer origin is in allowedServiceOrigins", async () => {
    sandbox.stub(ArcGisTokenManager, "loadFromBrowserStorage");
    sandbox.stub(ArcGisTokenManager, "saveToBrowserStorage");
    ArcGisTokenManager.setOAuth2Token(sampleOnPremiseHostName, {
      token: "secret-enterprise-oauth-token",
      expiresAt: Date.now() + 3600_000,
      ssl: true,
      userName: "corp-user",
    });

    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(new URL(sampleOnPremiseMapServerRestUrl));

    // Untrusted cross-origin server claiming our Enterprise portal's tokenServicesUrl must be rejected
    const evilLayerUrl = "https://evil.example.com/arcgis/rest/services/Trap/MapServer";
    expect(await fakeAccessClient!.getTokenServiceEndPoint(evilLayerUrl)).to.be.undefined;
    expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(evilLayerUrl) })).to.be.undefined;

    // Federated server on a separate origin fails before allowlisting, and succeeds once explicitly allowlisted
    const federatedLayerUrl = "https://gisserver.adtl.com/arcgis/rest/services/Parcels/MapServer";
    expect(await fakeAccessClient!.getTokenServiceEndPoint(federatedLayerUrl)).to.be.undefined;
    expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(federatedLayerUrl) })).to.be.undefined;

    fakeAccessClient!.setEnterpriseClientId(sampleOnPremiseHostName, "dummy_clientId2", ["https://gisserver.adtl.com"]);
    const federatedEndpoint = await fakeAccessClient!.getTokenServiceEndPoint(federatedLayerUrl);
    expect(federatedEndpoint).to.not.be.undefined;
    expect(federatedEndpoint?.getUrl()).to.equal(sampleOnPremiseMapServerAuthorizeUrl);

    const federatedToken = await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(federatedLayerUrl) });
    expect(federatedToken?.token).to.equal("secret-enterprise-oauth-token");

    // Unlisted origins remain blocked even when federated origins are configured
    expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(evilLayerUrl) })).to.be.undefined;
  });

  it("should enforce strict origin and path-segment boundaries in getMatchingEnterpriseClientId and reject unconfigured servers", async () => {
    fakeAccessClient!.initialize({
      redirectUri: "https://test.com/oauth-redirect",
      clientIds: {
        enterpriseClientIds: [{
          serviceBaseUrl: "https://portal.corp.example.com/portal",
          clientId: "corp_client_id",
        }],
      },
    });

    expect(fakeAccessClient!.getMatchingEnterpriseClientId("https://portal.corp.example.com/portal/sharing/rest/oauth2/authorize")).to.equal("corp_client_id");
    expect(fakeAccessClient!.getMatchingEnterpriseClientId("https://portal.corp.example.com.evil.com/portal/sharing/rest/oauth2/authorize")).to.be.undefined;
    expect(fakeAccessClient!.getMatchingEnterpriseClientId("https://portal.corp.example.com/portal2/sharing/rest/oauth2/authorize")).to.be.undefined;
    expect(fakeAccessClient!.getMatchingEnterpriseClientId("https://www.arcgis.com/sharing/rest/oauth2/authorize")).to.be.undefined;

    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(new URL("https://unconfigured.example.com/portal/sharing/rest/"));
    const unconfiguredEndpoint = await fakeAccessClient!.getTokenServiceEndPoint("https://unconfigured.example.com/server/rest/services/Cities/MapServer");
    expect(unconfiguredEndpoint).to.be.undefined;
  });

  it("should not return ssl-only OAuth tokens over plain http", async () => {
    sandbox.stub(ArcGisTokenManager, "loadFromBrowserStorage");
    sandbox.stub(ArcGisTokenManager, "saveToBrowserStorage");
    fakeAccessClient!.setEnterpriseClientId("http://insecure.adtl.com", "http_client_id");
    ArcGisTokenManager.setOAuth2Token("http://insecure.adtl.com", {
      token: "ssl-bound-token",
      expiresAt: Date.now() + 3600_000,
      ssl: true,
      userName: "user1",
    });

    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(new URL("http://insecure.adtl.com/portal/sharing/rest/"));
    const token = await fakeAccessClient!.getAccessToken({
      mapLayerUrl: new URL("http://insecure.adtl.com/server/rest/services/Test/MapServer"),
    });
    expect(token).to.be.undefined;
  });

});
