/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { KeyinField, parseArgs } from "@itwin/frontend-devtools";
import { Range3d } from "@itwin/core-geometry";
import { Cartographic } from "@itwin/core-common";
import { BlankConnection, BlankConnectionProps, IModelApp, Tool } from "@itwin/core-frontend";
import { DisplayTestApp } from "./App";
import { BrowserFileSelector, selectFileName, selectJsonConfigFilename } from "./FileOpen";
import { FpsMonitor } from "./FpsMonitor";
import { NotificationsWindow } from "./Notifications";
import { addSnapModes } from "./SnapModes";
import { TileLoadIndicator } from "./TileLoadIndicator";
import { createToolButton, ToolBar } from "./ToolBar";
import { Viewer, ViewerProps } from "./Viewer";
import { Dock, NamedWindow, NamedWindowProps, Window, WindowProps } from "./Window";
import { openIModel, OpenIModelProps, queryITwinId, resolveChangesetId } from "./openIModel";
import { setTitle } from "./Title";
import { openAnalysisStyleExample } from "./AnalysisStyleExample";
import { openDecorationGeometryExample } from "./DecorationGeometryExample";
import { DtaConfiguration } from "../common/DtaConfiguration";
import { openEmptyExample } from "./EmptyExample";
import { DtaRpcInterface } from "../common/DtaRpcInterface";
import { getConfigurationBoolean, getConfigurationString } from "./DisplayTestApp";
import { setMeshExportId, validateMeshExport } from "./MeshExportOverrides";

// cspell:ignore textbox topdiv

export class Surface {
  public readonly element: HTMLElement;
  public readonly keyinField: KeyinField;
  private readonly _keyinDiv: HTMLElement;
  private readonly _toolbarDiv: HTMLElement;
  private readonly _windows: Window[] = [];
  public readonly notifications: NotificationsWindow;
  private readonly _toolbar: ToolBar;
  public readonly browserFileSelector?: BrowserFileSelector;
  public readonly openReadWrite: boolean;
  public readonly configuration: DtaConfiguration;

  public static get instance() { return DisplayTestApp.surface; }

  public constructor(configuration: DtaConfiguration, surfaceDiv: HTMLElement, toolbarDiv: HTMLElement, browserFileSelector: BrowserFileSelector | undefined, openReadWrite: boolean) {
    // Ensure iModel gets closed on page close/reload
    window.onbeforeunload = () => this.closeAllViewers();

    this.configuration = configuration;
    this.element = surfaceDiv;
    this.openReadWrite = openReadWrite;
    this.browserFileSelector = browserFileSelector;
    this._toolbarDiv = toolbarDiv;
    this._toolbar = this.createToolBar();
    this._toolbarDiv.appendChild(this._toolbar.element);

    addSnapModes(document.getElementById("snapModesContainer")!);
    new TileLoadIndicator(document.getElementById("tileLoadIndicatorContainer") as HTMLDivElement);
    new FpsMonitor({
      checkbox: document.getElementById("fps-checkbox") as HTMLInputElement,
      label: document.getElementById("fps-label") as HTMLLabelElement,
      output: document.getElementById("fps-output") as HTMLSpanElement,
    });

    this._keyinDiv = document.getElementById("keyin-entry")!;
    this.keyinField = new KeyinField({
      parent: this._keyinDiv,
      baseId: "dtaKeyinField",
      historyLength: 50,
    });
    this.keyinField.textBox.textbox.addEventListener("keydown", (e) => {
      if ("Escape" === e.key || "`" === e.key) {
        this.keyinField.loseFocus();
        e.preventDefault();
        e.stopPropagation();
      }
    });
    this.keyinField.textBox.div.className = "keyin-entry";
    this.keyinField.textBox.textbox.className = "keyin-entry-textbox";

    this.notifications = new NotificationsWindow(this, { title: "Notifications", width: 800, height: 800, maxStoredMessages: 50 });
    this.addWindow(this.notifications);

    document.addEventListener("keydown", (e) => {
      const handler = this.getKeyboardShortcutHandler(e);
      if (undefined !== handler) {
        handler();
        e.preventDefault();
      }
    });

    window.onresize = () => {
      for (const window of this._windows) {
        if (window.isDocked)
          window.updateDock();
        else
          window.ensureInSurface();
      }
    };

    IModelApp.viewManager.onSelectedViewportChanged.addListener((args) => {
      if (null !== this._toolbarDiv.firstChild)
        this._toolbarDiv.removeChild(this._toolbarDiv.firstChild);

      if (undefined !== args.previous) {
        const previous = this.findViewerByViewportId(args.previous.viewportId);
        if (undefined !== previous)
          previous.onDeselected();
      }

      if (undefined !== args.current) {
        const current = this.findViewerByViewportId(args.current.viewportId);
        if (undefined !== current) {
          current.onSelected();
          this._toolbarDiv.appendChild(current.toolBar.element);
          this.focus(current);
          return;
        }
      }

      this._toolbarDiv.appendChild(this._toolbar.element);
      this.focus(this.notifications);
    });
  }

