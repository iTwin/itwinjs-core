/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Rendering
 */

import { Id64String } from "@itwin/core-bentley";
import { Range3d, XYAndZ } from "@itwin/core-geometry";
import { _implementationProhibited } from "../../common/internal/Symbols";
import { InstancedGraphicProps } from "../../common/render/InstancedGraphicParams";
import { CreateRenderInstancesParamsBuilderArgs, Instance, RenderInstancesParams, RenderInstancesParamsBuilder } from "../../common/render/RenderInstancesParams";
import { InstancedGraphicPropsBuilder } from "../../common/internal/render/InstancedGraphicPropsBuilder";
import { FeatureTable, PackedFeatureTable } from "@itwin/core-common";

/** Intermediate representation of `RenderInstances[_batch]`. */
export interface InstancedFeaturesParams {
  modelId: Id64String;
  data: Uint32Array;
  count: number;
}

/** This exists so that [[RenderInstancesParams]] can be an opaque type that can be copied between Workers.
 * (`Symbol`s are dropped during structured cloning).
 */
export interface RenderInstancesParamsImpl extends RenderInstancesParams {
  [_implementationProhibited]: "renderInstancesParams";
  instances: InstancedGraphicProps;
  features?: InstancedFeaturesParams;
}

class Builder implements RenderInstancesParamsBuilder {
  public readonly [_implementationProhibited] = undefined;
  private readonly _instances = new InstancedGraphicPropsBuilder();
  private readonly _modelId?: Id64String;
  private _containsFeatures = false;

  public constructor(modelId?: Id64String) {
    this._modelId = modelId;
  }

  public add(instance: Instance): void {
    this._instances.add(instance);

    if (undefined !== instance.feature) {
      this._containsFeatures = true;
    }
  }

  public finish(): RenderInstancesParams {
    const numInstances = this._instances.length;
    if (numInstances === 0) {
      throw new Error("No instances defined");
    }

    let featureTable;
    if (this._containsFeatures) {
      featureTable = new FeatureTable(numInstances, this._modelId);
    }

    const instances = this._instances.finish(featureTable);
    const result: RenderInstancesParamsImpl = {
      [_implementationProhibited]: "renderInstancesParams",
      instances,
    };

    if (featureTable) {
      const packedTable = PackedFeatureTable.pack(featureTable);
      result.features = {
        data: packedTable.data,
        modelId: packedTable.batchModelId,
        count: packedTable.numFeatures,
      };
    }

    return result;
  }
}

export function createRenderInstancesParamsBuilder(args: CreateRenderInstancesParamsBuilderArgs): RenderInstancesParamsBuilder {
  return new Builder(args.modelId);
}

export function collectRenderInstancesParamsTransferables(xfers: Set<Transferable>, inParams: RenderInstancesParams): void {
  const params = inParams as RenderInstancesParamsImpl;
  if (params.instances) {
    InstancedGraphicProps.collectTransferables(xfers, params.instances);
  }

  if (params.features) {
    xfers.add(params.features.data.buffer);
  }
}

/** @internal */
export function computeInstanceRange(reprRange: Range3d, transforms: Float32Array, rtcCenter: XYAndZ, out?: Range3d): Range3d {
  const range = out ?? new Range3d();
  const { low, high } = reprRange;
  const extend = (i: number, x: number, y: number, z: number) => {
    range.extendXYZ(
      transforms[i + 3] + transforms[i] * x + transforms[i + 1] * y + transforms[i + 2] * z,
      transforms[i + 7] + transforms[i + 4] * x + transforms[i + 5] * y + transforms[i + 6] * z,
      transforms[i + 11] + transforms[i + 8] * x + transforms[i + 9] * y + transforms[i + 10] * z,
    );
  };

  // Read corners in order because out can alias reprRange and each extension can change the next corner.
  for (let i = 0; i < transforms.length; i += 12) {
    extend(i, low.x, low.y, low.z);
    extend(i, low.x, low.y, high.z);
    extend(i, low.x, high.y, low.z);
    extend(i, low.x, high.y, high.z);
    extend(i, high.x, low.y, low.z);
    extend(i, high.x, low.y, high.z);
    extend(i, high.x, high.y, low.z);
    extend(i, high.x, high.y, high.z);
  }

  range.low.addInPlace(rtcCenter);
  range.high.addInPlace(rtcCenter);
  return range;
}
