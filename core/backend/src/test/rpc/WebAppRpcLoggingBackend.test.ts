/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import * as sinon from "sinon";
import { IModelStatus, Logger } from "@itwin/core-bentley";
import { IModelError, RpcInvocation, RpcProtocolEvent } from "@itwin/core-common";
import { WebAppRpcLoggingBackend } from "../../rpc/web/logging";

describe("WebAppRpcLoggingBackend", () => {
  let errorSpy: sinon.SinonStub;
  let warningSpy: sinon.SinonStub;

  beforeEach(() => {
    errorSpy = sinon.stub(Logger, "logError");
    warningSpy = sinon.stub(Logger, "logWarning");
  });

  afterEach(() => {
    sinon.restore();
  });

  async function logBackendError(error: unknown): Promise<void> {
    const invocation = {
      operation: { interfaceDefinition: "TestRpcInterface", operationName: "op" },
      request: { id: "1", method: "post", path: "/test/op" },
      status: 0,
      result: Promise.resolve(error),
    } as unknown as RpcInvocation;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    await (new WebAppRpcLoggingBackend() as any).logProtocolEvent(RpcProtocolEvent.BackendErrorOccurred, invocation);
  }

  it("logs a NotFound rejection as a warning", async () => {
    await logBackendError(new IModelError(IModelStatus.NotFound, "Element=0x1"));
    expect(errorSpy.called).to.be.false;
    expect(warningSpy.calledOnce).to.be.true;
  });

  it("logs other rejections as errors", async () => {
    await logBackendError(new IModelError(IModelStatus.BadRequest, "bad"));
    expect(warningSpy.called).to.be.false;
    expect(errorSpy.calledOnce).to.be.true;
  });
});
