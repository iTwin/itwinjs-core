/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Workspace
 */

import { createHash } from "crypto";
import * as fs from "fs-extra";
import { dirname, extname, join } from "path";
import { AccessToken, assert, BeEvent, DbResult, Guid, Mutable, OpenMode, ProcessDetector } from "@itwin/core-bentley";
import { CloudSqliteError, FilePropertyProps, ITwinSettingsError, LocalDirName, LocalFileName, WorkspaceError } from "@itwin/core-common";
import { CloudSqlite } from "../../CloudSqlite";
import { IModelHost, KnownLocations } from "../../IModelHost";
import { IModelJsFs } from "../../IModelJsFs";
import { SQLiteDb } from "../../SQLiteDb";
import { SqliteStatement } from "../../SqliteStatement";
import { Setting, SettingName, Settings, SettingsContainer, SettingsDictionary, SettingsDictionaryProps, SettingsPriority } from "../../workspace/Settings";
import { isSettingsDb, queryStringResourceNames } from "../../workspace/SettingsDb";
import { SettingsContainers, SettingsEditor, settingsResourceName } from "../../workspace/SettingsEditor";
import type { IModelJsNative } from "@bentley/imodeljs-native";
import {
  GetITwinWorkspaceArgs, GetWorkspaceContainerArgs, OwnedWorkspace, Workspace, WorkspaceContainer, WorkspaceContainerId, WorkspaceContainerProps, WorkspaceDb, WorkspaceDbCloudProps, WorkspaceDbFullName, WorkspaceDbLoadError,
  WorkspaceDbLoadErrors, WorkspaceDbManifest, WorkspaceDbName, WorkspaceDbNameAndVersion, WorkspaceDbProps, WorkspaceDbQueryResourcesArgs,
  WorkspaceDbSettingsProps, WorkspaceDbVersion, WorkspaceOpts, WorkspaceResourceName, WorkspaceSettingNames,
} from "../../workspace/Workspace";
import { CreateNewWorkspaceContainerArgs, CreateNewWorkspaceDbVersionArgs, EditableWorkspaceContainer, EditableWorkspaceDb, WorkspaceEditor, WorkspaceEditor as WorkspaceEditorNs } from "../../workspace/WorkspaceEditor";
import { WorkspaceSqliteDb } from "./WorkspaceSqliteDb";
import { SettingsImpl } from "./SettingsImpl";
import { _implementationProhibited, _nativeDb } from "../Symbols";
import { getOnlineStatus } from "../OnlineStatus";
import { BlobContainer } from "../../BlobContainerService";


function workspaceDbNameWithDefault(dbName?: WorkspaceDbName): WorkspaceDbName {
  return dbName ?? "workspace-db";
}

const maxFileExtensionLength = 255 - 40 - 1; // Reserve space for the SHA-1 hash and "." in the generated filename.

function isSafeFileExtension(fileExt: string): boolean {
  const invalidChars = "<>:\"/\\|?*";
  return fileExt.length <= maxFileExtensionLength
    && Buffer.byteLength(fileExt, "utf8") <= maxFileExtensionLength
    && !fileExt.endsWith(" ")
    && !fileExt.endsWith(".")
    && !Array.from(fileExt).some((char) => invalidChars.includes(char) || char.charCodeAt(0) < 0x20);
}

/** file extension for local WorkspaceDbs */
export const workspaceDbFileExt = "itwin-workspace";

interface WorkspaceCloudContainer extends CloudSqlite.CloudContainer {
  connectCount: number;
  sharedConnect(): boolean;
  sharedDisconnect(): void;
}

interface WorkspaceCloudCache extends CloudSqlite.CloudCache {
  workspaceContainers: Map<string, WorkspaceCloudContainer>;
}

function makeWorkspaceCloudCache(arg: CloudSqlite.CreateCloudCacheArg): WorkspaceCloudCache {
  const cache = CloudSqlite.CloudCaches.getCache(arg) as WorkspaceCloudCache;
  if (undefined === cache.workspaceContainers) // if we just created this container, add the map.
    CloudSqlite.addHiddenProperty(cache, "workspaceContainers", new Map<string, WorkspaceCloudContainer>());
  return cache;
}

function getContainerFullId(props: WorkspaceContainerProps) {
  return `${props.baseUri}/${props.containerId}`;
}

const maxWorkspaceCloudCacheCount = 4;

// Native CloudCache does not expose its block size or a distinct error code on mismatch; covered by SettingsVersioning.test.ts.
function isBlockSizeMismatch(error: unknown): boolean {
  return error instanceof Error && /block size mismatch/i.test(error.message);
}

function getWorkspaceCloudContainer(props: CloudSqlite.ContainerAccessProps, workspace: WorkspaceImpl) {
  // The registry of shared containers lives on the workspace's first cache, whichever cache a container connects to.
  const cache = workspace.getCloudCache();
  const id = getContainerFullId(props);
  let cloudContainer = cache.workspaceContainers.get(id);
  if (undefined !== cloudContainer)
    return cloudContainer;

  cloudContainer = CloudSqlite.createCloudContainer(props) as WorkspaceCloudContainer;
  cache.workspaceContainers.set(id, cloudContainer);
  cloudContainer.connectCount = 0;
  CloudSqlite.addHiddenProperty(cloudContainer, "sharedConnect", function (this: WorkspaceCloudContainer) {
    const firstConnection = this.connectCount === 0;
    if (firstConnection) {
      try {
        workspace.connectCloudContainer(this);
      } catch (error) {
        cache.workspaceContainers.delete(id);
        throw error;
      }
    }

    this.connectCount++;
    return firstConnection;
  });

  CloudSqlite.addHiddenProperty(cloudContainer, "sharedDisconnect", function (this: WorkspaceCloudContainer) {
    if (--this.connectCount <= 0) {
      this.disconnect();
      cache.workspaceContainers.delete(id);
      this.connectCount = 0;
    }
  });

  return cloudContainer;
}

