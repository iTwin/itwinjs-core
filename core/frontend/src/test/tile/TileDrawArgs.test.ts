/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { describe, expect, it } from "vitest";
import { BeTimePoint } from "@itwin/core-bentley";
import { Frustum, FrustumPlanes, Npc, ViewFlags } from "@itwin/core-common";
import { Angle, Map4d, Matrix3d, Point3d, Range3d, Transform, Vector3d } from "@itwin/core-geometry";
import { Tile, TileDrawArgs, TileParams, TileTree } from "../../tile/internal";
import { SceneContext } from "../../ViewContext";

class TestTile extends Tile {
  public constructor(params: TileParams, tree: TileTree) { super(params, tree); }
  public get channel(): any { return undefined; }
  public culled(args: TileDrawArgs): boolean { return this.isRegionCulled(args); }
  protected _loadChildren(): void {}
  public async requestContent(): Promise<any> { return undefined; }
  public async readContent(): Promise<any> { return {}; }
}

function createTestTile(range: Range3d, is2d = false): TestTile {
  const tree = { is2d, range: range.clone(), modelId: "0x1", iModel: {} } as unknown as TileTree;
  return new TestTile({ contentId: "t", range, maximumSize: 512 }, tree);
}

function createDrawArgs(opts: {
  location: Transform;
  isCameraOn: boolean;
  worldToViewMap: Map4d;
  eye?: Point3d;
  rotation?: Matrix3d;
}): TileDrawArgs {
  const frustum = new Frustum();
  frustum.points[Npc.LeftBottomRear].set(0, 0, -100);
  frustum.points[Npc.RightBottomRear].set(100, 0, -100);
  frustum.points[Npc.LeftTopRear].set(0, 100, -100);
  frustum.points[Npc.RightTopRear].set(100, 100, -100);
  frustum.points[Npc.LeftBottomFront].set(0, 0, 10);
  frustum.points[Npc.RightBottomFront].set(100, 0, 10);
  frustum.points[Npc.LeftTopFront].set(0, 100, 10);
  frustum.points[Npc.RightTopFront].set(100, 100, 10);

  const eye = opts.eye ?? new Point3d(50, 50, 100);
  const rotation = opts.rotation ?? Matrix3d.createIdentity();
  const viewingSpace = {
    worldToViewMap: opts.worldToViewMap,
    getFrustum: () => frustum,
  };
  const viewport = {
    isCameraOn: opts.isCameraOn,
    rotation,
    getFrustum: () => frustum,
    displayStyle: { settings: { clipStyle: {} } },
    view: {
      is3d: () => true,
      camera: { eye },
      displayStyle: { settings: { clipStyle: {} } },
      getViewClip: () => undefined,
    },
  };
  const context = {
    viewport,
    viewingSpace,
    viewFlags: new ViewFlags(),
    getPlanarClassifierForModel: () => undefined,
    getTextureDrapeForModel: () => undefined,
    adjustPixelSizeForLOD: (px: number) => px,
  } as unknown as SceneContext;
  const tree = { is2d: false, range: Range3d.createXYZXYZ(0, 0, 0, 10, 10, 10), modelId: "0x1", iModel: {} } as unknown as TileTree;
  return new TileDrawArgs({
    context,
    location: opts.location,
    tree,
    now: BeTimePoint.now(),
    viewFlagOverrides: {},
    parentsAndChildrenExclusive: false,
    symbologyOverrides: undefined,
  });
}

function referencePixelSize(map: Map4d, center: Point3d, radius: number, opts?: { nearFrontCenter: Point3d; viewZ: Vector3d; eye: Point3d }): number {
  let c = center.clone();
  if (opts) {
    const toFront = Vector3d.createStartEnd(c, opts.nearFrontCenter);
    if (opts.viewZ.dotProduct(toFront) < radius) {
      c = opts.nearFrontCenter;
    } else {
      const toEye = c.unitVectorTo(opts.eye);
      if (toEye) {
        toEye.scaleInPlace(radius);
        c.addInPlace(toEye);
      }
    }
  }
  const v0 = map.transform0.multiplyPoint3dQuietNormalize(c);
  const v1 = new Point3d(v0.x + 1, v0.y, v0.z);
  return map.transform1.multiplyPoint3dQuietNormalize(v0).distance(map.transform1.multiplyPoint3dQuietNormalize(v1));
}

