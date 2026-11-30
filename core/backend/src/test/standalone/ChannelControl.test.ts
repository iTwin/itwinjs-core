/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "chai";
import { IModelStatus } from "@itwin/core-bentley";
import { IModel } from "@itwin/core-common";
import { EditTxn, withEditTxn } from "../../EditTxn";
import { ChannelControl, DefinitionModel, IModelJsFs, SpatialCategory, StandaloneDb } from "../../core-backend";
import { _verifyChannel } from "../../internal/Symbols";
import { IModelTestUtils } from "../IModelTestUtils";

describe("ChannelControl", () => {
  const protectedChannelKey = "protected-channel";
  const notAllowedMessage = `Channel ${protectedChannelKey} is not allowed`;
  let iModel: StandaloneDb;

  beforeEach(() => {
    const fileName = IModelTestUtils.prepareOutputFile("ChannelControl", "ChannelControl.bim");
    iModel = StandaloneDb.createEmpty(fileName, { rootSubject: { name: "ChannelControl" }, enableTransactions: true });
    iModel.channels.addAllowedChannel(ChannelControl.sharedChannelName);
  });

  afterEach(() => {
    const fileName = iModel.pathName;
    iModel.close();
    IModelJsFs.removeSync(fileName);
  });

  it("rejects writes to a model after it becomes the root of a channel that is not allowed", () => {
    const modelId = withEditTxn(iModel, (txn) => DefinitionModel.insert(txn, IModel.rootSubjectId, "Definitions"));
    withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Shared", {}));
    expect(iModel.channels.getChannelKey(modelId)).to.equal(ChannelControl.sharedChannelName);

    withEditTxn(iModel, (txn) => iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: protectedChannelKey, txn }));
    expect(iModel.channels.getChannelKey(modelId)).to.equal(protectedChannelKey);
    expect(() => withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Protected", {}))).to.throw(notAllowedMessage);
  });

  it("re-evaluates a model's channel after changes are abandoned", () => {
    const modelId = withEditTxn(iModel, (txn) => DefinitionModel.insert(txn, IModel.rootSubjectId, "Definitions"));

    const abandonedTxn = new EditTxn(iModel, "make channel root");
    abandonedTxn.start();
    iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: protectedChannelKey, txn: abandonedTxn });
    expect(() => SpatialCategory.insert(abandonedTxn, modelId, "Protected", {})).to.throw(notAllowedMessage);
    abandonedTxn.end("abandon");

    expect(iModel.channels.getChannelKey(modelId)).to.equal(ChannelControl.sharedChannelName);
    expect(() => withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Shared", {}))).to.not.throw();
  });

  it("re-evaluates a model's channel after undo and redo", () => {
    const modelId = withEditTxn(iModel, (txn) => DefinitionModel.insert(txn, IModel.rootSubjectId, "Definitions"));
    // Verified directly, because saving a write after the undo would discard the transaction to redo.
    const verifyChannel = () => iModel.channels[_verifyChannel](modelId);

    withEditTxn(iModel, (txn) => iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: protectedChannelKey, txn }));
    expect(verifyChannel).to.throw(notAllowedMessage);

    iModel.txns.reverseSingleTxn();
    expect(verifyChannel).to.not.throw();

    iModel.txns.reinstateTxn();
    expect(verifyChannel).to.throw(notAllowedMessage);
  });

  it("re-evaluates a model's channel after unsaved changes are reversed with no undo history", () => {
    const modelId = withEditTxn(iModel, (txn) => DefinitionModel.insert(txn, IModel.rootSubjectId, "Definitions"));
    iModel.txns.deleteAllTxns();
    const verifyChannel = () => iModel.channels[_verifyChannel](modelId);

    const unsavedTxn = new EditTxn(iModel, "make channel root");
    unsavedTxn.start();
    iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: protectedChannelKey, txn: unsavedTxn });
    expect(verifyChannel).to.throw(notAllowedMessage);

    expect(iModel.txns.reverseSingleTxn()).to.equal(IModelStatus.NothingToUndo);
    expect(iModel.channels.getChannelKey(modelId)).to.equal(ChannelControl.sharedChannelName);
    expect(verifyChannel).to.not.throw();
    unsavedTxn.end("abandon");
  });
});
