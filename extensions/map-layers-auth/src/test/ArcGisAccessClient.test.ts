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

  it("should never return cached ArcGIS Online OAuth token to lookalike or non-HTTPS origins", async () => {
    sandbox.stub(ArcGisTokenManager, "loadFromBrowserStorage");
    sandbox.stub(ArcGisTokenManager, "saveToBrowserStorage");
    ArcGisTokenManager.setOAuth2Token("https://www.arcgis.com", {
      token: "ALICE_ARCGIS_OAUTH_BEARER_TOKEN",
      expiresAt: Date.now() + 3600_000,
      ssl: true,
      userName: "alice",
    });

    // Legitimate ArcGIS Online subdomain receives the token
    const legitToken = await fakeAccessClient!.getAccessToken({
      mapLayerUrl: new URL("https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer"),
    });
    expect(legitToken?.token).to.equal("ALICE_ARCGIS_OAUTH_BEARER_TOKEN");

    // Lookalike, non-HTTPS, alternate-port, trailing-dot, and punycode hosts must never receive the token
    sandbox.stub(ArcGisUrl, "getRestUrlFromGenerateTokenUrl").resolves(undefined);
    sandbox.stub(ArcGisAccessClient, "validateOAuth2Endpoint").resolves(false);

    const untrustedUrls = [
      "https://attackerarcgis.com/rest/services/controlled/MapServer",
      "https://arcgis.com.attacker.invalid/rest/services/controlled/MapServer",
      "https://\u0430rcgis.com/rest/services/controlled/MapServer",
      "https://services7.arcgis.com./rest/services/controlled/MapServer",
      "http://services7.arcgis.com/rest/services/controlled/MapServer",
      "https://services7.arcgis.com:8443/rest/services/controlled/MapServer",
    ];
    for (const urlStr of untrustedUrls) {
      expect(await fakeAccessClient!.getTokenServiceEndPoint(urlStr), `endpoint for ${urlStr}`).to.be.undefined;
      expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(urlStr) }), `token for ${urlStr}`).to.be.undefined;
    }

    // Lookalike enterprise serviceBaseUrl prefix must also not match
    expect(fakeAccessClient!.getMatchingEnterpriseClientId("https://dtlgeoarcgis.adtl.com.evil.com/portal/oauth2/authorize")).to.be.undefined;

    // Even with a catch-all enterprise clientId ("") and userinfo@www.arcgis.com in tokenServicesUrl,
    // an untrusted origin must never resolve to or read the cached ArcGIS Online token.
    fakeAccessClient!.setEnterpriseClientId("", "wildcard_enterprise_client");
    (ArcGisUrl.getRestUrlFromGenerateTokenUrl as sinon.SinonStub).resolves(new URL("https://user@www.arcgis.com/sharing/rest/"));
    (ArcGisAccessClient.validateOAuth2Endpoint as sinon.SinonStub).resolves(true);
    const userinfoBypassLayer = "https://evil.example.com/arcgis/rest/services/Trap/MapServer";
    expect(await fakeAccessClient!.getTokenServiceEndPoint(userinfoBypassLayer)).to.be.undefined;
    expect(await fakeAccessClient!.getAccessToken({ mapLayerUrl: new URL(userinfoBypassLayer) })).to.be.undefined;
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

});
