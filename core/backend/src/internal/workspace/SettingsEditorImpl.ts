/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Workspace
 */

import * as semver from "semver";
import { ITwinSettingsError } from "@itwin/core-common";
import { CloudSqlite } from "../../CloudSqlite";
import { IModelHost } from "../../IModelHost";
import { settingsWorkspaceDbName } from "../../workspace/SettingsDb";
import { SettingsContainers, SettingsEditor } from "../../workspace/SettingsEditor";
import { BlobContainer } from "../../BlobContainerService";
import { constructWorkspaceEditor } from "./WorkspaceImpl";
import { DiscardSettingsDraftArgs, EditableWorkspaceContainer, EditableWorkspaceDb, PublishSettingsDraftArgs, WorkspaceEditor } from "../../workspace/WorkspaceEditor";
import { SettingsScope } from "../../workspace/Workspace";
import { Setting, SettingsContainer } from "../../workspace/Settings";

/** Obtain a [[WorkspaceEditor]] for the single existing settings container of an iTwin, or of an iModel when you supply `scope.iModelId`.
 * Returns `undefined` if no container exists. Throws if the query finds multiple containers.
 * @internal
 */
export async function getSettingsEditor(scope: SettingsScope): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer } | undefined> {
  const containerId = undefined === scope.iModelId
    ? await SettingsContainers.getITwinContainerId(scope.iTwinId)
    : await SettingsContainers.getIModelContainerId(scope.iTwinId, scope.iModelId);
  if (undefined === containerId)
    return undefined;

  const editor = constructWorkspaceEditor();
  try {
    const userToken = await IModelHost.getAccessToken();
    const tokenProps = await BlobContainer.service?.requestToken({ accessLevel: "write", containerId, userToken });
    if (!tokenProps)
      ITwinSettingsError.throwError("failed-to-obtain-container-token", { message: `Failed to obtain access token for settings container '${containerId}'.`, iTwinId: scope.iTwinId, iModelId: scope.iModelId });

    const container = editor.getContainer({
      accessToken: tokenProps.token,
      baseUri: tokenProps.baseUri,
      containerId,
      storageType: tokenProps.provider,
      writeable: true,
    });

    return { editor, container };
  } catch (error) {
    editor.close();
    throw error;
  }
}

/** Construct a [[WorkspaceEditor]] for the single settings container of an iTwin, or of an iModel when you supply `scope.iModelId`.
 * Creates the container with default metadata if none exists. Throws if the query finds multiple containers.
 * @internal
 */
export async function constructSettingsEditor(scope: SettingsScope): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer }> {
  const existing = await getSettingsEditor(scope);
  if (existing)
    return existing;

  const owner = undefined === scope.iModelId ? `iTwin ${scope.iTwinId}` : `iModel ${scope.iModelId}`;
  const editor = constructWorkspaceEditor();
  try {
    const container = await editor.createNewCloudContainer({
      scope: { iTwinId: scope.iTwinId, iModelId: scope.iModelId },
      metadata: {
        label: undefined === scope.iModelId ? "iTwin settings" : "iModel settings",
        description: `Default settings container for ${owner}`,
      },
      containerType: SettingsEditor.containerType,
      dbName: settingsWorkspaceDbName,
      manifest: { workspaceName: `${owner} settings` },
    });

    return { editor, container };
  } catch (error) {
    editor.close();
    throw error;
  }
}

function validateVersionType(versionType: unknown): asserts versionType is "patch" | "minor" | "major" | undefined {
  if (undefined !== versionType && "patch" !== versionType && "minor" !== versionType && "major" !== versionType)
    throw new Error(`Invalid versionType: ${JSON.stringify(versionType)}. Must be "patch", "minor", or "major".`);
}

/** Open the settings container's draft prerelease (`>= 1.0.0-beta.0`), creating it from the newest version when none exists.
 * Must be called while holding the container's write lock.
 */
async function getDraftDbLocked(container: EditableWorkspaceContainer, cloudContainer: CloudSqlite.CloudContainer): Promise<{ db: EditableWorkspaceDb, hasExistingDraft: boolean }> {
  const latest = CloudSqlite.parseDbFileName(CloudSqlite.querySemverMatch({ container: cloudContainer, dbName: settingsWorkspaceDbName, includePrerelease: true }));
  const isBelowOne = semver.major(latest.version) === 0;
  if (isBelowOne || null === semver.prerelease(latest.version)) {
    const { newDb } = await container.createNewWorkspaceDbVersion({
      fromProps: { dbName: settingsWorkspaceDbName, version: latest.version, includePrerelease: isBelowOne },
      versionType: isBelowOne ? "premajor" : "prerelease",
      identifier: "beta",
    });
    return { db: container.getEditableDb({ dbName: settingsWorkspaceDbName, version: newDb.version, includePrerelease: true }), hasExistingDraft: false };
  }
  return { db: container.getEditableDb({ dbName: settingsWorkspaceDbName, version: latest.version, includePrerelease: true }), hasExistingDraft: true };
}

