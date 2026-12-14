/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { Range3d, XYAndZ } from "@itwin/core-geometry";
import { Instance } from "../../render/RenderInstancesParams";
import { Feature, FeatureTable } from "@itwin/core-common";
import { InstancedGraphicProps } from "../../render/InstancedGraphicParams";
import { OvrFlags } from "./OvrFlags";
import { lineCodeFromLinePixels } from "./LineCode";
import { assert, Id64 } from "@itwin/core-bentley";

const invalidFeature = new Feature();

/** Used internally by [[RenderInstancesParamsBuilder]] to produce an InstancedGraphicProps.
 * Use [[add]] to append [[Instance]]s, then [[finish]] to obtain an InstancedGraphicProps.
 */
export class InstancedGraphicPropsBuilder {
  private readonly _instances: Instance[] = [];
  private readonly _transformRange = new Range3d();
  private _haveSymbology = false;

  public add(instance: Instance): void {
    this._instances.push(instance);
    this._transformRange.extendXYZ(instance.transform.origin.x, instance.transform.origin.y, instance.transform.origin.z);
    if (instance.symbology) {
      this._haveSymbology = true;
    }
  }

  public get length() { return this._instances.length; }

  public finish(featureTable: FeatureTable | undefined, outOcclusionAnchors?: XYAndZ[]): InstancedGraphicProps {
    const count = this.length;
    if (0 === count) {
      throw new Error("No instances defined");
    }

    const tfc = this._transformRange.center;
    const transformCenter = { x: tfc.x, y: tfc.y, z: tfc.z };

    const transforms = new Float32Array(count * 12);
    const featureIds = featureTable ? new Uint8Array(count * 3) : undefined;
    const symbologyOverrides = this._haveSymbology ? new Uint8Array(count * 8) : undefined;
    const anchorFeatures = outOcclusionAnchors ? new Map<string, Feature>() : undefined;
    let nextSyntheticFeatureId = 1;

    for (let i = 0; i < count; i++) {
      const instance = this._instances[i];
      if (featureIds) {
        let feature = typeof instance.feature === "string" ? new Feature(instance.feature) : instance.feature;
        const anchor = instance.occlusionAnchor;
        if (!feature && anchor && anchorFeatures) {
          // Deduplicate identical world anchors so all instances sharing one anchor (e.g., glyphs of one label) share a feature index.
          const key = `${anchor.x},${anchor.y},${anchor.z}`;
          feature = anchorFeatures.get(key);
          if (!feature) {
            feature = new Feature(Id64.fromUint32Pair(nextSyntheticFeatureId++, 0xfeffffff));
            anchorFeatures.set(key, feature);
          }
        }
        assert(undefined !== featureTable); // otherwise featureIds would be undefined
        const featureIndex = featureTable.insert(feature ?? invalidFeature);
        if (outOcclusionAnchors) {
          const a = anchor ?? instance.transform.origin;
          outOcclusionAnchors[featureIndex] = { x: a.x, y: a.y, z: a.z };
        }
        featureIds[i * 3 + 0] = featureIndex & 0xff;
        featureIds[i * 3 + 1] = (featureIndex & 0xff00) >> 8;
        featureIds[i * 3 + 2] = (featureIndex & 0xff0000) >> 16;
      }

      const symb = instance.symbology;
      if (symbologyOverrides && symb) {
        const ovrIdx = i * 8;
        let flags = OvrFlags.None;

        const weight = symb.weight;
        if (undefined !== weight) {
          symbologyOverrides[ovrIdx + 1] = Math.max(1, Math.min(31, weight));
          flags |= OvrFlags.Weight;
        }

        if (undefined !== symb.linePixels) {
          symbologyOverrides[ovrIdx + 2] = lineCodeFromLinePixels(symb.linePixels);
          flags |= OvrFlags.LineCode;
        }

        if (undefined !== symb.color) {
          symbologyOverrides[ovrIdx + 4] = Math.max(0, Math.min(symb.color.r, 255));
          symbologyOverrides[ovrIdx + 5] = Math.max(0, Math.min(symb.color.g, 255));
          symbologyOverrides[ovrIdx + 6] = Math.max(0, Math.min(symb.color.b, 255));
          flags |= OvrFlags.Rgb;
        }

        symbologyOverrides[ovrIdx] = flags;
      }

      const tf = instance.transform;
      const org = [tf.origin.x - tfc.x, tf.origin.y - tfc.y, tf.origin.z - tfc.z];
      const tfIdx = i * 12;

      transforms[tfIdx + 0] = tf.matrix.coffs[0];
      transforms[tfIdx + 1] = tf.matrix.coffs[1];
      transforms[tfIdx + 2] = tf.matrix.coffs[2];
      transforms[tfIdx + 3] = org[0];

      transforms[tfIdx + 4] = tf.matrix.coffs[3];
      transforms[tfIdx + 5] = tf.matrix.coffs[4];
      transforms[tfIdx + 6] = tf.matrix.coffs[5];
      transforms[tfIdx + 7] = org[1];

      transforms[tfIdx + 8] = tf.matrix.coffs[6];
      transforms[tfIdx + 9] = tf.matrix.coffs[7];
      transforms[tfIdx + 10] = tf.matrix.coffs[8];
      transforms[tfIdx + 11] = org[2];
    }

    return {
      count,
      transforms,
      transformCenter,
      featureIds,
      symbologyOverrides,
    };
  }
}

