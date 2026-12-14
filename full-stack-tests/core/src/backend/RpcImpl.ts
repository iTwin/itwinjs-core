/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import * as fs from "fs";
import * as nock from "nock";
import * as path from "path";
import {
  _nativeDb, CategorySelector, CloudSqlite, DisplayStyle3d, GenericSchema, IModelDb, IModelHost, IModelJsFs, ModelSelector, NativeHost,
  PhysicalModel, PhysicalObject, PhysicalPartition, SnapshotDb, SpatialCategory, SpatialViewDefinition, StandaloneDb,
  SubjectOwnsPartitionElements, ViewStore, withEditTxn,
} from "@itwin/core-backend";
import {
  Code, ColorDef, GeometryParams, GeometryStreamBuilder, IModel, IModelConnectionProps, IModelNotFoundResponse, IModelRpcProps,
  PhysicalElementProps, RenderMode, RpcInterface, RpcManager, SubCategoryAppearance,
} from "@itwin/core-common";
import { Range3d, YawPitchRollAngles } from "@itwin/core-geometry";
import { AzuriteUsers, DepthBiasSnapshotInfo, TestRpcInterface } from "../common/RpcInterfaces";
import { createCurvedHillSolidPrimitive, createRoadwayPolyface, CURVED_HILL_RANGE, ROADWAY_RANGE } from "../common/DepthBiasGeometry";
import { AzuriteTest } from "./AzuriteTest";
import { OpenMode, ProcessDetector } from "@itwin/core-bentley";

// Chrome and Electron backends may share one Azurite instance concurrently. Creating this container deletes any
// existing one, so each runtime needs its own.
const viewContainer = `views-itwin1-${ProcessDetector.isElectronAppBackend ? "electron" : "chrome"}`;
const storageType = "azure";
let removeViewStore: VoidFunction;
let saveAuthClient: AzuriteTest.AuthorizationClient;

async function initializeContainer(containerId: string) {
  await AzuriteTest.Sqlite.createAzContainer({ containerId });
  const accessToken = await CloudSqlite.requestToken({ containerId });
  await ViewStore.CloudAccess.initializeDb({ baseUri: AzuriteTest.baseUri, storageType, containerId, accessToken });
}

export class TestRpcImpl extends RpcInterface implements TestRpcInterface {
  public static register() {
    RpcManager.registerImpl(TestRpcInterface, TestRpcImpl);
  }

  public async openSnapshot(filePath: string): Promise<IModelConnectionProps> {
    let resolvedFileName: string | undefined = filePath;
    if (IModelHost.snapshotFileNameResolver) { // eslint-disable-line @typescript-eslint/no-deprecated
      resolvedFileName = IModelHost.snapshotFileNameResolver.tryResolveFileName(filePath); // eslint-disable-line @typescript-eslint/no-deprecated
      if (undefined === resolvedFileName)
        throw new IModelNotFoundResponse(); // eslint-disable-line @typescript-eslint/only-throw-error
    }
    return SnapshotDb.openFile(resolvedFileName).getConnectionProps();
  }

  public async closeIModel(iModelKey: string): Promise<void> {
    IModelDb.findByKey(iModelKey).close();
  }

  public async restartIModelHost(): Promise<void> {
    await IModelHost.shutdown();
    await IModelHost.startup({ cacheDir: path.join(__dirname, ".cache"), implicitWriteEnforcement: "throw" });
  }

  public async executeTest(tokenProps: IModelRpcProps, testName: string, params: any): Promise<any> {
    return JSON.parse(IModelDb.findByKey(tokenProps.key)[_nativeDb].executeTest(testName, JSON.stringify(params)));
  }

  public async purgeStorageCache(): Promise<void> {
    return IModelJsFs.purgeDirSync(NativeHost.appSettingsCacheDir);
  }

  public async beginOfflineScope(): Promise<void> {
    nock(/^ https: \/\/.*$/i)
      .log((message: any, optionalParams: any[]) => {
        // eslint-disable-next-line no-console
        console.log(message, optionalParams);
      }).get("/").reply(503);
  }

  public async endOfflineScope(): Promise<void> {
    nock.cleanAll();
  }

