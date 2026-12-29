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
});
