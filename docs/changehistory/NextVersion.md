---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Backend](#backend)
    - [Channel checks after a channel root changes](#channel-checks-after-a-channel-root-changes)
    - [Bulk ElementAspect operations](#bulk-elementaspect-operations)
    - [Sheet prototypes](#sheet-prototypes)
    - [Notification when local changes are discarded](#notification-when-local-changes-are-discarded)
    - [Extended ECSQL casting](#extended-ecsql-casting)
  - [Breaking changes](#breaking-changes)
    - [Changed CAST results](#changed-cast-results)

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

### Extended ECSQL casting

ECSQL casts support more target types and conversions.

- PostgreSQL-style postfix casts: `SELECT ECInstanceId::TEXT FROM bis.Element`.
- Parameter casts, which give the parameter its binding type: `?::INTEGER` or `CAST(:p AS INTEGER)`.
- Id targets (`Id`, `ClassId`, `SourceId`, `SourceClassId`, `TargetId`, `TargetClassId`, `NavId`, `NavRelClassId`) that tag an integer or id text as an id, and `ClassName`, which converts a class id to `Schema:Class`.
- `TEXT` conversions of points, structs, arrays and navigation properties to JSON. Also `Json`, `Guid`, Boolean, DateTime, Binary and geometry conversions, e.g. `FederationGuid::TEXT` and `'{"X":1,"Y":2}'::Point2d`.

Unknown target types and unsupported conversions fail when the statement is prepared. Invalid input to the new conversions (Id, `ClassName`, `Json`, `Guid`, points, Boolean, DateTime and strict enumerations) returns `NULL`. Numeric and Binary targets keep SQLite's conversion rules.

See [CAST](../learning/ECSqlReference/CAST.md#extended-casting) for conversion rules and examples.

The ECSQL version was bumped to `2.1.0.0`.

## Breaking changes

### Changed CAST results

Existing `CAST(...)` expressions now use the extended rules, which changes these results:

| Cast | Before | Now |
| --- | --- | --- |
| Boolean to `TEXT` | `1` or `0` | `true` or `false` |
| DateTime to `TEXT` | Julian day number | ISO-8601 string |
| Binary to `TEXT` | Raw bytes | Base64 string |
| Guid to `TEXT` | Raw bytes | GUID string |
| IGeometry to `TEXT` | Raw bytes | iModel JSON string |
| Id to `TEXT` | Decimal | Hexadecimal |
| `NULL` to `BOOLEAN` | `false` | `NULL` |
| Text to `BOOLEAN` | `true` for text such as `'false'` and `'abc'` | `'false'` is `false`, `'abc'` is `NULL` |
| Text to `DATETIME` | Leading number of the text, e.g. `2020` for `'2020-01-02'` | Parsed ISO-8601 date and time |
| Any value to `DATE` | Time of day kept | Time of day removed |
| Any value to a strict enumeration | Converted to the enumeration's integer or string type | `NULL` if the value isn't an enumerator |

Update consumers that parse those text results. For numeric Boolean or Julian day results, cast to `INTEGER` or `DOUBLE` respectively instead of `TEXT`. For decimal Id text using SQLite's signed integer representation, cast through `LONG`: `ECInstanceId::LONG::TEXT`. Converting Id text back to a number changes too: `ECInstanceId::TEXT::LONG` now returns `0`, because text-to-`LONG` keeps SQLite's rules. Use `ECInstanceId::LONG`, or `::Id` to parse Id text. For raw binary data, select the Binary value directly. Use `IFNULL(CAST(x AS BOOLEAN), FALSE)` where `NULL` must still become `false`. Validate strict enumeration inputs before casting if the application requires invalid values to be reported.
