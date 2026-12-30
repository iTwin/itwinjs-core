/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { BeEvent, Id64Arg } from "@itwin/core-bentley";
import { createButton, createTextBox, deserializeViewState, serializeViewState } from "@itwin/frontend-devtools";
import { IModelApp, IModelConnection, MessageBoxIconType, MessageBoxType, NotifyMessageDetails, OutputMessagePriority, Tool, Viewport, ViewState } from "@itwin/core-frontend";
import { DtaRpcInterface } from "../common/DtaRpcInterface";
import { Provider } from "./FeatureOverrides";
import { NamedViewStatePropsString, NamedVSPSList } from "./NamedViews";
import { ToolBarDropDown } from "./ToolBar";
import { DisplayTransformProvider } from "./DisplayTransform";

export interface ApplySavedView {
  applySavedView(view: ViewState): Promise<void>;
}

export class SavedViewPicker extends ToolBarDropDown {
  // External saved views explicitly loaded for an iModel (e.g. a V2 checkpoint, which has no ESV file next to it).
  private static readonly _loadedViews = new WeakMap<IModelConnection, string>();
  private static readonly _onViewsLoaded = new BeEvent<(imodel: IModelConnection) => void>();
  // Files picked through the browser; saved views for these iModels are written back to the file rather than next to the iModel.
  private static readonly _fileHandles = new WeakMap<IModelConnection, FileSystemFileHandle>();

  public static loadViews(imodel: IModelConnection, esvString: string, fileHandle?: FileSystemFileHandle): void {
    this._loadedViews.set(imodel, esvString);
    if (fileHandle)
      this._fileHandles.set(imodel, fileHandle);

    this._onViewsLoaded.raiseEvent(imodel);
  }

  private readonly _vp: Viewport;
  private readonly _element: HTMLElement;
  private _imodel: IModelConnection;
  private readonly _views = NamedVSPSList.create();
  private _selectedView?: NamedViewStatePropsString;
  private readonly _viewer: ApplySavedView;
  private _onSelectedViewChanged?: () => void;
  private _newViewName = "";

  public set selectedView(view: NamedViewStatePropsString | undefined) {
    this._selectedView = view;
    if (undefined !== this._onSelectedViewChanged)
      this._onSelectedViewChanged();
  }

  public constructor(vp: Viewport, parent: HTMLElement, viewer: ApplySavedView) {
    super();

    this._vp = vp;
    this._imodel = vp.iModel;
    this._viewer = viewer;

    SavedViewPicker._onViewsLoaded.addListener(async (imodel) => {
      if (imodel === this._imodel)
        await this.populate();
    });

    this._element = document.createElement("div");
    this._element.className = "toolMenu";
    this._element.style.display = "block";
    this._element.style.width = "300px";
    this._element.style.overflowX = "none";

    parent.appendChild(this._element);
  }

  public get isOpen() { return "none" !== this._element.style.display; }
  protected _open() { this._element.style.display = "block"; }
  protected _close() { this._element.style.display = "none"; }

  public override get onViewChanged(): Promise<void> | undefined {
    if (this._imodel !== this._vp.iModel) {
      this._imodel = this._vp.iModel;
      return this.populate();
    } else {
      return undefined;
    }
    // Make sure that any feature overrides are cleared.
    // Note: this is only really necessary if FeatureOverridesPanel has not been opened yet and we have recalled a view that has saved feature overrides
    // Provider.remove(this._vp);
  }

  public async populate(): Promise<void> {
    if (!this._imodel.isOpen)
      return;

    const esvString = SavedViewPicker._loadedViews.get(this._imodel) ?? await DtaRpcInterface.getClient().readExternalSavedViews(this._imodel.key);
    this._views.loadFromString(esvString);
    this.populateFromViewList();
  }

