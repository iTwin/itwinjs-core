/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmptyLocalization, ImageMapLayerSettings } from "@itwin/core-common";
import { CesiumAccessClient, CesiumAssetEndpoint } from "../../../CesiumAccessClient";
import { IModelApp } from "../../../IModelApp";
import { ScreenViewport } from "../../../Viewport";
import {
  CesiumIonImageryProvider,
  MapLayerAuthenticationFailedError,
  MapLayerFetchHandler,
  MapLayerImageryProviderStatus,
  MapLayerSourceStatus,
  Tile,
  TileRequest,
  TileUser,
} from "../../../tile/internal";

const mercatorXml = `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0" tilemapservice="http://tms.osgeo.org/1.0.0">
  <Title>Sentinel-2</Title>
  <SRS>EPSG:3857</SRS>
  <BoundingBox minx="-20037508.34" miny="-20037508.34" maxx="20037508.34" maxy="20037508.34"/>
  <Origin x="-20037508.34" y="-20037508.34"/>
  <TileFormat width="256" height="256" mime-type="image/jpeg" extension="jpg"/>
  <TileSets profile="mercator">
    <TileSet href="0" units-per-pixel="156543.03392804" order="0"/>
    <TileSet href="1" units-per-pixel="78271.51696402" order="1"/>
    <TileSet href="13" units-per-pixel="19.109257071294" order="13"/>
  </TileSets>
</TileMap>`;

const geodeticXml = `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0" tilemapservice="http://tms.osgeo.org/1.0.0">
  <Title>Global Geodetic</Title>
  <SRS>EPSG:4326</SRS>
  <BoundingBox minx="-180" miny="-90" maxx="180" maxy="90"/>
  <TileFormat width="256" height="256" mime-type="image/png" extension="png"/>
  <TileSets profile="geodetic">
    <TileSet href="1" order="1"/>
    <TileSet href="10" order="10"/>
  </TileSets>
</TileMap>`;

const customProfileXml = `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0">
  <SRS>EPSG:32618</SRS>
  <TileSets profile="none">
    <TileSet href="0" order="0"/>
  </TileSets>
</TileMap>`;

