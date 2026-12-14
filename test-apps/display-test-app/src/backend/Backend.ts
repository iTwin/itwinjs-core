/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Guid, Id64String, Logger, LogLevel, ProcessDetector } from "@itwin/core-bentley";
import { ElectronMainAuthorization } from "@itwin/electron-authorization/Main";
import { ElectronHost, ElectronHostOptions } from "@itwin/core-electron/main";
import { BackendIModelsAccess } from "@itwin/imodels-access-backend";
import { IModelsClient } from "@itwin/imodels-client-authoring";
import {
  appendTextAnnotationGeometry, BriefcaseDb, CategorySelector, DisplayStyle3d, Drawing, ElementDrivesTextAnnotation, GenericSchema,
  IModelDb, IModelHost, IModelHostOptions, IpcHost, layoutTextBlock, LocalhostIpcHost, ModelSelector, PhysicalModel, PhysicalObject,
  PhysicalPartition, RenderPriority, SnapshotDb, SpatialCategory, SpatialViewDefinition, SubjectOwnsPartitionElements, TextStyleResolver,
  withEditTxn,
} from "@itwin/core-backend";
import {
  Code, ColorDef, DynamicGraphicsRequest2dProps, ElementGeometry, GeometryParams, GeometryStreamBuilder, IModel, IModelReadRpcInterface,
  IModelRpcProps, IModelTileRpcInterface, PhysicalElementProps, Placement2dProps, RenderMode, RpcInterfaceDefinition, RpcManager,
  SubCategoryAppearance, TextAnnotation, TextAnnotationProps,
} from "@itwin/core-common";
import {
  Angle, Box, BSplineCurve3d, Geometry, Path, Point3d, PolyfaceBuilder, Range3d, Ray3d, RotationalSweep, StrokeOptions, Vector3d,
  YawPitchRollAngles,
} from "@itwin/core-geometry";
import { MobileHost, MobileHostOpts } from "@itwin/core-mobile/lib/cjs/MobileBackend";
import { DtaConfiguration, getConfig } from "../common/DtaConfiguration";
import { dtaFrontendChannel, DtaFrontendInfoResult, DtaFrontendIpcInterface } from "../common/DtaFrontendIpcInterface";
import { DtaRpcInterface } from "../common/DtaRpcInterface";
import { EditCommandAdmin } from "@itwin/editor-backend";
import { ECSchemaRpcInterface } from '@itwin/ecschema-rpcinterface-common';
import { ECSchemaRpcImpl } from "@itwin/ecschema-rpcinterface-impl";
import * as editorBuiltInCommands from "@itwin/editor-backend";
import { FormatSet } from "@itwin/ecschema-metadata";
import { AzureClientStorage, BlockBlobClientWrapperFactory } from "@itwin/object-storage-azure";

/** Loads the provided `.env` file into process.env */
function loadEnv(envFile: string) {
  if (!fs.existsSync(envFile))
    return;

  const dotenv = require("dotenv"); // eslint-disable-line @typescript-eslint/no-require-imports
  const dotenvExpand = require("dotenv-expand"); // eslint-disable-line @typescript-eslint/no-require-imports
  const envResult = dotenv.config({ path: envFile });
  if (envResult.error) {
    throw envResult.error;
  }

  dotenvExpand(envResult);
}

// Proxy for the backend-to-frontend Ipc invoke demo; see InvokeFrontendIpcTool.ts for the full explanation.
export const dtaFrontendIpc = IpcHost.makeIpcProxy<DtaFrontendIpcInterface>(dtaFrontendChannel);

class DisplayTestAppRpc extends DtaRpcInterface {

  public override async readExternalSavedViews(bimFileName: string): Promise<string> {
    if (ProcessDetector.isMobileAppBackend && process.env.DOCS) {
      const docPath = process.env.DOCS;
      bimFileName = path.join(docPath, bimFileName);
    }

    const esvFileName = this.createEsvFilename(bimFileName);
    if (!fs.existsSync(esvFileName))
      return "";

    const jsonStr = fs.readFileSync(esvFileName).toString();
    return jsonStr ?? "";
  }

  public override async writeExternalSavedViews(bimFileName: string, namedViews: string): Promise<void> {
    if (ProcessDetector.isMobileAppBackend && process.env.DOCS) {
      // Used to set a writeable directory on an iOS or Android device.
      const docPath = process.env.DOCS;
      bimFileName = path.join(docPath, bimFileName);
    }

    const esvFileName = this.createEsvFilename(bimFileName);
    return this.writeExternalFile(esvFileName, namedViews);
  }