  private populateFromViewList(): void {
    this.selectedView = undefined;
    this._onSelectedViewChanged = undefined;

    while (this._element.hasChildNodes())
      this._element.removeChild(this._element.firstChild!);

    const textBox = createTextBox({
      id: "txt_viewName",
      parent: this._element,
      tooltip: "Name of new saved view to create",
      keypresshandler: async (_tb, ev): Promise<void> => {
        ev.stopPropagation();
        if ("Enter" === ev.key)
          await this.saveView();
      },
    });

    this._element.appendChild(document.createElement("hr"));

    const viewsDiv = document.createElement("div");
    viewsDiv.style.overflowY = "auto";
    viewsDiv.style.overflowX = "none";
    viewsDiv.style.width = "100%";
    this._element.appendChild(viewsDiv);

    const viewsList = document.createElement("select");
    // If only 1 entry in list, input becomes a combo box and can't select the view...
    viewsList.size = 1 === this._views.length ? 2 : Math.min(15, this._views.length);
    viewsList.style.width = "100%";
    viewsList.style.display = 0 < this._views.length ? "" : "none";
    viewsDiv.appendChild(viewsList);
    viewsDiv.onchange = () => this.selectedView = viewsList.value ? this.findView(viewsList.value) : undefined;
    viewsList.addEventListener("keyup", async (ev) => {
      if (ev.key === "Delete")
        await this.deleteView();
    });

    for (const view of this._views) {
      const option = document.createElement("option");
      option.value = view.name;
      option.textContent = view.name;
      option.addEventListener("dblclick", async () => this.recallView());
      viewsList.appendChild(option);
    }

    const buttonDiv = document.createElement("div");
    buttonDiv.style.textAlign = "center";

    const newButton = createButton({
      parent: buttonDiv,
      id: "btn_createSavedView",
      value: "Create",
      handler: () => this.saveView(), // eslint-disable-line @typescript-eslint/promise-function-async
      tooltip: "Create new saved view",
      inline: true,
    }).button;

    const recallButton = createButton({
      parent: buttonDiv,
      id: "btn_recallSavedView",
      value: "Recall",
      handler: () => this.recallView(), // eslint-disable-line @typescript-eslint/promise-function-async
      tooltip: "Recall selected view",
      inline: true,
    }).button;

    const updateButton = createButton({
      parent: buttonDiv,
      id: "btn_updateSavedView",
      value: "Update",
      handler: async () => this.updateView(),
      tooltip: "Update selected view",
      inline: true,
    }).button;

    const deleteButton = createButton({
      parent: buttonDiv,
      id: "btn_deleteSavedView",
      value: "Delete",
      handler: () => this.deleteView(), // eslint-disable-line @typescript-eslint/promise-function-async
      tooltip: "Delete selected view",
      inline: true,
    }).button;

    createButton({
      parent: buttonDiv,
      id: "btn_loadExternalSavedViews",
      value: "Load...",
      handler: async () => this.browseForExternalSavedViews(),
      tooltip: "Load an external saved views file",
      inline: true,
    });

    this._element.appendChild(buttonDiv);

    this._onSelectedViewChanged = () => {
      const disabled = undefined === this._selectedView;
      recallButton.disabled = updateButton.disabled = deleteButton.disabled = disabled;
    };

    textBox.div.style.marginLeft = textBox.div.style.marginRight = "3px";
    textBox.textbox.size = 36;
    textBox.textbox.onkeyup = () => {
      this._newViewName = textBox.textbox.value;
      const viewExists = undefined !== this.findView(this._newViewName);
      newButton.disabled = viewExists || 0 === this._newViewName.length;
      textBox.textbox.style.color = viewExists ? "red" : "";
    };

    newButton.disabled = recallButton.disabled = updateButton.disabled = deleteButton.disabled = true;
  }

