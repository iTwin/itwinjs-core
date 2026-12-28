/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { describe, expect, it } from "vitest";
import { BeEvent } from "@itwin/core-bentley";
import { addWeakListener } from "../internal/WeakListener";

describe("addWeakListener", () => {
  class Target {
    public readonly received: string[] = [];
  }

  const record = (target: Target, value: string) => { target.received.push(value); };

  /** Stands in for a `WeakRef` whose target a test can declare collected, since tests cannot force garbage collection. */
  function makeCollectibleRef() {
    let referent: Target | undefined;
    return {
      makeRef: (target: Target) => {
        referent = target;
        return { deref: () => referent };
      },
      collect: () => { referent = undefined; },
    };
  }

  it("calls the listener with the target and the event's arguments", () => {
    const event = new BeEvent<(value: string) => void>();
    const target = new Target();
    addWeakListener(event, target, record);

    event.raiseEvent("a");
    event.raiseEvent("b");

    expect(target.received).toEqual(["a", "b"]);
  });

  it("removes the listener once the target has been collected", () => {
    const event = new BeEvent<(value: string) => void>();
    const target = new Target();
    const ref = makeCollectibleRef();
    let numCalls = 0;
    addWeakListener(event, target, () => { ++numCalls; }, ref.makeRef);

    event.raiseEvent("a");
    expect(numCalls).toBe(1);
    expect(event.numberOfListeners).toBe(1);

    ref.collect();
    event.raiseEvent("b");

    expect(numCalls).toBe(1);
    expect(event.numberOfListeners).toBe(0);
  });

  it("leaves other listeners in place when it removes itself while the event is being raised", () => {
    const event = new BeEvent<(value: string) => void>();
    const ref = makeCollectibleRef();
    const before: string[] = [];
    const after: string[] = [];
    event.addListener((value) => before.push(value));
    addWeakListener(event, new Target(), record, ref.makeRef);
    event.addListener((value) => after.push(value));

    ref.collect();
    event.raiseEvent("a");
    event.raiseEvent("b");

    expect(before).toEqual(["a", "b"]);
    expect(after).toEqual(["a", "b"]);
    expect(event.numberOfListeners).toBe(2);
  });

  it("stops calling the listener when the returned function is called", () => {
    const event = new BeEvent<(value: string) => void>();
    const target = new Target();
    const remove = addWeakListener(event, target, record);

    event.raiseEvent("a");
    remove();
    event.raiseEvent("b");

    expect(target.received).toEqual(["a"]);
    expect(event.numberOfListeners).toBe(0);
  });
});