  private createToolBar(): ToolBar {
    const div = IModelApp.makeHTMLElement("div", { className: "topdiv" });
    const tb = new ToolBar(div);

    tb.addItem(createToolButton({
      iconUnicode: "\ue9cc", // "briefcases"
      tooltip: "Open iModel from disk",
      click: async () => {
        await this.openFileIModel();
      },
    }));

    tb.addItem(createToolButton({
      iconUnicode: "\ue9d8", // "property-data"
      tooltip: "Open Blank Connection",
      click: async () => {
        await this.openBlankConnection();
      },
    }));

    tb.addItem(createToolButton({
      iconUnicode: "\uea32", // play
      tooltip: "Analysis Style Example",
      click: async () => {
        const viewer = await this.openBlankConnection({
          name: "Analysis Style Example",
          extents: new Range3d(0, 0, -30, 100, 100, 20),
        });

        await openAnalysisStyleExample(viewer);
      },
    }));

    tb.addItem(createToolButton({
      iconUnicode: "\ue9d8",
      tooltip: "Decoration Geometry Example",
      click: async () => {
        const viewer = await this.openBlankConnection({
          name: "Decoration Geometry Example",
          extents: new Range3d(-1, -1, -1, 13, 2, 2),
        });
        void openDecorationGeometryExample(viewer);
      },
    }));

    tb.addItem(createToolButton({
      iconUnicode: "\ue9f4",
      tooltip: "Cesium Renderer Example",
      click: async () => {
        const viewer = await this.openBlankConnection({
          name: "Empty Example",
          extents: new Range3d(-1, -1, -1, 13, 2, 2),
        });
        void openEmptyExample(viewer);
      },
    }));

    return tb;
  }

  // create a new blank connection for testing backgroundMap and reality models.
  private async openBlankConnection(props?: Partial<BlankConnectionProps>): Promise<Viewer> {
    const iModel = BlankConnection.create({
      location: props?.location ?? Cartographic.fromDegrees({longitude: -75.686694, latitude: 40.065757, height: 0}), // near Exton pa
      extents: props?.extents ?? new Range3d(-1000, -1000, -100, 1000, 1000, 100),
      name: props?.name ?? "blank connection test",
    });

    const viewer = await this.createViewer({ iModel, configuration: this.configuration });
    viewer.dock(Dock.Full);
    return viewer;
  }

  private async openFileIModel(fileName?: string): Promise<void> {
    if (undefined === fileName) {
      fileName = await this.selectFileName();
      if (undefined === fileName) {
        return;
      }
    }
    await this.openIModel({ fileName, writable: this.openReadWrite });
  }

  private async openIModel(props: OpenIModelProps): Promise<Viewer | undefined> {
    try {
      const iModel = await openIModel(props);
      setTitle(iModel);
      const viewer = await this.createViewer({ iModel, configuration: this.configuration });
      viewer.dock(Dock.Full);
      return viewer;
    } catch (err: any) {
      alert(`Error opening iModel: ${err.toString()}`);
      return undefined;
    }
  }

  public get firstViewer(): Viewer | undefined {
    for (const window of this._windows)
      if (window instanceof Viewer)
        return window;

    return undefined;
  }

  public async openFile(filename?: string): Promise<void> {
    const viewer = this.firstViewer;
    return undefined !== viewer ? viewer.openFile(filename) : this.openFileIModel(filename);
  }