  public override async readExternalCameraPaths(bimFileName: string): Promise<string> {
    if (ProcessDetector.isMobileAppBackend && process.env.DOCS) {
      const docPath = process.env.DOCS;
      bimFileName = path.join(docPath, bimFileName);
    }

    const cameraPathsFileName = this.createCameraPathsFilename(bimFileName);
    if (!fs.existsSync(cameraPathsFileName))
      return "";

    const jsonStr = fs.readFileSync(cameraPathsFileName).toString();
    return jsonStr ?? "";
  }

  public override async writeExternalCameraPaths(bimFileName: string, cameraPaths: string): Promise<void> {
    if (ProcessDetector.isMobileAppBackend && process.env.DOCS) {
      // Used to set a writeable directory on an iOS or Android device.
      const docPath = process.env.DOCS;
      bimFileName = path.join(docPath, bimFileName);
    }

    const cameraPathsFileName = this.createCameraPathsFilename(bimFileName);
    return this.writeExternalFile(cameraPathsFileName, cameraPaths);
  }

  public override async readExternalFile(txtFileName: string): Promise<string> {
    if (ProcessDetector.isMobileAppBackend && process.env.DOCS) {
      const docPath = process.env.DOCS;
      txtFileName = path.join(docPath, txtFileName);
    }

    const dataFileName = this.createTxtFilename(txtFileName);
    if (!fs.existsSync(dataFileName))
      return "";

    const contents = fs.readFileSync(dataFileName).toString();
    return contents ?? "";
  }

  public override async writeExternalFile(fileName: string, content: string): Promise<void> {
    const filePath = this.getFilePath(fileName);
    if (!fs.existsSync(filePath))
      this.createFilePath(filePath);

    if (fs.existsSync(fileName))
      fs.unlinkSync(fileName);

    fs.writeFileSync(fileName, content);
  }

  private createFilePath(filePath: string) {
    const files = filePath.split(/\/|\\/); // /\.[^/.]+$/ // /\/[^\/]+$/
    let curFile = "";
    for (const file of files) {
      if (file === "")
        break;

      curFile += `${file}\\`;
      if (!fs.existsSync(curFile))
        fs.mkdirSync(curFile);
    }
  }

  private getFilePath(fileName: string): string {
    const slashIndex = fileName.lastIndexOf("/");
    const backSlashIndex = fileName.lastIndexOf("\\");
    if (slashIndex > backSlashIndex)
      return fileName.substring(0, slashIndex);
    else
      return fileName.substring(0, backSlashIndex);
  }

  private createEsvFilename(fileName: string): string {
    const dotIndex = fileName.lastIndexOf(".");
    if (-1 !== dotIndex)
      return `${fileName.substring(0, dotIndex)}_ESV.json`;
    return `${fileName}.sv`;
  }

  private createCameraPathsFilename(fileName: string): string {
    const dotIndex = fileName.lastIndexOf(".");
    if (-1 !== dotIndex)
      return `${fileName.substring(0, dotIndex)}_cameraPaths.json`;
    return `${fileName}.cameraPaths.json`;
  }

  private createTxtFilename(fileName: string): string {
    const dotIndex = fileName.lastIndexOf(".");
    if (-1 === dotIndex)
      return `${fileName}.txt`;
    return fileName;
  }

  public override async getEnvConfig(): Promise<DtaConfiguration> {
    return getConfig();
  }

  public override async terminate() {
    await IModelHost.shutdown();

    // Electron only
    try {
      const { app } = require("electron"); // eslint-disable-line @typescript-eslint/no-require-imports
      if (app !== undefined)
        app.exit();
    } catch {

    }

    // Browser only
    if (DtaRpcInterface.backendServer)
      DtaRpcInterface.backendServer.close();
  }

  public override async getAccessToken(): Promise<string> {
    return (await IModelHost.authorizationClient?.getAccessToken()) ?? "";
  }

  // See [[DtaRpcInterface.invokeFrontendIpc]] for what this demonstrates.
  public override async invokeFrontendIpc(): Promise<DtaFrontendInfoResult> {
    const info = await dtaFrontendIpc.getFrontendInfo();
    Logger.logInfo("dta", `IpcHost.invoke round trip returned: ${JSON.stringify(info)}`);
    return info;
  }

