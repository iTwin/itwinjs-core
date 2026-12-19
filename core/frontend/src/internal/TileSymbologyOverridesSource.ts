/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import type { IModelDisplayReference } from "../IModelDisplayReference";
import type { SceneContext } from "../ViewContext";
import { isForeignIModelDisplayReference } from "./ForeignIModelRef";

/** The reference whose symbology overrides the renderer applies to a tile tree's graphics, or undefined to inherit the overrides of
 * the enclosing branch. This is the only place that decides which graphics inherit; the renderer applies whatever reference it is given.
 * - The viewport producing the scene supplies its own primary's overrides to its target - or, for a section attachment, to the branch
 *   enclosing the attachment's scene.
 * - Graphics from an unlinked (foreign) iModel are styled by the viewport.
 * @internal
 */
export function getTileSymbologyOverridesSource(ref: IModelDisplayReference, context: SceneContext): IModelDisplayReference | undefined {
  // Foreign references currently never get here - they have no tile tree references of their own. This keeps the rule in one place
  // should that change.
  return ref === context.viewport.primaryIModelRef || isForeignIModelDisplayReference(ref) ? undefined : ref;
}
