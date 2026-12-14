/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BeEvent } from "@itwin/core-bentley";
import { FrameStatsCollector, OnFrameStatsReadyEvent } from "../../internal/render/FrameStatsCollector";
import { IModelApp } from "../../IModelApp";
import { IModelConnection } from "../../IModelConnection";
import { createBlankConnection } from "../createBlankConnection";
import { ScreenViewport } from "../../Viewport";
import { FrameStats } from "../../render/FrameStats";
import { openBlankViewport } from "../openBlankViewport";
import { EmptyLocalization } from "@itwin/core-common";

describe("FrameStats", () => {
  let imodel: IModelConnection;

  beforeAll(async () => {
    await IModelApp.startup({ localization: new EmptyLocalization() });
    imodel = createBlankConnection("frame-stats");
  });

  afterAll(async () => {
    await imodel.close();
    await IModelApp.shutdown();
  });

  function testViewport(width: number, height: number, callback: (vp: ScreenViewport) => void): void {
    using vp = openBlankViewport({ width, height });
    vp.viewFlags = vp.viewFlags.copy({ acsTriad: false, grid: false });

    IModelApp.viewManager.addViewport(vp);

    callback(vp);
  }

  it("accumulates fractional milliseconds across spans and skips timing without listeners", () => {
    const event: OnFrameStatsReadyEvent = new BeEvent();
    const collector = new FrameStatsCollector(event);
    using now = vi.spyOn(performance, "now").mockReturnValueOnce(10).mockReturnValueOnce(10.25).mockReturnValueOnce(11).mockReturnValueOnce(11.5);
    collector.beginFrame();
    collector.beginTime("opaqueTime");
    collector.endTime("opaqueTime");
    collector.endFrame(true);
    expect(now).not.toHaveBeenCalled();
    let elapsed = 0;
    event.addListener((stats) => { elapsed = stats.opaqueTime; });
    collector.beginFrame();
    for (let i = 0; i < 2; ++i) {
      collector.beginTime("opaqueTime");
      collector.endTime("opaqueTime");
    }
    collector.endFrame(true);
    expect(elapsed).toBe(0.75);
  });

  it("should receive frame statistics from render loop when enabled", async () => {
    testViewport(20, 20, (vp) => {
      const numFramesToDraw = 9;
      let numFrameStats = 0;

      vp.onFrameStats.addListener((_frameStats: Readonly<FrameStats>) => {
        numFrameStats++;
      });

      // make sure we receive frame stats for each rendered frame when enabled
      for (let i = 0; i < numFramesToDraw; i++) {
        vp.invalidateScene();
        vp.renderFrame();
      }
      expect(numFrameStats).toEqual(numFramesToDraw);

      // make sure we do not receive frame stats for any rendered frames when disabled
      vp.onFrameStats.clear();
      numFrameStats = 0;
      for (let i = 0; i < numFramesToDraw; i++) {
        vp.invalidateScene();
        vp.renderFrame();
      }
      expect(numFrameStats).toEqual(0);
    });
  });
});
