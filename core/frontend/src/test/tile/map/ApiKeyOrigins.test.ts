/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Logger } from "@itwin/core-bentley";
import { EmptyLocalization, ImageMapLayerSettings } from "@itwin/core-common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { MapLayerImageryProvider, MapLayerImageryProviderStatus } from "../../../tile/internal";

const secret = "SECRET";
const proxyOrigin = "https://proxy.example.com";
const bingQuery = "/REST/v1/Imagery/Metadata/Aerial?o=json&key={bingKey}";
const bingMetadata = {
  resourceSets: [{
    resources: [{
      zoomMax: 19, imageHeight: 256, imageWidth: 256, imageUrlSubdomains: ["t0"], imageryProviders: [],
      imageUrl: "http://ecn.{subdomain}.tiles.virtualearth.net/tiles/a{quadkey}.jpeg",
    }],
  }],
};

describe("API key origin restrictions", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let logError: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await IModelApp.startup({
      localization: new EmptyLocalization(),
      mapLayerOptions: {
        /* eslint-disable @typescript-eslint/naming-convention, @typescript-eslint/no-deprecated */
        MapboxImagery: { key: "access_token", value: secret },
        BingMaps: { key: "key", value: secret },
        /* eslint-enable @typescript-eslint/naming-convention, @typescript-eslint/no-deprecated */
      },
    });
    fetchMock = vi.fn(async (url: string) => url.includes("Metadata") ? Response.json(bingMetadata) : new Response(null));
    vi.stubGlobal("fetch", fetchMock);
    logError = vi.spyOn(Logger, "logError");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await IModelApp.shutdown();
  });

  function createProvider(formatId: string, url: string): MapLayerImageryProvider {
    const provider = IModelApp.mapLayerFormatRegistry.createImageryProvider(ImageMapLayerSettings.fromJSON({ formatId, url, name: "Test" }));
    expect(provider).toBeDefined();
    return provider!;
  }

  function expectBlocked(provider: MapLayerImageryProvider, blockedOrigin: string) {
    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.status).toEqual(MapLayerImageryProviderStatus.UntrustedOrigin);
    expect(provider.blockedOrigins).toEqual([blockedOrigin]);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logError.mock.calls)).not.toContain(secret);
  }

  describe("Mapbox", () => {
    const path = "/styles/v1/mapbox/satellite-v9/tiles/";

    it("sends the key to the official origin", async () => {
      await createProvider("MapboxImagery", `https://api.mapbox.com${path}`).loadTile(1, 2, 3);
      expect(fetchMock.mock.lastCall?.[0]).toEqual(`https://api.mapbox.com${path}256/3/2/1?access_token=${secret}`);
      expect(fetchMock.mock.lastCall?.[1].redirect).toBeUndefined();
    });

    it.each([
      "https://evil.example.com",
      "https://api.mapbox.com.evil.example.com",
      "https://api.mapbox.com@evil.example.com",
      "https://api.mapbox.com:8443",
      "http://api.mapbox.com",
    ])("sends no request to %s", async (host) => {
      const provider = createProvider("MapboxImagery", `${host}${path}`);
      await provider.loadTile(1, 2, 3);
      await provider.loadTile(2, 2, 3);
      expectBlocked(provider, new URL(host).origin);
    });

    it("checks the host of the final URL, not of the settings URL", async () => {
      // Without a trailing slash, appending the tile size to the settings URL changes its port.
      await createProvider("MapboxImagery", "https://api.mapbox.com:").loadTile(1, 2, 3);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sends the key to a proxy trusted by the application, without following redirects", async () => {
      const provider = createProvider("MapboxImagery", `${proxyOrigin}${path}`);
      await provider.loadTile(1, 2, 3);
      expectBlocked(provider, proxyOrigin);

      IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = [proxyOrigin];
      provider.resetStatus();
      await provider.loadTile(1, 2, 3);
      expect(fetchMock.mock.lastCall?.[0]).toContain(`access_token=${secret}`);
      expect(fetchMock.mock.lastCall?.[1].redirect).toEqual("error");
      expect(provider.status).toEqual(MapLayerImageryProviderStatus.Valid);
    });

    it("does not restrict requests that carry no key", async () => {
      IModelApp.mapLayerFormatRegistry.configOptions.MapboxImagery = { key: "access_token", value: "" };
      await createProvider("MapboxImagery", `${proxyOrigin}${path}`).loadTile(1, 2, 3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("Bing Maps", () => {
    it("sends the key to the official origin", async () => {
      await createProvider("BingMaps", `https://dev.virtualearth.net${bingQuery}`).initialize();
      expect(fetchMock.mock.calls[0][0]).toContain(`https://dev.virtualearth.net/REST/v1/Imagery/Metadata/Aerial?o=json&key=${secret}`);
      expect(fetchMock.mock.calls[0][1].redirect).toBeUndefined();
    });

    it.each([
      "https://evil.example.com",
      "https://dev.virtualearth.net.evil.example.com",
      "http://dev.virtualearth.net",
    ])("sends no request to %s", async (host) => {
      const provider = createProvider("BingMaps", `${host}${bingQuery}`);
      await expect(provider.initialize()).rejects.toThrow("Bing Maps key may not be sent");
      expectBlocked(provider, host);
    });

    it("does not reveal a key substituted into the host name", async () => {
      const provider = createProvider("BingMaps", "https://{bingKey}.evil.example.com/");
      await expect(provider.initialize()).rejects.toThrow("Bing Maps key may not be sent");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(JSON.stringify([logError.mock.calls, provider.blockedOrigins])).not.toContain(secret);
    });

    it("sends the key to a proxy trusted by the application, without following redirects", async () => {
      IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = [proxyOrigin];
      await createProvider("BingMaps", `${proxyOrigin}${bingQuery}`).initialize();
      expect(fetchMock.mock.calls[0][0]).toContain(`key=${secret}`);
      expect(fetchMock.mock.calls[0][1].redirect).toEqual("error");
    });

    it("does not restrict URLs without a key placeholder", async () => {
      await createProvider("BingMaps", `${proxyOrigin}/REST/v1/Imagery/Metadata/Aerial`).initialize();
      expect(fetchMock.mock.calls[0][0]).toEqual(`${proxyOrigin}/REST/v1/Imagery/Metadata/Aerial`);
    });
  });
});
