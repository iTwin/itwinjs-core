/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { expectDefined, expectNotNull } from "@itwin/core-bentley";
import {
  ColorDef, EmptyLocalization, ImageMapLayerProps, ImageMapLayerSettings, ImageSource, ImageSourceFormat, MapImageryProps, MapLayerProviderProperties,
} from "@itwin/core-common";
import { Range3d } from "@itwin/core-geometry";
import { IModelApp } from "../../../IModelApp";
import { LocateOptions } from "../../../ElementLocateManager";
import { HitDetail } from "../../../HitDetail";
import { ScreenViewport } from "../../../Viewport";
import { WmsCapabilities } from "../../../internal/tile/map/WmsCapabilities";
import { WmsMapLayerImageryProvider } from "../../../internal/tile/map/ImageryProviders/WmsMapLayerImageryProvider";
import { MapLayerFeatureInfo } from "../../../tile/map/MapFeatureInfo";
import { ImageryMapLayerFormat } from "../../../tile/map/MapLayerImageryFormats";
import { MapLayerImageryProvider, MapLayerImageryProviderStatus } from "../../../tile/map/MapLayerImageryProvider";
import { QuadId } from "../../../tile/map/QuadId";
import { testBlankViewportAsync } from "../../openBlankViewport";

let hollowTile: ImageSource;
let solidTile: ImageSource;

// Fake map service. A hollow layer draws only transparent pixels, like the inside of an unfilled polygon.
class TestProvider extends MapLayerImageryProvider {
  private get _properties() { return this._settings.properties ?? {}; }
  public override get supportsMapFeatureInfo() { return !this._properties.notCapable; }
  public override get minimumZoomLevel() { return this._properties.outOfRange ? this.maximumZoomLevel + 1 : this.defaultMinimumZoomLevel; }
  public override async initialize() {
    if (this._properties.requireAuth)
      this.setStatus(MapLayerImageryProviderStatus.RequireAuth);
  }
  public override async constructUrl() { return ""; }
  public override async loadTile() { return this._properties.hollow ? hollowTile : solidTile; }
  public override async getFeatureInfo(featureInfos: MapLayerFeatureInfo[]) {
    const features = this._properties.feature ? [{ attributes: [] }] : [];
    featureInfos.push({ layerName: this._settings.name, subLayerInfos: [{ subLayerName: this._settings.name, features }] });
  }
  public override async getToolTip(strings: string[]) {
    if (this._properties.feature)
      strings.push(`feature of ${this._settings.name}`);
  }
}

class TestFormat extends ImageryMapLayerFormat {
  public static override formatId = "MapFeatureInfoTest";
  public static override createImageryProvider(settings: ImageMapLayerSettings): MapLayerImageryProvider {
    return new TestProvider(settings, true);
  }
}

async function createTile(alpha: number): Promise<ImageSource> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = expectNotNull(canvas.getContext("2d"));
  context.fillStyle = `rgba(255, 0, 0, ${alpha})`;
  context.fillRect(0, 0, 1, 1);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
  return new ImageSource(new Uint8Array(await expectNotNull(blob).arrayBuffer()), ImageSourceFormat.Png);
}

// Distinct urls, because layers with identical settings share a tile tree.
function layer(name: string, properties: MapLayerProviderProperties = {}, props: Partial<ImageMapLayerProps> = {}): ImageMapLayerProps {
  return { formatId: TestFormat.formatId, name, url: `https://test.invalid/${name}`, visible: true, subLayers: [{ name, visible: true }], properties, ...props };
}

async function pickCenter(vp: ScreenViewport): Promise<HitDetail> {
  // The blank view is 1 m wide, and map layers other than the base vanish past zoom level 22.
  vp.zoomToVolume(Range3d.createXYZXYZ(-500, -500, -10, 500, 500, 10));
  await vp.waitForSceneCompletion();
  const picker = IModelApp.locateManager.picker;
  picker.doPick(vp, vp.view.getCenter(), 1, new LocateOptions());
  return expectDefined(picker.getHit(0));
}

async function pickMap(vp: ScreenViewport, mapImagery: MapImageryProps): Promise<HitDetail> {
  vp.overrideDisplayStyle({ viewflags: { backgroundMap: true }, mapImagery });
  return pickCenter(vp);
}

