/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { RpcMarshaling, RpcSerializedValue } from "../rpc/core/RpcMarshaling";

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
});