function checkForContainerChanges(cloudContainer: CloudSqlite.CloudContainer): void {
  try {
    if (ProcessDetector.isMobileAppBackend || ProcessDetector.isElectronAppBackend) {
      // Even though we've already confirmed that we are running in a native app backend,
      // having code here that references NativeHost causes a runtime exception. So we use
      // getOnlineStatus to determine whether we're online, which NativeHost keeps up to date.
      if (!getOnlineStatus()) {
        // If running in a native app and we're offline, don't check for changes.
        // Doing so will fail and be caught below, but it has to wait for the network
        // timeout.
        return;
      }
    }
    cloudContainer.checkForChanges();
  } catch {
    // must be offline
  }
}

class WorkspaceContainerImpl implements WorkspaceContainer {
  public readonly [_implementationProhibited] = undefined;
  public readonly workspace: WorkspaceImpl;
  public readonly filesDir: LocalDirName;
  public readonly id: WorkspaceContainerId;
  public readonly fromProps: WorkspaceContainerProps;
  private readonly _cloudContainer?: WorkspaceCloudContainer | undefined;

  public get cloudContainer(): WorkspaceCloudContainer | undefined {
    return this._cloudContainer;
  }

  protected _wsDbs = new Map<string, WorkspaceDb>();
  public get dirName() { return join(this.workspace.containerDir, this.id); }

  public constructor(workspace: WorkspaceImpl, props: WorkspaceContainerProps & { accessToken: AccessToken }) {
    validateWorkspaceContainerId(props.containerId);
    this.workspace = workspace;
    this.id = props.containerId;
    this.fromProps = props;

    if (props.baseUri !== "")
      this._cloudContainer = getWorkspaceCloudContainer(props, this.workspace);

    this.filesDir = join(this.dirName, "Files");

    const cloudContainer = this.cloudContainer;
    const newlyConnected = cloudContainer?.sharedConnect() ?? false;
    try {
      workspace.addContainer(this);
    } catch (error) {
      cloudContainer?.sharedDisconnect();
      throw error;
    }
    if (undefined === cloudContainer)
      return;

    // sharedConnect returns true if we just connected (if the container is shared, it may have already been connected)
    if (newlyConnected && false !== props.syncOnConnect)
      checkForContainerChanges(cloudContainer);
  }

  public resolveDbFileName(props: WorkspaceDbProps): WorkspaceDbFullName {
    const dbName = workspaceDbNameWithDefault(props.dbName);
    const container = this.cloudContainer;
    if (undefined === container)
      return join(this.dirName, `${dbName}.${workspaceDbFileExt}`); // local file, versions not allowed

    return CloudSqlite.querySemverMatch({ ...props, container, dbName });
  }

  public addWorkspaceDb(toAdd: WorkspaceDb) {
    if (undefined !== this._wsDbs.get(toAdd.dbFileName))
      WorkspaceError.throwError("already-exists", { message: `workspaceDb '${toAdd.dbName}' already exists in workspace` });
    this._wsDbs.set(toAdd.dbFileName, toAdd);
  }

  public getWorkspaceDb(props?: WorkspaceDbProps): WorkspaceDb {
    const dbFileName = this.resolveDbFileName(props ?? {});
    return this._wsDbs.get(dbFileName) ?? new WorkspaceDbImpl(props ?? {}, this);
  }

  public closeWorkspaceDb(toDrop: WorkspaceDb) {
    const wsDb = this._wsDbs.get(toDrop.dbFileName);
    if (wsDb === toDrop) {
      this._wsDbs.delete(toDrop.dbFileName);
      wsDb.close();
    }
  }

  public close() {
    for (const [_name, db] of this._wsDbs)
      db.close();
    this._wsDbs.clear();
    this.cloudContainer?.sharedDisconnect();
  }
}

/** Implementation of WorkspaceDb */
class WorkspaceDbImpl implements WorkspaceDb {
  public readonly [_implementationProhibited] = undefined;
  public readonly sqliteDb = new WorkspaceSqliteDb();
  public readonly dbName: WorkspaceDbName;
  protected readonly _container: WorkspaceContainer;
  public readonly onClose = new BeEvent<() => void>();
  public readonly dbFileName: string;
  protected _manifest?: WorkspaceDbManifest;

  /** true if this WorkspaceDb is currently open */
  public get isOpen() { return this.sqliteDb.isOpen; }
  public get container(): WorkspaceContainer { return this._container; }
  public queryFileResource(rscName: WorkspaceResourceName): { localFileName: LocalFileName, info: IModelJsNative.EmbedFileQuery } | undefined {
    const info = this.sqliteDb[_nativeDb].queryEmbeddedFile(rscName);
    if (undefined === info)
      return undefined;

    // since resource names can contain illegal characters, path separators, etc., we make the local file name from its hash, in hex.
    let localFileName = join(this._container.filesDir, createHash("sha1").update(this.dbFileName).update(rscName).digest("hex"));
    if (info.fileExt !== "" && isSafeFileExtension(info.fileExt)) // since some applications may expect to see the extension, append it here if it was supplied.
      localFileName = `${localFileName}.${info.fileExt}`;
    return { localFileName, info };
  }

