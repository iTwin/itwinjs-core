/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { RenderMemory } from "../../render/RenderMemory";

/** Tile budgets are computed once, before a view may enable edges. Reserve the eventual
 * upload size here without reporting deferred allocations as resident GPU textures.
 * @internal
 */
export class TileContentStatistics extends RenderMemory.Statistics {
  public addDeferredEdgeTable(bytes: number): void {
    this.addEdgeTable(bytes);
  }
}
