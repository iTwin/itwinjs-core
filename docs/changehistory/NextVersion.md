---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Frontend](#frontend)
    - [ArcGIS token cache isolation across clients and user sessions](#arcgis-token-cache-isolation-across-clients-and-user-sessions)
  - [Backend](#backend)
    - [Channel checks after a channel root changes](#channel-checks-after-a-channel-root-changes)
    - [Bulk ElementAspect operations](#bulk-elementaspect-operations)
    - [Sheet prototypes](#sheet-prototypes)
    - [Notification when local changes are discarded](#notification-when-local-changes-are-discarded)
  - [API deprecations](#api-deprecations)
    - [Viewport-scoped feature overrides](#viewport-scoped-feature-overrides)
    - [Connection-aware element tools](#connection-aware-element-tools)

## Frontend

### ArcGIS token cache isolation across clients and user sessions

`ArcGisAccessClient` in `@itwin/map-layers-auth` now isolates cached legacy and OAuth2 bearer tokens per client instance instead of sharing process-global static caches across clients:

- Legacy username/password token lookups now verify the supplied password against a per-instance salted SHA-256 verifier before returning a cached token, and invalidate the cached entry if a different password is supplied.
- OAuth2 tokens are cached only in memory for the owning `ArcGisAccessClient` instance by default and are no longer written to an unpartitioned `sessionStorage` entry. Applications that want OAuth2 tokens to survive same-tab reloads for the active user can specify the new `@beta` `ArcGisOAuthConfig.sessionId` property to partition `sessionStorage` per user session.
- `ArcGisAccessClient.unInitialize` and the new `@beta` `ArcGisAccessClient.clearTokens` method clear all legacy and OAuth2 tokens owned by the client, including any session-scoped browser storage entries. Call `unInitialize` or `clearTokens` when signing out or switching application accounts.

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