async function getFeatureInfoLayerNames(vp: ScreenViewport, hit: HitDetail): Promise<string[] | undefined> {
  return (await vp.getMapFeatureInfo(hit)).layerInfos?.map((info) => info.layerName);
}

// Map tiles load for real: up to 5 s per test locally, several times longer on software-WebGL CI agents.
describe("Map feature info", { timeout: 60000 }, () => {
  const white = ColorDef.white.tbgr;

  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    IModelApp.mapLayerFormatRegistry.register(TestFormat);
    hollowTile = await createTile(0);
    solidTile = await createTile(1);
  });

  afterAll(async () => IModelApp.shutdown());

  it("returns only the topmost layer with a feature", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: white, backgroundLayers: [layer("B", { hollow: true, feature: true }), layer("A", { hollow: true, feature: true })] });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual(["A"]);
    });
  });

  it("skips layers above that have no feature at the hit", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: layer("Base"), backgroundLayers: [layer("B", { hollow: true, feature: true }), layer("A", { hollow: true })] });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual(["B"]);
    });
  });

  it("returns the picked layer's result when no layer above has a feature", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: layer("Base"), backgroundLayers: [layer("A", { hollow: true })] });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual(["Base"]);
    });
  });

  it("prefers a hollow layer over an opaque layer drawn below it", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: white, backgroundLayers: [layer("B", { feature: true }), layer("A", { hollow: true, feature: true })] });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual(["A"]);
    });
  });

  it("ignores layers that are hidden, fully transparent, invalid or cannot supply feature info", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, {
        backgroundBase: white,
        backgroundLayers: [
          layer("Hidden", { hollow: true, feature: true }, { visible: false }),
          layer("NoSubLayer", { hollow: true, feature: true }, { subLayers: [{ name: "NoSubLayer", visible: false }] }),
          layer("Transparent", { hollow: true, feature: true }, { transparency: 1 }),
          layer("RequireAuth", { hollow: true, feature: true, requireAuth: true }),
          layer("NotCapable", { hollow: true, feature: true, notCapable: true }),
        ],
      });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual([]);
      expect(vp.mapFeatureInfoLayersFromHit(hit)).toEqual([]);
    });
  });

  it("ignores a layer outside its zoom range", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: white, backgroundLayers: [layer("A", { feature: true, outOfRange: true })] });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual([]);
      expect(vp.mapFeatureInfoLayersFromHit(hit)).toEqual([]);
    });
  });

  it("queries the layers above the visible one of layers that share a tile tree", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, {
        backgroundBase: white,
        backgroundLayers: [layer("A", { feature: true }), layer("H", { hollow: true, feature: true }), layer("A", { feature: true }, { visible: false })],
      });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual(["H"]);
    });
  });

  it("queries overlay layers above the background map, even where the overlay draws a coarser tile", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: white, overlayLayers: [layer("O", { hollow: true, feature: true })] });
      expect(await getFeatureInfoLayerNames(vp, hit)).toEqual(["O"]);

      // The overlay map refines independently, so it can still draw the parent of the picked tile.
      const tileId = QuadId.createFromContentId(expectDefined(hit.tileId)).getChildIds()[0].contentId;
      const { testPoint, viewport, hitSource, hitPoint, feature, priority, distXY, distFraction } = hit;
      const childHit = new HitDetail({ testPoint, viewport, hitSource, hitPoint, feature, priority, distXY, distFraction, tileId });
      expect(await getFeatureInfoLayerNames(vp, childHit)).toEqual(["O"]);
    });
  });

  it("keeps the hover tooltip on the layer that owns the pixel", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, { backgroundBase: layer("Base", { feature: true }), backgroundLayers: [layer("A", { hollow: true, feature: true })] });
      const tooltip = await vp.getToolTip(hit);
      expect(tooltip).toBeInstanceOf(HTMLElement);
      expect((tooltip as HTMLElement).innerHTML.split("<br>")).toEqual([
        "MapLayers.ImageryLayer: Base",
        "feature of Base",
        expect.stringMatching(/^MapLayers\.Latitude: /),
        expect.stringMatching(/^MapLayers\.Longitude: /),
      ]);
    });
  });

  it("preserves static formatting in WMS GetFeatureInfo tooltips while stripping interactive and resource markup", async () => {
    const resourcePrefix = `${location.origin}/__unexpected-tooltip-resource-`;
    const markup = [
      '<h3 onclick="window.__wmsXss = true" tabindex="0" data-extra="1">Feature info</h3>',
      `<table style="background-image: url(${resourcePrefix}css.png)" background="${resourcePrefix}bg.png">`,
      '<tr><th scope="row" onmouseover="window.__wmsXss = true">Parcel</th><td colspan="1" onfocus="window.__wmsXss = true"><strong onclick="window.__wmsXss = true">42</strong></td></tr>',
      "</table>",
      `<a href="${resourcePrefix}link" tabindex="0" ping="${resourcePrefix}ping">View record</a>`,
      '<details open ontoggle="window.__wmsXss = true"><summary>More</summary>Parcel note</details>',
      `<img src="${resourcePrefix}beacon.png" onerror="window.__wmsXss = true">`,
      `<video poster="${resourcePrefix}poster.png"><source src="${resourcePrefix}v.mp4"></video>`,
      `<form action="${resourcePrefix}collect"><input name="token"><button>Submit</button></form>`,
      "<script>window.__wmsXss = true;</script>",
      "<svg onload=\"window.__wmsXss = true\"><title>Not tooltip HTML</title></svg>",
    ].join("");
    const capabilities = vi.spyOn(WmsCapabilities, "create").mockResolvedValue(new WmsCapabilities({
      version: "1.1.1",
      /* eslint-disable @typescript-eslint/naming-convention -- Match the WMS capabilities parser's property names. */
      Capability: {
        Request: { GetFeatureInfo: { Format: ["text/html"] } },
        Layer: { Name: "Parcels", queryable: true, SRS: ["EPSG:3857"] },
      },
      /* eslint-enable @typescript-eslint/naming-convention */
    }));
    const loadTile = vi.spyOn(WmsMapLayerImageryProvider.prototype, "loadTile").mockResolvedValue(solidTile);
    const originalFetch = globalThis.fetch.bind(globalThis);
    const featureInfo = vi.fn((_queryLayers: string | null) => new Response(markup, { headers: { "Content-Type": "text/html" } }));
    const unexpectedRequests: string[] = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.href.startsWith(resourcePrefix))
        unexpectedRequests.push(url.href);
      if (url.origin === "https://test.invalid" && url.searchParams.get("REQUEST") === "GetFeatureInfo")
        return featureInfo(url.searchParams.get("QUERY_LAYERS"));

      return originalFetch(input, init);
    });
    const showToolTip = vi.spyOn(IModelApp.notifications as any, "_showToolTip").mockImplementation(((el: HTMLElement, message: HTMLElement | string) => {
      el.replaceChildren(message);
    }) as any);
    performance.clearResourceTimings();
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name.startsWith(resourcePrefix))
          unexpectedRequests.push(entry.name);
      }
    });
    observer.observe({ entryTypes: ["resource"] });

    try {
      await testBlankViewportAsync(async (vp) => {
        const hit = await pickMap(vp, { backgroundBase: layer("Parcels", {}, { formatId: "WMS" }) });
        const tooltip = await vp.getToolTip(hit);
        expect(featureInfo).toHaveBeenCalledWith("Parcels");
        if (!(tooltip instanceof HTMLElement))
          throw new Error("Expected an HTML map tooltip");

        vp.openToolTip(tooltip);
        expect(showToolTip).toHaveBeenCalledOnce();
        expect(document.body.contains(tooltip)).toBe(true);

        const heading = tooltip.querySelector("h3");
        const headerCell = tooltip.querySelector("th");
        const dataCell = tooltip.querySelector("td");
        const strong = tooltip.querySelector("td strong");
        expect(heading?.textContent).toBe("Feature info");
        expect(heading?.getAttributeNames()).toEqual([]);
        expect(headerCell?.textContent).toBe("Parcel");
        expect(headerCell?.getAttributeNames()).toEqual(["scope"]);
        expect(dataCell?.getAttributeNames()).toEqual(["colspan"]);
        expect(strong?.textContent).toBe("42");
        expect(strong?.getAttributeNames()).toEqual([]);
        expect(tooltip.textContent).toContain("View record");
        expect(tooltip.textContent).toContain("Parcel note");
        expect(tooltip.querySelector(
          "a, details, summary, svg, script, img, video, source, form, input, button, [href], [tabindex], [data-extra], [style], [background], [src], [poster], [action], [ping], [onclick], [onmouseover], [onfocus], [ontoggle]",
        )).toBeNull();

        heading?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        headerCell?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        strong?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 25)));

        for (const entry of performance.getEntriesByType("resource")) {
          if (entry.name.startsWith(resourcePrefix))
            unexpectedRequests.push(entry.name);
        }
        expect((window as any).__wmsXss).toBeUndefined();
        expect(unexpectedRequests).toEqual([]);
      });
    } finally {
      observer.disconnect();
      showToolTip.mockRestore();
      fetchMock.mockRestore();
      loadTile.mockRestore();
      capabilities.mockRestore();
    }
  });

  it("renders non-HTML WMS GetFeatureInfo responses as literal text", async () => {
    const plainBody = "Parcel <42> & Owner <img src=x onerror=1>";
    const capabilities = vi.spyOn(WmsCapabilities, "create").mockResolvedValue(new WmsCapabilities({
      version: "1.1.1",
      /* eslint-disable @typescript-eslint/naming-convention -- Match the WMS capabilities parser's property names. */
      Capability: {
        Request: { GetFeatureInfo: { Format: ["text/plain"] } },
        Layer: { Name: "Parcels", queryable: true, SRS: ["EPSG:3857"] },
      },
      /* eslint-enable @typescript-eslint/naming-convention */
    }));
    const loadTile = vi.spyOn(WmsMapLayerImageryProvider.prototype, "loadTile").mockResolvedValue(solidTile);
    const originalFetch = globalThis.fetch.bind(globalThis);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.origin === "https://test.invalid" && url.searchParams.get("REQUEST") === "GetFeatureInfo")
        return new Response(plainBody, { headers: { "Content-Type": "text/plain; charset=utf-8" } });

      return originalFetch(input, init);
    });

    try {
      await testBlankViewportAsync(async (vp) => {
        const hit = await pickMap(vp, { backgroundBase: layer("Parcels", {}, { formatId: "WMS" }) });
        const tooltip = await vp.getToolTip(hit);
        if (!(tooltip instanceof HTMLElement))
          throw new Error("Expected an HTML map tooltip");

        expect(tooltip.querySelector("img")).toBeNull();
        expect(tooltip.textContent).toContain(plainBody);
      });
    } finally {
      fetchMock.mockRestore();
      loadTile.mockRestore();
      capabilities.mockRestore();
    }
  });

  it("lists the layers to query for feature info, topmost first", async () => {
    await testBlankViewportAsync(async (vp) => {
      const hit = await pickMap(vp, {
        backgroundBase: layer("Base"),
        backgroundLayers: [layer("B", { hollow: true }), layer("NotCapable", { hollow: true, notCapable: true })],
        overlayLayers: [layer("O", { hollow: true })],
      });
      expect(vp.mapFeatureInfoLayersFromHit(hit).map((info) => ({ name: info.settings.name, isBaseLayer: info.isBaseLayer, index: info.index }))).toEqual([
        { name: "O", isBaseLayer: false, index: { isOverlay: true, index: 0 } },
        { name: "B", isBaseLayer: false, index: { isOverlay: false, index: 0 } },
        { name: "Base", isBaseLayer: true, index: undefined },
      ]);
    });
  });

  it("reports the display style index of a layer that existed when the view was attached", async () => {
    await testBlankViewportAsync(async (vp) => {
      const style = vp.displayStyle.clone();
      // A layer of an unregistered format has no tile tree but still holds index 0.
      style.settings.applyOverrides({ viewflags: { backgroundMap: true }, mapImagery: { backgroundBase: white, backgroundLayers: [layer("Unregistered", {}, { formatId: "Unregistered" }), layer("A")] } });
      vp.displayStyle = style;
      const hit = await pickCenter(vp);
      expect(vp.mapLayerFromHit(hit).map((info) => info.index)).toEqual([{ isOverlay: false, index: 1 }]);
    });
  });
});