  public constructor(props: WorkspaceDbProps, container: WorkspaceContainer) {
    this.dbName = workspaceDbNameWithDefault(props.dbName);
    CloudSqlite.validateDbName(this.dbName);
    this._container = container;
    this.dbFileName = container.resolveDbFileName(props);
    container.addWorkspaceDb(this);
    if (true === props.prefetch)
      this.prefetch();
  }

  public open() {
    this.sqliteDb.openDb(this.dbFileName, OpenMode.Readonly, this._container.cloudContainer);
  }

  public close() {
    if (this.isOpen) {
      this.onClose.raiseEvent();
      this.sqliteDb.closeDb();
      this._container.closeWorkspaceDb(this);
    }
  }
  public get version() {
    const cloudContainer = this.container.cloudContainer;
    if (undefined === cloudContainer)
      return "1.0.0"; // local file, no versioning. return default
    return CloudSqlite.parseDbFileName(this.dbFileName).version;
  }

  public get manifest(): WorkspaceDbManifest {
    return this._manifest ??= this.withOpenDb((db) => {
      const manifestJson = db[_nativeDb].queryFileProperty(workspaceManifestProperty, true) as string | undefined;
      return manifestJson ? JSON.parse(manifestJson) : { workspaceName: this.dbName };
    });
  }

  private withOpenDb<T>(operation: (db: WorkspaceSqliteDb) => T): T {
    const done = this.isOpen ? () => { } : (this.open(), () => this.close());
    try {
      return operation(this.sqliteDb);
    } finally {
      done();
    }
  }

  public getString(rscName: WorkspaceResourceName): string | undefined {
    return this.withOpenDb((db) => {
      return db.withSqliteStatement("SELECT value from strings WHERE id=?", (stmt) => {
        stmt.bindString(1, rscName);
        return DbResult.BE_SQLITE_ROW === stmt.step() ? stmt.getValueString(0) : undefined;
      });
    });
  }

  public getBlobReader(rscName: WorkspaceResourceName): SQLiteDb.BlobIO {
    return this.sqliteDb.withSqliteStatement("SELECT rowid from blobs WHERE id=?", (stmt) => {
      stmt.bindString(1, rscName);
      const blobReader = SQLiteDb.createBlobIO();
      blobReader.open(this.sqliteDb[_nativeDb], { tableName: "blobs", columnName: "value", row: stmt.getValueInteger(0) });
      return blobReader;
    });
  }

  public getBlob(rscName: WorkspaceResourceName): Uint8Array | undefined {
    return this.withOpenDb((db) => {
      return db.withSqliteStatement("SELECT value from blobs WHERE id=?", (stmt) => {
        stmt.bindString(1, rscName);
        return DbResult.BE_SQLITE_ROW === stmt.step() ? stmt.getValueBlob(0) : undefined;
      });
    });
  }

  public getFile(rscName: WorkspaceResourceName, targetFileName?: LocalFileName): LocalFileName | undefined {
    return this.withOpenDb((db) => {
      const file = this.queryFileResource(rscName);
      if (!file)
        return undefined;

      const info = file.info;
      const localFileName = targetFileName ?? file.localFileName;

      // check whether the file is already up to date.
      const stat = fs.existsSync(localFileName) && fs.statSync(localFileName);
      if (stat && Math.round(stat.mtimeMs) === info.date && stat.size === info.size)
        return localFileName; // yes, we're done

      // extractEmbeddedFile fails if the file exists or if the directory does not exist
      if (stat)
        fs.removeSync(localFileName);
      else
        IModelJsFs.recursiveMkDirSync(dirname(localFileName));

      db[_nativeDb].extractEmbeddedFile({ name: rscName, localFileName });
      const date = new Date(info.date);
      fs.utimesSync(localFileName, date, date); // set the last-modified date of the file to match date in container
      fs.chmodSync(localFileName, "0444"); // set file readonly
      return localFileName;
    });
  }

  public prefetch(opts?: CloudSqlite.PrefetchProps): CloudSqlite.CloudPrefetch {
    const cloudContainer = this._container.cloudContainer;
    if (cloudContainer === undefined)
      WorkspaceError.throwError("no-cloud-container", { message: "no cloud container to prefetch" });
    return CloudSqlite.startCloudPrefetch(cloudContainer, this.dbFileName, opts);
  }

  public queryResources(args: WorkspaceDbQueryResourcesArgs): void {
    const table = "blob" !== args.type ? "strings" : "blobs";
    this.withOpenDb((db) => {
      const where = undefined !== args.namePattern ? ` WHERE id ${args.nameCompare ?? "="} ?` : "";
      db.withSqliteStatement(`SELECT id from ${table}${where}`, (stmt) => {
        function* makeIterable() {
          while (DbResult.BE_SQLITE_ROW === stmt.step()) {
            yield stmt.getValueString(0);
          }
        }

        if (undefined !== args.namePattern) {
          stmt.bindString(1, args.namePattern);
        }

        args.callback(makeIterable());
      });
    });
  }
}

/** Implementation of Workspace */
class WorkspaceImpl implements OwnedWorkspace {
  public readonly [_implementationProhibited] = undefined;
  private _containers = new Map<WorkspaceContainerId, WorkspaceContainerImpl>();
  public settingsSources?: WorkspaceDbSettingsProps | WorkspaceDbSettingsProps[];
  public readonly containerDir: LocalDirName;
  public readonly settings: Settings;
  protected _cloudCache?: WorkspaceCloudCache;
  protected get cloudCacheName(): string { return "Workspace"; }
  public getCloudCache(): WorkspaceCloudCache {
    return this._cloudCache ??= makeWorkspaceCloudCache({ cacheName: this.cloudCacheName, cacheSize: "20G" });
  }

