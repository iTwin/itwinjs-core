/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "vitest";
import { DbResult, Id64String, ProcessDetector } from "@itwin/core-bentley";
import { QueryBinder, QueryRowFormat } from "@itwin/core-common";
import { IModelConnection } from "@itwin/core-frontend";
import { TestUtility } from "../TestUtility";
import { TestSnapshotConnection } from "../TestSnapshotConnection";

function skipIf(cond: () => boolean, skipMsg: string, title: string, callback: () => unknown) {
  if (cond()) {
    return it.skip(`${title} [${skipMsg}]`, callback);
  }
  return it(title, callback);
}
function skipIfWeb(title: string, callback: () => unknown) {
  return skipIf(() => ProcessDetector.isBrowserProcess, "skipping for browser", title, callback);
}

describe("ECSql Query", () => {
  let imodel1: IModelConnection;
  let imodel2: IModelConnection;
  let imodel3: IModelConnection;
  let imodel4: IModelConnection;
  let imodel5: IModelConnection;

  beforeAll(async () => {
    await TestUtility.startFrontend();
    imodel1 = await TestSnapshotConnection.openFile("test.bim"); // relative path resolved by BackendTestAssetResolver
    imodel2 = await TestSnapshotConnection.openFile("CompatibilityTestSeed.bim"); // relative path resolved by BackendTestAssetResolver
    imodel3 = await TestSnapshotConnection.openFile("GetSetAutoHandledStructProperties.bim"); // relative path resolved by BackendTestAssetResolver
    imodel4 = await TestSnapshotConnection.openFile("GetSetAutoHandledArrayProperties.bim"); // relative path resolved by BackendTestAssetResolver
    imodel5 = await TestSnapshotConnection.openFile("mirukuru.ibim"); // relative path resolved by BackendTestAssetResolver
  });

  afterAll(async () => {
    await imodel1?.close();
    await imodel2?.close();
    await imodel3?.close();
    await imodel4?.close();
    await imodel5?.close();
    await TestUtility.shutdownFrontend();
  });

  skipIfWeb("Restart query frontend", async () => {
    let cancelled = 0;
    let successful = 0;
    let rowCount = 0;
    const cb = async () => {
      return new Promise<void>(async (resolve, reject) => {
        try {
          for await (const _row of imodel1.createQueryReader("SELECT * FROM BisCore.element", undefined, { restartToken: "tag" })) {
            rowCount++;
          }
          successful++;
          resolve();
        } catch (err: any) {
          // we expect query to be cancelled
          if (err.errorNumber === DbResult.BE_SQLITE_INTERRUPT) {
            cancelled++;
            resolve();
          } else {
            reject(err); // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors
          }
        }
      });
    };

    const queries = [];
    for (let i = 0; i < 100; i++) {
      queries.push(cb());
    }
    await Promise.all(queries);
    // We expect at least one query to be cancelled
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect(successful).toBeGreaterThanOrEqual(1);
    expect(rowCount).toBeGreaterThanOrEqual(1);
  });

  it("concurrent query use primary connection", async () => {
    const reader = imodel1.createQueryReader("SELECT * FROM BisCore.element", undefined, { usePrimaryConn: true });
    let props = await reader.getMetaData();
    expect(props.length).toBe(11);
    let rows = 0;
    while (await reader.step()) {
      rows++;
    }
    expect(rows).toBe(46);
    props = await reader.getMetaData();
    expect(props.length).toBe(11);
  });
  it("concurrent query get meta data", async () => {
    const reader = imodel1.createQueryReader("SELECT * FROM BisCore.element");
    let props = await reader.getMetaData();
    expect(props.length).toBe(11);
    let rows = 0;
    while (await reader.step()) {
      rows++;
    }
    expect(rows).toBe(46);
    props = await reader.getMetaData();
    expect(props.length).toBe(11);
  });
  it("concurrent query quota", async () => {
    let reader = imodel1.createQueryReader("SELECT * FROM BisCore.element", undefined, { limit: { count: 4 } });
    let rows = 0;
    while (await reader.step()) {
      rows++;
    }
    expect(rows).toBe(4);
    reader = imodel1.createQueryReader("SELECT * FROM BisCore.element", undefined, { limit: { offset: 4, count: 4 } });
    rows = 0;
    while (await reader.step()) {
      rows++;
    }
    expect(rows).toBe(4);
  });
  it("Paging Results", async () => {
    const getRowPerPage = (nPageSize: number, nRowCount: number) => {
      const nRowPerPage = nRowCount / nPageSize;
      const nPages = Math.ceil(nRowPerPage);
      const nRowOnLastPage = nRowCount - (Math.floor(nRowPerPage) * pageSize);
      const pages = new Array(nPages).fill(pageSize);
      if (nRowPerPage) {
        pages[nPages - 1] = nRowOnLastPage;
      }
      return pages;
    };

    const pageSize = 5;
    const query = "SELECT ECInstanceId as Id, Parent.Id as ParentId FROM BisCore.element";
    const dbs = [imodel1, imodel2, imodel3, imodel4, imodel5];
    const pendingRowCount = [];
    for (const db of dbs) {
      const reader = db.createQueryReader(`SELECT COUNT(*) FROM (${query})`);
      if (await reader.step())
        pendingRowCount.push(reader.current[0] as number);
    }

    const rowCounts = pendingRowCount;
    const expected = [46, 62, 7, 7, 28];
    expect(rowCounts.length).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      expect(rowCounts[i]).toBe(expected[i]);
    }
    // verify row per page
    for (const db of dbs) {
      const i = dbs.indexOf(db);
      const rowPerPage = getRowPerPage(pageSize, expected[i]);
      for (let k = 0; k < rowPerPage.length; k++) {
        const result = await db.createQueryReader(query, undefined, { limit: { count: pageSize, offset: k * pageSize } }).toArray();
        expect(result.length).toBe(rowPerPage[k]);
      }
    }

    // verify async iterator
    for (const db of dbs) {
      const resultSet = [];
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      for await (const queryRow of db.createQueryReader(query, undefined, { rowFormat: QueryRowFormat.UseJsPropertyNames })) {
        const row = queryRow.toRow();
        resultSet.push(row);
        expect(Reflect.has(row, "id")).toBe(true);
        if (Reflect.ownKeys(row).length > 1) {
          expect(Reflect.has(row, "parentId")).toBe(true);
          const parentId: string = row.parentId;
          expect(parentId.startsWith("0x")).toBe(true);
        }
        const id: string = row.id;
        expect(id.startsWith("0x")).toBe(true);
      }
      const entry = dbs.indexOf(db);
      expect(rowCounts[entry]).toBe(resultSet.length);
    }
  });

  it("executes spatial geometry queries on ConcurrentQuery workers from frontend", async () => {
    // Experimental opt-in is enforced on frontend RPC queries by default.
    await expect(
      imodel1.createQueryReader("SELECT COUNT(*) FROM GeomVLib.Capabilities(NULL)").toArray(),
    ).rejects.toThrow(/experimental feature/i);
    await expect(
      imodel1.createQueryReader("SELECT ST_AsText(ST_GeomFromText('POINT(1 2)')) FROM BisCore.Subject LIMIT 1").toArray(),
    ).rejects.toThrow(/experimental feature/i);

    // Standalone ST_* and GeomVLib.Capabilities work via frontend createQueryReader with ECSQLOPTIONS.
    const wktRows = await imodel1.createQueryReader(
      "SELECT ST_AsText(ST_GeomFromText('POINT(1 2)')) AS Wkt FROM BisCore.Subject LIMIT 1 ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES",
      undefined,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    ).toArray();
    expect(wktRows).toHaveLength(1);
    expect(wktRows[0].Wkt).toBe("POINT(1 2)");

    const capRows = await imodel1.createQueryReader(
      `SELECT Name FROM GeomVLib.Capabilities(NULL)
       WHERE Name IN ('GeomVLib.Nearest2d', 'GeomVLib.RayHits', 'GeomVLib.Corridor', 'ST_AsGeoJSON', 'ST_Transform')
       ORDER BY Name ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES`,
      undefined,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    ).toArray();
    expect(capRows.map((row) => row.Name)).toEqual([
      "GeomVLib.Corridor", "GeomVLib.Nearest2d", "GeomVLib.RayHits", "ST_AsGeoJSON", "ST_Transform",
    ]);

    // Find a spatially-located 3D element in test.bim and run a CTE + ElementGeometry + Candidates3d query over RPC.
    const elemRows = await imodel1.createQueryReader(
      "SELECT e.ECInstanceId AS Id FROM BisCore.SpatialElement e JOIN BisCore.GeometricModel3d m ON m.ECInstanceId = e.Model.Id WHERE e.GeometryStream IS NOT NULL AND m.IsTemplate = false LIMIT 1",
      undefined,
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    ).toArray();
    expect(elemRows).toHaveLength(1);
    const elemId = elemRows[0].Id as Id64String;

    const cteSql = `
      WITH g AS (
        SELECT ElementId, FrameId, CoordinateDimension, BBox
        FROM GeomVLib.ElementGeometry(:id)
      )
      SELECT g.ElementId, g.FrameId, g.CoordinateDimension, COUNT(c.ElementId) AS CandCount
      FROM g, GeomVLib.Candidates3d(g.BBox, 0.0) c
      WHERE c.ElementId = g.ElementId
      GROUP BY g.ElementId, g.FrameId, g.CoordinateDimension
      ECSQLOPTIONS ENABLE_EXPERIMENTAL_FEATURES
    `;
    const cteRows = await imodel1.createQueryReader(
      cteSql,
      new QueryBinder().bindId("id", elemId),
      { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
    ).toArray();
    expect(cteRows).toHaveLength(1);
    expect(cteRows[0].ElementId).toBe(elemId);
    expect(cteRows[0].FrameId).toBe("spatial3d");
    expect(cteRows[0].CoordinateDimension).toBe(3);
    expect(cteRows[0].CandCount).toBe(1);

    // Check the same result across concurrent RPC requests.
    const parallel = await Promise.all(
      Array.from({ length: 6 }, async () =>
        imodel1.createQueryReader(
          cteSql,
          new QueryBinder().bindId("id", elemId),
          { rowFormat: QueryRowFormat.UseECSqlPropertyNames },
        ).toArray(),
      ),
    );
    for (const rows of parallel) {
      expect(rows).toHaveLength(1);
      expect(rows[0].ElementId).toBe(elemId);
      expect(rows[0].CandCount).toBe(cteRows[0].CandCount);
    }
  });
});
