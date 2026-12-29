/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import "./StartupShutdown"; // calls startup/shutdown IModelHost before/after all tests
import { expect, use as useFromChai } from "chai";
import * as chaiAsPromised from "chai-as-promised";
import {
  GetITwinWorkspaceArgs, IModelHost, OwnedWorkspace, SettingsEditor, SettingsPriority, WorkspaceEditor,
} from "@itwin/core-backend";
import { Guid } from "@itwin/core-bentley";
import { AzuriteTest } from "./AzuriteTest";

useFromChai(chaiAsPromised);

describe("Settings scopes", () => {
  before(() => {
    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
    AzuriteTest.userToken = AzuriteTest.service.userToken.admin;
    IModelHost.settingsSchemas.addGroup({
      schemaPrefix: "scopeTest",
      description: "settings for the scope tests",
      settingDefs: {
        rate: { type: "number" },
        tax: { type: "number" },
        note: { type: "string" },
        items: { type: "array", combineArray: true, items: { type: "string" } },
      },
    });
  });

  after(() => {
    IModelHost.settingsSchemas.removeGroup("scopeTest");
    AzuriteTest.clearParentITwins();
    IModelHost.authorizationClient = undefined;
    AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
  });

  /** An organization (account iTwin), a project iTwin in it, and an iModel in the project. */
  const makeScope = () => {
    const accountITwinId = Guid.createValue();
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();
    AzuriteTest.setParentITwin(iTwinId, accountITwinId);
    return { accountITwinId, iTwinId, iModelId };
  };

  const withWorkspace = async <T>(args: GetITwinWorkspaceArgs, fn: (ws: OwnedWorkspace) => Promise<T> | T): Promise<T> => {
    const ws = await IModelHost.getITwinWorkspace(args);
    try {
      return await fn(ws);
    } finally {
      ws.close();
    }
  };

  const settingsVersions = async (scope: { iTwinId: string, iModelId?: string }) => {
    const found = undefined === scope.iModelId ? await SettingsEditor.getForITwin(scope.iTwinId) : await SettingsEditor.getForIModel(scope.iTwinId, scope.iModelId);
    if (undefined === found)
      return [];
    try {
      found.container.cloudContainer!.checkForChanges();
      return found.container.cloudContainer!.queryDatabases("settings-db*").sort();
    } finally {
      found.editor.close();
    }
  };

  it("composes organization, iTwin, and iModel settings at their priorities, over the app defaults", async () => {
    const { accountITwinId, iTwinId, iModelId } = makeScope();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId: accountITwinId, name: "org", settings: { "scopeTest/rate": 100, "scopeTest/tax": 0.1, "scopeTest/items": ["org"] } });
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "project", settings: { "scopeTest/rate": 112, "scopeTest/items": ["project"] } });
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, iModelId, name: "imodel", settings: { "scopeTest/note": "site", "scopeTest/items": ["imodel"] } });
    IModelHost.appWorkspace.settings.addDictionary({ name: "scopeTest app", priority: SettingsPriority.application }, { "scopeTest/note": "app", "scopeTest/items": ["app"] });
    try {
      await withWorkspace({ iTwinId, iModelId }, (ws) => {
        expect(ws.settings.getNumber("scopeTest/rate")).equal(112); // project over organization
        expect(ws.settings.getNumber("scopeTest/tax")).equal(0.1); // organization
        expect(ws.settings.getString("scopeTest/note")).equal("site"); // iModel over app
        expect(ws.settings.getArray("scopeTest/items")).deep.equal(["imodel", "project", "org", "app"]);
        expect(ws.settings.dictionaries.map((dict) => [dict.props.name, dict.props.priority])).deep.equal([["imodel", 600], ["project", 400], ["org", 300]]);
      });
      // without the iModel, the same iTwin settings
      await withWorkspace({ iTwinId }, (ws) => {
        expect(ws.settings.getString("scopeTest/note")).equal("app");
        expect(ws.settings.dictionaries.map((dict) => dict.props.name)).deep.equal(["project", "org"]);
      });
      // the string shorthand returns the same as getITwinWorkspace({ iTwinId })
      const legacy = await IModelHost.getITwinWorkspace(iTwinId);
      try {
        expect(legacy.settings.dictionaries.map((dict) => [dict.props.name, dict.props.priority])).deep.equal([["project", 400], ["org", 300]]);
      } finally {
        legacy.close();
      }
    } finally {
      IModelHost.appWorkspace.settings.dropDictionary({ name: "scopeTest app" });
    }
  });

  it("saves and deletes at the iModel scope, and the deprecated methods forward", async () => {
    const { iTwinId, iModelId } = makeScope();
    await WorkspaceEditor.saveSettingDictionary({ iTwinId, iModelId, name: "imodel", settings: { "scopeTest/rate": 130 } });
    expect(await settingsVersions({ iTwinId, iModelId })).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0"]);
    expect(await settingsVersions({ iTwinId })).deep.equal([]); // the iModel's container is not the iTwin's
    await withWorkspace({ iTwinId, iModelId }, (ws) => expect(ws.settings.getNumber("scopeTest/rate")).equal(130));

    await WorkspaceEditor.deleteSettingDictionary({ iTwinId, iModelId, name: "imodel" });
    expect(await settingsVersions({ iTwinId, iModelId })).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
    await WorkspaceEditor.deleteSettingDictionary({ iTwinId, iModelId, name: "imodel" }); // nothing to delete: no version
    await WorkspaceEditor.deleteSettingDictionary({ iTwinId: Guid.createValue(), name: "x" }); // no container: nothing happens
    expect(await settingsVersions({ iTwinId, iModelId })).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    await IModelHost.saveSettingDictionary(iTwinId, "project", { "scopeTest/rate": 112 });
    expect(await settingsVersions({ iTwinId })).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0"]);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    await IModelHost.deleteSettingDictionary(iTwinId, "project");
    expect(await settingsVersions({ iTwinId })).deep.equal(["settings-db:0.0.0", "settings-db:1.0.0", "settings-db:1.0.1"]);
  });
});
