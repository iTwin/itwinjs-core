/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { RenderGraphic, RenderMemory } from "@itwin/core-frontend";
import { Range3d } from "@itwin/core-geometry";

/** Identifies a 3D Tiles tileset for a Cesium scene to draw. Each scene loads its own copy, keyed on the identity of this object.
 * @internal
 */
export interface CesiumTilesetSpec {
  /** URL of the tileset.json, including any query parameters required to access it. */
  readonly url: string;
}

/** A placeholder in a viewport's scene for a tileset that Cesium streams and draws itself.
 * @internal
 */
export class CesiumTilesetGraphic extends RenderGraphic {
  public constructor(public readonly spec: CesiumTilesetSpec) {
    super();
  }

  public dispose() { }
  public collectStatistics(_stats: RenderMemory.Statistics) { }
  public unionRange(_range: Range3d) { }
}