  /** Opens the V2 checkpoint of an iModel of the hub in a new viewer, replacing the open viewers.
   * `changeset` is a changeset id or index (default: the latest).
   * If `exportId` is specified (and the mesh export frontend tiles are enabled), the tiles of that mesh export are used instead of the most recent export of the iModel.
   * Nothing is opened if that export was not produced from the iModel at the changeset to open.
   */
  public async openCheckpoint(iModelId: string, changeset?: string, exportId?: string): Promise<void> {
    try {
      const iTwinId = await queryITwinId(iModelId);
      const changesetId = await resolveChangesetId(iModelId, changeset);
      if (exportId) {
        if (getConfigurationBoolean("frontendTilesFromMeshExport"))
          await validateMeshExport(iModelId, changesetId, exportId, await IModelApp.getAccessToken(), getConfigurationString("urlPrefix"));
        else
          await DtaRpcInterface.getClient().logInfo(`WARNING: export id ${exportId} is ignored because IMJS_FRONTEND_TILES_FROM_MESH_EXPORT is not set`);
      }

      this.closeAllViewers();
      setMeshExportId(iModelId, exportId);

      await this.openIModel({ iModelId, iTwinId, changesetId, checkpoint: true, writable: false });
    } catch (err: any) {
      alert(`Error opening checkpoint: ${err.toString()}`);
    }
  }

  private getKeyboardShortcutHandler(e: KeyboardEvent): (() => void) | undefined {
    if (e.repeat)
      return undefined;

    const key = e.key;
    if ("`" === key)
      return () => this.keyinField.focus();

    if (!e.ctrlKey)
      return undefined;

    switch (key) {
      case "[":
      case "]":
        return () => this.focusNextOrPrevious("]" === key);
    }

    const focused = this.focusedWindow;
    if (undefined === focused)
      return undefined;

    let dock: Dock | undefined;
    switch (key) {
      case "\\":
        return () => {
          if (focused instanceof Viewer)
            this.addViewer(focused.clone());
        };
      case "|":
        return () => this.close(focused);
      case "n":
        // NB: This doesn't work in Chrome (it doesn't give us the keydown event for ctrl-n)
        return () => {
          if (focused !== this.notifications)
            this.notifications.focus();
          else
            this.focusNext();
        };
      case "p":
        return () => this.togglePin(focused);
      case "i":
        return () => focused.dock(Dock.Full);
      case "m":
        return () => focused.undock();
      case "h":
        dock = Dock.Left;
        break;
      case "l":
        dock = Dock.Right;
        break;
      case "k":
        dock = Dock.Top;
        break;
      case "j":
        dock = Dock.Bottom;
        break;
    }

    if (undefined !== dock)
      return () => focused.addDock(dock);

    return undefined;
  }

  public createNamedWindow(props: NamedWindowProps): NamedWindow {
    const window = new NamedWindow(this, props);
    this.element.appendChild(window.container);
    this.addWindow(window);
    return window;
  }

  public async createViewer(props: ViewerProps): Promise<Viewer> {
    const viewer = await Viewer.create(this, props);
    this.addViewer(viewer);
    return viewer;
  }

  public addViewer(viewer: Viewer): void {
    this.addWindow(viewer);
    IModelApp.viewManager.addViewport(viewer.viewport);
  }

  public addWindow(window: Window): void {
    this._windows.push(window);
    window.ensureInSurface();
    this.updateWindowsUi();
    this.focus(window);
  }

  private updateWindowsUi(): void {
    this._windows.forEach((window: Window) => window.updateUi());
  }

  public focus(window: Window): void {
    const index = this._windows.indexOf(window);
    if (index < 1) {
      if (0 === index)
        window.onFocus(); // for when we initially create the first window...

      // not found, or already focused.
      return;
    }

    this._windows.splice(index, 1);
    this._windows.unshift(window);
    this.updateFocus();

    // ###TODO: This should only apply if you CLICKED on the window to focus it.
    this.keyinField.loseFocus();
  }

  public focusNext() { this.focusNextOrPrevious(true); }
  public focusPrevious() { this.focusNextOrPrevious(false); }
  private focusNextOrPrevious(next: boolean): void {
    // Focusing a window moves it to the front of the _windows array. So that array is ordered by most-recently- to least-recently-focused.
    if (next) {
      const front = this._windows[0];
      this._windows.splice(0, 1);
      this._windows.push(front);
    } else {
      const back = this._windows.pop()!;
      this._windows.unshift(back);
    }

    this.updateFocus();
  }

  public togglePin(window: Window): void {
    window.isPinned = !window.isPinned;
    this.updateFocus();
  }

