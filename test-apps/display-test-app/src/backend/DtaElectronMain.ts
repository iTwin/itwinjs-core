/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import * as path from "node:path";
import * as http from "node:http";
import { app } from "electron";
import * as express from "express";
import { promises as fs } from "node:fs";
import { assert, Id64String } from "@itwin/core-bentley";
import { ElectronHost, ElectronHostOptions } from "@itwin/core-electron/main";
import { CreateSectionDrawingViewArgs, CreateSectionDrawingViewResult, dtaChannel, DtaIpcInterface } from "../common/DtaIpcInterface";
import { getRpcInterfaces, initializeDtaBackend, loadBackendConfig } from "./Backend";
import { IpcHandler } from "@itwin/core-backend";
import { getConfig } from "../common/DtaConfiguration";
import { createSectionDrawing } from "./SectionDrawingImpl";
import { Placement2dProps, TextAnnotationProps, TextStyleSettingsProps } from "@itwin/core-common";
import { deleteText, deleteTextStyle, insertText, insertTextStyle, setScaleFactor, updateText, updateTextStyle } from "./TextImpl";
import { clearFormatSets, importFormatSet } from "./FieldFormattingDemo";
import { FormatSet } from "@itwin/ecschema-metadata";

const mainWindowName = "mainWindow";
const getWindowSize = (winSize?: string) => {
  if (undefined !== winSize) {
    const parts = winSize.split(",");
    if (parts.length === 2) {
      let width = Number.parseInt(parts[0], 10);
      let height = Number.parseInt(parts[1], 10);

      if (Number.isNaN(width))
        width = 1280;

      if (Number.isNaN(height))
        height = 1024;
      return { width, height, x: 100, y: 100 };
    }
  }

  return ElectronHost.getWindowSizeAndPositionSetting(mainWindowName);
};

class DtaHandler extends IpcHandler implements DtaIpcInterface {
  public get channelName() { return dtaChannel; }
  public async sayHello() {
    return "Hello from backend";
  }

  public async createSectionDrawing(args: CreateSectionDrawingViewArgs): Promise<CreateSectionDrawingViewResult> {
    return createSectionDrawing(args);
  }

  public async insertTextStyle(iModelKey: string, name: string, settingProps: TextStyleSettingsProps): Promise<Id64String> {
    return insertTextStyle(iModelKey, name, settingProps);
  }

  public async updateTextStyle(iModelKey: string, name: string, newSettingProps: TextStyleSettingsProps): Promise<void> {
    return updateTextStyle(iModelKey, name, newSettingProps);
  }

  public async deleteTextStyle(iModelKey: string, name: string): Promise<void> {
    return deleteTextStyle(iModelKey, name);
  }

  public async insertText(iModelKey: string, categoryId: Id64String, modelId: Id64String, placement: Placement2dProps, defaultTextStyleId: Id64String, textAnnotationProps?: TextAnnotationProps): Promise<Id64String> {
    return insertText(iModelKey, categoryId, modelId, placement, defaultTextStyleId, textAnnotationProps);
  }

  public async updateText(iModelKey: string, elementId: Id64String, categoryId?: Id64String, placement?: Placement2dProps, defaultTextStyleId?: Id64String, textAnnotationProps?: TextAnnotationProps): Promise<void> {
    return updateText(iModelKey, elementId, categoryId, placement, defaultTextStyleId, textAnnotationProps);
  }

  public async deleteText(iModelKey: string, elementId: Id64String): Promise<void> {
    return deleteText(iModelKey, elementId);
  }

  public async setScaleFactor(iModelKey: string, modelId: Id64String, scaleFactor: number): Promise<void> {
    return setScaleFactor(iModelKey, modelId, scaleFactor);
  }

  public async importFormatSet(iModelKey: string, formatSet: FormatSet, id?: string): Promise<void> {
    return importFormatSet(iModelKey, formatSet, id);
  }

  public async clearFormatSets(iModelKey: string): Promise<void> {
    return clearFormatSets(iModelKey);
  }

  public async readTextFile(filePath: string): Promise<string> {
    return fs.readFile(path.resolve(filePath), "utf8");
  }

