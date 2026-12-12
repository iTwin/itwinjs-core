/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module WebGL
 */

import { assert } from "@itwin/core-bentley";
import { Matrix3d, Matrix4d, Point3d, Transform, Vector3d } from "@itwin/core-geometry";

/** @internal */
export class Matrix3 {
  public readonly data: Float32Array = new Float32Array(3 * 3);

  public constructor() { }

  public copyFrom(src: Matrix3): void {
    for (let i = 0; i < this.data.length; i++) {
      this.data[i] = src.data[i];
    }
  }
  public clone(out?: Matrix3): Matrix3 {
    const mat = undefined !== out ? out : new Matrix3();
    mat.copyFrom(this);
    return mat;
  }

  public setValues(m00: number, m01: number, m02: number, m10: number, m11: number, m12: number, m20: number, m21: number, m22: number) {
    this.m00 = m00;
    this.m01 = m01;
    this.m02 = m02;
    this.m10 = m10;
    this.m11 = m11;
    this.m12 = m12;
    this.m20 = m20;
    this.m21 = m21;
    this.m22 = m22;
  }
  public static fromValues(m00: number, m01: number, m02: number, m10: number, m11: number, m12: number, m20: number, m21: number, m22: number, out?: Matrix3) {
    const mat = undefined !== out ? out : new Matrix3();
    mat.setValues(m00, m01, m02, m10, m11, m12, m20, m21, m22);
    return mat;
  }

  public initFromMatrix3d(rot: Matrix3d): void {
    this.setValues(
      rot.at(0, 0), rot.at(0, 1), rot.at(0, 2),
      rot.at(1, 0), rot.at(1, 1), rot.at(1, 2),
      rot.at(2, 0), rot.at(2, 1), rot.at(2, 2));
  }
  public static fromMatrix3d(rot: Matrix3d, out?: Matrix3): Matrix3 {
    const mat = undefined !== out ? out : new Matrix3();
    mat.initFromMatrix3d(rot);
    return mat;
  }
  public toMatrix3d(): Matrix3d {
    const data = this.data;
    return Matrix3d.createRowValues(data[0], data[3], data[6], data[1], data[4], data[7], data[2], data[5], data[8]);
  }

  public swap(firstIndex: number, secondIndex: number) {
    assert(firstIndex < this.data.length);
    assert(secondIndex < this.data.length);
    assert(secondIndex !== firstIndex);
    const tmp = this.data[firstIndex];
    this.data[firstIndex] = this.data[secondIndex];
    this.data[secondIndex] = tmp;
  }

  public transpose(): void {
    this.swap(1, 3);
    this.swap(5, 7);
    this.swap(2, 6);
  }
  public static fromTranspose(src: Matrix3, out?: Matrix3) {
    const mat = src.clone(out);
    mat.transpose();
    return mat;
  }

  public get(index: number) {
    assert(index < this.data.length);
    return this.data[index];
  }

  public set(index: number, value: number) {
    assert(index < this.data.length);
    this.data[index] = value;
  }

  public at(row: number, col: number) { return this.get(col * 3 + row); }
  public setAt(row: number, col: number, value: number) { this.set(col * 3 + row, value); }

  public get m00() { return this.at(0, 0); }
  public set m00(value: number) { this.setAt(0, 0, value); }
  public get m01() { return this.at(0, 1); }
  public set m01(value: number) { this.setAt(0, 1, value); }
  public get m02() { return this.at(0, 2); }
  public set m02(value: number) { this.setAt(0, 2, value); }
  public get m10() { return this.at(1, 0); }
  public set m10(value: number) { this.setAt(1, 0, value); }
  public get m11() { return this.at(1, 1); }
  public set m11(value: number) { this.setAt(1, 1, value); }
  public get m12() { return this.at(1, 2); }
  public set m12(value: number) { this.setAt(1, 2, value); }
  public get m20() { return this.at(2, 0); }
  public set m20(value: number) { this.setAt(2, 0, value); }
  public get m21() { return this.at(2, 1); }
  public set m21(value: number) { this.setAt(2, 1, value); }
  public get m22() { return this.at(2, 2); }
  public set m22(value: number) { this.setAt(2, 2, value); }
}

/** @internal */
export class Matrix4 {
  public readonly data: Float32Array = new Float32Array(4 * 4);

  public constructor() { }

  public copyFrom(src: Matrix4): void {
    for (let i = 0; i < this.data.length; i++) {
      this.data[i] = src.data[i];
    }
  }
  public clone(out?: Matrix4): Matrix4 {
    const mat = undefined !== out ? out : new Matrix4();
    mat.copyFrom(this);
    return mat;
  }

