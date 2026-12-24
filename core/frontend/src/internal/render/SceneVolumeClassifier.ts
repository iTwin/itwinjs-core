/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { Id64String } from "@itwin/core-bentley";
import { ActiveSpatialClassifier } from "../../SpatialClassifiersState";
import type { IModelDisplayReference } from "../../IModelDisplayReference";
import type { RenderGraphic } from "../../render/RenderGraphic";

/** Describes the spatial classification applied to a [[Scene]]. */
export interface SceneVolumeClassifier {
  classifier: ActiveSpatialClassifier;
  modelId: Id64String;
  /** The reference from which the classified model originates. Model Ids are only unique within a single iModel, so the
   * reference is required to identify the classified geometry when linked iModels are displayed.
   */
  iModelRef: IModelDisplayReference;
  /** The classifier's graphics in the scene's foreground. Only one volume classifier can be active, so these graphics
   * must be omitted from the scene if another classifier takes precedence - otherwise they would classify its reality model.
   */
  readonly graphics: RenderGraphic[];
}

