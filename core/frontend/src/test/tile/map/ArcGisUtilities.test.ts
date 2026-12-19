/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

/* eslint-disable @typescript-eslint/no-deprecated -- unsavedQueryParams must keep working until it is removed. */
import { EmptyLocalization, ImageMapLayerSettings } from "@itwin/core-common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { MapLayerAccessTokenParams, MapLayerImageryProviderStatus, MapLayerSource, MapLayerSourceStatus } from "../../../tile/internal";
import { ArcGisGetServiceJsonArgs, ArcGisUtilities } from "../../../internal/tile/map/ArcGisUtilities";
import { ArcGISMapLayerImageryProvider } from "../../../internal/tile/map/ImageryProviders/ArcGISMapLayerImageryProvider";
import { ArcGISMapLayerDataset } from "./ArcGISMapLayerDataset";
import { wsg84Lods256px, wsg84Lods512px } from "./Wgs84Lods";
import { indexedArrayFromUrlParams } from "./MapLayerTestUtilities";

function stubGetServiceJson(json: any) {
  return vi.spyOn(ArcGisUtilities, "getServiceJson").mockImplementation(async function _(_args: ArcGisGetServiceJsonArgs) {
    return json;
  });
}

const getSampleSource = () => {
  return  MapLayerSource.fromJSON({
    name: "dummyFeatureLayer",
    url: "https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/ArcGIS/rest/services/PhillyRailLines/MapServer",
    formatId: "Arcgis"});
};

const unsaved = new URLSearchParams([["key1_1", "value1_1"], ["key1_2", "value1_2"], ["testParam", "BAD"]]);
const saved = new URLSearchParams([["key2_1", "value2_1"], ["key2_2", "value2_2"] ]);

const getSampleSourceWithQueryParams = () => {
  const source = getSampleSource();
  if (!source) {
    expect.fail();
  }

  source.unsavedQueryParams = indexedArrayFromUrlParams(unsaved);
  source.queryParams = indexedArrayFromUrlParams(saved);
  return source;
};

const getSampleSourceWithQueryParamsAndCreds = () => {
  const source = getSampleSourceWithQueryParams();
  source.userName = "username1";
  source.password = "password1";
  return source;
};

