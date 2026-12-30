/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { RpcMarshaling, RpcSerializedValue } from "../rpc/core/RpcMarshaling";
import type { RpcProtocol } from "../rpc/core/RpcProtocol";

describe("RpcMarshaling.deserialize", () => {
  it("should deserialize valid JSON", () => {
    const a = RpcMarshaling.deserialize(undefined, RpcSerializedValue.create(`{ "foo": "bar" }`));
    expect(a).to.eql({ foo: "bar" });

    const b = RpcMarshaling.deserialize(undefined, RpcSerializedValue.create(`[ "foo", "bar" ]`));
    expect(b).to.eql(["foo", "bar"]);

    const c = RpcMarshaling.deserialize(undefined, RpcSerializedValue.create(`"foobar"`));
    expect(c).to.eql("foobar");
  });

  it("should deserialize empty string as undefined", () => {
    const deserialized = RpcMarshaling.deserialize(undefined, RpcSerializedValue.create(""));
    expect(deserialized).to.be.undefined;
  });

  it("should throw for invalid JSON", () => {
    const val = RpcSerializedValue.create("This is not JSON!");
    expect(() => RpcMarshaling.deserialize(undefined, val)).to.throw(`Invalid JSON: "This is not JSON!"`);
  });

  it("should throw for JSON missing binary", () => {
    const val = RpcSerializedValue.create(`{ "isBinary": true, "index": 1 }`, []);
    expect(() => RpcMarshaling.deserialize(undefined, val)).to.throw("Cannot unmarshal missing binary value.");
  });

  it("recognizes escaped binary marker keys even without attachments", () => {
    const val = RpcSerializedValue.create(String.raw`[{"isBinar\u0079":true,"index":0}]`);
    expect(() => RpcMarshaling.deserialize(undefined, val)).to.throw("Cannot unmarshal missing binary value.");
  });

  it("keeps chunk offsets and thresholds local to a nested serialization", () => {
    const protocol = { transferChunkThreshold: 2 } as RpcProtocol;
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6]).subarray(1, 6);
    const nested = { toJSON: () => RpcMarshaling.serialize(undefined, bytes).data.length };
    const val = RpcMarshaling.serialize(protocol, [bytes, nested, bytes]);
    expect(val.data.map((part) => part.length)).toEqual([2, 2, 1, 2, 2, 1]);
    expect(RpcMarshaling.deserialize(undefined, val)).toEqual([bytes, 1, bytes]);
  });

  it("reuses owned full-buffer Uint8Array once without copying, and copies subviews or unowned buffers", () => {
    const marker = JSON.stringify({ isBinary: true, index: 0, size: 4, chunks: 1 });

    // Unowned (default, e.g. DirectRpcProtocol): must copy.
    const unownedSrc = new Uint8Array([1, 2, 3, 4]);
    const unownedVal = RpcSerializedValue.create(marker, [unownedSrc]);
    const unownedOut = RpcMarshaling.deserialize(undefined, unownedVal) as Uint8Array;
    expect(unownedOut).not.toBe(unownedSrc);
    expect(Array.from(unownedOut)).toEqual([1, 2, 3, 4]);

    // Owned full-buffer Uint8Array: zero-copy on first deserialize, copies on any subsequent deserialize.
    const ownedSrc = new Uint8Array([5, 6, 7, 8]);
    const ownedVal = RpcSerializedValue.create(marker, [ownedSrc]);
    ownedVal.ownedData = true;
    const ownedOut = RpcMarshaling.deserialize(undefined, ownedVal) as Uint8Array;
    expect(ownedOut).toBe(ownedSrc);
    expect(ownedVal.ownedData).toBe(false);
    const secondOut = RpcMarshaling.deserialize(undefined, ownedVal) as Uint8Array;
    expect(secondOut).not.toBe(ownedSrc);
    expect(Array.from(secondOut)).toEqual([5, 6, 7, 8]);

    // Owned subview (byteOffset > 0): must copy so backing ArrayBuffer is not exposed/detached.
    const backing = new ArrayBuffer(16);
    const subview = new Uint8Array(backing, 4, 4);
    subview.set([9, 10, 11, 12]);
    const subVal = RpcSerializedValue.create(marker, [subview]);
    subVal.ownedData = true;
    const subOut = RpcMarshaling.deserialize(undefined, subVal) as Uint8Array;
    expect(subOut).not.toBe(subview);
    expect(subOut.byteOffset).toBe(0);
    expect(subOut.buffer.byteLength).toBe(4);
    expect(Array.from(subOut)).toEqual([9, 10, 11, 12]);

    // Owned Node Buffer: must copy into plain Uint8Array.
    const nodeBuf = Buffer.from([13, 14, 15, 16]);
    const bufVal = RpcSerializedValue.create(marker, [nodeBuf]);
    bufVal.ownedData = true;
    const bufOut = RpcMarshaling.deserialize(undefined, bufVal) as Uint8Array;
    expect(bufOut).not.toBe(nodeBuf);
    expect(Buffer.isBuffer(bufOut)).toBe(false);
    expect(Array.from(bufOut)).toEqual([13, 14, 15, 16]);
  });

  it("does not alias duplicate binary index markers when ownedData is true", () => {
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([5, 6, 7, 8]);
    const dupObjects = JSON.stringify([
      { isBinary: true, index: 0, size: 4, chunks: 1 },
      { isBinary: true, index: 1, size: 4, chunks: 1 },
      { isBinary: true, index: 1, size: 4, chunks: 1 },
      { isBinary: true, index: 0, size: 4, chunks: 1 },
    ]);
    const val = RpcSerializedValue.create(dupObjects, [first, second]);
    val.ownedData = true;

    const [a0, b0, b1, a1] = RpcMarshaling.deserialize(undefined, val) as Uint8Array[];
    expect(val.ownedData).toBe(false);
    expect(a0).toBe(first);
    expect(b0).toBe(second);
    expect(a1).not.toBe(a0);
    expect(b1).not.toBe(b0);
    expect(Array.from(a1)).toEqual([1, 2, 3, 4]);
    expect(Array.from(b1)).toEqual([5, 6, 7, 8]);
  });
});