  private async browseForExternalSavedViews(): Promise<void> {
    // The File System Access API (Chromium) provides a handle we can write back to; otherwise fall back to a read-only <input>.
    const showOpenFilePicker = (window as { showOpenFilePicker?: (options: object) => Promise<FileSystemFileHandle[]> }).showOpenFilePicker;
    let fileHandle: FileSystemFileHandle | undefined;
    let file: File | undefined;
    if (showOpenFilePicker) {
      try {
        [fileHandle] = await showOpenFilePicker.call(window, { types: [{ description: "External saved views", accept: { "application/json": [".json", ".esv"], "text/plain": [".txt"] } }] });
        file = await fileHandle.getFile();
      } catch {
        return; // Picker cancelled.
      }
    } else {
      file = await new Promise<File | undefined>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,.esv,application/json,text/plain";
        input.onchange = () => resolve(input.files?.[0]);
        input.oncancel = () => resolve(undefined);
        input.click();
      });
    }

    if (undefined === file)
      return;

    const esvString = await file.text();
    if (0 === esvString.length) {
      await IModelApp.notifications.openMessageBox(MessageBoxType.MediumAlert, `File is empty: ${file.name}`, MessageBoxIconType.Warning);
      return;
    }

    SavedViewPicker.loadViews(this._imodel, esvString, fileHandle);
    IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Info, `External saved views loaded from ${file.name}`));
  }

  private async recallView(): Promise<void> {
    if (undefined === this._selectedView)
      return;

    const vsp = JSON.parse(this._selectedView.viewStatePropsString);
    const viewState = await deserializeViewState(vsp, this._vp.iModel);
    viewState.code.value = this._selectedView.name;
    await this._viewer.applySavedView(viewState);

    const overrideElementsString = this._selectedView.overrideElements;
    if (undefined !== overrideElementsString) {
      const overrideElements = JSON.parse(overrideElementsString) as any[];
      const provider = Provider.getOrCreate(this._vp);
      if (undefined !== provider && undefined !== overrideElements) {
        provider.overrideElementsByArray(overrideElements);
      }
    }

    const selectedElementsString = this._selectedView.selectedElements;
    if (undefined !== selectedElementsString) {
      const selectedElements = JSON.parse(selectedElementsString) as Id64Arg;
      this._imodel.selectionSet.emptyAll();
      this._imodel.selectionSet.add(selectedElements);
      this._vp.renderFrame();
    }

    if (this._selectedView.displayTransforms)
      this._vp.setModelDisplayTransformProvider(DisplayTransformProvider.fromJSON(JSON.parse(this._selectedView.displayTransforms)));
  }

  private async deleteView(): Promise<void> {
    if (undefined !== this._selectedView)
      return this.deleteViewByName(this._selectedView.name);
  }

  private async deleteViewByName(name: string): Promise<void> {
    this._views.removeName(name);
    this.populateFromViewList();
    return this.saveNamedViews();
  }

  private async saveView(): Promise<void> {
    return this.saveViewWithName(this._newViewName);
  }

  private async saveViewWithName(newName: string): Promise<void> {
    if (0 === newName.length || undefined !== this.findView(newName))
      return;

    const props = serializeViewState(this._vp.view);
    const json = JSON.stringify(props);

    let selectedElementsString;
    if (this._imodel.selectionSet.size > 0) {
      const seList: string[] = [];
      this._imodel.selectionSet.elements.forEach((id) => seList.push(id));
      selectedElementsString = JSON.stringify(seList);
    }

    let overrideElementsString;
    const provider = Provider.getOrCreate(this._vp);
    if (undefined !== provider) {
      const overrideElements = provider.toJSON();
      overrideElementsString = JSON.stringify(overrideElements);
    }

    const displayTransforms = DisplayTransformProvider.get(this._vp)?.toJSON();
    const _displayTransforms = displayTransforms ? JSON.stringify(displayTransforms) : undefined;

    /* eslint-disable @typescript-eslint/naming-convention */
    const nvsp = new NamedViewStatePropsString({
      _name: newName,
      _viewStatePropsString: json,
      _selectedElements: selectedElementsString,
      _overrideElements: overrideElementsString,
      _displayTransforms,
    });
    /* eslint-enable @typescript-eslint/naming-convention */

    this._views.insert(nvsp);
    this.populateFromViewList();

    await this.saveNamedViews();
  }

  private async updateView(): Promise<void> {
    const name = this._selectedView?.name;
    if (name) {
      await this.deleteViewByName(name);
      await this.saveViewWithName(name);
    }
  }

  private async saveNamedViews(): Promise<void> {
    const namedViews = this._views.getPrintString();
    const fileHandle = SavedViewPicker._fileHandles.get(this._imodel);
    if (fileHandle) {
      const writable = await fileHandle.createWritable();
      await writable.write(namedViews);
      await writable.close();
      SavedViewPicker._loadedViews.set(this._imodel, namedViews);
      return;
    }

    const filename = this._vp.view.iModel.key;
    if (undefined === filename)
      return;

    await DtaRpcInterface.getClient().writeExternalSavedViews(filename, namedViews);
  }

  private findView(name: string): NamedViewStatePropsString | undefined {
    const index = this._views.findName(name);
    return -1 !== index ? this._views.get(index)! : undefined;
  }
}

/** Loads an external saved views (ESV) file for the selected viewport's iModel, e.g. one that lives next to a local bim file but is needed with a checkpoint. */
export class LoadExternalSavedViewsTool extends Tool {
  public static override toolId = "LoadExternalSavedViews";
  public static override get minArgs() { return 1; }
  public static override get maxArgs() { return 1; }

  public override async run(filename: string): Promise<boolean> {
    const imodel = IModelApp.viewManager.selectedView?.iModel;
    if (undefined === imodel)
      return false;

    const esvString = await DtaRpcInterface.getClient().readExternalFile(filename);
    if (0 === esvString.length) {
      await IModelApp.notifications.openMessageBox(MessageBoxType.MediumAlert, `File not found or empty: ${filename}`, MessageBoxIconType.Warning);
      return false;
    }

    SavedViewPicker.loadViews(imodel, esvString);
    IModelApp.notifications.outputMessage(new NotifyMessageDetails(OutputMessagePriority.Info, "External saved views loaded"));
    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    return this.run(args[0]);
  }
}