  /** Connect a cloud container to the first of this workspace's caches that accepts its block size.
   * All CloudContainers connected to one CloudCache must share a block size, set by the first one connected.
   * Settings containers use 64 KiB blocks and other workspace containers 4 MiB, so a workspace may need more than one cache.
   * The first cache keeps the workspace's cache name; additional caches are named `${cacheName}-${index}`.
   * Each cache keeps the `"20G"` sparse cap because a 64 KiB container may claim cache 0, placing 4 MiB resource containers in cache 1.
   */
  public connectCloudContainer(container: CloudSqlite.CloudContainer): void {
    for (let index = 0; ; ++index) {
      const cache = 0 === index ? this.getCloudCache() : CloudSqlite.CloudCaches.getCache({ cacheName: `${this.cloudCacheName}-${index}`, cacheSize: "20G" });
      try {
        container.connect(cache);
        return;
      } catch (error) {
        if (!isBlockSizeMismatch(error) || index + 1 >= maxWorkspaceCloudCacheCount)
          throw error;
      }
    }
  }

  public constructor(settings: Settings, opts?: WorkspaceOpts) {
    this.settings = settings;
    this.containerDir = opts?.containerDir ?? join(IModelHost.cacheDir, "Workspace");
    let settingsFiles = opts?.settingsFiles;
    if (settingsFiles) {
      if (typeof settingsFiles === "string")
        settingsFiles = [settingsFiles];
      settingsFiles.forEach((file) => settings.addFile(file, SettingsPriority.application));
    }
  }

  public addContainer(toAdd: WorkspaceContainerImpl) {
    if (undefined !== this._containers.get(toAdd.id))
      WorkspaceError.throwError("container-exists", { message: `container ${toAdd.id} already exists in workspace` });
    this._containers.set(toAdd.id, toAdd);
  }

  public findContainer(containerId: WorkspaceContainerId) {
    return this._containers.get(containerId);
  }

  public getContainer(props: GetWorkspaceContainerArgs): WorkspaceContainer {
    return this.findContainer(props.containerId) ?? new WorkspaceContainerImpl(this, props);
  }

  public async getContainerAsync(props: WorkspaceContainerProps): Promise<WorkspaceContainer> {
    if (props.accessToken)
      return this.getContainer({ ...props, accessToken: props.accessToken });

    const accessToken = (props.baseUri === "" || props.isPublic)
      ? ""
      : await CloudSqlite.requestToken({ ...props, accessLevel: "read" });
    return this.getContainer({ ...props, accessToken });
  }

  public async getWorkspaceDb(props: WorkspaceDbCloudProps): Promise<WorkspaceDb> {
    let container: WorkspaceContainer | undefined = this.findContainer(props.containerId);
    if (undefined === container) {
      if (props.accessToken) {
        container = new WorkspaceContainerImpl(this, { ...props, accessToken: props.accessToken });
      } else {
        const accessToken = (props.baseUri === "" || props.isPublic) ? "" : await CloudSqlite.requestToken({ ...props, accessLevel: "read" });
        container = new WorkspaceContainerImpl(this, { ...props, accessToken });
      }
    }
    return container.getWorkspaceDb(props);
  }

  public async loadSettingsDictionary(props: WorkspaceDbSettingsProps | WorkspaceDbSettingsProps[], problems?: WorkspaceDbLoadError[]) {
    if (!Array.isArray(props))
      props = [props];

    const getSettingsResourceNames = (db: WorkspaceDb, dbProps: WorkspaceDbSettingsProps): WorkspaceResourceName[] => {
      if (!isSettingsDb(db))
        return [dbProps.resourceName ?? settingsResourceName];

      const all = queryStringResourceNames(db);
      // If resourceName is supplied, load it last so it has highest precedence at the same priority.
      return dbProps.resourceName !== undefined
        ? [...all.filter((name) => name !== dbProps.resourceName), dbProps.resourceName]
        : all;
    };

    for (const prop of props) {
      const db = await this.getWorkspaceDb(prop);
      db.open();
      try {
        const resourceNames = getSettingsResourceNames(db, prop);

        for (const resourceName of resourceNames) {
          try {
            const manifest = db.manifest;
            const dictProps: SettingsDictionaryProps = { name: resourceName, workspaceDb: db, priority: prop.priority };
            // don't load if we already have this dictionary. Happens if the same WorkspaceDb is in more than one list
            if (undefined === this.settings.getDictionary(dictProps)) {
              const settingsJson = db.getString(resourceName);
              if (undefined === settingsJson)
                throwWorkspaceDbLoadError(`could not load setting dictionary resource '${resourceName}' from: '${manifest.workspaceName}'`, prop, db);

              this.settings.addJson(dictProps, settingsJson);
              const dict = this.settings.getDictionary(dictProps);
              if (dict) {
                Workspace.onSettingsDictionaryLoadedFn({ dict, from: db });
                // if the dictionary we just loaded has a "settingsWorkspaces" entry, load them too, recursively
                const nested = dict.getSetting<WorkspaceDbSettingsProps[]>(WorkspaceSettingNames.settingsWorkspaces);
                if (nested !== undefined) {
                  IModelHost.settingsSchemas.validateSetting<WorkspaceDbSettingsProps[]>(nested, WorkspaceSettingNames.settingsWorkspaces);
                  await this.loadSettingsDictionary(nested, problems);
                }
              }
            }
          } catch (e) {
            problems?.push(e as WorkspaceDbLoadError);
          }
        }
      } catch (e) {
        problems?.push(e as WorkspaceDbLoadError);
      } finally {
        db.close();
      }
    }
  }

