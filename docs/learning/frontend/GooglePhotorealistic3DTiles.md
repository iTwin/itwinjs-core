# Google Photorealistic 3D Tiles in iTwin.js

iTwin.js supports displaying Google Photorealistic 3D Tiles via the class [Google3dTilesProvider]($frontend). This provider handles authentication, tile loading, and attribution display.

Here is an example of how to use the new provider by supplying an API key:

```ts
[[include:GooglePhotorealistic3dTiles_providerApiKey]]
```

Instead of an API key, you can also supply a `getAuthToken` function:

```ts
[[include:GooglePhotorealistic3dTiles_providerGetAuthToken]]
```

The API key or token is sent only to `https://tile.googleapis.com`. A reality model using this provider with any other tileset URL fails to load, without a request being sent. Use [getGoogle3dTilesUrl]($frontend) to obtain the correct URL. `MapLayerFormatRegistry.trustedCredentialsOrigins` does not apply to this provider; to load the tiles through a proxy, register your own [RealityDataSourceProvider]($frontend).

You can also use the [Google3dTilesProviderOptions]($frontend) `showCreditsOnScreen` flag to control the display of the data attributions on-screen. It is set to `true` by default.

![Google Photorealistic 3D Tiles - Exton](./google-photorealistic-3d-tiles-1.jpg "Google Photorealistic 3D Tiles - Exton")

![Google Photorealistic 3D Tiles - Philadelphia](./google-photorealistic-3d-tiles-2.jpg "Google Photorealistic 3D Tiles - Philadelphia")