  public initIdentity(): void {
    this.setValues(
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1);
  }
  public static fromIdentity(out?: Matrix4): Matrix4 {
    const mat = undefined !== out ? out : new Matrix4();
    mat.initIdentity();
    return mat;
  }

  public setValues(m00: number, m01: number, m02: number, m03: number, m10: number, m11: number, m12: number, m13: number, m20: number, m21: number, m22: number, m23: number, m30: number, m31: number, m32: number, m33: number) {
    // WebGL expects column-major storage for these row-major arguments.
    const data = this.data;
    data[0] = m00;
    data[1] = m10;
    data[2] = m20;
    data[3] = m30;
    data[4] = m01;
    data[5] = m11;
    data[6] = m21;
    data[7] = m31;
    data[8] = m02;
    data[9] = m12;
    data[10] = m22;
    data[11] = m32;
    data[12] = m03;
    data[13] = m13;
    data[14] = m23;
    data[15] = m33;
  }

  public static fromValues(m00: number, m01: number, m02: number, m03: number, m10: number, m11: number, m12: number, m13: number, m20: number, m21: number, m22: number, m23: number, m30: number, m31: number, m32: number, m33: number, out?: Matrix4): Matrix4 {
    const mat = undefined !== out ? out : new Matrix4();
    mat.setValues(m00, m01, m02, m03, m10, m11, m12, m13, m20, m21, m22, m23, m30, m31, m32, m33);
    return mat;
  }

  public getRotation(out?: Matrix3): Matrix3 {
    const rot = undefined !== out ? out : new Matrix3();
    const data = this.data;
    rot.setValues(
      data[0], data[4], data[8],
      data[1], data[5], data[9],
      data[2], data[6], data[10]);
    return rot;
  }

  public initFromTransform(transform: Transform): void {
    const mat = transform.matrix;
    const org = transform.origin;
    this.setValues(
      mat.at(0, 0), mat.at(0, 1), mat.at(0, 2), org.x,
      mat.at(1, 0), mat.at(1, 1), mat.at(1, 2), org.y,
      mat.at(2, 0), mat.at(2, 1), mat.at(2, 2), org.z,
      0, 0, 0, 1);
  }
  public static fromTransform(transform: Transform, out?: Matrix4): Matrix4 {
    const mat = undefined !== out ? out : new Matrix4();
    mat.initFromTransform(transform);
    return mat;
  }
  public toTransform(): Transform {
    const data = this.data;
    assert(0.0 === data[3] && 0.0 === data[7] && 0.0 === data[11] && 1.0 === data[15]);
    const origin = new Point3d(data[12], data[13], data[14]);
    const rotMat = Matrix3d.createIdentity();
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++)
        rotMat.setAt(i, j, data[i + j * 4]);