  public close() {
    this.settings.close();
    for (const [_id, container] of this._containers)
      container.close();
    this._containers.clear();
  }

  public [Symbol.dispose](): void {
    this.close();
  }

  public resolveWorkspaceDbSetting(settingName: SettingName, filter?: Workspace.DbListFilter): WorkspaceDbCloudProps[] {
    const settingDef = IModelHost.settingsSchemas.settingDefs.get(settingName);
    const combine = settingDef?.combineArray === true;
    filter = filter ?? (() => true);
    const result: WorkspaceDbCloudProps[] = [];
    for (const entry of this.settings.getSettingEntries<WorkspaceDbCloudProps[]>(settingName)) {
      for (const dbProp of entry.value) {
        if (filter(dbProp, entry.dictionary)) {
          result.push(dbProp);
        }
      }

      if (!combine) {
        break;
      }
    }

    return result;
  }

  public async getWorkspaceDbs(args: Workspace.DbListOrSettingName & { filter?: Workspace.DbListFilter, problems?: WorkspaceDbLoadError[] }): Promise<WorkspaceDb[]> {
    const dbList = (args.settingName !== undefined) ? this.resolveWorkspaceDbSetting(args.settingName, args.filter) : args.dbs;
    const result: WorkspaceDb[] = [];
    const pushUnique = (wsDb: WorkspaceDb) => {
      for (const db of result) {
        // if we already have this db, skip it. The test below also has to consider that we create a separate WorkspaceDb object for the same
        // database from more than one Workspace (though then they must use a "shared" CloudContainer).
        if (db === wsDb || ((db.container.cloudContainer === wsDb.container.cloudContainer) && (db.dbFileName === wsDb.dbFileName)))
          return; // this db is redundant
      }
      result.push(wsDb);
    };

    for (const dbProps of dbList) {
      try {
        pushUnique(await this.getWorkspaceDb(dbProps));
      } catch (e) {
        const loadErr = e as WorkspaceDbLoadError;
        loadErr.wsDbProps = dbProps;
        args.problems?.push(loadErr);
      }
    }
    return result;
  }
}

const workspaceEditorName = "WorkspaceEditor"; // name of the cache for the editor workspace
class EditorWorkspaceImpl extends WorkspaceImpl {
  protected override get cloudCacheName(): string { return workspaceEditorName; }
}

class EditorImpl implements WorkspaceEditor {
  public readonly [_implementationProhibited] = undefined;
  public workspace = new EditorWorkspaceImpl(new SettingsImpl(), { containerDir: join(IModelHost.cacheDir, workspaceEditorName) });

  public async createNewCloudContainer(args: CreateNewWorkspaceContainerArgs): Promise<EditableWorkspaceContainer> {
    if (undefined === BlobContainer.service)
      throw new Error("BlobContainer service is not configured");
    if (undefined === IModelHost.authorizationClient)
      throw new Error("Authorization Client is not configured");

    // Settings containers use 64 KiB blocks: each published version keeps only the blocks its change touched.
    // Other workspace containers keep 4 MiB blocks, which suit large databases that change rarely.
    const blockSize = args.containerType === SettingsEditor.containerType ? 64 * 1024 : 4 * 1024 * 1024;
    const userToken = await IModelHost.authorizationClient.getAccessToken();
    const created = await BlobContainer.service.create({ scope: args.scope, metadata: { ...args.metadata, containerType: args.containerType ?? "workspace" }, userToken });
    const cloudContainer: CloudSqlite.ContainerProps = { baseUri: created.baseUri, containerId: created.containerId, storageType: created.provider };
    const accessToken = await CloudSqlite.requestToken({ ...cloudContainer, accessLevel: "write", userToken });
    const container = CloudSqlite.createCloudContainer({ ...cloudContainer, writeable: true, accessToken });
    container.initializeContainer({ blockSize });
    this.workspace.connectCloudContainer(container);
    try {
      const dbFullName = CloudSqlite.makeSemverName(workspaceDbNameWithDefault(args.dbName), "0.0.0");
      await CloudSqlite.withWriteLock({ user: "initialize", container }, async () => {
        const localFileName = join(KnownLocations.tmpdir, `blank-${Guid.createValue()}.db`);
        try {
          WorkspaceSqliteDb.createNewDb(localFileName, args);
          await CloudSqlite.uploadDb(container, { dbName: dbFullName, localFileName });
        } finally {
          if (fs.existsSync(localFileName))
            fs.unlinkSync(localFileName);
        }
      });
    } finally {
      container.disconnect({ detach: true });
    }
    return this.getContainer({ accessToken, ...cloudContainer, writeable: true, description: args.metadata.description });
  }

  public getContainer(props: GetWorkspaceContainerArgs): EditableWorkspaceContainer {
    return this.workspace.findContainer(props.containerId) as EditableWorkspaceContainer | undefined ?? new EditorContainerImpl(this.workspace, props);
  }
  public async getContainerAsync(props: WorkspaceContainerProps): Promise<EditableWorkspaceContainer> {
    if (props.accessToken)
      return this.getContainer({ ...props, accessToken: props.accessToken });

    const accessToken = (props.baseUri === "")
      ? ""
      : await CloudSqlite.requestToken({ ...props, accessLevel: "write" });
    return this.getContainer({ ...props, accessToken });
  }

