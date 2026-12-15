/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EmptyLocalization } from "@itwin/core-common";
import { Transform } from "@itwin/core-geometry";
import { IModelApp } from "../../../IModelApp";
import { budgetLevel, configureRenderExperiments } from "../../../internal/render/RenderExperiments";
import { OcclusionTrial } from "../../../internal/render/webgl/OcclusionTrial";
import type { Primitive } from "../../../internal/render/webgl/Primitive";
import type { ShaderProgramExecutor } from "../../../internal/render/webgl/ShaderProgram";
import { openBlankViewport } from "../../openBlankViewport";

describe("DTA rendering experiments", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  it("bounds refinement changes and only restores detail on a settled view with headroom", () => {
    expect(budgetLevel(0, 101, 100, false, false)).toBe(1);
    expect(budgetLevel(1, 200, 100, false, false)).toBe(1);
    expect(budgetLevel(1, 200, 100, true, false)).toBe(2);
    expect(budgetLevel(3, 200, 100, true, true)).toBe(3);
    expect(budgetLevel(2, 50, 100, true, true)).toBe(2);
    expect(budgetLevel(2, 49, 100, false, true)).toBe(2);
    expect(budgetLevel(2, 49, 100, true, false)).toBe(2);
    expect(budgetLevel(2, 49, 100, true, true)).toBe(1);
    expect(budgetLevel(0, 0, 100, true, true)).toBe(0);
  });

  it("restores the original quality after motion and on abort without changing other views", () => {
    using vp = openBlankViewport();
    using other = openBlankViewport();
    const control = vp.target.debugControl!;
    control.devicePixelRatioOverride = 2;
    vp.setTileSizeModifier(1.5);
    const abort = new AbortController();
    vi.useFakeTimers();
    try {
      configureRenderExperiments(vp, { motionLod: true, motionResolution: true }, abort.signal);
      vp.onViewChanged.raiseEvent(vp);
      expect(vp.tileSizeModifier).toBe(1.5);
      vp.scroll({ x: 3, y: 4 });
      expect(vp.tileSizeModifier).toBe(3);
      expect(vp.devicePixelRatio).toBe(1.5);
      expect(configureRenderExperiments(other).active).toBe(false);
      vi.advanceTimersByTime(10);
      vp.onRender.raiseEvent(vp);
      vi.advanceTimersByTime(45);
      vp.onRender.raiseEvent(vp);
      expect(vp.tileSizeModifier).toBe(6);
      expect(vp.devicePixelRatio).toBe(1);
      for (let i = 0; i < 12; i++) {
        vi.advanceTimersByTime(10);
        vp.onRender.raiseEvent(vp);
      }
      expect(vp.tileSizeModifier).toBe(3);
      expect(vp.devicePixelRatio).toBe(1.5);
      vi.advanceTimersByTime(251);
      expect(vp.tileSizeModifier).toBe(1.5);
      expect(vp.devicePixelRatio).toBe(2);
      vp.scroll({ x: 3, y: 4 });
      abort.abort();
      expect(configureRenderExperiments(vp).active).toBe(false);
      expect(vp.tileSizeModifier).toBe(1.5);
      expect(control.devicePixelRatioOverride).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never waits on an unavailable query or reuses occlusion for a changed transform", () => {
    const draw = vi.fn();
    const primitive = { draw } as unknown as Primitive;
    const transform = Transform.createIdentity();
    const exec = { target: { currentTransform: transform } } as unknown as ShaderProgramExecutor;
    const gl = {
      createQuery: () => ({}), beginQuery: vi.fn(), endQuery: vi.fn(), deleteQuery: vi.fn(),
      getQueryParameter: vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(0),
    };
    const counts = { queries: 0, resolved: 0, culled: 0 };
    const trial = new OcclusionTrial(gl as unknown as WebGL2RenderingContext, counts);
    const frame = () => { trial.begin(); trial.draw(primitive, exec); };
    frame();
    frame();
    expect(gl.getQueryParameter).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(2);
    frame();
    expect(counts.culled).toBe(1);
    expect(draw).toHaveBeenCalledTimes(2);
    transform.origin.x = 1;
    frame();
    expect(gl.deleteQuery).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(3);
    trial.reset();
    frame();
    expect(draw).toHaveBeenCalledTimes(4);
    trial.reset();
    expect(gl.deleteQuery).toHaveBeenCalledTimes(2);
  });
});
