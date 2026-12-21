/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { ProcessDetector } from "@itwin/core-bentley";
import {
  BentleyCloudRpcManager, ChangesetIndexAndId, IModelReadRpcInterface, IModelTileRpcInterface, IModelVersion, RpcConfiguration,
} from "@itwin/core-common";
import { ElectronApp } from "@itwin/core-electron/renderer";
import { ElectronRendererAuthorization } from "@itwin/electron-authorization/Renderer";
import { BrowserAuthorizationClient } from "@itwin/browser-authorization/lib/cjs/Client";
import { FrontendHubAccess, IModelApp, IModelAppOptions, IModelIdArg } from "@itwin/core-frontend";
import { initializeFrontendTiles } from "@itwin/frontend-tiles";
import { HyperModeling, SectionMarker, SectionMarkerHandler } from "@itwin/hypermodeling-frontend";
import { FrontendIModelsAccess } from "@itwin/imodels-access-frontend";
import { IModelsClient } from "@itwin/imodels-client-management";
import DisplayPerfRpcInterface from "../common/DisplayPerfRpcInterface";
import { TestRunner, TestSetsProps } from "./TestRunner";
import { DptaEnvConfig } from "../common/DisplayPerfEnvConfig";

export const envConfiguration: DptaEnvConfig = {};
let runner: TestRunner;

/** Returns the api.bentley.com base URL, honoring the backend's IMJS_URL_PREFIX. */
export function getApiBaseUrl(): string {
  return `https://${envConfiguration.urlPrefix ?? ""}api.bentley.com`;
}

/** Creates the iModels client lazily, since the URL prefix is only known once the backend's env config is fetched after IModelApp startup. */
class EnvHubAccess implements FrontendHubAccess {
  private _access?: FrontendIModelsAccess;
  private get _impl(): FrontendIModelsAccess {
    return this._access ??= new FrontendIModelsAccess(new IModelsClient({ api: { baseUrl: `${getApiBaseUrl()}/imodels` } }));
  }

  public async getLatestChangeset(arg: IModelIdArg): Promise<ChangesetIndexAndId> {
    return this._impl.getLatestChangeset(arg);
  }
  public async getChangesetFromVersion(arg: IModelIdArg & { version: IModelVersion }): Promise<ChangesetIndexAndId> {
    return this._impl.getChangesetFromVersion(arg);
  }
  public async getChangesetFromNamedVersion(arg: IModelIdArg & { versionName?: string }): Promise<ChangesetIndexAndId> {
    return this._impl.getChangesetFromNamedVersion(arg);
  }
}

/** Prevents the hypermodeling markers from displaying in the viewport and obscuring the image. */
class MarkerHandler extends SectionMarkerHandler {
  public override isMarkerVisible(_marker: SectionMarker) {
    return false;
  }
}

// simple function to extract file name, without path or extension, on Windows or Linux
function getFileName(path: string): string {
  let strs = path.split("/");
  let str = strs[strs.length - 1];
  strs = str.split("\\");
  str = strs[strs.length - 1];
  const ndx = str.lastIndexOf(".");
  if (ndx > 0) // allow files starting with .
    str = str.substring(0, ndx);
  return str;
}

// simple function to extract the file extension, including '.', on Windows or Linux
function getFileExt(path: string): string {
  let strs = path.split("/");
  let str = strs[strs.length - 1];
  strs = str.split("\\");
  str = strs[strs.length - 1];
  const ndx = str.lastIndexOf(".");
  if (ndx > 0) // allow files starting with .
    str = str.substring(ndx);
  else
    str = "";
  return str;
}

