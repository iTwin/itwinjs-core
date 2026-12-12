/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IModelApp } from "../../../IModelApp";
import { Debug } from "../../../internal/render/webgl/Diagnostics";
import { FrameBuffer } from "../../../internal/render/webgl/FrameBuffer";
import { GL } from "../../../internal/render/webgl/GL";
import { RenderBuffer, RenderBufferMultiSample } from "../../../internal/render/webgl/RenderBuffer";
import { System } from "../../../internal/render/webgl/System";
import { TextureHandle } from "../../../internal/render/webgl/Texture";
import { EmptyLocalization } from "@itwin/core-common";

describe("FrameBuffer tests", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  it("resolves the remaining multisample attachments after an individual read", () => {
    if (!IModelApp.hasRenderSystem)
      return;

    const { context: gl, frameBufferStack: stack } = System.instance;
    using first = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgba, GL.Texture.DataType.UnsignedByte)!;
    using second = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgba, GL.Texture.DataType.UnsignedByte)!;
    using ms0 = RenderBufferMultiSample.create(1, 1, gl.RGBA8, 4)!;
    using ms1 = RenderBufferMultiSample.create(1, 1, gl.RGBA8, 4)!;
    const filter = GL.MultiSampling.Filter.Nearest;
    using fb = FrameBuffer.create([first, second], undefined, [ms0, ms1], [filter, filter])!;
    stack.execute(fb, true, true, () => {
      gl.clearBufferfv(gl.COLOR, 0, [1, 0, 0, 1]);
      gl.clearBufferfv(gl.COLOR, 1, [0, 1, 0, 1]);
      fb.markTargetsDirty();
      expect(fb.getColor(0)).toBe(first);
      expect(ms0.isDirty).toBe(false);
      expect(ms1.isDirty).toBe(true);
      fb.blitMsBuffersToTextures(false);
      expect(fb.isBoundMultisampled).toBe(true);
      expect(gl.getError()).toBe(gl.NO_ERROR);
    });
    stack.execute(fb, true, false, () => {
      const bytes = new Uint8Array(4);
      gl.readBuffer(gl.COLOR_ATTACHMENT1);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      expect([...bytes]).toEqual([0, 255, 0, 255]);
    });
    expect(gl.getParameter(gl.FRAMEBUFFER_BINDING)).toBeNull();
  });

  it("should produce and bind a valid framebuffer with single color attachment", () => {
    if (!IModelApp.hasRenderSystem)
      return;

    const texture: TextureHandle | undefined = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgb, GL.Texture.DataType.UnsignedByte);
    expect(texture).toBeDefined();
    if (undefined === texture) {
      return;
    }

    const fb = FrameBuffer.create([texture]);
    expect(fb).toBeDefined();
    if (undefined === fb) {
      return;
    }

    expect(fb.bind()).toBe(true);
    expect(Debug.isValidFrameBuffer).toBe(true);
    fb.unbind();
  });

  it("should produce and bind a valid framebuffer with two color attachments (if available)", () => {
    if (!IModelApp.hasRenderSystem)
      return;

    const texture0: TextureHandle | undefined = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgb, GL.Texture.DataType.UnsignedByte);
    expect(texture0).toBeDefined();
    if (undefined === texture0) {
      return;
    }

    const texture1: TextureHandle | undefined = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgb, GL.Texture.DataType.UnsignedByte);
    expect(texture1).toBeDefined();
    if (undefined === texture1) {
      return;
    }

    const fb = FrameBuffer.create([texture0, texture1]);
    expect(fb).toBeDefined();
    if (undefined === fb) {
      return;
    }

    expect(fb.bind()).toBe(true);
    expect(Debug.isValidFrameBuffer).toBe(true);
    fb.unbind();
  });

  it("should produce and bind a valid framebuffer with two color attachments (if available) and one depth renderbuffer", () => {
    if (!IModelApp.hasRenderSystem)
      return;

    const texture0: TextureHandle | undefined = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgb, GL.Texture.DataType.UnsignedByte);
    expect(texture0).toBeDefined();
    if (undefined === texture0) {
      return;
    }

    const texture1: TextureHandle | undefined = TextureHandle.createForAttachment(1, 1, GL.Texture.Format.Rgb, GL.Texture.DataType.UnsignedByte);
    expect(texture1).toBeDefined();
    if (undefined === texture1) {
      return;
    }

    const depthRB: RenderBuffer | undefined = RenderBuffer.create(1, 1, GL.RenderBuffer.Format.DepthComponent16);
    expect(depthRB).toBeDefined();
    if (undefined === depthRB) {
      return;
    }

    const fb = FrameBuffer.create([texture0, texture1], depthRB);
    expect(fb).toBeDefined();
    if (undefined === fb) {
      return;
    }

    expect(fb.bind()).toBe(true);
    expect(Debug.isValidFrameBuffer).toBe(true);
    fb.unbind();
  });
});