  public override async generateTextAnnotationGeometry(iModelToken: IModelRpcProps, annotationProps: TextAnnotationProps, defaultTextStyleId: Id64String, categoryId: Id64String, modelId: Id64String, placementProps: Placement2dProps, wantDebugGeometry?: boolean, renderPriority?: RenderPriority): Promise<Uint8Array | undefined> {
    const iModel = IModelDb.findByKey(iModelToken.key);

    const textBlock = TextAnnotation.fromJSON(annotationProps).textBlock;
    ElementDrivesTextAnnotation.evaluateFields({ block: textBlock, iModel });

    let scaleFactor = 1;
    if (modelId) {
      const element = iModel.elements.getElement(modelId);
      if (element instanceof Drawing)
        scaleFactor = element.scaleFactor;
    }
    const textStyleResolver = new TextStyleResolver({ textBlock, iModel, textStyleId: defaultTextStyleId });
    const layout = layoutTextBlock({ iModel, textBlock, textStyleResolver });
    const builder = new ElementGeometry.Builder();
    appendTextAnnotationGeometry({ layout, textStyleResolver, scaleFactor, annotationProps, builder, categoryId, wantDebugGeometry, renderPriority });

    const requestProps: DynamicGraphicsRequest2dProps = {
      id: Guid.createValue(),
      toleranceLog10: -5,
      type: "2d",
      placement: placementProps,
      categoryId,
      geometry: { format: "flatbuffer", data: builder.entries },
    }

    return iModel.generateElementGraphics(requestProps);
  }

  public override async getFormatSetFromFile(filename: string): Promise<FormatSet> {
    if (!fs.existsSync(filename)) {
      throw new Error(`File not found: ${filename}`);
    }

    const fileContent = fs.readFileSync(filename, "utf-8");
    const jsonData = JSON.parse(fileContent);

    if (!jsonData || typeof jsonData !== "object") {
      throw new Error(`Invalid JSON content in file: ${filename}`);
    }

    return jsonData as FormatSet;
  }

