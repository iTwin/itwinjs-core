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

    // Bulk-read 3D placements via a single prepared ECSQL query instead of per-element getElement() + toJSON().
    const sql3d = "SELECT ECInstanceId, Origin.X, Origin.Y, Origin.Z, Yaw, Pitch, Roll, BBoxLow.X, BBoxLow.Y, BBoxLow.Z, BBoxHigh.X, BBoxHigh.Y, BBoxHigh.Z FROM bis.GeometricElement3d WHERE InVirtualSet(:ids, ECInstanceId)";
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    this.iModel.withPreparedStatement(sql3d, (stmt) => {
      stmt.bindIdSet("ids", Array.from(remaining));
      while (DbResult.BE_SQLITE_ROW === stmt.step()) {
        const id = stmt.getValue(0).getId();
        remaining.delete(id);
        if (stmt.getValue(1).isNull || stmt.getValue(7).isNull)
          continue;

        const placement = new Placement3d(
          new Point3d(stmt.getValue(1).getDouble(), stmt.getValue(2).getDouble(), stmt.getValue(3).getDouble()),
          YawPitchRollAngles.createDegrees(
            stmt.getValue(4).isNull ? 0 : stmt.getValue(4).getDouble(),
            stmt.getValue(5).isNull ? 0 : stmt.getValue(5).getDouble(),
            stmt.getValue(6).isNull ? 0 : stmt.getValue(6).getDouble(),
          ),
          Range3d.createXYZXYZ(
            stmt.getValue(7).getDouble(), stmt.getValue(8).getDouble(), stmt.getValue(9).getDouble(),
            stmt.getValue(10).getDouble(), stmt.getValue(11).getDouble(), stmt.getValue(12).getDouble(),
          ),
        );
        if (!placement.isValid)
          continue;

        apply(placement);
        updates.push({ id, placement });
      }
    });

    // If any IDs weren't 3D geometric elements, check 2D geometric elements.
    if (remaining.size > 0) {
      const sql2d = "SELECT ECInstanceId, Origin.X, Origin.Y, Rotation, BBoxLow.X, BBoxLow.Y, BBoxHigh.X, BBoxHigh.Y FROM bis.GeometricElement2d WHERE InVirtualSet(:ids, ECInstanceId)";
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      this.iModel.withPreparedStatement(sql2d, (stmt) => {
        stmt.bindIdSet("ids", Array.from(remaining));
        while (DbResult.BE_SQLITE_ROW === stmt.step()) {
          const id = stmt.getValue(0).getId();
          remaining.delete(id);
          if (stmt.getValue(1).isNull || stmt.getValue(4).isNull)
            continue;

          const placement = new Placement2d(
            new Point2d(stmt.getValue(1).getDouble(), stmt.getValue(2).getDouble()),
            Angle.createDegrees(stmt.getValue(3).isNull ? 0 : stmt.getValue(3).getDouble()),
            Range2d.createXYXY(
              stmt.getValue(4).getDouble(), stmt.getValue(5).getDouble(),
              stmt.getValue(6).getDouble(), stmt.getValue(7).getDouble(),
            ),
          );
          if (!placement.isValid)
            continue;

          apply(placement);
          updates.push({ id, placement });
        }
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
    this.updatePlacements(idSet, (placement) => placement.multiplyTransform(transform));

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