  public async writeTextFile(filePath: string, contents: string, overwrite?: boolean): Promise<void> {
    const resolved = path.resolve(filePath);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    try {
      // "wx" fails when the file exists, making the check and the write atomic.
      await fs.writeFile(resolved, contents, { encoding: "utf8", flag: overwrite ? "w" : "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(`${resolved} already exists. Re-run with 'force' to overwrite it.`);

      throw err;
    }
  }
}

async function startWebMcpLoopbackServer(webResourcesPath: string): Promise<{ url: string; close: () => void }> {
  const staticApp = express();
  staticApp.use((_req, res, next) => {
    res.setHeader("Origin-Agent-Cluster", "?1");
    next();
  });
  staticApp.use(express.static(webResourcesPath));

  const server = http.createServer(staticApp);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert(null !== addr && "object" === typeof addr);
  return {
    url: `http://127.0.0.1:${addr.port}/index.html`,
    close: () => server.close(),
  };
}

/**
 * This is the function that gets called when we start display-test-app via `electron DtaElectronMain.js` from the command line.
 * It runs in the Electron main process and hosts the iTwin.js backend (IModelHost) code. It starts the render (frontend) process
 * that starts from the file "index.ts". That launches the iTwin.js frontend (IModelApp).
 */
const dtaElectronMain = async () => {
  // Need to load the config first to get the electron options
  loadBackendConfig();

  // Allow Chromium to respond to Negotiate/NTLM (Kerberos SSO) challenges from the listed servers.
  // Must be set before the Electron app is ready.
  const authServerAllowlist = getConfig().authServerAllowlist;
  if (authServerAllowlist)
    app.commandLine.appendSwitch("auth-server-whitelist", authServerAllowlist);

  // Opt in to Chromium's WebMCP page API in the renderer when IMJS_ENABLE_WEBMCP is set.
  // Must be set before the Electron app is ready.
  const enableWebMcp = true === getConfig().enableWebMcp;
  if (enableWebMcp) {
    const existing = app.commandLine.getSwitchValue("enable-features");
    const features = new Set((existing ? existing.split(",") : []).filter(Boolean));
    features.add("WebMCP");
    features.add("WebMCPTesting");
    app.commandLine.appendSwitch("enable-features", Array.from(features).join(","));
  }

  const webResourcesPath = path.join(__dirname, "..", "..", "lib");
  const developmentServer = process.env.NODE_ENV === "development";
  let frontendURL: string | undefined;

  // Chromium blocks document.modelContext on custom schemes where document.domain is enabled
  // (electron://). Serve built assets over an isolated loopback origin with Origin-Agent-Cluster.
  if (enableWebMcp && !developmentServer) {
    const loopback = await startWebMcpLoopbackServer(webResourcesPath);
    frontendURL = loopback.url;
    app.on("will-quit", () => loopback.close());
  }

  const opts: ElectronHostOptions = {
    webResourcesPath,
    frontendURL,
    iconName: "display-test-app.ico",
    rpcInterfaces: getRpcInterfaces(),
    ipcHandlers: [DtaHandler],
    developmentServer,
  };

  await initializeDtaBackend(opts);

  const configuration = getConfig();

  // Restore previous window size, position and maximized state
  const sizeAndPosition = getWindowSize(configuration.windowSize);
  const maximizeWindow = undefined === sizeAndPosition || ElectronHost.getWindowMaximizedSetting(mainWindowName);

  // after backend is initialized, start display-test-app frontend process and open the window
  await ElectronHost.openMainWindow({ ...sizeAndPosition, show: !maximizeWindow, title: "Display Test App", storeWindowName: mainWindowName });
  assert(ElectronHost.mainWindow !== undefined);

  if (maximizeWindow) {
    ElectronHost.mainWindow.maximize(); // maximize before showing to avoid resize event on startup
    ElectronHost.mainWindow.show();
  }

  if (configuration.devTools)
    ElectronHost.mainWindow.webContents.toggleDevTools();

  // Handle custom keyboard shortcuts
  ElectronHost.app.on("web-contents-created", (_e, wc) => {
    wc.on("before-input-event", (event, input) => {
      // CTRL + SHIFT + I  ==> Toggle DevTools
      if (input.key === "I" && input.control && !input.alt && !input.meta && input.shift) {
        if (ElectronHost.mainWindow)
          ElectronHost.mainWindow.webContents.toggleDevTools();

        event.preventDefault();
      }
    });
  });

  // Custom orchestrator URL is used to define the iModelBank URL.
  if (configuration.customOrchestratorUri) {
    ElectronHost.app.on("certificate-error", (event, _webContents, _url, _error, _certificate, callback) => {
      // (needed temporarily to use self-signed cert to communicate with iModelBank via https)
      event.preventDefault();
      callback(true);
    });
  }
};

// execute this immediately when we load
dtaElectronMain(); // eslint-disable-line @typescript-eslint/no-floating-promises