describe("ArcGisUtilities", () => {
  const tolerance = 0.1;

  afterEach(async () => {
    (ArcGisUtilities as any)._serviceCache.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (IModelApp.initialized)
      await IModelApp.shutdown();
  });

  it("should compute resolution and scale for LOD range", async () => {
    let scales = ArcGisUtilities.computeZoomLevelsScales(5,10);
    expect(scales.length).toEqual(6);
    expect(scales[0].zoom).toEqual(5);
    expect(scales[5].zoom).toEqual(10);

    // Test scales for 256px tiles
    scales = ArcGisUtilities.computeZoomLevelsScales();
    expect(scales.length).toEqual(wsg84Lods256px.length);
    for (let i=0 ; i < scales.length; i++) {
      expect(Math.abs(scales[i].resolution - wsg84Lods256px[i].resolution)).toBeLessThan(tolerance);
      expect(Math.abs(scales[i].scale - wsg84Lods256px[i].scale)).toBeLessThan(tolerance);
    }

    // Test scales for 512px tiles
    scales = ArcGisUtilities.computeZoomLevelsScales(0,20,0,512);
    expect(scales.length).toEqual(wsg84Lods512px.length);
    for (let i=0 ; i < scales.length; i++) {
      expect(Math.abs(scales[i].resolution - wsg84Lods512px[i].resolution)).toBeLessThan(tolerance);
      expect(Math.abs(scales[i].scale - wsg84Lods512px[i].scale)).toBeLessThan(tolerance);
    }

    // Make sure we can get zooms level one by one.
    for (let i=0 ; i < wsg84Lods256px.length; i++) {
      scales = ArcGisUtilities.computeZoomLevelsScales(i,i,0,256);
      expect(scales.length).toEqual(1);
      expect(Math.abs(scales[0].resolution - wsg84Lods256px[i].resolution)).toBeLessThan(tolerance);
      expect(Math.abs(scales[0].scale - wsg84Lods256px[i].scale)).toBeLessThan(tolerance);
    }

    // Test parameters validation
    expect(ArcGisUtilities.computeZoomLevelsScales(-1, 20, 0, 0, 256).length).toEqual(0);
    expect(ArcGisUtilities.computeZoomLevelsScales(0, -20, 0, 0, 256).length).toEqual(0);
    expect(ArcGisUtilities.computeZoomLevelsScales(4, 1, 0, 256).length).toEqual(0);
    expect(ArcGisUtilities.computeZoomLevelsScales(0, 20, 0, -256).length).toEqual(0);
    expect(ArcGisUtilities.computeZoomLevelsScales(0, 20, 0, 256, 0).length).toEqual(0);
  });

  it("should match minScale/maxScale to corresponding LOD", async () => {
    let lods = ArcGisUtilities.getZoomLevelsScales(22, 256);
    expect(lods.minLod).toBeUndefined();
    expect(lods.maxLod).toBeUndefined();

    // We want the largest zoom level having a scale value smaller than minimum scale value
    // MinScale: 600 000
    // Zoom 9 has scale of 1155583, and Zoom 10 has scale value of 577791, so it should be zoom 9
    lods = ArcGisUtilities.getZoomLevelsScales(22, 256, 600000, undefined);
    expect(lods.minLod).toEqual(10);
    expect(lods.maxLod).toBeUndefined();

    // We want the smallest zoom level having a scale value greater than maximum scale value
    // Max Scale: 5000
    // Zoom 16 has scale of 9027, and Zoom 17 has scale value of 4513, so it should be zoom 16
    lods = ArcGisUtilities.getZoomLevelsScales(22, 256, undefined, 5000);
    expect(lods.minLod).toBeUndefined();
    expect(lods.maxLod).toEqual(16);
  });

  it("should validate by invoking getServiceJson with proper parameters ", async () => {
    const source = getSampleSourceWithQueryParamsAndCreds();
    const fetchStub = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    await ArcGisUtilities.getServiceJson({ url: source.url, formatId: source.formatId, userName: source.userName, password: source.password, queryParams: source.collectQueryParams() });

    expect(fetchStub).toHaveBeenCalledOnce();
    const firstCall = fetchStub.mock.calls[0];
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    expect(firstCall[0].toString()).toEqual(`${source.url}?f=json&${saved.toString()}&${unsaved.toString()}`);
  });

  it("should fetch service json with proper URL", async () => {
    const stub = stubGetServiceJson({ content: ArcGISMapLayerDataset.UsaTopoMaps, accessTokenRequired: false });
    const source = getSampleSourceWithQueryParamsAndCreds();

    await ArcGisUtilities.validateSource({source, ignoreCache: true, capabilitiesFilter: []});

    expect(stub).toHaveBeenCalledOnce();
    const firstCall = stub.mock.calls[0];
    const args = firstCall[0];
    expect(args.url).toEqual(source.url);
    expect(args.formatId).toEqual(source.formatId);
    expect(args.userName).toEqual(source.userName);
    expect(args.password).toEqual(source.password);
    expect(args.queryParams).toEqual(source.collectQueryParams());
  });

  it("should validate proper source", async () => {
    stubGetServiceJson({ content: ArcGISMapLayerDataset.UsaTopoMaps, accessTokenRequired: false });
    const  result = ArcGisUtilities.validateSource({source: getSampleSource()!, capabilitiesFilter: []});
    expect((await result).status).toEqual(MapLayerSourceStatus.Valid);
  });

  it("validate should detect invalid coordinate system", async () => {
    stubGetServiceJson({ content: ArcGISMapLayerDataset.TilesOnlyDataset26918, accessTokenRequired: false });
    const  result = ArcGisUtilities.validateSource({source: getSampleSource()!, capabilitiesFilter: []});
    expect((await result).status).toEqual(MapLayerSourceStatus.InvalidCoordinateSystem);
  });

  it("should validate url", async () => {
    const mapServerUrl1 = "https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyCityLandmarks/MapServer";
    const mapServerUrl2 = "https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/test/arcgis/rest/services/PhillyCityLandmarks/MapServer";
    const mapServerUrl3 = "https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/restXYZ/services/PhillyCityLandmarks/MapServer";
    const featureServerUrl = "https://services7.arcgis.com/nZ2Vb4CUwdo9AIiQ/arcgis/rest/services/PhillyCityLandmarks/FeatureServer";
    let status = ArcGisUtilities.validateUrl(mapServerUrl1, "MapServer");
    expect(status).toEqual(MapLayerSourceStatus.Valid);

    status = ArcGisUtilities.validateUrl(mapServerUrl1, "Mapserver");
    expect(status).toEqual(MapLayerSourceStatus.Valid);

    status = ArcGisUtilities.validateUrl(mapServerUrl2, "mapserver");
    expect(status).toEqual(MapLayerSourceStatus.Valid);

    status = ArcGisUtilities.validateUrl(mapServerUrl1, "FeatureServer");
    expect(status).toEqual(MapLayerSourceStatus.IncompatibleFormat);

    status = ArcGisUtilities.validateUrl(mapServerUrl3, "MapServer");
    expect(status).toEqual(MapLayerSourceStatus.InvalidUrl);

    status = ArcGisUtilities.validateUrl(featureServerUrl, "FeatureServer");
    expect(status).toEqual(MapLayerSourceStatus.Valid);

    // Test trailing slash
    status = ArcGisUtilities.validateUrl(`${mapServerUrl1}/`, "MapServer");
    expect(status).toEqual(MapLayerSourceStatus.Valid);

    status = ArcGisUtilities.validateUrl(`${featureServerUrl}/`, "FeatureServer");
    expect(status).toEqual(MapLayerSourceStatus.Valid);
  });

  it("restricts getServiceJson queryParams to layerUrl origin or trustedCredentialsOrigins", async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    const layerUrl = "https://gis.corp.example.invalid/arcgis/rest/services/Root/MapServer";
    const untrustedTargetUrl = "https://evil.example.invalid/arcgis/rest/services/Sub/MapServer";
    const trustedTargetUrl = "https://cdn.corp.example.invalid/arcgis/rest/services/Sub/MapServer";
    const queryParams = { apikey: "secret-api-key", tenant: "acme" };

    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(reqUrl);
      return new Response(JSON.stringify({ capabilities: "Map" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }));

    // 1. Untrusted cross-origin target omits queryParams (even if restrictCredentialsToTrustedOrigins = false)
    IModelApp.mapLayerFormatRegistry.restrictCredentialsToTrustedOrigins = false;
    await ArcGisUtilities.getServiceJson({
      url: untrustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl,
      queryParams,
      ignoreCache: true,
    });
    expect(requestedUrls).toEqual([`${untrustedTargetUrl}?f=json`]);

    // 2. Non-HTTP(S) layerUrl omits queryParams
    requestedUrls.length = 0;
    await ArcGisUtilities.getServiceJson({
      url: untrustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl: "file:///tmp/layer.json",
      queryParams,
      ignoreCache: true,
    });
    expect(requestedUrls).toEqual([`${untrustedTargetUrl}?f=json`]);

    // 3. Trusted cross-origin target receives queryParams
    requestedUrls.length = 0;
    IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = ["https://cdn.corp.example.invalid"];
    await ArcGisUtilities.getServiceJson({
      url: trustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl,
      queryParams,
      ignoreCache: true,
    });
    expect(requestedUrls).toEqual([`${trustedTargetUrl}?f=json&apikey=secret-api-key&tenant=acme`]);
  });

  it("scopes token lookups to layerUrl and blocks untrusted cross-origin getServiceJson targets", async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    const layerUrl = "https://gis.corp.example.invalid/arcgis/rest/services/Root/MapServer";
    const untrustedTargetUrl = "https://evil.example.invalid/arcgis/rest/services/Sub/MapServer";
    const trustedTargetUrl = "https://federated.corp.example.invalid/arcgis/rest/services/Sub/MapServer";

    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      requestedUrls.push(reqUrl.toString());
      if (reqUrl.searchParams.get("token") === "layer-scoped-token") {
        return new Response(JSON.stringify({ capabilities: "Map" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { code: 499, message: "Token Required" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }));

    const getAccessToken = vi.fn(async (_params: MapLayerAccessTokenParams) => ({ token: "layer-scoped-token" }));
    IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", { getAccessToken });
    IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = ["https://federated.corp.example.invalid"];

    // 1. Untrusted target with requireToken: true neither requests nor forwards a token
    await ArcGisUtilities.getServiceJson({
      url: untrustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl,
      requireToken: true,
      ignoreCache: true,
    });
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(requestedUrls.some((u) => u.includes("token="))).toBe(false);

    // 2. Untrusted target returning 499 Token Required neither requests nor forwards a token on retry
    requestedUrls.length = 0;
    await ArcGisUtilities.getServiceJson({
      url: untrustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl,
      ignoreCache: true,
    });
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(requestedUrls.some((u) => u.includes("token="))).toBe(false);

    // 3. Trusted target with requireToken: true requests token using layerUrl and attaches it
    requestedUrls.length = 0;
    const trustedRequireToken = await ArcGisUtilities.getServiceJson({
      url: trustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl,
      requireToken: true,
      ignoreCache: true,
    });
    expect(trustedRequireToken?.errorCode).toBeUndefined();
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(getAccessToken.mock.calls[0]?.[0].mapLayerUrl.toString()).toEqual(layerUrl);
    expect(new URL(requestedUrls[0]).searchParams.get("token")).toEqual("layer-scoped-token");

    // 4. Trusted target returning 499 Token Required requests token using layerUrl on retry
    requestedUrls.length = 0;
    const trustedRetry = await ArcGisUtilities.getServiceJson({
      url: trustedTargetUrl,
      formatId: "ArcGIS",
      layerUrl,
      ignoreCache: true,
    });
    expect(trustedRetry?.errorCode).toBeUndefined();
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(getAccessToken.mock.calls[1]?.[0].mapLayerUrl.toString()).toEqual(layerUrl);
    expect(requestedUrls).toHaveLength(2);
    expect(new URL(requestedUrls[1]).searchParams.get("token")).toEqual("layer-scoped-token");
  });

  describe("service metadata cache isolation", () => {
    const jsonResponse = (body: unknown, status = 200, extraHeaders?: Record<string, string>) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...extraHeaders },
      });

    it("does not expose protected metadata across Alice->Bob, Bob->Alice, or signed-out transitions", async () => {
      await IModelApp.startup({ localization: new EmptyLocalization() });
      const protectedUrl = "https://gis.example.invalid/arcgis/rest/services/PrivateAssets/MapServer";
      let currentToken: string | undefined = "alice-token";
      let requestCount = 0;

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        requestCount++;
        const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const token = reqUrl.searchParams.get("token");
        if (token === "alice-token") {
          return jsonResponse({
            capabilities: "Map",
            serviceDescription: "ALICE_PRIVATE_LAYER_METADATA",
            layers: [{ id: 7, name: "Alice confidential assets" }],
          });
        }
        if (token === "bob-token") {
          return jsonResponse({
            capabilities: "Map",
            serviceDescription: "BOB_PRIVATE_LAYER_METADATA",
            layers: [{ id: 9, name: "Bob confidential assets" }],
          });
        }
        return jsonResponse({ error: { code: 499, message: "Token Required" } });
      }));

      IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", {
        getAccessToken: async () => currentToken ? { token: currentToken } : undefined,
      });

      // 1. Alice initializes provider (anonymous 499 + token retry = 2 requests)
      const aliceProvider = new ArcGISMapLayerImageryProvider(ImageMapLayerSettings.fromJSON({
        formatId: "ArcGIS",
        name: "PrivateLayer",
        url: protectedUrl,
      }));
      await aliceProvider.initialize();
      expect(requestCount).toEqual(2);
      expect(aliceProvider.status).toEqual(MapLayerImageryProviderStatus.Valid);
      expect(aliceProvider.serviceJson?.serviceDescription).toEqual("ALICE_PRIVATE_LAYER_METADATA");

      // 2. Alice -> Bob (Bob has no token, different query params): must NOT receive Alice's cached metadata
      currentToken = undefined;
      const bobSettings = ImageMapLayerSettings.fromJSON({
        formatId: "ArcGIS",
        name: "PrivateLayer",
        url: protectedUrl,
      });
      bobSettings.queryParams = { tenant: "bob" };
      const bobNoTokenProvider = new ArcGISMapLayerImageryProvider(bobSettings);
      await bobNoTokenProvider.initialize();
      expect(requestCount).toEqual(4);
      expect(bobNoTokenProvider.status).toEqual(MapLayerImageryProviderStatus.RequireAuth);
      expect(bobNoTokenProvider.serviceJson).toBeUndefined();

      // 3. Signed-out transition (no access client registered): must NOT receive cached metadata
      IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", undefined as any);
      const signedOutProvider = new ArcGISMapLayerImageryProvider(ImageMapLayerSettings.fromJSON({
        formatId: "ArcGIS",
        name: "PrivateLayer",
        url: protectedUrl,
      }));
      await signedOutProvider.initialize();
      expect(requestCount).toEqual(5);
      expect(signedOutProvider.status).toEqual(MapLayerImageryProviderStatus.RequireAuth);
      expect(signedOutProvider.serviceJson).toBeUndefined();

      // 4. Bob authenticates with bob-token, then Bob -> Alice switches back cleanly
      IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", {
        getAccessToken: async () => currentToken ? { token: currentToken } : undefined,
      });
      currentToken = "bob-token";
      const bobAuthProvider = new ArcGISMapLayerImageryProvider(ImageMapLayerSettings.fromJSON({
        formatId: "ArcGIS",
        name: "PrivateLayer",
        url: protectedUrl,
      }));
      await bobAuthProvider.initialize();
      expect(requestCount).toEqual(7);
      expect(bobAuthProvider.serviceJson?.serviceDescription).toEqual("BOB_PRIVATE_LAYER_METADATA");

      currentToken = "alice-token";
      const aliceAgainProvider = new ArcGISMapLayerImageryProvider(ImageMapLayerSettings.fromJSON({
        formatId: "ArcGIS",
        name: "PrivateLayer",
        url: protectedUrl,
      }));
      await aliceAgainProvider.initialize();
      expect(requestCount).toEqual(9);
      expect(aliceAgainProvider.serviceJson?.serviceDescription).toEqual("ALICE_PRIVATE_LAYER_METADATA");
    });

    it("bypasses cache reads and writes on requireToken, credentialed, and SSO-authenticated requests", async () => {
      await IModelApp.startup({ localization: new EmptyLocalization() });
      IModelApp.mapLayerFormatRegistry.restrictCredentialsToTrustedOrigins = false;
      const serviceUrl = "https://gis.example.invalid/arcgis/rest/services/Mixed/MapServer";
      let currentToken: string | undefined = "alice-token";
      let requireNtlm = false;
      let requestCount = 0;

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        requestCount++;
        const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (requireNtlm) {
          if (init?.credentials === "include")
            return jsonResponse({ serviceDescription: "SSO_PROTECTED_METADATA" });
          return new Response(null, { status: 401, headers: { "WWW-Authenticate": "NTLM" } });
        }
        const token = reqUrl.searchParams.get("token");
        if (token === "alice-token")
          return jsonResponse({ serviceDescription: "ALICE_REQUIRE_TOKEN_METADATA" });
        return jsonResponse({ error: { code: 499, message: "Token Required" } });
      }));

      IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", {
        getAccessToken: async () => currentToken ? { token: currentToken } : undefined,
      });

      // requireToken path must not populate the cache for later unauthenticated callers
      const aliceMeta = await ArcGisUtilities.getServiceJson({ url: serviceUrl, formatId: "ArcGIS", requireToken: true });
      expect(aliceMeta?.content?.serviceDescription).toEqual("ALICE_REQUIRE_TOKEN_METADATA");
      expect(requestCount).toEqual(1);

      currentToken = undefined;
      const unauthAfterRequireToken = await ArcGisUtilities.getServiceJson({ url: serviceUrl, formatId: "ArcGIS" });
      expect(unauthAfterRequireToken?.errorCode).toEqual(499);
      expect(unauthAfterRequireToken?.content?.serviceDescription).toBeUndefined();
      expect(requestCount).toEqual(3);

      // NTLM/SSO path must not populate the cache either
      requireNtlm = true;
      const ssoMeta = await ArcGisUtilities.getServiceJson({ url: serviceUrl, formatId: "ArcGIS" });
      expect(ssoMeta?.content?.serviceDescription).toEqual("SSO_PROTECTED_METADATA");
      expect(requestCount).toEqual(5);

      requireNtlm = false;
      const afterSso = await ArcGisUtilities.getServiceJson({ url: serviceUrl, formatId: "ArcGIS" });
      expect(afterSso?.errorCode).toEqual(499);
      expect(requestCount).toEqual(7);
    });

    it("caches proven-public metadata partitioned by query parameters and formatId", async () => {
      await IModelApp.startup({ localization: new EmptyLocalization() });
      const publicUrl = "https://gis.example.invalid/arcgis/rest/services/PublicCatalog/MapServer";
      let requestCount = 0;

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        requestCount++;
        const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        const tenant = reqUrl.searchParams.get("tenant") ?? "default";
        return jsonResponse({ capabilities: "Map", serviceDescription: `PUBLIC_${tenant}` });
      }));

      const firstA = await ArcGisUtilities.getServiceJson({ url: publicUrl, formatId: "ArcGIS", queryParams: { tenant: "alpha" } });
      const secondA = await ArcGisUtilities.getServiceJson({ url: publicUrl, formatId: "ArcGIS", queryParams: { tenant: "alpha" } });
      expect(firstA?.content?.serviceDescription).toEqual("PUBLIC_alpha");
      expect(secondA?.content?.serviceDescription).toEqual("PUBLIC_alpha");
      expect(requestCount).toEqual(1);

      // Different query parameter on the same base URL does not collide with alpha's cached entry
      const firstB = await ArcGisUtilities.getServiceJson({ url: publicUrl, formatId: "ArcGIS", queryParams: { tenant: "beta" } });
      expect(firstB?.content?.serviceDescription).toEqual("PUBLIC_beta");
      expect(requestCount).toEqual(2);

      // Different formatId does not share the cached entry either
      const featureA = await ArcGisUtilities.getServiceJson({ url: publicUrl, formatId: "ArcGISFeature", queryParams: { tenant: "alpha" } });
      expect(featureA?.content?.serviceDescription).toEqual("PUBLIC_alpha");
      expect(requestCount).toEqual(3);
    });

    it("does not cache same-origin requests that may carry ambient cookies and evicts stale entries on ignoreCache refresh", async () => {
      await IModelApp.startup({ localization: new EmptyLocalization() });
      const sameOriginServiceUrl = `${globalThis.location.origin}/arcgis/rest/services/CookieProtected/MapServer`;
      const toggleUrl = "https://gis.example.invalid/arcgis/rest/services/ToggledVisibility/MapServer";
      let activeCookieUser: string | undefined = "alice";
      let toggleRequiresAuth = false;
      let sameOriginCalls = 0;

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (reqUrl.origin === globalThis.location.origin) {
          sameOriginCalls++;
          if (activeCookieUser === "alice")
            return jsonResponse({ capabilities: "Map", serviceDescription: "ALICE_COOKIE_METADATA" });
          return jsonResponse({ error: { code: 499, message: "Token Required" } });
        }
        if (toggleRequiresAuth)
          return jsonResponse({ error: { code: 499, message: "Token Required" } });
        return jsonResponse({ capabilities: "Map", serviceDescription: "PUBLIC_INITIAL_METADATA" });
      }));

      // Same-origin requests may carry ambient browser cookies and must never populate _serviceCache
      const aliceCookieMeta = await ArcGisUtilities.getServiceJson({ url: sameOriginServiceUrl, formatId: "ArcGIS" });
      expect(aliceCookieMeta?.content?.serviceDescription).toEqual("ALICE_COOKIE_METADATA");
      expect(sameOriginCalls).toEqual(1);

      activeCookieUser = undefined;
      const afterCookieLogout = await ArcGisUtilities.getServiceJson({ url: sameOriginServiceUrl, formatId: "ArcGIS" });
      expect(afterCookieLogout?.errorCode).toEqual(499);
      expect(afterCookieLogout?.content?.serviceDescription).toBeUndefined();
      expect(sameOriginCalls).toEqual(2);

      // Proven-public cross-origin entry is evicted when an ignoreCache refresh discovers auth is now required
      const initialPublic = await ArcGisUtilities.getServiceJson({ url: toggleUrl, formatId: "ArcGIS" });
      expect(initialPublic?.content?.serviceDescription).toEqual("PUBLIC_INITIAL_METADATA");

      toggleRequiresAuth = true;
      const refreshedAuth = await ArcGisUtilities.getServiceJson({ url: toggleUrl, formatId: "ArcGIS", ignoreCache: true });
      expect(refreshedAuth?.errorCode).toEqual(499);

      const subsequentDefault = await ArcGisUtilities.getServiceJson({ url: toggleUrl, formatId: "ArcGIS" });
      expect(subsequentDefault?.errorCode).toEqual(499);
      expect(subsequentDefault?.content?.serviceDescription).toBeUndefined();
    });
  });
});