    return Transform.createRefs(origin, rotMat);
  }

  public initFromMatrix4d(mat: Matrix4d): void {
    this.setValues(
      mat.atIJ(0, 0), mat.atIJ(0, 1), mat.atIJ(0, 2), mat.atIJ(0, 3),
      mat.atIJ(1, 0), mat.atIJ(1, 1), mat.atIJ(1, 2), mat.atIJ(1, 3),
      mat.atIJ(2, 0), mat.atIJ(2, 1), mat.atIJ(2, 2), mat.atIJ(2, 3),
      mat.atIJ(3, 0), mat.atIJ(3, 1), mat.atIJ(3, 2), mat.atIJ(3, 3));
  }
  public static fromMatrix4d(mat: Matrix4d, out?: Matrix4): Matrix4 {
    const result = undefined !== out ? out : new Matrix4();
    result.initFromMatrix4d(mat);
    return result;
  }
  public toMatrix4d(result?: Matrix4d): Matrix4d {
    const data = this.data;
    return Matrix4d.createRowValues(data[0], data[4], data[8], data[12],
      data[1], data[5], data[9], data[13],
      data[2], data[6], data[10], data[14],
      data[3], data[7], data[11], data[15],
      result);
  }

  public ortho(l: number, r: number, b: number, t: number, n: number, f: number): void {
    this.setValues(
      2 / (r - l), 0, 0, -(r + l) / (r - l),
      0, 2 / (t - b), 0, -(t + b) / (t - b),
      0, 0, -2 / (f - n), -(f + n) / (f - n),
      0, 0, 0, 1);
  }
  public static fromOrtho(l: number, r: number, b: number, t: number, n: number, f: number, out?: Matrix4): Matrix4 {
    const mat = undefined !== out ? out : new Matrix4();
    mat.ortho(l, r, b, t, n, f);
    return mat;
  }

  public invert(): boolean {
    const d = this.data;
    const d0 = d[0];
    const d1 = d[1];
    const d2 = d[2];
    const d3 = d[3];

    this.setValues(
      d[5] * d[10] * d[15] - d[5] * d[11] * d[14] - d[9] * d[6] * d[15] + d[9] * d[7] * d[14] + d[13] * d[6] * d[11] - d[13] * d[7] * d[10],
      -d[4] * d[10] * d[15] + d[4] * d[11] * d[14] + d[8] * d[6] * d[15] - d[8] * d[7] * d[14] - d[12] * d[6] * d[11] + d[12] * d[7] * d[10],
      d[4] * d[9] * d[15] - d[4] * d[11] * d[13] - d[8] * d[5] * d[15] + d[8] * d[7] * d[13] + d[12] * d[5] * d[11] - d[12] * d[7] * d[9],
      -d[4] * d[9] * d[14] + d[4] * d[10] * d[13] + d[8] * d[5] * d[14] - d[8] * d[6] * d[13] - d[12] * d[5] * d[10] + d[12] * d[6] * d[9],
      -d[1] * d[10] * d[15] + d[1] * d[11] * d[14] + d[9] * d[2] * d[15] - d[9] * d[3] * d[14] - d[13] * d[2] * d[11] + d[13] * d[3] * d[10],
      d[0] * d[10] * d[15] - d[0] * d[11] * d[14] - d[8] * d[2] * d[15] + d[8] * d[3] * d[14] + d[12] * d[2] * d[11] - d[12] * d[3] * d[10],
      -d[0] * d[9] * d[15] + d[0] * d[11] * d[13] + d[8] * d[1] * d[15] - d[8] * d[3] * d[13] - d[12] * d[1] * d[11] + d[12] * d[3] * d[9],
      d[0] * d[9] * d[14] - d[0] * d[10] * d[13] - d[8] * d[1] * d[14] + d[8] * d[2] * d[13] + d[12] * d[1] * d[10] - d[12] * d[2] * d[9],
      d[1] * d[6] * d[15] - d[1] * d[7] * d[14] - d[5] * d[2] * d[15] + d[5] * d[3] * d[14] + d[13] * d[2] * d[7] - d[13] * d[3] * d[6],
      -d[0] * d[6] * d[15] + d[0] * d[7] * d[14] + d[4] * d[2] * d[15] - d[4] * d[3] * d[14] - d[12] * d[2] * d[7] + d[12] * d[3] * d[6],
      d[0] * d[5] * d[15] - d[0] * d[7] * d[13] - d[4] * d[1] * d[15] + d[4] * d[3] * d[13] + d[12] * d[1] * d[7] - d[12] * d[3] * d[5],
      -d[0] * d[5] * d[14] + d[0] * d[6] * d[13] + d[4] * d[1] * d[14] - d[4] * d[2] * d[13] - d[12] * d[1] * d[6] + d[12] * d[2] * d[5],
      -d[1] * d[6] * d[11] + d[1] * d[7] * d[10] + d[5] * d[2] * d[11] - d[5] * d[3] * d[10] - d[9] * d[2] * d[7] + d[9] * d[3] * d[6],
      d[0] * d[6] * d[11] - d[0] * d[7] * d[10] - d[4] * d[2] * d[11] + d[4] * d[3] * d[10] + d[8] * d[2] * d[7] - d[8] * d[3] * d[6],
      -d[0] * d[5] * d[11] + d[0] * d[7] * d[9] + d[4] * d[1] * d[11] - d[4] * d[3] * d[9] - d[8] * d[1] * d[7] + d[8] * d[3] * d[5],
      d[0] * d[5] * d[10] - d[0] * d[6] * d[9] - d[4] * d[1] * d[10] + d[4] * d[2] * d[9] + d[8] * d[1] * d[6] - d[8] * d[2] * d[5]);

    const determinant = d0 * d[0] + d1 * d[4] + d2 * d[8] + d3 * d[12];
    if (0 === determinant) {
      this.initIdentity();
      return false;
    }

    this.multiplyByScalar(1 / determinant);
    return true;
  }

  public multiplyByScalar(scalar: number): void {
    for (let i = 0; i < this.data.length; i++) {
      this.data[i] *= scalar;
    }
  }
}

// missing Vector3d functions

/** @internal */
export function fromNormalizedCrossProduct(vec0: Vector3d, vec1: Vector3d): Vector3d | undefined {
  return vec0.unitCrossProduct(vec1);
}

/** @internal */
export function normalizedDifference(target: Point3d, origin: Point3d): Vector3d | undefined {
  return Vector3d.createStartEnd(origin, target).normalize();
}
