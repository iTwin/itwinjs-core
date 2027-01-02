/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { CompressedId64Set } from "@itwin/core-bentley";
import {
  Atmosphere, AuthorizationClient, BackgroundMapType, ColorByName, DisplayStyle3dProps, DisplayStyle3dSettingsProps, GroundPlane, PlanarClipMaskMode,
  PlanarClipMaskSettings, SkyGradient, SpatialClassifierInsideDisplay, SpatialClassifierOutsideDisplay, ThematicDisplayMode,
} from "@itwin/core-common";
import { ContextRealityModelState, DisplayStyle3dState, IModelConnection } from "@itwin/core-frontend";
import { Vector3d } from "@itwin/core-geometry";
import { AzuriteUsers, TestRpcInterface } from "../../common/RpcInterfaces";
import { TestUtility } from "../TestUtility";
import { TestSnapshotConnection } from "../TestSnapshotConnection";

describe("DisplayStyle", () => {
  let imodel: IModelConnection;
  const styleProps: DisplayStyle3dProps = {
    classFullName: "BisCore:DisplayStyle3d",
    model: "0",
    code: {
      spec: "0x1",
      scope: "0x1",
      value: "",
    },
  };

  let userToken = ""; // changes to simulate different levels of ViewStore authorization
  let azuriteUsers: AzuriteUsers; // valid users (sent from backend)
  const authorizationClient: AuthorizationClient = {
    getAccessToken: async () => { return userToken; },
  };

  beforeAll(async () => {
    await TestUtility.startFrontend({ authorizationClient }, true);
    azuriteUsers = await TestRpcInterface.getClient().startViewStore();
    imodel = await TestSnapshotConnection.openFile("test.bim");
  });

  afterAll(async () => {
    if (imodel)
      await imodel.close();

    await TestRpcInterface.getClient().stopViewStore();
    await TestUtility.shutdownFrontend();
  });

  it("should clone correctly", () => {
    const style1 = new DisplayStyle3dState(styleProps, imodel);
    const style2 = style1.clone(imodel);
    expect(JSON.stringify(style1)).toBe(JSON.stringify(style2));

    // ###TODO More substantial tests (change style properties)
  });

  it("should save to ViewStore over RPC", async () => {
    const style1 = new DisplayStyle3dState(styleProps, imodel);

    // bad token should be unauthorized
    userToken = "bad guy";
    await expect(imodel.views.viewStoreWriter.addDisplayStyle({ name: "test", className: style1.classFullName, settings: style1.settings.toJSON() })).rejects.toThrow("unauthorized");

    // valid readonly token should fail too
    userToken = azuriteUsers.readOnly;
    await expect(imodel.views.viewStoreWriter.addDisplayStyle({ name: "test", className: style1.classFullName, settings: style1.settings.toJSON() })).rejects.toThrow("unauthorized");

    // should save correctly with valid readwrite token
    userToken = azuriteUsers.readWrite;
    const id = await imodel.views.viewStoreWriter.addDisplayStyle({ name: "test", className: style1.classFullName, settings: style1.settings.toJSON() });
    expect(id).toBe("@1");

    userToken = azuriteUsers.readOnly;
    const style2 = await imodel.views.viewsStoreReader.getDisplayStyle({ id });
    expect(style2.jsonProperties?.styles).toEqual(style1.settings.toJSON());
  });

  it("should preserve sun direction", async () => {
    const style1 = new DisplayStyle3dState(styleProps, imodel);
    expect(style1.sunDirection).not.toBeUndefined();

    style1.setSunTime(Date.now());
    expect(style1.sunDirection).not.toBeUndefined();

    const style2 = style1.clone(imodel);
    expect(style2.sunDirection).not.toBeUndefined();
    expect(style2.sunDirection.isAlmostEqual(style1.sunDirection)).toBe(true);
  });

  it("should read sun direction from json", () => {
    const props = { ...styleProps };
    const sunDir = new Vector3d(1, 0, 0.5);
    props.jsonProperties = { styles: { sceneLights: { sunDir } } };

    const style = new DisplayStyle3dState(props, imodel);
    expect(style.sunDirection).not.toBeUndefined();
    expect(style.sunDirection.x).toBe(sunDir.x);
    expect(style.sunDirection.y).toBe(sunDir.y);
    expect(style.sunDirection.z).toBe(sunDir.z);
  });

  it("should use iModel extents for thematic height range if unspecified", () => {
    const style = new DisplayStyle3dState(styleProps, imodel);
    style.settings.applyOverrides({ thematic: { displayMode: ThematicDisplayMode.Height, range: [1, 100] } });
    expect(style.settings.thematic.range.low).toBe(1);
    expect(style.settings.thematic.range.high).toBe(100);

    style.settings.applyOverrides({ thematic: { displayMode: ThematicDisplayMode.Height } });
    expect(style.settings.thematic.range.low).toBe(imodel.projectExtents.zLow);
    expect(style.settings.thematic.range.high).toBe(imodel.projectExtents.zHigh);

    style.settings.applyOverrides({ thematic: { displayMode: ThematicDisplayMode.Slope } });
    expect(style.settings.thematic.range.isNull).toBe(true);
  });

  it("should override selected settings", async () => {
    const style = new DisplayStyle3dState(styleProps, imodel);
    const test = (overrides: DisplayStyle3dSettingsProps, changed?: DisplayStyle3dSettingsProps) => {
      const originalSettings = { ...style.settings.toJSON() };
      style.settings.applyOverrides(overrides);
      const output = style.settings.toJSON();

      const expected = { ...overrides, changed };
      for (const key of Object.keys(expected) as Array<keyof DisplayStyle3dSettingsProps>)
        expect(output[key]).toEqual(expected[key]);

      for (const key of Object.keys(output) as Array<keyof DisplayStyle3dSettingsProps>)
        if (undefined === expected[key])
          expect(output[key]).toEqual(originalSettings[key]);

      if (undefined !== expected.contextRealityModels)
        compareRealityModels(style, expected);

      if (undefined !== expected.scheduleScript)
        compareScheduleScripts(style, expected);
    };

    function compareRealityModels(style3d: DisplayStyle3dState, expected: DisplayStyle3dSettingsProps): void {
      const models: ContextRealityModelState[] = [];
      style3d.forEachRealityModel((model) => models.push(model));
      if (undefined !== expected.contextRealityModels) {
        expect(models.length).toBe(expected.contextRealityModels.length);
        for (let i = 0; i < models.length; i++) {
          const a = models[i];
          const e = expected.contextRealityModels[i];
          expect(a.name).toBe(e.name);
          expect(a.url).toBe(e.tilesetUrl);
          expect(a.orbitGtBlob).toBe(e.orbitGtBlob);
          expect(a.realityDataId).toBe(e.realityDataId);
          expect(a.description).toBe(e.description);
          expect(a.treeRef).not.toBeUndefined();

          expect(undefined === a.classifiers).toBe(undefined === e.classifiers);
          if (undefined !== a.classifiers && undefined !== e.classifiers)
            expect(a.classifiers.size).toBe(e.classifiers.length);

          expect(undefined === a.planarClipMaskSettings).toBe(undefined === e.planarClipMask);
          if (undefined !== a.planarClipMaskSettings && undefined !== e.planarClipMask)
            expect(a.planarClipMaskSettings.equals(PlanarClipMaskSettings.fromJSON(e.planarClipMask))).toBe(true);

          const foundIndex = style3d.settings.contextRealityModels.models.findIndex((x) => x.url === a.url);
          expect(foundIndex).toBe(i);
        }
        // Detach all.
        style3d.settings.contextRealityModels.clear();
        style3d.forEachRealityModel((_model) => expect(false).toBe(true));
      } else {
        expect(models.length).toBe(0);
      }
    }

    function compareScheduleScripts(style3d: DisplayStyle3dState, expected: DisplayStyle3dSettingsProps): void {
      if (undefined !== style3d.scheduleScript) {
        expect(JSON.stringify(style3d.scheduleScript.toJSON())).toBe(JSON.stringify(expected.scheduleScript));
      } else {
        expect(expected.scheduleScript).toBeUndefined();
      }
    }

    // Note that each test adds some new settings to our display style. This allows us to test that settings not specified in overrides retain their previous values.
    test({
      backgroundMap: {
        groundBias: 84,
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- testing backgroundMap override round-trip
        providerData: { mapType: BackgroundMapType.Street },
        applyTerrain: true,
        terrainSettings: { exaggeration: 0.5, heightOriginMode: 1 },
        planarClipMask: { mode: PlanarClipMaskMode.IncludeSubCategories, modelIds: CompressedId64Set.compressArray(["0x123", "0x456"]), transparency: .5, subCategoryOrElementIds: CompressedId64Set.compressArray(["0x123", "0x456"]), priority: 0 },
      },
    });

    test({ planProjections: { "0x8": { elevation: 2, transparency: 0.25, overlay: true, enforceDisplayPriority: true } } });
    test({
      environment: {
        sky: { ...SkyGradient.defaults.toJSON(), display: false, twoColor: true },
        ground: { ...GroundPlane.defaults.toJSON(), display: true },
        atmosphere: { ...Atmosphere.Settings.defaults.toJSON(), display: false },
      },
    });

    test({
      contextRealityModels: [{
        tilesetUrl: "bing.com",
        name: "bing",
        description: "an unpopular search engine",
        classifiers: [{
          modelId: "0x321",
          expand: 1.5,
          flags: {
            inside: SpatialClassifierInsideDisplay.Dimmed,
            outside: SpatialClassifierOutsideDisplay.On,
            isVolumeClassifier: false,
          },
          name: "bing",
          isActive: true,
        }],
      },
      {
        tilesetUrl: "google.com",
        name: "google",
        description: "a popular search engine",

        classifiers: [{
          modelId: "0x321",
          expand: 1.5,
          flags: {
            inside: SpatialClassifierInsideDisplay.Dimmed,
            outside: SpatialClassifierOutsideDisplay.On,
            isVolumeClassifier: false,
          },
          name: "google",
          isActive: true,
        }],
      },
      ],
    });

    test({
      scheduleScript: [{
        modelId: "0xadf",
        realityModelUrl: "askjeeves.com",
        elementTimelines: [{
          batchId: 54,
          elementIds: ["0x1", "0x2", "0x3", "0x4"],
        }],
      }],
    });

    test({
      thematic: {
        displayMode: ThematicDisplayMode.Slope,
        axis: [0, 0.5, 1],
        range: [12, 24],
        sunDirection: [0, 1, 0],
        gradientSettings: {
          mode: 1,
          colorScheme: 1,
          stepCount: 3,
          marginColor: ColorByName.pink,
          colorMix: 0.333,
        },
      },
    });

    test({
      backgroundMap: {
        groundBias: 42,
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- testing backgroundMap override round-trip
        providerData: { mapType: BackgroundMapType.Aerial },
        terrainSettings: { exaggeration: 0.2, heightOriginMode: 0 },
      },
    });

    test({ planProjections: { "0x9": { elevation: 3, transparency: 0.75, overlay: true, enforceDisplayPriority: true } } });
    test({
      environment: {
        sky: { ...SkyGradient.defaults.toJSON(), display: true, twoColor: true },
        ground: { ...GroundPlane.defaults.toJSON(), display: false },
        atmosphere: { ...Atmosphere.Settings.defaults.toJSON(), display: false },
      },
    });

    test({
      contextRealityModels: [{
        tilesetUrl: "google.com",
        name: "google",
        description: "a popular search engine",
        planarClipMask: { mode: PlanarClipMaskMode.IncludeSubCategories, modelIds: CompressedId64Set.compressArray(["0x123", "0x456"]), transparency: .5, subCategoryOrElementIds: CompressedId64Set.compressArray(["0x123", "0x456"]), priority: 1024 },
        classifiers: [{
          modelId: "0x123",
          expand: 0.5,
          flags: {
            inside: SpatialClassifierInsideDisplay.Off,
            outside: SpatialClassifierOutsideDisplay.Dimmed,
            isVolumeClassifier: true,
          },
          name: "google",
          isActive: false,
        }],
      }],
    });

    test({
      scheduleScript: [{
        modelId: "0xfda",
        realityModelUrl: "altavista.com",
        elementTimelines: [{
          batchId: 45,
          elementIds: ["0xa", "0xb"],
        }],
      }],
    });

    // Also, while we have one constructed, test creation with reality model and script.
    const newStyle = new DisplayStyle3dState(style.toJSON(), imodel);
    userToken = azuriteUsers.readWrite;
    const s2 = await imodel.views.viewStoreWriter.addDisplayStyle({ name: "newStyle", className: newStyle.classFullName, settings: newStyle.settings.toJSON() });
    expect(s2).not.toBeUndefined();

    await newStyle.load();
    expect(newStyle.equals(style)).toBe(true);
    compareRealityModels(newStyle, style.settings.toJSON());
    compareScheduleScripts(newStyle, style.settings.toJSON());
  });
});
