/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import type { HiliteSet } from "../SelectionSet";

/** A provider can change hilites synchronously before the viewport invalidates the render target.
 * @internal
 */
export const hiliteVersions = new WeakMap<HiliteSet, number>();
