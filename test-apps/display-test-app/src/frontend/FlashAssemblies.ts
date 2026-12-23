/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Id64, Id64String } from "@itwin/core-bentley";
import { QueryRowFormat } from "@itwin/core-common";
import { IModelAndElementId, IModelApp, IModelConnection, Tool, Viewport } from "@itwin/core-frontend";
import { parseToggle } from "@itwin/frontend-devtools";

type Assembly = ReadonlySet<Id64String>;
type AssemblyCache = Map<Id64String, Assembly | Promise<Assembly>>;

/** Flashes all members of the assembly containing the flashed element, using Viewport.setAdditionalFlashedElements.
 * Assembly members are queried asynchronously as in ElementSetTool.getElementGroupIds, and cached for every member of the assembly.
 * Cached assemblies are supplied synchronously, so moving the cursor between members of the same assembly doesn't interrupt its flash.
 */
class AssemblyFlasher {
  private static _instance?: AssemblyFlasher;
  private readonly _caches = new Map<IModelConnection, AssemblyCache>();
  private readonly _removeListeners: Array<() => void> = [];
  private readonly _removeViewportListeners = new Map<Viewport, () => void>();

  private constructor() {
    for (const vp of IModelApp.viewManager)
      this.attach(vp);
    this._removeListeners.push(IModelApp.viewManager.onViewOpen.addListener((vp) => this.attach(vp)));
    this._removeListeners.push(IModelApp.viewManager.onViewClose.addListener((vp) => this.detach(vp)));
  }

  private dispose(): void {
    this._removeListeners.forEach((remove) => remove());
    this._removeListeners.length = 0;
    this._caches.clear();
    for (const vp of [...this._removeViewportListeners.keys()]) {
      this.detach(vp);
      const flashed = vp.flashedElement;
      if (flashed)
        vp.setAdditionalFlashedElements(flashed, undefined);
    }
  }

  private attach(vp: Viewport): void {
    if (!this._removeViewportListeners.has(vp))
      this._removeViewportListeners.set(vp, vp.onFlashedElementChanged.addListener(() => this.onFlashedElementChanged(vp)));
  }

  private detach(vp: Viewport): void {
    this._removeViewportListeners.get(vp)?.();
    this._removeViewportListeners.delete(vp);
  }

  private onFlashedElementChanged(vp: Viewport): void {
    const flashed = vp.flashedElement;
    if (!flashed || Id64.isTransient(flashed.id) || flashed.iModel.isBlank)
      return;

    const assembly = this.getAssembly(flashed.iModel, flashed.id);
    if (assembly instanceof Promise)
      assembly.then((ids) => this.flashAssembly(vp, flashed, ids)).catch(() => { });
    else
      this.flashAssembly(vp, flashed, assembly);
  }

  private flashAssembly(vp: Viewport, flashed: IModelAndElementId, ids: Assembly): void {
    // Ignore results that arrive after the viewport closed or the tool was turned off.
    if (ids.size > 1 && this._removeViewportListeners.has(vp))
      vp.setAdditionalFlashedElements(flashed, ids);
  }

  private getAssembly(iModel: IModelConnection, id: Id64String): Assembly | Promise<Assembly> {
    let cache = this._caches.get(iModel);
    if (!cache) {
      this._caches.set(iModel, cache = new Map());
      this._removeListeners.push(iModel.onClose.addOnce(() => this._caches.delete(iModel)));
    }

    const cached = cache.get(id);
    if (cached)
      return cached;

    const memberCache = cache;
    const query = queryAssembly(iModel, id);
    memberCache.set(id, query);
    query.then((ids) => {
      memberCache.set(id, ids);
      for (const member of ids)
        if (!memberCache.has(member))
          memberCache.set(member, ids);
    }).catch(() => memberCache.delete(id));

    return query;
  }

  public static get isEnabled(): boolean {
    return undefined !== this._instance;
  }

  public static enable(enable: boolean): void {
    if (enable === this.isEnabled)
      return;

    if (this._instance) {
      this._instance.dispose();
      this._instance = undefined;
    } else {
      this._instance = new AssemblyFlasher();
    }
  }
}

async function queryAssembly(iModel: IModelConnection, id: Id64String): Promise<ReadonlySet<Id64String>> {
  // When an assembly member is flashed, include its parent and siblings; otherwise include its children.
  const ids = new Set<Id64String>([id]);
  const ecsql = `SELECT ECInstanceId as id, Parent.Id as parentId FROM BisCore.GeometricElement WHERE Parent.Id IN (SELECT Parent.Id as parentId FROM BisCore.GeometricElement WHERE (parent.Id IS NOT NULL AND ECInstanceId IN (${id})) OR parent.Id IN (${id}))`;
  for await (const row of iModel.createQueryReader(ecsql, undefined, { rowFormat: QueryRowFormat.UseECSqlPropertyNames })) {
    ids.add(row.parentId as Id64String);
    ids.add(row.id as Id64String);
  }

  return ids;
}

/** Toggle flashing of all members of the assembly containing the flashed element.
 * Usage: `dta flash assemblies [on|off|toggle]`.
 */
export class FlashAssembliesTool extends Tool {
  public static override toolId = "FlashAssemblies";
  public static override get minArgs() { return 0; }
  public static override get maxArgs() { return 1; }

  public override async run(enable?: boolean): Promise<boolean> {
    AssemblyFlasher.enable(enable ?? !AssemblyFlasher.isEnabled);
    return true;
  }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    const enable = parseToggle(args[0]);
    if (typeof enable !== "string")
      await this.run(enable);

    return true;
  }
}
