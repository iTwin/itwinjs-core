# Workspaces and settings

iTwin.js applications need shared configuration (such as unit systems or pricing) and reference data (such as fonts or templates) across organizations, iTwins, and iModels. iTwin.js provides three building blocks: **settings** for structured configuration, **[WorkspaceDb]($backend)s** for versioned cloud data, and **[Workspace]($backend)** objects that load settings and open referenced `WorkspaceDb`s.

> The workspace and settings APIs are `@beta` and may change.

```mermaid
flowchart LR
    subgraph W["Workspace (effective settings)"]
        direction LR
        A["App defaults"] -->|"overridden by"| O["Organization"]
        O -->|"overridden by"| T["iTwin"]
        T -->|"overridden by"| M["iModel"]
    end
```

A [Workspace]($backend) combines all four scopes to compute the effective value of each setting. Each scope stores only its own overrides, so an iModel can override one setting while inheriting the rest from the iTwin, organization, or app defaults. Each scope has a numeric [SettingsPriority]($backend). When two scopes define the same setting, the higher priority wins. Array settings with `combineArray: true` merge across scopes instead.

> **Settings are configuration, not iModel data.** The price of one tree is a setting. A planting estimate computed from that price belongs in the iModel.

Before using cloud settings or `WorkspaceDb`s, configure [IModelHost.authorizationClient]($backend) and a [BlobContainer.ContainerService]($backend) implementation on [BlobContainer.service]($backend).

## iTwin and iModel settings

The examples below configure **LandscapePro**, an imaginary app that plants trees in an iModel. **Acme Landscaping** (organization) uses it for **Riverside Park** (iTwin) and **North Lawn** (iModel).

### 1. Register a schema and app default

A [SettingGroupSchema]($backend) describes each setting's name, type, and default value. Register your schema after [IModelHost.startup]($backend), for example in an [IModelHost.onAfterStartup]($backend) listener. [IModelHost.shutdown]($backend) unregisters all schemas, so register them again after each startup:

```ts
[[include:LandscapePro.RegisterSchema]]
```

- `schemaPrefix` (`"landscapePro"`) prefixes every setting name so apps do not collide.
- `flora/treeDbs` extends `itwin/core/workspace/workspaceDbList` and holds `WorkspaceDb` references rather than tree data. `combineArray: true` merges lists from all scopes.
- `hardinessRange` sets a schema `default` (`1` to `13`) and marks `minimum` and `maximum` as `required`.

Add the application's default price in [IModelHost.appWorkspace]($backend) at [SettingsPriority.defaults]($backend) so startup settings files (`SettingsPriority.application`) can override it:

```ts
[[include:LandscapePro.AddAppDefaults]]
```

### 2. Save settings

> Administrators with `settings_write` permission usually edit settings through a UI tool, such as a settings editor. These examples call [WorkspaceEditor]($backend) directly. They show how an administrator sets a price of `450` per tree for every iTwin in the organization unless an iTwin overrides it.

Save a named set of key-value pairs (a [SettingsDictionary]($backend)) to an organization, iTwin, or iModel with [WorkspaceEditor.saveSettingDictionary]($backend). In the example below, `organizationId`, `iTwinId`, and `iModelId` identify Acme Landscaping, Riverside Park, and North Lawn. Name the dictionary after your `schemaPrefix` (`"landscapePro"`) because all apps share one container per scope. Each of these three scopes has its own container, so all three can use the same dictionary name:

```ts
[[include:LandscapePro.SaveSettings]]
```

- Pass the organization's `iTwinId` for organization settings, the iTwin's `iTwinId` for iTwin settings, and add `iModelId` for an iModel.
- The first save creates the container and publishes `1.0.0`. Later saves replace the dictionary and publish a new immutable version (`versionType` defaults to `"patch"` and accepts `"minor"` or `"major"`).
- A save that changes nothing publishes no version (unless an unpublished draft already exists). Saving needs `settings_write` permission and writes nothing to the iModel (no iModel lock or changeset).

### 3. Read settings

Call [IModelHost.getITwinWorkspace]($backend) to read the combined settings of an iTwin and optional iModel. It finds the organization container automatically, then uses [IModelHost.appWorkspace]($backend) for any unset values:

```ts
[[include:LandscapePro.ReadSettings]]
```

The caller owns the returned [OwnedWorkspace]($backend). Use `using` to dispose it automatically, or call `close()` in a `finally` block. [Settings.onSettingsChanged]($backend) fires only for changes to a workspace's own dictionaries, not for newly published cloud versions. Call [IModelHost.getITwinWorkspace]($backend) again after a save to read the new version.

### 4. Delete settings

Delete a scope's dictionary and publish a new version with [WorkspaceEditor.deleteSettingDictionary]($backend). LandscapePro then uses the schema default for `hardinessRange` (`1` to `13`):

```ts
[[include:LandscapePro.DeleteSettings]]
```

