/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import type { RenderTarget } from "../../../render/RenderTarget";
import type { Pixel } from "../../../render/Pixel";
import type { ViewRect } from "../../../common/ViewRect";
import type { ScreenViewport } from "../../../Viewport";

// Only the synchronous submission is associated with the target. Subsequent picks must not
// see the unfinished CPU arrays or reuse the staging buffers of an earlier read.
const submissions = new WeakMap<RenderTarget, PixelTransfer>();

/** @internal */
export function pixelTransfer(target: RenderTarget) { return submissions.get(target); }

class PixelTransfer {
  private readonly _reads: Array<{ buffer: WebGLBuffer, bytes: Uint8Array }> = [];
  private _gl?: WebGL2RenderingContext;

  public submit(gl: WebGL2RenderingContext, x: number, y: number, width: number, height: number, bytes: Uint8Array): void {
    const buffer = gl.createBuffer();
    if (!buffer)
      throw new Error("Unable to allocate pick readback buffer");
    this._gl = gl;
    this._reads.push({ buffer, bytes });
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    try {
      gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes.byteLength, gl.STREAM_READ);
      gl.readPixels(x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
  }

  public async finish(signal?: AbortSignal): Promise<boolean> {
    const gl = this._gl;
    if (!gl)
      return true;
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence)
      return false;

    try {
      gl.flush();
      const end = performance.now() + 5000;
      while (!signal?.aborted && !gl.isContextLost() && performance.now() < end) {
        const status = gl.clientWaitSync(fence, 0, 0);
        if (status === gl.WAIT_FAILED)
          return false;
        if (status !== gl.TIMEOUT_EXPIRED) {
          for (const { buffer, bytes } of this._reads) {
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
            try {
              gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes);
            } finally {
              gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            }
          }
          return true;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 4));
      }
      return false;
    } finally {
      gl.deleteSync(fence);
    }
  }

  public [Symbol.dispose](): void {
    for (const { buffer } of this._reads)
      this._gl?.deleteBuffer(buffer);
  }
}

/** DTA prototype. Returns a detached snapshot of the submitted frame, not a live hover result.
 * @internal
 */
export async function readPixelsAsync(vp: ScreenViewport, rect: ViewRect, selector: Pixel.Selector, excludeNonLocatable: boolean, signal?: AbortSignal): Promise<Pixel.Buffer | undefined> {
  if (vp.isDisposed || signal?.aborted)
    return undefined;

  const target = vp.target;
  if (submissions.has(target))
    throw new Error("Nested asynchronous pick submission");
  using transfer = new PixelTransfer();
  let result: Pixel.Buffer | undefined;
  submissions.set(target, transfer);
  try {
    vp.readPixels(rect, selector, (buffer) => { result = buffer; }, excludeNonLocatable);
  } finally {
    submissions.delete(target);
  }
  const complete = await transfer.finish(signal);
  return complete && !vp.isDisposed && !signal?.aborted ? result : undefined;
}