function makeMetadataXml(profile: string | undefined, srs: string | undefined, bbox: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0">
  ${srs ? `<SRS>${srs}</SRS>` : ""}
  <BoundingBox ${bbox}/>
  <TileSets${profile ? ` profile="${profile}"` : ""}>
    <TileSet href="0" order="0"/>
  </TileSets>
</TileMap>`;
}

function createSettings(url = "$CesiumIonAsset=3954:"): ImageMapLayerSettings {
  return ImageMapLayerSettings.fromJSON({
    formatId: "CesiumIonImagery",
    name: "Sentinel-2",
    url,
  });
}

function makeEndpoint(overrides?: Partial<CesiumAssetEndpoint>): CesiumAssetEndpoint {
  return {
    accessToken: "token-1",
    url: "https://assets.ion.cesium.com/3954/",
    type: "IMAGERY",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  };
}

function makePngResponse(): Response {
  return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
    status: 200,
    headers: { "content-type": "image/png" },
  });
}

describe("CesiumIonImageryProvider", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (IModelApp.initialized)
      await IModelApp.shutdown();
  });

  describe("initialize and constructUrl", () => {
    it("initializes mercator asset, bounds, and flips row to south-to-north y", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });

      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(mercatorXml, { status: 200 }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      expect(provider.useGeographicTilingScheme).toBe(false);
      expect(provider.minimumZoomLevel).toBe(0);
      expect(provider.maximumZoomLevel).toBe(13);
      expect(provider.tileSize).toBe(256);
      expect(provider.cartoRange).toBeDefined();
      expect(provider.cartoRange!.west).toBeCloseTo(-Math.PI, 4);
      expect(provider.cartoRange!.east).toBeCloseTo(Math.PI, 4);

      // Level 0: 1 tile in Y -> row 0 maps to y = 0.
      expect(await provider.constructUrl(0, 0, 0)).toBe("https://assets.ion.cesium.com/3954/0/0/0.jpg");
      // Level 2: 4 tiles in Y -> row 0 (north) maps to y = 3; row 3 (south) maps to y = 0.
      expect(await provider.constructUrl(0, 1, 2)).toBe("https://assets.ion.cesium.com/3954/2/1/3.jpg");
      expect(await provider.constructUrl(3, 1, 2)).toBe("https://assets.ion.cesium.com/3954/2/1/0.jpg");
    });

    it("initializes geodetic asset, degree bounds, and geographic tiling scheme", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint({ type: undefined })),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });

      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(geodeticXml, { status: 200 }));

      const provider = new CesiumIonImageryProvider(createSettings("$CesiumIonAsset=3954"));
      await provider.initialize();

      expect(provider.useGeographicTilingScheme).toBe(true);
      // GeographicTilingScheme has rootLevel = -1, so tile depth = quadId.level + 1.
      expect(provider.minimumZoomLevel).toBe(2);
      expect(provider.maximumZoomLevel).toBe(11);
      expect(provider.cartoRange).toBeDefined();
      expect(provider.cartoRange!.west).toBeCloseTo(-Math.PI, 6);
      expect(provider.cartoRange!.east).toBeCloseTo(Math.PI, 6);
      expect(provider.cartoRange!.south).toBeCloseTo(-Math.PI / 2, 6);
      expect(provider.cartoRange!.north).toBeCloseTo(Math.PI / 2, 6);
      // Level 1 geographic scheme: 2 Y tiles -> row 0 maps to y = 1, row 1 maps to y = 0.
      expect(await provider.constructUrl(0, 2, 1)).toBe("https://assets.ion.cesium.com/3954/1/2/1.png");
      expect(await provider.constructUrl(1, 2, 1)).toBe("https://assets.ion.cesium.com/3954/1/2/0.png");
    });

    it("honors metadata maximum zoom levels above 22", async () => {
      const highResXml = `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0">
  <SRS>EPSG:3857</SRS>
  <TileSets profile="mercator">
    <TileSet href="23" order="23"/>
    <TileSet href="25" order="25"/>
  </TileSets>
</TileMap>`;

      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(highResXml, { status: 200 }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      expect(provider.minimumZoomLevel).toBe(23);
      expect(provider.maximumZoomLevel).toBe(25);
    });

    describe("mercator bounding box units", () => {
      async function initWithXml(xml: string): Promise<CesiumIonImageryProvider> {
        const cesiumAccess: CesiumAccessClient = {
          getAssetEndpoint: vi.fn(async () => makeEndpoint()),
        };
        await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(xml, { status: 200 }));
        const provider = new CesiumIonImageryProvider(createSettings());
        await provider.initialize();
        return provider;
      }

      const toRad = (deg: number) => deg * Math.PI / 180;

      it("treats GDAL mercator profile bounding box as degrees", async () => {
        const provider = await initWithXml(makeMetadataXml("mercator", "EPSG:900913",
          `miny="33.77813507771944" minx="-117.99489134177065" maxy="33.88755137636971" maxx="-117.83164761068497"`));
        expect(provider.useGeographicTilingScheme).toBe(false);
        const r = provider.cartoRange!;
        expect(r.west).toBeCloseTo(toRad(-117.99489134177065), 9);
        expect(r.south).toBeCloseTo(toRad(33.77813507771944), 9);
        expect(r.east).toBeCloseTo(toRad(-117.83164761068497), 9);
        expect(r.north).toBeCloseTo(toRad(33.88755137636971), 9);
      });

      it.each(["global-mercator", undefined])("uses meters near the origin with profile %s", async (profile) => {
        const bounds = `minx="-100" miny="-50" maxx="100" maxy="50"`;
        const provider = await initWithXml(makeMetadataXml(profile, "EPSG:3857", bounds));
        expect(provider.cartoRange!.east).toBeCloseTo(toRad(0.000898315), 9);
        expect(provider.cartoRange!.north).toBeCloseTo(toRad(0.000449158), 9);
      });
    });

    it("rejects non-IMAGERY assets", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint({ type: "3DTILES" })),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });

      const provider = new CesiumIonImageryProvider(createSettings());
      await expect(provider.initialize()).rejects.toThrow(/3DTILES/);
    });

    it("refreshes endpoint and retries tilemapresource.xml on HTTP 401", async () => {
      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "stale-token", url: "https://cdn-a.example/3954/" }))
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "fresh-token", url: "https://cdn-b.example/3954/" }));
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      expect(getAssetEndpoint).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0][0]).toBe("https://cdn-a.example/3954/tilemapresource.xml");
      expect(fetchSpy.mock.calls[1][0]).toBe("https://cdn-b.example/3954/tilemapresource.xml");
      const retryHeaders = new Headers((fetchSpy.mock.calls[1][1] as RequestInit).headers);
      expect(retryHeaders.get("Authorization")).toBe("Bearer fresh-token");
    });
  });

  describe("token refresh and 401 retry", () => {
    it("proactively refreshes token once expiresAt has elapsed", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));

      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-1",
          expiresAt: new Date("2030-01-01T00:05:00.000Z"),
        }))
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-2",
          expiresAt: new Date("2030-01-01T01:00:00.000Z"),
        }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockImplementation(async () => makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      // Advance past the 5-minute expiry.
      vi.advanceTimersByTime(6 * 60 * 1000);

      const tile = await provider.loadTile(0, 0, 0);
      expect(tile).toBeDefined();
      expect(getAssetEndpoint).toHaveBeenCalledTimes(2);

      const tileCallInit = fetchSpy.mock.calls[1][1] as RequestInit;
      const headers = new Headers(tileCallInit.headers);
      expect(headers.get("Authorization")).toBe("Bearer token-2");
    });

    it("re-resolves endpoint on 401 after a proactive refresh succeeds", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));

      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-1",
          expiresAt: new Date("2030-01-01T00:05:00.000Z"),
        }))
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-2",
          expiresAt: new Date("2030-01-01T01:00:00.000Z"),
        }))
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-3",
          expiresAt: new Date("2030-01-01T02:00:00.000Z"),
        }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      vi.advanceTimersByTime(6 * 60 * 1000);

      const tile = await provider.loadTile(0, 0, 0);
      expect(tile).toBeDefined();
      expect(provider.status).toBe(MapLayerImageryProviderStatus.Valid);
      expect(getAssetEndpoint).toHaveBeenCalledTimes(3);

      const firstTileHeaders = new Headers((fetchSpy.mock.calls[1][1] as RequestInit).headers);
      const retryTileHeaders = new Headers((fetchSpy.mock.calls[2][1] as RequestInit).headers);
      expect(firstTileHeaders.get("Authorization")).toBe("Bearer token-2");
      expect(retryTileHeaders.get("Authorization")).toBe("Bearer token-3");
    });

    it("refreshes once and retries once on HTTP 401", async () => {
      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "expired-token" }))
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "fresh-token" }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      const tile = await provider.loadTile(0, 0, 0);
      expect(tile).toBeDefined();
      expect(getAssetEndpoint).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenCalledTimes(3);

      const retryHeaders = new Headers((fetchSpy.mock.calls[2][1] as RequestInit).headers);
      expect(retryHeaders.get("Authorization")).toBe("Bearer fresh-token");
    });

    it("does not retry more than once on persistent 401 and sets RequireAuth status", async () => {
      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-1" }))
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-2" }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValue(new Response("Unauthorized", { status: 401 }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      const tile = await provider.loadTile(0, 0, 0);
      expect(tile).toBeUndefined();
      expect(getAssetEndpoint).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenCalledTimes(3); // xml + initial tile + 1 retry
      expect(provider.status).toBe(MapLayerImageryProviderStatus.RequireAuth);
    });

    it("shares a single in-flight refresh across concurrent 401 responses", async () => {
      let resolveRefresh!: (endpoint: CesiumAssetEndpoint) => void;
      const refreshPromise = new Promise<CesiumAssetEndpoint>((resolve) => { resolveRefresh = resolve; });

      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "stale-token" }))
        .mockReturnValueOnce(refreshPromise);

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockImplementation(async (_input, init) => {
          const auth = new Headers(init?.headers).get("Authorization");
          if (auth === "Bearer fresh-token")
            return makePngResponse();
          return new Response("Unauthorized", { status: 401 });
        });

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      // Call makeRequest concurrently so both hit 401 at the same time before refresh completes.
      const req1 = provider.makeRequest("https://assets.ion.cesium.com/3954/0/0/0.jpg");
      const req2 = provider.makeRequest("https://assets.ion.cesium.com/3954/1/0/0.jpg");

      // Let both initial fetches resolve to 401 and enter refreshToken().
      await Promise.resolve();
      await Promise.resolve();
      resolveRefresh(makeEndpoint({ accessToken: "fresh-token" }));

      const [res1, res2] = await Promise.all([req1, req2]);
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(getAssetEndpoint).toHaveBeenCalledTimes(2); // 1 init + 1 shared refresh
    });

    it("rebuilds tile URL against rotated endpoint on expiry refresh and 401 retry", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));

      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-1",
          url: "https://cdn-1.example/3954/",
          expiresAt: new Date("2030-01-01T00:05:00.000Z"),
        }))
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-2",
          url: "https://cdn-2.example/v2/3954/",
          expiresAt: new Date("2030-01-01T01:00:00.000Z"),
        }))
        .mockResolvedValueOnce(makeEndpoint({
          accessToken: "token-3",
          url: "https://cdn-3.example/v3/3954/",
          expiresAt: new Date("2030-01-01T02:00:00.000Z"),
        }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(makePngResponse())
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      // Expiry refresh rotates host/path before the first tile send.
      vi.advanceTimersByTime(6 * 60 * 1000);
      expect(await provider.loadTile(0, 0, 0)).toBeDefined();
      expect(fetchSpy.mock.calls[1][0]).toBe("https://cdn-2.example/v2/3954/0/0/0.jpg");
      expect(new Headers((fetchSpy.mock.calls[1][1] as RequestInit).headers).get("Authorization")).toBe("Bearer token-2");

      // 401 retry rotates host/path again.
      expect(await provider.loadTile(0, 0, 0)).toBeDefined();
      expect(fetchSpy.mock.calls[2][0]).toBe("https://cdn-2.example/v2/3954/0/0/0.jpg");
      expect(fetchSpy.mock.calls[3][0]).toBe("https://cdn-3.example/v3/3954/0/0/0.jpg");
      expect(new Headers((fetchSpy.mock.calls[3][1] as RequestInit).headers).get("Authorization")).toBe("Bearer token-3");
      expect(provider.status).toBe(MapLayerImageryProviderStatus.Valid);
    });

    it("rebuilds retried URLs when endpoint refresh rotates to a parent path", async () => {
      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-1", url: "https://cdn.example/3954/v2/" }))
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-2", url: "https://cdn.example/3954/" }))
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-3", url: "https://cdn.example/" }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      expect(fetchSpy.mock.calls[0][0]).toBe("https://cdn.example/3954/v2/tilemapresource.xml");
      expect(fetchSpy.mock.calls[1][0]).toBe("https://cdn.example/3954/tilemapresource.xml");

      // Direct makeRequest also rebases cleanly when rotating to an ancestor path.
      const res = await provider.makeRequest("https://cdn.example/3954/0/0/0.jpg");
      expect(res.status).toBe(200);
      expect(fetchSpy.mock.calls[2][0]).toBe("https://cdn.example/3954/0/0/0.jpg");
      expect(fetchSpy.mock.calls[3][0]).toBe("https://cdn.example/0/0/0.jpg");
      expect(new Headers((fetchSpy.mock.calls[3][1] as RequestInit).headers).get("Authorization")).toBe("Bearer token-3");
    });

    // Dispatches a real TileRequest whose content comes from provider.loadTile, mirroring ImageryMapTileTree.requestTileContent.
    function createTileRequest(provider: CesiumIonImageryProvider) {
      const setContent = vi.fn();
      const setNotFound = vi.fn();
      const tile = {
        iModel: { tiles: { isDisposed: false } },
        channel: IModelApp.tileAdmin.channels.getForHttp("itwinjs-imagery"),
        request: undefined,
        requestContent: async () => provider.loadTile(0, 0, 0),
        readContent: async () => ({}),
        setContent,
        setNotFound,
      };
      const user = { tileUserId: TileUser.generateId(), onRequestStateChanged: vi.fn() };
      const request = new TileRequest(tile as unknown as Tile, user as unknown as TileUser);
      return { request, setContent, setNotFound };
    }

    it("retries a temporarily unavailable endpoint refresh with a delay so the same tile request recovers", async () => {
      vi.useFakeTimers();
      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-1" }))
        .mockRejectedValueOnce(new Error("temporary outage"))
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-2" }));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      const { request, setContent, setNotFound } = createTileRequest(provider);
      const dispatched = request.dispatch(() => undefined);

      // The retry is delayed, so the endpoint is not re-resolved immediately.
      await vi.advanceTimersByTimeAsync(0);
      expect(getAssetEndpoint).toHaveBeenCalledTimes(2);
      expect(setNotFound).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5000);
      await dispatched;

      expect(setContent).toHaveBeenCalledTimes(1);
      expect(setNotFound).not.toHaveBeenCalled();
      expect(getAssetEndpoint).toHaveBeenCalledTimes(3);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(new Headers((fetchSpy.mock.calls[2][1] as RequestInit).headers).get("Authorization")).toBe("Bearer token-2");
      expect(provider.status).toBe(MapLayerImageryProviderStatus.Valid);
    });

    it("gives up after a bounded number of unavailable refresh retries without latching RequireAuth", async () => {
      vi.useFakeTimers();
      const getAssetEndpoint = vi.fn()
        .mockResolvedValueOnce(makeEndpoint({ accessToken: "token-1" }))
        .mockRejectedValue(new Error("temporary outage"));

      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      const fetchSpy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockImplementation(async () => new Response("Unauthorized", { status: 401 }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      const { request, setContent, setNotFound } = createTileRequest(provider);
      const dispatched = request.dispatch(() => undefined);
      await vi.advanceTimersByTimeAsync(60 * 1000);
      await dispatched;

      expect(setContent).not.toHaveBeenCalled();
      expect(setNotFound).toHaveBeenCalledTimes(1);
      // 1 initial resolve + 1 attempt + 2 bounded retries; no further attempts however long we wait.
      expect(getAssetEndpoint).toHaveBeenCalledTimes(4);
      expect(fetchSpy).toHaveBeenCalledTimes(2); // xml + initial tile; never retried without a fresh endpoint
      expect(provider.status).toBe(MapLayerImageryProviderStatus.Valid);

      await vi.advanceTimersByTimeAsync(60 * 1000);
      expect(getAssetEndpoint).toHaveBeenCalledTimes(4);
    });

    it("does not latch RequireAuth on a handler-managed 401 tile response", async () => {
      const getAssetEndpoint = vi.fn(async () => makeEndpoint());
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
        .mockResolvedValueOnce(makePngResponse());

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      const handler: MapLayerFetchHandler = async (request, fetchRequest) => fetchRequest(request);
      const removeHandler = IModelApp.mapLayerFormatRegistry.addMapLayerFetchHandler(handler);
      try {
        expect(await provider.loadTile(0, 0, 0)).toBeUndefined();
        expect(provider.status).toBe(MapLayerImageryProviderStatus.Valid);
        expect(getAssetEndpoint).toHaveBeenCalledTimes(1);

        // Subsequent tile loads are not blocked.
        expect(await provider.loadTile(0, 0, 0)).toBeDefined();
      } finally {
        removeHandler();
      }
    });

    it("returns undefined without asserting on HTTP 404 tile responses", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });

      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mercatorXml, { status: 200 }))
        .mockResolvedValueOnce(new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      expect(await provider.loadTile(0, 0, 0)).toBeUndefined();
      expect(provider.status).toBe(MapLayerImageryProviderStatus.Valid);
    });
  });

  describe("attributions", () => {
    beforeEach(async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint({
          attributions: [
            { html: `<img src="https://evil.example/logo.png"/> <a href="https://s2maps.eu">Sentinel-2 cloudless</a> by EOX` },
            { html: `<img src="https://only-image.example/logo.png"/>` },
            { html: `<script>alert(1)</script>Safe text` },
          ],
        })),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });
    });

    it("adds a Cesium ion logo card with local icon and sanitized attributions once per asset", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(mercatorXml, { status: 200 }));

      const provider = new CesiumIonImageryProvider(createSettings());
      await provider.initialize();

      const cards = document.createElement("table");
      await provider.addAttributions(cards, {} as ScreenViewport);
      await provider.addAttributions(cards, {} as ScreenViewport);

      expect(cards.querySelectorAll("tr").length).toBe(1);
      const imgs = cards.querySelectorAll("img");
      // Only the local cesium-ion.svg icon is present; attribution <img> tags were dropped.
      expect(imgs.length).toBe(1);
      expect(imgs[0].getAttribute("src")).toContain("images/cesium-ion.svg");
      const link = cards.querySelector("a");
      expect(link?.getAttribute("href")).toBe("https://s2maps.eu");
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link?.textContent).toBe("Sentinel-2 cloudless");
      expect(cards.textContent).toContain("Safe text");
      expect(cards.querySelector("script")).toBeNull();
    });
  });

  describe("validateSource", () => {
    it("returns Valid for a supported imagery asset", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(mercatorXml, { status: 200 }));

      const res = await IModelApp.mapLayerFormatRegistry.validateSource("CesiumIonImagery", "$CesiumIonAsset=3954:");
      expect(res.status).toBe(MapLayerSourceStatus.Valid);
    });

    it("returns InvalidUrl for malformed or key-bearing URLs", async () => {
      await IModelApp.startup({ localization: new EmptyLocalization() });

      for (const badUrl of [
        "$CesiumIonAsset=3954:key",
        "$CesiumIonAsset=abc:",
        "$CesiumIonAsset=0:",
        "$CesiumIonAsset=-5:",
        "$CesiumIonAsset=3954::",
        "https://example.com",
      ]) {
        expect((await CesiumIonImageryProvider.validateSource(badUrl)).status).toBe(MapLayerSourceStatus.InvalidUrl);
      }
    });

    it("returns RequireAuth when no Cesium access is configured", async () => {
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: {} });

      const res = await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:");
      expect(res.status).toBe(MapLayerSourceStatus.RequireAuth);
    });

    it("returns IncompatibleFormat for non-IMAGERY assets", async () => {
      const getAssetEndpoint = vi.fn().mockResolvedValueOnce(makeEndpoint({ type: "TERRAIN" }));
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess: { getAssetEndpoint } } });

      expect((await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=1:")).status).toBe(MapLayerSourceStatus.IncompatibleFormat);
    });

    it("returns InvalidCoordinateSystem for unsupported tiling profiles", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(customProfileXml, { status: 200 }));

      const res = await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:");
      expect(res.status).toBe(MapLayerSourceStatus.InvalidCoordinateSystem);
    });

    it("returns InvalidFormat for malformed XML", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("<not-valid-xml", { status: 200 }))
        .mockResolvedValueOnce(new Response("<OtherRoot/>", { status: 200 }));

      expect((await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:")).status).toBe(MapLayerSourceStatus.InvalidFormat);
      expect((await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:")).status).toBe(MapLayerSourceStatus.InvalidFormat);
    });

    it("routes metadata validation through registered fetch handlers", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(mercatorXml, { status: 200 }));
      const handler: MapLayerFetchHandler = async (request, fetchRequest) => {
        const headers = new Headers(request.headers);
        headers.set("x-custom-proxy", "ok");
        const searchParams = new URLSearchParams(request.searchParams);
        searchParams.set("proxy", "1");
        return fetchRequest({ ...request, headers, searchParams });
      };

      const removeHandler = IModelApp.mapLayerFormatRegistry.addMapLayerFetchHandler(handler);
      try {
        const res = await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:");
        expect(res.status).toBe(MapLayerSourceStatus.Valid);
        expect(fetchSpy.mock.calls[0][0]).toBe("https://assets.ion.cesium.com/3954/tilemapresource.xml?proxy=1");
        const sentHeaders = new Headers((fetchSpy.mock.calls[0][1] as RequestInit).headers);
        expect(sentHeaders.get("x-custom-proxy")).toBe("ok");
        expect(sentHeaders.get("authorization")).toBe("Bearer token-1");
      } finally {
        removeHandler();
      }
    });

    it("maps handler-thrown MapLayerAuthenticationFailedError to RequireAuth and does not classify handler-managed 401", async () => {
      const cesiumAccess: CesiumAccessClient = {
        getAssetEndpoint: vi.fn(async () => makeEndpoint()),
      };
      await IModelApp.startup({ localization: new EmptyLocalization(), tileAdmin: { cesiumAccess } });

      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Unauthorized", { status: 401 }));

      const removeManaged401 = IModelApp.mapLayerFormatRegistry.addMapLayerFetchHandler(async (request, fetchRequest) => fetchRequest(request));
      try {
        const res = await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:");
        expect(res.status).toBe(MapLayerSourceStatus.InvalidUrl);
      } finally {
        removeManaged401();
      }

      const removeAuthErr = IModelApp.mapLayerFormatRegistry.addMapLayerFetchHandler(async () => {
        throw new MapLayerAuthenticationFailedError("handler auth failed");
      });
      try {
        const res = await CesiumIonImageryProvider.validateSource("$CesiumIonAsset=3954:");
        expect(res.status).toBe(MapLayerSourceStatus.RequireAuth);
      } finally {
        removeAuthErr();
      }
    });
  });
});