  public async findContainers(args: WorkspaceEditorNs.QueryWorkspaceContainersArgs): Promise<EditableWorkspaceContainer[]> {
    const containers = await WorkspaceEditorNs.queryContainers(args);
    const userToken = await IModelHost.getAccessToken();
    const results: EditableWorkspaceContainer[] = [];
    for (const containerMeta of containers) {
      // queryContainers already validates that BlobContainer.service is defined, so the non-null assertion is safe here.
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const tokenProps = await BlobContainer.service!.requestToken({ containerId: containerMeta.containerId, userToken, accessLevel: "write" });
      results.push(this.getContainer({
        containerId: containerMeta.containerId,
        baseUri: tokenProps.baseUri,
        storageType: tokenProps.provider,
        accessToken: tokenProps.token,
        writeable: true,
      }));
    }
    return results;
  }

  public close() {
    this.workspace.close();
  }
}

class EditorContainerImpl extends WorkspaceContainerImpl implements EditableWorkspaceContainer {
  public get cloudProps(): WorkspaceContainerProps | undefined {
    const cloudContainer = this.cloudContainer;
    if (undefined === cloudContainer)
      return undefined;
    return {
      baseUri: cloudContainer.baseUri,
      containerId: cloudContainer.containerId,
      storageType: cloudContainer.storageType as "azure" | "google",
      isPublic: cloudContainer.isPublic,
    };
  }

  public async createNewWorkspaceDbVersion(args: CreateNewWorkspaceDbVersionArgs): Promise<{ oldDb: WorkspaceDbNameAndVersion, newDb: WorkspaceDbNameAndVersion }> {
    const container = this.cloudContainer;
    if (undefined === container)
      WorkspaceError.throwError("no-cloud-container", { message: "versions require cloud containers" });

    const fromDb = { ...args.fromProps, dbName: workspaceDbNameWithDefault(args.fromProps?.dbName) };
    return CloudSqlite.createNewDbVersion(container, { ...args, fromDb });
  }

  public override getWorkspaceDb(props: WorkspaceDbProps): EditableWorkspaceDb {
    return this.getEditableDb(props);
  }

  public getEditableDb(props: WorkspaceDbProps): EditableWorkspaceDb {
    const dbFileName = this.resolveDbFileName(props);
    const db = this._wsDbs.get(dbFileName) as EditableDbImpl | undefined ?? new EditableDbImpl(props, this);

    if (this.cloudContainer && !CloudSqlite.isSemverEditable(db.dbFileName, this.cloudContainer)) {
      this._wsDbs.delete(dbFileName);
      CloudSqliteError.throwError("already-published", { message: `${db.dbFileName} has been published and is not editable. Make a new version first.` });
    }

    return db;
  }

  public acquireWriteLock(user: string): void {
    if (this.cloudContainer) {
      this.cloudContainer.acquireWriteLock(user);
      CloudSqlite.addHiddenProperty(this.cloudContainer, "writeLockHeldBy", user);
    }
  }
  public releaseWriteLock() {
    if (this.cloudContainer)
      CloudSqlite.releaseWriteLock(this.cloudContainer);
  }

  public abandonChanges() {
    if (this.cloudContainer) {
      this.cloudContainer.abandonChanges();
      CloudSqlite.addHiddenProperty(this.cloudContainer, "writeLockHeldBy", undefined);
    }
  }

  public async withEditableDb(user: string, operation: (db: EditableWorkspaceDb) => void, props?: WorkspaceDbProps): Promise<void> {
    this.acquireWriteLock(user);
    try {
      let db: EditableWorkspaceDb;
      try {
        db = this.getEditableDb({ ...props, includePrerelease: true });
      } catch (error) {
        if (!CloudSqliteError.isError(error, "already-published"))
          throw error;

        const newVersion = await this.createNewWorkspaceDbVersion({
          fromProps: props,
          versionType: "prerelease",
          identifier: "beta",
        });
        db = this.getEditableDb(newVersion.newDb);
      }

      db.open();
      try {
        operation(db);
      } finally {
        db.close();
      }
      this.releaseWriteLock();
    } catch (error) {
      this.abandonChanges();
      throw error;
    }
  }

  public async createDb(args: { dbName?: string, version?: WorkspaceDbVersion, manifest: WorkspaceDbManifest }): Promise<EditableWorkspaceDb> {
    if (!this.cloudContainer) {
      WorkspaceEditor.createEmptyDb({ localFileName: this.resolveDbFileName(args), manifest: args.manifest });
    } else {
      // currently the only way to create a workspaceDb in a cloud container is to create a temporary workspaceDb and upload it.
      const tempDbFile = join(KnownLocations.tmpdir, `empty.${workspaceDbFileExt}`);
      if (fs.existsSync(tempDbFile))
        IModelJsFs.removeSync(tempDbFile);

      WorkspaceEditor.createEmptyDb({ localFileName: tempDbFile, manifest: args.manifest });
      await CloudSqlite.uploadDb(this.cloudContainer, { localFileName: tempDbFile, dbName: CloudSqlite.makeSemverName(workspaceDbNameWithDefault(args.dbName), args.version) });
      IModelJsFs.removeSync(tempDbFile);
    }

    return this.getWorkspaceDb(args);
  }
}