  public async startViewStore(): Promise<AzuriteUsers> {
    saveAuthClient = IModelHost.authorizationClient as AzuriteTest.AuthorizationClient;
    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
    AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

    await initializeContainer(viewContainer);
    removeViewStore = SnapshotDb.onOpen.addListener((dbName) => {
      const db = StandaloneDb.openFile(dbName, OpenMode.ReadWrite);
      withEditTxn(db, (txn) => txn.saveDefaultViewStore({ baseUri: AzuriteTest.baseUri, containerId: viewContainer, storageType }));
      db.close();
    });
    AzuriteTest.userToken = "";
    return AzuriteTest.service.userToken;
  }
  public async stopViewStore(): Promise<void> {
    removeViewStore?.();
    IModelHost.authorizationClient = saveAuthClient;
  }

  public async writeTestOutputFile(filePath: string, content: string, appendToFile: boolean): Promise<void> {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (appendToFile) {
      fs.appendFileSync(filePath, content);
    } else {
      fs.writeFileSync(filePath, content);
    }
  }

  public async writeTestBinaryFile(filePath: string, base64Content: string): Promise<void> {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(base64Content, "base64"));
  }

  public async createDepthBiasSnapshot(kind: "curvedSurface" | "roadway"): Promise<DepthBiasSnapshotInfo> {
    GenericSchema.registerSchema();
    const outDir = path.resolve(__dirname, "../../test-output/depth-bias");
    fs.mkdirSync(outDir, { recursive: true });
    const filePath = path.join(outDir, `depth-bias-${kind}.bim`);
    if (fs.existsSync(filePath))
      fs.unlinkSync(filePath);

    const isCurved = kind === "curvedSurface";
    const range: Range3d = isCurved ? CURVED_HILL_RANGE.clone() : ROADWAY_RANGE.clone();
    const db = SnapshotDb.createEmpty(filePath, {
      rootSubject: { name: `DepthBias_${kind}` },
      projectExtents: range.toJSON(),
    });

    let modelId = "";
    let categoryId = "";
    let viewId = "";
    try {
      withEditTxn(db, (txn) => {
        const partitionId = txn.insertElement({
          classFullName: PhysicalPartition.classFullName,
          model: IModel.repositoryModelId,
          parent: new SubjectOwnsPartitionElements(IModel.rootSubjectId),
          code: PhysicalPartition.createCode(db, IModel.rootSubjectId, `DepthBiasModel_${kind}`),
        });
        modelId = txn.insertModel(db.models.createModel({
          classFullName: PhysicalModel.classFullName,
          modeledElement: { id: partitionId },
        }).toJSON());

        const surfaceColor = isCurved ? ColorDef.from(78, 118, 92) : ColorDef.from(58, 62, 68);
        categoryId = SpatialCategory.insert(txn, IModel.dictionaryId, `DepthBiasCat_${kind}`, new SubCategoryAppearance({ color: surfaceColor.toJSON() }));

        const geomBuilder = new GeometryStreamBuilder();
        const geomParams = new GeometryParams(categoryId);
        geomParams.lineColor = surfaceColor;
        geomParams.fillColor = surfaceColor;
        geomBuilder.appendGeometryParamsChange(geomParams);
        if (isCurved)
          geomBuilder.appendGeometry(createCurvedHillSolidPrimitive());
        else
          geomBuilder.appendGeometry(createRoadwayPolyface());

        const elemProps: PhysicalElementProps = {
          classFullName: PhysicalObject.classFullName,
          model: modelId,
          category: categoryId,
          code: Code.createEmpty(),
          placement: { origin: { x: 0, y: 0, z: 0 }, angles: YawPitchRollAngles.createDegrees(0, 0, 0).toJSON() },
          geom: geomBuilder.geometryStream,
        };
        txn.insertElement(elemProps);

        const modelSelectorId = ModelSelector.insert(txn, IModel.dictionaryId, `ModelSelector_${kind}`, [modelId]);
        const categorySelectorId = CategorySelector.insert(txn, IModel.dictionaryId, `CategorySelector_${kind}`, [categoryId]);
        const displayStyleId = DisplayStyle3d.insert(txn, IModel.dictionaryId, `DisplayStyle_${kind}`, {
          backgroundColor: (isCurved ? ColorDef.from(24, 30, 38) : ColorDef.from(115, 140, 118)).toJSON(),
          viewflags: {
            renderMode: RenderMode.SmoothShade,
            visEdges: false,
            noSourceLights: false,
            noCameraLights: false,
            acs: false,
            grid: false,
          },
        });
        viewId = SpatialViewDefinition.insertWithCamera(txn, IModel.dictionaryId, `View_${kind}`, modelSelectorId, categorySelectorId, displayStyleId, range);
      });
    } finally {
      db.close();
    }

    return { filePath, modelId, categoryId, viewId, range: range.toJSON() };
  }
}

TestRpcImpl.register();
