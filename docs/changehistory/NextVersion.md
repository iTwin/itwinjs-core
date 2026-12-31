---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Frontend](#frontend)
    - [Closing a briefcase](#closing-a-briefcase)
    - [Tooltip HTML formatting](#tooltip-html-formatting)
    - [Cesium ion imagery map layers](#cesium-ion-imagery-map-layers)
    - [ArcGIS Enterprise OAuth origin validation](#arcgis-enterprise-oauth-origin-validation)
    - [ArcGIS token generator origin and HTTPS validation](#arcgis-token-generator-origin-and-https-validation)
    - [ArcGIS token cache isolation across clients and user sessions](#arcgis-token-cache-isolation-across-clients-and-user-sessions)
    - [Map layer custom query parameter origin scoping](#map-layer-custom-query-parameter-origin-scoping)
    - [Linked iModel display fixes](#linked-imodel-display-fixes)
    - [View flags required by shadows, masks, and map draping](#view-flags-required-by-shadows-masks-and-map-draping)
    - [Model clips with an outside clip color](#model-clips-with-an-outside-clip-color)
    - [Flashing additional elements](#flashing-additional-elements)
    - [Planar regions with holes in graphic builders](#planar-regions-with-holes-in-graphic-builders)
    - [Custom iMdl worker URL](#custom-imdl-worker-url)
  - [Backend](#backend)
    - [Channel checks after a channel root changes](#channel-checks-after-a-channel-root-changes)
    - [Bulk ElementAspect operations](#bulk-elementaspect-operations)
    - [Sheet prototypes](#sheet-prototypes)
    - [Notification when local changes are discarded](#notification-when-local-changes-are-discarded)
    - [Versioned settings for organizations, iTwins, and iModels](#versioned-settings-for-organizations-itwins-and-imodels)
    - [Missing elements in tooltip and element graphics requests](#missing-elements-in-tooltip-and-element-graphics-requests)
  - [Common](#common)
    - [Multiple iModel settings container error](#multiple-imodel-settings-container-error)
    - [RPC rejection logging](#rpc-rejection-logging)
  - [API deprecations](#api-deprecations)
    - [Viewport-scoped feature overrides](#viewport-scoped-feature-overrides)
    - [Connection-aware element tools](#connection-aware-element-tools)
    - [IModelHost settings workspace methods](#imodelhost-settings-workspace-methods)
  - [Breaking changes](#breaking-changes)
    - [Map service credentials restricted to official origins](#map-service-credentials-restricted-to-official-origins)
    - [Settings container versioning rollout](#settings-container-versioning-rollout)

## Frontend

### Closing a briefcase

Overlapping calls to [BriefcaseConnection.close]($frontend) now wait for the same operation and receive the same result. Use [BriefcaseConnection.isClosing]($frontend) to avoid starting work during cleanup. Check `isClosing || isClosed` before using the connection: `isClosed` remains false while the editing scope exits, then becomes true before the backend finishes closing.

### Tooltip HTML formatting

Map-layer tooltips and element tooltips built by `IModelApp.formatElementToolTip` now keep only static formatting markup: headings, paragraphs, lists, tables and inline emphasis. Links, images and other media, disclosure widgets, form controls, inline styles, and attributes such as `class`, `title`, `tabindex` and `border` are removed; the text inside a removed element is kept.

WMS `GetFeatureInfo` responses are displayed as formatted HTML only when the response `Content-Type` is `text/html` or `application/xhtml+xml`. Responses with any other or no `Content-Type`, such as `text/plain` or GML, are displayed as literal text.

[IModelApp.makeLogoCard]($frontend) is unchanged. See [Server-supplied text](../learning/frontend/MapLayersAndBasemaps.md#server-supplied-text) for details.

### Cesium ion imagery map layers

You can now attach Cesium ion-hosted TMS raster imagery (such as Sentinel-2, asset `3954`) as a map layer using `formatId: "CesiumIonImagery"` and `url: "$CesiumIonAsset=<assetId>:"`.

- Authentication is resolved at load time from [TileAdmin.Props.cesiumAccess]($frontend) or [TileAdmin.Props.cesiumIonKey]($frontend).
- Only Cesium ion-hosted `IMAGERY` assets using Web Mercator (`mercator`) or Geodetic (`geodetic`) tiling profiles are supported; third-party services proxied through Cesium ion and custom projections (`profile="none"`) are not supported.
- [CesiumAssetEndpoint]($frontend) adds `@alpha` optional metadata fields (`type` and `attributions`) and [ImageryMapLayerFormatId]($common) includes `"CesiumIonImagery"`.

### ArcGIS Enterprise OAuth origin validation

`@itwin/map-layers-auth` now requires ArcGIS Enterprise `tokenServicesUrl` metadata to match a configured `ArcGisEnterpriseClientId` entry, never point to ArcGIS Online, and match the map layer URL's origin by default. Cached OAuth tokens are no longer returned to untrusted cross-origin map servers that advertise another portal's `tokenServicesUrl`.

If your ArcGIS Enterprise deployment federates an ArcGIS Server on a separate origin from the Enterprise portal, list the trusted server origin(s) in `ArcGisEnterpriseClientId.allowedServiceOrigins`:

```ts
const enterpriseClientIds = [{
  serviceBaseUrl: "https://portal.example.com/portal",
  clientId: myPortalClientId,
  allowedServiceOrigins: ["https://gisserver.example.com"],
}];
```

### ArcGIS token generator origin and HTTPS validation

`@itwin/map-layers-auth` now validates the `tokenServicesUrl` advertised by an ArcGIS service's `/rest/info` endpoint before `POST`ing username and password credentials in `ArcGisTokenGenerator`:

- `tokenServicesUrl` must use `https:` (plain `http:` is permitted only for loopback addresses `localhost`, `127.0.0.1` and `[::1]` when the service URL itself uses `http:`), must not include embedded credentials, and is fetched with `redirect: "error"`.
- Cross-origin `tokenServicesUrl` destinations are rejected by default unless their origin is explicitly listed in `ArcGisAccessClient.trustedTokenServiceOrigins` (or `ArcGisOAuthConfig.trustedTokenServiceOrigins`).

```ts
const accessClient = new ArcGisAccessClient();
accessClient.trustedTokenServiceOrigins = ["https://portal.example.com"];
```

### ArcGIS token cache isolation across clients and user sessions

`ArcGisAccessClient` in `@itwin/map-layers-auth` now isolates cached legacy and OAuth2 bearer tokens per client instance instead of sharing process-global static caches across clients:

- Legacy username/password token lookups now verify the supplied password against a per-instance salted SHA-256 verifier before returning a cached token, and invalidate the cached entry if a different password is supplied.
- OAuth2 tokens are now cached strictly in memory for the owning `ArcGisAccessClient` instance (never persisted to `sessionStorage` or `localStorage`), and OAuth2 redirect `state` values are bound to a per-initialization session nonce so delayed popups from an earlier session are ignored.
- `ArcGisAccessClient.initialize`, `ArcGisAccessClient.unInitialize`, and the new `@beta` `ArcGisAccessClient.clearTokens` method clear all legacy and OAuth2 tokens owned by the client (including in-flight token requests) and purge any legacy `"arcGisOAuth"` browser storage entries. Call `unInitialize` or `clearTokens` when signing out or switching application accounts.

### Map layer custom query parameter origin scoping

Custom query parameters configured on a map layer ([ImageMapLayerSettings.queryParams]($common) and the deprecated `unsavedQueryParams`) are now appended only when the request URL uses `http:` or `https:` and shares the configured map layer URL's origin, or when the destination origin is explicitly listed in [MapLayerFormatRegistry.trustedCredentialsOrigins]($frontend).

Previously, metadata-advertised cross-origin URLs — such as WMTS `ResourceURL` templates, OGC API Features `collections` links, or cross-origin ArcGIS service sub-URLs — received the layer's custom query parameters automatically, which could disclose API keys or tokens embedded in `queryParams` to untrusted hosts.

If a legitimate deployment serves tiles or collections from a separate CDN or federated host that requires the layer's custom query parameters, add that origin to [MapLayerFormatRegistry.trustedCredentialsOrigins]($frontend):

```ts
IModelApp.mapLayerFormatRegistry.trustedCredentialsOrigins = ["https://tiles-cdn.example.com"];
```

### Linked iModel display fixes

Linked iModels now display with their own settings in several cases where the primary iModel's settings were previously used:

- A linked iModel's [IModelDisplayOverrides.clipStyle]($frontend) and `clipVolume` view flag now control its clip colors and which of its tiles the view clip culls.
- A linked iModel's contours are now drawn with its own intervals, colors, and widths.
- Planar clip masks in priority mode now include the visible models of linked iModels.
- Planar clip masks produced from a linked iModel's models now use that iModel's category and element visibility.
- When more than one reality model has an active volume classifier, only the classifier that takes precedence classifies.

### View flags required by shadows, masks, and map draping

Solar shadows, planar classification and clip masks, and background map draping are each rendered with view flags they require - for example, shadows are rendered without transparency or edges. Previously, a reference's or model's view flag overrides, including those of reality models, could undo these flags. For example, translucent reality model geometry cast no shadows. The required flags now always apply, so:

- Translucent geometry of reality models and of models whose view flag overrides enable transparency now casts shadows.
- Reality models used as planar clip masks are drawn into the mask without textures or lighting.
- A model whose view flag overrides set the wireframe render mode now casts shadows from its surfaces.

The display of these models in the view itself is unchanged.

### Model clips with an outside clip color

When the [ClipStyle.outsideColor]($common) is defined, geometry outside a [ModelClipGroup]($common)'s clip is now drawn in that color. Previously, the model's clip was not applied at all, so the geometry was drawn as if unclipped.

### Flashing additional elements

[Viewport.setAdditionalFlashedElements]($frontend) flashes a set of elements from the same iModel alongside [Viewport.flashedElement]($frontend), for example all members of the assembly containing the element under the cursor. Because these elements are usually determined asynchronously, call it from an [Viewport.onFlashedElementChanged]($frontend) listener and pass the flashed element you computed them for; the request is ignored if a different element is flashed by then. The additional elements are cleared whenever `flashedElement` changes, and new elements are drawn at the current flash intensity. If `flashedElement` changes to one of the additional elements, the flash continues instead of restarting.

```ts
viewport.onFlashedElementChanged.addListener(async () => {
  const flashed = viewport.flashedElement;
  if (flashed)
    viewport.setAdditionalFlashedElements(flashed, await getAssemblyMembers(flashed));
});
```

### Planar regions with holes in graphic builders

[GraphicAssembler.addRegion]($frontend) adds any planar region to a [GraphicBuilder]($frontend) or [GraphicDescriptionBuilder]($frontend), including a [ParityRegion]($core-geometry), which can have holes, and a [UnionRegion]($core-geometry), made of multiple separate areas. Previously only a single [Loop]($core-geometry) could be added, via [GraphicAssembler.addLoop]($frontend). The new [GraphicRegion]($frontend) primitive (`{ type: "region", region }`) lets you pass a parity or union region to [GraphicAssembler.addPrimitive]($frontend) too.

### Custom iMdl worker URL

[TileAdmin.Props.imdlWorkerUrl]($frontend) (`@beta`) lets applications specify an explicit URL for the iMdl tile parser web worker script (`parse-imdl-worker.js`) instead of loading it from `${IModelApp.publicPath}scripts/parse-imdl-worker.js`. This allows bundlers and hosts to serve the worker script from a content-hashed, immutable URL for long-term caching.

## Backend

### Channel checks after a channel root changes

[ChannelControl]($backend) now re-evaluates which channel a model belongs to as soon as a channel root is created, changed or removed. This applies to [ChannelControl.makeChannelRoot]($backend) and to inserting, updating or deleting a [ChannelRootAspect]($backend) directly, and also when such a change is abandoned, undone or redone.

Previously, a model that had already been written to, or had already been rejected, could keep that outcome for the rest of the session, and the change only took effect once the iModel was reopened. Now:

- Writes to a model that is now in a channel that is not allowed are rejected with a channel constraint error straight away.
- Writes to a model that is now in an allowed channel are accepted straight away.

If your application makes an existing element a channel root, or changes the channel key of an existing channel root, and then keeps editing the models below it, call [ChannelControl.addAllowedChannel]($backend) with the new channel key first.

### Bulk ElementAspect operations

The new `@beta` [EditTxn.insertAspects]($backend), [EditTxn.updateAspects]($backend) and [EditTxn.deleteAspects]($backend) methods write many [ElementAspect]($backend)s in one call. The aspects can belong to any number of elements and classes. Each owning element is updated once per call instead of once per aspect, which makes these methods faster than calling [EditTxn.insertAspect]($backend), [EditTxn.updateAspect]($backend) or [EditTxn.deleteAspect]($backend) for each aspect, especially when an element has several aspects. The single-aspect methods now use the same native implementation and still throw an [IModelError]($common).

Each bulk method validates its input and calls the per-aspect `onInsert`, `onUpdate` or `onDelete` handlers before it writes anything, and throws on the first problem: an [ITwinError]($bentley) for invalid input, or the unchanged exception of a handler. The handlers before the problem have already run, so the caller must call [EditTxn.abandonChanges]($backend) when one of these methods throws anything. Unlike [EditTxn.updateAspect]($backend), `updateAspects` by default requires the complete props of each aspect: every property that is not in the props is set to undefined. Pass `{ incremental: true }` to keep the stored values of the properties that are not in the props, like `updateAspect` does.

Aspect ids passed to the bulk methods, and to [EditTxn.updateAspect]($backend) and [EditTxn.deleteAspect]($backend), must now be well-formed [Id64String]($bentley)s, such as `"0x1a"`. Ids with leading zeros, uppercase digits or a decimal value were previously accepted by `updateAspect` and `deleteAspect`, and are now rejected. Use [Id64.fromString]($bentley) to normalize them.
Prefer the bulk methods even for a single aspect: a call with one aspect costs the same as the matching single-aspect method. For `updateAspects`, use the default mode when the complete aspect is available, and `{ incremental: true }` when only the changed properties are.

```ts
const ids = txn.insertAspects(aspectProps);
txn.updateAspects(ids.map((id, i) => ({ ...aspectProps[i], id, label: "updated" })));
txn.deleteAspects(ids);
```

The per-aspect `onInsert`, `onUpdate`, `onDelete` and matching post-handlers of [ElementAspect]($backend) are still called for every aspect. `onDelete` and `onDeleted` now also receive the owning element in [OnAspectIdArg.elementId]($backend).

See [Bulk ElementAspect Operations]($docs/learning/backend/BulkElementAspects.md) for details.

### Sheet prototypes

BisCore 01.00.27 introduces reusable sheet layouts. The new `@beta` [SheetPrototype]($backend) and [SheetBorderPrototype]($backend) classes are [DefinitionElement]($backend)s, so they live in a [DefinitionModel]($backend) and can be shared through catalogs:

- A `SheetPrototype` records the scale, height and width of the sheets created from it. It is sub-modeled by a [SheetModel]($backend) holding the content to copy onto each new sheet, and may reference a `SheetBorderPrototype` through its `border` property.
- A `SheetBorderPrototype` is sub-modeled by a [DrawingModel]($backend) holding the border and title-block graphics.
- A [Sheet]($backend) records the prototype it was created from in the new [SheetProps.sheetPrototype]($common) property.

`SheetPrototype.insert` and `SheetBorderPrototype.insert` insert the element together with its template sub-model. Both require the iModel to contain BisCore 01.00.27 or newer and throw otherwise.

```ts
const borderId = SheetBorderPrototype.insert(txn, { definitionModelId, height: 0.594, width: 0.841 });
const prototypeId = SheetPrototype.insert(txn, { definitionModelId, height: 0.594, width: 0.841, scale: 50, borderId });
// borderId and prototypeId are also the Ids of the sub-models to populate.
```

Related behavior changes:

- [EditTxn.deleteDefinitionElements]($backend) now deletes an unused definition element that has a sub-model together with that sub-model's contents; previously the call threw. This does not apply to a [DefinitionContainer]($backend), whose sub-model must still be deleted explicitly. A definition is kept, and returned as in use, while something outside the requested set references its sub-model's contents.
- `deleteDefinitionElements` now keeps a definition element of any class that is still in use, and repeats until nothing more can be deleted, so a requested definition whose last reference came from another deleted definition is deleted in the same call.
- [ElementTreeDeleter]($backend) no longer deletes the sub-model of a definition element that is still in use.
- [ViewCreator2d]($frontend) sizes the sheet of a view of a prototype's `SheetModel` from the `SheetPrototype`.

See [SheetPrototype](../bis/domains/drawings-sheets.md#sheetprototype) for the data model.

### Notification when local changes are discarded

The new [TxnManager.onChangesDiscarded]($backend) event *(beta)* is raised after [BriefcaseDb.discardChanges]($backend) permanently discards all of a briefcase's local (unpushed) changes. Applications that keep their own local data tied to those changes can use it to clean that data up. The event receives the parent changeset the briefcase was reverted to. Frontend applications receive the same notification through [BriefcaseTxns.onChangesDiscarded]($frontend).

```ts
briefcase.txns.onChangesDiscarded.addListener((parentChangeset) => {
  deleteUnpushedLocalResults(briefcase, parentChangeset);
});
```

### Versioned settings for organizations, iTwins, and iModels

Cloud settings containers now keep a version history, and iModels can store cloud settings outside the iModel file. Previously, every cloud settings save overwrote `settings-db:0.0.0` in place, and iModel settings required editing the iModel itself.

A new `@beta` overload of [IModelHost.getITwinWorkspace]($backend) accepts [GetITwinWorkspaceArgs]($backend) (`{ iTwinId, iModelId? }`, a type alias of [SettingsScope]($backend)) alongside the `iTwinId` string shorthand. It returns a caller-owned [OwnedWorkspace]($backend) (`using` via `[Symbol.dispose]()`) that resolves settings from iModel ([SettingsPriority.iModel]($backend)), iTwin ([SettingsPriority.iTwin]($backend)), organization ([SettingsPriority.organization]($backend)), and [IModelHost.appWorkspace]($backend). Cloud and iModel-embedded settings stay separate. [IModelDb.workspace]($backend) does not load cloud iModel settings, and `getITwinWorkspace` does not read iModel-embedded settings or register GCS databases. Keep existing GCS settings in `appWorkspace` or the iModel, and see [Moving settings out of an iModel]($docs/learning/backend/Workspace.md#moving-settings-out-of-an-imodel).

The new `@beta` [WorkspaceEditor.saveSettingDictionary]($backend) ([SaveSettingDictionaryArgs]($backend)) and [WorkspaceEditor.deleteSettingDictionary]($backend) ([DeleteSettingDictionaryArgs]($backend)) methods update an iTwin or iModel settings container. Both need `settings_write` on the iTwin, not an iModel lock or changeset.

```ts
await WorkspaceEditor.saveSettingDictionary({
  iTwinId,
  iModelId,
  name: "myApp",
  settings: { "myApp/treePrice": 420 },
});

using workspace = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
const price = workspace.settings.getNumber("myApp/treePrice"); // 420

await WorkspaceEditor.deleteSettingDictionary({ iTwinId, iModelId, name: "myApp" });
```

Each save or delete that changes a dictionary publishes a new immutable version under one write lock, with same-process calls serialized per scope. The first publish (for a new container or an existing `0.0.0` container) is always `1.0.0`. Later changes increment by `versionType` (`"patch"` by default, `"minor"`, or `"major"`). Unchanged saves and deletes of absent dictionaries publish nothing. `getITwinWorkspace` loads the latest published version of each container (containers with only `0.0.0` still load).

See [Workspaces and settings]($docs/learning/backend/Workspace.md#itwin-and-imodel-settings) for full details.

### Missing elements in tooltip and element graphics requests

Requesting a tooltip for an element that no longer exists, for example one deleted while a hover was pending, now returns an empty tooltip instead of rejecting with `IModelStatus.NotFound`. [ViewManager.getElementToolTip]($frontend) returns an empty string for an empty tooltip, and AccuSnap no longer opens an empty tooltip.

[IModelDb.generateElementGraphics]($backend) now rejects a request for a missing element with `IModelStatus.NotFound` instead of `IModelStatus.BadRequest`, matching other missing-element lookups. Code that checks for `IModelStatus.BadRequest` to detect a missing element should check for `IModelStatus.NotFound`.

## Common

### Multiple iModel settings container error

Added `"multiple-imodel-settings-containers"` and optional `iModelId` to the `@beta` [ITwinSettingsError]($common). Settings discovery throws this error when an iModel has multiple settings containers in the same iTwin.

### RPC rejection logging

The backend logs an RPC operation rejected with `IModelStatus.NotFound`, `IModelStatus.NoContent` or `RpcNotFoundResponse` at warning level instead of error level, and no longer records it as a tracing exception. Web backends also log the `RpcInterface.backend.error` message for these rejections at warning level. These rejections are routine, for example when the frontend asks for an element deleted while the request was in flight. Other rejections are still logged as errors.

The `"Error in RPC operation"` log metadata now includes the rejection's `errorNumber` and `statusCategory`, when available, so logging hosts can filter or route rejections without matching error messages.

## API deprecations

### Viewport-scoped feature overrides

[FeatureOverrideProvider]($frontend) and the viewport methods for managing these providers are deprecated. Implement the `@beta` [IModelDisplayReferenceFeatureOverrideProvider]($frontend) instead, and add or remove it using [IModelDisplayReference.featureOverrideProviders]($frontend). Call [IModelDisplayReference.invalidateSymbologyOverrides]($frontend) when the provider's state changes.

The new callback receives the display reference instead of the viewport. If the provider needs viewport-specific state, retain access to the appropriate viewport separately. A provider belongs to a particular reference: unlike the legacy viewport provider, it does not automatically follow changes to the viewport's primary reference. Manage registration and cleanup when references change.

[EmphasizeElements]($frontend) is deprecated in favor of the `@beta` [EmphasizeIModelElements]($frontend). Pass the desired reference, such as `viewport.primaryIModelRef`, to its `getOrCreate`, `get`, or `clear` methods. Most instance methods use the reference associated with the provider and no longer take a viewport; methods operating on a selection set take a reference.

The legacy frontend-devtools emphasis and isolation tools are deprecated in favor of reference-scoped tools. The replacements act on all displayed iModels; see the frontend-devtools README for their key-ins. Subclasses of `EmphasizeElementsTool` can migrate to `EmphasizeIModelElementsTool` and operate on the display references in the supplied viewport.

### Connection-aware element tools

The following legacy classes are deprecated in favor of `@beta` replacements:

| Deprecated | Replacement |
| --- | --- |
| [ElementAgenda]($frontend) | [MultiIModelElementAgenda]($frontend) |
| [ElementSetTool]($frontend) | [MultiIModelElementSetTool]($frontend) |
| [TransformElementsTool]($editor-frontend) | [TransformElementsToolBase]($editor-frontend) |
| [ModifyElementTool]($editor-frontend) | [ModifyElementToolBase]($editor-frontend) |
| [ModifyElementWithDynamicsTool]($editor-frontend) | [ModifyElementWithDynamicsToolBase]($editor-frontend) |

The new tool bases select only the primary iModel by default. Override `allowExternalIModels` to accept linked inputs, for example to copy from a link or use a linked element as a read-only cutting element. Linked iModels are not assumed writable; tools that edit them must validate that explicitly. The default transform and modify dynamics operate on primary-iModel elements.

An agenda entry is identified by its iModel connection and element Id. The `elements` array contains Ids from all connections in operation order and must not be modified directly. For linked-aware operations, use `getEntries` or `getEntry` to obtain the retained references, and `getElementIds` to iterate a particular connection's Ids. `getOperationSets` groups Ids by connection and uses that connection's first retained reference's transform; it does not distinguish multiple placements of the same connection. Reference transforms are relative to their parent views. Unqualified Ids and connection arguments omitted from `getElementIds` or `compressIds` refer to the agenda's primary iModel.

When migrating editor tools, manage edit-command startup and saving through `beginChanges` and `endChanges`, or preserve equivalent logic in a `processAgenda` override. The new transform base requires implementations of both `transformAgenda` and `transformAndCopyAgenda`, and replaces the copy agenda after `endChanges`. For a selection-set operation, it replaces or clears the primary selection and clears selections in the target view's other iModels. Modify-tool acceptance is cached by connection and Id; pass the connection through custom filtering and update any subclass cache that depended on the old `_checkedIds` shape. A dynamics tool's custom feature override callback must accept a display reference instead of a viewport.

When group selection is enabled, assembly query failures now propagate instead of returning a potentially incomplete group.

[SelectionTool]($frontend) selects elements from linked iModels when the `@beta` [ToolSettings.selectionToolAllowExternalIModels]($frontend) is `true`; it is `false` by default, so existing behavior is unchanged. When enabled, the tool calls the `@beta` [SelectionTool.processMultiSelections]($frontend), which receives the Ids grouped by iModel and calls [SelectionTool.updateMultiSelections]($frontend), instead of [SelectionTool.processSelection]($frontend) and [SelectionTool.updateSelection]($frontend). Subclasses that customize selection should override `processMultiSelections`. The `@beta` `MultiIModelSelectionTool` was removed; enable the setting and use [SelectionTool]($frontend) instead. Its map-based `processSelection` and `updateSelection` methods correspond to `processMultiSelections` and `updateMultiSelections`.

### IModelHost settings workspace methods

Deprecated `@beta` methods on [IModelHost]($backend):

- `IModelHost.getITwinWorkspace(props)`: use [IModelHost.getITwinWorkspace]($backend) with `{ iTwinId, iModelId? }`. For offline startup, store container lists and tokens in your [BlobContainer.service]($backend) client (with database blocks in the local Cloud SQLite cache). To inspect an older version, use [Workspace.getWorkspaceDb]($backend). This overload still loads the supplied [WorkspaceDbSettingsProps]($backend) directly.
- `IModelHost.saveSettingDictionary(iTwinId, name, settings)`: use [WorkspaceEditor.saveSettingDictionary]($backend) with `{ iTwinId, name, settings }`.
- `IModelHost.deleteSettingDictionary(iTwinId, name)`: use [WorkspaceEditor.deleteSettingDictionary]($backend) with `{ iTwinId, name }`.

Both deprecated write methods forward to their replacements and follow the same publishing rules.

## Breaking changes

### Map service credentials restricted to official origins

By default, application credentials for Azure Maps, Mapbox, Bing Maps and Google Photorealistic 3D Tiles are now sent only to the official `https:` origins of those services. Previously, they were sent to whatever URL the map layer or reality model specified, including one saved in a display style.

| Service | Allowed by default | `trustedCredentialsOrigins` applies |
| --- | --- | --- |
| Azure Maps | `https://atlas.microsoft.com`, `https://us.atlas.microsoft.com`, `https://eu.atlas.microsoft.com`, `https://atlas.azure.us` | Yes |
| Mapbox | `https://api.mapbox.com` | Yes |
| Bing Maps | `https://dev.virtualearth.net` | Yes |
| Google Photorealistic 3D Tiles | `https://tile.googleapis.com` | No |

**Who is affected:** only applications that send these credentials to another host or over `http:`. Examples are a proxy that receives the key, including an `http://localhost` proxy used during development, and Mapbox's China endpoint (`https://api.mapbox.cn`). Applications using the default URLs need no change, and no API signature has changed.

**What happens:** the request is not sent, an error naming the origin is logged, and that map layer or reality model is not displayed. The rest of the view is unaffected. For map layers, [MapLayerImageryProvider.status]($frontend) becomes `UntrustedOrigin`.

**How to migrate:**

- Azure Maps, Mapbox and Bing Maps through a proxy: add the proxy's HTTPS origin to [MapLayerFormatRegistry.trustedCredentialsOrigins]($frontend) before opening any view. HTTP origins cannot receive these keys even if listed. The proxy must answer directly, since requests that send it a key do not follow redirects.

  ```ts
  const registry = IModelApp.mapLayerFormatRegistry;
  registry.trustedCredentialsOrigins = [...registry.trustedCredentialsOrigins, "https://maps-proxy.example.com"];
  ```

- If a view was already open when the layer was blocked, call [Viewport.resetMapLayer]($frontend) for that layer after updating the list. Blocked tiles are not requested again otherwise.
- Other official endpoints, such as `https://api.mapbox.cn`: list the origin in the same way.
- Validating an Azure Maps source on an unlisted HTTPS origin now returns [MapLayerSourceStatus]($frontend) `UntrustedOrigin`.
- Google Photorealistic 3D Tiles through a proxy: register your own [RealityDataSourceProvider]($frontend).
- Saved `http:` URLs: change them to `https:`. Validating an Azure Maps source with an `http:` URL now returns [MapLayerSourceStatus]($frontend) `InvalidUrl`.

See [API keys for commercial map services](../learning/frontend/MapLayersAndBasemaps.md#api-keys-for-commercial-map-services) for details.

### Settings container versioning rollout

The workspace and settings APIs are `@beta`. Existing code still compiles, but in mixed-version deployments update apps that write settings to 5.17+ before saving from 5.17+. Once a 5.17+ app publishes `1.0.0` in a settings container, saves and deletes from 5.9–5.16 apps write to an unpublished prerelease. Readers on 5.9–5.16 see those edits, while 5.17+ readers ignore them until the next 5.17+ save or delete publishes them.
