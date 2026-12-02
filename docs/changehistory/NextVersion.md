---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Frontend](#frontend)
    - [Linked iModels](#linked-imodels)
    - [Category and model loading performance](#category-and-model-loading-performance)
    - [Display customization compatibility](#display-customization-compatibility)
    - [ViewState property updates](#viewstate-property-updates)
    - [Custom authentication for map-layer requests](#custom-authentication-for-map-layer-requests)
    - [Map-layer query parameters: `queryParams` replaces `savedQueryParams`/`unsavedQueryParams`](#map-layer-query-parameters-queryparams-replaces-savedqueryparamsunsavedqueryparams)
    - [Planar clip mask and classifier textures are sized to the viewport](#planar-clip-mask-and-classifier-textures-are-sized-to-the-viewport)
    - [Map feature info inside polygons with a transparent fill](#map-feature-info-inside-polygons-with-a-transparent-fill)
    - [Markup SVG data is sanitized](#markup-svg-data-is-sanitized)
  - [Backend](#backend)
    - [Bulk Element Deletion API changes](#bulk-element-deletion-api-changes)
    - [CompressedId64Set size limit](#compressedid64set-size-limit)
    - [Cloud SQLite query timings](#cloud-sqlite-query-timings)
    - [SQLite 3.54.1](#sqlite-3541)
    - [Bulk ElementAspect operations](#bulk-elementaspect-operations)
    - [Sheet prototypes](#sheet-prototypes)
    - [Notification when local changes are discarded](#notification-when-local-changes-are-discarded)
  - [Electron](#electron)
    - [Restricting IPC to the frontend origin](#restricting-ipc-to-the-frontend-origin)
    - [`electron://` requests are confined to `webResourcesPath`](#electron-requests-are-confined-to-webresourcespath)
  - [Platform support](#platform-support)
    - [Node.js 26 support](#nodejs-26-support)
  - [API deprecations](#api-deprecations)
    - [HitDetail feature identity](#hitdetail-feature-identity)
    - [Viewport display APIs](#viewport-display-apis)
    - [Graphic branch iModel attribution](#graphic-branch-imodel-attribution)
    - [@itwin/ecschema2ts](#itwinecschema2ts)
  - [Breaking changes](#breaking-changes)
    - [Compile-time](#compile-time)
      - [TileTreeReference.getTransformFromIModel removed (@beta)](#tiletreereferencegettransformfromimodel-removed-beta)
    - [Runtime](#runtime)
      - [Frontend](#frontend-1)
        - [Reopening a cached ViewState retains visibility state](#reopening-a-cached-viewstate-retains-visibility-state)
        - [Switching primary connections unregisters viewport override providers](#switching-primary-connections-unregisters-viewport-override-providers)
        - [Viewport.neverDrawn and Viewport.alwaysDrawn return empty sets before assignment](#viewportneverdrawn-and-viewportalwaysdrawn-return-empty-sets-before-assignment)

## Frontend

### Linked iModels

Spatial views can display linked iModels, each with its own visibility, display overrides, and feature override providers. Use [IModelDisplayReferenceFeatureOverrideProvider]($frontend) or [EmphasizeIModelElements]($frontend) to provide reference-specific symbology or emphasis. See [Referencing Linked iModels](../learning/LinkedIModels.md) for details.

### Category and model loading performance

Category and model selector changes now coalesce metadata loads at the end of the current synchronous task. Category loads use the viewport's subcategory queue, and model loads wait for earlier loads on the same display reference. This avoids duplicate requests when enabling many categories or models, including those in linked iModels. Explicit `addAndLoadViewedModels` calls retain their requested model IDs even if visibility changes before loading finishes. Unlinking a reference cancels its pending category work so it cannot block completion of the remaining scene.

If your code needs model metadata after changing a selector, await [SpatialIModelDisplayReference.addAndLoadViewedModels]($frontend) instead of assuming that the selector change starts a request immediately. After changing a selector, await [Viewport.waitForSceneCompletion]($frontend) to wait for category metadata and tiles, including work scheduled during the selector notification.

Appearance-only changes to the primary iModel, including feature override providers and schedule-script visibility or color changes, no longer rebuild the scene unless shadows or sheet views require it. A viewport's own primary tiles inherit its primary-reference overrides, including its feature override providers. Linked references and primary tile references supplied by another view retain their owning reference's overrides. Trees supplied by the same external primary reference share one snapshot for each scene selection. Primary feature override providers run once per override update, and their transparency overrides take precedence over plan-projection transparency. An exclusive, empty always-drawn set now hides all primary elements consistently, including after an emphasis JSON round trip. `ChangeFlag.Symbology` identifies a primary-reference appearance change when no more specific override flag applies; it does not indicate that a provider was added or removed.

### Display customization compatibility

Legacy [EmphasizeElements]($frontend) operations continue to call overridable instance methods, including selected-element operations, override-key creation, serialization, and appearance accessors. Primary symbology honors overrides of `ViewState.getSubCategoryOverride` and `DisplayStyleState.getSubCategoryOverride` for visibility and appearance. Primary visibility changes and the legacy viewport methods for setting and removing subcategory overrides use the display style's own methods. Views that share a custom style see the same effective change, even when the style stores overrides outside its settings map. For such styles, query `ViewState.getSubCategoryOverride` instead of reading the raw `subCategoryOverrides` map.

Plain element IDs in [ReadPixelsArgs.excludedElements]($frontend) are resolved to the viewport's primary reference and the primary references of its same-iModel sheet and section-drawing attachments. Reference-qualified exclusions remain specific to that reference and do not affect other references displaying the same iModel. Neither form excludes unrelated iModels.

Primary references subscribe to shared category and model selectors only while attached to a viewport. Detaching removes those subscriptions; reattaching reloads selector-derived state, including changes made while detached.

### ViewState property updates

The `categorySelector`, `modelSelector`, and `displayStyle` setters remain supported, but wholesale replacement of these objects is discouraged. Prefer updating selector contents instead of replacing selectors, and use `cloneWithDisplayStyle` to create a view with a different display style. The `ViewState.setDisplayStyle` and `ViewState.setCategorySelector` methods are deprecated in favor of those approaches.

### Custom authentication for map-layer requests

Map layers previously supported only HTTP Basic credentials, custom query parameters, and ArcGIS-style tokens (a token appended as a query parameter by a [MapLayerAccessClient]($frontend)). Services requiring any other scheme - most commonly an `Authorization` or API-key header, e.g. when map services are exposed through an authenticating proxy - could not be consumed.

A new `@beta` extension point, [MapLayerFormatRegistry.addMapLayerFetchHandler]($frontend), lets the hosting application wrap every map-layer network request - tiles, tooltips, capabilities, service metadata, and source validation, across WMS, WMTS, TileURL, ArcGIS, ArcGIS Feature, and OGC API Features layers. Handlers form a pipeline owned by the framework, run in registration order. Each [MapLayerFetchHandler]($frontend) receives the request ([MapLayerRequest]($frontend)) and a `fetchRequest` function ([MapLayerFetchRequest]($frontend)) that sends a request onward: through the remaining handlers, then to the network. It may:

- decline a request it does not manage by returning `undefined`: the next handler sees the request exactly as the declining one received it, and if every handler declines the framework issues it with the default behavior
- pass a copy of the request with different query parameters or headers to `fetchRequest` (the request's target cannot be changed); the remaining handlers may modify it further before it is sent
- call `fetchRequest` one or more times - e.g. refresh an expired token and retry transparently, so the layer never enters `RequireAuth`
- return its own `Response` without calling `fetchRequest` (short-circuit)
- throw [MapLayerAuthenticationFailedError]($frontend) (now `@beta`) to report an unrecoverable authentication failure, transitioning the layer to [MapLayerImageryProviderStatus]($frontend).`RequireAuth`

```ts
// Approve destinations for this token explicitly; a format id alone is not a trust boundary.
const authOrigins = new Set(["https://proxy.example.com"]);
const removeHandler = IModelApp.mapLayerFormatRegistry.addMapLayerFetchHandler(async (request, fetchRequest) => {
  if (request.formatId !== "WMS")
    return undefined;  // not ours: leave the request to the next handler, or to the default behavior
  const target = new URL(request.url, document.baseURI);
  if ((target.protocol !== "https:" && target.protocol !== "http:") || !authOrigins.has(target.origin))
    return undefined;
  const withBearer = (token: string) => {
    const headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return { ...request, headers };
  };
  let response = await fetchRequest(withBearer(tokens.current));
  if (response.status === 401) {
    await tokens.refresh();
    response = await fetchRequest(withBearer(tokens.current));  // transparent retry
  }
  if (response.status === 401 || response.status === 403)
    throw new MapLayerAuthenticationFailedError(request.url); // unrecoverable: prompt the user
  return response;
});
```

`addMapLayerFetchHandler` returns the function that removes the handler. Several layers of an application can register their own handler without coordinating.

A handler owns authentication for the requests it manages, and only it knows whether a value it injected is a secret - so every send issued through `fetchRequest` is a credentialed request: redirects are refused while [MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]($frontend) is enabled (so injected values cannot silently reach an unlisted origin), and an NTLM/Negotiate 401 challenge is never answered with browser credentials. A request the handler does not manage is declined rather than sent, and keeps the default behavior in full, so a handler serving one format does not affect layers of the others (e.g. Windows-Authentication-protected WMS services); because a request sent by a handler is always issued credentialed, no handler further down the pipeline can downgrade that protection. The framework keeps protecting the credentials it supplies itself - settings-derived basic auth and the browser's SSO identity - on every send.

The feature is fully backward compatible: without a handler, requests and failure detection are exactly as in previous releases, and [MapLayerAccessClient]($frontend) (including `ArcGisAccessClient` from `@itwin/map-layers-auth`) keeps serving the token-based ArcGIS facility unchanged. Because handlers are registered per session rather than persisted in [ImageMapLayerSettings]($common), no secret is ever serialized into display styles or saved views, and restored views authenticate without per-layer re-injection. While a handler is registered, URL-keyed capability/service-metadata caches are bypassed so customized responses are not shared across differing request contexts.

Additionally, WMS and WMTS `GetCapabilities` requests issued when a layer initializes now include the layer's custom query parameters ([ImageMapLayerSettings.queryParams]($common)), matching the source-validation path; previously they were omitted, which could break reloading a layer whose server requires them.

See [Map-layer authentication](../learning/frontend/MapLayerAuthentication.md) for the full behavior and complete samples.

### Map-layer query parameters: `queryParams` replaces `savedQueryParams`/`unsavedQueryParams`

With the fetch handler as the designated channel for secrets, the split between persisted and non-persisted custom query parameters no longer has a purpose, and the non-persisted one was never a safe place for a secret (a value in `unsavedQueryParams` follows redirects and is sent along with an NTLM/Negotiate retry). Both `@beta` fields are deprecated on [ImageMapLayerSettings]($common) and [MapLayerSource]($frontend); they keep working until removed in the next major version.

- `savedQueryParams` is renamed [ImageMapLayerSettings.queryParams]($common) / [MapLayerSource.queryParams]($frontend), matching the JSON property it has always been persisted as ([ImageMapLayerProps.queryParams]($common)). The new name is an accessor over the existing field, so code that redeclares or deletes `savedQueryParams` is unaffected.
- `unsavedQueryParams` has no direct replacement: a secret or per-session parameter is injected by a [MapLayerFetchHandler]($frontend), keyed on [MapLayerRequest.layerUrl]($frontend) when it differs per layer; a non-secret parameter goes in `queryParams`. Until it is removed, `collectQueryParams()` remains the merged view actually sent, and every request kind now applies the same precedence: a key present in both maps takes its value from `unsavedQueryParams` (tile requests previously favored the persisted value).

```ts
// Before
settings.unsavedQueryParams = { apiKey: secret };

// After: parameters assigned to each layer, sent only to that layer's own origin
const secretParamsByLayer = new Map<string, { [key: string]: string }>();
secretParamsByLayer.set(settings.url, { apiKey: secret });

IModelApp.mapLayerFormatRegistry.addMapLayerFetchHandler(async (request, fetchRequest) => {
  const params = secretParamsByLayer.get(request.layerUrl);
  if (!params)
    return undefined;   // not a layer this handler manages
  const target = new URL(request.url, document.baseURI);
  const layer = new URL(request.layerUrl, document.baseURI);
  if ((target.protocol !== "https:" && target.protocol !== "http:") || target.origin !== layer.origin)
    return undefined;   // a server-advertised link must not inherit this layer's secrets
  const searchParams = new URLSearchParams(request.searchParams);
  for (const [name, value] of Object.entries(params))
    searchParams.set(name, value);
  const response = await fetchRequest({ ...request, searchParams });
  if (response.status === 401 || response.status === 403)
    throw new MapLayerAuthenticationFailedError(request.url); // the handler classifies the responses it returns
  return response;
});
```

`layerUrl` is also the URL of a [MapLayerSource]($frontend) during validation, so the same entry serves the attach dialog's validation request and every later request of the layer.

This per-layer example intentionally supports only same-origin requests. Cross-origin authentication requires explicit approval for that particular secret. Also enable `MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins` to block redirects of handler-injected values: it does not replace the direct-destination checks in these samples.

### Planar clip mask and classifier textures are sized to the viewport

The off-screen texture used to render planar clip masks and [spatial classifiers]($docs/learning/display/Classification.md) was always allocated at the maximum supported size (up to 4096x4096 texels), so every frame paid for rasterizing it regardless of the viewport size. It is now sized to four times the viewport's larger dimension (rounded up to a multiple of 256 and still capped at the maximum), which preserves the texel density the fixed-size texture provided to a 1024-pixel viewport. Viewports larger than 960 device pixels in either dimension still use the maximum size and are unaffected. Smaller viewports use less GPU memory: for a 416-pixel viewport, a classifier's textures drop from 320 MiB to 61 MiB. Smaller viewports also spend less time rasterizing masks on software renderers: with SwiftShader, masked frames in a 100x100 viewport rendered in tens of milliseconds instead of about 2 seconds. No measurable frame-time difference was observed on a hardware GPU.

### Map feature info inside polygons with a transparent fill

[Viewport.getMapFeatureInfo]($frontend) and [MapFeatureInfoTool]($map-layers-formats) now find a feature inside a polygon with a transparent fill (such as a state or parcel boundary), not only on its outline. A click inside such a polygon picks what is drawn below it, so the visible map layers drawn above it that support feature info are now queried too, and the topmost one that returns a feature wins. If none does, the result is unchanged. Hover tooltips still describe only the layer that owns the pixel.

As a result, a layer with a transparent fill takes precedence over a layer below it that also supports feature info. [MapFeatureInfoTool]($map-layers-formats) also runs its query on the base map below such a layer, and reports no features when nothing is found.

### Markup SVG data is sanitized

[MarkupApp.start]($markup) and [SymbolTool]($markup) now sanitize the SVG they are given before adding it to the document. Scripts, event handler attributes, `javascript:` links, and `foreignObject`, `animate`, `set` and non-SVG elements are removed. `use` elements keep working only when they reference content in the same document, such as `href="#id"`.

Markup created with the built-in markup tools is not affected. If you supply SVG from another source, such as custom symbols, check that it still displays correctly. Content removed from a restored markup is also missing from the SVG that [MarkupApp.stop]($markup) returns.

Sanitizing is a basic safeguard against script execution, not a guarantee that the SVG is safe. For example, embedded stylesheets and references to external resources are kept. Your application remains responsible for supplying markup and symbols only from sources it trusts.

## Backend

### Bulk Element Deletion API changes

[EditTxn.deleteElements]($backend) *(beta)* is now **all-or-nothing**. Previously the call deleted whatever it could and returned `PartialSuccess` with the ids it had to skip. Now, if any element in the expanded delete set (requested elements plus their children and sub-model contents) is still referenced from *outside* the set, nothing is deleted and the status is `ConstraintViolation`. The validation runs before anything is modified, so a rejected call leaves the iModel and the current txn untouched.

```ts
const result = txn.deleteElements(ids);
if (result.status === BulkDeleteElementsStatus.ConstraintViolation) {
  for (const failure of result.failures)
    console.log(`${failure.elementId}: ${BulkDeleteFailureReason[failure.reason]}`);
}
```

Changes to the beta types:

- `BulkDeleteElementsStatus.PartialSuccess` has been **removed**. The enum is now `Success` (0), `ConstraintViolation` (1) and `DeletionFailed` (2). Code that handled `PartialSuccess` should handle `ConstraintViolation` instead - and note that in that case *nothing* was deleted.
- New [BulkDeleteElementsResult.failures]($backend): a per-element report. Each [BulkDeleteFailure]($backend) carries the element id, a [BulkDeleteFailureReason]($backend) (`ReferencedByForeignKey`, `DefinitionInUse`, `ProtectedElement` or `ReadOnlyDomain`). Only the *direct* violators are reported. Because the whole expanded set is validated, a reported element may be a child or sub-model member that was **not** in the `ids` you passed in; its requested ancestor is not listed separately. For example, requesting `[parent]` when `parent`'s child is the CodeScope of an element outside the set reports the *child*, not `parent`.
- `BulkDeleteElementsResult.failedIds` is deprecated in favor of `failures`. Its contents have changed:
  - On `ConstraintViolation` it holds the unique element ids appearing in `failures`. As described above, these may include cascaded descendants that were not in the requested `ids`, so `failedIds` is no longer guaranteed to be a subset of the input. It is never empty on `ConstraintViolation`, so existing `failedIds.size > 0` checks still detect a rejected delete. However, it no longer lists everything left undeleted: for input `[blocked, independent]`, both remain undeleted while `failedIds` reports only `blocked`. Callers that filter this list to existing elements and throw still detect rejection, but their error reports omit other undeleted elements.
  - On `DeletionFailed` it holds every requested id, matching the previous behavior for this status, so callers that only check `failedIds.size > 0` still detect the failure. The iModel may be partially modified in this case and the caller must abandon the current txn.
  - On `Success` it is empty.
- `BulkDeleteElementsArgs.skipFKConstraintValidations` is deprecated and **ignored**. Skipping the validation pass could leave the iModel with dangling references (e.g. a deleted GeometryPart still used by a geometry stream), so that behavior was removed. The option object is still accepted so existing calls keep compiling.

If you relied on the previous best-effort behavior, inspect `failures` and, for each reported element, either include or update the elements that reference it, or remove it from `ids` together with every requested element it was cascaded from; then call `deleteElements` again. Retries may reveal further violators. Callers that ignored the result, or treated a non-`Success` status as non-fatal, now delete nothing instead of the valid subset.

See [Bulk Element Deletion]($docs/learning/backend/BulkElementDeletion.md) for full details.

### CompressedId64Set size limit

For security reasons, a single [CompressedId64Set]($bentley) can now represent at most [CompressedId64Set.maxIdCount]($bentley) (1,000,000) Ids. Decompressing a larger set throws a [BentleyError]($bentley) with [IModelStatus.BadArg]($bentley), in both the frontend and the backend. Split larger sets into multiple smaller ones, and use the new [CompressedId64Set.count]($bentley) to check a set's size without decompressing it.

### Cloud SQLite query timings

Set [IModelHostOptions.collectCloudSqliteStats]($backend) to `true` to have asynchronous ECSQL readers report Cloud SQLite downloads for the main database. `reader.stats` then includes `backendDownloadTime` (time spent waiting for block downloads) and `backendExecutionTime` (the rest of the backend execution time), both in fractional milliseconds, plus `backendDownloadBlocks` and `backendDownloadBytes` (the number and bytes of block acquisitions that waited for a download). Collection is off by default. The fields are absent for local databases, unsupported Cloud SQLite versions, and incomplete measurements. `withQueryReader` does not report them.

Existing `reader.stats` timings now count every retry attempt and failed request, and can be fractional, so reported totals may increase.

See [Query timing statistics](../learning/backend/ExecutingECSQL.md#query-timing-statistics) for details.

### SQLite 3.54.1

The native platform now uses [SQLite 3.54.1](https://sqlite.org/releaselog/3_54_1.html). This version deliberately clears SQLite value subtypes when values cross a scalar-subquery boundary. Consequently, a JSON-valued scalar subquery embedded directly in another JSON expression is now treated as text. For example, `json_object('items', (SELECT json_group_array(1)))` produces `{"items":"[1]"}` instead of `{"items":[1]}`.

iTwin.js queries have been updated for this behavior. Applications with raw SQLite or ECSQL queries that embed JSON-valued scalar subqueries should restore the JSON subtype explicitly by wrapping the complete subquery with `json(...)`, for example `json_object('items', json((SELECT json_group_array(1))))`.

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

## Electron

### Restricting IPC to the frontend origin

By default, any page loaded into the main window of an [ElectronHost]($core-electron) application can use the `window.itwinjs` IPC bridge, including pages from other sites that the window navigates to. Set the new [ElectronHostOptions.restrictIpcToFrontendOrigin]($core-electron) option to allow IPC only from pages with the same origin as `frontendURL`:

```ts
await ElectronHost.startup({ electronHost: { webResourcesPath, restrictIpcToFrontendOrigin: true } });
```

IPC messages from any other origin are rejected, and pages from other origins don't receive `window.itwinjs`. `frontendURL` must not be a `file:` URL, because every local file shares that origin; `startup` throws in that case. If you don't set `restrictIpcToFrontendOrigin`, behavior is unchanged, so your application should prevent navigation to untrusted content itself.

### `electron://` requests are confined to `webResourcesPath`

`ElectronHost` now validates the host of `electron://frontend/` requests and only serves files inside `webResourcesPath`. Previously, crafted URLs could load sibling files whose paths merely started with the `webResourcesPath` string. A relative `webResourcesPath` is now resolved against the current working directory. If `webResourcesPath` is empty, `ElectronHost` no longer registers the `electron://` protocol handler, and logs an error if `frontendURL` uses `electron://`. Applications that load their frontend through `electron://` must set `webResourcesPath`.

## Platform support

### Node.js 26 support

In addition to [already supported Node.js versions](../learning/SupportedPlatforms.md#supported-nodejs-versions), iTwin.js now supports [Node.js 26](https://nodejs.org/en/blog/release/v26.13.0). Node.js 26 is not yet supported by `@itwin/core-mobile`.

## API deprecations

### HitDetail feature identity

The [HitDetailProps]($frontend) interface is deprecated in favor of [HitDetailFeatureProps]($frontend).

Similarly, the `sourceId`, `subCategoryId`, `geometryClass`, and `modelId` members of [Pixel.HitProps]($frontend) are deprecated in favor of its `feature` member, and `Pixel.Data.iModel` is deprecated in favor of the `iModelRef` of [Pixel.Data.feature]($frontend). Note that `Pixel.Data.iModel` was previously defined only for geometry originating from an iModel other than the viewport's own; it is now defined for every pixel produced by a feature.

Additionally, the type of `Pixel.Data.feature` widened from the [Feature]($common) class to `Feature & IModelDisplayFeature`. The value remains an instance of the `Feature` class - `equals`, `compare`, `instanceof` checks, and assignment to `Feature`-typed variables all behave as before - and it now also exposes the `modelId` and `iModelRef` of [IModelDisplayFeature]($frontend). Because its type now names that beta interface, the member is tagged `@beta` while the iModel display reference API stabilizes; its `Feature` contract is unchanged.

### Viewport display APIs

Viewport-level APIs for model and category display overrides, viewed models, and always/never-drawn elements are deprecated in favor of APIs on [IModelDisplayReference]($frontend) and [SpatialIModelDisplayReference]($frontend).

`PerModelCategoryVisibility.createOverrides` is also deprecated: the standalone object it returns is never consulted when rendering. Use the [IModelDisplayReference.perModelCategoryVisibility]($frontend) of the iModel reference whose display you want to change.

### Graphic branch iModel attribution

The `iModel` and `transformFromIModel` members of [GraphicBranchOptions]($frontend) are deprecated in favor of [GraphicBranchOptions.iModelRef]($frontend). When only `iModel` is supplied, the branch's graphics are attributed to the view's [IModelDisplayReference]($frontend) displaying that iModel if one exists, or otherwise to a reference identifying it as a foreign iModel; a supplied `transformFromIModel` becomes that reference's [IModelDisplayReference.linearTransformToParent]($frontend). When both `iModel` and `iModelRef` are supplied, `iModelRef` takes precedence.

### @itwin/ecschema2ts

The `@itwin/ecschema2ts` package, including its `ecschema2ts` command-line tool and the `ECSchemaToTs` class, is deprecated and will be removed from iTwin.js in a future release.

## Breaking changes

Existing `@public` TypeScript callers do not require compile-time changes. The only compile-time removal below is a single `@beta` method; the runtime entries cover narrow lifecycle and empty-set cases for applications that reuse cached `ViewState` instances across viewports or switch a viewport to a different [IModelConnection]($frontend).

### Compile-time

#### TileTreeReference.getTransformFromIModel removed (@beta)

The `@beta` `TileTreeReference.getTransformFromIModel` method was removed. Only custom tile-tree references overriding this method (for example, through a [TiledGraphicsProvider]($frontend)) need to remove the override to avoid TypeScript error TS4113.

Feature attribution and the transform from an iModel into the parent view now come from the [IModelDisplayReference]($frontend) associated with [SceneContext.iModelRef]($frontend) or [GraphicBranchOptions.iModelRef]($frontend), including its `linearTransformToParent`. There is no direct replacement for the removed attribution hook; the protected `TileTreeReference.computeTransform` method still controls drawing placement rather than reference attribution.

### Runtime

These changes have no compile-time impact; standard single-viewport flows and `changeView` within the same [IModelConnection]($frontend) continue to work as before.

#### Frontend

##### Reopening a cached ViewState retains visibility state

Never-drawn and always-drawn elements, the exclusive always-drawn flag, and per-model category visibility now live on a view's primary [IModelDisplayReference]($frontend) rather than on the viewport, so disposing a viewport does not clear them. Changing views within the same [IModelConnection]($frontend) still carries over existing viewport visibility state.

If your application caches a `ViewState` instance and opens that same object in a new viewport expecting a clean slate, clear `neverDrawnElements` and `alwaysDrawnElements`, set `isAlwaysDrawnExclusive` to `false`, and call `perModelCategoryVisibility.clearOverrides()` on its primary reference.

##### Switching primary connections unregisters viewport override providers

Viewport-level [FeatureOverrideProvider]($frontend)s, including [EmphasizeElements]($frontend), remain registered when changing views within the same [IModelConnection]($frontend). When `changeView` switches a viewport to a different [IModelConnection]($frontend), viewport-level providers are now unregistered automatically rather than carried over, preventing element IDs from the previous connection from overriding unrelated elements in the new one.

If your application reuses one viewport across multiple connections, register the appropriate provider after switching connections with any connection-specific state rebuilt, or attach providers directly to a reference via [IModelDisplayReferenceFeatureOverrideProvider]($frontend).

##### Viewport.neverDrawn and Viewport.alwaysDrawn return empty sets before assignment

The deprecated `Viewport.neverDrawn` and `Viewport.alwaysDrawn` getters keep their `Id64Set | undefined` return type for compile-time compatibility and delegate directly to the primary reference's sets, returning an empty set rather than `undefined` before the first assignment (as they already did after clearing).

Check `.size > 0` instead of relying on truthiness alone, or migrate to `viewport.primaryIModelRef.neverDrawnElements` / `alwaysDrawnElements`. `EmphasizeElements.getNeverDrawnElements`, `getAlwaysDrawnElements`, and emphasis JSON serialization continue to omit empty sets.
