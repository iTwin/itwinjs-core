/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

// Run after rushx build: node --test scripts/placements.test.cjs
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { DocumentListModel, Drawing, DrawingCategory, DrawingGraphic, IModelHost, PhysicalModel, SpatialCategory, StandaloneDb, withEditTxn } = require("@itwin/core-backend");
const { CompressedId64Set, IModelStatus } = require("@itwin/core-bentley");
const { Code, IModel } = require("@itwin/core-common");
const { Angle, Matrix3d, Transform } = require("@itwin/core-geometry");
const { BasicManipulationCommand } = require("../lib/cjs/EditBuiltInCommand");

test("mixed 2D and 3D moves preserve rotations and bounds, and missing IDs prevent partial writes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "placements-"));
  let db, command;
  t.after(async () => {
    await command?.abandonEdits();
    db?.close();
    await IModelHost.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  await IModelHost.startup({ cacheDir: dir });
  db = StandaloneDb.createEmpty(join(dir, "test.bim"), { rootSubject: { name: "placements" }, enableTransactions: true });
  command = new BasicManipulationCommand(db, "test");

  const ids = withEditTxn(db, "seed", (txn) => {
    const docs = DocumentListModel.insert(txn, IModel.rootSubjectId, "Docs");
    return [txn.insertElement({
      classFullName: DrawingGraphic.classFullName, code: Code.createEmpty(), model: Drawing.insert(txn, docs, "Plan"),
      category: DrawingCategory.insert(txn, IModel.dictionaryId, "Lines", {}),
      placement: { origin: [1, 2], angle: 25, bbox: { low: [-2, -1], high: [2, 1] } },
    }), txn.insertElement({
      classFullName: "Generic:PhysicalObject", code: Code.createEmpty(), model: PhysicalModel.insert(txn, IModel.rootSubjectId, "Model"),
      category: SpatialCategory.insert(txn, IModel.dictionaryId, "Objects", {}),
      placement: { origin: [3, 4, 5], angles: { yaw: 10, pitch: 15, roll: 20 }, bbox: { low: [0, 0, 0], high: [1, 2, 3] } },
    })];
  });
  const placements = () => ids.map((id) => db.elements.getElement(id).placement);
  const original = placements();
  const expected = placements();
  assert.ok(expected.every((placement) => placement.isValid));
  const move = Transform.createTranslationXYZ(10, 20, 30);
  const rotate = Transform.createOriginAndMatrix(undefined, Matrix3d.createRotationAroundAxisIndex(2, Angle.createDegrees(30)));
  for (const transform of [move, rotate]) {
    await command.transformPlacement(CompressedId64Set.compressIds(ids), transform.toJSON());
    for (const [i, placement] of placements().entries()) {
      expected[i].multiplyTransform(transform);
      assert.ok(placement.transform.isAlmostEqual(expected[i].transform));
      assert.ok(placement.bbox.isAlmostEqual(expected[i].bbox));
    }
  }
  await command.endEdits("move and rotate");
  const before = placements();
  assert.equal(db.txns.reverseSingleTxn(), IModelStatus.Success);
  assert.deepEqual(placements(), original);
  assert.equal(db.txns.reinstateTxn(), IModelStatus.Success);
  assert.deepEqual(placements(), before);
  await assert.rejects(command.transformPlacement(CompressedId64Set.compressIds([...ids, "0xffffff"]), move.toJSON()));
  assert.deepEqual(placements(), before);
});
