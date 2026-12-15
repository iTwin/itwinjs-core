/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import type { Transform } from "@itwin/core-geometry";
import type { Primitive } from "./Primitive";
import type { ShaderProgramExecutor } from "./ShaderProgram";

interface Sample {
  primitive: Primitive;
  transform: Transform;
  query: WebGLQuery;
  hidden?: boolean;
}

/** Experimental temporal occlusion for static opaque redraws. Never wait for query results.
 * Entries are ordered by draw, not just by primitive: a shared mesh can be drawn in multiple places.
 * @internal
 */
export class OcclusionTrial {
  private readonly _samples: Sample[] = [];
  private _index = 0;
  private _frame = 0;

  public constructor(private readonly _gl: WebGL2RenderingContext, private readonly _counts: { queries: number, resolved: number, culled: number }) { }

  public begin(): void {
    this._index = 0;
    if (++this._frame > 8)
      this.reset();
  }

  public reset(): void {
    for (const sample of this._samples)
      this._gl.deleteQuery(sample.query);
    this._samples.length = this._index = this._frame = 0;
  }

  public draw(primitive: Primitive, exec: ShaderProgramExecutor): void {
    const gl = this._gl;
    const transform = exec.target.currentTransform;
    const index = this._index++;
    const sample = this._samples[index];
    if (sample) {
      if (sample.primitive !== primitive || !sample.transform.origin.isExactEqual(transform.origin) || !sample.transform.matrix.isExactEqual(transform.matrix)) {
        this.reset();
      } else {
        if (undefined === sample.hidden && gl.getQueryParameter(sample.query, gl.QUERY_RESULT_AVAILABLE)) {
          const result: unknown = gl.getQueryParameter(sample.query, gl.QUERY_RESULT);
          sample.hidden = result === false || result === 0;
          ++this._counts.resolved;
        }
        if (sample.hidden) {
          ++this._counts.culled;
          return;
        }
      }
    } else if (index === this._samples.length && index < 128) {
      const query = gl.createQuery();
      if (query) {
        this._samples.push({ primitive, transform: transform.clone(), query });
        ++this._counts.queries;
        gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, query);
        try {
          primitive.draw(exec);
        } finally {
          gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
        }
        return;
      }
    }
    primitive.draw(exec);
  }
}
