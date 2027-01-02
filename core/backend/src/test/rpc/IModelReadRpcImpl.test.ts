/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import { RpcActivity } from "@itwin/core-common";
import { SnapshotDb } from "../../IModelDb";
import { RpcTrace } from "../../rpc/tracing";
import { IModelReadRpcImpl } from "../../rpc-impl/IModelReadRpcImpl";
import { IModelTestUtils } from "../IModelTestUtils";

describe("IModelReadRpcImpl", () => {
  const activity: RpcActivity = {
    accessToken: "dummy",
    activityId: "activity123",
    applicationId: "rpc test app",
    applicationVersion: "1.2.3",
    sessionId: "session 123",
  };

  let imodel: SnapshotDb;

  before(() => {
    imodel = IModelTestUtils.createSnapshotFromSeed(IModelTestUtils.prepareOutputFile("IModelReadRpcImpl", "mirukuru.ibim"), IModelTestUtils.resolveAssetFile("mirukuru.ibim"));
  });

  after(() => {
    if (imodel?.isOpen)
      imodel.close();
  });

  it("getToolTipMessage returns an empty tooltip for a missing element", async () => {
    const impl = new IModelReadRpcImpl();
    const existing = await RpcTrace.run(activity, async () => impl.getToolTipMessage(imodel.getRpcProps(), "0x29"));
    expect(existing).not.to.be.empty;

    const missing = await RpcTrace.run(activity, async () => impl.getToolTipMessage(imodel.getRpcProps(), "0x12345678"));
    expect(missing).to.deep.equal([]);
  });
});
