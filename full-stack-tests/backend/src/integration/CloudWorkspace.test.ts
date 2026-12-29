/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import "./StartupShutdown"; // calls startup/shutdown IModelHost before/after all tests
import { expect } from "chai";
import * as fs from "fs-extra";
import { join } from "path";
import {
  CreateNewWorkspaceDbVersionArgs, EditableWorkspaceContainer, EditableWorkspaceDb, IModelHost, IModelJsFs, SettingsContainer, SettingsPriority, StandaloneDb, withEditTxn, Workspace, WorkspaceContainerProps,
  WorkspaceDbCloudProps, WorkspaceDbLoadError, WorkspaceDbLoadErrors, WorkspaceDbQueryResourcesArgs, WorkspaceEditor, WorkspaceSettingNames,
} from "@itwin/core-backend";
import { assert, Guid } from "@itwin/core-bentley";
import { AzuriteTest } from "./AzuriteTest";

// cspell:ignore premajor

describe("Cloud workspace containers", () => {
  const iTwin1Id = Guid.createValue();
  const iTwin2Id = Guid.createValue();
  const iModel1 = Guid.createValue();
  let orgContainer: EditableWorkspaceContainer;
  let itwin2Container: EditableWorkspaceContainer;
  let branchContainer: EditableWorkspaceContainer;
  let editor: WorkspaceEditor;
  let orgContainerProps: WorkspaceContainerProps;
  let branchContainerProps: WorkspaceContainerProps;
  let itwin2ContainerProps: WorkspaceContainerProps;
  let styles1: EditableWorkspaceContainer;
  let styles2: EditableWorkspaceContainer;

  const orgWsName = "all settings for org";
  const itwin2WsName = "all settings for itwin2";
  const iModelWsName = "all settings for imodel";

  before(async () => {
    IModelHost.settingsSchemas.addGroup({
      description: "settings for test app 1",
      schemaPrefix: "app1/styles",
      settingDefs: {
        textStyleDbs: {
          type: "array",
          description: "array of app1 text styles",
          extends: "itwin/core/workspace/workspaceDbList",
          combineArray: true,
        },
        lineStyleDbs: {
          type: "array",
          description: "array of app1 line styles",
          extends: "itwin/core/workspace/workspaceDbList",
          combineArray: true,
        },
      },
    });
    IModelHost.settingsSchemas.addGroup({
      description: "general settings for test app 1",
      schemaPrefix: "app1",
      settingDefs: {
        max1: { type: "number", description: "max1 setting" },
        max2: { type: "number", description: "max2 setting" },
        max3: { type: "number", description: "max3 setting" },
        topLevelValue: { type: "number", description: "top level value" },
        nestedValue: { type: "number", description: "nested value" },
      },
    });

    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
    AzuriteTest.userToken = AzuriteTest.service.userToken.admin;
    editor = WorkspaceEditor.construct();
    orgContainer = await editor.createNewCloudContainer({ metadata: { label: "orgContainer1", description: "org workspace1" }, scope: { iTwinId: iTwin1Id }, manifest: { workspaceName: orgWsName } });
    itwin2Container = await editor.createNewCloudContainer({ metadata: { label: "orgContainer2", description: "org workspace2" }, scope: { iTwinId: iTwin2Id }, manifest: { workspaceName: itwin2WsName } });
    branchContainer = await editor.createNewCloudContainer({ metadata: { label: "iModel container", description: "imodel workspace" }, scope: { iTwinId: iTwin2Id, iModelId: iModel1 }, manifest: { workspaceName: iModelWsName } });
    styles1 = await editor.createNewCloudContainer({ metadata: { label: "styles 1 container", description: "styles definitions 1" }, scope: { iTwinId: iTwin1Id }, manifest: { workspaceName: "styles 1 ws" } });
    styles2 = await editor.createNewCloudContainer({ metadata: { label: "styles 2 container", description: "styles definitions 2" }, scope: { iTwinId: iTwin1Id }, manifest: { workspaceName: "styles 2 ws" } });
    AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

    const makeV1 = async (container: EditableWorkspaceContainer) => {
      container.acquireWriteLock("before-user");
      const copied = (await container.createNewWorkspaceDbVersion({ versionType: "major" })).newDb;
      const wsDbEdit = container.getEditableDb(copied);
      wsDbEdit.open();
      wsDbEdit.close();
      container.releaseWriteLock();
      return container;
    };

    // Make v1.0.0
    await Promise.all([orgContainer, itwin2Container, branchContainer, styles1, styles2].map(async (container) => makeV1(container)));

    itwin2ContainerProps = itwin2Container.cloudProps!;
    orgContainerProps = orgContainer.cloudProps!;
    branchContainerProps = branchContainer.cloudProps!;

    assert(itwin2ContainerProps !== undefined);
    assert(orgContainerProps !== undefined);
    assert(branchContainerProps !== undefined);
  });
  after(async () => {
    editor.close();
    IModelHost.authorizationClient = undefined;
  });

  it("edit cloud workspace", async () => {
    let user: string;
    const makeVersion = async (args: CreateNewWorkspaceDbVersionArgs) => {
      expect(orgContainer.cloudContainer).not.undefined;
      orgContainer.acquireWriteLock(user);
      const copied = await orgContainer.createNewWorkspaceDbVersion(args);

      const wsDbEdit = orgContainer.getEditableDb(copied.newDb);
      wsDbEdit.open();
      wsDbEdit.updateString("myVersion", wsDbEdit.version);
      wsDbEdit.updateString("string 1", "value of string 1");
      wsDbEdit.close();
      orgContainer.releaseWriteLock();
      return copied;
    };

    user = "admin1";
    expect((await makeVersion({ versionType: "patch" })).newDb.version).equals("1.0.1");
    expect((await makeVersion({ versionType: "patch" })).newDb.version).equals("1.0.2");
    let newVer = await makeVersion({ versionType: "minor" });
    expect(newVer.oldDb.version).equal("1.0.2");
    expect(newVer.newDb.version).equal("1.1.0");

    // make a patch to an older version
    newVer = await makeVersion({ fromProps: { version: "1.0" }, versionType: "patch" });
    expect(newVer.oldDb.version).equal("1.0.2");
    expect(newVer.newDb.version).equal("1.0.3");
    newVer = await makeVersion({ fromProps: { version: "^1" }, versionType: "patch" });
    expect(newVer.oldDb.version).equal("1.1.0");
    expect(newVer.newDb.version).equal("1.1.1");

    newVer = await makeVersion({ fromProps: { version: "~1.0" }, versionType: "major" });
    expect(newVer.oldDb.version).equal("1.0.3");
    expect(newVer.newDb.version).equal("2.0.0");

    newVer = await makeVersion({ fromProps: { version: "~2.0" }, versionType: "premajor", identifier: "beta" });
    expect(newVer.oldDb.version).equal("2.0.0");
    expect(newVer.newDb.version).equal("3.0.0-beta.0");

    user = "admin2";
    orgContainer.acquireWriteLock(user);

    newVer = await orgContainer.createNewWorkspaceDbVersion({ versionType: "patch" });
    const editDb = orgContainer.getEditableDb(newVer.newDb);

    editDb.open();
    expect(editDb.getString("myVersion")).equal("2.0.0"); // the patch is from 2.0.0, but we didn't update this string so its value is still from previous version.
    expect(editDb.manifest.lastEditedBy).equal("admin1");
    expect(editDb.manifest.workspaceName).equal(orgWsName);
    editDb.updateString("string 1", "new string 1");
    editDb.close();
    orgContainer.abandonChanges();

    // after abandoning changes, the patch version we just made is gone
    expect(() => orgContainer.getEditableDb(newVer.newDb)).throws("No version of 'workspace-db' available");

    // Attempting to get a released db version for edit should throw
    orgContainer.acquireWriteLock(user);
    expect(() => orgContainer.getEditableDb({ version: "2.0.0" })).throws("workspace-db:2.0.0 has been published and is not editable. Make a new version first.");
    orgContainer.releaseWriteLock();

    // Pre-release dbs can be edited
    orgContainer.acquireWriteLock(user);
    const preReleaseDb = orgContainer.getEditableDb({ version: "3.0.0-beta.0" });
    preReleaseDb.open();
    preReleaseDb.updateString("string 1", "new string 1 - admins are still working on this ver");
    preReleaseDb.close();
    orgContainer.releaseWriteLock();

    // make sure we can read the workspace from another CloudCache
    const wsDb = await IModelHost.appWorkspace.getWorkspaceDb({ ...orgContainerProps, version: "~2.0" });
    expect(wsDb.manifest.workspaceName).equal(orgWsName);
    expect(wsDb.getString("myVersion")).equal("2.0.0");

    // verify the edit in the pre-release version
    const preReleaseDbs = await IModelHost.appWorkspace.getWorkspaceDb({ ...orgContainerProps, version: "3.0.0-beta.0" });
    expect(preReleaseDbs.getString("string 1")).equal("new string 1 - admins are still working on this ver");
  });

  const withPatchVersion = async (container: EditableWorkspaceContainer, fn: (db: EditableWorkspaceDb) => void) => {
    container.acquireWriteLock("admin3");
    const copied = await container.createNewWorkspaceDbVersion({ versionType: "patch" });
    const editDb = container.getEditableDb(copied.newDb);
    editDb.open();
    fn(editDb);
    editDb.sqliteDb.vacuum();
    editDb.close();
    container.releaseWriteLock();
  };

  it("Edit Settings and Workspaces", async () => {
    const tmpdir = join(__dirname, "output", "settingsTest");
    IModelJsFs.recursiveMkDirSync(tmpdir);
    fs.emptyDirSync(tmpdir);

    const fileName = join(tmpdir, "settings.bim");
    const imodel = StandaloneDb.createEmpty(fileName, {
      rootSubject: { name: "settings resource tests" },
      globalOrigin: { x: 0, y: 0 },
      projectExtents: { low: { x: -500, y: -500, z: -50 }, high: { x: 500, y: 500, z: 50 } },
    });

    const settingsWorkspaces = {
      ...branchContainerProps,
      priority: SettingsPriority.branch,
    };

    const imodelSettings: SettingsContainer = {};
    imodelSettings[WorkspaceSettingNames.settingsWorkspaces] = [settingsWorkspaces];
    imodelSettings["app1/max1"] = 100;
    withEditTxn(imodel, (txn) => txn.saveSettingDictionary("Dict2", imodelSettings));
    imodel.close();

    let errors: WorkspaceDbLoadErrors | undefined;
    const loadedDictionaries: Workspace.SettingsDictionaryLoaded[] = [];
    const resetErrors = () => errors = undefined;
    Workspace.exceptionDiagnosticFn = (e: WorkspaceDbLoadErrors) => errors = e;
    Workspace.onSettingsDictionaryLoadedFn = (dict: Workspace.SettingsDictionaryLoaded) => loadedDictionaries.push(dict);

    const appSettings: SettingsContainer = {};
    appSettings["app1/styles/lineStyleDbs"] = [{ ...orgContainerProps!, loadingHelp: "see org admin for access to org ws", description: "org workspace", version: "^1" }];
    IModelHost.appWorkspace.settings.addDictionary({ name: "app settings", priority: SettingsPriority.application }, appSettings);

    let imodel2 = await StandaloneDb.open({ fileName });
    imodel2.close();
    assert(errors !== undefined);
    expect(errors.message).contains("settings resource tests");
    let loadErrors = errors.wsLoadErrors;
    assert(loadErrors !== undefined);
    expect(loadErrors.length).equal(1);
    expect(loadErrors[0].wsDb?.version).equal("1.0.0");

    const style1Props: WorkspaceDbCloudProps = { ...styles1.cloudProps!, loadingHelp: "see admin1 for access to style1 workspace", description: "styles 1", version: "^1", prefetch: true };
    const style2Props: WorkspaceDbCloudProps = { ...styles2.cloudProps!, loadingHelp: "see admin2 for access to style2 workspace", description: "styles 2", version: "^1" };
    const style3Props: WorkspaceDbCloudProps = { ...styles2.cloudProps!, containerId: "not there", loadingHelp: "see admin2 for access to style3 workspace", description: "more text styles for branch", version: "^1" };
    await withPatchVersion(branchContainer, (editDb) => {
      const branchSettings: SettingsContainer = {};
      branchSettings["app1/max1"] = 10;
      branchSettings["app1/max2"] = 20;
      branchSettings["app1/styles/lineStyleDbs"] = [style1Props, style3Props]; // style3 purposely causes a load error
      branchSettings["app1/styles/textStyleDbs"] = [style2Props];
      branchSettings[WorkspaceSettingNames.settingsWorkspaces] = [{ ...itwin2ContainerProps, priority: SettingsPriority.iTwin }];

      editDb.updateSettingsResource(branchSettings);
    });

    const c1 = await IModelHost.appWorkspace.getContainerAsync(branchContainerProps);
    assert(c1.cloudContainer !== undefined);
    c1.cloudContainer.checkForChanges();

    resetErrors();
    loadedDictionaries.length = 0;
    imodel2 = await StandaloneDb.open({ fileName });
    imodel2.close();
    expect(loadedDictionaries.length).equal(1);
    expect(loadedDictionaries[0].from.manifest.workspaceName).equal(iModelWsName);
    expect(loadedDictionaries[0].from.version).equal("1.0.1");

    assert(errors !== undefined);
    expect(errors.message).contains("settings resource tests");
    loadErrors = errors.wsLoadErrors;
    assert(loadErrors !== undefined);
    expect(loadErrors.length).equal(1);
    expect(loadErrors[0].wsDb?.version).equal("1.0.0");
    expect(loadErrors[0].message).contains(itwin2WsName);

    await withPatchVersion(itwin2Container, (editDb) => {
      const iTwin2WsSettings: SettingsContainer = {};
      iTwin2WsSettings["app1/max1"] = 1;
      iTwin2WsSettings["app1/max2"] = 2;
      iTwin2WsSettings["app1/max3"] = 3;
      iTwin2WsSettings["app1/styles/lineStyleDbs"] = [style2Props];
      iTwin2WsSettings["app1/styles/textStyleDbs"] = [style1Props, style2Props]; // style2 is redundant with branch
      editDb.updateSettingsResource(iTwin2WsSettings);
    });
    resetErrors();
    loadedDictionaries.length = 0;
    imodel2 = await StandaloneDb.open({ fileName });
    expect(loadedDictionaries.length).equal(2);
    expect(loadedDictionaries[1].from.version).equal("1.0.1");

    // test loading settings from containers and iModel
    const settings = imodel2.workspace.settings;
    expect(settings.dictionaries.length).equal(3);
    expect(settings.getNumber("app1/max1")).equal(100); // resolved from settings stored in iModel
    expect(settings.getNumber("app1/max2")).equal(20); // resolved from branch container, found from iModel settings
    expect(settings.getNumber("app1/max3")).equal(3); // resolved from iTwin container, found from resource in branch container

    const defineStyles = (editDb: EditableWorkspaceDb, prefix: string, bias: number) => {
      for (let i = 0; i < 10; ++i) {
        const thisName = `styles/num-${i}`;
        editDb.updateString(thisName, `${prefix}/value ${i}`);
        editDb.updateBlob(thisName, new Uint8Array([i + bias]));
      }
    };

    await withPatchVersion(styles1, (editDb) => defineStyles(editDb, "batch1", 100));
    await withPatchVersion(styles2, (editDb) => defineStyles(editDb, "batch2", 200));

    const textDbProps = imodel2.workspace.resolveWorkspaceDbSetting("app1/styles/textStyleDbs");
    expect(textDbProps.length).equal(3);
    const lineStyleDbProps = imodel2.workspace.resolveWorkspaceDbSetting("app1/styles/lineStyleDbs");
    expect(lineStyleDbProps.length).equal(4);

    const problems: WorkspaceDbLoadError[] = [];
    let textDbs = await imodel2.workspace.getWorkspaceDbs({ settingName: "app1/styles/textStyleDbs", problems });
    expect(textDbs.length).equal(2);
    expect(problems.length).equal(0);
    textDbs = await imodel2.workspace.getWorkspaceDbs({ dbs: textDbProps, problems });
    expect(textDbs.length).equal(2);
    expect(problems.length).equal(0);

    problems.length = 0;
    let lineStyleDbs = await imodel2.workspace.getWorkspaceDbs({
      settingName: "app1/styles/lineStyleDbs", problems, filter: (_dbProps, dict) => {
        return (dict.props.priority === SettingsPriority.branch as number);
      },
    });
    expect(lineStyleDbs.length).equal(1);
    expect(lineStyleDbs[0].manifest.workspaceName).equal("styles 1 ws");

    problems.length = 0;

    lineStyleDbs = await imodel2.workspace.getWorkspaceDbs({ settingName: "app1/styles/lineStyleDbs", problems });
    expect(lineStyleDbs.length).equal(3);
    expect(problems.length).equal(1);
    expect(problems[0].wsDbProps?.loadingHelp).contains("for access to style3");

    let found: string[] = [];
    const globSearch: WorkspaceDbQueryResourcesArgs = {
      namePattern: "styles/*",
      nameCompare: "GLOB",
      callback: (names) => found = Array.from(names),
      type: "string",
    };
    textDbs[0].queryResources(globSearch);
    expect(found.length).equal(10);

    found.length = 0;
    globSearch.type = "blob";
    textDbs[0].queryResources(globSearch);
    expect(found.length).equal(10);

    found.length = 0;
    Workspace.queryResources({
      ...globSearch,
      type: "string",
      dbs: textDbs,
      callback: (resources) => found = Array.from(resources).map((x) => x.name),
    });
    expect(found.length).equal(20);

    // Note: the order of the two style WorkspaceDbs is reversed in the text vs. line style settings so
    // we should find different values for the same name depending on which list we use
    const styleName = "styles/num-0";
    expect(Workspace.getStringResource({ dbs: lineStyleDbs, name: styleName })).equal("batch1/value 0");
    expect(Workspace.getStringResource({ dbs: textDbs, name: styleName })).equal("batch2/value 0");
    expect(Workspace.getBlobResource({ dbs: lineStyleDbs, name: styleName })).deep.equal(new Uint8Array([100]));
    expect(Workspace.getBlobResource({ dbs: textDbs, name: styleName })).deep.equal(new Uint8Array([200]));

    // get a value from org workspace specified at "app priority" (lowest) in appSetting for "app1/styles/linestyleDbs"
    expect(Workspace.getStringResource({ dbs: lineStyleDbs, name: "string 1" })).equal("value of string 1");

    found.length = 0;
    Workspace.queryResources({
      dbs: textDbs,
      namePattern: "styles/num-1",
      type: "string",
      callback: (results) => found = Array.from(results).map((x) => x.name),
    });
    expect(found.length).equal(2);

    found.length = 0;
    Workspace.queryResources({
      dbs: lineStyleDbs,
      namePattern: "styles/num-1",
      type: "string",
      callback: (results) => {
        for (const result of results) {
          found.push(result.name);
          break;
        }
      },
    });
    expect(found.length).equal(1); // aborted after first entry

    imodel2.close();
  });

  it("can write and read settings to iTwin workspace", async () => {
    const resourceName = "resources/itwin-style";
    const resourceValue = "loaded from the iTwin workspace resource db";
    const resourceWorkspaceName = "iTwin 1 resource workspace";

    try {
      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;
      const resourceContainer = await editor.createNewCloudContainer({
        metadata: { label: "itwin1-resource-container", description: "resource workspace for iTwin1" },
        scope: { iTwinId: iTwin1Id },
        manifest: { workspaceName: resourceWorkspaceName },
      });

      resourceContainer.acquireWriteLock("itwin-resource-admin");
      const resourceVersion = (await resourceContainer.createNewWorkspaceDbVersion({ versionType: "major" })).newDb;
      const resourceDb = resourceContainer.getEditableDb(resourceVersion);
      resourceDb.open();
      resourceDb.updateString(resourceName, resourceValue);
      resourceDb.close();
      resourceContainer.releaseWriteLock();

      const initialWorkspace = await IModelHost.getITwinWorkspace({ iTwinId: iTwin1Id });
      expect(initialWorkspace.resolveWorkspaceDbSetting("app1/styles/textStyleDbs").length).equal(0);

      await WorkspaceEditor.saveSettingDictionary({ iTwinId: iTwin1Id, name: "app1/resources", settings: {
        "app1/styles/textStyleDbs": [{
          ...resourceContainer.cloudProps!,
          description: "iTwin1 resource db",
          loadingHelp: "resource db for iTwin1 workspace test",
          version: "^1",
        }],
      } });

      await WorkspaceEditor.saveSettingDictionary({ iTwinId: iTwin1Id, name: "app1/config", settings: {
        "app1/max1": 17,
      } });
      initialWorkspace.close();

      const updatedWorkspace = await IModelHost.getITwinWorkspace({ iTwinId: iTwin1Id });
      expect(updatedWorkspace.settings.getNumber("app1/max1")).equal(17);
      const updatedProps = updatedWorkspace.resolveWorkspaceDbSetting("app1/styles/textStyleDbs");
      expect(updatedProps.length).equal(1);
      expect(updatedProps[0].containerId).equal(resourceContainer.cloudProps!.containerId);
      expect(updatedProps[0].version).equal("^1");

      const resourceDbs = await updatedWorkspace.getWorkspaceDbs({ settingName: "app1/styles/textStyleDbs" });
      expect(resourceDbs.length).equal(1);
      expect(Workspace.getStringResource({ dbs: resourceDbs, name: resourceName })).equal(resourceValue);

      updatedWorkspace.close();
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId: iTwin1Id, name: "app1/resources" });

      const deletedWorkspace = await IModelHost.getITwinWorkspace({ iTwinId: iTwin1Id });
      expect(deletedWorkspace.settings.getNumber("app1/max1")).equal(17);
      expect(deletedWorkspace.resolveWorkspaceDbSetting("app1/styles/textStyleDbs").length).equal(0);
      deletedWorkspace.close();
    } finally {
      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
    }
  });

  it("child iTwin settings override account iTwin settings", async () => {
    try {
      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;

      await WorkspaceEditor.saveSettingDictionary({ iTwinId: iTwin1Id, name: "app1/config", settings: { "app1/max1": 17 } });
      await WorkspaceEditor.saveSettingDictionary({ iTwinId: iTwin2Id, name: "org/defaults", settings: { "app1/max1": 42, "app1/max2": 99 } });
      AzuriteTest.setParentITwin(iTwin1Id, iTwin2Id);

      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

      const workspace = await IModelHost.getITwinWorkspace({ iTwinId: iTwin1Id });
      try {
        expect(workspace.settings.getNumber("app1/max1")).equal(17); // iTwin-priority overrides org
        expect(workspace.settings.getNumber("app1/max2")).equal(99); // org-priority fallback
      } finally {
        workspace.close();
      }
    } finally {
      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId: iTwin1Id, name: "app1/config" });
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId: iTwin2Id, name: "org/defaults" });
      AzuriteTest.clearParentITwins();
      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
    }
  });

  it("child iTwin with no settings container inherits account defaults", async () => {
    const accountITwinId = Guid.createValue();
    const childITwinId = Guid.createValue();

    try {
      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;

      // Only the account iTwin has settings — the child has not customized yet.
      await WorkspaceEditor.saveSettingDictionary({ iTwinId: accountITwinId, name: "org/defaults", settings: { "app1/max1": 77, "app1/max2": 88 } });
      AzuriteTest.setParentITwin(childITwinId, accountITwinId);

      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

      const workspace = await IModelHost.getITwinWorkspace({ iTwinId: childITwinId });
      try {
        expect(workspace.settings.getNumber("app1/max1")).equal(77);
        expect(workspace.settings.getNumber("app1/max2")).equal(88);
      } finally {
        workspace.close();
      }
    } finally {
      AzuriteTest.clearParentITwins();
      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
    }
  });

  it("iTwin workspace resolves nested settings via settingsWorkspaces", async () => {
    const testITwinId = Guid.createValue();

    try {
      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;

      const nestedContainer = await editor.createNewCloudContainer({
        metadata: { label: "nested-workspace-container", description: "nested settings for nesting test" },
        scope: { iTwinId: testITwinId },
        manifest: { workspaceName: "nested settings ws" },
      });

      nestedContainer.acquireWriteLock("nest-admin");
      const nestedVersion = (await nestedContainer.createNewWorkspaceDbVersion({ versionType: "major" })).newDb;
      const nestedDb = nestedContainer.getEditableDb(nestedVersion);
      nestedDb.open();
      nestedDb.updateSettingsResource({ "app1/nestedValue": 42 });
      nestedDb.close();
      nestedContainer.releaseWriteLock();

      await WorkspaceEditor.saveSettingDictionary({ iTwinId: testITwinId, name: "app1/nested-test", settings: {
        "app1/topLevelValue": 99,
        [WorkspaceSettingNames.settingsWorkspaces]: [{
          ...nestedContainer.cloudProps!,
          version: "^1",
          priority: SettingsPriority.iTwin,
        }],
      } });

      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

      const workspace = await IModelHost.getITwinWorkspace({ iTwinId: testITwinId });
      try {
        expect(workspace.settings.getNumber("app1/topLevelValue")).equal(99);
        expect(workspace.settings.getNumber("app1/nestedValue")).equal(42);
      } finally {
        workspace.close();
      }
    } finally {
      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
    }
  });
});