  private updateFocus(): void {
    let zIndex = 10 + this._windows.length;
    let first = true;
    for (const w of this._windows) {
      if (first) {
        w.onFocus();
        first = false;
      } else {
        w.onLoseFocus();
      }

      const z = zIndex + (w.isPinned ? 100 : 0);
      w.container.style.zIndex = z.toString();
      zIndex -= 1;
    }
  }

  public findViewerByViewportId(id: number): Viewer | undefined {
    for (const window of this._windows)
      if (window instanceof Viewer && window.viewport.viewportId === id)
        return window;

    return undefined;
  }

  public get hasMultipleViewers(): boolean {
    let num = 0;
    for (const window of this._windows) {
      if (window instanceof Viewer) {
        ++num;
        if (num > 1)
          return true;
      }
    }

    return false;
  }

  public findWindowById(id: string): Window | undefined {
    return this._windows.find((x) => x.windowId === id);
  }

  public get focusedWindow(): Window | undefined {
    return this._windows[0];
  }

  public close(window: Window): void {
    if (window.isCloseable)
      this.forceClose(window);
  }

  public closeAllViewers(): void {
    const viewers = this._windows.filter((x) => x instanceof Viewer);
    for (const viewer of viewers)
      this.forceClose(viewer);
  }

  public forceClose(window: Window): void {
    // NB: Must do this before computing index, because closing a Viewer changes the selected viewport which changes focus which changes order of windows in array.
    window.onClosing();
    const index = this._windows.indexOf(window);
    if (-1 !== index) {
      this._windows.splice(index, 1);
      this.element.removeChild(window.container);
      window.onClosed();
    }
    this.updateWindowsUi();
  }

  public onResetIModel(viewer: Viewer): void {
    for (const window of this._windows)
      if (window instanceof Viewer && window !== viewer)
        this.forceClose(window);
  }

  public async selectFileName(): Promise<string | undefined> {
    return selectFileName(this.browserFileSelector);
  }

  public async selectJsonConfigFilename(): Promise<string | undefined> {
    return selectJsonConfigFilename(this.browserFileSelector);
  }

  public async selectHubIModel(): Promise<OpenIModelProps | undefined> {
    // TODO: Show dialog to allow user to input iModelId and iTwinId.
    alert("Not Implemented.");
    return undefined;
  }
}

export class CreateWindowTool extends Tool {
  public static override toolId = "CreateWindow";
  public static override get minArgs() { return 1; }
  public static override get maxArgs() { return undefined; }

  public override async run(props: NamedWindowProps): Promise<boolean> {
    DisplayTestApp.surface.createNamedWindow(props);
    return true;
  }

  public override async parseAndRun(...inputArgs: string[]): Promise<boolean> {
    let name: string | undefined;
    const props: WindowProps = {};

    const args = parseArgs(inputArgs);
    const id = args.get("id");
    if (undefined !== id)
      name = id;

    const title = args.get("title");
    if (undefined !== title)
      props.title = title;

    const sides: Array<"top" | "left" | "width" | "height"> = ["top", "left", "width", "height"];
    for (const key of sides) {
      const value = args.getInteger(key);
      if (undefined !== value)
        props[key] = value;
    }

    if (undefined !== name) {
      const namedProps: NamedWindowProps = { id: name, ...props };
      await this.run(namedProps);
    }

    return true;
  }
}

export abstract class WindowIdTool extends Tool {
  public static override get minArgs() { return 0; }
  public static override get maxArgs() { return 1; }

  public abstract execute(_window: Window): void;

  public override async run(windowId?: string): Promise<boolean> {
    const window = undefined !== windowId ? Surface.instance.findWindowById(windowId) : Surface.instance.focusedWindow;
    if (undefined !== window)
      this.execute(window);

    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    return this.run(args[0]);
  }
}

export class FocusWindowTool extends WindowIdTool {
  public static override toolId = "FocusWindow";
  public execute(window: Window): void {
    window.focus();
  }
}

export class MaximizeWindowTool extends WindowIdTool {
  public static override toolId = "MaximizeWindow";
  public execute(window: Window): void {
    if (!window.isDocked)
      window.dock(Dock.Full);
  }
}

export class RestoreWindowTool extends WindowIdTool {
  public static override toolId = "RestoreWindow";
  public execute(window: Window): void {
    window.undock();
  }
}

