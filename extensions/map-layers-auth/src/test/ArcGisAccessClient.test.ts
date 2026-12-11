/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import fetchMock from "fetch-mock";
import sinon from "sinon";
import { ArcGisAccessClient, ArcGisOAuth2Endpoint, ArcGisTokenGenerator, ArcGisUrl } from "../map-layers-auth.js";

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
    fakeAccessClient?.unInitialize();
    (ArcGisTokenGenerator as any)._tokenServiceUrlCache.clear();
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

  describe("token cache isolation and lifecycle", () => {
    const createMemoryStorage = () => {
      const store = new Map<string, string>();
      return {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
        store,
      };
    };

    const mockLegacyTokenService = (expectedCredentials: Record<string, string>) => {
      const serviceInfoUrl = "https://gis.example.test/arcgis/rest/info?f=json";
      const tokenServiceUrl = "https://gis.example.test/portal/sharing/rest/generateToken";
      let tokenPostCount = 0;

      const infoResponse = {
        authInfo: {
          isTokenBasedSecurity: true,
          tokenServicesUrl: tokenServiceUrl,
        },
      };
      fetchMock.restore();
      fetchMock.get(serviceInfoUrl, infoResponse);
      fetchMock.get("https://gis.example.test/arcgis/rest/info?f=pjson", infoResponse);
      fetchMock.get("https://gis.example.test/portal/sharing/rest/oauth2/authorize", 404);
      fetchMock.get("https://gis.example.test/arcgis/sharing/rest/oauth2/authorize", 404);
      fetchMock.post(tokenServiceUrl, (_url, opts) => {
        tokenPostCount++;
        const rawBody = typeof opts?.body === "string" ? opts.body : "";
        const params = new URLSearchParams(rawBody);
        const username = params.get("username") ?? "";
        const password = params.get("password") ?? "";
        const issuedToken = expectedCredentials[`${username}:${password}`];
        if (issuedToken !== undefined) {
          return {
            token: issuedToken,
            expires: Date.now() + 60 * 60 * 1000,
            ssl: true,
          };
        }
        return {
          error: {
            code: 400,
            message: "Invalid username or password.",
          },
        };
      });

      return {
        mapLayerUrl: new URL("https://gis.example.test/arcgis/rest/services/Protected/MapServer"),
        freshMapLayerUrl: new URL("https://gis.example.test/arcgis/rest/services/OtherProtected/MapServer"),
        getTokenPostCount: () => tokenPostCount,
      };
    };

    const buildOAuthCallbackLocation = (token: string, endpointOrigin: string, userName = "alice", expiresInSeconds = 3600): Location => {
      const state = JSON.stringify({ endpointOrigin, customData: { source: "test" } });
      const hash = `#access_token=${encodeURIComponent(token)}&expires_in=${expiresInSeconds}&username=${encodeURIComponent(userName)}&ssl=true&persist=false&state=${encodeURIComponent(state)}`;
      return { hash } as unknown as Location;
    };

    it("isolates legacy username/password tokens across ArcGisAccessClient instances and rejects wrong passwords", async () => {
      const { mapLayerUrl, freshMapLayerUrl, getTokenPostCount } = mockLegacyTokenService({
        "alice:correct-alice-password": "ALICE_VALID_PRIVATE_MAP_TOKEN",
      });

      const aliceClient = new ArcGisAccessClient();
      const bobClient = new ArcGisAccessClient();
      try {
        (globalThis as any).location = { origin: "https://app.example.test" };
        const aliceToken1 = await aliceClient.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-alice-password",
        });
        expect(aliceToken1?.token).to.equal("ALICE_VALID_PRIVATE_MAP_TOKEN");
        expect(getTokenPostCount()).to.equal(1);

        // Repeat with the same client and matching password hits cache without an extra POST
        const aliceToken2 = await aliceClient.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-alice-password",
        });
        expect(aliceToken2?.token).to.equal("ALICE_VALID_PRIVATE_MAP_TOKEN");
        expect(getTokenPostCount()).to.equal(1);

        // Verify raw password is never stored in the internal cache
        const serializedCache = JSON.stringify(Array.from(((aliceClient as any)._tokenManager._cache as Map<string, unknown>).entries()));
        expect(serializedCache).to.not.include("correct-alice-password");

        // Bob on a separate client instance supplying Alice's username with a wrong password must not receive Alice's token
        const bobAttempt = await bobClient.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "definitely-wrong-password",
        });
        expect(bobAttempt).to.be.undefined;
        expect(getTokenPostCount()).to.equal(2);

        // Fresh URL with wrong password also returns undefined
        const freshUrlAttempt = await bobClient.getAccessToken({
          mapLayerUrl: freshMapLayerUrl,
          userName: "alice",
          password: "definitely-wrong-password",
        });
        expect(freshUrlAttempt).to.be.undefined;
        expect(getTokenPostCount()).to.equal(3);
      } finally {
        aliceClient.unInitialize();
        bobClient.unInitialize();
        delete (globalThis as any).location;
      }
    });

    it("handles correct->wrong, wrong->correct, password rotation, invalidation, and expiry threshold on a client", async () => {
      const { mapLayerUrl, getTokenPostCount } = mockLegacyTokenService({
        "alice:correct-password-1": "ALICE_TOKEN_V1",
        "alice:correct-password-2": "ALICE_TOKEN_V2",
      });

      const client = new ArcGisAccessClient();
      try {
        (globalThis as any).location = { origin: "https://app.example.test" };
        // wrong -> correct transition
        const wrongFirst = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "wrong-password",
        });
        expect(wrongFirst).to.be.undefined;
        expect(getTokenPostCount()).to.equal(1);

        const validFirst = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-password-1",
        });
        expect(validFirst?.token).to.equal("ALICE_TOKEN_V1");
        expect(getTokenPostCount()).to.equal(2);

        // correct -> wrong transition invalidates cached entry and returns undefined
        const wrongAfterValid = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "wrong-password",
        });
        expect(wrongAfterValid).to.be.undefined;
        expect(getTokenPostCount()).to.equal(3);

        // password rotation (password-1 -> password-2)
        const reauthV1 = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-password-1",
        });
        expect(reauthV1?.token).to.equal("ALICE_TOKEN_V1");
        expect(getTokenPostCount()).to.equal(4);

        const rotatedV2 = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-password-2",
        });
        expect(rotatedV2?.token).to.equal("ALICE_TOKEN_V2");
        expect(getTokenPostCount()).to.equal(5);

        // Explicit invalidation forces re-authentication
        expect(client.invalidateToken(rotatedV2!)).to.be.true;
        const afterInvalidationWrong = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "wrong-password",
        });
        expect(afterInvalidationWrong).to.be.undefined;
        expect(getTokenPostCount()).to.equal(6);

        // Expiry threshold (< 5 minutes remaining) forces refresh
        const refreshedV2 = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-password-2",
        });
        expect(refreshedV2?.token).to.equal("ALICE_TOKEN_V2");
        expect(getTokenPostCount()).to.equal(7);

        const cacheMap = (client as any)._tokenManager._cache as Map<string, { token: { expires: number } }>;
        for (const entry of cacheMap.values()) {
          entry.token.expires = Date.now() + 60 * 1000; // 1 minute remaining (< 5 min threshold)
        }
        const afterNearExpiry = await client.getAccessToken({
          mapLayerUrl,
          userName: "alice",
          password: "correct-password-2",
        });
        expect(afterNearExpiry?.token).to.equal("ALICE_TOKEN_V2");
        expect(getTokenPostCount()).to.equal(8);
      } finally {
        client.unInitialize();
        delete (globalThis as any).location;
      }
    });

    it("keeps OAuth2 tokens strictly per-instance in memory by default and clears them on unInitialize", async () => {
      const sessionStorage = createMemoryStorage();
      const localStorage = createMemoryStorage();
      // Pre-seed legacy unpartitioned key to verify new clients never inherit it
      sessionStorage.setItem("arcGisOAuth", JSON.stringify({
        "https://www.arcgis.com": {
          token: "LEGACY_UNSCOPED_TOKEN",
          expiresAt: Date.now() + 3600 * 1000,
          ssl: true,
          userName: "legacy",
        },
      }));

      const mapLayerUrl = new URL("https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer");
      const aliceClient = new ArcGisAccessClient();
      const bobClient = new ArcGisAccessClient();
      try {
        (globalThis as any).window = { sessionStorage, localStorage };

        aliceClient.initialize({
          redirectUri: "https://test.com/oauth-redirect",
          clientIds: { arcgisOnlineClientId: "app_online_client" },
        });

        // Legacy unpartitioned storage entry is purged on initialize and never inherited
        expect(sessionStorage.getItem("arcGisOAuth")).to.be.null;
        expect(await aliceClient.getAccessToken({ mapLayerUrl })).to.be.undefined;

        // Complete OAuth callback for Alice
        const aliceCallback = (globalThis as any).arcGisOAuth2Callback as (loc?: Location) => void;
        expect(aliceCallback).to.be.a("function");
        aliceCallback(buildOAuthCallbackLocation("ALICE_VALID_OAUTH_MAP_TOKEN", "https://www.arcgis.com", "alice"));

        const aliceOAuth = await aliceClient.getAccessToken({ mapLayerUrl });
        expect(aliceOAuth?.token).to.equal("ALICE_VALID_OAUTH_MAP_TOKEN");

        // Default mode does not persist Alice's OAuth token to sessionStorage or localStorage
        expect(sessionStorage.store.size).to.equal(0);
        expect(localStorage.store.size).to.equal(0);

        // Even before aliceClient.unInitialize(), a new Bob client does not inherit Alice's token
        bobClient.initialize({
          redirectUri: "https://test.com/oauth-redirect",
          clientIds: { arcgisOnlineClientId: "app_online_client" },
        });
        expect(await bobClient.getAccessToken({ mapLayerUrl })).to.be.undefined;

        // Calling unInitialize on Alice clears her tokens, legacy storage, and ignores stale callback invocations
        sessionStorage.setItem("arcGisOAuth", "{\"https://www.arcgis.com\":{\"token\":\"STALE\"}}");
        aliceClient.unInitialize();
        expect(await aliceClient.getAccessToken({ mapLayerUrl })).to.be.undefined;
        expect(sessionStorage.getItem("arcGisOAuth")).to.be.null;

        aliceCallback(buildOAuthCallbackLocation("LATE_STALE_CALLBACK_TOKEN", "https://www.arcgis.com", "alice"));
        expect(await aliceClient.getAccessToken({ mapLayerUrl })).to.be.undefined;
        expect(await bobClient.getAccessToken({ mapLayerUrl })).to.be.undefined;
      } finally {
        aliceClient.unInitialize();
        bobClient.unInitialize();
        delete (globalThis as any).window;
        delete (globalThis as any).arcGisOAuth2Callback;
      }
    });

    it("supports opt-in sessionId storage reload, isolates A->B and B->A account switches, and clears on sign-out", async () => {
      const sessionStorage = createMemoryStorage();
      const localStorage = createMemoryStorage();
      const mapLayerUrl = new URL("https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/Sample/MapServer");

      const aliceClient = new ArcGisAccessClient();
      const aliceReloadedClient = new ArcGisAccessClient();
      const bobClient = new ArcGisAccessClient();
      const aliceAfterSignOutClient = new ArcGisAccessClient();

      try {
        (globalThis as any).window = { sessionStorage, localStorage };

        aliceClient.initialize({
          redirectUri: "https://test.com/oauth-redirect",
          sessionId: "account-alice",
          clientIds: { arcgisOnlineClientId: "app_online_client" },
        });
        (globalThis as any).arcGisOAuth2Callback(buildOAuthCallbackLocation("ALICE_SESSION_OAUTH_TOKEN", "https://www.arcgis.com", "alice"));
        expect((await aliceClient.getAccessToken({ mapLayerUrl }))?.token).to.equal("ALICE_SESSION_OAUTH_TOKEN");
        expect(sessionStorage.getItem("arcGisOAuth:account-alice")).to.include("ALICE_SESSION_OAUTH_TOKEN");

        // Simulated tab reload for the same user session reloads Alice's unexpired token
        aliceReloadedClient.initialize({
          redirectUri: "https://test.com/oauth-redirect",
          sessionId: "account-alice",
          clientIds: { arcgisOnlineClientId: "app_online_client" },
        });
        expect((await aliceReloadedClient.getAccessToken({ mapLayerUrl }))?.token).to.equal("ALICE_SESSION_OAUTH_TOKEN");

        // Account switch A -> B does not expose Alice's token to Bob
        bobClient.initialize({
          redirectUri: "https://test.com/oauth-redirect",
          sessionId: "account-bob",
          clientIds: { arcgisOnlineClientId: "app_online_client" },
        });
        expect(await bobClient.getAccessToken({ mapLayerUrl })).to.be.undefined;

        // Bob completes his own OAuth login; B -> A remains strictly partitioned
        (globalThis as any).arcGisOAuth2Callback(buildOAuthCallbackLocation("BOB_SESSION_OAUTH_TOKEN", "https://www.arcgis.com", "bob"));
        expect((await bobClient.getAccessToken({ mapLayerUrl }))?.token).to.equal("BOB_SESSION_OAUTH_TOKEN");
        expect((await aliceReloadedClient.getAccessToken({ mapLayerUrl }))?.token).to.equal("ALICE_SESSION_OAUTH_TOKEN");

        // Sign-out without process restart clears Alice's memory and sessionStorage without affecting Bob
        aliceReloadedClient.unInitialize();
        expect(sessionStorage.getItem("arcGisOAuth:account-alice")).to.be.null;
        expect((await bobClient.getAccessToken({ mapLayerUrl }))?.token).to.equal("BOB_SESSION_OAUTH_TOKEN");

        aliceAfterSignOutClient.initialize({
          redirectUri: "https://test.com/oauth-redirect",
          sessionId: "account-alice",
          clientIds: { arcgisOnlineClientId: "app_online_client" },
        });
        expect(await aliceAfterSignOutClient.getAccessToken({ mapLayerUrl })).to.be.undefined;
      } finally {
        aliceClient.unInitialize();
        aliceReloadedClient.unInitialize();
        bobClient.unInitialize();
        aliceAfterSignOutClient.unInitialize();
        delete (globalThis as any).window;
        delete (globalThis as any).arcGisOAuth2Callback;
      }
    });
  });

});