### 5. Draft and publish settings

Pass `draft: true` to [WorkspaceEditor.saveSettingDictionary]($backend) or [WorkspaceEditor.deleteSettingDictionary]($backend) to stage changes before users see them. Draft edits stay unpublished until you publish them together as one version with [WorkspaceEditor.publishSettingsDraft]($backend):

```ts
[[include:LandscapePro.DraftSettings]]
```

- Readers ignore drafts unless they pass `includeDraft: true` to [IModelHost.getITwinWorkspace]($backend).
- A non-draft save or delete publishes any existing draft along with its change.
- Call [WorkspaceEditor.discardSettingsDraft]($backend) to discard a draft without affecting published versions.
- Do not pass `versionType` when `draft` is `true`. Pass `versionType` to `publishSettingsDraft` instead.

## WorkspaceDbs

Store large, binary, or shared data in [WorkspaceDb]($backend)s rather than inside JSON settings. A [WorkspaceContainer]($backend) is the unit of access control and write locking. Inside it, each `WorkspaceDb` is [semantically versioned](https://semver.org/) and stores named strings ([WorkspaceDb.getString]($backend)) or blobs ([WorkspaceDb.getBlob]($backend)).

```mermaid
flowchart LR
    S["Settings JSON<br/>landscapePro/flora/treeDbs"] --> D1["Dogwood WorkspaceDb (v1.0.0)<br/>Owned by Acme Landscaping<br/>Pagoda Dogwood, Roughleaf Dogwood"]
    S --> D2["Fir WorkspaceDb (v1.0.0)<br/>Owned by Riverside Park<br/>Pacific Silver Fir, Balsam Fir"]
```

Every iTwin in the organization can reuse an organization-owned library (Acme Landscaping's dogwoods). An iTwin-owned library (Riverside Park's firs) adds project-specific trees without affecting other iTwins.

### 1. Create and publish a `WorkspaceDb`

> Administrators usually edit `WorkspaceDb`s in a UI tool. These examples call [WorkspaceEditor]($backend) directly.

LandscapePro stores each tree genus in its own `WorkspaceDb` (a tree library). Creating a container creates an empty `0.0.0` database. Every edit follows five steps:

1. Acquire the write lock with a user name.
2. Create a new version (when publishing or updating an immutable version).
3. Open the database and edit entries.
4. Close the database.
5. Release the lock to upload, or call [EditableWorkspaceContainer.abandonChanges]($backend) to discard.

These helpers implement that lock sequence and publish version `1.0.0`:

```ts
[[include:LandscapePro.CreateTreeDb]]
```

Acme Landscaping publishes its dogwood library (`cornusProps`), and Riverside Park publishes its fir library (`abiesProps`):

```ts
[[include:LandscapePro.AddTrees]]
```

### 2. Reference `WorkspaceDb`s in settings and query them

Add each tree library reference to `landscapePro/flora/treeDbs`. Because each save replaces the whole dictionary, spread the existing dictionary first so earlier settings stay intact:

```ts
[[include:LandscapePro.LinkTreeDbs]]
```

Open the listed `WorkspaceDb`s with [Workspace.getWorkspaceDbs]($backend), open each database once, and query its entries with [WorkspaceDb.queryResources]($backend):

```ts
[[include:LandscapePro.GetAvailableTrees]]
[[include:LandscapePro.QuerySiteTrees]]
```

`getAvailableTrees` combines both libraries and returns every tree overlapping zones `6` to `8`: Balsam Fir (zones `3` to `6`) and Pagoda Dogwood (zones `4` to `8`). Pass a `problems` array to `getWorkspaceDbs` so load errors do not look like missing entries. Disposing the workspace releases every `WorkspaceDb` it opened.

### 3. Publish a new version

Versions `0.x` and prereleases stay editable. A version `1.0.0` or higher becomes immutable when you release the write lock. Calling [EditableWorkspaceContainer.createNewWorkspaceDbVersion]($backend) copies a published version into a new version. The new version stays editable until you release the write lock:

```ts
[[include:LandscapePro.CreatePatch]]
```

Earlier, Acme Landscaping saved its dogwood library reference with `version: "^1"`:

```ts
"landscapePro/flora/treeDbs": [{ ...cornusProps, version: "^1" }]
```

Because `"^1"` matches the newest `1.x` version, reopening the workspace loads version `1.0.1` and includes the Northern Swamp Dogwood without editing settings. Always set `version` explicitly on [WorkspaceDbProps]($backend):

| `version` | Resolves to                                                                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Omitted   | Newest non-prerelease version, including `0.x` or `2.0.0`. `getWorkspaceDbs` does not apply the `workspaceDb` schema default (`"^1"`).                                                                                  |
| `"^1"`    | Newest `1.x` version. A workspace queries the cloud for new versions when it is the first open workspace in the process to connect to the container. Close other workspaces using that container to load a new version. |
| `"1.0.0"` | Exact version `1.0.0`.                                                                                                                                                                                                  |

### 4. Keep an existing site on v1 while a new site uses v2

In Year 2, **Riverside Park** opens a second site on the other side of the river (**South Meadow**, `southMeadowId`). Riverside Park publishes version `2.0.0` of its fir library (`abiesProps`) with a new species (**Fraser Fir**). Because **North Lawn** asks for `"^1"`, it stays on `1.0.0`, while **South Meadow** asks for `"^2"` and loads `2.0.0`:

```ts
[[include:LandscapePro.MajorVersionSite]]
```

The same pattern works for shared settings templates. Store a template in a versioned `WorkspaceDb` and reference it in [WorkspaceSettingNames.settingsWorkspaces]($backend) so existing sites keep `"^1"` while new sites use `"^2"`.

---

That completes the LandscapePro walkthrough. The reference sections below cover settings containers, schema evolution, and migration from iModel-embedded settings.

## Settings containers

A settings container is a cloud container with `containerType: "settings"`. For an organization, pass its top-level account iTwin as `iTwinId`. Administrators list settings containers for an iTwin and its iModels with [WorkspaceEditor.queryContainers]($backend). iTwin.js assigns default labels `"iTwin settings"` and `"iModel settings"`:

```ts
[[include:LandscapePro.FindSettingsContainers]]
```

A scope must have at most one settings container. If a scope has more than one, [IModelHost.getITwinWorkspace]($backend) and the [WorkspaceEditor]($backend) settings methods throw an error. To recover:

1. List containers with `queryContainers` and filter to the duplicate scope (`iModelId === undefined` for an iTwin or organization, or matching `iModelId` for an iModel).
2. Call `BlobContainer.service.requestToken` for each `containerId` to obtain `baseUri`, `provider`, and `token`.
3. Open `dbName: "settings-db"` with [Workspace.getWorkspaceDb]($backend) (passing `storageType: provider` and `accessToken: token`), and copy out any dictionaries you need to keep.
4. Delete extra containers with `BlobContainer.service.delete({ baseUri, containerId, userToken })`.
5. Once only one container remains, save any copied dictionaries into it with [WorkspaceEditor.saveSettingDictionary]($backend).

For fast startup and offline use, configure your [BlobContainer.service]($backend) client to persist container lists and tokens locally. Offline reads also require the database blocks in the local Cloud SQLite cache. Legacy containers with only version `0.0.0` still load, and the next save publishes `1.0.0`.

## Evolving a settings schema

iTwin.js validates settings on read, not on save. Typed getters validate the runtime type and throw when it is wrong. `getObject` and `getArray` also validate registered schemas, including `required` fields. JSON Schema bounds such as `minimum` and `maximum` guide UI editors only.

> **Always set a schema `default` on `object` and `array` settings.** Without a schema `default`, a registered `object` or `array` receives `{}` or `[]`. Fallback arguments on `getObject` and `getArray` then have no effect. If the object has `required` fields, `getObject` throws on `{}`.

Older and newer app versions often read the same settings container. Only add settings or optional properties:

| Schema change                                          | Effect on existing data                          | Guidance                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a new setting                                      | Uses schema `default`                            | Safe. iTwin.js applies a default only when it is not `0`, `false`, or `""` (pass a fallback on read for those). Set a `default` for objects with `required` fields.                |
| Add an optional `object` property                      | Missing on older objects                         | Safe. iTwin.js fills a property default only when it is not `0`, `false`, or `""`.                                                                                                 |
| Stop using a setting or property                       | iTwin.js ignores unknown properties              | Safe.                                                                                                                                                                              |
| Add a `required` field, change `type`, or rename a key | Throws on read, or loses configuration on rename | Add a new setting name instead. Schema defaults live at priority `0`, so inspect [Settings.getSettingEntries]($backend) for an entry with `priority > 0` before using the old key. |

Use [Settings.getSetting]($backend) for a raw read without schema validation when converting incompatible data.

## Moving settings out of an iModel

Previously, apps stored settings inside the iModel with [EditTxn.saveSettingDictionary]($backend) (or the deprecated [IModelDb.saveSettingDictionary]($backend)) and read them from [IModelDb.workspace]($backend). Settings in an iModel require opening the iModel, have no independent versions, and need a changeset to update.

[IModelDb.workspace]($backend) does not load cloud settings containers, and iTwin.js still reads built-in `itwin/core/*` settings (such as `itwin/core/gcs/*`) from it. Move only your application's own dictionaries.

First, copy the dictionary to the cloud container, merging so values already in the cloud win:

```ts
[[include:LandscapePro.CopyLegacySettings]]
```

Next, update every deployed app version to read from [IModelHost.getITwinWorkspace]($backend). Finally, delete the embedded dictionary and push the briefcase change:

```ts
[[include:LandscapePro.DeleteLegacySettings]]
```
