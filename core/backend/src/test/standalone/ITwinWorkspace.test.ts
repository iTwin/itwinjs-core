/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import * as fs from "fs-extra";
import * as path from "path";
import * as sinon from "sinon";
import { NativeLibrary } from "@bentley/imodeljs-native";
import { DbResult, Guid, OpenMode } from "@itwin/core-bentley";
import { ITwinSettingsError } from "@itwin/core-common";
import { BlobContainer } from "../../BlobContainerService";
import { GeoCoordConfig } from "../../core-backend";
import { IModelHost } from "../../IModelHost";
import { IModelNative } from "../../internal/NativePlatform";
import { setOnlineStatus } from "../../internal/OnlineStatus";
import { WorkspaceSqliteDb } from "../../internal/workspace/WorkspaceSqliteDb";
import { SettingsPriority } from "../../workspace/Settings";
import { settingsWorkspaceDbName } from "../../workspace/SettingsDb";
import { SettingsContainers, SettingsEditor, settingsResourceName } from "../../workspace/SettingsEditor";
import { WorkspaceEditor } from "../../workspace/WorkspaceEditor";
import { TestUtils } from "../TestUtils";

describe("ITwin Workspace", () => {
  const opts = { cacheDir: TestUtils.getCacheDir() };
  let savedBlobContainerService: BlobContainer.ContainerService | undefined;

  function getITwinWorkspaceDir(containerId: string): string {
    return path.join(opts.cacheDir ?? NativeLibrary.defaultCacheDir, "Workspace", containerId);
  }

  function writeSettingsDb(dbFileName: string, settings: Record<string, unknown>, workspaceName: string): void {
    fs.ensureDirSync(path.dirname(dbFileName));
    WorkspaceSqliteDb.createNewDb(dbFileName, { manifest: { workspaceName } });

    const db = new WorkspaceSqliteDb();
    db.openDb(dbFileName, OpenMode.ReadWrite);
    db.withSqliteStatement("INSERT INTO strings(id,value) VALUES(?,?)", (stmt) => {
      stmt.bindString(1, settingsResourceName);
      stmt.bindString(2, JSON.stringify(settings));
      const rc = stmt.step();
      expect(rc).to.equal(DbResult.BE_SQLITE_DONE);
    });
    db.saveChanges();
    db.closeDb();
  }

  function createLocalSettingsDb(containerId: string, settings: Record<string, unknown>): void {
    const dbDir = getITwinWorkspaceDir(containerId);
    const dbFileName = path.join(dbDir, "settings-db.itwin-workspace");
    writeSettingsDb(dbFileName, settings, `${containerId} settings`);
  }

  function createSettingsContainerService(iTwinId: string, containerIds: string[]): BlobContainer.ContainerService {
    return {
      create: async () => ({ baseUri: "", containerId: containerIds[0], provider: "azure" as const }),
      delete: async () => { },
      queryScope: async () => ({ iTwinId }),
      queryMetadata: async () => ({ containerType: "settings", label: "settings" }),
      queryContainersMetadata: async () => containerIds.map((containerId) => ({ containerId, containerType: "settings", label: containerId, iTwinId })),
      updateJson: async () => { },
      requestToken: async ({ containerId }) => ({
        token: "",
        scope: { iTwinId },
        provider: "azure" as const,
        expiration: new Date(Date.now() + 3600000),
        metadata: { containerType: "settings", label: containerId },
        baseUri: "",
      }),
    };
  }

  /** Creates a mock service that returns containers from both the child iTwin and its account iTwin. */
  function createAccountSettingsContainerService(
    childITwinId: string,
    accountITwinId: string,
    childContainerIds: string[],
    accountContainerIds: string[],
  ): BlobContainer.ContainerService {
    return {
      create: async () => ({ baseUri: "", containerId: childContainerIds[0], provider: "azure" as const }),
      delete: async () => { },
      queryScope: async () => ({ iTwinId: childITwinId }),
      queryMetadata: async () => ({ containerType: "settings", label: "settings" }),
      queryContainersMetadata: async (_userToken, args): Promise<BlobContainer.MetadataResponse[]> => {
        expect(args.includeParentITwins).to.deep.equal({ filter: "accountOnly" });
        const results: BlobContainer.MetadataResponse[] = childContainerIds.map((containerId) => ({
          containerId,
          containerType: "settings",
          label: containerId,
          iTwinId: childITwinId,
          accountITwinId,
        }));
        results.push(...accountContainerIds.map((containerId) => ({
          containerId,
          containerType: "settings",
          label: containerId,
          iTwinId: accountITwinId,
          accountITwinId,
        })));
        return results;
      },
      updateJson: async () => { },
      requestToken: async ({ containerId }) => ({
        token: "",
        scope: { iTwinId: childITwinId },
        provider: "azure" as const,
        expiration: new Date(Date.now() + 3600000),
        metadata: { containerType: "settings", label: containerId },
        baseUri: "",
      }),
    };
  }

  beforeEach(async () => {
    await TestUtils.shutdownBackend();
    savedBlobContainerService = BlobContainer.service;
    setOnlineStatus(true);
  });

  afterEach(() => {
    BlobContainer.service = savedBlobContainerService;
    setOnlineStatus(true);
    sinon.restore();
  });

  after(async () => {
    await TestUtils.startBackend(); // restart normal backend so subsequent test suites aren't left without IModelHost
  });

  it("loads iTwin workspaces from the settings container", async () => {
    const iTwinId = Guid.createValue();
    createLocalSettingsDb("itwin-settings-a", {
      "app/testA": "value-a",
      "app/testB": "value-b",
    });
    BlobContainer.service = createSettingsContainerService(iTwinId, ["itwin-settings-a"]);

    await IModelHost.startup(opts);

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    expect(workspace.settings.getString("app/testA")).to.equal("value-a");
    expect(workspace.settings.getString("app/testB")).to.equal("value-b");
    workspace.close();
  });

  it("returns an empty iTwin workspace if no root settings container exists", async () => {
    const iTwinId = Guid.createValue();
    BlobContainer.service = createSettingsContainerService(iTwinId, []);

    await IModelHost.startup(opts);

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    expect(workspace.settings.dictionaries.length).to.equal(0);
    expect(workspace.settings.getString("app/testA")).to.be.undefined;
    workspace.close();
  });

  it("fails if multiple iTwin settings containers exist for the same iTwin", async () => {
    const iTwinId = Guid.createValue();
    BlobContainer.service = createSettingsContainerService(iTwinId, ["itwin-settings-a", "itwin-settings-b"]);

    await IModelHost.startup(opts);

    await expect(IModelHost.getITwinWorkspace({ iTwinId })).to.be.rejectedWith("Multiple iTwin settings containers were found");
  });

  it("the deprecated getITwinWorkspace loads from container props without network calls", async () => {
    const containerId = "itwin-settings-offline";
    createLocalSettingsDb(containerId, { "app/testA": "value-a" });

    const unexpectedNetworkCall = sinon.stub().rejects(new Error("unexpected network call"));
    const queryContainersMetadata = sinon.stub().resolves([]);
    const requestToken = sinon.stub().resolves({
      token: "",
      scope: { iTwinId: Guid.createValue() },
      provider: "azure" as const,
      expiration: new Date(Date.now() + 3600000),
      metadata: { containerType: "settings", label: containerId },
      baseUri: "",
    });

    const networkService: BlobContainer.ContainerService = {
      create: unexpectedNetworkCall,
      delete: unexpectedNetworkCall,
      queryScope: unexpectedNetworkCall,
      queryMetadata: unexpectedNetworkCall,
      queryContainersMetadata,
      updateJson: unexpectedNetworkCall,
      requestToken,
    };
    BlobContainer.service = networkService;

    await IModelHost.startup(opts);

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const workspace = await IModelHost.getITwinWorkspace({
      baseUri: "",
      containerId,
      storageType: "azure",
      priority: SettingsPriority.iTwin,
      dbName: settingsWorkspaceDbName,
      includePrerelease: true,
    });

    expect(workspace.settings.getString("app/testA")).to.equal("value-a");
    expect(queryContainersMetadata.called).to.be.false;
    expect(requestToken.called).to.be.false;
    workspace.close();
  });

  it("getITwinWorkspace loads all named dictionaries from the settings container", async () => {
    const iTwinId = Guid.createValue();
    const containerId = "itwin-settings-multi";
    const dbDir = getITwinWorkspaceDir(containerId);
    const dbFileName = path.join(dbDir, "settings-db.itwin-workspace");

    // Create a local SettingsDb with two named dictionary resources
    fs.ensureDirSync(path.dirname(dbFileName));
    WorkspaceSqliteDb.createNewDb(dbFileName, { manifest: { workspaceName: "multi-dict settings" } });
    const db = new WorkspaceSqliteDb();
    db.openDb(dbFileName, OpenMode.ReadWrite);
    db.withSqliteStatement("INSERT INTO strings(id,value) VALUES(?,?)", (stmt) => {
      stmt.bindString(1, "dict-a");
      stmt.bindString(2, JSON.stringify({ "app/testA": "value-a" }));
      expect(stmt.step()).to.equal(DbResult.BE_SQLITE_DONE);
    });
    db.withSqliteStatement("INSERT INTO strings(id,value) VALUES(?,?)", (stmt) => {
      stmt.bindString(1, "dict-b");
      stmt.bindString(2, JSON.stringify({ "app/testB": "value-b" }));
      expect(stmt.step()).to.equal(DbResult.BE_SQLITE_DONE);
    });
    db.saveChanges();
    db.closeDb();

    BlobContainer.service = createSettingsContainerService(iTwinId, [containerId]);
    await IModelHost.startup(opts);

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    expect(workspace.settings.getString("app/testA")).to.equal("value-a");
    expect(workspace.settings.getString("app/testB")).to.equal("value-b");
    workspace.close();
  });

  it("getITwinWorkspace registers no coordinate-system databases", async () => {
    const iTwinId = Guid.createValue();
    const containerId = "itwin-settings-gcs";
    const gcsDatabases = [{ baseUri: "", containerId: "gcs-data", dbName: "base", storageType: "azure", priority: 1000 }];
    createLocalSettingsDb(containerId, { [GeoCoordConfig.settingName.databases]: gcsDatabases });
    BlobContainer.service = createSettingsContainerService(iTwinId, [containerId]);
    await IModelHost.startup(opts);

    const addGcsWorkspaceDb = sinon.stub().returns(true);
    const nativePlatform = { ...IModelNative.platform, addGcsWorkspaceDb };
    sinon.stub(IModelNative, "platform").get(() => nativePlatform);
    const loadForImodel = sinon.spy(GeoCoordConfig, "loadForImodel");

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    try {
      expect(workspace.settings.getArray(GeoCoordConfig.settingName.databases)).to.deep.equal(gcsDatabases);
      expect(loadForImodel.called).to.be.false;
      expect(addGcsWorkspaceDb.called).to.be.false;
    } finally {
      workspace.close();
    }
  });

  /** A fake settings db that records what the publish operation does. */
  function fakeSettingsDb(initial: Record<string, string>) {
    const strings = new Map(Object.entries(initial));
    return {
      strings,
      getString: (name: string) => strings.get(name),
      updateSettingsResource: (settings: Record<string, unknown>, name: string) => strings.set(name, JSON.stringify(settings)),
      removeString: (name: string) => strings.delete(name),
    };
  }

  /** Stub SettingsEditor.publishChange so that it runs the operation on `db` and records whether it changed. */
  function stubPublish(db: ReturnType<typeof fakeSettingsDb>) {
    const written: boolean[] = [];
    const publishChange = sinon.stub(SettingsEditor, "publishChange").callsFake(async (_container, _user, operation) => {
      const changed = operation(db as any);
      written.push(changed);
      return changed;
    });
    return { publishChange, written };
  }

  it("saveSettingDictionary publishes a changed dictionary and closes the editor", async () => {
    const iTwinId = Guid.createValue();
    const close = sinon.spy();
    const container = {} as any;
    const constructStub = sinon.stub(SettingsEditor, "constructForITwin").resolves({ editor: { close } as any, container });
    const db = fakeSettingsDb({});
    const { publishChange, written } = stubPublish(db);

    await WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "myDict", settings: { "app/value": 1, "app/name": "test" } });

    expect(constructStub.calledOnceWithExactly(iTwinId)).to.be.true;
    expect(publishChange.calledOnce).to.be.true;
    expect(publishChange.firstCall.args[0]).to.equal(container);
    expect(publishChange.firstCall.args[1]).to.equal(IModelHost.userMoniker);
    expect(written).to.deep.equal([true]);
    expect(db.strings.get("myDict")).to.equal(JSON.stringify({ "app/value": 1, "app/name": "test" }));
    expect(close.calledOnce).to.be.true;
  });

  it("saveSettingDictionary publishes nothing when the dictionary is unchanged", async () => {
    sinon.stub(SettingsEditor, "constructForITwin").resolves({ editor: { close: sinon.spy() } as any, container: {} as any });
    const db = fakeSettingsDb({ myDict: JSON.stringify({ "app/value": 1 }) });
    const { written } = stubPublish(db);

    await WorkspaceEditor.saveSettingDictionary({ iTwinId: Guid.createValue(), name: "myDict", settings: { "app/value": 1 } });

    expect(written).to.deep.equal([false]);
  });

  it("deleteSettingDictionary is a no-op when no iTwin settings container exists", async () => {
    const iTwinId = Guid.createValue();
    const getEditor = sinon.stub(SettingsEditor, "getForITwin").resolves(undefined);
    const constructStub = sinon.stub(SettingsEditor, "constructForITwin");
    const publishChange = sinon.stub(SettingsEditor, "publishChange");

    await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "myDict" });

    expect(getEditor.calledOnceWithExactly(iTwinId)).to.be.true;
    expect(constructStub.called).to.be.false;
    expect(publishChange.called).to.be.false;
  });

  it("deleteSettingDictionary publishes the removal and closes the editor", async () => {
    const iTwinId = Guid.createValue();
    const close = sinon.spy();
    const getEditor = sinon.stub(SettingsEditor, "getForITwin").resolves({ editor: { close } as any, container: {} as any });
    const db = fakeSettingsDb({ myDict: "{}", other: "{}" });
    const { publishChange, written } = stubPublish(db);

    await WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "myDict" });

    expect(getEditor.calledOnceWithExactly(iTwinId)).to.be.true;
    expect(publishChange.firstCall.args[1]).to.equal(IModelHost.userMoniker);
    expect(written).to.deep.equal([true]);
    expect([...db.strings.keys()]).to.deep.equal(["other"]);
    expect(close.calledOnce).to.be.true;
  });

  it("deleteSettingDictionary publishes nothing when the dictionary does not exist", async () => {
    sinon.stub(SettingsEditor, "getForITwin").resolves({ editor: { close: sinon.spy() } as any, container: {} as any });
    const db = fakeSettingsDb({ other: "{}" });
    const { written } = stubPublish(db);

    await WorkspaceEditor.deleteSettingDictionary({ iTwinId: Guid.createValue(), name: "myDict" });

    expect(written).to.deep.equal([false]);
    expect([...db.strings.keys()]).to.deep.equal(["other"]);
  });

  it("saveSettingDictionary closes editor even on error", async () => {
    const close = sinon.spy();
    sinon.stub(SettingsEditor, "constructForITwin").resolves({ editor: { close } as any, container: {} as any });
    sinon.stub(SettingsEditor, "publishChange").rejects(new Error("write failed"));

    await expect(WorkspaceEditor.saveSettingDictionary({ iTwinId: Guid.createValue(), name: "x", settings: {} })).to.be.rejectedWith("write failed");
    expect(close.calledOnce).to.be.true;
  });

  it("deleteSettingDictionary closes editor even on error", async () => {
    const close = sinon.spy();
    sinon.stub(SettingsEditor, "getForITwin").resolves({ editor: { close } as any, container: {} as any });
    sinon.stub(SettingsEditor, "publishChange").rejects(new Error("delete failed"));

    await expect(WorkspaceEditor.deleteSettingDictionary({ iTwinId: Guid.createValue(), name: "x" })).to.be.rejectedWith("delete failed");
    expect(close.calledOnce).to.be.true;
  });

  it("the deprecated IModelHost save and delete methods forward to WorkspaceEditor", async () => {
    const iTwinId = Guid.createValue();
    const save = sinon.stub(WorkspaceEditor, "saveSettingDictionary").resolves();
    const remove = sinon.stub(WorkspaceEditor, "deleteSettingDictionary").resolves();

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    await IModelHost.saveSettingDictionary(iTwinId, "myDict", { "app/value": 1 });
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    await IModelHost.deleteSettingDictionary(iTwinId, "myDict");

    expect(save.calledOnceWithExactly({ iTwinId, name: "myDict", settings: { "app/value": 1 } })).to.be.true;
    expect(remove.calledOnceWithExactly({ iTwinId, name: "myDict" })).to.be.true;
  });

  it("finds only the settings container of the requested iModel", async () => {
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();
    let queried: BlobContainer.QueryContainerProps | undefined;
    const service = createSettingsContainerService(iTwinId, []);
    service.queryContainersMetadata = async (_userToken, args) => {
      queried = args;
      return [
        { containerId: "itwin-settings", containerType: "settings", label: "itwin", iTwinId },
        { containerId: "other-imodel-settings", containerType: "settings", label: "other", iTwinId, iModelId: Guid.createValue() },
        { containerId: "imodel-settings", containerType: "settings", label: "imodel", iTwinId, iModelId },
      ];
    };
    BlobContainer.service = service;
    await IModelHost.startup(opts);

    expect(await SettingsContainers.getIModelContainerId(iTwinId, iModelId)).to.equal("imodel-settings");
    expect(queried).to.deep.equal({ iTwinId, iModelId, containerType: "settings" });
    expect(await SettingsContainers.getITwinContainerId(iTwinId)).to.equal("itwin-settings");
  });

  it("fails if multiple settings containers exist for the same iModel", async () => {
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();
    const service = createSettingsContainerService(iTwinId, []);
    service.queryContainersMetadata = async () => [
      { containerId: "a", containerType: "settings", label: "a", iTwinId, iModelId },
      { containerId: "b", containerType: "settings", label: "b", iTwinId, iModelId },
    ];
    BlobContainer.service = service;
    await IModelHost.startup(opts);

    let caught: unknown;
    try {
      await SettingsContainers.getIModelContainerId(iTwinId, iModelId);
    } catch (err) {
      caught = err;
    }
    expect(ITwinSettingsError.isError(caught, "multiple-imodel-settings-containers")).to.be.true;
    expect((caught as ITwinSettingsError).iTwinId).to.equal(iTwinId);
    expect((caught as ITwinSettingsError).iModelId).to.equal(iModelId);
    expect((caught as Error).message).to.include(`Multiple settings containers were found for iModel '${iModelId}'`);
  });

  it("iTwin settings sources load the latest published version, not a prerelease", async () => {
    const iTwinId = Guid.createValue();
    BlobContainer.service = createSettingsContainerService(iTwinId, ["itwin-settings-a"]);
    await IModelHost.startup(opts);

    const sources = await SettingsContainers.getITwinSettingsSources(iTwinId);
    expect(sources?.length).to.equal(1);
    expect(sources?.[0].includePrerelease).to.be.undefined;
    expect(sources?.[0].version).to.be.undefined;
  });

  it("loads account iTwin settings at organization priority", async () => {
    const childITwinId = Guid.createValue();
    const accountITwinId = Guid.createValue();

    createLocalSettingsDb("child-settings", {
      "app/childOnly": "from-child",
      "app/shared": "child-wins",
    });
    createLocalSettingsDb("account-settings", {
      "app/accountOnly": "from-account",
      "app/shared": "account-loses",
    });

    BlobContainer.service = createAccountSettingsContainerService(childITwinId, accountITwinId, ["child-settings"], ["account-settings"]);
    await IModelHost.startup(opts);

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId: childITwinId });
    // Child iTwin setting is present.
    expect(workspace.settings.getString("app/childOnly")).to.equal("from-child");
    // Account iTwin setting is present (loaded at organization priority).
    expect(workspace.settings.getString("app/accountOnly")).to.equal("from-account");
    // Child iTwin setting overrides account iTwin setting for the same key.
    expect(workspace.settings.getString("app/shared")).to.equal("child-wins");
    workspace.close();
  });

  it("when the iTwin is its own account iTwin, its container loads at organization priority", async () => {
    // Edge case: the requested iTwin IS the account iTwin (e.g. a root/tenant iTwin with no parent).
    // The service returns one container where iTwinId === accountITwinId === requestedITwinId.
    // getITwinSettingsSources should succeed and assign SettingsPriority.organization because
    // `container.accountITwinId === ownerITwinId` is true.
    const iTwinId = Guid.createValue();

    createLocalSettingsDb("self-account-settings", {
      "app/rootSetting": "root-value",
    });

    // Pass the same id for both child and account — the service returns a single container
    // with iTwinId === accountITwinId === iTwinId.
    BlobContainer.service = createAccountSettingsContainerService(iTwinId, iTwinId, ["self-account-settings"], []);
    await IModelHost.startup(opts);

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    try {
      expect(workspace.settings.getString("app/rootSetting")).to.equal("root-value");
      // The container's accountITwinId equals its ownerITwinId, so it loads at organization priority.
      expect(workspace.settings.dictionaries).to.have.lengthOf(1);
      expect(workspace.settings.dictionaries[0].props.priority).to.equal(SettingsPriority.organization);
    } finally {
      workspace.close();
    }
  });

  it("fails if multiple settings containers exist for the same account iTwin", async () => {
    const childITwinId = Guid.createValue();
    const accountITwinId = Guid.createValue();

    BlobContainer.service = createAccountSettingsContainerService(childITwinId, accountITwinId, ["child-settings"], ["account-a", "account-b"]);
    await IModelHost.startup(opts);

    await expect(IModelHost.getITwinWorkspace({ iTwinId: childITwinId })).to.be.rejectedWith("Multiple iTwin settings containers were found");
  });

  it("throws missing-container-itwinid if the service returns a container without an iTwinId", async () => {
    // Simulates an older BlobContainer service version that does not populate iTwinId
    // in queryContainersMetadata results. getITwinSettingsSources requires iTwinId to
    // decide which SettingsPriority to assign each container, so it must throw.
    const iTwinId = Guid.createValue();

    const service: BlobContainer.ContainerService = {
      create: async () => ({ baseUri: "", containerId: "no-itwinid-container", provider: "azure" as const }),
      delete: async () => { },
      queryScope: async () => ({ iTwinId }),
      queryMetadata: async () => ({ containerType: "settings", label: "settings" }),
      queryContainersMetadata: async () => [
        // iTwinId intentionally omitted — simulates a service that predates the iTwinId field
        { containerId: "no-itwinid-container", containerType: "settings", label: "no-itwinid-container" },
      ],
      updateJson: async () => { },
      requestToken: async ({ containerId }) => ({
        token: "",
        scope: { iTwinId },
        provider: "azure" as const,
        expiration: new Date(Date.now() + 3600000),
        metadata: { containerType: "settings", label: containerId },
        baseUri: "",
      }),
    };

    BlobContainer.service = service;
    await IModelHost.startup(opts);

    await expect(IModelHost.getITwinWorkspace({ iTwinId })).to.be.rejectedWith("has no iTwinId");
  });

  it("rejects saveSettingDictionary when settings is undefined instead of deleting", async () => {
    await IModelHost.startup(opts);
    await expect(
      WorkspaceEditor.saveSettingDictionary({ iTwinId: Guid.createValue(), name: "app/rates", settings: undefined as any }),
    ).to.be.rejectedWith("settings must be provided");
  });

  it("saveSettingDictionary saves even when caller passes an object with an extra delete: true property", async () => {
    const iTwinId = Guid.createValue();
    const close = sinon.spy();
    sinon.stub(SettingsEditor, "constructForITwin").resolves({ editor: { close } as any, container: {} as any });
    const db = fakeSettingsDb({ myDict: JSON.stringify({ "app/value": 1 }) });
    const { written } = stubPublish(db);

    const argsWithExtraDelete = { iTwinId, name: "myDict", settings: { "app/value": 2 }, delete: true };
    await WorkspaceEditor.saveSettingDictionary(argsWithExtraDelete);

    expect(written).to.deep.equal([true]);
    expect(db.strings.get("myDict")).to.equal(JSON.stringify({ "app/value": 2 }));
    expect(close.calledOnce).to.be.true;
  });

  it("OwnedWorkspace[Symbol.dispose] calls close", async () => {
    const iTwinId = Guid.createValue();
    BlobContainer.service = createSettingsContainerService(iTwinId, []);
    await IModelHost.startup(opts);

    const workspace = await IModelHost.getITwinWorkspace({ iTwinId });
    const closeSpy = sinon.spy(workspace, "close");
    workspace[Symbol.dispose]();
    expect(closeSpy.calledOnce).to.be.true;
  });

  it("rejects invalid versionType on saveSettingDictionary and deleteSettingDictionary", async () => {
    await IModelHost.startup(opts);
    await expect(
      WorkspaceEditor.saveSettingDictionary({ iTwinId: Guid.createValue(), name: "app/rates", settings: {}, versionType: "prerelease" as any }),
    ).to.be.rejectedWith("Invalid versionType");
    await expect(
      WorkspaceEditor.deleteSettingDictionary({ iTwinId: Guid.createValue(), name: "app/rates", versionType: "invalid" as any }),
    ).to.be.rejectedWith("Invalid versionType");
  });

  it("saveSettingDictionary treats undefined properties as unchanged after JSON serialization", async () => {
    sinon.stub(SettingsEditor, "constructForITwin").resolves({ editor: { close: sinon.spy() } as any, container: {} as any });
    const db = fakeSettingsDb({ myDict: JSON.stringify({ "app/a": 1, "app/nested": { x: 2 } }) });
    const { written } = stubPublish(db);

    await WorkspaceEditor.saveSettingDictionary({
      iTwinId: Guid.createValue(),
      name: "myDict",
      settings: { "app/a": 1, "app/b": undefined, "app/nested": { x: 2, y: undefined } },
    });

    expect(written).to.deep.equal([false]);
  });

  it("includes iModelId when failing to obtain a write token for an iModel settings container", async () => {
    const iTwinId = Guid.createValue();
    const iModelId = Guid.createValue();
    const service = createSettingsContainerService(iTwinId, []);
    service.queryContainersMetadata = async () => [
      { containerId: "imodel-container", containerType: "settings", label: "imodel", iTwinId, iModelId },
    ];
    service.requestToken = async () => undefined as any;
    BlobContainer.service = service;
    await IModelHost.startup(opts);

    let caught: unknown;
    try {
      await SettingsEditor.getForIModel(iTwinId, iModelId);
    } catch (error) {
      caught = error;
    }
    expect(ITwinSettingsError.isError(caught, "failed-to-obtain-container-token")).to.be.true;
    expect((caught as ITwinSettingsError).iTwinId).to.equal(iTwinId);
    expect((caught as ITwinSettingsError).iModelId).to.equal(iModelId);
  });

  it("publishChange closes the workspaceDb on the container even when db.open throws", async () => {
    const closeWorkspaceDb = sinon.spy();
    const abandonChanges = sinon.spy();
    const fakeDb = {
      version: "1.0.1-beta.0",
      dbFileName: "settings-db:1.0.1-beta.0",
      open: sinon.stub().throws(new Error("open failed")),
      close: sinon.spy(),
    };
    const fakeCloudContainer = {
      queryDatabases: () => ["settings-db:1.0.1-beta.0"],
    };
    const fakeContainer = {
      cloudContainer: fakeCloudContainer,
      acquireWriteLock: sinon.spy(),
      getEditableDb: () => fakeDb,
      closeWorkspaceDb,
      abandonChanges,
    } as any;

    await expect(SettingsEditor.publishChange(fakeContainer, "tester", () => true)).to.be.rejectedWith("open failed");
    expect(closeWorkspaceDb.calledOnceWithExactly(fakeDb)).to.be.true;
    expect(abandonChanges.calledOnce).to.be.true;
  });

  it("rejects versionType when draft is true and rejects invalid versionType on publishSettingsDraft", async () => {
    await IModelHost.startup(opts);
    const iTwinId = Guid.createValue();
    await expect(
      WorkspaceEditor.saveSettingDictionary({ iTwinId, name: "app/rates", settings: { a: 1 }, draft: true, versionType: "minor" }),
    ).to.be.rejectedWith("versionType cannot be specified when draft is true");
    await expect(
      WorkspaceEditor.deleteSettingDictionary({ iTwinId, name: "app/rates", draft: true, versionType: "patch" }),
    ).to.be.rejectedWith("versionType cannot be specified when draft is true");
    await expect(
      WorkspaceEditor.publishSettingsDraft({ iTwinId, versionType: "invalid" as any }),
    ).to.be.rejectedWith("Invalid versionType");
  });

  it("publishSettingsDraft and discardSettingsDraft are no-ops when no container or no draft exists", async () => {
    await IModelHost.startup(opts);
    const iTwinId = Guid.createValue();
    const getStub = sinon.stub(SettingsEditor, "getForITwin").resolves(undefined);

    await WorkspaceEditor.publishSettingsDraft({ iTwinId });
    await WorkspaceEditor.discardSettingsDraft({ iTwinId });

    const close = sinon.spy();
    const deleteDatabase = sinon.stub().resolves();
    const createNewVersion = sinon.stub().resolves();
    getStub.resolves({
      editor: { close } as any,
      container: {
        cloudContainer: {
          queryDatabases: () => ["settings-db:0.0.0", "settings-db:1.0.0"],
          acquireWriteLock: sinon.spy(),
          releaseWriteLock: sinon.spy(),
          abandonChanges: sinon.spy(),
          deleteDatabase,
        },
        createNewWorkspaceDbVersion: createNewVersion,
      } as any,
    });

    await WorkspaceEditor.publishSettingsDraft({ iTwinId });
    await WorkspaceEditor.discardSettingsDraft({ iTwinId });
    expect(createNewVersion.called).to.be.false;
    expect(deleteDatabase.called).to.be.false;
    expect(close.calledTwice).to.be.true;

    // Captures scope before queuing so mutating the caller's object does not retarget the operation.
    const iModelA = Guid.createValue();
    const getIModelStub = sinon.stub(SettingsEditor, "getForIModel").resolves(undefined);
    const mutableScope: { iTwinId: string, iModelId?: string } = { iTwinId, iModelId: iModelA };
    const pending = WorkspaceEditor.discardSettingsDraft(mutableScope);
    mutableScope.iModelId = Guid.createValue();
    await pending;
    expect(getIModelStub.calledOnceWithExactly(iTwinId, iModelA)).to.be.true;
  });

  it("getITwinWorkspace sets includePrerelease on discovered sources only when includeDraft is true", async () => {
    const iTwinId = Guid.createValue();
    createLocalSettingsDb("itwin-settings-draft", { "app/v": 1 });
    BlobContainer.service = createSettingsContainerService(iTwinId, ["itwin-settings-draft"]);
    await IModelHost.startup(opts);

    const publishedWs = await IModelHost.getITwinWorkspace({ iTwinId });
    try {
      const sources = Array.isArray(publishedWs.settingsSources) ? publishedWs.settingsSources : [publishedWs.settingsSources!];
      expect(sources).to.have.lengthOf(1);
      expect(sources[0].includePrerelease).to.be.undefined;
    } finally {
      publishedWs.close();
    }

    const draftWs = await IModelHost.getITwinWorkspace({ iTwinId, includeDraft: true });
    try {
      const sources = Array.isArray(draftWs.settingsSources) ? draftWs.settingsSources : [draftWs.settingsSources!];
      expect(sources).to.have.lengthOf(1);
      expect(sources[0].includePrerelease).to.be.true;
    } finally {
      draftWs.close();
    }
  });
});