/** Shared write path for both immediate publishes (`versionType` provided) and staged drafts (`versionType` omitted),
 * keeping lock acquisition, no-op abandonment, and error recovery in one place.
 */
async function writeSettingsChange(
  container: EditableWorkspaceContainer,
  user: string,
  operation: (db: EditableWorkspaceDb) => boolean,
  versionType?: "patch" | "minor" | "major",
): Promise<boolean> {
  validateVersionType(versionType);

  const cloudContainer = container.cloudContainer;
  if (undefined === cloudContainer)
    ITwinSettingsError.throwError("no-cloud-container", { message: "Editing settings requires a cloud container." });

  const publish = undefined !== versionType;
  container.acquireWriteLock(user);
  let abandoning = false; // avoids double-abandoning in catch if the no-op abandonChanges() throws
  try {
    const { db, hasExistingDraft } = await getDraftDbLocked(container, cloudContainer);
    let changed: boolean;
    try {
      db.open();
      changed = operation(db);
    } finally {
      container.closeWorkspaceDb(db);
    }
    if (!changed && (!publish || !hasExistingDraft)) {
      abandoning = true;
      container.abandonChanges();
      return false;
    }
    if (publish) {
      await cloudContainer.uploadChanges();
      await container.createNewWorkspaceDbVersion({
        fromProps: { dbName: settingsWorkspaceDbName, version: db.version, includePrerelease: true },
        versionType,
      });
      await cloudContainer.deleteDatabase(db.dbFileName);
    }
    container.releaseWriteLock();
    return true;
  } catch (error) {
    if (!abandoning) {
      try {
        container.abandonChanges();
      } catch {
        // preserve the original error
      }
    }
    throw error;
  }
}

/** Write a change into a staging prerelease (`>= 1.0.0-beta.0`) and publish it as a new immutable version under one write lock.
 * Also publishes an already-existing prerelease when `operation` returns `false`.
 * @param operation Edits the staging prerelease. Returns `false` if it changed nothing.
 * @param versionType How to increment the published version (default `"patch"`).
 * @returns `true` if a new version was published.
 * @internal
 */
export async function publishSettingsChange(container: EditableWorkspaceContainer, user: string, operation: (db: EditableWorkspaceDb) => boolean, versionType: "patch" | "minor" | "major" = "patch"): Promise<boolean> {
  return writeSettingsChange(container, user, operation, versionType);
}

/** The editor for the settings container of `scope`, created if `create` is true and it does not exist. */
async function getScopeEditor(scope: SettingsScope, create: boolean): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer } | undefined> {
  if (undefined === scope.iModelId)
    return create ? SettingsEditor.constructForITwin(scope.iTwinId) : SettingsEditor.getForITwin(scope.iTwinId);
  return create ? SettingsEditor.constructForIModel(scope.iTwinId, scope.iModelId) : SettingsEditor.getForIModel(scope.iTwinId, scope.iModelId);
}

/** Queues in-process writes per scope so concurrent calls cannot create duplicate containers or interleave write-lock steps. */
const pendingChangesByScope = new Map<string, Promise<void>>();

/** Queues in-process writes per scope so concurrent calls cannot race to create duplicate containers or contend for the same write lock.
 * Calls for different scopes run in parallel, and a rejected operation never blocks later callers in the queue.
 */
async function enqueueScopeOperation(scope: SettingsScope, operation: () => Promise<void>): Promise<void> {
  const scopeKey = `${scope.iTwinId}/${scope.iModelId ?? ""}`;
  const prev = pendingChangesByScope.get(scopeKey) ?? Promise.resolve();
  const run = prev.catch(() => { }).then(operation);
  pendingChangesByScope.set(scopeKey, run);
  try {
    await run;
  } finally {
    if (pendingChangesByScope.get(scopeKey) === run)
      pendingChangesByScope.delete(scopeKey);
  }
}

type ChangeSettingDictionaryArgs = SettingsScope & {
  readonly name: string;
  readonly versionType?: "patch" | "minor" | "major";
  readonly draft?: boolean;
} & ({ readonly delete: true } | { readonly delete?: false, readonly settings: SettingsContainer });

/** Implementation of [[WorkspaceEditor.saveSettingDictionary]] and [[WorkspaceEditor.deleteSettingDictionary]].
 * Writes the change into a staging prerelease and publishes it as a new immutable version under one write lock (or keeps it as a draft when `args.draft` is `true`).
 * A no-op call with no pending prerelease writes and publishes nothing.
 * @internal
 */
