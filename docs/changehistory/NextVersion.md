---
publish: false
---
# NextVersion

- [NextVersion](#nextversion)
  - [Frontend](#frontend)
    - [Category and model loading performance](#category-and-model-loading-performance)
    - [Display customization compatibility](#display-customization-compatibility)
  - [Breaking changes](#breaking-changes)
    - [Compile-time](#compile-time)
      - [TileTreeReference.getTransformFromIModel removed (@beta)](#tiletreereferencegettransformfromimodel-removed-beta)
    - [Runtime](#runtime)
      - [Frontend](#frontend-1)
        - [Reopening a cached ViewState retains visibility state](#reopening-a-cached-viewstate-retains-visibility-state)
        - [Switching primary connections unregisters viewport override providers](#switching-primary-connections-unregisters-viewport-override-providers)
        - [Viewport.neverDrawn and Viewport.alwaysDrawn return empty sets before assignment](#viewportneverdrawn-and-viewportalwaysdrawn-return-empty-sets-before-assignment)

## Frontend

### Category and model loading performance

Category and model selector changes now coalesce metadata loads at the end of the current synchronous task. Category loads use the viewport's subcategory queue, and model loads wait for earlier loads on the same display reference. This avoids duplicate requests when enabling many categories or models, including those in linked iModels. Explicit `addAndLoadViewedModels` calls retain their requested model IDs even if visibility changes before loading finishes. Unlinking a reference cancels its pending category work so it cannot block completion of the remaining scene.

If your code needs model metadata after changing a selector, await [SpatialIModelDisplayReference.addAndLoadViewedModels]($frontend) instead of assuming that the selector change starts a request immediately. After changing a selector, await [Viewport.waitForSceneCompletion]($frontend) to wait for category metadata and tiles, including work scheduled during the selector notification.

Appearance-only changes to the primary iModel, including feature override providers and schedule-script visibility or color changes, no longer rebuild the scene unless shadows or sheet views require it. A viewport's own primary tiles inherit its primary-reference overrides, including its feature override providers. Linked references and primary tile references supplied by another view retain their owning reference's overrides. Trees supplied by the same external primary reference share one snapshot for each scene selection. Primary feature override providers run once per override update, and their transparency overrides take precedence over plan-projection transparency. An exclusive, empty always-drawn set now hides all primary elements consistently, including after an emphasis JSON round trip. `ChangeFlag.Symbology` identifies a primary-reference appearance change when no more specific override flag applies; it does not indicate that a provider was added or removed.

### Display customization compatibility

Legacy [EmphasizeElements]($frontend) operations continue to call overridable instance methods, including selected-element operations, override-key creation, serialization, and appearance accessors. Primary symbology honors overrides of `ViewState.getSubCategoryOverride` and `DisplayStyleState.getSubCategoryOverride` for visibility and appearance. Primary visibility changes and the legacy viewport methods for setting and removing subcategory overrides use the display style's own methods. Views that share a custom style see the same effective change, even when the style stores overrides outside its settings map. For such styles, query `ViewState.getSubCategoryOverride` instead of reading the raw `subCategoryOverrides` map.

Plain element IDs in [ReadPixelsArgs.excludedElements]($frontend) are resolved to the viewport's primary reference and the primary references of its same-iModel sheet and section-drawing attachments. Reference-qualified exclusions remain specific to that reference and do not affect other references displaying the same iModel. Neither form excludes unrelated iModels.

Primary references subscribe to shared category and model selectors only while attached to a viewport. Detaching removes those subscriptions; reattaching reloads selector-derived state, including changes made while detached.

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
