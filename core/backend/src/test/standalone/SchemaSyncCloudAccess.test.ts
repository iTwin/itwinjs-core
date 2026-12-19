/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import * as sinon from "sinon";
import { BlobContainer, CloudSqlite, IModelJsFs, SchemaSync, StandaloneDb } from "../../core-backend";
import { _nativeDb } from "../../internal/Symbols";
import { IModelTestUtils } from "../IModelTestUtils";

describe("SchemaSync.getCloudAccess container baseUri", () => {
  const syncProperty = { namespace: "itwinjs", name: "SchemaSync" };
  const containerId = "schema-sync-container";
  const serviceBaseUri = "https://trusted.blob.core.windows.net";
  const unexpectedBaseUri = "http://127.0.0.1:18971";
  const containerToken = "sv=2026-10-06&sr=c&sp=racwdl&sig=test";

  let iModel: StandaloneDb;
  let iModelFileName: string;
  let savedService: BlobContainer.ContainerService | undefined;
  let requestToken: sinon.SinonStub;

  beforeEach(() => {
    iModelFileName = IModelTestUtils.prepareOutputFile("SchemaSyncCloudAccess", "cloud-access.bim");
    iModel = StandaloneDb.createEmpty(iModelFileName, { rootSubject: { name: "SchemaSyncCloudAccess" } });

    savedService = BlobContainer.service;
    requestToken = sinon.stub().callsFake(async (props: BlobContainer.RequestTokenProps): Promise<BlobContainer.TokenProps> => ({
      token: containerToken,
      baseUri: serviceBaseUri,
      provider: "azure",
      scope: { iTwinId: "itwin" },
      metadata: { containerType: SchemaSync.containerType, label: props.containerId },
      expiration: new Date(Date.now() + 60 * 60 * 1000),
    }));
    BlobContainer.service = { requestToken } as unknown as BlobContainer.ContainerService;
  });

  afterEach(() => {
    BlobContainer.service = savedService;
    sinon.restore();
    if (iModel.isOpen)
      iModel.close();
    IModelJsFs.removeSync(iModelFileName);
  });

  /** The access's container *without* connecting it, so these tests never reach the network. */
  // eslint-disable-next-line @typescript-eslint/dot-notation
  const unconnectedContainer = (access: SchemaSync.CloudAccess): CloudSqlite.CloudContainer => access["_container"];

  /** Simulate the `itwinjs/SchemaSync` property as it would arrive in a changeset pushed by another collaborator. */
  function writeSyncProperty(baseUri: string) {
    iModel[_nativeDb].saveFileProperty(syncProperty, JSON.stringify({ baseUri, containerId, storageType: "azure" }), undefined);
  }

  it("withholds the token if the baseUri stored in the iModel is not the one reported by the BlobContainer service", async () => {
    writeSyncProperty(unexpectedBaseUri);

    const access = await SchemaSync.getCloudAccess(iModel);
    try {
      expect(requestToken.calledOnce, "a token should have been requested for the container").to.be.true;
      expect(requestToken.firstCall.args[0].containerId).to.equal(containerId);
      expect(unconnectedContainer(access).accessToken, "a token issued for one host must never be sent to another").to.equal("");
    } finally {
      SchemaSync.releaseCloudAccess(access);
    }
  });

  it("withholds the token if the BlobContainer service does not report a baseUri", async () => {
    requestToken.resolves({ token: containerToken });
    writeSyncProperty(unexpectedBaseUri);

    const access = await SchemaSync.getCloudAccess(iModel);
    try {
      const container = unconnectedContainer(access);
      expect(container.accessToken).to.equal("");
    } finally {
      SchemaSync.releaseCloudAccess(access);
    }
  });

  it("supplies the token when the stored baseUri matches the one reported by the BlobContainer service", async () => {
    writeSyncProperty(serviceBaseUri);

    const access = await SchemaSync.getCloudAccess(iModel);
    try {
      const container = unconnectedContainer(access);
      expect(container.baseUri).to.equal(serviceBaseUri);
      expect(container.containerId).to.equal(containerId);
      expect(container.accessToken).to.equal(containerToken);
    } finally {
      SchemaSync.releaseCloudAccess(access);
    }
  });
});
