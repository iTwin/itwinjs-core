/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Utils
 */

import { BeEvent } from "@itwin/core-bentley";

/** The part of `WeakRef` that `addWeakListener` uses.
 * @internal
 */
export interface WeakListenerTarget<Target extends object> {
  deref(): Target | undefined;
}

// Removes a listener soon after its target is collected, rather than the next time the event happens to be raised.
const collectedTargets = new FinalizationRegistry<() => void>((removeListener) => removeListener());

/** Add to `event` a listener that does not keep `target` alive.
 *
 * An event keeps every object its listeners refer to reachable for as long as the event itself exists. For an object
 * with no end of life at which to remove its listener, that is a leak. This function registers `listener` on behalf
 * of `target` while referring to `target` only weakly: `listener` is called with `target` followed by the event's
 * arguments, and is removed from `event` once `target` has been garbage-collected.
 *
 * @param event The event to listen to.
 * @param target The object on whose behalf `listener` is registered.
 * @param listener Called each time `event` is raised while `target` exists. It must reach `target` only through its
 * first argument: a listener that refers to `target` in any other way - as `this` or as a captured variable - keeps
 * it alive and defeats the purpose.
 * @param makeRef Creates the weak reference to `target`. Strictly for tests, which cannot force garbage collection.
 * @returns A function that removes the listener.
 * @internal
 */
export function addWeakListener<Target extends object, Args extends any[]>(
  event: BeEvent<(...args: Args) => void>,
  target: Target,
  listener: (target: Target, ...args: Args) => void,
  makeRef: (target: Target) => WeakListenerTarget<Target> = (referent) => new WeakRef(referent),
): () => void {
  const ref = makeRef(target);
  const removeFromEvent = event.addListener((...args: Args) => {
    const current = ref.deref();
    if (undefined === current)
      remove();
    else
      listener(current, ...args);
  });

  const remove = () => {
    collectedTargets.unregister(ref);
    removeFromEvent();
  };

  collectedTargets.register(target, removeFromEvent, ref);
  return remove;
}
