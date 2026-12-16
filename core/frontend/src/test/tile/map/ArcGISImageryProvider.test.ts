/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

/* eslint-disable @typescript-eslint/no-deprecated -- unsavedQueryParams must keep working until it is removed. */
import { EmptyLocalization, ImageMapLayerSettings } from "@itwin/core-common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { ArcGisErrorCode, ArcGISImageryProvider, ArcGisUtilities, MapLayerAccessClient, MapLayerImageryProviderStatus } from "../../../tile/internal";
import { indexedArrayFromUrlParams } from "./MapLayerTestUtilities";
import { headersIncludeAuthMethod } from "../../../request/utils";

const sampleSource = { formatId: "ArcGIS", url: "https://sub.service.com/service", name: "Test" };

class TestArcGISProvider extends  ArcGISImageryProvider {
  public override async  constructUrl(_row: number, _column: number, _zoomLevel: number): Promise<string> {
    return "";
  }

  public override async fetch(url: URL, options?: RequestInit): Promise<Response> {
    return super.fetch(url, options);
  }

  public useAccessClient(accessClient: MapLayerAccessClient): void {
    this._accessClient = accessClient;
    this._accessTokenRequired = true;
  }
}

describe("ArcGISImageryProvider", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
  });

  it("retries a legacy-token request with a fresh token on the complete request URL", async () => {
    const settings = ImageMapLayerSettings.fromJSON(sampleSource);
    settings.setCredentials("user", "pwd");
    settings.queryParams = { custom: "1" };
    const provider = new TestArcGISProvider(settings, true);

    const tokens = ["expired-token", "fresh-token"];
    const invalidateToken = vi.fn();
    provider.useAccessClient({
      getAccessToken: async () => ({ token: tokens.shift() ?? "unexpected" }),
      invalidateToken,
    });

    const jsonResponse = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const fetchStub = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ error: { code: ArcGisErrorCode.InvalidToken } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    await provider.fetch(new URL(`${settings.url}?f=json`), { method: "GET" });

    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(invalidateToken).toHaveBeenCalledWith({ token: "expired-token" });
    const retried = new URL(fetchStub.mock.calls[1][0] as string);
    expect(retried.searchParams.getAll("token")).toEqual(["fresh-token"]);
    expect(retried.searchParams.get("custom")).toEqual("1");
    expect(retried.searchParams.get("f")).toEqual("json");
    expect(provider.status).toEqual(MapLayerImageryProviderStatus.Valid);
  });

  it("should inject custom parameters before fetch call", async () => {
    const settings = ImageMapLayerSettings.fromJSON({...sampleSource, subLayers: [{name:"layer1", id: "1", visible:false}, {name:"layer2", id: "2", visible:true}, {name:"layer3", id: "3", visible:true}]});
    if (!settings)
      expect.fail("Could not create settings");

    const provider = new TestArcGISProvider(settings, true);

    const fetchStub = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());;

    const testUrl = `${settings.url}?testParam=test`;
    await provider.fetch(new URL(testUrl), { method: "GET" });
    expect(fetchStub).toHaveBeenCalled();

    let urlObj = fetchStub.mock.calls[0][0];
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    expect(urlObj.toString()).toEqual(testUrl);

    const unsaved = new URLSearchParams([
      ["key1_1", "value1_1"],
      ["key1_2", "value1_2"],
      ["testParam", "BAD"],
    ]);
    const saved = new URLSearchParams([
      ["key2_1", "value2_1"],
      ["key2_2", "value2_2"],
    ]);
    settings.unsavedQueryParams = indexedArrayFromUrlParams(unsaved);
    settings.queryParams = indexedArrayFromUrlParams(saved);

    unsaved.delete("testParam");    // check that test'
    await provider.fetch(new URL(testUrl), { method: "GET" });
    expect(fetchStub).toHaveBeenCalledTimes(2);
    urlObj = fetchStub.mock.calls[1][0];
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    expect(urlObj.toString()).toEqual(`${testUrl}&${saved.toString()}&${unsaved.toString()}`);
  });

  it("should not inject custom parameters into a request to another origin unless it is trusted", async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    try {
      const settings = ImageMapLayerSettings.fromJSON(sampleSource);
      settings.unsavedQueryParams = { unsavedKey: "unsavedValue" };
      settings.queryParams = { savedKey: "savedValue" };
      const provider = new TestArcGISProvider(settings, true);
      const fetchStub = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response());
      const requestedUrl = (index: number) => new URL(fetchStub.mock.calls[index][0] as string);

      const otherOriginUrl = "https://other.example.net/arcgis/rest/services/Sample/MapServer?testParam=test";
      await provider.fetch(new URL(otherOriginUrl), { method: "GET" });
      expect(requestedUrl(0).toString()).toEqual(otherOriginUrl);

      IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = ["https://other.example.net"];
      await provider.fetch(new URL(otherOriginUrl), { method: "GET" });
      expect(requestedUrl(1).searchParams.get("savedKey")).toEqual("savedValue");
      expect(requestedUrl(1).searchParams.get("unsavedKey")).toEqual("unsavedValue");
    } finally {
      await IModelApp.shutdown();
    }
  });

  it("headersIncludeAuthMethod", async () => {
    const headers1 = new Headers([["WWW-authenticate", "ntlm"]]);
    expect(headersIncludeAuthMethod(headers1, ["ntlm", "negotiate"])).toBe(true);
    const headers2 = new Headers([["www-authenticate", "ntlm"]]);
    expect(headersIncludeAuthMethod(headers2, ["ntlm", "negotiate"])).toBe(true);
  });

  describe("token destination-origin and redirect hardening", () => {
    beforeEach(async () => {
      await IModelApp.startup({ localization: new EmptyLocalization() });
    });

    afterEach(async () => {
      await IModelApp.shutdown();
    });

    it("appendSecurityToken refuses cross-origin and opaque targets unless explicitly trusted", async () => {
      const getAccessToken = vi.fn(async () => ({ token: "secret-oauth-token" }));
      const accessClient: MapLayerAccessClient = { getAccessToken };
      const mapLayerUrl = new URL("https://services.arcgis.com/org/arcgis/rest/services/Parcels/MapServer");

      const crossOriginTarget = new URL("https://attacker.example/arcgis/rest/services/Parcels/MapServer?f=json");
      const crossResult = await ArcGisUtilities.appendSecurityToken(crossOriginTarget, accessClient, { mapLayerUrl });
      expect(crossResult).toBeUndefined();
      expect(crossOriginTarget.searchParams.has("token")).toBe(false);
      expect(getAccessToken).not.toHaveBeenCalled();

      const opaqueTarget = new URL("data:text/plain,hello");
      const opaqueResult = await ArcGisUtilities.appendSecurityToken(opaqueTarget, accessClient, { mapLayerUrl });
      expect(opaqueResult).toBeUndefined();
      expect(getAccessToken).not.toHaveBeenCalled();

      const sameOriginTarget = new URL("https://services.arcgis.com/org/arcgis/rest/services/Parcels/MapServer/tile/0/0/0");
      const sameResult = await ArcGisUtilities.appendSecurityToken(sameOriginTarget, accessClient, { mapLayerUrl });
      expect(sameResult).toEqual({ token: "secret-oauth-token" });
      expect(sameOriginTarget.searchParams.get("token")).toEqual("secret-oauth-token");

      IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = ["https://cdn.corp.example"];
      const trustedCrossTarget = new URL("https://cdn.corp.example/arcgis/rest/services/Parcels/MapServer/tile/0/0/0");
      const trustedResult = await ArcGisUtilities.appendSecurityToken(trustedCrossTarget, accessClient, { mapLayerUrl });
      expect(trustedResult).toEqual({ token: "secret-oauth-token" });
      expect(trustedCrossTarget.searchParams.get("token")).toEqual("secret-oauth-token");
    });

    it("withholds access-client token from cross-origin fetch, preserves valid token, and reports UntrustedOrigin on 499", async () => {
      const settings = ImageMapLayerSettings.fromJSON(sampleSource);
      const provider = new TestArcGISProvider(settings, true);
      const invalidateToken = vi.fn();
      provider.useAccessClient({
        getAccessToken: async () => ({ token: "live-token" }),
        invalidateToken,
      });

      const jsonResponse = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      const fetchStub = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(jsonResponse({ ok: true }))
        .mockResolvedValueOnce(jsonResponse({ error: { code: ArcGisErrorCode.TokenRequired } }));

      // First request to layer's own origin populates _lastAccessToken.
      await provider.fetch(new URL(`${settings.url}/tile/0/0/0`), { method: "GET" });
      expect(new URL(fetchStub.mock.calls[0][0] as string).searchParams.get("token")).toEqual("live-token");

      // Cross-origin request must not receive ?token=..., must not invalidate _lastAccessToken, and reports UntrustedOrigin.
      await provider.fetch(new URL("https://foreign.example.net/tile/0/0/0"), { method: "GET" });
      expect(new URL(fetchStub.mock.calls[1][0] as string).searchParams.has("token")).toBe(false);
      expect(invalidateToken).not.toHaveBeenCalled();
      expect(provider.status).toEqual(MapLayerImageryProviderStatus.UntrustedOrigin);
      expect(provider.blockedOrigins).toEqual(["https://foreign.example.net"]);
    });

    it("returns a cross-origin HTML response as is when the token was withheld", async () => {
      const settings = ImageMapLayerSettings.fromJSON(sampleSource);
      const provider = new TestArcGISProvider(settings, true);
      provider.useAccessClient({ getAccessToken: async () => ({ token: "live-token" }) });

      const fetchStub = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }))
        .mockResolvedValueOnce(new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } }));

      await provider.fetch(new URL(`${settings.url}/tile/0/0/0`), { method: "GET" });
      const response = await provider.fetch(new URL("https://foreign.example.net/tile/0/0/0"), { method: "GET" });

      // No fallback request to the layer's root service, and no token sent anywhere after the first request.
      expect(fetchStub).toHaveBeenCalledTimes(2);
      expect(new URL(fetchStub.mock.calls[1][0] as string).searchParams.has("token")).toBe(false);
      expect(response.status).toEqual(404);
      expect(await response.text()).toEqual("<html>Not found</html>");
    });

    it("applies redirect: error to token-bearing provider and getServiceJson requests when restrictCredentialsToTrustedOrigins is enabled", async () => {
      IModelApp.mapLayerFormatRegistry.restrictCredentialsToTrustedOrigins = true;
      IModelApp.mapLayerFormatRegistry.setAccessClient("ArcGIS", {
        getAccessToken: async () => ({ token: "scoped-token" }),
      });

      const settings = ImageMapLayerSettings.fromJSON(sampleSource);
      const provider = new TestArcGISProvider(settings, true);
      provider.useAccessClient({
        getAccessToken: async () => ({ token: "scoped-token" }),
      });

      const jsonResponse = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      const fetchStub = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(jsonResponse({ ok: true }))
        .mockResolvedValueOnce(jsonResponse({ error: { code: ArcGisErrorCode.TokenRequired } }))
        .mockResolvedValueOnce(jsonResponse({ currentVersion: 11 }));

      await provider.fetch(new URL(`${settings.url}/tile/0/0/0`), { method: "GET" });
      expect((fetchStub.mock.calls[0][1] as RequestInit).redirect).toEqual("error");

      await ArcGisUtilities.getServiceJson({ url: settings.url, formatId: "ArcGIS", ignoreCache: true });
      // Initial unauthenticated probe has no token -> redirect undefined; token retry has ?token=... -> redirect "error".
      expect((fetchStub.mock.calls[1][1] as RequestInit).redirect).toBeUndefined();
      expect((fetchStub.mock.calls[2][1] as RequestInit).redirect).toEqual("error");
    });
  });
});
