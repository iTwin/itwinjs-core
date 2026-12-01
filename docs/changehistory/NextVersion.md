---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Backend](#backend)
    - [Channel checks after a channel root changes](#channel-checks-after-a-channel-root-changes)
    - [Sheet prototypes](#sheet-prototypes)
    - [Notification when local changes are discarded](#notification-when-local-changes-are-discarded)

## Backend

### Channel checks after a channel root changes

[ChannelControl]($backend) now re-evaluates which channel a model belongs to as soon as a channel root is created, changed or removed. This applies to [ChannelControl.makeChannelRoot]($backend) and to inserting, updating or deleting a [ChannelRootAspect]($backend) directly, and also when such a change is abandoned, undone or redone.

Previously, a model that had already been written to, or had already been rejected, could keep that outcome for the rest of the session, and the change only took effect once the iModel was reopened. Now:

- Writes to a model that is now in a channel that is not allowed are rejected with a channel constraint error straight away.
- Writes to a model that is now in an allowed channel are accepted straight away.

If your application makes an existing element a channel root, or changes the channel key of an existing channel root, and then keeps editing the models below it, call [ChannelControl.addAllowedChannel]($backend) with the new channel key first.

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
