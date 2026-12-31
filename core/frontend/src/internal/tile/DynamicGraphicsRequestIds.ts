/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import type { TileRequest } from "../../tile/TileRequest";

/** A replacement tile or retry can share a content ID, but never a native request ID.
 * @internal
 */
export const dynamicGraphicsRequestIds = new WeakMap<TileRequest, string>();
let sequence = 0;

/** @internal */
export function nextDynamicGraphicsRequestId(request: TileRequest | undefined): string {
  if (sequence >= Number.MAX_SAFE_INTEGER)
    sequence = 0;

  const id = (++sequence).toString(16);
  if (request)
    dynamicGraphicsRequestIds.set(request, id);

  return id;
}
