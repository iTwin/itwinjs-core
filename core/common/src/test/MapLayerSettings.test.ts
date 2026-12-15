/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { BackgroundMapType } from "../BackgroundMapProvider";
import { BaseMapLayerSettings, ImageMapLayerProps, ImageMapLayerSettings, MapSubLayerProps, MapSubLayerSettings } from "../core-common";

const testMapSubLayer0 = { name: "TestName", visible: true, title: "TestTitle" };
const testMapSubLayer1 = { name: "TestName", visible: true, title: "TestTitle", id: 0, parent: -1, children: [1, 2, 3] };

describe("MapSubLayerSettings", () => {
  const expectMatch = (output: MapSubLayerProps, expected: MapSubLayerProps) => {
    expect(output.id).to.equal(expected.id);
    expect(output.name).to.equal(expected.name);
    expect(output.title).to.equal(expected.title);
    expect(output.parent).to.equal(expected.parent);
    expect(output.visible).to.equal(expected.visible);

    if (expected.children) {
      expect(output.children).not.to.be.undefined;
      expect(expected.children.length).to.equal(output.children!.length);
      for (let i = 0; i < expected.children.length; i++)
        expect(expected.children[i]).to.equal(output.children![i]);
    }

  };

  it("round-trips through JSON", () => {
    const roundTrip = (input: MapSubLayerProps, expected: MapSubLayerProps | "input") => {
      if ("input" === expected)
        expected = JSON.parse(JSON.stringify(input)) as MapSubLayerProps;
      const settings = MapSubLayerSettings.fromJSON(input);
      expect(settings).not.to.be.undefined;
      const output = settings.toJSON();
      expectMatch(output, expected);
    };
    roundTrip(testMapSubLayer0, "input");
    roundTrip(testMapSubLayer1, "input");
  });

  it("clones", () => {
    const clone = (input: MapSubLayerProps, changed: Partial<MapSubLayerProps>, expected: MapSubLayerProps) => {
      const settings = MapSubLayerSettings.fromJSON(input);
      const output = settings.clone(changed);
      expectMatch(output.toJSON(), expected);
    };

    // Turn off visibility
    clone(testMapSubLayer0, { visible: false }, { name: "TestName", title: "TestTitle", visible: false });
    clone(testMapSubLayer1, { visible: false }, { name: "TestName", title: "TestTitle", visible: false, id: 0, parent: -1, children: [1, 2, 3] });
  });
});

const testMapLayer0 = { name: "TestName", url: "www.bentley.com", formatId: "WMS", visible: true };
const testMapLayer1 = { name: "TestName", url: "www.bentley.com", formatId: "WMTS", transparency: .5, transparentBackground: false, visible: true };
const testMapLayer2 = { name: "TestName", url: "www.bentley.com", formatId: "WMS", subLayers: [testMapSubLayer0, testMapSubLayer1], visible: true };
const testMapLayer3 = { name: "TestName", url: "www.bentley.com", formatId: "WMS", subLayers: [testMapSubLayer0, testMapSubLayer1], visible: true };
const testMapLayer4 = { name: "TestName", url: "www.bentley.com", formatId: "WMS", subLayers: [testMapSubLayer0, testMapSubLayer1], isBase: true, visible: false };
const testMapLayer6 = { name: "TestName", url: "www.bentley.com", formatId: "WMS", visible: false };
// eslint-disable-next-line @typescript-eslint/no-deprecated -- testing legacy BackgroundMapProps conversion
const legacyMapLayer = BaseMapLayerSettings.fromBackgroundMapProps({ providerName: "BingProvider", providerData: { mapType: BackgroundMapType.Hybrid } });

