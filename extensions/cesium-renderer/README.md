# @itwin/cesium-renderer

Copyright © Bentley Systems, Incorporated. All rights reserved. See LICENSE.md for license terms and full copyright notice.

## Description

The __@itwin/cesium-renderer__ package provides an alternative CesiumJS-based renderer for iTwin.js.

## Documentation

See the [iTwin.js](https://www.itwinjs.org) and [CesiumJS](https://cesium.com/learn/cesiumjs/ref-doc/) documentation for more information.

## Running the Example

1. Follow the instructions on [how to run display-test-app](https://github.com/iTwin/itwinjs-core/tree/master/test-apps/display-test-app#getting-started)
2. Set the environment variable `IMJS_USE_CESIUM=1`
3. Click the star-shaped icon in the top toolbar of the UI.
4. Observe that the Cesium globe renders. Some test decorations are rendered on top of it. The globe's imagery comes from Cesium ion: set `IMJS_CESIUM_ION_KEY` to a valid access token, or the globe will not draw.
5. To control the Cesium camera you can use the following keyboard shortcuts:
    1. Press `ctrl` + `w`, `a`, `s`, `d` to move in and out and rotate
    2. Press `ctrl` + arrow keys to pan
6. The default iTwin.js mouse controls (wheel zoom, middle-drag pan, etc.) also drive the Cesium camera.

## Experimental: drawing an iModel's published tileset

With the Cesium render system, `initializeFrontendTiles` from `@itwin/frontend-tiles` can hand each iModel's published tileset to Cesium to stream and draw:

```ts
initializeFrontendTiles({
  computeSpatialTilesetBaseUrl: async (iModel) => /* base URL of the iModel's tileset, or undefined */,
  createTilesetGraphic: createCesiumTilesetGraphic, // from @itwin/cesium-renderer
});
```

- The tileset must be the one published for CesiumJS: 3D Tiles with glTF tile content, located in ECEF. A tileset published for iTwin.js's own renderer is rejected, and the iModel is drawn as if it had no tileset.
- `computeSpatialTilesetBaseUrl` is required; the mesh export service is not yet queried for tilesets in this format. Query parameters on the base URL are kept when requesting the tileset and its tiles.
- The tileset is part of the viewport's scene: it appears in every spatial view of the iModel, and Fit View uses its bounds.
- The whole tileset is always drawn, regardless of the models and categories the view displays.
- Elements in the tileset can be located and selected, and supply tooltips. This needs a CesiumJS version with `Scene.pickRegion`. Elements that are not locatable are not skipped, and nothing is highlighted yet.
- An iModel that is not geolocated is placed with the center of its project extents at 0 latitude, 0 longitude, where tilesets published from such iModels are located.

In display-test-app, set `IMJS_USE_CESIUM=1` and point `IMJS_FRONTEND_TILES_URL_TEMPLATE` at such a tileset.

### Adding a tileset directly

`attachCesiumTileset(viewport, { url, modelMatrix?, zoomTo? })` adds a 3D Tiles tileset directly to the Cesium scene behind one viewport, outside of the viewport's scene. `modelMatrix` defaults to identity, since published iModel tilesets are already in ECEF. `zoomTo` zooms the viewport to the tileset. It returns a function that removes the tileset.