export class DisplayPerfTestApp {
  public static async startup(iModelApp?: IModelAppOptions): Promise<void> {
    iModelApp = iModelApp ?? {};
    if (iModelApp.tileAdmin === undefined) {
      iModelApp.tileAdmin = {
        minimumSpatialTolerance: 0,
        cesiumIonKey: import.meta.env.IMJS_CESIUM_ION_KEY,
      };
    } else {
      iModelApp.tileAdmin.minimumSpatialTolerance = 0;
      iModelApp.tileAdmin.cesiumIonKey = import.meta.env.IMJS_CESIUM_ION_KEY;
    }

    /* eslint-disable @typescript-eslint/naming-convention */
    iModelApp.mapLayerOptions = {
      MapboxImagery: import.meta.env.IMJS_MAPBOX_KEY ? { key: "access_token", value: import.meta.env.IMJS_MAPBOX_KEY } : undefined,
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- still supported by test app configuration
      BingMaps: import.meta.env.IMJS_BING_MAPS_KEY ? { key: "key", value: import.meta.env.IMJS_BING_MAPS_KEY } : undefined,
    };
    /* eslint-enable @typescript-eslint/naming-convention */

    iModelApp.hubAccess = new EnvHubAccess();

    iModelApp.rpcInterfaces = [DisplayPerfRpcInterface, IModelTileRpcInterface, IModelReadRpcInterface]; // eslint-disable-line @typescript-eslint/no-deprecated
    if (ProcessDetector.isElectronAppFrontend)
      await ElectronApp.startup({ iModelApp });
    else
      await IModelApp.startup(iModelApp);

    const config = await DisplayPerfRpcInterface.getClient().getEnvConfig();
    Object.assign(envConfiguration, config);
    // Backend values win; fall back to the frontend build-time values for workflows that only set them there.
    envConfiguration.urlPrefix ??= import.meta.env.IMJS_URL_PREFIX;
    envConfiguration.oidcHeadless ??= import.meta.env.IMJS_OIDC_HEADLESS ? true : undefined;

    await DisplayPerfRpcInterface.getClient().consoleLog(`Env configuration: ${JSON.stringify(envConfiguration)}`);

    const frontendTilesNopFallback = (runner && runner.curConfig && runner.curConfig.frontendTilesNopFallback) ? runner.curConfig.frontendTilesNopFallback : false;

    if (frontendTilesNopFallback) {
      await DisplayPerfRpcInterface.getClient().consoleLog("Nop fallback enabled for frontend tiles.");
    }

    initializeFrontendTiles({
      enableEdges: true,
      computeSpatialTilesetBaseUrl: async (iModel) => {
        if (runner.curConfig.frontendTilesUrlTemplate === undefined)
          return undefined;
        // Note: iModel.key in DPTA is just a GUID string (not path and filename)
        let urlStr = runner.curConfig.frontendTilesUrlTemplate.replace("{iModel.key}", iModel.key);
        urlStr = urlStr.replace("{iModel.filename}", getFileName(runner.curConfig.iModelName));
        urlStr = urlStr.replace("{iModel.extension}", getFileExt(runner.curConfig.iModelName));
        const url = new URL(urlStr);
        const tilesetUrl = new URL("tileset.json", url);
        tilesetUrl.search = url.search;

        // Check if a tileset has been published for this iModel.
        try {
          console.log(`Checking for tileset at ${tilesetUrl.toString()}`); // eslint-disable-line no-console
          const response = await fetch(tilesetUrl);
          await response.json();
          runner.curConfig.urlStr = urlStr;
          return url;
        } catch {
          runner.curConfig.urlStr = `${tilesetUrl.toString()} - Not found`;
          // No tileset available.
          return undefined;
        }
      },
      nopFallback: frontendTilesNopFallback,
    });

    await HyperModeling.initialize({ markerHandler: new MarkerHandler() });

    IModelApp.animationInterval = undefined;
  }

  public static async logException(ex: any, logFile?: { dir: string, name: string }): Promise<boolean> {
    const errMsg = ex.stack ?? (ex.toString ? ex.toString() : "unknown error type");
    const msg = `DPTA_EXCEPTION\n${errMsg}\n`;
    const client = DisplayPerfRpcInterface.getClient();
    await client.consoleLog(msg);
    if (logFile)
      await client.writeExternalFile(logFile.dir, logFile.name, true, msg);
    // test for exception messages that need to terminate app on and return true for any of those
    return (msg.toLowerCase().includes("rendering context was lost") ||
      msg.toLowerCase().includes("enospc") // ENOSPC no space left on device
    );
  }
}

async function signIn(): Promise<void> {
  if (envConfiguration.oidcHeadless)
    return;
  const clientId = requireEnv(import.meta.env.IMJS_OIDC_CLIENT_ID, "IMJS_OIDC_CLIENT_ID");
  let authorizationClient;
  if (ProcessDetector.isElectronAppFrontend)
    authorizationClient = new ElectronRendererAuthorization({
      clientId,
    });
  else {
    const scope = requireEnv(import.meta.env.IMJS_OIDC_SCOPE, "IMJS_OIDC_SCOPE");
    const redirectUri = requireEnv(import.meta.env.IMJS_OIDC_REDIRECT_URI, "IMJS_OIDC_REDIRECT_URI");
    authorizationClient = new BrowserAuthorizationClient({
      clientId,
      scope,
      redirectUri,
    });
  }
  await authorizationClient.signIn();
  IModelApp.authorizationClient = authorizationClient;
}

function requireEnv(value: string | undefined, name: string): string {
  if (value === undefined)
    throw new Error(`Missing required environment variable: ${name}`);

  return value;
}

async function main() {
  try {
    const configStr = await DisplayPerfRpcInterface.getClient().getDefaultConfigs();
    const props = JSON.parse(configStr) as TestSetsProps;

    if (props.signIn)
      await signIn();

    runner = new TestRunner(props);
    await runner.run();
  } catch (err: any) {
    await DisplayPerfTestApp.logException(err);
  } finally {
    await DisplayPerfRpcInterface.getClient().terminate();
  }

  return IModelApp.shutdown();
}

window.onload = async () => {
  // Choose RpcConfiguration based on whether we are in electron or browser
  RpcConfiguration.developmentMode = true;
  RpcConfiguration.disableRoutingValidation = true;

  if (!ProcessDetector.isElectronAppFrontend && !ProcessDetector.isMobileAppFrontend) {
    const uriPrefix = "http://localhost:3001";
    BentleyCloudRpcManager.initializeClient({ info: { title: "DisplayPerformanceTestApp", version: "v1.0" }, uriPrefix }, [DisplayPerfRpcInterface, IModelTileRpcInterface, IModelReadRpcInterface]);
  }

  await DisplayPerfTestApp.startup();
  await main();
};
