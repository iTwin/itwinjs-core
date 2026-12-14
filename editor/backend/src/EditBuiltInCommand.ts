/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Editing
 */

import { CompressedId64Set, DbResult, Id64Set, Id64String, IModelStatus } from "@itwin/core-bentley";
import { Angle, Matrix3d, Matrix3dProps, Point2d, Point3d, Range2d, Range3d, Range3dProps, Transform, TransformProps, YawPitchRollAngles } from "@itwin/core-geometry";
import { GeometricElement, IModelDb } from "@itwin/core-backend";
import { BRepEntity, EcefLocationProps, ElementGeometry, ElementGeometryBuilderParams, ElementGeometryFunction, ElementGeometryInfo, ElementGeometryRequest, FilePropertyProps, GeometricElementProps, GeometryPartProps, IModelError, Placement, Placement2d, Placement3d } from "@itwin/core-common";
import { BasicManipulationCommandIpc, editorBuiltInCmdIds, FlatBufferGeometryFilter } from "@itwin/editor-common";
import { EditCommand } from "./EditCommand";

/** Implementation for a EditCommand command that provides basic creation and modification operations.
 * @beta
 */
export class BasicManipulationCommand extends EditCommand implements BasicManipulationCommandIpc {
  public static override commandId = editorBuiltInCmdIds.cmdBasicManipulation;

  public constructor(iModel: IModelDb, protected _str: string) { super(iModel); }

  public override async onStart() { return BasicManipulationCommand.commandId; }

  public async addAllowedChannel(channelKey: string): Promise<void> {
    this.iModel.channels.addAllowedChannel(channelKey);
  }

  public async removeAllowedChannel(channelKey: string): Promise<void> {
    this.iModel.channels.removeAllowedChannel(channelKey);
  }

  public async deleteElements(ids: CompressedId64Set): Promise<IModelStatus> {
    const idSet = CompressedId64Set.decompressSet(ids);
    await this.iModel.locks.acquireLocks({ exclusive: idSet });
    this.beginEditing();

    for (const id of idSet)
      this.txn.deleteElement(id);

    return IModelStatus.Success;
  }

  private updatePlacements(idSet: Id64Set, apply: (placement: Placement) => void): void {
    if (0 === idSet.size)
      return;

    const remaining = new Set<Id64String>(idSet);
    const updates: Array<{ id: Id64String, placement: Placement }> = [];

    // Drive primary-key lookups from the selection instead of scanning the entire model.
    for (const is3d of [true, false]) {
      if (!remaining.size)
        break;

      const sql = is3d
        ? "SELECT g.ECInstanceId, g.Origin, g.BBoxLow, g.BBoxHigh, g.Yaw, g.Pitch, g.Roll FROM IdSet(:ids) p CROSS JOIN bis.GeometricElement3d g WHERE g.ECInstanceId = p.id"
        : "SELECT g.ECInstanceId, g.Origin, g.BBoxLow, g.BBoxHigh, g.Rotation FROM IdSet(:ids) p CROSS JOIN bis.GeometricElement2d g WHERE g.ECInstanceId = p.id";
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      this.iModel.withPreparedStatement(sql, (stmt) => {
        stmt.bindIdSet("ids", Array.from(remaining));
        const degrees = (index: number) => {
          const value = stmt.getValue(index);
          return value.isNull ? 0 : value.getDouble();
        };
        let status: DbResult;
        while (DbResult.BE_SQLITE_ROW === (status = stmt.step())) {
          const id = stmt.getValue(0).getId();
          remaining.delete(id);
          const origin = stmt.getValue(1);
          const low = stmt.getValue(2);
          const high = stmt.getValue(3);
          if (origin.isNull || low.isNull || high.isNull)
            continue;

          const placement = is3d
            ? new Placement3d(Point3d.createFrom(origin.getXYAndZ()), YawPitchRollAngles.createDegrees(degrees(4), degrees(5), degrees(6)), Range3d.create(low.getXYAndZ(), high.getXYAndZ()))
            : new Placement2d(Point2d.createFrom(origin.getXAndY()), Angle.createDegrees(degrees(4)), Range2d.createFrom({ low: low.getXAndY(), high: high.getXAndY() }));
          if (placement.isValid) {
            apply(placement);
            updates.push({ id, placement });
          }
        }
        if (status !== DbResult.BE_SQLITE_DONE)
          throw new IModelError(status, "Failed to read element placements");
      });
    }

    // Preserve existing error/fallback semantics for any remaining IDs (nonexistent or non-geometric).
    for (const id of remaining) {
      const element = this.iModel.elements.getElement<GeometricElement>(id);
      if (!element.placement.isValid)
        continue;
      apply(element.placement);
      updates.push({ id, placement: element.placement });
    }

    for (const update of updates)
      this.txn.updateElement(update);
  }

  public async transformPlacement(ids: CompressedId64Set, transProps: TransformProps): Promise<IModelStatus> {
    const idSet = CompressedId64Set.decompressSet(ids);
    await this.iModel.locks.acquireLocks({ exclusive: idSet });
    this.beginEditing();

    const transform = Transform.fromJSON(transProps);
    if (transform.matrix.isExactEqual(Matrix3d.identity)) {
      // A translation does not require reconstructing and decomposing each element's rotation.
      this.updatePlacements(idSet, (placement) => {
        placement.origin.x += transform.origin.x;
        placement.origin.y += transform.origin.y;
        if (placement instanceof Placement3d)
          placement.origin.z += transform.origin.z;
      });
    } else {
      this.updatePlacements(idSet, (placement) => placement.multiplyTransform(transform));
    }

    return IModelStatus.Success;
  }

