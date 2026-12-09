/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Workspace
 */

import { ITwinSettingsError } from "@itwin/core-common";
import { AccessToken, GuidString } from "@itwin/core-bentley";
import { WorkspaceContainerId, WorkspaceDbSettingsProps } from "./Workspace";
import { BlobContainer } from "../BlobContainerService";
import { IModelHost } from "../IModelHost";
import { constructSettingsEditor, getSettingsEditor, publishSettingsChange } from "../internal/workspace/SettingsEditorImpl";
import { EditableWorkspaceContainer, EditableWorkspaceDb, WorkspaceEditor } from "./WorkspaceEditor";
import { SettingsPriority } from "./Settings";
import { settingsWorkspaceDbName } from "./SettingsDb";

/** The default resource name used to store settings in a [[WorkspaceDb]].
 * This is the key under which all settings are stored in the SQLite `strings` table.
 * When loading settings at runtime via [[Workspace.loadSettingsDictionary]], the `resourceName` defaults
 * to this value, ensuring the read and write paths always agree on which key to use.
 * @internal
 */
export const settingsResourceName = "settingsDictionary";

/** @internal */
export namespace SettingsEditor {
  /** The type of workspace container used to store settings. */
  export const containerType = "settings";

  /**
   * Create a new [[SettingsEditor]] for creating new versions of [[SettingsDb]]s.
   * @note The caller becomes the owner of the SettingsEditor and is responsible for calling [[SettingsEditor.close]] on it when finished.
   * @note It is illegal to have more than one SettingsEditor active in a single session.
   */
  export async function constructForITwin(iTwinId: GuidString): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer }> {
    return constructSettingsEditor({ iTwinId });
  }

  /**
   * Obtain a [[SettingsEditor]] for the existing settings container associated with an iTwin.
   * @returns The editor and container, or `undefined` if no settings container exists for the iTwin.
   * @note The caller becomes the owner of the SettingsEditor and is responsible for calling [[SettingsEditor.close]] on it when finished.
   * @note It is illegal to have more than one SettingsEditor active in a single session.
   */
  export async function getForITwin(iTwinId: GuidString): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer } | undefined> {
    return getSettingsEditor({ iTwinId });
  }

  /**
   * Create a [[SettingsEditor]] for the settings container of an iModel, creating the container if it does not exist.
   * The container belongs to the iModel, so iTwin discovery does not return it.
   * @note The caller owns the SettingsEditor and must call [[WorkspaceEditor.close]] when finished.
   */
  export async function constructForIModel(iTwinId: GuidString, iModelId: GuidString): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer }> {
    return constructSettingsEditor({ iTwinId, iModelId });
  }

  /**
   * Obtain a [[SettingsEditor]] for the existing settings container of an iModel.
   * @returns The editor and container, or `undefined` if the iModel has no settings container.
   * @note The caller becomes the owner of the SettingsEditor and is responsible for calling [[WorkspaceEditor.close]] on it when finished.
   */
  export async function getForIModel(iTwinId: GuidString, iModelId: GuidString): Promise<{ editor: WorkspaceEditor; container: EditableWorkspaceContainer } | undefined> {
    return getSettingsEditor({ iTwinId, iModelId });
  }

  /**
   * Write a change into a staging prerelease and publish it as a new immutable version under one write lock.
   * Also publishes an already-existing prerelease when `operation` returns `false`.
   * @param operation Edits the staging prerelease. Returns `false` if it changed nothing.
   * @param versionType How to increment the published version (default `"patch"`).
   * @returns `true` if this call published a new version.
   */
  export async function publishChange(container: EditableWorkspaceContainer, user: string, operation: (db: EditableWorkspaceDb) => boolean, versionType?: "patch" | "minor" | "major"): Promise<boolean> {
    return publishSettingsChange(container, user, operation, versionType);
  }
}

/**
 * Help locate and obtain access to known containers with type "settings".
 * @internal
 */
export namespace SettingsContainers {
  function requireBlobContainerService(): BlobContainer.ContainerService {
    if (undefined === BlobContainer.service)
      ITwinSettingsError.throwError("blob-service-unavailable", { message: "BlobContainer.service is not available." });
    return BlobContainer.service;
  }

  /**
   * Query the [[BlobContainer]] service for all settings containers associated with a given iTwin.
   * Automatically filters by `containerType: "settings"`.
   * @note Requires [[IModelHost.authorizationClient]] to be configured.
   */
  async function queryContainers(args: BlobContainer.QueryContainerProps, userToken: AccessToken, service: BlobContainer.ContainerService): Promise<BlobContainer.MetadataResponse[]> {
    return service.queryContainersMetadata(userToken, { ...args, containerType: SettingsEditor.containerType });
  }

  /**
   * Query the [[BlobContainer]] service for the iTwin-root settings container associated with a given iTwin.
   * Only containers without an iModelId in their query metadata are considered.
   * @returns The containerId, or `undefined` if no matching container is found.
   * @throws if more than one matching container is found.
   */
  export async function getITwinContainerId(iTwinId: GuidString): Promise<WorkspaceContainerId | undefined> {
    const service = requireBlobContainerService();
    const containers = (await queryContainers({ iTwinId }, await IModelHost.getAccessToken(), service)).filter((container) => undefined === container.iModelId);
    if (containers.length > 1) {
      ITwinSettingsError.throwError("multiple-itwin-settings-containers", {
        message: `Multiple iTwin settings containers were found for '${iTwinId}', so a container cannot be automatically selected.`,
        iTwinId,
      });
    }
    return containers[0]?.containerId;
  }

