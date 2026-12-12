/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { Id64String } from "@itwin/core-bentley";
import { ModelClipGroups } from "@itwin/core-common";
import { IModelApp } from "../IModelApp";
import { RenderClipVolume } from "../render/RenderClipVolume";

/** Build a lookup for the lifetime of one view's clip groups.
 * @internal
 */
export function createModelClipLookup(groups: ModelClipGroups): (id: Id64String) => RenderClipVolume | undefined {
  if (!groups.groups.length)
    return noClip;

  let count = 0;
  const clips = groups.groups.map((group) => {
    count += group.models?.length ?? 0;
    return group.clip ? IModelApp.renderSystem.createClipVolume(group.clip) : undefined;
  });

  if (count <= 32)
    return (id) => clips[groups.findGroupIndex(id)];

  // Store indexes, not volumes: an explicit exemption must win over a later clip.
  const indexes = new Map<Id64String, number>();
  let fallback = -1;
  for (const [index, group] of groups.groups.entries()) {
    if (!group.models) {
      fallback = index;
      break;
    }

    for (const id of group.models)
      if (!indexes.has(id))
        indexes.set(id, index);
  }

  return (id) => clips[indexes.get(id) ?? fallback];
}

function noClip() { return undefined; }
