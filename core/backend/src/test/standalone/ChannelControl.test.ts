/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "chai";
import { Id64String, IModelStatus } from "@itwin/core-bentley";
import { ChannelRootAspectProps, IModel } from "@itwin/core-common";
import { EditTxn, withEditTxn } from "../../EditTxn";
import { ChannelControl, ChannelRootAspect, DefinitionModel, ElementOwnsChannelRootAspect, IModelJsFs, SpatialCategory, StandaloneDb } from "../../core-backend";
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

  // The aspect is owned by the model's partition, which stays in the shared channel, so changing the aspect is always permitted.
  describe("when a ChannelRootAspect is changed without makeChannelRoot", () => {
    const allowedChannelKey = "allowed-channel";
    let modelId: Id64String;

    beforeEach(() => {
      iModel.channels.addAllowedChannel(allowedChannelKey);
      modelId = withEditTxn(iModel, (txn) => DefinitionModel.insert(txn, IModel.rootSubjectId, "Definitions"));
    });

    it("rejects writes to a model after the aspect is inserted for a channel that is not allowed", () => {
      withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Shared", {}));

      const aspectProps: ChannelRootAspectProps = {
        classFullName: ChannelRootAspect.classFullName,
        element: { id: modelId, relClassName: ElementOwnsChannelRootAspect.classFullName },
        owner: protectedChannelKey,
      };
      withEditTxn(iModel, (txn) => txn.insertAspect(aspectProps));
      expect(iModel.channels.getChannelKey(modelId)).to.equal(protectedChannelKey);
      expect(() => withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Protected", {}))).to.throw(notAllowedMessage);
    });

    it("rejects writes to a model after the aspect is updated to a channel that is not allowed", () => {
      withEditTxn(iModel, (txn) => iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: allowedChannelKey, txn }));
      withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Allowed", {}));

      const [aspect] = iModel.elements.getAspects(modelId, ChannelRootAspect.classFullName);
      const aspectProps: ChannelRootAspectProps = { ...aspect.toJSON(), owner: protectedChannelKey };
      withEditTxn(iModel, (txn) => txn.updateAspect(aspectProps));
      expect(iModel.channels.getChannelKey(modelId)).to.equal(protectedChannelKey);
      expect(() => withEditTxn(iModel, (txn) => SpatialCategory.insert(txn, modelId, "Protected", {}))).to.throw(notAllowedMessage);
    });

    // The rejected write and the change of channel share a transaction, because abandoning one already discards the cached decisions.
    it("accepts writes to a model after the aspect is updated to a channel that is allowed", () => {
      withEditTxn(iModel, (txn) => iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: protectedChannelKey, txn }));
      const [aspect] = iModel.elements.getAspects(modelId, ChannelRootAspect.classFullName);
      const aspectProps: ChannelRootAspectProps = { ...aspect.toJSON(), owner: allowedChannelKey };

      withEditTxn(iModel, (txn) => {
        expect(() => SpatialCategory.insert(txn, modelId, "Protected", {})).to.throw(notAllowedMessage);
        txn.updateAspect(aspectProps);
        expect(iModel.channels.getChannelKey(modelId)).to.equal(allowedChannelKey);
        expect(() => SpatialCategory.insert(txn, modelId, "Allowed", {})).to.not.throw();
      });
    });

    it("accepts writes to a model after the aspect is deleted", () => {
      withEditTxn(iModel, (txn) => iModel.channels.makeChannelRoot({ elementId: modelId, channelKey: protectedChannelKey, txn }));
      const [aspect] = iModel.elements.getAspects(modelId, ChannelRootAspect.classFullName);

      withEditTxn(iModel, (txn) => {
        expect(() => SpatialCategory.insert(txn, modelId, "Protected", {})).to.throw(notAllowedMessage);
        txn.deleteAspect(aspect.id);
        expect(iModel.channels.getChannelKey(modelId)).to.equal(ChannelControl.sharedChannelName);
        expect(() => SpatialCategory.insert(txn, modelId, "Shared", {})).to.not.throw();
      });
    });
  });
});
