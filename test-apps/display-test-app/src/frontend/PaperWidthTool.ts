/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { QueryRowFormat, SubCategoryAppearance } from "@itwin/core-common";
import { IModelApp, Tool } from "@itwin/core-frontend";

/** Prototype for paper-space line widths
 * Simulates SubCategoryAppearance.paperWidth being persisted, by replacing the cached appearance of subcategories in the selected viewport's iModel.
 * Affects every view of the iModel, including views attached to sheets and the spatial views of section drawings.
 * Usage: `dta paper width <millimeters> [subCategoryId,subCategoryId,...]`
 *  - A width of zero removes the paper width.
 *  - If no subcategory Ids are specified, all subcategories are affected.
 */
export class PaperWidthTool extends Tool {
  public static override toolId = "PaperWidth";
  public static override get minArgs() { return 1; }
  public static override get maxArgs() { return 2; }

  public override async parseAndRun(...args: string[]): Promise<boolean> {
    const mm = Number.parseFloat(args[0]);
    if (Number.isNaN(mm) || mm < 0)
      return false;

    return this.run(mm / 1000, args[1]?.split(","));
  }

  public override async run(paperWidth?: number, subCategoryIds?: string[]): Promise<boolean> {
    const vp = IModelApp.viewManager.selectedView;
    if (!vp || undefined === paperWidth)
      return false;

    const filter = subCategoryIds ? new Set(subCategoryIds) : undefined;
    const cache = vp.iModel.subcategories;
    const ecsql = "SELECT ECInstanceId as id, Parent.Id as categoryId FROM bis.SubCategory";
    for await (const row of vp.iModel.createQueryReader(ecsql, undefined, { rowFormat: QueryRowFormat.UseECSqlPropertyNames })) {
      const id = row.id as string;
      const appearance = cache.getSubCategoryAppearance(id);
      if (!appearance || (filter && !filter.has(id)))
        continue;

      const props: SubCategoryAppearance.Props = { ...appearance.toJSON(), paperWidth: paperWidth > 0 ? paperWidth : undefined };
      cache.add(row.categoryId as string, id, new SubCategoryAppearance(props), true);
    }

    // Reload views (and their attachments) so symbology overrides pick up the modified appearances.
    // Don't use ViewState.clone(): clones share attachment view states, which re-attaching would adjust again, stretching attachments.
    for (const viewport of [...IModelApp.viewManager]) {
      if (viewport.iModel === vp.iModel)
        viewport.changeView(await viewport.iModel.views.convertViewStatePropsToViewState(viewport.view.toProps()));
    }

    return true;
  }
}
