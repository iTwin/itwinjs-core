/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module SelectionSet
 */

import { SelectionTool } from "./SelectTool";

/** Tool for picking elements in a view's primary and linked iModels.
 * @beta
 * @deprecated Set [[ToolSettings.selectionToolAllowExternalIModels]] and use [[SelectionTool]] instead.
 */
export class MultiIModelSelectionTool extends SelectionTool {
  public static override toolId = "MultiIModelSelect";

  protected override get allowExternalIModels(): boolean { return true; }

  public static override async startTool(): Promise<boolean> { return new MultiIModelSelectionTool().run(); } // eslint-disable-line @typescript-eslint/no-deprecated
}
