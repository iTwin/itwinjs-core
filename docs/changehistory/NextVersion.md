---
publish: false
---
# NextVersion

<!-- prettier-ignore -->
- [NextVersion](#nextversion)
  - [Backend](#backend)
    - [Versioned settings for organizations, iTwins, and iModels](#versioned-settings-for-organizations-itwins-and-imodels)
  - [API deprecations](#api-deprecations)
    - [IModelHost settings workspace methods](#imodelhost-settings-workspace-methods)
  - [Breaking changes](#breaking-changes)
    - [Settings container versioning and block size rollout](#settings-container-versioning-and-block-size-rollout)

## Backend

### Versioned settings for organizations, iTwins, and iModels

Settings containers now keep a version history. An application can read the settings of an organization, an iTwin, and an iModel from one workspace. Previously, every save overwrote `settings-db:0.0.0` in place, so there was no history to inspect or restore.

New *(beta)* APIs:

- [IModelHost.getITwinWorkspace]($backend) now accepts a [GetITwinWorkspaceArgs]($backend) object (`{ iTwinId, iModelId? }`) in addition to the existing `iTwinId` string shorthand. It returns an [OwnedWorkspace]($backend) over [IModelHost.appWorkspace]($backend) that combines the organization ([SettingsPriority.organization]($backend)), iTwin ([SettingsPriority.iTwin]($backend)), and optional iModel ([SettingsPriority.iModel]($backend)) settings containers. It loads the latest published version of each container and ignores prereleases. A container that has only `settings-db:0.0.0` still loads.
- [WorkspaceEditor.saveSettingDictionary]($backend) and [WorkspaceEditor.deleteSettingDictionary]($backend) update the settings container of an iTwin, or of an iModel when you supply `iModelId`. The first save creates the container and publishes `1.0.0`. Each later change publishes a new immutable version using `versionType` (`"patch"` by default, or `"minor"` or `"major"`). A no-op save or delete publishes nothing unless an unpublished prerelease draft already exists in the container, in which case it publishes that draft. Readers see the new version when they next call [IModelHost.getITwinWorkspace]($backend).
- New settings containers use 64 KiB blocks instead of 4 MiB, so each version uses about 64 KiB instead of 4 MiB. Existing settings containers keep their block size and continue to work. Other workspace containers still use 4 MiB blocks. Every container in a Cloud SQLite cache must share one block size. Workspaces now connect a container to a second cache when its block size differs from the first cache.

See [Settings]($docs/learning/backend/Workspace.md#itwin-and-imodel-settings) for details.

## API deprecations

### IModelHost settings workspace methods

Deprecated *(beta)* APIs:

| Deprecated | Replacement |
|---|---|
| `IModelHost.getITwinWorkspace(props)` | `IModelHost.getITwinWorkspace({ iTwinId, iModelId })` to load the latest published version of each scope (for startup and offline use, give the [BlobContainer.service]($backend) client a persistent cache). To inspect a specific historical version of a settings container, open it with [Workspace.getWorkspaceDb]($backend). |
| `IModelHost.saveSettingDictionary(iTwinId, name, settings)` | `WorkspaceEditor.saveSettingDictionary({ iTwinId, name, settings })` |
| `IModelHost.deleteSettingDictionary(iTwinId, name)` | `WorkspaceEditor.deleteSettingDictionary({ iTwinId, name })` |

The deprecated save and delete methods forward to their replacements and publish a version. `IModelHost.getITwinWorkspace(props)` continues to load the supplied [WorkspaceDbSettingsProps]($backend) directly.

## Breaking changes

### Settings container versioning and block size rollout

Your code needs no changes, but rollout order matters when applications on different iTwin.js versions share settings:

- **Update the applications that read or write settings first.** Earlier versions use one cache for workspace containers and one for `WorkspaceEditor` and `IModelHost.saveSettingDictionary`. Once either cache connects a container of one block size (4 MiB or 64 KiB), it cannot open a container of the other block size. The operation fails with `block size mismatch`.
- Earlier versions still save into an unpublished prerelease, which [IModelHost.getITwinWorkspace]($backend) now ignores. Their edits appear after the next save from this version, which publishes them too.
- Earlier versions do not load iModel settings containers. In versions 5.9 to 5.14, [IModelHost.getITwinWorkspace]($backend) also counts an iModel settings container as an iTwin container. Once an iModel has a settings container, those versions fail to load the iTwin's settings with `multiple-itwin-settings-containers`. Update all applications that read an iTwin's settings before you save iModel settings in it.
