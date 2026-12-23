/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import "./StartupShutdown"; // calls startup/shutdown IModelHost before/after all tests
import { expect } from "chai";
import { join } from "node:path";
import {
  CloudSqlite, EditableWorkspaceContainer, IModelHost, IModelJsFs, SettingsContainers, SettingsEditor, SettingsPriority, settingsWorkspaceDbName, SQLiteDb,
  WorkspaceEditor,
} from "@itwin/core-backend";
import { Guid, OpenMode } from "@itwin/core-bentley";
import { AzuriteTest } from "./AzuriteTest";

describe("Versioned settings containers", () => {
  const mib4 = 4 * 1024 * 1024;

  const settingsDbs = (container: EditableWorkspaceContainer) => {
    container.cloudContainer!.checkForChanges();
    return container.cloudContainer!.queryDatabases(`${settingsWorkspaceDbName}*`).sort();
  };

  const readSetting = async (iTwinId: string, name: string) => {
    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    try {
      return {
        value: workspace.settings.getSetting(name),
        versions: workspace.settings.dictionaries.map((dict) => dict.props.workspaceDb?.version),
      };
    } finally {
      workspace.close();
    }
  };

  /** A settings container as core created them before this change: 4 MiB blocks, and every save rewrites `settings-db:0.0.0`. */
  const makeLegacySettingsContainer = async (iTwinId: string, settings: Record<string, unknown>) => {
    const containerId = Guid.createValue();
    await AzuriteTest.service.create({
      containerId,
      scope: { iTwinId },
      metadata: { containerType: SettingsEditor.containerType, label: "legacy iTwin settings" },
      userToken: AzuriteTest.service.userToken.admin,
    });
    const container = await AzuriteTest.Sqlite.makeContainer({ containerId });
    container.initializeContainer({ checksumBlockNames: true, blockSize: mib4 });
    const localFileName = join(IModelHost.cacheDir, `legacy-${containerId}.itwin-workspace`);
    WorkspaceEditor.createEmptyDb({ localFileName, manifest: { workspaceName: "legacy settings" } });
    const db = new SQLiteDb();
    db.openDb(localFileName, OpenMode.ReadWrite);
    for (const [name, value] of Object.entries(settings)) {
      db.withSqliteStatement("INSERT INTO strings(id,value) VALUES(?,?)", (stmt) => {
        stmt.bindString(1, name);
        stmt.bindString(2, JSON.stringify(value));
        stmt.step();
      });
    }
    db.saveChanges();
    db.closeDb();
    await AzuriteTest.Sqlite.uploadFile(container, AzuriteTest.Sqlite.makeCache(`legacy-${containerId}`), `${settingsWorkspaceDbName}:0.0.0`, localFileName);
    IModelJsFs.removeSync(localFileName);
    return containerId;
  };

  before(() => {
    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
    AzuriteTest.userToken = AzuriteTest.service.userToken.admin;
  });

  after(() => {
    IModelHost.authorizationClient = undefined;
    AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
  });

  it("each save that changes a dictionary publishes a version, starting at 1.0.0", async () => {
    const iTwinId = Guid.createValue();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 112 } });

    const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0"]);
      expect(await readSetting(iTwinId, "app/rate")).deep.equal({ value: 112, versions: ["1.0.0"] });

      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 118 } });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
      expect(await readSetting(iTwinId, "app/rate")).deep.equal({ value: 118, versions: ["1.0.1"] });

      // unchanged: nothing published
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 118 } });
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "app/no-such-dictionary" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);

      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "app/rates" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1", "settings-db:1.0.2"]);
      expect((await readSetting(iTwinId, "app/rate")).value).undefined;

      // versionType supports minor and major bumps
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 120 }, versionType: "minor" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1", "settings-db:1.0.2", "settings-db:1.1.0"]);
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "app/rates", versionType: "major" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1", "settings-db:1.0.2", "settings-db:1.1.0", "settings-db:2.0.0"]);

      // published versions are immutable: 1.0.0 still holds the first save
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const v1 = await IModelHost.getITwinWorkspace({ ...container.cloudProps!, dbName: settingsWorkspaceDbName, version: "1.0.0", priority: SettingsPriority.iTwin });
      expect(v1.settings.getSetting("app/rate")).equal(112);
      v1.close();
    } finally {
      editor.close();
    }
  });

  it("readers ignore a prerelease, and the next save publishes it and deletes it", async () => {
    const iTwinId = Guid.createValue();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 112 } });

    const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      // an older client edits the way core used to: into a prerelease that it never publishes
      await container.withEditableDb("older client", (db) => db.updateSettingsResource({ "app/other": 7 }, "app/other"), { dbName: settingsWorkspaceDbName });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1-beta.0"]);
      expect(await readSetting(iTwinId, "app/other")).deep.equal({ value: undefined, versions: ["1.0.0"] });

      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 118 } });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
      expect((await readSetting(iTwinId, "app/other")).value).equal(7);
      expect((await readSetting(iTwinId, "app/rate")).value).equal(118);
    } finally {
      editor.close();
    }
  });

  it("a draft is invisible to readers, and a save left unpublished is published by the next save", async () => {
    const iTwinId = Guid.createValue();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 112 } });
    const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      // an edit that changes nothing uploads nothing
      expect(await SettingsEditor.publishChange(container, "admin", () => false)).false;
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0"]);

      // a save left unpublished as a prerelease (as an older client produces)
      await container.withEditableDb("admin", (db) => {
        db.updateSettingsResource({ "app/rate": 118 }, "app/rates");
      }, { dbName: settingsWorkspaceDbName });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1-beta.0"]);
      expect(await readSetting(iTwinId, "app/rate")).deep.equal({ value: 112, versions: ["1.0.0"] });

      // the next save publishes both its own change and the draft's
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/other", settings: { "app/other": 7 } });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
      expect((await readSetting(iTwinId, "app/rate")).value).equal(118);
      expect((await readSetting(iTwinId, "app/other")).value).equal(7);

      // with no draft, a no-op change publishes nothing
      expect(await SettingsEditor.publishChange(container, "admin", () => false)).false;
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
    } finally {
      editor.close();
    }
  });

  it("a container that was never published still loads, and its first save publishes 1.0.0", async () => {
    const iTwinId = Guid.createValue();
    const containerId = await makeLegacySettingsContainer(iTwinId, { "app/rates": { "app/rate": 24 } });
    expect(await readSetting(iTwinId, "app/rate")).deep.equal({ value: 24, versions: ["0.0.0"] });

    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/more", settings: { "app/extra": 1 } });
    expect(await readSetting(iTwinId, "app/rate")).deep.equal({ value: 24, versions: ["1.0.0", "1.0.0"] });
    expect((await readSetting(iTwinId, "app/extra")).value).equal(1);

    const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      expect(container.cloudProps!.containerId).equal(containerId);
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0"]);
    } finally {
      editor.close();
    }
  });

  it("finds an iModel's settings container, which iTwin discovery leaves out", async () => {
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();
    expect(await SettingsContainers.getIModelContainerId(iTwinId, iModelId)).undefined;
    expect(await SettingsEditor.getForIModel(iTwinId, iModelId)).undefined;

    const created = await SettingsEditor.constructForIModel(iTwinId, iModelId);
    try {
      expect(await SettingsEditor.publishChange(created.container, "admin", (db) => {
        db.updateSettingsResource({ "app/rate": 130 }, "imodel/rates");
        return true;
      })).true;
    } finally {
      created.editor.close();
    }

    const containerId = await SettingsContainers.getIModelContainerId(iTwinId, iModelId);
    expect(containerId).equal(created.container.cloudProps!.containerId);
    expect(await SettingsContainers.getIModelContainerId(iTwinId, Guid.createValue())).undefined;
    expect(await SettingsContainers.getITwinContainerId(iTwinId)).undefined;
    expect(await SettingsContainers.getITwinSettingsSources(iTwinId)).undefined;

    const found = (await SettingsEditor.getForIModel(iTwinId, iModelId))!;
    try {
      expect(found.container.cloudProps!.containerId).equal(containerId);
      expect(CloudSqlite.querySemverMatch({ container: found.container.cloudContainer!, dbName: settingsWorkspaceDbName })).equal("settings-db:1.0.0");
    } finally {
      found.editor.close();
    }
  });

  it("publishes a pending draft on a no-op save or delete", async () => {
    const iTwinId = Guid.createValue();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 112 } });
    const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      await container.withEditableDb("admin", (db) => {
        db.updateSettingsResource({ "app/pending": 1 }, "app/pending");
      }, { dbName: settingsWorkspaceDbName });
      // Saving an unchanged dictionary publishes the already-existing draft.
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 112 } });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
      expect((await readSetting(iTwinId, "app/pending")).value).equal(1);

      await container.withEditableDb("admin", (db) => {
        db.updateSettingsResource({ "app/pending": 2 }, "app/pending");
      }, { dbName: settingsWorkspaceDbName });
      // Deleting a nonexistent dictionary also publishes the already-existing draft.
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "app/no-such-dictionary" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1", "settings-db:1.0.2"]);
      expect((await readSetting(iTwinId, "app/pending")).value).equal(2);
    } finally {
      editor.close();
    }
  });

  it("sees a newly published version when opening a second workspace while another is still open", async () => {
    const iTwinId = Guid.createValue();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { "app/rate": 100 } });

    const first = await IModelHost.getITwinWorkspace({ iTwinId });
    try {
      expect(first.settings.getSetting("app/rate")).equal(100);

      // Publish a new version while the first workspace is still open; opening a second workspace must sync the shared container.
      const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
      try {
        expect(await SettingsEditor.publishChange(container, "other-process", (db) => {
          db.updateSettingsResource({ "app/rate": 200 }, "app/rates");
          return true;
        })).true;
      } finally {
        editor.close();
      }

      const second = await IModelHost.getITwinWorkspace({ iTwinId });
      try {
        expect(second.settings.getSetting("app/rate")).equal(200);
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it("serializes concurrent saves for the same scope and supports parallel first saves across different scopes", async () => {
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();
    await Promise.all([
      WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/a", settings: { "app/a": 1, "app/b": 2 } }),
      WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/c", settings: { "app/c": 3 } }),
      WorkspaceEditor.saveSettingDictionary({ iTwinId, iModelId, name: "imodel/x", settings: { "imodel/x": 4 } }),
    ]);

    // Reordering object keys in an unchanged dictionary publishes no new version.
    const found = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      const beforeVersions = settingsDbs(found.container);
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/a", settings: { "app/b": 2, "app/a": 1 } });
      expect(settingsDbs(found.container)).deep.equal(beforeVersions);
    } finally {
      found.editor.close();
    }

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
    try {
      expect(workspace.settings.getNumber("app/a")).equal(1);
      expect(workspace.settings.getNumber("app/c")).equal(3);
      expect(workspace.settings.getNumber("imodel/x")).equal(4);
    } finally {
      workspace.close();
    }
  });

  it("stages multiple dictionary saves and deletes in a draft, previews with includeDraft, and publishes or discards cleanly", async () => {
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();

    // Draft on a brand-new iTwin container creates 1.0.0-beta.0, hidden from default readers until published.
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/a", settings: { "app/a": 1 }, draft: true });
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/b", settings: { "app/b": 2 }, draft: true });

    const { editor, container } = (await SettingsEditor.getForITwin(iTwinId))!;
    try {
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0-beta.0"]);

      // Default reader ignores the draft; includeDraft: true sees both drafted dictionaries.
      const normalWs = await IModelHost.getITwinWorkspace({ iTwinId });
      try {
        expect(normalWs.settings.getNumber("app/a")).undefined;
        expect(normalWs.settings.getNumber("app/b")).undefined;
      } finally {
        normalWs.close();
      }

      const previewWs = await IModelHost.getITwinWorkspace({ iTwinId, includeDraft: true });
      try {
        expect(previewWs.settings.getNumber("app/a")).equal(1);
        expect(previewWs.settings.getNumber("app/b")).equal(2);
      } finally {
        previewWs.close();
      }

      // First publish of a brand-new draft is always 1.0.0 (even when versionType is "minor").
      await WorkspaceEditor.publishSettingsDraft({ iTwinId, versionType: "minor" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0"]);

      // Subsequent draft edits (save + delete) publish together as one 1.1.0 version.
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/a", settings: { "app/a": 10 }, draft: true });
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "app/b", draft: true });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1-beta.0"]);

      // Unchanged draft save leaves the existing draft intact without publishing.
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/a", settings: { "app/a": 10 }, draft: true });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1-beta.0"]);

      await WorkspaceEditor.publishSettingsDraft({ iTwinId, versionType: "minor" });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.1.0"]);

      const publishedWs = await IModelHost.getITwinWorkspace({ iTwinId });
      try {
        expect(publishedWs.settings.getNumber("app/a")).equal(10);
        expect(publishedWs.settings.getNumber("app/b")).undefined;
      } finally {
        publishedWs.close();
      }

      // Unchanged draft save when no draft exists creates no draft.
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/a", settings: { "app/a": 10 }, draft: true });
      expect(settingsDbs(container)).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.1.0"]);

      // Discard removes a pending draft without touching published versions (also tested on iModel scope).
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, iModelId, name: "imodel/x", settings: { "imodel/x": 100 } });
      await WorkspaceEditor.saveSettingDictionary({ iTwinId, iModelId, name: "imodel/x", settings: { "imodel/x": 999 }, draft: true });

      const draftIModelWs = await IModelHost.getITwinWorkspace({ iTwinId, iModelId, includeDraft: true });
      try {
        expect(draftIModelWs.settings.getNumber("imodel/x")).equal(999);
      } finally {
        draftIModelWs.close();
      }

      await WorkspaceEditor.discardSettingsDraft({ iTwinId, iModelId });
      const afterDiscardWs = await IModelHost.getITwinWorkspace({ iTwinId, iModelId, includeDraft: true });
      try {
        expect(afterDiscardWs.settings.getNumber("imodel/x")).equal(100);
      } finally {
        afterDiscardWs.close();
      }
    } finally {
      editor.close();
    }
  });
});
