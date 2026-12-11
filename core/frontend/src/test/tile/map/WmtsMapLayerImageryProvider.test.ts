/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

/* eslint-disable @typescript-eslint/no-deprecated -- unsavedQueryParams must keep working until it is removed. */
import { EmptyLocalization, ImageMapLayerSettings, ServerError } from "@itwin/core-common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuadId, WmtsCapabilities, WmtsCapability, WmtsMapLayerImageryProvider } from "../../../tile/internal";
import { IModelApp } from "../../../IModelApp";
import { fakeTextFetch } from "./MapLayerTestUtilities";
import { Range2d } from "@itwin/core-geometry";

const wmtsSampleSource = { formatId: "WMTS", url: "https://localhost/wmts", name: "Test WMTS" };
describe("WmtsMapLayerImageryProvider", () => {
  beforeEach(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (IModelApp.initialized)
      await IModelApp.shutdown();
  });

  it("initialize() should handle unknown exception from WmtsCapabilities", async () => {
    const settings =ImageMapLayerSettings.fromJSON(wmtsSampleSource);
    if (!settings)
      expect.fail("Could not create settings");

    vi.spyOn(WmtsCapabilities, "create").mockImplementation(async function _() {
      throw { someError: "error" }; // eslint-disable-line no-throw-literal, @typescript-eslint/only-throw-error
    });
    const provider = new WmtsMapLayerImageryProvider(settings);
    await expect(provider.initialize()).rejects.toThrow(ServerError);
  });

  it("initialize() should handle unknown exception from WmtsCapabilities", async () => {
    const settings =ImageMapLayerSettings.fromJSON(wmtsSampleSource);
    if (!settings)
      expect.fail("Could not create settings");

    vi.spyOn(WmtsCapabilities, "create").mockImplementation(async function _() {
      throw { someError: "error" }; // eslint-disable-line no-throw-literal, @typescript-eslint/only-throw-error
    });
    const provider = new WmtsMapLayerImageryProvider(settings);
    await expect(provider.initialize()).rejects.toThrow(ServerError);
  });

  it("construct proper tile url", async () => {
    const tileMatrixLevel0Identifier = "0";
    const tileMatrixSetIdentifier = "default";
    vi.spyOn(WmtsMapLayerImageryProvider.prototype, "getDisplayedTileMatrixSetAndLimits" as any).mockImplementation(() => {
      const  tileMatrixSet = {
        tileMatrix: [{identifier: tileMatrixLevel0Identifier}],
        identifier: tileMatrixSetIdentifier,
      };
      return  {tileMatrixSet};
    });

    const settings = ImageMapLayerSettings.fromJSON({formatId:"WMS", name: "", url: "https://sub.service.com/service"});
    let provider = new WmtsMapLayerImageryProvider(settings);
    let url = await provider.constructUrl(0,0,0);
    const refUrl = `https://sub.service.com/service?Service=WMTS&Version=1.0.0&Request=GetTile&Format=image%2Fpng&layer=&TileMatrixSet=${tileMatrixSetIdentifier}&TileMatrix=${tileMatrixLevel0Identifier}&TileCol=0&TileRow=0`;
    expect(url).toEqual(refUrl);

    const param1 = new URLSearchParams([["key1_1", "value1_1"], ["key1_2", "value1_2"]]);
    const param2 = new URLSearchParams([["key2_1", "value2_2"], ["key2_2", "value2_2"]]);
    settings.queryParams = {};
    settings.unsavedQueryParams = {};
    param1.forEach((value: string, key: string) =>  settings.queryParams![key] = value);
    param2.forEach((value: string, key: string) =>  settings.unsavedQueryParams![key] = value);

    provider = new WmtsMapLayerImageryProvider(settings);
    url = await provider.constructUrl(0,0,0);
    expect(url).toEqual(`${refUrl}&${param1.toString()}&${param2.toString()}`);
  });

  it("initialize() should handle unknown exception from WmtsCapabilities", async () => {
    const settings =ImageMapLayerSettings.fromJSON(wmtsSampleSource);
    if (!settings)
      expect.fail("Could not create settings");

    vi.spyOn(WmtsCapabilities, "create").mockRejectedValue(new Error('error'))

    const provider = new WmtsMapLayerImageryProvider(settings);
    await expect(provider.initialize()).rejects.toThrow(ServerError);
  });

  it("initialize() should handle unknown exception from WmtsCapabilities", async () => {
    const settings =ImageMapLayerSettings.fromJSON(wmtsSampleSource);
    if (!settings)
      expect.fail("Could not create settings");

    vi.spyOn(WmtsCapabilities, "create").mockImplementation(async function _() {
      throw { someError: "error" }; // eslint-disable-line no-throw-literal, @typescript-eslint/only-throw-error
    });
    const provider = new WmtsMapLayerImageryProvider(settings);
    await expect(provider.initialize()).rejects.toThrow(ServerError);
  });

  it("construct proper tile url", async () => {
    const tileMatrixLevel0Identifier = "0";
    const tileMatrixSetIdentifier = "default";
    vi.spyOn(WmtsMapLayerImageryProvider.prototype, "getDisplayedTileMatrixSetAndLimits" as any).mockImplementation(() => {
      const  tileMatrixSet = {
        tileMatrix: [{identifier: tileMatrixLevel0Identifier}],
        identifier: tileMatrixSetIdentifier,
      };
      return  {tileMatrixSet};
    });

    const settings = ImageMapLayerSettings.fromJSON({formatId:"WMS", name: "", url: "https://sub.service.com/service"});
    let provider = new WmtsMapLayerImageryProvider(settings);
    let url = await provider.constructUrl(0,0,0);
    const refUrl = `https://sub.service.com/service?Service=WMTS&Version=1.0.0&Request=GetTile&Format=image%2Fpng&layer=&TileMatrixSet=${tileMatrixSetIdentifier}&TileMatrix=${tileMatrixLevel0Identifier}&TileCol=0&TileRow=0`;
    expect(url).toEqual(refUrl);

    const param1 = new URLSearchParams([["key1_1", "value1_1"], ["key1_2", "value1_2"]]);
    const param2 = new URLSearchParams([["key2_1", "value2_2"], ["key2_2", "value2_2"]]);
    settings.queryParams = {};
    settings.unsavedQueryParams = {};
    param1.forEach((value: string, key: string) =>  settings.queryParams![key] = value);
    param2.forEach((value: string, key: string) =>  settings.unsavedQueryParams![key] = value);

    provider = new WmtsMapLayerImageryProvider(settings);
    url = await provider.constructUrl(0,0,0);
    expect(url).toEqual(`${refUrl}&${param1.toString()}&${param2.toString()}`);
  });

  it("_generateChildIds should filter children by TileMatrixSetLimits", async () => {
    // Set up a mock that returns limits restricting which tiles are valid.
    // At level 1, only tile (col=1, row=1) is valid (matching great-artesian-basin level 1 limits).
    const tileMatrixSet: Partial<WmtsCapability.TileMatrixSet> = {
      tileMatrix: [
        { identifier: "0" } as WmtsCapability.TileMatrix,
        { identifier: "1" } as WmtsCapability.TileMatrix,
      ],
      identifier: "TestTMS",
    };

    // Level 1 limits: only col 1, row 1 is valid
    const limitsLevel1: Partial<WmtsCapability.TileMatrixSetLimits> = {
      tileMatrix: "1",
      limits: Range2d.createXYXY(1, 1, 1, 1), // MinTileCol=1, MinTileRow=1, MaxTileCol=1, MaxTileRow=1
    };

    vi.spyOn(WmtsMapLayerImageryProvider.prototype, "getDisplayedTileMatrixSetAndLimits" as any).mockImplementation(() => {
      return {
        tileMatrixSet,
        limits: [limitsLevel1],
      };
    });

    const settings = ImageMapLayerSettings.fromJSON({ formatId: "WMTS", name: "test", url: "https://fake/wmts" });
    const provider = new WmtsMapLayerImageryProvider(settings);

    // Parent is at level 0, col 0, row 0. Children at level 1 are:
    // (col=0,row=0), (col=1,row=0), (col=0,row=1), (col=1,row=1)
    // Only (col=1,row=1) should be returned since limits restrict to col=1,row=1.
    const parentQuadId = new QuadId(0, 0, 0);
    let resolvedChildIds: QuadId[] = [];
    (provider as any)._generateChildIds(parentQuadId, (childIds: QuadId[]) => {
      resolvedChildIds = childIds;
    });

    // Limits are matched by tileMatrix identifier, so only tiles within col=1,row=1 are returned.
    expect(resolvedChildIds.length).toEqual(1);
    expect(resolvedChildIds[0].column).toEqual(1);
    expect(resolvedChildIds[0].row).toEqual(1);
  });

  it("construct tile url using resource url", async () => {
    const response = await fetch(`/assets/wmts_capabilities/wmts_resource_url.xml`);
    const text = await response.text();
    fakeTextFetch(text);

    // Same-origin WMTS service: custom parameters are appended to ResourceURL templates.
    const sameOriginSettings = ImageMapLayerSettings.fromJSON({formatId:"WMTS", name: "", url: "https://xyz.com/wmts/service"});
    let provider = new WmtsMapLayerImageryProvider(sameOriginSettings);
    await provider.initialize();
    const level = 2;
    const tileMatrixSet = "PropellerAeroTileMatrix";
    const row = 1;
    const column = 0;
    let url = await provider.constructUrl(row, column, level);
    const refUrl = `https://xyz.com/z4Q8VO7RRaAd9Lcao7Aa_9BrezD2tYwqkOVGHSX96Sc/${tileMatrixSet}/${level}/${column}/${row}.png`;
    expect(url).toEqual(refUrl);

    const param1 = new URLSearchParams([["key1_1", "value1_1"], ["key1_2", "value1_2"]]);
    const param2 = new URLSearchParams([["key2_1", "value2_2"], ["key2_2", "value2_2"]]);
    sameOriginSettings.queryParams = {};
    sameOriginSettings.unsavedQueryParams = {};
    param1.forEach((value: string, key: string) =>  sameOriginSettings.queryParams![key] = value);
    param2.forEach((value: string, key: string) =>  sameOriginSettings.unsavedQueryParams![key] = value);

    provider = new WmtsMapLayerImageryProvider(sameOriginSettings);
    await provider.initialize();
    url = await provider.constructUrl(row, column, level);
    expect(url).toEqual(`${refUrl}?${param1.toString()}&${param2.toString()}`);

    // Cross-origin ResourceURL template: saved and unsaved query parameters are withheld by default,
    // unless the ResourceURL's origin is listed in trustedCredentialsOrigins.
    fakeTextFetch(text);
    const crossOriginSettings = ImageMapLayerSettings.fromJSON({formatId:"WMTS", name: "", url: "https://sub.service.com/service"});
    crossOriginSettings.queryParams = { ...sameOriginSettings.queryParams };
    crossOriginSettings.unsavedQueryParams = { ...sameOriginSettings.unsavedQueryParams };
    provider = new WmtsMapLayerImageryProvider(crossOriginSettings);
    await provider.initialize();
    url = await provider.constructUrl(row, column, level);
    expect(url).toEqual(refUrl);

    IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = ["https://xyz.com"];
    url = await provider.constructUrl(row, column, level);
    expect(url).toEqual(`${refUrl}?${param1.toString()}&${param2.toString()}`);
  });

  it("preserves cross-origin ResourceURL template query params while withholding layer queryParams and resolves relative templates", async () => {
    const response = await fetch(`/assets/wmts_capabilities/wmts_resource_url.xml`);
    const baseXml = await response.text();

    // Foreign template with its own query parameter (?tpl=1) keeps ?tpl=1 without receiving layer params.
    const foreignTemplateXml = baseXml.replaceAll(
      "https://xyz.com/z4Q8VO7RRaAd9Lcao7Aa_9BrezD2tYwqkOVGHSX96Sc/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png",
      "https://foreign.example/tiles/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png?tpl=1",
    );
    fakeTextFetch(foreignTemplateXml);

    const settings1 = ImageMapLayerSettings.fromJSON({ formatId: "WMTS", name: "", url: "https://origin-a1.example/wmts" });
    settings1.queryParams = { savedProbe: "SAVED" };
    settings1.unsavedQueryParams = { unsavedProbe: "UNSAVED" };

    let provider = new WmtsMapLayerImageryProvider(settings1);
    await provider.initialize();
    expect(await provider.constructUrl(1, 0, 2)).toEqual("https://foreign.example/tiles/PropellerAeroTileMatrix/2/0/1.png?tpl=1");

    // Scheme-relative foreign template (//foreign.example/...) is also treated as cross-origin.
    const schemeRelativeXml = baseXml.replaceAll(
      "https://xyz.com/z4Q8VO7RRaAd9Lcao7Aa_9BrezD2tYwqkOVGHSX96Sc/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png",
      "//foreign.example/tiles/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png",
    );
    fakeTextFetch(schemeRelativeXml);
    const settings2 = ImageMapLayerSettings.fromJSON({ formatId: "WMTS", name: "", url: "https://origin-a2.example/wmts" });
    settings2.queryParams = { savedProbe: "SAVED" };
    settings2.unsavedQueryParams = { unsavedProbe: "UNSAVED" };
    provider = new WmtsMapLayerImageryProvider(settings2);
    await provider.initialize();
    expect(await provider.constructUrl(1, 0, 2)).toEqual("https://foreign.example/tiles/PropellerAeroTileMatrix/2/0/1.png");

    // Relative template resolves against settings.url and receives layer params.
    const relativeXml = baseXml.replaceAll(
      "https://xyz.com/z4Q8VO7RRaAd9Lcao7Aa_9BrezD2tYwqkOVGHSX96Sc/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png",
      "/tiles/{TileMatrixSet}/{TileMatrix}/{TileCol}/{TileRow}.png",
    );
    fakeTextFetch(relativeXml);
    const settings3 = ImageMapLayerSettings.fromJSON({ formatId: "WMTS", name: "", url: "https://origin-a3.example/wmts" });
    settings3.queryParams = { savedProbe: "SAVED" };
    settings3.unsavedQueryParams = { unsavedProbe: "UNSAVED" };
    provider = new WmtsMapLayerImageryProvider(settings3);
    await provider.initialize();
    expect(await provider.constructUrl(1, 0, 2)).toEqual(
      "https://origin-a3.example/tiles/PropellerAeroTileMatrix/2/0/1.png?savedProbe=SAVED&unsavedProbe=UNSAVED",
    );
  });
});