  public override async createDepthBiasSnapshot(kind: "curvedSurface" | "roadway"): Promise<string> {
    const outDir = path.join(os.tmpdir(), "itwin-dta-depth-bias");
    fs.mkdirSync(outDir, { recursive: true });
    const filePath = path.join(outDir, `depth-bias-${kind}-v3.bim`);
    if (fs.existsSync(filePath))
      return filePath;

    GenericSchema.registerSchema();
    const isCurved = kind === "curvedSurface";
    const range = isCurved
      ? Range3d.createXYZXYZ(-40, -40, -2, 40, 40, 24)
      : Range3d.createXYZXYZ(-10, -32, -2, 190, 32, 16);

    const db = SnapshotDb.createEmpty(filePath, {
      rootSubject: { name: `DepthBias_${kind}` },
      projectExtents: range.toJSON(),
    });

    try {
      withEditTxn(db, (txn) => {
        const partitionId = txn.insertElement({
          classFullName: PhysicalPartition.classFullName,
          model: IModel.repositoryModelId,
          parent: new SubjectOwnsPartitionElements(IModel.rootSubjectId),
          code: PhysicalPartition.createCode(db, IModel.rootSubjectId, `DepthBiasModel_${kind}`),
        });
        const modelId = txn.insertModel(db.models.createModel({
          classFullName: PhysicalModel.classFullName,
          modeledElement: { id: partitionId },
        }).toJSON());

        const surfaceColor = isCurved ? ColorDef.from(78, 118, 92) : ColorDef.from(58, 62, 68);
        const terrainCatId = SpatialCategory.insert(txn, IModel.dictionaryId, isCurved ? "ExistingTerrain" : "RoadwaySurface", new SubCategoryAppearance({ color: surfaceColor.toJSON() }));
        const structColor = isCurved ? ColorDef.from(115, 134, 158) : ColorDef.from(148, 154, 162);
        const structureCatId = SpatialCategory.insert(txn, IModel.dictionaryId, isCurved ? "ProposedSite" : "OverpassBridge", new SubCategoryAppearance({ color: structColor.toJSON() }));

        const insertGeomElement = (catId: Id64String, stream: GeometryStreamBuilder) => {
          const elemProps: PhysicalElementProps = {
            classFullName: PhysicalObject.classFullName,
            model: modelId,
            category: catId,
            code: Code.createEmpty(),
            placement: { origin: { x: 0, y: 0, z: 0 }, angles: YawPitchRollAngles.createDegrees(0, 0, 0).toJSON() },
            geom: stream.geometryStream,
          };
          txn.insertElement(elemProps);
        };

        const geomBuilder = new GeometryStreamBuilder();
        const geomParams = new GeometryParams(terrainCatId);
        geomParams.lineColor = surfaceColor;
        geomParams.fillColor = surfaceColor;
        geomBuilder.appendGeometryParamsChange(geomParams);

        if (isCurved) {
          const pts: Point3d[] = [];
          for (let i = 0; i <= 72; i++) {
            const r = (36.0 * i) / 72;
            pts.push(Point3d.create(r, 0, 5.0 * Math.cos((Math.PI * r) / 18.0) + 5.0));
          }
          const profile = BSplineCurve3d.createUniformKnots(pts, 4);
          const solid = profile ? RotationalSweep.create(Path.create(profile), Ray3d.create(Point3d.createZero(), Vector3d.unitZ()), Angle.createDegrees(360), false) : undefined;
          if (solid)
            geomBuilder.appendGeometry(solid);
          insertGeomElement(terrainCatId, geomBuilder);

          // Insert Proposed Grading Pad + Building directly into the .bim so all scene occluders are real iModel elements
          const padBuilder = new GeometryStreamBuilder();
          const padParams = new GeometryParams(structureCatId);
          padParams.lineColor = ColorDef.from(90, 86, 78);
          padParams.fillColor = ColorDef.from(172, 162, 146);
          padBuilder.appendGeometryParamsChange(padParams);
          const padBox = Box.createRange(Range3d.createXYZXYZ(2, -32, 10.5, 34, 32, 12.0), true);
          if (padBox)
            padBuilder.appendGeometry(padBox);
          insertGeomElement(structureCatId, padBuilder);

          const bldgBuilder = new GeometryStreamBuilder();
          const bldgParams = new GeometryParams(structureCatId);
          bldgParams.lineColor = ColorDef.from(60, 72, 88);
          bldgParams.fillColor = ColorDef.from(115, 134, 158);
          bldgBuilder.appendGeometryParamsChange(bldgParams);
          const bldgBox = Box.createRange(Range3d.createXYZXYZ(10, -14, 12.0, 28, 14, 21.0), true);
          if (bldgBox)
            bldgBuilder.appendGeometry(bldgBox);
          insertGeomElement(structureCatId, bldgBuilder);
        } else {
          const roadLen = 180.0;
          const evalRoad = (s: number, offset: number): Point3d => {
            const yCenter = 16.0 * Math.sin((2.0 * Math.PI * s) / roadLen);
            const dyDs = 16.0 * ((2.0 * Math.PI) / roadLen) * Math.cos((2.0 * Math.PI * s) / roadLen);
            const invLen = 1.0 / Geometry.hypotenuseXY(1.0, dyDs);
            const nx = -dyDs * invLen;
            const ny = 1.0 * invLen;
            const zGrade = 2.8 * Math.sin((2.0 * Math.PI * s) / roadLen) + 3.5;
            const zCrown = -0.025 * Math.abs(offset);
            return Point3d.create(s + nx * offset, yCenter + ny * offset, zGrade + zCrown);
          };
          const opts = StrokeOptions.createForFacets();
          opts.needNormals = true;
          const pb = PolyfaceBuilder.create(opts);
          const offsets = [-7.2, -3.6, 0.0, 3.6, 7.2];
          const slabThickness = 0.8;
          const evalRoadBottom = (s: number, offset: number): Point3d => {
            const p = evalRoad(s, offset);
            return Point3d.create(p.x, p.y, p.z - slabThickness);
          };
          for (let i = 0; i < 90; i++) {
            const s0 = (roadLen * i) / 90;
            const s1 = (roadLen * (i + 1)) / 90;
            // Top pavement deck
            for (let j = 0; j < offsets.length - 1; j++) {
              pb.addQuadFacet([
                evalRoad(s0, offsets[j]),
                evalRoad(s1, offsets[j]),
                evalRoad(s1, offsets[j + 1]),
                evalRoad(s0, offsets[j + 1]),
              ]);
              // Bottom underside of asphalt slab (reversed winding for outward-downward normal)
              pb.addQuadFacet([
                evalRoadBottom(s0, offsets[j + 1]),
                evalRoadBottom(s1, offsets[j + 1]),
                evalRoadBottom(s1, offsets[j]),
                evalRoadBottom(s0, offsets[j]),
              ]);
            }
            // Left (-7.2) and right (+7.2) longitudinal slab edges
            const leftOff = offsets[0];
            pb.addQuadFacet([
              evalRoadBottom(s0, leftOff),
              evalRoadBottom(s1, leftOff),
              evalRoad(s1, leftOff),
              evalRoad(s0, leftOff),
            ]);
            const rightOff = offsets[offsets.length - 1];
            pb.addQuadFacet([
              evalRoad(s0, rightOff),
              evalRoad(s1, rightOff),
              evalRoadBottom(s1, rightOff),
              evalRoadBottom(s0, rightOff),
            ]);
          }
          // Start (s = 0) and end (s = roadLen) end caps to make a closed solid slab
          for (let j = 0; j < offsets.length - 1; j++) {
            pb.addQuadFacet([
              evalRoadBottom(0, offsets[j]),
              evalRoad(0, offsets[j]),
              evalRoad(0, offsets[j + 1]),
              evalRoadBottom(0, offsets[j + 1]),
            ]);
            pb.addQuadFacet([
              evalRoad(roadLen, offsets[j]),
              evalRoadBottom(roadLen, offsets[j]),
              evalRoadBottom(roadLen, offsets[j + 1]),
              evalRoad(roadLen, offsets[j + 1]),
            ]);
          }
          geomBuilder.appendGeometry(pb.claimPolyface(true));
          insertGeomElement(terrainCatId, geomBuilder);

          // Insert a raised concrete Highway Overpass Bridge spanning across the S-curve (s = 80..104)
          // to test both depthBias maxMeters capping and WorldAnnotation GPU occlusion under a bridge deck!
          const bridgeBuilder = new GeometryStreamBuilder();
          const deckParams = new GeometryParams(structureCatId);
          deckParams.lineColor = ColorDef.from(82, 88, 96);
          deckParams.fillColor = ColorDef.from(156, 163, 175);
          bridgeBuilder.appendGeometryParamsChange(deckParams);
          const deckBox = Box.createRange(Range3d.createXYZXYZ(80, -24, 9.2, 104, 24, 10.8), true);
          if (deckBox)
            bridgeBuilder.appendGeometry(deckBox);
          // Bridge parapets
          const westParapet = Box.createRange(Range3d.createXYZXYZ(80, -24, 10.8, 81.0, 24, 11.9), true);
          const eastParapet = Box.createRange(Range3d.createXYZXYZ(103.0, -24, 10.8, 104, 24, 11.9), true);
          if (westParapet)
            bridgeBuilder.appendGeometry(westParapet);
          if (eastParapet)
            bridgeBuilder.appendGeometry(eastParapet);
          // Support piers outside the roadway shoulders
          const pierParams = new GeometryParams(structureCatId);
          pierParams.lineColor = ColorDef.from(70, 76, 84);
          pierParams.fillColor = ColorDef.from(124, 132, 142);
          bridgeBuilder.appendGeometryParamsChange(pierParams);
          const southPier = Box.createRange(Range3d.createXYZXYZ(89, -18, 0.0, 95, -13, 9.2), true);
          const northPier = Box.createRange(Range3d.createXYZXYZ(89, 13, 0.0, 95, 18, 9.2), true);
          if (southPier)
            bridgeBuilder.appendGeometry(southPier);
          if (northPier)
            bridgeBuilder.appendGeometry(northPier);
          insertGeomElement(structureCatId, bridgeBuilder);
        }

        const modelSelectorId = ModelSelector.insert(txn, IModel.dictionaryId, `ModelSelector_${kind}`, [modelId]);
        const categorySelectorId = CategorySelector.insert(txn, IModel.dictionaryId, `CategorySelector_${kind}`, [terrainCatId, structureCatId]);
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
        SpatialViewDefinition.insertWithCamera(txn, IModel.dictionaryId, `View_${kind}`, modelSelectorId, categorySelectorId, displayStyleId, range);
      });
    } finally {
      db.close();
    }

    return filePath;
  }
}

