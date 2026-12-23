/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import { IModelTestUtils } from "./IModelTestUtils";
import {
  EditableWorkspaceContainer, EditableWorkspaceDb, IModelHost, SettingsContainer, SettingsPriority, StandaloneDb, withEditTxn, Workspace, WorkspaceDbCloudProps, WorkspaceDbLoadError, WorkspaceEditor,
} from "@itwin/core-backend";
import { Guid, OpenMode } from "@itwin/core-bentley";
import { AzuriteTest } from "./AzuriteTest";

/** Example code organized as tests to make sure that it builds and runs successfully. */
describe("Workspace Examples", () => {
  let iModel: StandaloneDb;

  before(async () => {
    iModel = IModelTestUtils.openIModelForWrite("test.bim", { copyFilename: "WorkspaceExamples.bim" });
  });

  after(() => {
    iModel.close();
  });

  /**
   * One example for docs/learning/backend/Workspace.md: LandscapePro, an application that adds trees to an iModel.
   * The organization is Acme Landscaping. Its iTwin is Riverside Park. The iModel is North Lawn.
   */
  describe("LandscapePro", () => {
    afterEach(() => {
      IModelHost.settingsSchemas.removeGroup("landscapePro");
      IModelHost.appWorkspace.settings.dropDictionary({ name: "landscapePro/defaults" });
      IModelHost.authorizationClient = undefined;
      AzuriteTest.clearAccountITwins();
    });

    it("LandscapePro", async () => {
      IModelHost.authorizationClient = new AzuriteTest.AuthorizationClient();
      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;
      const organizationId = Guid.createValue(); // Acme Landscaping
      const iTwinId = Guid.createValue(); // Riverside Park
      AzuriteTest.setAccountITwin(iTwinId, organizationId);
      const iModelId = iModel.iModelId; // North Lawn

      // __PUBLISH_EXTRACT_START__ LandscapePro.RegisterSchema
      IModelHost.settingsSchemas.addGroup({
        schemaPrefix: "landscapePro",
        description: "LandscapePro settings",
        settingDefs: {
          "flora/treeDbs": {
            type: "array",
            extends: "itwin/core/workspace/workspaceDbList",
            combineArray: true,
            default: [],
            description: "The tree libraries to use",
          },
          "pricing/treeEach": {
            type: "number",
            description: "The installed price of one tree",
          },
          "hardinessRange": {
            type: "object",
            description: "The USDA hardiness zones of the site",
            default: { minimum: 1, maximum: 13 },
            required: ["minimum", "maximum"],
            properties: {
              minimum: { type: "integer", description: "Minimum USDA hardiness zone", minimum: 1, maximum: 13 },
              maximum: { type: "integer", description: "Maximum USDA hardiness zone", minimum: 1, maximum: 13 },
            },
          },
        },
      });
      // __PUBLISH_EXTRACT_END__

      // __PUBLISH_EXTRACT_START__ LandscapePro.AddAppDefaults
      IModelHost.appWorkspace.settings.addDictionary(
        { name: "landscapePro/defaults", priority: SettingsPriority.defaults },
        { "landscapePro/pricing/treeEach": 500 },
      );
      const defaultPrice = IModelHost.appWorkspace.settings.getNumber("landscapePro/pricing/treeEach"); // 500
      // __PUBLISH_EXTRACT_END__
      expect(defaultPrice).to.equal(500);

      // __PUBLISH_EXTRACT_START__ LandscapePro.SaveSettings
      // Acme Landscaping (organization): every iTwin in the organization uses 450 per tree unless overridden.
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId: organizationId,
        name: "landscapePro",
        settings: { "landscapePro/pricing/treeEach": 450 },
      });

      // Riverside Park (iTwin): this project uses a lower price.
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId,
        name: "landscapePro",
        settings: { "landscapePro/pricing/treeEach": 420 },
      });

      // North Lawn (iModel): this site is in hardiness zones 6 to 8.
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId,
        iModelId,
        name: "landscapePro",
        settings: { "landscapePro/hardinessRange": { minimum: 6, maximum: 8 } },
      });
      // __PUBLISH_EXTRACT_END__

      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

      // __PUBLISH_EXTRACT_START__ LandscapePro.ReadSettings
      interface HardinessRange {
        minimum: number;
        maximum: number;
      }

      // Read settings of the organization, the iTwin, and the iModel, each at its latest published version.
      using siteWorkspace = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
      const price = siteWorkspace.settings.getNumber("landscapePro/pricing/treeEach"); // 420, from the iTwin
      const range = siteWorkspace.settings.getObject<HardinessRange>("landscapePro/hardinessRange"); // { minimum: 6, maximum: 8 }, from the iModel
      // __PUBLISH_EXTRACT_END__
      expect(price).to.equal(420);
      expect(range).to.deep.equal({ minimum: 6, maximum: 8 });

      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;

      // __PUBLISH_EXTRACT_START__ LandscapePro.DeleteSettings
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, iModelId, name: "landscapePro" });
      // __PUBLISH_EXTRACT_END__
      {
        using afterDelete = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
        expect(afterDelete.settings.getObject("landscapePro/hardinessRange")).to.deep.equal({ minimum: 1, maximum: 13 });
      }

      // __PUBLISH_EXTRACT_START__ LandscapePro.DraftSettings
      // Stage changes across dictionaries in an unpublished draft. Normal readers still see the published schema default (1 to 13).
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId,
        iModelId,
        name: "landscapePro",
        settings: { "landscapePro/hardinessRange": { minimum: 6, maximum: 8 } },
        draft: true,
      });
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId,
        iModelId,
        name: "landscapePro/pricing",
        settings: { "landscapePro/pricing/treeEach": 410 },
        draft: true,
      });

      // Preview both drafted dictionaries before publishing.
      using draftPreview = await IModelHost.getITwinWorkspace({ iTwinId, iModelId, includeDraft: true });
      const previewRange = draftPreview.settings.getObject<HardinessRange>("landscapePro/hardinessRange"); // { minimum: 6, maximum: 8 }
      const previewPrice = draftPreview.settings.getNumber("landscapePro/pricing/treeEach"); // 410

      // Delete the temporary price override from the draft and publish what remains as one version.
      await WorkspaceEditor.deleteSettingDictionary({ iTwinId, iModelId, name: "landscapePro/pricing", draft: true });
      await WorkspaceEditor.publishSettingsDraft({ iTwinId, iModelId });
      // __PUBLISH_EXTRACT_END__
      expect(previewRange).to.deep.equal({ minimum: 6, maximum: 8 });
      expect(previewPrice).to.equal(410);
      {
        using afterPublish = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
        expect(afterPublish.settings.getObject("landscapePro/hardinessRange")).to.deep.equal({ minimum: 6, maximum: 8 });
        expect(afterPublish.settings.getNumber("landscapePro/pricing/treeEach")).to.equal(420);
      }

      // __PUBLISH_EXTRACT_START__ LandscapePro.CreateTreeDb
      interface TreeResource {
        commonName: string;
        hardiness: HardinessRange;
      }

      /** Adds a tree as a string entry. The name prefix tells trees apart from other entries. */
      function addTree(treeDb: EditableWorkspaceDb, species: string, tree: TreeResource): void {
        treeDb.addString(`landscapePro/tree/${species}`, JSON.stringify(tree));
      }

      /** Copies the latest version to a new version, edits it, and uploads it under one write lock. */
      async function editNewVersion(container: EditableWorkspaceContainer, versionType: "major" | "patch", edit: (db: EditableWorkspaceDb) => void): Promise<void> {
        container.acquireWriteLock("Lief E. Greene"); // 1. Acquire lock
        try {
          const { newDb } = await container.createNewWorkspaceDbVersion({ versionType }); // 2. Create version
          const db = container.getEditableDb(newDb);
          db.open(); // 3. Open and edit
          try {
            edit(db);
          } finally {
            db.close(); // 4. Close
          }
          container.releaseWriteLock(); // 5. Release lock to upload
        } catch (err) {
          container.abandonChanges();
          throw err;
        }
      }

      /** Creates a container, publishes version 1.0.0 with the given trees, and returns its cloud properties. */
      async function publishTreeLibrary(ownerITwinId: string, genus: string, trees: Record<string, TreeResource>): Promise<WorkspaceDbCloudProps> {
        const editor = WorkspaceEditor.construct();
        try {
          const container = await editor.createNewCloudContainer({
            scope: { iTwinId: ownerITwinId },
            metadata: { label: `Trees ${genus}`, description: `Trees of the genus ${genus}` },
            manifest: { workspaceName: `Trees ${genus}`, contactName: "Lief E. Greene" },
          });
          await editNewVersion(container, "major", (treeDb) => {
            for (const [species, tree] of Object.entries(trees))
              addTree(treeDb, species, tree);
          });
          return container.cloudProps!;
        } finally {
          editor.close();
        }
      }
      // __PUBLISH_EXTRACT_END__

      // __PUBLISH_EXTRACT_START__ LandscapePro.AddTrees
      // Acme Landscaping owns the dogwood (cornus) library; Riverside Park owns the fir (abies) library.
      const cornusProps = await publishTreeLibrary(organizationId, "cornus", {
        alternifolia: { commonName: "Pagoda Dogwood", hardiness: { minimum: 4, maximum: 8 } },
        asperifolia: { commonName: "Roughleaf Dogwood", hardiness: { minimum: 9, maximum: 9 } },
      });

      const abiesProps = await publishTreeLibrary(iTwinId, "abies", {
        amabilis: { commonName: "Pacific Silver Fir", hardiness: { minimum: 5, maximum: 5 } },
        balsamea: { commonName: "Balsam Fir", hardiness: { minimum: 3, maximum: 6 } },
      });
      // __PUBLISH_EXTRACT_END__

      // __PUBLISH_EXTRACT_START__ LandscapePro.LinkTreeDbs
      // Read the existing dictionaries so adding tree libraries keeps the settings saved earlier.
      using currentWorkspace = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
      const orgDict = currentWorkspace.settings.dictionaries.find((d) => d.props.priority === SettingsPriority.organization && d.props.name === "landscapePro")?.toJSON();
      const siteDict = currentWorkspace.settings.dictionaries.find((d) => d.props.priority === SettingsPriority.iModel && d.props.name === "landscapePro")?.toJSON();

      // Organization scope (Acme Landscaping): every iTwin in the organization shares the dogwood library.
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId: organizationId,
        name: "landscapePro",
        settings: { ...orgDict, "landscapePro/flora/treeDbs": [{ ...cornusProps, version: "^1" }] },
      });

      // iModel scope (North Lawn): use v1 of Riverside Park's fir library.
      await WorkspaceEditor.saveSettingDictionary({
        iTwinId,
        iModelId,
        name: "landscapePro",
        settings: { ...siteDict, "landscapePro/flora/treeDbs": [{ ...abiesProps, version: "^1" }] },
      });
      // __PUBLISH_EXTRACT_END__

      AzuriteTest.userToken = AzuriteTest.service.userToken.readWrite;

      // __PUBLISH_EXTRACT_START__ LandscapePro.GetAvailableTrees
      /** Returns the names of the trees whose hardiness zones overlap the workspace's site. */
      async function getAvailableTrees(workspace: Workspace): Promise<string[]> {
        const zones = workspace.settings.getObject<HardinessRange>("landscapePro/hardinessRange")!; // the site zones, or the schema default
        const problems: WorkspaceDbLoadError[] = [];
        const dbs = await workspace.getWorkspaceDbs({ settingName: "landscapePro/flora/treeDbs", problems });
        if (problems.length > 0)
          throw new Error(`Failed to load ${problems.length} tree library(s): ${problems[0].message}`);

        const names: string[] = [];
        for (const db of dbs) {
          db.open();
          try {
            db.queryResources({
              type: "string",
              namePattern: "landscapePro/tree/%",
              nameCompare: "LIKE",
              callback: (entryNames) => {
                for (const entryName of entryNames) {
                  const tree = JSON.parse(db.getString(entryName)!) as TreeResource;
                  if (tree.hardiness.minimum <= zones.maximum && zones.minimum <= tree.hardiness.maximum)
                    names.push(tree.commonName);
                }
              },
            });
          } finally {
            db.close();
          }
        }
        return names.sort();
      }

      // __PUBLISH_EXTRACT_END__
      {
        // __PUBLISH_EXTRACT_START__ LandscapePro.QuerySiteTrees
        using treesWorkspace = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
        const siteTrees = await getAvailableTrees(treesWorkspace); // ["Balsam Fir", "Pagoda Dogwood"]
        // __PUBLISH_EXTRACT_END__
        const treeDbs = treesWorkspace.settings.getArray<WorkspaceDbCloudProps>("landscapePro/flora/treeDbs");
        expect(treeDbs?.map((db) => db.containerId)).to.deep.equal([abiesProps.containerId, cornusProps.containerId]);
        expect(treesWorkspace.settings.getNumber("landscapePro/pricing/treeEach")).to.equal(420);
        expect(siteTrees).to.deep.equal(["Balsam Fir", "Pagoda Dogwood"]);
      }

      AzuriteTest.userToken = AzuriteTest.service.userToken.admin;

      {
        // __PUBLISH_EXTRACT_START__ LandscapePro.CreatePatch
        // Open the existing dogwood container and publish version 1.0.1 with a third dogwood.
        const patchEditor = WorkspaceEditor.construct();
        try {
          const cornusContainer = await patchEditor.getContainerAsync({ ...cornusProps, writeable: true });
          await editNewVersion(cornusContainer, "patch", (cornusPatch) => {
            addTree(cornusPatch, "racemosa", { commonName: "Northern Swamp Dogwood", hardiness: { minimum: 4, maximum: 9 } });
          });
        } finally {
          patchEditor.close();
        }

        // The setting asks for version "^1", so readers load version 1.0.1. No setting changes.
        using patchedWorkspace = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
        const patchedTrees = await getAvailableTrees(patchedWorkspace); // ["Balsam Fir", "Northern Swamp Dogwood", "Pagoda Dogwood"]
        // __PUBLISH_EXTRACT_END__
        expect(patchedTrees).to.deep.equal(["Balsam Fir", "Northern Swamp Dogwood", "Pagoda Dogwood"]);
      }

      {
        const southMeadowId = Guid.createValue(); // South Meadow, a second Riverside Park site across the river in Year 2

        // __PUBLISH_EXTRACT_START__ LandscapePro.MajorVersionSite
        // Year 2: publish version 2.0.0 of Riverside Park's fir library with Fraser Fir for new sites.
        const majorEditor = WorkspaceEditor.construct();
        try {
          const abiesContainer = await majorEditor.getContainerAsync({ ...abiesProps, writeable: true });
          await editNewVersion(abiesContainer, "major", (abiesV2) => {
            addTree(abiesV2, "fraseri", { commonName: "Fraser Fir", hardiness: { minimum: 4, maximum: 7 } });
          });
        } finally {
          majorEditor.close();
        }

        // South Meadow (across the river in Year 2) uses "^2", while North Lawn stays on "^1".
        await WorkspaceEditor.saveSettingDictionary({
          iTwinId,
          iModelId: southMeadowId,
          name: "landscapePro",
          settings: {
            "landscapePro/hardinessRange": { minimum: 6, maximum: 8 },
            "landscapePro/flora/treeDbs": [{ ...abiesProps, version: "^2" }],
          },
        });

        using northLawn = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
        using southMeadow = await IModelHost.getITwinWorkspace({ iTwinId, iModelId: southMeadowId });
        const northLawnTrees = await getAvailableTrees(northLawn); // ["Balsam Fir", "Northern Swamp Dogwood", "Pagoda Dogwood"]
        const southMeadowTrees = await getAvailableTrees(southMeadow); // ["Balsam Fir", "Fraser Fir", "Northern Swamp Dogwood", "Pagoda Dogwood"]
        // __PUBLISH_EXTRACT_END__
        expect(northLawnTrees).to.deep.equal(["Balsam Fir", "Northern Swamp Dogwood", "Pagoda Dogwood"]);
        expect(southMeadowTrees).to.deep.equal(["Balsam Fir", "Fraser Fir", "Northern Swamp Dogwood", "Pagoda Dogwood"]);
      }

      // __PUBLISH_EXTRACT_START__ LandscapePro.FindSettingsContainers
      // Administrators list settings containers for an iTwin and its iModels (default labels, order unspecified).
      const containers = await WorkspaceEditor.queryContainers({ iTwinId, containerType: "settings" });
      const labels = containers.map((container) => container.label); // contains "iTwin settings" and "iModel settings"
      // __PUBLISH_EXTRACT_END__
      expect(labels.sort()).to.deep.equal(["iModel settings", "iModel settings", "iTwin settings"]);

      // An older version of LandscapePro saved a price override and an outdated hardiness range inside the iModel.
      await withEditTxn(iModel, async (txn) => txn.saveSettingDictionary("landscapePro", {
        "landscapePro/pricing/treeEach": 399,
        "landscapePro/hardinessRange": { minimum: 3, maximum: 5 },
      }));
      const iModelFileName = iModel.pathName;
      iModel.close();
      iModel = StandaloneDb.openFile(iModelFileName, OpenMode.ReadWrite);

      // __PUBLISH_EXTRACT_START__ LandscapePro.CopyLegacySettings
      // Step 1: Copy an app-owned dictionary from the iModel to the iModel's cloud settings container.
      const legacy = iModel.workspace.settings.getDictionary({ name: "landscapePro" });
      if (legacy) {
        // Merge with any existing cloud dictionary at iModel priority so values already in the cloud win.
        using current = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
        const existingCloud: SettingsContainer =
          current.settings.dictionaries.find((d) => d.props.priority === SettingsPriority.iModel && d.props.name === "landscapePro")?.toJSON() ?? {};
        await WorkspaceEditor.saveSettingDictionary({ iTwinId, iModelId, name: "landscapePro", settings: { ...legacy.toJSON(), ...existingCloud } });
      }
      // __PUBLISH_EXTRACT_END__

      // __PUBLISH_EXTRACT_START__ LandscapePro.DeleteLegacySettings
      // Step 2: After every deployed app reads from getITwinWorkspace, delete the embedded dictionary.
      withEditTxn(iModel, (txn) => txn.deleteSettingDictionary("landscapePro"));
      // On a BriefcaseDb, call iModel.pushChanges(...) to publish the deletion.
      // __PUBLISH_EXTRACT_END__
      iModel.close();
      iModel = StandaloneDb.openFile(iModelFileName, OpenMode.ReadWrite);
      expect(iModel.workspace.settings.getDictionary({ name: "landscapePro" })).to.be.undefined;
      using moved = await IModelHost.getITwinWorkspace({ iTwinId, iModelId });
      expect(moved.settings.getNumber("landscapePro/pricing/treeEach")).to.equal(399); // migrated from iModel
      expect(moved.settings.getObject("landscapePro/hardinessRange")).to.deep.equal({ minimum: 6, maximum: 8 }); // existing cloud value won
    });
  });
});
