# Schema Update Rules

This page lists the changes that can be made to a schema that is already in an iModel or ECDb file, and what happens to the stored data. It describes what the software accepts on import, which is not always what a schema author should do. Which changes are appropriate, and which version number to raise for them, is covered in [Schema Versioning and Generations](./schema-versioning-and-generations.md).

## Reading the tables

The *Allowed* column of each table uses these terms:

| Term | Meaning |
|---|---|
| Yes | Accepted. |
| No | Rejected. |
| Major | Accepted only as a major change, see [Major changes](#major-changes). |
| Unit change | Accepted only with `AllowUnitChange` on the property, see [Updating KindOfQuantity on an ECProperty](../../ec/update-koq-on-property.md). |
| data affected | Accepted, but existing values are lost, or keep their stored bytes and read differently. The notes say how. |
| moves data | Existing values move to other columns or tables, see [Moving data](#moving-data). |

Changes not listed follow the rules of the parts they touch. Behaviour that is known to be wrong is marked in the notes and collected under [Known issues](#known-issues).

## General rules

### Major changes

Deleting schema items and changing property types are major changes. In an iModel they are only possible in dynamic schemas:

| | iModel | Standalone ECDb |
|---|---|---|
| Dynamic schema | Allowed, no read version increment needed | Allowed if the import sets `AllowMajorSchemaUpgradeForDynamicSchemas` |
| Other schemas | Never, a read version increment is rejected | Allowed with a read version increment, unless the import sets `DisallowMajorSchemaUpgrade` |

A schema is dynamic when the incoming schema has the `CoreCustomAttributes:DynamicSchema` custom attribute, so a schema can become dynamic and take a major change in the same import. A change that a table marks as not allowed stays rejected in dynamic schemas too, even as a major change.

### Version numbers

- **iModels:** a schema that is not dynamic is imported only when its write or minor version is higher than the stored one. At the same version, or a lower minor version, the import reports success and changes nothing. This applies to every import route, including the V8 legacy import.
- **Dynamic schemas** in iModels can be imported at the same version, unless they reference `ECDbMap` or `ECDbSchemaPolicies` or have `BisCore:SchemaHasBehavior`. Then a same-version import reports success and changes nothing.
- **Standalone ECDb:** changes without a version increment are accepted with a warning. A lower minor version skips the schema with all its changes; a lower write or read version is rejected.
- Beyond that, ECDb does not check whether an increment fits the kind of change.

### Shared columns

Several rules below depend on whether a property has a column of its own or is stored in a shared column: whether it can be deleted or renamed, what happens to sibling values when it moves, and how old values behave in queries after a type change. In iModels, the properties of classes that derive from BisCore elements, models, aspects or `ElementRefersToElements` are stored in shared columns. The properties BisCore declares itself, and those of classes with a table of their own, have columns of their own.

When a table runs out of shared columns, new and moved properties go to the overflow table. Existing instances get their overflow row before any values move, so nothing is lost. A shared column freed by a deletion is not dropped; it is reused by the next property that needs one, in a later import.

Properties with columns of their own are not reconciled when a change moves them: a sibling class that stores a same-named property of another type in its own column loses its values, see [Properties](#properties).

### Renames

ECDb matches schemas and schema items by name, case-insensitively. A rename arrives as a deletion of the old item plus a new item, and follows the deletion rule of its item type:

- Classes and properties: a major change, and the stored values or instances are lost without notice. This is what a connector gets when it renames something in a dynamic schema. Properties with a column of their own cannot be renamed.
- Enumerations and KindOfQuantities: a major change. Property categories: allowed. Values stay when every reference moves to the new name in the same import, because the property keeps its type and persistence unit.
- Changing only the case of a class or property name is rejected.

### Stored data

ECDb does not convert stored values. A change of type, unit or date-time kind keeps the bytes and reads them with the new definition. Changing back restores the old reading of values written before the change. Deleting a property of a class clears its values, deleting a class deletes its instances. Custom attribute instances are an exception, see [Custom attribute classes and instances](#custom-attribute-classes-and-instances).

Values written before a type change also behave differently in queries. Shared columns have no SQLite affinity, so old text stays text under a numeric property: `WHERE Count = 42` does not match a stored `"42"`, `ORDER BY` sorts old and new rows separately, and aggregates coerce by the numeric prefix. A class without stored instances can take any accepted type change without such effects.

### Moving data

Some changes move existing values to other columns or tables, like inserting a base class. `IModelDb.importSchemas` allows that. Standalone ECDb needs the import option `AllowDataTransformDuringSchemaUpgrade`, native callers of `DgnDb::ImportSchemas` need `schemaLockHeld`. Without it the import is rejected and the file is left as it was. The lock only gates moves; deletions, which clear values with an update, run without it. In iModels with schema sync, these changes, deletions and type changes are rejected and need `BriefcaseDb.upgradeSchemas`, which takes the exclusive schema lock.

### Custom attributes on new items

The custom attribute rules in the tables apply to items that already exist. On a class or property added in the same import, `ECDbMap` and other custom attributes are taken as they are. Schema policies only check items added after the opt-in.

### V8 legacy import

`ImportV8LegacySchemas`, used by the MicroStation connector, skips changes it would otherwise reject instead of failing, and imports the rest:

- Skipped: class and property deletions without the major gate, renames (both items remain, the old one keeps its values), base class changes, enumeration deletion, alias changes, unsupported type and KindOfQuantity changes.
- Still rejected: class modifier changes, property kind changes, strength changes, `ECDbMap` changes.
- Dynamic schemas get their deletions applied, not skipped.

Known issue: a skipped rename, type change or KindOfQuantity change also drops every other change to the same property or KindOfQuantity. A skipped enumerator deletion is applied anyway. A skipped base class change is stored when the class also gets a mixin change.

### Changesets

Schema changes reach other briefcases through changesets and read the same there, including deletions, inserted base classes and moved data. Changesets recorded before a type change return the raw stored value, so a reader of older history has to interpret it. A briefcase that still has the old schema loaded keeps writing values of the old type after a dynamic-schema type change, and nothing rejects them when they are pushed or pulled; they read with the new type like every value written before the change.

Known issue: applying a schema changeset that moves or clears columns while the briefcase has local changes that are not pushed puts those changes back with the old column layout: values are lost or show up under another property. The schema lock prevents this in normal use.

## Schemas

| Change | Allowed | Notes |
|---|---|---|
| Add a schema | Yes | |
| Remove a schema | No | Leaving it out of an import does nothing. `IModelDb.dropSchemas` removes a schema that no other schema references and whose classes have no instances. |
| Rename | No | The name identifies the schema; a new name is a new schema. |
| Alias | No | |
| Label, description | Yes | |
| Original ECXml version | Yes | Raise only, up to what the software supports. |
| Add, remove, update a reference | Yes | An added reference must be in the file or imported together. Known issue: two versions of one referenced schema in an import fail without a reason, or the update is dropped. |
| Make dynamic, or not dynamic | Yes | |
| Add, change, remove a custom attribute | Yes | Known issue: a rejected change, like adding `ECDbMap:SchemaMap`, reports success and is not stored. |

## Entity classes and mixins

| Change | Allowed | Notes |
|---|---|---|
| Add a class | Yes | Schema policies can reject it, see [Custom attributes ECDb acts on](#custom-attributes-ecdb-acts-on). |
| Delete a class | Major, data affected | Instances are deleted, cascading foreign keys delete their dependents. Rejected while it has subclasses, is a relationship constraint, or its instances are parents through a foreign key without cascade. Known issue: rows in link tables without foreign keys stay behind, and deleting it together with its relationship classes depends on the order of class names. |
| Delete a class together with its subclasses | No | Rejected as "has subclasses", whatever the order. Delete the subclasses in one import and the parent in the next. |
| Seal a class in the import that deletes its only subclass | Yes | |
| Rename | Major, data affected | Instances lost, see [Renames](#renames). |
| Label, description | Yes | |
| Abstract to none | Yes | Needs TablePerHierarchy mapping, which all BIS classes have. Rejected with an abstract subclass. |
| None to abstract, sealed to abstract | No | Also when no instances exist. |
| Seal (none or abstract to sealed) | Yes | No subclasses allowed. Known issue: with subclasses in another schema the import fails without a reason. |
| Unseal (sealed to none) | Yes | |
| Change class type (entity, struct, custom attribute, relationship) | No | |
| Insert a base class, or move the class below a sibling | Yes, moves data | The new base class must derive from the old one. A unique index on a moved property survives and keeps rejecting duplicates. |
| Insert a base class that declares a property a subclass stores in a column of its own with another type | Major, data affected | Known issue: accepted, the subclass reads NULL for all existing instances. |
| Insert a class directly under a `JoinedTablePerDirectSubclass` root | No | Known issue: the import fails without a reason. |
| Add a base class to a root class, remove a base class | No | |
| Change base class to an ancestor or unrelated class | No | |
| Add a mixin to a class | Yes | Existing instances read NULL for the mixin's properties. Known issue: when subclasses already declare a mixin property in different shared columns and keep it as override, reads through the class return the wrong values for one subclass. Dropping the overrides in the same import works. |
| Add a property to a mixin whose only implementer is in another schema | Yes | Mapped and writable without importing the other schema. |
| Remove a mixin from a class | Yes, data affected | Needs no major change, although the class loses properties. Known issue: their values stay stored and come back when the mixin is added again. |
| Delete a mixin and remove it from its classes | No | Known issue: depends on the order of class names. |
| Mixin `AppliesToEntityClass` to a base class of the old one | Yes | |
| Mixin `AppliesToEntityClass` to anything else | No | Also when all classes fit. |
| Add or remove `IsMixin` | No | |
| `ECDbMap` custom attributes | | See [Custom attributes ECDb acts on](#custom-attributes-ecdb-acts-on). |

## Properties

| Change | Allowed | Notes |
|---|---|---|
| Add a property of any kind | Yes | Existing instances read NULL. |
| Add a property to a base class while a subclass already declares it | Yes, moves data | The subclass property becomes an override and keeps its values. |
| Add a property to a base class while a subclass in another schema declares it with another type | No | Known issue: rejected without a reason. |
| Delete a property stored in [shared columns](#shared-columns) | Major, data affected | Values cleared. Deleted from a base class, it is cleared on all subclasses, also in other schemas. Known issue: a read-only property cannot be deleted. |
| Delete a property with a column of its own | No | |
| Delete a navigation property | No | |
| Delete a property of a mixin in use | No | Known issue. |
| Rename | Major, data affected | Values lost, see [Renames](#renames). |
| Move to a base class | Yes, moves data | Values kept, also when siblings stored it in different shared columns, and when the target is in another schema of the same import. Known issue: when a sibling stores a same-named property of another type in a column of its own, that sibling's values are lost. |
| Move to a mixin | Yes | Values kept. |
| Move from a base class to its subclasses | Major, data affected | Known issue: all values lost. |
| Move from a mixin to the class | No | Known issue. |
| Move to an unrelated class | Major, data affected | A deletion plus an addition, values lost. |
| Add or remove an override | Yes | Values kept. |
| Label, description, priority, category | Yes | |
| Read-only | Yes | Any direction. Existing values stay; it only affects later ECSQL updates. |
| Min/max value, min/max length | Yes | Any direction. ECDb checks neither existing values nor writes. |
| Array: lower `minOccurs`, raise `maxOccurs` | Yes | ECDb does not enforce array bounds on writes. |
| Array: raise `minOccurs`, lower `maxOccurs` | No | |
| Extended type name | Yes, data affected | `Id` shows numbers as hex. `BeGuid` on blobs that are no GUIDs cannot be shown. |
| Add a KindOfQuantity | Yes, data affected | Existing numbers count as the persistence unit, nothing is scaled. |
| Replace the KindOfQuantity, same persistence unit | Yes | |
| Replace the KindOfQuantity, other persistence unit | Unit change, data affected | Values keep their number. `AllowUnitChange` needs `From` and `To` matching the old and new persistence unit. Without it, a major change does not help. |
| Remove the KindOfQuantity | Unit change | `AllowUnitChange` with the old unit in `From` and an empty `To`. Known issue: a non-empty `To` crashes. |
| Change the type, enumeration or kind | | See [Property types](#property-types). |
| `DateTimeInfo`, `PropertyMap`, `ClassHasCurrentTimeStampProperty` | | See [Custom attributes ECDb acts on](#custom-attributes-ecdb-acts-on). |

**Navigation properties**

| Change | Allowed | Notes |
|---|---|---|
| Add a navigation property | Yes | Needs a relationship that maps to a foreign key. A link table relationship cannot become one. |
| Add to a base class while a subclass keeps it as override | Yes | Values kept. |
| Change the relationship or the direction | No | |
| Delete, or move to a base class | No | |
| Label, description | Yes | |

## Property types

Type changes keep the stored bytes and read them with the new type, see [Stored data](#stored-data). Every type change not listed is rejected, and every accepted one other than enumeration switches needs the major gate.

| Change | Allowed | Notes |
|---|---|---|
| Primitive to other primitive | Major, data affected | double to int or long drops the fraction, long to int reads large values by their low 32 bits, text that is no number reads 0, int to dateTime reads as a Julian day (4713 BC), ISO text to dateTime reads a wrong date, dateTime to string reads the Julian day number as text, text `"true"` to boolean reads false, string and binary hands out the raw bytes. |
| To or from point2d, point3d | No | |
| Primitive to enumeration with that backing type | Yes | Non-strict only. |
| Primitive to strict enumeration with that backing type | No | Also when all values match an enumerator. |
| Enumeration to its backing type | Yes | |
| Enumeration to other enumeration, same backing type | Yes | Known issue: a strict target accepts stored values outside it. |
| Primitive or enumeration to non-strict enumeration or primitive of another type | Major, data affected | As primitive to other primitive. |
| Primitive or enumeration to strict enumeration of another type | No | |
| Array element type, also to an enumeration | No | Although the same change on a single value is accepted. |
| Struct of a struct or struct array property | No | |
| Kind (primitive, array, struct, struct array, navigation) | No | |
| Type change together with moving the property to a base class | Yes, moves data | |

## Struct classes

Struct members follow the property rules. A change to a member applies at every place the struct is used.

| Change | Allowed | Notes |
|---|---|---|
| Add a struct class | Yes | |
| Delete a struct class | No | Also when unused and as a major change. |
| Add a member | Yes | Existing values read NULL for it. Known issue: rejected when a class that uses the struct is in a schema outside the import. |
| Delete a member | Major, data affected | Known issue: the member disappears from reads, but its values stay stored and come back when it is added again. |
| Change a member's type | Major, data affected | Like a property type change. Known issue: reads of struct arrays crash. |
| Member label, category, min/max | Yes | |

## Relationship classes

Class and property rules apply where this table says nothing else. "Link table" means a relationship stored in its own table; "foreign key" means one stored as a navigation property.

| Change | Allowed | Notes |
|---|---|---|
| Add a relationship class | Yes | Schema policies can reject it. |
| Add a subclass of a constraint class | Yes | Rejected when it gets its own table under a link table end. |
| Delete a link table relationship | Major, data affected | Instances deleted. |
| Delete a foreign key relationship | No | |
| Add a property to a link table relationship | Yes | Known issue: ECSQL cannot read it once the table overflows into a second table. |
| Add a property to a foreign key relationship | No | Also on a new foreign key relationship. |
| Delete a property | | Property rules apply; link tables with their own table have no shared columns. |
| Strength, strength direction | No | |
| Raise upper multiplicity | Yes | Link tables and the end that holds a foreign key; the other end is rejected, as is a one-to-one physical foreign key. Known issue: the old unique index stays and rejects a second relationship. |
| Lower upper multiplicity, any change to lower multiplicity | No | |
| Make a constraint polymorphic | Yes | Rejected when the constraint classes span several tables. |
| Make a constraint non-polymorphic | No | |
| Replace a constraint class with a base class of it | Yes | Works for a single constraint class. Known issue: replacing several fails without a reason. |
| Add a constraint class | No | Known issue: fails without a reason. |
| Narrow or replace a constraint class otherwise | No | |
| Abstract constraint | Yes | Known issue: accepted, not stored. |
| Role label, constraint custom attributes | Yes | Known issue: skipped without notice when the same constraint gets a multiplicity change. |
| Insert a base class | Yes, moves data | |
| Seal, or abstract to none, on a link table | Yes | |
| Unseal a link table with its own table | No | |
| Seal or unseal a foreign key relationship | No | |
| Make abstract | No | |
| `ForeignKeyConstraint`, `LinkTableRelationshipMap` | | See [Custom attributes ECDb acts on](#custom-attributes-ecdb-acts-on). |

## Custom attribute classes and instances

ECDb stores custom attribute instances as XML and reads them with the current definition of their class. A class change does not rewrite stored instances.

| Change | Allowed | Notes |
|---|---|---|
| Add a custom attribute class | Yes | |
| Delete a custom attribute class | Major, data affected | Its instances are removed, also from schemas outside the import. |
| Add a property | Yes | |
| Delete a property | Major, data affected | Known issue: the value disappears from reads, but stays in stored instances and comes back when the property is added again. |
| Change a property type | Major, data affected | Stored values that don't fit the new type read NULL. |
| `appliesTo` | Yes | Known issue: accepted, not stored. Narrowing it below existing uses is accepted too. |
| Add, change or remove an instance on an existing item | Yes | Except the custom attributes in the next section. |

## Custom attributes ECDb acts on

These rules apply to custom attributes on existing items. On new items they are taken as they are.

| Custom attribute | Allowed | Notes |
|---|---|---|
| `ECDbMap:ClassMap`, `ShareColumns`, `JoinedTablePerDirectSubclass`, `PropertyMap`: add, change, remove | No | Also when the data would fit. |
| New base class that brings `ShareColumns` or `JoinedTablePerDirectSubclass` | Yes | Only classes mapped afterwards get the new layout. `OwnTable`, and `ShareColumns` inside a hierarchy that already shares columns, are rejected. |
| New property with a NOT NULL or UNIQUE `PropertyMap` on an existing table | No | |
| New property with `IsNullable=False` or `IsUnique=True` in a shared column | Yes, data affected | Accepted with a warning and not enforced: NULL and duplicate values can be written. `ColumnName` and `Collation` are rejected. |
| `ECDbMap:DbIndexList`: add an index, add or remove indexed properties | Yes | Built on the existing rows. A unique index over duplicate values fails. Deleting an indexed property while the index still names it is rejected. |
| `DbIndexList`: change `IsUnique`, remove or rename an index | No | Known issue: setting `IsUnique` where it was left out is accepted and makes the index unique. Setting `Where` where it was left out is accepted. |
| `ECDbMap:ForeignKeyConstraint`: add, change, remove | No | |
| `ECDbMap:LinkTableRelationshipMap`: add | No | Setting `AllowDuplicateRelationships` is accepted and ignored. |
| `ECDbMap:QueryView`: change the query | Yes | Also together with new properties of the view class. A change that breaks a view query, like deleting a property it selects, is rejected. |
| `ECDbMap:QueryView`: add or remove on an existing class, any `ForeignKeyView` change | No | Rejected although views store no data. New view classes can be added, and deleted as a major change. |
| `ECDbMap:ImportRequiresVersion`, `UseRequiresVersion`: add, change, remove | Yes | An `ImportRequiresVersion` newer than the software rejects the import. |
| `ECDbSchemaPolicies`: opt in or out | Yes | Only items added afterwards are checked. |
| `CoreCustomAttributes:DateTimeInfo`: kind | Yes, data affected | Switching between Utc and Unspecified, or adding or removing `DateTimeInfo`, adds or drops the `Z` on read. Known issue: Local is accepted, but the property can no longer be written. |
| `DateTimeInfo`: component | Yes, data affected | Date to DateAndTime shows `T00:00:00.000`. DateAndTime to Date hides the stored time of day. |
| `CoreCustomAttributes:ClassHasCurrentTimeStampProperty` on an existing property | Yes | Existing values stay, rows are stamped when they change. A new timestamp property on a class with its own table is rejected. Known issues: rows inserted afterwards get NULL, and rows holding NULL are not stamped; deleting or moving a property of the class stamps every instance whose values are cleared or moved, so they show up as modified in the next changeset. |
| `BisCore:ReservedPropertyNames` | Yes | Rejected when a class in the import already uses the name. Known issue: subclasses outside the import are not checked; they keep the property, and every later change to them is rejected. |
| `SchemaUpgradeCustomAttributes:AllowUnitChange` | Yes | Takes effect in the import that adds it. |
| `BisCore:SchemaHasBehavior`, `ClassHasHandler`, `CustomHandledProperty`, `AutoHandledProperty` | Yes | Regular custom attributes for ECDb. |

## Enumerations

| Change | Allowed | Notes |
|---|---|---|
| Add an enumeration | Yes | |
| Delete an enumeration | Major | Properties using it switch to its backing type in the same import; values kept. |
| Rename | Major | Values kept when the references move along, see [Renames](#renames). |
| Label, description | Yes | |
| Backing type | No | |
| Strict to non-strict | Yes | |
| Non-strict to strict, or remove `isStrict` | No | Also when all values match. A missing `isStrict` means strict. |
| Add an enumerator | Yes | |
| Delete an enumerator | No | Also unused and in dynamic schemas. |
| Enumerator name or value | No | |
| Enumerator label, description, order | Yes | |

## KindOfQuantities and property categories

| Change | Allowed | Notes |
|---|---|---|
| Add a KindOfQuantity | Yes | |
| Delete a KindOfQuantity | Major | Properties lose the unit, values kept. |
| Rename a KindOfQuantity | Major | Values kept when the references move along. |
| Label, description, relative error | Yes | Removing the relative error is rejected. |
| Presentation formats: add, change, remove | Yes | |
| Persistence unit of the KindOfQuantity | No | Also with `AllowUnitChange` on every property. Switch properties to another KindOfQuantity instead, see [Properties](#properties). |
| Add a property category | Yes | |
| Delete a property category | Yes | No version requirement. Rejected while a property still references it. |
| Rename a property category | Yes | When the references move along. |
| Category label, description, priority | Yes | |

## Units, phenomena, unit systems, constants

These store no data, but a unit can be the persistence unit of stored values.

| Change | Allowed | Notes |
|---|---|---|
| Add a unit, phenomenon, unit system, constant, inverted unit | Yes | |
| Delete or rename any of them | No | Also unused and as a major change. |
| Label, description | Yes | |
| Phenomenon definition | No | |
| Unit definition, phenomenon, unit system | No | |
| Numerator, denominator, offset | Yes | Only from unset to its default (1, 1, 0). |
| Constant and unit, inverted unit and unit, inverted unit target | No | |

## Formats

| Change | Allowed | Notes |
|---|---|---|
| Add a format | Yes | |
| Delete or rename a format | No | Also unused. |
| Label, description, type, precision, traits, round factor, sign, separators, min width | Yes | |
| Composite: spacer, unit labels | Yes | |
| Composite: add, change or remove a unit | No | |
| `ratioType`, azimuth settings | | Not read from ECXml, so changes never reach the file. |

## Known issues

The behaviours marked "known issue" above are tracked in the backlog. They fall into four groups:

- **Accepted, values lost or misread.** Moving a property from a base class to its subclasses; moving or inheriting a property over a sibling's column of its own with another type; adding a mixin over existing overrides in different columns; a strict enumeration target that accepts stored values outside it; `IsUnique` set on an existing index where it was left out, although other index changes are rejected.
- **Accepted, not stored.** Abstract constraints, custom attribute `appliesTo`, schema custom attributes that ECDb rejects, role labels and constraint custom attributes changed together with a multiplicity.
- **Rejected or failed without a reason.** Two versions of a referenced schema in one import; sealing a class with subclasses in another schema; adding or replacing several constraint classes; inserting a class directly under a `JoinedTablePerDirectSubclass` root; a base property conflicting in type with a subclass in another schema; deleting a read-only property; deleting a mixin property or moving it to the class; deleting a mixin together with its uses; adding a struct member used only in another schema.
- **Side effects.** Deleted struct members, custom attribute properties and mixins leave their values behind and show them again when re-added; timestamp properties are stamped by schema updates and not maintained for new rows; the V8 legacy import drops sibling changes when it skips one; a local, unpushed transaction is rebased with the old column layout after a schema changeset; `Local` date-time kind makes a property unwritable; removing a KindOfQuantity with a non-empty `To` unit crashes; a link table property in an overflow table cannot be read; a struct array whose member type changed cannot be read.