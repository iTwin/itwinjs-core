/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/* eslint-disable @typescript-eslint/no-deprecated -- verifies compatibility with deprecated construction APIs */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Id64 } from "@itwin/core-bentley";
import { EmptyLocalization, GeometryClass } from "@itwin/core-common";
import { LineSegment3d, LineString3d, Point3d } from "@itwin/core-geometry";
import { HitDetail, HitDetailFeatureProps, HitDetailProps, HitList, HitPriority, HitSource, SnapDetail, SnapHeat, SnapMode } from "../HitDetail";
import { IModelApp } from "../IModelApp";
import { IModelDisplayFeature } from "../IModelDisplayReference";
import { ScreenViewport } from "../Viewport";
import { createBlankConnection } from "./createBlankConnection";
import { openBlankViewport } from "./openBlankViewport";

describe("HitDetail", () => {
  beforeAll(async () => IModelApp.startup({ localization: new EmptyLocalization() }));
  afterAll(async () => IModelApp.shutdown());

  function makeProps(viewport: ScreenViewport): HitDetailProps {
    return {
      testPoint: new Point3d(1, 2, 3),
      viewport,
      hitSource: HitSource.Application,
      hitPoint: new Point3d(4, 5, 6),
      sourceId: "0x123",
      priority: HitPriority.PlanarSurface,
      distXY: 2,
      distFraction: 0.5,
    };
  }

  function expectLegacyHit(hit: HitDetail, props: HitDetailProps): void {
    expect(hit.testPoint).toBe(props.testPoint);
    expect(hit.viewport).toBe(props.viewport);
    expect(hit.hitSource).toBe(props.hitSource);
    expect(hit.hitPoint).toBe(props.hitPoint);
    expect(hit.sourceId).toBe(props.sourceId);
    expect(hit.priority).toBe(props.priority);
    expect(hit.distXY).toBe(props.distXY);
    expect(hit.distFraction).toBe(props.distFraction);
    expect(hit.subCategoryId).toBe(props.subCategoryId);
    expect(hit.geometryClass).toBe(props.geometryClass);
    expect(hit.modelId).toBe(props.modelId);
    expect(hit.iModel).toBe(props.viewport.iModel);
    expect(hit.isExternalIModelHit).toBe(false);
    expect(hit.feature).toEqual({
      elementId: props.sourceId,
      subCategoryId: props.subCategoryId ?? Id64.invalid,
      geometryClass: props.geometryClass ?? GeometryClass.Primary,
      modelId: props.modelId ?? Id64.invalid,
      iModelRef: props.viewport.view.iModelRefs.primary,
    });
  }

  it("accepts legacy props and preserves omitted properties in copies and snaps", () => {
    using viewport = openBlankViewport();
    const props = makeProps(viewport);
    const hit = new HitDetail(props);
    for (const copy of [hit, hit.clone(), new HitDetail(hit), new SnapDetail(hit), new SnapDetail(hit).clone()])
      expectLegacyHit(copy, props);

    expect(hit.clone().feature).not.toBe(hit.feature);
    expect(hit.path).toBeUndefined();
    expect(new HitDetail({ ...props, path: {} }).path).toBeUndefined();
  });

  it("preserves explicit legacy values, including invalid Ids and Primary geometry", () => {
    using viewport = openBlankViewport();
    for (const geometryClass of [GeometryClass.Primary, GeometryClass.Construction]) {
      for (const id of [Id64.invalid, "0x456"]) {
        const props = { ...makeProps(viewport), subCategoryId: id, modelId: id, geometryClass };
        const hit = new HitDetail(props);
        expectLegacyHit(hit, props);
        expectLegacyHit(hit.clone(), props);
      }
    }
  });

  it("uses feature values for defined legacy properties while preserving omission flags in copies", () => {
    using viewport = openBlankViewport();
    for (const omitted of [undefined, "subCategoryId", "geometryClass", "modelId"] as const) {
      const props = { ...makeProps(viewport), subCategoryId: "0x456", geometryClass: GeometryClass.Primary, modelId: "0x789" };
      const hit = new HitDetail(omitted ? { ...props, [omitted]: undefined } : props);
      hit.feature.subCategoryId = "0xa";
      hit.feature.geometryClass = GeometryClass.Construction;
      hit.feature.modelId = "0xb";

      for (const copy of [hit, hit.clone(), new HitDetail(hit), new SnapDetail(hit), new SnapDetail(hit).clone()]) {
        expect(copy.subCategoryId).toBe(omitted === "subCategoryId" ? undefined : "0xa");
        expect(copy.geometryClass).toBe(omitted === "geometryClass" ? undefined : GeometryClass.Construction);
        expect(copy.modelId).toBe(omitted === "modelId" ? undefined : "0xb");
      }
    }
  });

  it("restores the positional constructor, including optional arguments", () => {
    using viewport = openBlankViewport();
    const props = makeProps(viewport);
    const minimal = new HitDetail(props.testPoint, viewport, props.hitSource, props.hitPoint, props.sourceId, props.priority, props.distXY, props.distFraction);
    expectLegacyHit(minimal, props);

    const fullProps = { ...props, subCategoryId: "0x456", geometryClass: GeometryClass.Dimension, modelId: "0x789" };
    const full = new HitDetail(props.testPoint, viewport, props.hitSource, props.hitPoint, props.sourceId, props.priority, props.distXY, props.distFraction,
      fullProps.subCategoryId, fullProps.geometryClass, fullProps.modelId, undefined, "tile", true);
    expectLegacyHit(full, fullProps);
    expect(full.tileId).toBe("tile");
    expect(full.isClassifier).toBe(true);

    const otherIModel = createBlankConnection();
    try {
      const external = new HitDetail(props.testPoint, viewport, props.hitSource, props.hitPoint, props.sourceId, props.priority, props.distXY, props.distFraction,
        undefined, undefined, undefined, otherIModel);
      // The iModel is not linked into the view - the hit resolves to a reference identifying it as a foreign iModel.
      for (const copy of [external, external.clone(), new SnapDetail(external)]) {
        expect(copy.iModel).toBe(otherIModel);
        expect(copy.feature.iModelRef.iModel).toBe(otherIModel);
        expect(copy.feature.iModelRef).not.toBe(viewport.view.iModelRefs.primary);
        expect(copy.isExternalIModelHit).toBe(true);
      }

      // The same foreign reference is used for subsequent hits from the same iModel.
      const external2 = new HitDetail(props.testPoint, viewport, props.hitSource, props.hitPoint, props.sourceId, props.priority, props.distXY, props.distFraction,
        undefined, undefined, undefined, otherIModel);
      expect(external2.feature.iModelRef).toBe(external.feature.iModelRef);

      const refs = viewport.view.iModelRefs;
      expect(refs.isSpatial).toBe(true);
      if (!refs.isSpatial)
        throw new Error("Expected spatial iModel references");

      const linkedRef = refs.link({ iModel: otherIModel });
      const linkedHit = new HitDetail(props.testPoint, viewport, props.hitSource, props.hitPoint, props.sourceId, props.priority, props.distXY, props.distFraction,
        undefined, undefined, undefined, otherIModel);
      for (const copy of [linkedHit, linkedHit.clone(), new SnapDetail(linkedHit)]) {
        expect(copy.iModel).toBe(otherIModel);
        expect(copy.iModel).toBe(copy.feature.iModelRef.iModel);
        expect(copy.feature.iModelRef).toBe(linkedRef);
        expect(copy.isExternalIModelHit).toBe(true);
      }
      refs.unlink(linkedRef);
    } finally {
      otherIModel.closeSync();
    }
  });

  it("prefers an explicit feature and keeps its iModel reference when copied", () => {
    using viewport = openBlankViewport();
    using otherViewport = openBlankViewport();
    const feature: IModelDisplayFeature = {
      elementId: "0xa",
      modelId: "0xb",
      subCategoryId: "0xc",
      geometryClass: GeometryClass.Pattern,
      iModelRef: otherViewport.view.iModelRefs.primary,
    };
    const { sourceId: _sourceId, ...props } = makeProps(viewport);
    const featureProps: HitDetailFeatureProps = { ...props, feature };
    const hit = new HitDetail(featureProps);
    const mixedProps = { ...makeProps(viewport), subCategoryId: "0xd", modelId: "0xe", geometryClass: GeometryClass.Primary, feature };
    const mixed = new HitDetail(mixedProps);
    for (const copy of [hit, mixed, hit.clone(), new SnapDetail(hit)]) {
      expect(copy.feature).toEqual(feature);
      expect(copy.feature).not.toBe(feature);
      expect(copy.sourceId).toBe(feature.elementId);
      expect(copy.subCategoryId).toBe(feature.subCategoryId);
      expect(copy.geometryClass).toBe(feature.geometryClass);
      expect(copy.modelId).toBe(feature.modelId);
      expect(copy.iModel).toBe(otherViewport.iModel);
      expect(copy.isExternalIModelHit).toBe(true);
    }

    feature.elementId = "0xf";
    expect(hit.sourceId).toBe("0xa");
    hit.feature.elementId = "0x10";
    expect(hit.sourceId).toBe("0x10");
    hit.draw(undefined!);
    expect(viewport.flashedElement).toEqual({ id: "0x10", iModel: otherViewport.iModel });
  });

  it("rejects props without a feature or sourceId", () => {
    using viewport = openBlankViewport();
    const { sourceId: _sourceId, ...props } = makeProps(viewport);
    // @ts-expect-error Legacy props require sourceId.
    const legacyProps: HitDetailProps = props;
    // @ts-expect-error Feature-based props require feature.
    const featureProps: HitDetailFeatureProps = props;
    expect(legacyProps).toBe(featureProps);
    // @ts-expect-error The legacy interface does not expose a feature property.
    const legacyFeature: HitDetailProps["feature"] = undefined;
    // @ts-expect-error The feature interface does not expose legacy identity properties.
    const featureSourceId: HitDetailFeatureProps["sourceId"] = undefined;
    expect(legacyFeature).toBe(featureSourceId);
    // @ts-expect-error Neither construction overload accepts props without an identity.
    expect(() => new HitDetail(props)).toThrow("HitDetail requires a feature or sourceId");
  });

  it("chooses the linestring segment adjacent to a snapped vertex that is closest to the hit", () => {
    using viewport = openBlankViewport();
    const getSegment = (points: Point3d[], snapPoint: Point3d, hitPoint: Point3d) => {
      const snap = new SnapDetail(new HitDetail({ ...makeProps(viewport), hitPoint }), SnapMode.NearestKeypoint, SnapHeat.InRange, snapPoint);
      snap.primitive = LineString3d.create(points);
      const segment = snap.getCurvePrimitive() as LineSegment3d;
      expect(segment).toBeInstanceOf(LineSegment3d);
      return [segment.point0Ref, segment.point1Ref];
    };

    const p0 = new Point3d(0, 0, 0), p1 = new Point3d(10, 0, 0), p2 = new Point3d(10, 10, 0), p3 = new Point3d(0, 10, 0);

    // Interior vertex.
    expect(getSegment([p0, p1, p2], p1, new Point3d(9, 0, 0))).toEqual([p0, p1]);
    expect(getSegment([p0, p1, p2], p1, new Point3d(10, 1, 0))).toEqual([p1, p2]);

    // Start/end vertex of a physically closed linestring.
    const closed = [p0, p1, p2, p3, p0.clone()];
    for (const snapPoint of [p0, closed[4]]) {
      expect(getSegment(closed, snapPoint, new Point3d(1, 0, 0))).toEqual([p0, p1]);
      expect(getSegment(closed, snapPoint, new Point3d(0, 1, 0))).toEqual([p3, p0]);
    }

    // Start/end vertices of an open linestring.
    expect(getSegment([p0, p1, p2, p3], p0, new Point3d(0, 1, 0))).toEqual([p0, p1]);
    expect(getSegment([p0, p1, p2, p3], p3, new Point3d(1, 10, 0))).toEqual([p2, p3]);
  });

  it("removes hits qualified by display reference when given a HitDetail", () => {
    using viewport = openBlankViewport();
    const otherIModel = createBlankConnection();
    try {
      const refs = viewport.view.iModelRefs;
      if (!refs.isSpatial)
        throw new Error("Expected spatial iModel references");

      const linkedRef = refs.link({ iModel: otherIModel });
      const { sourceId: _sourceId, ...props } = makeProps(viewport);
      const makeFeatureHit = (id: string, iModelRef: IModelDisplayFeature["iModelRef"]) => new HitDetail({
        ...props,
        feature: { elementId: id, subCategoryId: Id64.invalid, geometryClass: GeometryClass.Primary, modelId: Id64.invalid, iModelRef },
      });

      // Elements in distinct references may share an element Id.
      const elementId = "0x123";
      const primaryHit = makeFeatureHit(elementId, refs.primary);
      const linkedHit = makeFeatureHit(elementId, linkedRef);
      const otherLinkedHit = makeFeatureHit("0x456", linkedRef);

      let list = new HitList<HitDetail>();
      for (const hit of [primaryHit, linkedHit, otherLinkedHit])
        list.addHit(hit);

      // Given a display reference, only hits from that reference are removed.
      expect(list.removeHitsFrom(elementId, refs.primary)).toBe(true);
      expect(list.hits).not.toContain(primaryHit);
      expect(list.hits).toContain(linkedHit);
      expect(list.hits).toContain(otherLinkedHit);

      // Given a bare element Id, hits from all display references are removed.
      list = new HitList<HitDetail>();
      for (const hit of [primaryHit, linkedHit, otherLinkedHit])
        list.addHit(hit);

      expect(list.removeHitsFrom(elementId)).toBe(true);
      expect(list.hits).toEqual([otherLinkedHit]);

      refs.unlink(linkedRef);
    } finally {
      otherIModel.closeSync();
    }
  });
});
