/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { BriefcaseDb, BriefcaseManager, ChannelControl, CloudSqlite, DrawingCategory, IModelHost, LineStyle, SchemaSync, SnapshotDb } from "@itwin/core-backend";
import { HubMock } from "@itwin/core-backend/lib/cjs/internal/HubMock";
import { IModelTestUtils, KnownTestLocations, withEditTxn } from "@itwin/core-backend/lib/cjs/test";
import { AccessToken, DbConflictResolution, Guid, GuidString, Id64, Id64String } from "@itwin/core-bentley";
import { BriefcaseIdValue, Code, ElementProps, ExternalSourceAspectProps, IModel, QueryBinder, RelationshipProps } from "@itwin/core-common";
import { assert, expect } from "chai";
import { Suite } from "mocha";
import { AzuriteTest } from "./AzuriteTest";

const storageType = "azure";

async function initializeContainer(containerProps: { containerId: string, isPublic?: boolean, baseUri: string }) {
  await AzuriteTest.Sqlite.createAzContainer(containerProps);
  const accessToken = await CloudSqlite.requestToken({ ...containerProps });
  await SchemaSync.CloudAccess.initializeDb({ ...containerProps, accessToken, storageType });
  return { ...containerProps, accessToken, storageType } as const;
}

type TestContainerProps = Awaited<ReturnType<typeof initializeContainer>>;

interface TestIModel {
  containerProps: TestContainerProps;
  iTwinId: string;
  iModelId: string;
}

/**
 * Full-stack concurrency tests for the SchemaSync element-reservation feature.
 *
 * Unlike the standalone unit tests (SchemaSyncDb.test.ts / SchemaSyncElementReservation.test.ts),
 * these run against an Azurite-emulated cloud container so that the CloudSqlite write-lock actually
 * serializes concurrent reservations from multiple briefcases (simulated users).
 */