export const getRpcInterfaces = (): RpcInterfaceDefinition[] => {
  const rpcs: RpcInterfaceDefinition[] = [
    DtaRpcInterface,
    IModelReadRpcInterface,
    IModelTileRpcInterface,
    ECSchemaRpcInterface
  ];

  return rpcs;
};

export const loadBackendConfig = (): DtaConfiguration => {
  loadEnv(path.join(__dirname, "..", "..", ".env"));
  loadEnv(path.join(__dirname, "..", "..", ".env.local"));

  return getConfig();
};

export const initializeDtaBackend = async (hostOpts?: ElectronHostOptions & MobileHostOpts) => {
  const dtaConfig = loadBackendConfig();

  let logLevel = LogLevel.None;
  if (undefined !== dtaConfig.logLevel)
    logLevel = Logger.parseLogLevel(dtaConfig.logLevel);

  // Set up logging (by default, no logging is enabled)
  Logger.initializeToConsole();
  Logger.setLevelDefault(logLevel);
  Logger.setLevel("SVT", LogLevel.Trace);

  const iModelClient = new IModelsClient({
    api: { baseUrl: `https://${process.env.IMJS_URL_PREFIX ?? ""}api.bentley.com/imodels` },
    cloudStorage: new AzureClientStorage(new BlockBlobClientWrapperFactory())
  });
  const hubAccess = new BackendIModelsAccess(iModelClient);

  const iModelHost: IModelHostOptions = {
    logTileLoadTimeThreshold: 3,
    logTileSizeThreshold: 500000,
    cacheDir: process.env.IMJS_BRIEFCASE_CACHE_LOCATION,
    profileName: "display-test-app",
    hubAccess,
  };

  const opts = {
    iModelHost,
    electronHost: hostOpts,
    nativeHost: {
      applicationName: "display-test-app",
    },
    mobileHost: hostOpts?.mobileHost,
    localhostIpcHost: {
      noServer: true,
    },
  };

  /** register the implementation of our RPCs. */
  RpcManager.registerImpl(DtaRpcInterface, DisplayTestAppRpc);
  RpcManager.registerImpl(ECSchemaRpcInterface, ECSchemaRpcImpl)
  const authClient = await initializeAuthorizationClient();
  if (ProcessDetector.isElectronAppBackend) {
    opts.iModelHost.authorizationClient = authClient;
    await ElectronHost.startup(opts);
    await authClient?.signInSilent();
    EditCommandAdmin.registerModule(editorBuiltInCommands);
  } else if (ProcessDetector.isMobileAppBackend) {
    await MobileHost.startup(opts);
  } else {
    await LocalhostIpcHost.startup(opts);
    EditCommandAdmin.registerModule(editorBuiltInCommands);
  }

  const allowedChannels = dtaConfig.allowedChannels;
  if (dtaConfig.openReadWrite && allowedChannels) {
    const applyAllowedChannels = (db: IModelDb) => {
      for (const channel of allowedChannels) {
        db.channels.addAllowedChannel(channel);
      }
    }

    SnapshotDb.onOpened.addListener(applyAllowedChannels);
    BriefcaseDb.onOpened.addListener(applyAllowedChannels);
  }
};

