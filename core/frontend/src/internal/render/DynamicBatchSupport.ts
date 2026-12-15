/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import type { RenderFeatureTable } from "@itwin/core-common";
import type { Range3d } from "@itwin/core-geometry";
import type { ImdlModel } from "../../common/imdl/ImdlModel";
import type { BatchOptions } from "../../common/render/BatchOptions";
import type { RenderGraphic } from "../../render/RenderGraphic";
import type { RenderSystem } from "../../render/RenderSystem";

/** Minimum number of compatible dynamic graphics required before sharing a dynamic batch.
 * @internal
 */
export const dynamicBatchSize = 2;

/** Optional support for sharing dynamic graphics without depending on WebGL in the tile reader.
 * @internal
 */
export const dynamicBatchSupport = new WeakMap<RenderSystem, {
  createFromDocument?(document: ImdlModel.Document, features: RenderFeatureTable, range: Range3d, options: BatchOptions | undefined, system: RenderSystem): RenderGraphic | undefined;
  wrap(graphic: RenderGraphic, document: ImdlModel.Document, system: RenderSystem): RenderGraphic;
  group(entries: RenderGraphic[], start: number, complete: boolean): void;
  beginUpdate(graphic: RenderGraphic): void;
}>();