describe("SchemaSync element reservations (concurrent users)", function (this: Suite) {
  this.timeout(0);

  const openBriefcases: BriefcaseDb[] = [];
  let containerSeq = 0;

  before(async () => {
    IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
    AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;
  });

  after(async () => {
    IModelHost.authorizationClient = undefined;
  });

  beforeEach(() => {
    HubMock.startup("schemaSyncReservations", KnownTestLocations.outputDir);
  });

  afterEach(() => {
    for (const bc of openBriefcases) {
      try {
        bc.close();
      } catch {
        // best-effort cleanup
      }
    }
    openBriefcases.length = 0;
    HubMock.shutdown();
  });

  // Create a fresh iModel + a fresh, uniquely-named SchemaSync container for a single test.
  const createTestIModel = async (): Promise<TestIModel> => {
    const containerId = `imodel-sync-reservations-${++containerSeq}`;
    const containerProps = await initializeContainer({ baseUri: AzuriteTest.baseUri, containerId });
    const iTwinId = Guid.createValue();
    const version0 = IModelTestUtils.prepareOutputFile("schemaSyncReservations", `${containerId}.bim`);
    SnapshotDb.createEmpty(version0, { rootSubject: { name: "reservationTest" } }).close();
    const iModelId = await HubMock.createNewIModel({ accessToken: "admin token", iTwinId, version0, iModelName: containerId });
    return { containerProps, iTwinId, iModelId };
  };

  const openBriefcase = async (ctx: TestIModel, accessToken: AccessToken, cacheName: string): Promise<BriefcaseDb> => {
    const bcProps = await BriefcaseManager.downloadBriefcase({ iModelId: ctx.iModelId, iTwinId: ctx.iTwinId, accessToken });
    const bc = await BriefcaseDb.open(bcProps);
    SchemaSync.setTestCache(bc, cacheName);
    bc.channels.addAllowedChannel(ChannelControl.sharedChannelName);
    openBriefcases.push(bc);
    return bc;
  };

  // Enable SchemaSync on the very first briefcase. `initializeForIModel` pushes the enabling changeset
  // and (correctly) re-initializes this briefcase's SynchronousChannel.Reservations, so `first` can reserve immediately.
  const enableSchemaSyncOnFirst = async (first: BriefcaseDb, ctx: TestIModel): Promise<void> => {
    await SchemaSync.initializeForIModel({ iModel: first, containerProps: ctx.containerProps });
    assert.isTrue(SchemaSync.isEnabled(first));
  };

  // Enable SchemaSync on another briefcase by pulling the enabling changeset.
  const enableSchemaSyncViaPull = async (bc: BriefcaseDb, accessToken: AccessToken): Promise<void> => {
    await bc.pullChanges({ accessToken });
    assert.isTrue(SchemaSync.isEnabled(bc));
  };

  // A DrawingCategory reservation identity. Using the same `name` yields the same Code (for conflict tests).
  const catReservation = (bc: BriefcaseDb, federationGuid: GuidString, name: string) => ({
    federationGuid,
    classFullName: DrawingCategory.classFullName,
    code: DrawingCategory.createCode(bc, IModel.dictionaryId, name),
  });

  // A LineStyle reservation identity. Using the same `name` yields the same Code (for conflict tests).
  const styleReservation = (bc: BriefcaseDb, federationGuid: GuidString, name: string) => ({
    federationGuid,
    classFullName: LineStyle.classFullName,
    code: LineStyle.createCode(bc, IModel.dictionaryId, name),
  });

  // Insert a DrawingCategory whose federationGuid was previously reserved. The insert hook resolves the
  // reservation and forces the element id to be the reserved id. Returns that id.
  const insertReservedCategory = async (bc: BriefcaseDb, federationGuid: GuidString, name: string): Promise<Id64String> => {
    await bc.locks.acquireLocks({ shared: IModel.dictionaryId });
    return withEditTxn(bc, (txn) => txn.insertElement({
      classFullName: DrawingCategory.classFullName,
      model: IModel.dictionaryId,
      code: DrawingCategory.createCode(bc, IModel.dictionaryId, name),
      federationGuid,
    }));
  };

  // Insert a LineStyle whose federationGuid was previously reserved. The insert hook resolves the
  // reservation and forces the element id to be the reserved id. Returns that id.
  const insertReservedLineStyle = async (bc: BriefcaseDb, federationGuid: GuidString, name: string): Promise<Id64String> => {
    await bc.locks.acquireLocks({ shared: IModel.dictionaryId });
    return withEditTxn(bc, (txn) => txn.insertElement({
      classFullName: LineStyle.classFullName,
      model: IModel.dictionaryId,
      code: LineStyle.createCode(bc, IModel.dictionaryId, name),
      federationGuid,
    }));
  };

  const isReservedId = (id: Id64String) => Id64.getBriefcaseId(id) === BriefcaseIdValue.SchemaSyncElementReserved;

  describe("container-level concurrency", () => {
    it("allocates distinct, contiguous ids when two briefcases reserve different definitions concurrently", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guidA = Guid.createValue();
      const guidB = Guid.createValue();

      // Both reserves race for the container write lock; the lock serializes them.
      await Promise.all([
        b1.reservations.reserveElements({ elements: [styleReservation(b1, guidA, "PT-A")] }),
        b2.reservations.reserveElements({ elements: [styleReservation(b2, guidB, "PT-B")] }),
      ]);

      const idA = await insertReservedLineStyle(b1, guidA, "PT-A");
      const idB = await insertReservedLineStyle(b2, guidB, "PT-B");

      expect(idA).to.not.equal(idB);
      expect(isReservedId(idA)).to.be.true;
      expect(isReservedId(idB)).to.be.true;
      // The two reservations came from a single shared counter, so their local ids are adjacent.
      expect(Math.abs(Id64.getLocalId(idA) - Id64.getLocalId(idB))).to.equal(1);
    });

    it("is idempotent when two briefcases reserve the same identity concurrently", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");
      const guid = Guid.createValue();

      // Same federationGuid + class + code from both users: whole batch must converge on one reservation.
      await Promise.all([
        b1.reservations.reserveElements({ elements: [catReservation(b1, guid, "Shared-Cat")] }),
        b2.reservations.reserveElements({ elements: [catReservation(b2, guid, "Shared-Cat")] }),
      ]);

      // Both briefcases now see the reservation
      expect(b1.reservations.needsElementReservation(guid)).to.be.false;
      expect(b2.reservations.needsElementReservation(guid)).to.be.false;

      // Only one element id was allocated: inserting on either briefcase yields the same reserved id.
      const id1 = await insertReservedCategory(b1, guid, "Shared-Cat");
      const id2 = await insertReservedCategory(b2, guid, "Shared-Cat");
      expect(isReservedId(id1)).to.be.true;
      expect(id1).to.equal(id2);
    });

    it("rejects one caller when two briefcases reserve the same Code for different definitions", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guidA = Guid.createValue();
      const guidB = Guid.createValue();

      // Different federationGuids but the SAME Code ("Dup-Cat"). The container enforces Code uniqueness,
      // so exactly one caller wins and the other is rejected.
      const results = await Promise.allSettled([
        b1.reservations.reserveElements({ elements: [catReservation(b1, guidA, "Dup-Cat")] }),
        b2.reservations.reserveElements({ elements: [catReservation(b2, guidB, "Dup-Cat")] }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).to.have.length(1);
      expect(rejected).to.have.length(1);

      // Exactly one of the two federationGuids ended up reserved.
      await b1.initializeSharedElementReservations();
      const reservedA = !b1.reservations.needsElementReservation(guidA);
      const reservedB = !b1.reservations.needsElementReservation(guidB);
      expect(reservedA).to.not.equal(reservedB);
    });

    it("preserves counter integrity under concurrent batch reservations", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const batch1 = [0, 1, 2].map((i) => ({ guid: Guid.createValue(), name: `Batch1-Cat-${i}` }));
      const batch2 = [0, 1, 2].map((i) => ({ guid: Guid.createValue(), name: `Batch2-Cat-${i}` }));

      await Promise.all([
        b1.reservations.reserveElements({ elements: batch1.map((e) => catReservation(b1, e.guid, e.name)) }),
        b2.reservations.reserveElements({ elements: batch2.map((e) => catReservation(b2, e.guid, e.name)) }),
      ]);

      const ids: Id64String[] = [];
      for (const e of batch1)
        ids.push(await insertReservedCategory(b1, e.guid, e.name));
      for (const e of batch2)
        ids.push(await insertReservedCategory(b2, e.guid, e.name));

      const localIds = ids.map((id) => Id64.getLocalId(id));
      // No lost updates: 6 distinct, gap-free local ids from the single shared counter.
      expect(new Set(localIds).size).to.equal(localIds.length);
      // There are 6 ids, so the range (max - min) must be 5. Each category insert triggers a second insert for its default subcategory,
      // so the range is actually 10 (5 * 2).
      expect(Math.max(...localIds) - Math.min(...localIds)).to.equal((localIds.length - 1) * 2);
      ids.forEach((id) => expect(isReservedId(id)).to.be.true);
    });

    it("makes a reservation visible to another briefcase without pulling changesets", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guidA = Guid.createValue();
      await b1.reservations.reserveElements({ elements: [catReservation(b1, guidA, "Visible-Cat")] });

      // b2 learns about the reservation straight from the container (fresh sync), no changeset involved.
      await b2.initializeSharedElementReservations();
      expect(b2.reservations.needsElementReservation(guidA)).to.be.false;
      expect(b2.reservations.needsElementReservation(Guid.createValue())).to.be.true;
    });
  });

  describe("end-to-end id-collision avoidance", () => {
    it("gives independently-reserved definitions globally-unique ids across briefcases", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guidA = Guid.createValue();
      const guidB = Guid.createValue();

      // b1 reserves + inserts + pushes.
      await b1.reservations.reserveElements({ elements: [catReservation(b1, guidA, "Cat-A")] });
      const idA = await insertReservedCategory(b1, guidA, "Cat-A");
      await b1.pushChanges({ accessToken: "token 1", description: "insert Cat-A" });

      // b2 pulls b1's change, then reserves + inserts + pushes its own definition.
      await b2.pullChanges({ accessToken: "token 2" });
      expect(b2.elements.tryGetElementProps(idA)).to.not.be.undefined;
      await b2.reservations.reserveElements({ elements: [catReservation(b2, guidB, "Cat-B")] });
      const idB = await insertReservedCategory(b2, guidB, "Cat-B");
      await b2.pushChanges({ accessToken: "token 2", description: "insert Cat-B" });

      // b1 pulls b2's change; both definitions coexist with distinct reserved ids and no code/id conflict.
      await b1.pullChanges({ accessToken: "token 1" });
      expect(idA).to.not.equal(idB);
      expect(isReservedId(idA)).to.be.true;
      expect(isReservedId(idB)).to.be.true;
      expect(b1.elements.tryGetElementProps(idB)).to.not.be.undefined;
    });

    it("resolves the same reserved id on every briefcase for a shared definition", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guid = Guid.createValue();

      // b1 reserves + inserts the definition; the element takes the reserved id.
      await b1.reservations.reserveElements({ elements: [catReservation(b1, guid, "Shared-Def")] });
      const idOnB1 = await insertReservedCategory(b1, guid, "Shared-Def");
      expect(isReservedId(idOnB1)).to.be.true;

      // Before pulling b1's change, b2 re-reserves the same identity idempotently and would insert with the
      // SAME reserved id — proving both users pick the same id, so their offline inserts cannot collide.
      await b2.reservations.reserveElements({ elements: [catReservation(b2, guid, "Shared-Def")] });
      const idOnB2 = await insertReservedCategory(b2, guid, "Shared-Def");
      expect(idOnB2).to.equal(idOnB1);

      // Both briefcases now have the same reserved id for the shared definition - no conflicts should occur.
      await b1.pushChanges({ accessToken: "token 1", description: "insert Shared-Def" });
      await b2.pushChanges({ accessToken: "token 2", description: "insert Shared-Def" });

      // Both briefcases converge on the single shared element with no id/code conflict.
      await b1.pullChanges({ accessToken: "token 1" });
      expect(b1.elements.tryGetElementProps(idOnB1)).to.not.be.undefined;
      expect(b2.elements.tryGetElementProps(idOnB2)).to.not.be.undefined;
    });

    it("resolves a shared definition when the briefcases push in the opposite order", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guid = Guid.createValue();

      // Both briefcases reserve + insert the same definition offline; they resolve the same reserved id.
      await b1.reservations.reserveElements({ elements: [catReservation(b1, guid, "Shared-Def")] });
      const sharedId = await insertReservedCategory(b1, guid, "Shared-Def");
      await b2.reservations.reserveElements({ elements: [catReservation(b2, guid, "Shared-Def")] });
      expect(await insertReservedCategory(b2, guid, "Shared-Def")).to.equal(sharedId);

      // Opposite of the previous test: b2 pushes first, then b1 rebases its identical insert on top.
      // Whichever briefcase pushes second hits the benign reserved-id PRIMARY KEY conflict that is skipped.
      await b2.pushChanges({ accessToken: "token 2", description: "insert Shared-Def" });
      await b1.pushChanges({ accessToken: "token 1", description: "insert Shared-Def" });

      // Both briefcases converge on the single shared element with no id/code conflict.
      await b2.pullChanges({ accessToken: "token 2" });
      expect(b1.elements.tryGetElementProps(sharedId)).to.not.be.undefined;
      expect(b2.elements.tryGetElementProps(sharedId)).to.not.be.undefined;
    });

    it("merges concurrent inserts of multiple shared definitions", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const defs = [0, 1, 2].map((i) => ({ guid: Guid.createValue(), name: `Multi-Def-${i}` }));

      // Both briefcases reserve + insert the SAME batch of definitions, offline from each other.
      await b1.reservations.reserveElements({ elements: defs.map((d) => catReservation(b1, d.guid, d.name)) });
      await b2.reservations.reserveElements({ elements: defs.map((d) => catReservation(b2, d.guid, d.name)) });

      const ids: Id64String[] = [];
      for (const d of defs)
        ids.push(await insertReservedCategory(b1, d.guid, d.name));
      for (let i = 0; i < defs.length; i++)
        expect(await insertReservedCategory(b2, defs[i].guid, defs[i].name)).to.equal(ids[i]);

      await b1.pushChanges({ accessToken: "token 1", description: "b1 insert batch" });
      // b2 rebases its identical batch on top of b1's; every reserved-id insert conflict is skipped.
      await b2.pushChanges({ accessToken: "token 2", description: "b2 insert batch" });

      await b1.pullChanges({ accessToken: "token 1" });
      for (const id of ids) {
        expect(isReservedId(id)).to.be.true;
        expect(b1.elements.tryGetElementProps(id)).to.not.be.undefined;
        expect(b2.elements.tryGetElementProps(id)).to.not.be.undefined;
      }
    });

    it("keeps independently-reserved definitions while skipping the shared reserved-id conflict", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const shared = Guid.createValue();
      const ownB1 = Guid.createValue();
      const ownB2 = Guid.createValue();

      // Both briefcases reserve the shared definition; each also reserves its own distinct one.
      await b1.reservations.reserveElements({ elements: [catReservation(b1, shared, "Shared"), catReservation(b1, ownB1, "Own-B1")] });
      await b2.reservations.reserveElements({ elements: [catReservation(b2, shared, "Shared"), catReservation(b2, ownB2, "Own-B2")] });

      const sharedIdB1 = await insertReservedCategory(b1, shared, "Shared");
      const ownIdB1 = await insertReservedCategory(b1, ownB1, "Own-B1");
      await b1.pushChanges({ accessToken: "token 1", description: "b1 shared + own" });

      const sharedIdB2 = await insertReservedCategory(b2, shared, "Shared");
      const ownIdB2 = await insertReservedCategory(b2, ownB2, "Own-B2");
      expect(sharedIdB2).to.equal(sharedIdB1);
      expect(ownIdB2).to.not.equal(ownIdB1);

      // b2 rebases: the shared reserved-id insert conflicts (skipped), while its own insert lands cleanly.
      await b2.pushChanges({ accessToken: "token 2", description: "b2 shared + own" });

      // Every definition survives on both briefcases: the shared one and each briefcase's own.
      await b1.pullChanges({ accessToken: "token 1" });
      for (const id of [sharedIdB1, ownIdB1, ownIdB2]) {
        expect(b1.elements.tryGetElementProps(id)).to.not.be.undefined;
        expect(b2.elements.tryGetElementProps(id)).to.not.be.undefined;
      }
    });

    it("aborts the rebase when two briefcases mint the same ordinary (unreserved) ElementId", async () => {
      // Reservations exist precisely to hand out globally-unique ids. When that coordination is bypassed
      // and two briefcases independently force the SAME ordinary ElementId, the second push must NOT be
      // silently skipped the way a reserved-id conflict is - it is a genuine divergence, so the rebase aborts.
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      // An ordinary id outside the reserved range (briefcase id 500 is never assigned to these briefcases).
      const collidingId = Id64.fromLocalAndBriefcaseIds(1, 500);
      expect(isReservedId(collidingId)).to.be.false;

      // No federationGuid => no reservation gate; forceUseId pins both inserts to the same id.
      const insertForcedLineStyle = async (bc: BriefcaseDb, name: string): Promise<void> => {
        await bc.locks.acquireLocks({ shared: IModel.dictionaryId });
        withEditTxn(bc, (txn) => txn.insertElement({
          classFullName: LineStyle.classFullName,
          model: IModel.dictionaryId,
          code: LineStyle.createCode(bc, IModel.dictionaryId, name),
          id: collidingId,
        }, { forceUseId: true }));
      };

      await insertForcedLineStyle(b1, "Collide-A");
      await b1.pushChanges({ accessToken: "token 1", description: "b1 insert" });

      await insertForcedLineStyle(b2, "Collide-B");

      // b2 rebases its insert on top of b1's; the non-reserved PRIMARY KEY conflict aborts the rebase.
      let error: Error | undefined;
      try {
        await b2.pushChanges({ accessToken: "token 2", description: "b2 insert" });
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).to.equal("PRIMARY KEY insert conflict. Aborting rebase.");
    });

    it("keeps one copy of the aspects and relationships of a reserved element inserted by two briefcases", async () => {
      const ctx = await createTestIModel();
      const a = await openBriefcase(ctx, "token 1", "briefcase1");
      const b = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(a, ctx);
      await enableSchemaSyncViaPull(b, "token 2");

      const element: ElementProps & { federationGuid: GuidString } = {
        classFullName: "BisCore:DefinitionContainer",
        model: IModel.dictionaryId,
        code: Code.createEmpty(),
        federationGuid: Guid.createValue(),
      };

      const insertAs = async (db: BriefcaseDb): Promise<Id64String> => {
        await db.locks.acquireLocks({ shared: IModel.dictionaryId });
        await db.reservations.reserveElements({ elements: [element] });

        return withEditTxn(db, "insert reserved element", (txn) => {
          const id = txn.insertElement({ ...element });
          const aspect: ExternalSourceAspectProps = {
            classFullName: "BisCore:ExternalSourceAspect",
            element: { id, relClassName: "BisCore:ElementOwnsExternalSourceAspects" },
            scope: { id: IModel.rootSubjectId },
            identifier: "x",
            kind: "Element",
          };
          txn.insertAspect(aspect);
          const relationship: RelationshipProps = {
            classFullName: "BisCore:ElementGroupsMembers",
            sourceId: id,
            targetId: IModel.dictionaryId,
          };
          txn.insertRelationship(relationship);
          return id;
        });
      };

      const count = async (db: BriefcaseDb, id: Id64String, sql: string): Promise<number> => {
        for await (const row of db.createQueryReader(sql, QueryBinder.from([id])))
          return row[0] as number;
        return 0;
      };
      const countAspects = async (db: BriefcaseDb, id: Id64String) =>
        count(db, id, "SELECT COUNT(*) FROM BisCore.ExternalSourceAspect WHERE Element.Id = ?");
      const countRelationships = async (db: BriefcaseDb, id: Id64String) =>
        count(db, id, "SELECT COUNT(*) FROM BisCore.ElementGroupsMembers WHERE SourceECInstanceId = ?");

      const elementId = await insertAs(a);
      expect(await insertAs(b)).to.equal(elementId);

      expect(a.locks.holdsExclusiveLock(elementId)).to.be.true;
      expect(b.locks.holdsExclusiveLock(elementId)).to.be.true;

      await a.pushChanges({ accessToken: "token 1", description: "A inserts" });
      await b.pullChanges({ accessToken: "token 2" });
      await b.pushChanges({ accessToken: "token 2", description: "B inserts" });
      await a.pullChanges({ accessToken: "token 1" });

      for (const db of [a, b]) {
        expect(await countAspects(db, elementId)).to.equal(1);
        expect(await countRelationships(db, elementId)).to.equal(1);
      }
    });

    describe("aspects and relationships of a shared reserved element", () => {
      interface Dependents {
        /** The identifiers of the ExternalSourceAspects to add to the element. */
        aspects: string[];
        /** The elements to relate the element to, as the source of an ElementGroupsMembers relationship. */
        members: Id64String[];
        /** The elements to relate to the element, as the target of an ElementGroupsMembers relationship. */
        groups: Id64String[];
      }

      const setup = async () => {
        const ctx = await createTestIModel();
        const a = await openBriefcase(ctx, "token 1", "briefcase1");
        const b = await openBriefcase(ctx, "token 2", "briefcase2");
        await enableSchemaSyncOnFirst(a, ctx);
        await enableSchemaSyncViaPull(b, "token 2");
        const element: ElementProps & { federationGuid: GuidString } = {
          classFullName: "BisCore:DefinitionContainer",
          model: IModel.dictionaryId,
          code: Code.createEmpty(),
          federationGuid: Guid.createValue(),
        };
        return { a, b, element };
      };

      const insertAs = async (db: BriefcaseDb, element: ElementProps, dependents: Dependents): Promise<Id64String> => {
        await db.locks.acquireLocks({ shared: IModel.dictionaryId });
        await db.reservations.reserveElements({ elements: [element as ElementProps & { federationGuid: GuidString }] });
        return withEditTxn(db, "insert reserved element", (txn) => {
          const id = txn.insertElement({ ...element });
          for (const identifier of dependents.aspects) {
            txn.insertAspect({
              classFullName: "BisCore:ExternalSourceAspect",
              element: { id, relClassName: "BisCore:ElementOwnsExternalSourceAspects" },
              scope: { id: IModel.rootSubjectId },
              identifier,
              kind: "Element",
            } as ExternalSourceAspectProps);
          }
          for (const targetId of dependents.members)
            txn.insertRelationship({ classFullName: "BisCore:ElementGroupsMembers", sourceId: id, targetId });
          for (const sourceId of dependents.groups)
            txn.insertRelationship({ classFullName: "BisCore:ElementGroupsMembers", sourceId, targetId: id });
          return id;
        });
      };

      const query = async (db: BriefcaseDb, sql: string, id: Id64String): Promise<string[]> => {
        const values: string[] = [];
        for await (const row of db.createQueryReader(sql, QueryBinder.from([id])))
          values.push(row[0] as string);
        return values.sort();
      };
      const dependentsOf = async (db: BriefcaseDb, id: Id64String): Promise<Dependents> => ({
        aspects: await query(db, "SELECT Identifier FROM BisCore.ExternalSourceAspect WHERE Element.Id = ?", id),
        members: await query(db, "SELECT TargetECInstanceId FROM BisCore.ElementGroupsMembers WHERE SourceECInstanceId = ?", id),
        groups: await query(db, "SELECT SourceECInstanceId FROM BisCore.ElementGroupsMembers WHERE TargetECInstanceId = ?", id),
      });

      // A pushes first; B rebases onto A's changeset and pushes; A pulls B's changeset.
      const pushAThenB = async (a: BriefcaseDb, b: BriefcaseDb) => {
        await a.pushChanges({ accessToken: "token 1", description: "A inserts" });
        await b.pullChanges({ accessToken: "token 2" });
        await b.pushChanges({ accessToken: "token 2", description: "B inserts" });
        await a.pullChanges({ accessToken: "token 1" });
      };

      it("keeps one copy of identical relationships whichever end is the reserved element", async () => {
        const { a, b, element } = await setup();
        const dependents: Dependents = { aspects: ["x"], members: [IModel.dictionaryId], groups: [IModel.rootSubjectId] };
        const id = await insertAs(a, element, dependents);
        expect(await insertAs(b, element, dependents)).to.equal(id);

        await pushAThenB(a, b);

        for (const db of [a, b])
          expect(await dependentsOf(db, id)).to.deep.equal(dependents);
      });

      it("keeps the aspects and relationships that differ between the briefcases", async () => {
        const { a, b, element } = await setup();
        const id = await insertAs(a, element, { aspects: ["x"], members: [IModel.dictionaryId], groups: [] });
        expect(await insertAs(b, element, { aspects: ["x", "y"], members: [IModel.dictionaryId, IModel.rootSubjectId], groups: [IModel.rootSubjectId] })).to.equal(id);

        await pushAThenB(a, b);

        const expected: Dependents = { aspects: ["x", "y"], members: [IModel.dictionaryId, IModel.rootSubjectId].sort(), groups: [IModel.rootSubjectId] };
        for (const db of [a, b])
          expect(await dependentsOf(db, id)).to.deep.equal(expected);
      });

      it("keeps both copies when a briefcase inserts the same aspect twice", async () => {
        // Only copies from different briefcases are collapsed - a briefcase's own repeated inserts are left alone.
        const { a, b, element } = await setup();
        const id = await insertAs(a, element, { aspects: ["x"], members: [], groups: [] });
        expect(await insertAs(b, element, { aspects: ["y", "y"], members: [], groups: [] })).to.equal(id);

        await pushAThenB(a, b);

        for (const db of [a, b])
          expect((await dependentsOf(db, id)).aspects).to.deep.equal(["x", "y", "y"]);
      });

      it("skips the duplicates without reporting them to conflict handlers", async () => {
        const { a, b, element } = await setup();
        const dependents: Dependents = { aspects: ["x"], members: [IModel.dictionaryId], groups: [] };
        const id = await insertAs(a, element, dependents);
        await insertAs(b, element, dependents);

        // Aborting on any conflict for the shared rows proves none of them reach a handler.
        const sharedTables = ["bis_Element", "bis_ElementMultiAspect", "bis_ElementRefersToElements"];
        const conflicts: string[] = [];
        b.txns.rebaser.addConflictHandler({
          id: "reject-shared-rows",
          handler: (args) => {
            if (!sharedTables.includes(args.tableName))
              return undefined;
            conflicts.push(`${args.tableName}:${args.opcode}:${args.cause}`);
            return DbConflictResolution.Abort;
          },
        });

        await a.pushChanges({ accessToken: "token 1", description: "A inserts" });
        await b.pullChanges({ accessToken: "token 2" });

        expect(conflicts).to.deep.equal([]);
        expect(await dependentsOf(b, id)).to.deep.equal(dependents);
      });
    });
  });

  describe("write-lock contention", () => {
    it("serializes concurrent reservations from three briefcases with no lost ids", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      const b3 = await openBriefcase(ctx, "token 3", "briefcase3");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");
      await enableSchemaSyncViaPull(b3, "token 3");

      const entries = [
        { bc: b1, guid: Guid.createValue(), name: "Contend-A" },
        { bc: b2, guid: Guid.createValue(), name: "Contend-B" },
        { bc: b3, guid: Guid.createValue(), name: "Contend-C" },
      ];

      // Three users hammer the write lock at once; all must succeed exactly once.
      await Promise.all(entries.map(async (e) => e.bc.reservations.reserveElements({ elements: [styleReservation(e.bc, e.guid, e.name)] })));

      const ids: Id64String[] = [];
      for (const e of entries)
        ids.push(await insertReservedLineStyle(e.bc, e.guid, e.name));

      const localIds = ids.map((id) => Id64.getLocalId(id));
      expect(new Set(localIds).size).to.equal(3);
      expect(Math.max(...localIds) - Math.min(...localIds)).to.equal(2);
      ids.forEach((id) => expect(isReservedId(id)).to.be.true);
    });
  });

  // A briefcase that gets SchemaSync enabled by a *pull* (rather than by `initializeForIModel`) must have its
  // reservations re-initialized automatically: it was created as a no-op at open, before SchemaSync was enabled.
  // `IModelDb.pullChanges` detects that transition and rebuilds the control.
  describe("pull that enables SchemaSync activates the SynchronousChannel.Reservations", () => {
    it("reserves through a briefcase that enabled SchemaSync via pull", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      // Sanity check: b2 has no reservations yet, and its control is a no-op because SchemaSync was not enabled at open.
      // This is expected as b2 is not be writable yet: an **exclusive** schema lock was required by b1's enabling changeset,
      // therefore b2 can only acquire a **shared** schema lock (needed for _any_ edit) after pulling said changeset
      const guid = Guid.createValue();
      expect(b2.reservations.needsElementReservation(guid)).to.be.false;

      // The pull should reinitialize b2's control, so it reports the definition as needing a reservation...
      await enableSchemaSyncViaPull(b2, "token 2");
      expect(b2.reservations.needsElementReservation(guid)).to.be.true;

      // ...and reserveElements reaches the container, so b1 sees the reservation after a fresh sync.
      await b2.reservations.reserveElements({ elements: [catReservation(b2, guid, "Pull-Cat")] });
      await b1.initializeSharedElementReservations();
      expect(b1.reservations.needsElementReservation(guid)).to.be.false;
    });

    it("uses the reserved id when inserting through a pull-enabled briefcase", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      const b2 = await openBriefcase(ctx, "token 2", "briefcase2");
      await enableSchemaSyncOnFirst(b1, ctx);
      await enableSchemaSyncViaPull(b2, "token 2");

      const guid = Guid.createValue();
      // The rebuilt control makes the insert hook resolve the reservation and force the reserved id.
      await b2.reservations.reserveElements({ elements: [catReservation(b2, guid, "Pull-Insert-Cat")] });
      const id = await insertReservedCategory(b2, guid, "Pull-Insert-Cat");
      expect(isReservedId(id)).to.be.true;
    });
  });

  describe("explicit-federationGuid gating", () => {
    it("rejects inserting an element with an explicit, unreserved federationGuid", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      await enableSchemaSyncOnFirst(b1, ctx);

      // No reservation made: inserting a DrawingCategory with an explicit federationGuid must be rejected.
      await b1.locks.acquireLocks({ shared: IModel.dictionaryId });
      const guid = Guid.createValue();
      expect(() => withEditTxn(b1, (txn) => txn.insertElement({
        classFullName: DrawingCategory.classFullName,
        model: IModel.dictionaryId,
        code: DrawingCategory.createCode(b1, IModel.dictionaryId, "Unreserved-Cat"),
        federationGuid: guid,
      }))).to.throw(/reservation/i);
    });

    it("inserts freely when no federationGuid is explicitly set", async () => {
      const ctx = await createTestIModel();
      const b1 = await openBriefcase(ctx, "token 1", "briefcase1");
      await enableSchemaSyncOnFirst(b1, ctx);

      // No explicit federationGuid => ordinary element => not gated => inserts with an ordinary briefcase id.
      await b1.locks.acquireLocks({ shared: IModel.dictionaryId });
      const id = withEditTxn(b1, (txn) => txn.insertElement({
        classFullName: DrawingCategory.classFullName,
        model: IModel.dictionaryId,
        code: DrawingCategory.createCode(b1, IModel.dictionaryId, "Free-Cat"),
      }));
      expect(isReservedId(id)).to.be.false;
    });
  });
});