async function initializeAuthorizationClient(): Promise<ElectronMainAuthorization | undefined> {
  if (
    ProcessDetector.isElectronAppBackend &&
    checkEnvVars(
      "IMJS_OIDC_ELECTRON_TEST_CLIENT_ID",
      "IMJS_OIDC_ELECTRON_TEST_SCOPES",
    )
  ) {
    return new ElectronMainAuthorization({
      clientId: process.env.IMJS_OIDC_ELECTRON_TEST_CLIENT_ID!,
      scopes: process.env.IMJS_OIDC_ELECTRON_TEST_SCOPES!,
      redirectUris:
        process.env.IMJS_OIDC_ELECTRON_TEST_REDIRECT_URI !== undefined ?
          [process.env.IMJS_OIDC_ELECTRON_TEST_REDIRECT_URI] : ["http://localhost:3000/signin-callback"],
      issuerUrl: `https://${process.env.IMJS_URL_PREFIX ?? ""}ims.bentley.com`,
    });
  }
  // Note: Mobile's default auth client works, and will be used if we get here on mobile.
  return undefined;
}

/**
 * Logs a warning if only some are provided
 * @returns true if all are provided, false if any missing.
 */
function checkEnvVars(...keys: Array<string>): boolean {
  const missing = keys.filter((name) => process.env[name] === undefined);
  if (missing.length === 0) {
    return true;
  }
  if (missing.length < keys.length) { // Some missing, warn
    // eslint-disable-next-line no-console
    console.log(`Skipping auth setup due to missing: ${missing.join(", ")}`);
  }
  return false;
}
