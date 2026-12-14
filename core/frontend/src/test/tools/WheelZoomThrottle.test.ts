/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EmptyLocalization } from "@itwin/core-common";
import { Point3d } from "@itwin/core-geometry";
import { IModelApp } from "../../IModelApp";
import { BeWheelEvent, CoordSource } from "../../tools/Tool";
import { testBlankViewportAsync } from "../openBlankViewport";

describe("Wheel zoom bump readPixels throttling", () => {
  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
  });

  afterAll(async () => {
    await IModelApp.shutdown();
  });

  it("throttles pickNearestVisibleGeometry during rapid wall-bump wheel bursts and re-picks after 120ms", async () => {
    await testBlankViewportAsync(async (vp) => {
      vp.turnCameraOn();
      expect(vp.view.is3d()).toBe(true);
      if (!vp.view.is3d())
        return;
      const eye = vp.view.getEyePoint();
      const zDir = vp.view.getZVector();
      // Place picked surface right in front of the eye so offset.magnitude() < bumpDist.
      const closeTarget = eye.plusScaled(zDir, -0.05);
      const pickSpy = vi.spyOn(vp, "pickNearestVisibleGeometry").mockReturnValue(closeTarget.clone());

      let fakeNow = 10_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
      try {
        const makeWheel = () => new BeWheelEvent({
          wheelDelta: 120,
          viewport: vp,
          point: closeTarget.clone(),
          rawPoint: closeTarget.clone(),
          viewPoint: Point3d.create(100, 100, 0),
          coordsFrom: CoordSource.User,
          time: fakeNow,
        });

        // Burst of 6 rapid wheel ticks spaced 16ms apart (total 80ms < 120ms).
        for (let i = 0; i < 6; ++i) {
          await IModelApp.toolAdmin.processWheelEvent(makeWheel(), false);
          fakeNow += 16;
        }
        // First tick picks + bumps (clears lastWheelEvent), second tick picks once, ticks 3..6 reuse bumped target.
        expect(pickSpy.mock.calls.length).toBeLessThanOrEqual(2);

        // After >= 120ms pause, next bump clears lastWheelEvent so the following tick re-picks on the other side.
        const beforePause = pickSpy.mock.calls.length;
        fakeNow += 200;
        await IModelApp.toolAdmin.processWheelEvent(makeWheel(), false);
        fakeNow += 16;
        await IModelApp.toolAdmin.processWheelEvent(makeWheel(), false);
        expect(pickSpy.mock.calls.length).toBeGreaterThan(beforePause);
      } finally {
        nowSpy.mockRestore();
        pickSpy.mockRestore();
      }
    });
  });
});
