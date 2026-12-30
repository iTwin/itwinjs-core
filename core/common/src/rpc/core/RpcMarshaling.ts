/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module RpcInterface
 */
import { BentleyStatus } from "@itwin/core-bentley";
import { IModelError } from "../../IModelError";
import { BackendReadable } from "../../internal/BackendTypes";
import { RpcProtocol } from "./RpcProtocol";

// cspell:ignore unmarshal
/* eslint-disable @typescript-eslint/no-deprecated */

function isBuffer(val: any): boolean {
  return val && typeof (val.constructor) !== "undefined" && typeof (val.constructor.isBuffer) === "function" && val.constructor.isBuffer(val);
}

/** @internal */
export interface MarshalingBinaryMarker {
  isBinary: true;
  index: number;
  size: number;
  chunks: number;
}

/** @internal */
export namespace MarshalingBinaryMarker {
  export function createDefault(): MarshalingBinaryMarker {
    return { isBinary: true, index: 0, size: -1, chunks: 1 };
  }
}

/** @internal */
export interface RpcSerializedValue {
  objects: string;
  data: Uint8Array[];
  chunks?: number;
  stream?: BackendReadable;
  /** When true, full-buffer Uint8Array entries in `data` are exclusively owned by this transport response and can be returned without copying once. */
  ownedData?: boolean;
}

/** @internal */
export namespace RpcSerializedValue {
  export function create(objects = "", data: Uint8Array[] = []): RpcSerializedValue {
    return { objects, data };
  }
}

/** @internal */
export class RpcMarshaling {
  private constructor() { }

  /** Serializes a value. */
  public static serialize(protocol: RpcProtocol | undefined, value: any): RpcSerializedValue {
    const serialized = RpcSerializedValue.create();

    if (value === undefined)
      return serialized;

    const wire = new WireFormat(serialized, protocol?.transferChunkThreshold);
    serialized.objects = JSON.stringify(value, (_key, item) => wire.marshal(item));

    return serialized;
  }

  /** Deserializes a value. */
  public static deserialize(protocol: RpcProtocol | undefined, value: RpcSerializedValue): any {
    const { objects } = value;
    if (objects === "")
      return undefined;

    try {
      // Skip the per-property reviver unless a marker (possibly Unicode-escaped) could be present.
      if (!objects.includes('"isBinary"') && !objects.includes("\\u"))
        return JSON.parse(objects);

      const wire = new WireFormat(value, protocol?.transferChunkThreshold);
      return JSON.parse(objects, (_key, item) => wire.unmarshal(item));
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new IModelError(BentleyStatus.ERROR, `Invalid JSON: "${value.objects}"`);
      throw error;
    } finally {
      if (value.ownedData)
        value.ownedData = false;
    }
  }
}

class WireFormat {
  private _consumedOwnedIndex = -1;
  private _consumedOwnedIndices?: Set<number>;

  public constructor(private readonly _target: RpcSerializedValue, private readonly _chunkThreshold = 0) { }

  public marshal(value: any) {
    if (!(value instanceof Uint8Array) && !isBuffer(value))
      return WireFormat.marshalError(value) ?? value;

    const { data } = this._target;
    const index = data.length;
    const size = value.byteLength;
    const threshold = this._chunkThreshold;
    if (threshold > 0 && size > threshold) {
      for (let offset = 0; offset < size; offset += threshold)
        data.push(new Uint8Array(value.buffer, value.byteOffset + offset, Math.min(threshold, size - offset)));
    } else {
      data.push(value);
    }

    return { isBinary: true, index, size, chunks: data.length - index } satisfies MarshalingBinaryMarker;
  }

  public unmarshal(value: any) {
    if (typeof value === "object" && value !== null && Object.prototype.hasOwnProperty.call(value, "isBinary") && value.isBinary)
      return this.unmarshalBinary(value);

    return value;
  }

  private consumeOwnedIndex(index: number): boolean {
    if (this._consumedOwnedIndex === -1) {
      this._consumedOwnedIndex = index;
      return true;
    }
    if (this._consumedOwnedIndex === index)
      return false;
    this._consumedOwnedIndices ??= new Set();
    if (this._consumedOwnedIndices.has(index))
      return false;
    this._consumedOwnedIndices.add(index);
    return true;
  }

  private unmarshalBinary(value: MarshalingBinaryMarker): Uint8Array {
    const { data, ownedData } = this._target;
    if (value.index >= data.length) {
      throw new IModelError(BentleyStatus.ERROR, `Cannot unmarshal missing binary value.`);
    }

    if (value.chunks === 0) {
      return new Uint8Array();
    } else if (value.chunks === 1) {
      const chunk = data[value.index];
      if (ownedData && chunk instanceof Uint8Array && !isBuffer(chunk) && chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength && this.consumeOwnedIndex(value.index))
        return chunk;
      return new Uint8Array(chunk);
    } else {
      const buffer = new ArrayBuffer(value.size);
      const view = new Uint8Array(buffer);

      let cursor = 0;
      for (let c = 0; c !== value.chunks; ++c) {
        const chunk = data[value.index + c];
        view.set(chunk, cursor);
        cursor += chunk.byteLength;
      }

      return view;
    }
  }

  private static marshalError(value: unknown) {
    if (value instanceof Error) {
      const props = Object.getOwnPropertyDescriptors(value);
      props.isError = { configurable: true, enumerable: true, writable: true, value: true };
      props.name = { configurable: true, enumerable: true, writable: true, value: value.name };
      props.message = { configurable: true, enumerable: true, writable: true, value: value.message };
      props.stack = { configurable: true, enumerable: true, writable: true, value: value.stack };
      return Object.create(Object.prototype, props);
    }

    return undefined;
  }
}