export async function changeSettingDictionary(args: ChangeSettingDictionaryArgs): Promise<void> {
  const deleting = true === args.delete;
  if (!deleting && undefined === args.settings)
    throw new Error("settings must be provided when saving a setting dictionary.");
  if (true === args.draft && undefined !== args.versionType)
    throw new Error("versionType cannot be specified when draft is true. Pass versionType to publishSettingsDraft instead.");
  validateVersionType(args.versionType);

  await enqueueScopeOperation(args, async () => doChangeSettingDictionary(args));
}

/** Applies one dictionary save or delete against the scope's settings container, skipping writes when the stored JSON is already semantically equal. */
async function doChangeSettingDictionary(args: ChangeSettingDictionaryArgs): Promise<void> {
  const deleting = true === args.delete;
  const found = await getScopeEditor(args, !deleting);
  if (undefined === found)
    return; // deleting from a container that does not exist

  const { editor, container } = found;
  try {
    const edit = (db: EditableWorkspaceDb) => {
      const existingJson = db.getString(args.name);
      if (deleting) {
        if (undefined === existingJson)
          return false;
        db.removeString(args.name);
        return true;
      }
      const normalizedSettings = JSON.parse(JSON.stringify(args.settings));
      if (undefined !== existingJson) {
        try {
          if (Setting.areEqual(JSON.parse(existingJson), normalizedSettings))
            return false;
        } catch {
          // existing JSON is malformed; overwrite it
        }
      }
      db.updateSettingsResource(args.settings, args.name);
      return true;
    };
    if (true === args.draft)
      await writeSettingsChange(container, IModelHost.userMoniker, edit);
    else
      await SettingsEditor.publishChange(container, IModelHost.userMoniker, edit, args.versionType);
  } finally {
    editor.close();
  }
}

/** Locates the container's active draft prerelease, if any, so draft-only operations (`publishSettingsDraft`, `discardSettingsDraft`)
 * stay no-ops when the container is already at a published release (or an uninitialized `0.0.0` database).
 * Must be called while holding the container's write lock.
 */
function findLatestDraftLocked(cloudContainer: CloudSqlite.CloudContainer): { dbFileName: string, version: string } | undefined {
  const dbFileName = CloudSqlite.querySemverMatch({ container: cloudContainer, dbName: settingsWorkspaceDbName, includePrerelease: true });
  const version = CloudSqlite.parseDbFileName(dbFileName).version;
  return null === semver.prerelease(version) ? undefined : { dbFileName, version };
}

/** Runs a write-locked operation against an existing settings container without creating one if absent.
 * Snapshots `scope` before queuing so caller mutations after invocation cannot retarget the queued write.
 */
async function withExistingSettingsContainerLocked(
  scope: SettingsScope,
  operation: (container: EditableWorkspaceContainer, cloudContainer: CloudSqlite.CloudContainer) => Promise<void>,
): Promise<void> {
  const fixedScope: SettingsScope = { iTwinId: scope.iTwinId, iModelId: scope.iModelId };
  await enqueueScopeOperation(fixedScope, async () => {
    const found = await getScopeEditor(fixedScope, false);
    if (undefined === found)
      return;

    const { editor, container } = found;
    try {
      const cloudContainer = container.cloudContainer;
      if (undefined === cloudContainer)
        ITwinSettingsError.throwError("no-cloud-container", { message: "Editing settings requires a cloud container." });

      await CloudSqlite.withWriteLock({ user: IModelHost.userMoniker, container: cloudContainer }, async () => {
        await operation(container, cloudContainer);
      });
    } finally {
      editor.close();
    }
  });
}

/** Implementation of [[WorkspaceEditor.publishSettingsDraft]]. @internal */
export async function publishSettingsDraft(args: PublishSettingsDraftArgs): Promise<void> {
  const versionType = args.versionType ?? "patch";
  validateVersionType(versionType);
  await withExistingSettingsContainerLocked(args, async (container, cloudContainer) => {
    const draft = findLatestDraftLocked(cloudContainer);
    if (undefined === draft)
      return;
    await container.createNewWorkspaceDbVersion({
      fromProps: { dbName: settingsWorkspaceDbName, version: draft.version, includePrerelease: true },
      versionType: semver.major(draft.version) === 0 ? "major" : versionType,
    });
    await cloudContainer.deleteDatabase(draft.dbFileName);
  });
}

/** Implementation of [[WorkspaceEditor.discardSettingsDraft]]. @internal */
export async function discardSettingsDraft(args: DiscardSettingsDraftArgs): Promise<void> {
  await withExistingSettingsContainerLocked(args, async (_container, cloudContainer) => {
    const draft = findLatestDraftLocked(cloudContainer);
    if (undefined === draft)
      return;
    await cloudContainer.deleteDatabase(draft.dbFileName);
  });
}