describe("TileDrawArgs", () => {
  it("matches the eight-corner frustum test for translated boxes, including grazing planes", () => {
    const origin = new Point3d(300000, 3800000, 1234);
    const location = Transform.createTranslation(origin);
    const frustum = Frustum.fromRange(Range3d.createXYZXYZ(-10, -10, -10, 10, 10, 10));
    for (const angle of [0, 37]) {
      const rotation = Matrix3d.createRotationAroundVector(Vector3d.create(1, 2, 3), Angle.createDegrees(angle))!;
      const frustumPlanes = FrustumPlanes.fromFrustum(frustum.transformBy(Transform.createOriginAndMatrix(origin, rotation)));
      const args = { location, frustumPlanes } as TileDrawArgs;
      for (const x of [-20, -12, -11.000000005, -11, -5, 0, 5, 10, 10.000000005, 12, 20]) {
        for (const y of [-12, -3, 8, 12]) {
          const range = Range3d.createXYZXYZ(x, y, -1, x + 1, y + 4, 1);
          const box = Frustum.fromRange(range).transformBy(location);
          expect(createTestTile(range).culled(args)).toBe(!frustumPlanes.intersectsFrustum(box));
        }
      }
    }
  });

  it("respects a tile's custom frustum culling even for a translated box", () => {
    class AlwaysVisibleTile extends TestTile {
      protected override isFrustumCulled() { return false; }
    }
    const args = createDrawArgs({ location: Transform.createTranslationXYZ(500, 0, 0), isCameraOn: false, worldToViewMap: Map4d.createIdentity() });
    const range = Range3d.createXYZXYZ(0, 0, 0, 1, 1, 1);
    expect(createTestTile(range).culled(args)).toBe(true);
    expect(new AlwaysVisibleTile({ contentId: "custom", range, maximumSize: 512 }, args.tree).culled(args)).toBe(false);
  });

  it("shares projection work across trees in one scene, not across viewing spaces", () => {
    const args = createDrawArgs({ location: Transform.createIdentity(), isCameraOn: true, worldToViewMap: Map4d.createIdentity() });
    const next = () => new TileDrawArgs({
      context: args.context, tree: args.tree, location: args.location, now: args.now,
      viewFlagOverrides: {}, parentsAndChildrenExclusive: false, symbologyOverrides: undefined,
    });
    expect(next().frustumPlanes).toBe(args.frustumPlanes);
    Object.assign(args.context, { viewingSpace: { ...args.viewingSpace } });
    expect(next().frustumPlanes).not.toBe(args.frustumPlanes);
  });

  it("reuses tile bounding sphere radius for identity and translation-only transforms", () => {
    const range3d = Range3d.createXYZXYZ(1, 2, 3, 5, 8, 15);
    const tile3d = createTestTile(range3d, false);
    const tile2d = createTestTile(Range3d.createXYZXYZ(1, 2, -1, 4, 6, 1), true);
    const map = Map4d.createBoxMap(Point3d.create(0, 0, 0), Point3d.create(100, 100, 100), Point3d.create(0, 0, 0), Point3d.create(1000, 1000, 1))!;

    for (const loc of [Transform.createIdentity(), Transform.createTranslationXYZ(289300, 3803860, 10)]) {
      const args = createDrawArgs({ location: loc, isCameraOn: false, worldToViewMap: map });
      expect(args.getTileRadius(tile3d)).toBeCloseTo(tile3d.radius, 12);
      expect(args.getTileRadius(tile2d)).toBeCloseTo(2.5, 12);
    }

    const rotated = Transform.createOriginAndMatrix(Point3d.create(10, 20, 30), Matrix3d.createRotationAroundVector(Vector3d.unitZ(), Angle.createDegrees(45)));
    const argsRot = createDrawArgs({ location: rotated, isCameraOn: false, worldToViewMap: map });
    const expectedRotRange = rotated.multiplyRange(range3d);
    expect(argsRot.getTileRadius(tile3d)).toBeCloseTo(0.5 * expectedRotRange.low.distance(expectedRotRange.high), 12);
  });

  it("reuses constant orthographic pixel scale for affine worldToViewMap", () => {
    const map = Map4d.createBoxMap(Point3d.create(0, 0, -50), Point3d.create(200, 100, 50), Point3d.create(0, 0, 0), Point3d.create(800, 400, 1))!;
    const args = createDrawArgs({ location: Transform.createTranslationXYZ(10, 20, 0), isCameraOn: false, worldToViewMap: map });
    const tile = createTestTile(Range3d.createXYZXYZ(0, 0, 0, 2, 2, 2));

    const expected = referencePixelSize(map, new Point3d(5, 5, 5), 1);
    expect(args.computePixelSizeInMetersAtClosestPoint(new Point3d(5, 5, 5), 1)).toBeCloseTo(expected, 12);
    expect(args.computePixelSizeInMetersAtClosestPoint(new Point3d(150, 80, -30), 25)).toBeCloseTo(expected, 12);
    expect(args.getPixelSizeInMetersAtClosestPoint(tile)).toBeCloseTo(expected, 12);
  });

  it("matches reference perspective pixel scale without mutating caller center", () => {
    const perspFrustum = new Frustum();
    perspFrustum.points[Npc.LeftBottomRear].set(-100, -100, -100);
    perspFrustum.points[Npc.RightBottomRear].set(100, -100, -100);
    perspFrustum.points[Npc.LeftTopRear].set(-100, 100, -100);
    perspFrustum.points[Npc.RightTopRear].set(100, 100, -100);
    perspFrustum.points[Npc.LeftBottomFront].set(-10, -10, 10);
    perspFrustum.points[Npc.RightBottomFront].set(10, -10, 10);
    perspFrustum.points[Npc.LeftTopFront].set(-10, 10, 10);
    perspFrustum.points[Npc.RightTopFront].set(10, 10, 10);

    const viewFrustum = new Frustum();
    viewFrustum.points[Npc.LeftBottomRear].set(0, 0, 0);
    viewFrustum.points[Npc.RightBottomRear].set(1000, 0, 0);
    viewFrustum.points[Npc.LeftTopRear].set(0, 1000, 0);
    viewFrustum.points[Npc.RightTopRear].set(1000, 1000, 0);
    viewFrustum.points[Npc.LeftBottomFront].set(0, 0, 1);
    viewFrustum.points[Npc.RightBottomFront].set(1000, 0, 1);
    viewFrustum.points[Npc.LeftTopFront].set(0, 1000, 1);
    viewFrustum.points[Npc.RightTopFront].set(1000, 1000, 1);

    const map = perspFrustum.toMap4d()!;
    const eye = new Point3d(0, 0, 100);
    const rotation = Matrix3d.createIdentity();
    const args = createDrawArgs({ location: Transform.createIdentity(), isCameraOn: true, worldToViewMap: map, eye, rotation });
    const nearFrontCenter = new Point3d(50, 50, 10);

    // Sphere well behind near plane (in view).
    const farCenter = new Point3d(20, 30, -40);
    const farCopy = farCenter.clone();
    const farActual = args.computePixelSizeInMetersAtClosestPoint(farCenter, 5);
    const farExpected = referencePixelSize(map, farCopy, 5, { nearFrontCenter, viewZ: rotation.rowZ(), eye });
    expect(farActual).toBeCloseTo(farExpected, 12);
    expect(farCenter.isExactEqual(farCopy)).toBe(true);

    // Sphere overlapping near plane.
    const nearCenter = new Point3d(50, 50, 8);
    const nearActual = args.computePixelSizeInMetersAtClosestPoint(nearCenter, 10);
    const nearExpected = referencePixelSize(map, nearCenter, 10, { nearFrontCenter, viewZ: rotation.rowZ(), eye });
    expect(nearActual).toBeCloseTo(nearExpected, 12);
  });
});
