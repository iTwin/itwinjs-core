---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Backend](#backend)
    - [Versioned settings for organizations, iTwins, and iModels](#versioned-settings-for-organizations-itwins-and-imodels)
  - [Common](#common)
    - [Multiple iModel settings container error](#multiple-imodel-settings-container-error)
  - [API deprecations](#api-deprecations)
    - [@itwin/core-backend](#itwincore-backend)
  - [Breaking changes](#breaking-changes)
    - [Settings container versioning and block size rollout](#settings-container-versioning-and-block-size-rollout)

## Backend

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

New settings containers use 64 KiB blocks instead of 4 MiB, storing only changed 64 KiB blocks per publish. Existing settings containers and resource `WorkspaceDb` containers keep 4 MiB blocks. A Cloud SQLite cache accepts one block size. When block sizes differ, `Workspace` (reads) and `WorkspaceEditor` (writes) open additional caches (`Workspace-1`, `WorkspaceEditor-1`, up to 4 per family, `20G` each).

See [Workspaces and settings]($docs/learning/backend/Workspace.md#itwin-and-imodel-settings) for full details.

## Common

### Multiple iModel settings container error

Added `"multiple-imodel-settings-containers"` and optional `iModelId` to the `@beta` [ITwinSettingsError]($common). Settings discovery throws this error when an iModel has multiple settings containers in the same iTwin.

## API deprecations

### @itwin/core-backend

Deprecated `@beta` methods on [IModelHost]($backend):

- `IModelHost.getITwinWorkspace(props)`: use [IModelHost.getITwinWorkspace]($backend) with `{ iTwinId, iModelId? }`. For offline startup, store container lists and tokens in your [BlobContainer.service]($backend) client (with database blocks in the local Cloud SQLite cache). To inspect an older version, use [Workspace.getWorkspaceDb]($backend). This overload still loads the supplied [WorkspaceDbSettingsProps]($backend) directly.
- `IModelHost.saveSettingDictionary(iTwinId, name, settings)`: use [WorkspaceEditor.saveSettingDictionary]($backend) with `{ iTwinId, name, settings }`.
- `IModelHost.deleteSettingDictionary(iTwinId, name)`: use [WorkspaceEditor.deleteSettingDictionary]($backend) with `{ iTwinId, name }`.

Both deprecated write methods forward to their replacements and follow the same publishing rules.

## Breaking changes

### Settings container versioning and block size rollout

The workspace and settings APIs are `@beta`. Existing code still compiles, but mixed-version deployments require updating older apps before any 5.17+ save creates a 64 KiB container:

- **5.9–5.16 block size mismatch:** Older apps use one cache per family. They throw `block size mismatch` if they open both a 4 MiB container and a new 64 KiB settings container (in either order, even across iTwins). Pre-5.17 containers stay at 4 MiB. Update to 5.17+ before creating new 64 KiB containers.
- **5.9–5.14 iModel discovery:** Older apps treat an iModel settings container as an iTwin container. They throw `multiple-itwin-settings-containers` if an iTwin container (or two iModel containers) exists, or read and write a lone iModel container as iTwin settings. Update to 5.15+ for discovery, or 5.17+ to also avoid `block size mismatch`.
- **5.9–5.16 writers after `1.0.0`:** After a container publishes `1.0.0`, saves and deletes from 5.9–5.16 apps stay unpublished. Readers on 5.17+ ignore those edits until the next 5.17+ save or delete publishes them. Update writers to 5.17+.