class EditableDbImpl extends WorkspaceDbImpl implements EditableWorkspaceDb {
  public override get container(): EditableWorkspaceContainer {
    assert(this._container instanceof EditorContainerImpl);
    return this._container;
  }

  private static validateResourceName(name: WorkspaceResourceName) {
    if (name.trim() !== name)
      WorkspaceError.throwError("invalid-name", { message: "resource name may not have leading or trailing spaces" });

    if (name.length > 1024) {
      WorkspaceError.throwError("invalid-name", { message: "resource name too long" });
    }
  }

  private validateResourceSize(val: Uint8Array | string) {
    const len = typeof val === "string" ? val.length : val.byteLength;
    if (len > (1024 * 1024 * 1024)) // one gigabyte
      WorkspaceError.throwError("too-large", { message: "value is too large" });
  }
  public get cloudProps(): WorkspaceDbCloudProps | undefined {
    const props = (this._container as EditorContainerImpl).cloudProps as Mutable<WorkspaceDbCloudProps>;
    if (props === undefined)
      return undefined;

    const parsed = CloudSqlite.parseDbFileName(this.dbFileName);
    return { ...props, dbName: parsed.dbName, version: parsed.version };
  }

  public override open() {
    this.sqliteDb.openDb(this.dbFileName, OpenMode.ReadWrite, this._container.cloudContainer);
  }

  public override close() {
    if (this.isOpen) {
      // whenever we close an EditableDb, update the name of the last editor in the manifest
      const cloudContainer = this.container.cloudContainer;
      const lastEditedBy = cloudContainer === undefined ? undefined : CloudSqlite.getWriteLockHeldBy(cloudContainer);
      if (lastEditedBy !== undefined)
        this.updateManifest({ ...this.manifest, lastEditedBy, lastEditedAt: new Date().toISOString() });

      // make sure all changes were saved before we close
      this.sqliteDb.saveChanges();
    }
    super.close();
  }

  private getFileModifiedTime(localFileName: LocalFileName): number {
    return Math.round(fs.statSync(localFileName).mtimeMs);
  }

  private performWriteSql(rscName: WorkspaceResourceName, sql: string, bind?: (stmt: SqliteStatement) => void) {
    this.sqliteDb.withSqliteStatement(sql, (stmt) => {
      stmt.bindString(1, rscName);
      bind?.(stmt);
      const rc = stmt.step();
      if (DbResult.BE_SQLITE_DONE !== rc) {
        if (DbResult.BE_SQLITE_CONSTRAINT_PRIMARYKEY === rc)
          WorkspaceError.throwError("resource-exists", { message: `resource "${rscName}" already exists` });

        WorkspaceError.throwError("write-error", { message: `workspace [${sql}], rc=${rc}` });
      }
    });
    this.sqliteDb.saveChanges();
  }

  public updateManifest(manifest: WorkspaceDbManifest) {
    this.sqliteDb[_nativeDb].saveFileProperty(workspaceManifestProperty, JSON.stringify(manifest));
    this._manifest = undefined;
  }
  public updateSettingsResource(settings: SettingsContainer, rscName?: string) {
    this.updateString(rscName ?? "settingsDictionary", JSON.stringify(settings));
  }
  public addString(rscName: WorkspaceResourceName, val: string): void {
    EditableDbImpl.validateResourceName(rscName);
    this.validateResourceSize(val);
    this.performWriteSql(rscName, "INSERT INTO strings(id,value) VALUES(?,?)", (stmt) => stmt.bindString(2, val));
  }
  public updateString(rscName: WorkspaceResourceName, val: string): void {
    this.validateResourceSize(val);
    this.performWriteSql(rscName, "INSERT INTO strings(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value WHERE value!=excluded.value", (stmt) => stmt.bindString(2, val));
  }
  public removeString(rscName: WorkspaceResourceName): void {
    this.performWriteSql(rscName, "DELETE FROM strings WHERE id=?");
  }
  public addBlob(rscName: WorkspaceResourceName, val: Uint8Array): void {
    EditableDbImpl.validateResourceName(rscName);
    this.validateResourceSize(val);
    this.performWriteSql(rscName, "INSERT INTO blobs(id,value) VALUES(?,?)", (stmt) => stmt.bindBlob(2, val));
  }
  public updateBlob(rscName: WorkspaceResourceName, val: Uint8Array): void {
    this.validateResourceSize(val);
    this.performWriteSql(rscName, "INSERT INTO blobs(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value WHERE value!=excluded.value", (stmt) => stmt.bindBlob(2, val));
  }
  public getBlobWriter(rscName: WorkspaceResourceName): SQLiteDb.BlobIO {
    return this.sqliteDb.withSqliteStatement("SELECT rowid from blobs WHERE id=?", (stmt) => {
      stmt.bindString(1, rscName);
      const blobWriter = SQLiteDb.createBlobIO();
      blobWriter.open(this.sqliteDb[_nativeDb], { tableName: "blobs", columnName: "value", row: stmt.getValueInteger(0), writeable: true });
      return blobWriter;
    });
  }
  public removeBlob(rscName: WorkspaceResourceName): void {
    this.performWriteSql(rscName, "DELETE FROM blobs WHERE id=?");
  }
  public addFile(rscName: WorkspaceResourceName, localFileName: LocalFileName, fileExt?: string): void {
    EditableDbImpl.validateResourceName(rscName);
    fileExt = fileExt ?? extname(localFileName);
    if (fileExt?.[0] === ".")
      fileExt = fileExt.slice(1);
    if (!isSafeFileExtension(fileExt))
      WorkspaceError.throwError("invalid-name", { message: "file extension is not valid for generated file names" });
    this.sqliteDb[_nativeDb].embedFile({ name: rscName, localFileName, date: this.getFileModifiedTime(localFileName), fileExt });
  }
  public updateFile(rscName: WorkspaceResourceName, localFileName: LocalFileName): void {
    this.queryFileResource(rscName); // throws if not present
    this.sqliteDb[_nativeDb].replaceEmbeddedFile({ name: rscName, localFileName, date: this.getFileModifiedTime(localFileName) });
  }
  public removeFile(rscName: WorkspaceResourceName): void {
    const file = this.queryFileResource(rscName);
    if (undefined === file)
      WorkspaceError.throwError("does-not-exist", { message: `file resource "${rscName}" does not exist` });
    if (file && fs.existsSync(file.localFileName))
      fs.unlinkSync(file.localFileName);
    this.sqliteDb[_nativeDb].removeEmbeddedFile(rscName);
  }
}

