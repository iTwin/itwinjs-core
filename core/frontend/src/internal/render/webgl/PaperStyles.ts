/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { dispose } from "@itwin/core-bentley";
import { maxPaperStyles, texelsPerPaperStyle } from "../../../common/internal/render/OvrFlags";
import { WebGLDisposable } from "./Disposable";
import { GL } from "./GL";
import { TextureUnit } from "./RenderFlags";
import { Texture2DHandle, TextureHandle } from "./Texture";
import { UniformHandle } from "./UniformHandle";

const floatsPerEntry = texelsPerPaperStyle * 4;

/** A per-batch table of paper line styles, referenced by index from features with [[OvrFlags.PaperStyle]].
 * Each entry occupies one row of a float texture; see [[texelsPerPaperStyle]] for the layout.
 * Currently only the paper width and fallback weight are populated; the remaining fields are reserved for dash/gap and image patterns.
 * @internal
 */
export class PaperStyleTable implements WebGLDisposable {
  private _entries: number[] = [];
  private readonly _indices = new Map<string, number>();
  private _texture?: Texture2DHandle;

  public get count(): number { return this._entries.length / floatsPerEntry; }

  /** For tests. */
  public get entries(): readonly number[] { return this._entries; }

  public get bytesUsed(): number { return this._texture?.bytesUsed ?? 0; }

  public get isDisposed(): boolean { return undefined === this._texture; }

  public [Symbol.dispose](): void {
    this._texture = dispose(this._texture);
  }

  /** Remove all entries in preparation for rebuilding the table. Call [[upload]] afterward. */
  public reset(): void {
    this._entries.length = 0;
    this._indices.clear();
  }

  /** Returns the index of the entry for the specified style, adding it if not already present.
   * If the table is full, returns the index of the entry with the same fallback weight and the closest paper width.
   * @param fallbackWeight The pixel weight to use in views without a paper scale, or zero to use the geometry's weight.
   */
  public add(paperWidth: number, fallbackWeight: number): number {
    paperWidth = Math.fround(paperWidth);
    const key = `${paperWidth}:${fallbackWeight}`;
    const existing = this._indices.get(key);
    if (undefined !== existing)
      return existing;

    if (this.count >= maxPaperStyles)
      return this.findClosest(paperWidth, fallbackWeight);

    const index = this.count;
    this._entries.push(paperWidth, fallbackWeight, 0, 0);
    for (let i = 4; i < floatsPerEntry; i++)
      this._entries.push(0);

    this._indices.set(key, index);
    return index;
  }

  /** Update the texture to match the entries. */
  public upload(): void {
    const height = this.count;
    if (0 === height) {
      this._texture = dispose(this._texture);
      return;
    }

    const data = new Float32Array(this._entries);
    if (this._texture && this._texture.height === height && this._texture.replaceTextureData(data))
      return;

    this._texture = dispose(this._texture);
    this._texture = TextureHandle.createForData(texelsPerPaperStyle, height, data, false, GL.Texture.WrapMode.ClampToEdge);
  }

  public bindSampler(uniform: UniformHandle): void {
    if (this._texture)
      this._texture.bindSampler(uniform, TextureUnit.PaperStyles);
    else
      PaperStyleTable.bindEmptySampler(uniform);
  }

  /** Point the sampler at the paper styles texture unit without binding a texture. The shader never samples the table unless a feature references it.
   * The sampler must not be left at its default unit (zero), where it could refer to a texture attached to the current framebuffer.
   */
  public static bindEmptySampler(uniform: UniformHandle): void {
    uniform.setUniform1i(TextureUnit.PaperStyles - TextureUnit.Zero);
  }

  private findClosest(paperWidth: number, fallbackWeight: number): number {
    let closest = 0;
    let closestDelta = Number.MAX_VALUE;
    for (let i = 0; i < this.count; i++) {
      const offset = i * floatsPerEntry;
      if (this._entries[offset + 1] !== fallbackWeight)
        continue;

      const delta = Math.abs((this._entries[offset] ?? 0) - paperWidth);
      if (delta < closestDelta) {
        closest = i;
        closestDelta = delta;
      }
    }

    return closest;
  }
}
