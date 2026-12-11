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
    const validUrl = new URL("https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer");
    expect((fakeAccessClient as any).isArcGisHostValid(validUrl)).to.true;

    const invalidUrl = new URL("https://services7.randomurl.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer");
    expect((fakeAccessClient as any).isArcGisHostValid(invalidUrl)).to.false;

    const capitalUrl = new URL("https://services7.ArcGis.Com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyTransportationImprovementProject/MapServer");
    expect((fakeAccessClient as any).isArcGisHostValid(capitalUrl)).to.true;

    const lookalikeUrl = new URL("https://attackerarcgis.com/arcgis/rest/services/Trap/MapServer");
    expect((fakeAccessClient as any).isArcGisHostValid(lookalikeUrl)).to.false;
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