export function constructWorkspaceDb(props: WorkspaceDbProps, container: WorkspaceContainer): WorkspaceDb {
  return new WorkspaceDbImpl(props, container);
}

export function constructWorkspace(settings: Settings, opts?: WorkspaceOpts): OwnedWorkspace {
  return new WorkspaceImpl(settings, opts);
}

/** Find the settings containers of a scope: organization and iTwin, plus the iModel when you supply `scope.iModelId`. */
async function discoverSettingsSources(scope: GetITwinWorkspaceArgs): Promise<WorkspaceDbSettingsProps[]> {
  const [iTwinSources, iModelSource] = await Promise.all([
    SettingsContainers.getITwinSettingsSources(scope.iTwinId),
    undefined === scope.iModelId ? undefined : SettingsContainers.getIModelSettingsSource(scope.iTwinId, scope.iModelId),
  ]);
  return [...(iTwinSources ?? []), ...(undefined === iModelSource ? [] : [iModelSource])];
}

/** Settings of a scope workspace: organization, iTwin, and iModel priorities. Lookups continue into [[IModelHost.appWorkspace]].
 * @internal
 */
export class ScopeWorkspaceSettings extends SettingsImpl {
  protected override verifyPriority(priority: SettingsPriority) {
    if (priority <= SettingsPriority.application || priority > SettingsPriority.iModel)
      ITwinSettingsError.throwError("invalid-priority", { message: `Settings with priority ${priority} cannot be added to a settings scope workspace.` });
  }

  public override * getSettingEntries<T extends Setting>(name: string): Iterable<{ value: T, dictionary: SettingsDictionary }> {
    yield* super.getSettingEntries(name);
    yield* IModelHost.appWorkspace.settings.getSettingEntries(name);
  }
}

/** Implementation of [[IModelHost.getITwinWorkspace]]. */
export async function getScopeWorkspace(args: GetITwinWorkspaceArgs): Promise<OwnedWorkspace> {
  const workspace = new WorkspaceImpl(new ScopeWorkspaceSettings());
  try {
    const sources = await discoverSettingsSources(args);
    workspace.settingsSources = sources;
    // Sync any container already held open by another workspace in this process so we resolve its latest published version.
    for (const source of sources) {
      if (source.accessToken && false !== source.syncOnConnect) {
        const cloudContainer = workspace.getContainer({ ...source, accessToken: source.accessToken }).cloudContainer as WorkspaceCloudContainer | undefined;
        if (undefined !== cloudContainer && cloudContainer.connectCount > 1)
          checkForContainerChanges(cloudContainer);
      }
    }
    const problems: WorkspaceDbLoadError[] = [];
    await workspace.loadSettingsDictionary(sources, problems);
    if (problems.length > 0)
      throwWorkspaceDbLoadErrors(`attempting to load settings for iTwin '${args.iTwinId}'${undefined === args.iModelId ? "" : ` and iModel '${args.iModelId}'`}`, problems);
    return workspace;
  } catch (error) {
    workspace.close();
    throw error;
  }
}

export function constructWorkspaceEditor(): WorkspaceEditor {
  return new EditorImpl();
}

/**
 * Validate that a WorkspaceContainer.Id is valid.
 * The rules for ContainerIds (from Azure, see https://docs.microsoft.com/en-us/rest/api/storageservices/naming-and-referencing-containers--blobs--and-metadata):
 *  - may only contain lower case letters, numbers or dashes
 *  - may not start or end with with a dash nor have more than one dash in a row
 *  - may not be shorter than 3 or longer than 63 characters
 */
export function validateWorkspaceContainerId(id: WorkspaceContainerId) {
  if (!/^(?=.{3,63}$)[a-z0-9]+(-[a-z0-9]+)*$/g.test(id))
    WorkspaceError.throwError("invalid-name", { message: `invalid containerId: [${id}]` });
}

export const workspaceManifestProperty: FilePropertyProps = { namespace: "workspace", name: "manifest" };


function throwWorkspaceDbLoadError(message: string, wsDbProps: WorkspaceDbProps | WorkspaceDbCloudProps, wsDb?: WorkspaceDb): never {
  WorkspaceError.throwError<WorkspaceDbLoadError>("load-error", { message, wsDb, wsDbProps });
}

export function throwWorkspaceDbLoadErrors(message: string, wsLoadErrors: WorkspaceDbLoadError[]): never {
  WorkspaceError.throwError<WorkspaceDbLoadErrors>("load-errors", { message, wsLoadErrors });
}