describe("ImageMapLayerSettings", () => {
  const expectMatches = (output: ImageMapLayerProps, expected: ImageMapLayerProps) => {
    expect(output.name).to.equal(expected.name);
    expect(output.visible).to.equal(expected.visible);
    expect(output.url).to.equal(expected.url);
    expect(output.transparency).to.equal(expected.transparency);
    expect(output.transparentBackground).to.equal(expected.transparentBackground);

    if (expected.subLayers) {
      expect(output.subLayers).not.to.be.undefined;
      expect(expected.subLayers.length).to.equal(output.subLayers!.length);
      for (let i = 0; i < expected.subLayers.length; i++)
        expect(expected.subLayers[i]).to.deep.equal(output.subLayers![i]);
    }
  };

  const expectSettingsMatches = (output: ImageMapLayerSettings, expected: ImageMapLayerSettings) => {
    expectMatches(output.toJSON(), expected.toJSON());
    expect(output.userName).to.equal(expected.userName);
    expect(output.password).to.equal(expected.password);
  };

  it("round-trips through JSON", () => {
    const roundTrip = (input: ImageMapLayerProps, expected: ImageMapLayerProps | "input") => {

      if ("input" === expected)
        expected = JSON.parse(JSON.stringify(input)) as ImageMapLayerProps;

      const settings = ImageMapLayerSettings.fromJSON(input);
      expect(settings).not.to.be.undefined;
      const output = settings.toJSON();
      expectMatches(output, expected);
    };

    roundTrip(testMapLayer0, "input");
    roundTrip(testMapLayer1, "input");
    roundTrip(testMapLayer2, "input");
    roundTrip(testMapLayer3, "input");
    roundTrip(testMapLayer4, "input");
    roundTrip(testMapLayer6, "input");
    roundTrip(legacyMapLayer, "input");
  });

  it("clones", () => {
    const clone = (input: ImageMapLayerProps, changed: Partial<ImageMapLayerProps>, expected: ImageMapLayerProps) => {
      const settings = ImageMapLayerSettings.fromJSON(input);
      const output = settings.clone(changed);
      expectMatches(output.toJSON(), expected);
    };
    const cloneSettings = (input: ImageMapLayerSettings) => {
      const cloned = input.clone({});
      expectSettingsMatches(input, cloned);
    };

    // Turn off visibility
    clone(testMapLayer0, { visible: false }, { name: "TestName", url: "www.bentley.com", formatId: "WMS", visible: false });
    clone(testMapLayer3, { visible: false }, { name: "TestName", url: "www.bentley.com", formatId: "WMS", subLayers: [testMapSubLayer0, testMapSubLayer1], visible: false });

    // turn on visibility
    clone(testMapLayer6, { visible: true }, { name: "TestName", url: "www.bentley.com", formatId: "WMS", visible: true });

    // Set transparency
    clone(testMapLayer0, { transparency: .5 }, { name: "TestName", url: "www.bentley.com", formatId: "WMS", transparency: .5, visible: true });
    clone(testMapLayer3, { transparency: .5 }, { name: "TestName", url: "www.bentley.com", formatId: "WMS", subLayers: [testMapSubLayer0, testMapSubLayer1], transparency: .5, visible: true });

    // Test settings not part of ImageMapLayerProps
    const settings1 = ImageMapLayerSettings.fromJSON(testMapLayer0);
    settings1.setCredentials("TestUser", "TestPassword");
    cloneSettings(settings1);
  });

  /* eslint-disable @typescript-eslint/no-deprecated -- savedQueryParams must keep working until it is removed. */
  describe("queryParams", () => {
    const withParams = { ...testMapLayer0, queryParams: { a: "1" } };

    it("is an alias of the deprecated savedQueryParams field", () => {
      const settings = ImageMapLayerSettings.fromJSON(withParams);
      expect(settings.savedQueryParams).to.deep.equal({ a: "1" });
      settings.savedQueryParams = { b: "2" };
      expect(settings.queryParams).to.deep.equal({ b: "2" });
      settings.queryParams = { c: "3" };
      expect(settings.savedQueryParams).to.deep.equal({ c: "3" });
      expect(settings.toJSON().queryParams).to.deep.equal({ c: "3" });
    });

    it("keeps supporting deletion of the deprecated field", () => {
      const settings = ImageMapLayerSettings.fromJSON(withParams);
      delete settings.savedQueryParams;
      expect(settings.queryParams).to.be.undefined;
      expect(settings.toJSON().queryParams).to.be.undefined;
      expect(settings.collectQueryParams()).to.deep.equal({});
    });

    it("keeps supporting subclasses redeclaring the deprecated field", () => {
      class Subclass extends ImageMapLayerSettings {
        public override savedQueryParams?: { [key: string]: string } = { fromSubclass: "1" };
        public static override fromJSON(props: ImageMapLayerProps): Subclass { return new this(props); }
      }
      const settings = Subclass.fromJSON(testMapLayer0);
      expect(settings.queryParams).to.deep.equal({ fromSubclass: "1" });
      expect(settings.toJSON().queryParams).to.deep.equal({ fromSubclass: "1" });
    });

    it("is replaced by clone()", () => {
      const settings = ImageMapLayerSettings.fromJSON(withParams);
      expect(settings.clone({ queryParams: { b: "2" } }).queryParams).to.deep.equal({ b: "2" });
      expect(settings.clone({}).queryParams).to.deep.equal({ a: "1" });
      expect(settings.clone({}).queryParams).not.to.equal(settings.queryParams);
    });

    it("is overlaid by unsavedQueryParams in collectQueryParams()", () => {
      const settings = ImageMapLayerSettings.fromJSON(withParams);
      settings.unsavedQueryParams = { a: "unsaved", b: "2" };
      expect(settings.collectQueryParams()).to.deep.equal({ a: "unsaved", b: "2" });
      expect(settings.clone({}).unsavedQueryParams).to.deep.equal({ a: "unsaved", b: "2" });
    });
  });
  /* eslint-enable @typescript-eslint/no-deprecated */
});