  async function findIModelContainerId(iTwinId: GuidString, iModelId: GuidString, userToken: AccessToken, service: BlobContainer.ContainerService): Promise<WorkspaceContainerId | undefined> {
    const containers = (await queryContainers({ iTwinId, iModelId }, userToken, service)).filter((container) => iModelId === container.iModelId);
    if (containers.length > 1) {
      ITwinSettingsError.throwError("multiple-imodel-settings-containers", {
        message: `Multiple settings containers were found for iModel '${iModelId}' in iTwin '${iTwinId}', so a container cannot be automatically selected.`,
        iTwinId,
        iModelId,
      });
    }
    return containers[0]?.containerId;
  }

  /**
   * Query the [[BlobContainer]] service for the settings container of an iModel.
   * This method checks only containers whose query metadata names this iModel.
   * @returns The containerId, or `undefined` if the iModel has no settings container.
   * @throws if the query returns more than one matching container.
   */
  export async function getIModelContainerId(iTwinId: GuidString, iModelId: GuidString): Promise<WorkspaceContainerId | undefined> {
    const service = requireBlobContainerService();
    return findIModelContainerId(iTwinId, iModelId, await IModelHost.getAccessToken(), service);
  }

  /**
   * Look up settings containers for an iTwin and its account iTwin and obtain read-only access tokens.
   * @returns Container props needed by [[IModelHost.getITwinWorkspace]]. The requested iTwin's settings
   * container is returned at [[SettingsPriority.iTwin]]; the account iTwin container is returned at
   * [[SettingsPriority.organization]]. Each loads its latest published version and ignores prereleases, such as an
   * unpublished edit. A container that was never published has only `0.0.0`, which still loads.
   * @note Requires [[IModelHost.authorizationClient]] to be configured.
   * @note Requires [[BlobContainer.service]] to be configured.
   */
  export async function getITwinSettingsSources(iTwinId: GuidString): Promise<WorkspaceDbSettingsProps[] | undefined> {
    const service = requireBlobContainerService();
    const userToken = await IModelHost.getAccessToken();
    const containers = (await queryContainers({ iTwinId, includeParentITwins: { filter: "accountOnly" } }, userToken, service))
      .filter((container) => undefined === container.iModelId);
    if (containers.length === 0) return undefined;

    const seenITwins = new Set<string>();
    const sources: Array<{ containerId: string, priority: SettingsPriority }> = [];
    for (const container of containers) {
      const ownerITwinId = container.iTwinId;
      if (undefined === ownerITwinId) {
        ITwinSettingsError.throwError("missing-container-itwinid", {
          message: `Settings container '${container.containerId}' has no iTwinId. Please upgrade to a newer version of the BlobContainer service that populates iTwinId in query results.`,
          iTwinId,
        });
      }
      if (seenITwins.has(ownerITwinId)) {
        ITwinSettingsError.throwError("multiple-itwin-settings-containers", {
          message: `Multiple iTwin settings containers were found for '${ownerITwinId}', so a container cannot be automatically selected.`,
          iTwinId: ownerITwinId,
        });
      }
      seenITwins.add(ownerITwinId);

      const priority = container.accountITwinId === ownerITwinId ? SettingsPriority.organization : SettingsPriority.iTwin;
      sources.push({ containerId: container.containerId, priority });
    }

    // request the read tokens in parallel: each request can take a second or more.
    return Promise.all(sources.map(async (source) => getSettingsSource(source.containerId, source.priority, userToken, service)));
  }

  /**
   * Look up the settings container of an iModel and obtain a read-only access token.
   * @returns Container props for loading the iModel's settings at [[SettingsPriority.iModel]], or `undefined` if the iModel has no settings container.
   * @note Requires [[IModelHost.authorizationClient]] and [[BlobContainer.service]] to be configured.
   */
  export async function getIModelSettingsSource(iTwinId: GuidString, iModelId: GuidString): Promise<WorkspaceDbSettingsProps | undefined> {
    const service = requireBlobContainerService();
    const userToken = await IModelHost.getAccessToken();
    const containerId = await findIModelContainerId(iTwinId, iModelId, userToken, service);
    if (undefined === containerId)
      return undefined;
    return getSettingsSource(containerId, SettingsPriority.iModel, userToken, service);
  }

  /**
   * Obtain a read-only access token for a settings container with a known id.
   * @returns Container props for loading its latest published version at `priority`.
   */
  async function getSettingsSource(containerId: WorkspaceContainerId, priority: SettingsPriority, userToken: AccessToken, service: BlobContainer.ContainerService): Promise<WorkspaceDbSettingsProps> {
    const tokenProps = await service.requestToken({ containerId, accessLevel: "read", userToken });
    return {
      baseUri: tokenProps.baseUri,
      containerId,
      storageType: tokenProps.provider,
      accessToken: tokenProps.token,
      priority,
      dbName: settingsWorkspaceDbName,
    };
  }
}