  public async rotatePlacement(ids: CompressedId64Set, matrixProps: Matrix3dProps, aboutCenter: boolean): Promise<IModelStatus> {
    const idSet = CompressedId64Set.decompressSet(ids);
    await this.iModel.locks.acquireLocks({ exclusive: idSet });
    this.beginEditing();

    const matrix = Matrix3d.fromJSON(matrixProps);
    this.updatePlacements(idSet, (placement) => {
      const fixedPoint = aboutCenter ? placement.calculateRange().center : Point3d.createFrom(placement.origin);
      const transform = Transform.createFixedPointAndMatrix(fixedPoint, matrix);
      placement.multiplyTransform(transform);
    });

    return IModelStatus.Success;
  }

  public async insertGeometricElement(props: GeometricElementProps): Promise<Id64String> {
    await this.iModel.locks.acquireLocks({ shared: props.model });
    this.beginEditing();

    return this.txn.insertElement(props);
  }

  public async insertGeometricElements(props: GeometricElementProps[]): Promise<Id64String[]> {
    if (0 === props.length)
      return [];

    const models = new Set<Id64String>();
    for (const item of props)
      models.add(item.model);

    await this.iModel.locks.acquireLocks({ shared: models });
    this.beginEditing();

    const ids: Id64String[] = [];
    for (const item of props)
      ids.push(this.txn.insertElement(item));
    return ids;
  }

  public async insertGeometryPart(props: GeometryPartProps): Promise<Id64String> {
    await this.iModel.locks.acquireLocks({ shared: props.model });
    this.beginEditing();

    return this.txn.insertElement(props);
  }

  public async updateGeometricElement(propsOrId: GeometricElementProps | Id64String, data?: ElementGeometryBuilderParams): Promise<void> {
    let props: GeometricElementProps;
    if (typeof propsOrId === "string") {
      if (undefined === data)
        throw new IModelError(DbResult.BE_SQLITE_ERROR, "Flatbuffer data required for update by id");
      props = this.iModel.elements.getElementProps<GeometricElementProps>(propsOrId);
    } else {
      props = propsOrId;
    }

    if (undefined === props.id)
      throw new IModelError(DbResult.BE_SQLITE_ERROR, "Element id required for update");

    await this.iModel.locks.acquireLocks({ exclusive: props.id });
    this.beginEditing();

    if (undefined !== data)
      props.elementGeometryBuilderParams = { entryArray: data.entryArray, viewIndependent: data.viewIndependent };

    this.txn.updateElement(props);
  }

  public async requestElementGeometry(elementId: Id64String, filter?: FlatBufferGeometryFilter): Promise<ElementGeometryInfo | undefined> {
    let accepted: ElementGeometryInfo | undefined;

    const onGeometry: ElementGeometryFunction = (info: ElementGeometryInfo): void => {
      accepted = info;

      if (undefined !== filter) {
        let numDisplayable = 0;

        for (const entry of info.entryArray) {
          if (!ElementGeometry.isDisplayableEntry(entry))
            continue;

          numDisplayable++;
          if (filter.maxDisplayable && numDisplayable > filter.maxDisplayable) {
            accepted = undefined;
            break;
          }

          if (filter.reject && filter.reject.some((opcode) => entry.opcode === opcode)) {
            accepted = undefined;
            break;
          }

          if (filter.accept && !filter.accept.some((opcode) => entry.opcode === opcode)) {
            accepted = undefined;
            break;
          }

          if (undefined === filter.geometry)
            continue;

          let entityType;
          if (filter.geometry.curves && !(filter.geometry.surfaces || filter.geometry.solids))
            entityType = ElementGeometry.isCurve(entry) ? BRepEntity.Type.Wire : undefined; // skip surface/solid opcodes...
          else
            entityType = ElementGeometry.getBRepEntityType(entry);

          switch (entityType) {
            case BRepEntity.Type.Wire:
              if (!filter.geometry.curves)
                accepted = undefined;
              break;
            case BRepEntity.Type.Sheet:
              if (!filter.geometry.surfaces)
                accepted = undefined;
              break;
            case BRepEntity.Type.Solid:
              if (!filter.geometry.solids)
                accepted = undefined;
              break;
            default:
              accepted = undefined;
              break;
          }

          if (undefined === accepted)
            break;
        }
      }
    };

    const requestProps: ElementGeometryRequest = {
      onGeometry,
      elementId,
    };

    if (IModelStatus.Success !== this.iModel.elementGeometryRequest(requestProps))
      return undefined;

    return accepted;
  }

  public async updateProjectExtents(extents: Range3dProps): Promise<void> {
    const newExtents = new Range3d();
    newExtents.setFromJSON(extents);

    if (newExtents.isNull)
      throw new IModelError(DbResult.BE_SQLITE_ERROR, "Invalid project extents");

    await this.iModel.acquireSchemaLock();
    this.beginEditing();
    this.txn.updateProjectExtents(newExtents);

    // Set source from calculated to user so connectors preserve the change.
    const unitsProps: FilePropertyProps = { name: "Units", namespace: "dgn_Db" };
    const unitsStr = this.iModel.queryFilePropertyString(unitsProps);
    if (undefined === unitsStr)
      return;

    const unitsVal = JSON.parse(unitsStr);
    const calculated = 1;
    if (calculated !== unitsVal.extentsSource) {
      unitsVal.extentsSource = calculated;
      this.txn.saveFileProperty(unitsProps, JSON.stringify(unitsVal));
    }
  }

  public async updateEcefLocation(ecefLocation: EcefLocationProps): Promise<void> {
    await this.iModel.acquireSchemaLock();
    this.beginEditing();

    // Clear GCS that caller already determined was invalid.
    this.txn.saveFileProperty({ name: "DgnGCS", namespace: "dgn_Db" }, undefined);
    this.txn.updateEcefLocation(ecefLocation);
  }
}