export class CloseWindowTool extends WindowIdTool {
  public static override toolId = "CloseWindow";
  public execute(window: Window): void {
    Surface.instance.close(window);
  }
}
export class ResizeWindowTool extends Tool {
  public static override toolId = "ResizeWindow";
  public static override get minArgs() { return 2; }
  public static override get maxArgs() { return 3; }

  public override async run(width: number, height: number, id?: string): Promise<boolean> {
    const window = undefined !== id ? Surface.instance.findWindowById(id) : Surface.instance.focusedWindow;
    if (undefined !== window)
      window.resizeContent(width, height);

    return true;
  }

  // width height [id]
  public override async parseAndRun(...args: string[]): Promise<boolean> {
    const w = parseInt(args[0], 10);
    const h = parseInt(args[1], 10);
    if (!Number.isNaN(w) || !Number.isNaN(h))
      await this.run(w, h, args[2]);

    return true;
  }
}

export class DockWindowTool extends Tool {
  public static override toolId = "DockWindow";
  public static override get minArgs() { return 1; }
  public static override get maxArgs() { return 2; }

  public override async run(dock: Dock, windowId?: string): Promise<boolean> {
    const window = undefined !== windowId ? Surface.instance.findWindowById(windowId) : Surface.instance.focusedWindow;
    if (undefined !== window)
      window.dock(dock);

    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    let dock = 0;
    for (const c of args[0].toLowerCase()) {
      switch (c) {
        case "l":
          dock |= Dock.Left;
          break;
        case "r":
          dock |= Dock.Right;
          break;
        case "t":
          dock |= Dock.Top;
          break;
        case "b":
          dock |= Dock.Bottom;
          break;
        default:
          return true;
      }
    }

    if (0 !== dock)
      await this.run(dock, args[1]);

    return true;
  }
}

export class CloneViewportTool extends Tool {
  public static override toolId = "CloneViewport";
  public static override get minArgs() { return 0; }
  public static override get maxArgs() { return 1; }

  public override async run(viewportId?: number): Promise<boolean> {
    if (undefined === viewportId) {
      const selectedView = IModelApp.viewManager.selectedView;
      if (undefined === selectedView)
        return true;

      viewportId = selectedView.viewportId;
    }

    const surface = DisplayTestApp.surface;
    const viewer = surface.findViewerByViewportId(viewportId);
    if (undefined !== viewer)
      surface.addViewer(viewer.clone());

    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    const viewportId = parseInt(args[0], 10);
    return undefined !== viewportId && !Number.isNaN(viewportId) && this.run(viewportId);
  }
}

export class OpenIModelTool extends Tool {
  public static override toolId = "OpenIModel";
  public static override get minArgs() { return 0; }
  public static override get maxArgs() { return 1; }

  public override async run(filename?: string): Promise<boolean> {
    await Surface.instance.openFile(filename);
    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    return this.run(args[0]);
  }
}

const guidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Splits the optional arguments of the checkpoint tools: a guid is a mesh export id, anything else is a changeset id. */
function parseCheckpointArgs(args: string[]): { changesetId?: string, exportId?: string } {
  const result: { changesetId?: string, exportId?: string } = {};
  for (const arg of args) {
    if (guidRegex.test(arg))
      result.exportId = arg;
    else
      result.changesetId = arg;
  }

  return result;
}

export class OpenCheckpointTool extends Tool {
  public static override toolId = "OpenCheckpoint";
  public static override get minArgs() { return 1; }
  public static override get maxArgs() { return 3; }

  public override async run(iModelId: string, changesetId?: string, exportId?: string): Promise<boolean> {
    await Surface.instance.openCheckpoint(iModelId, changesetId, exportId);
    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    const { changesetId, exportId } = parseCheckpointArgs(args.slice(1));
    return this.run(args[0], changesetId, exportId);
  }
}

export class CloseIModelTool extends Tool {
  public static override toolId = "CloseIModel";

  public override async run(): Promise<boolean> {
    Surface.instance.closeAllViewers();
    return true;
  }
}

export class ReopenIModelTool extends Tool {
  public static override toolId = "ReopenIModel";

  public override async run(): Promise<boolean> {
    const viewer = Surface.instance.firstViewer;
    if (undefined !== viewer)
      await viewer.openFile(viewer.viewport.iModel.key);

    return true;
  }
}
