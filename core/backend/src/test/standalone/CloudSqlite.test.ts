/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import { expect } from "chai";
import * as sinon from "sinon";
import { NativeLibrary } from "@bentley/imodeljs-native";
import { CloudSqlite } from "../../CloudSqlite";
import { BlobContainer } from "../../BlobContainerService";
import { setOnlineStatus } from "../../internal/OnlineStatus";

class FakeNativeCloudContainer {
  public accessToken = "";
  public constructor(_args: CloudSqlite.ContainerAccessProps) { }
}

type TestCloudContainer = CloudSqlite.CloudContainer & {
  timer?: NodeJS.Timeout;
  refreshPromise?: Promise<void>;
};

describe("CloudSqlite.requestToken", () => {
  // Supply userToken directly so IModelHost.getAccessToken is never called
  const args: CloudSqlite.RequestTokenArgs = {
    containerId: "test-container",
    accessLevel: "read",
    userToken: "test-user-token",
  };

  let originalService: BlobContainer.ContainerService | undefined;

  beforeEach(() => {
    originalService = BlobContainer.service;
  });

  afterEach(() => {
    BlobContainer.service = originalService;
    sinon.restore();
    setOnlineStatus(true);
  });

  it("returns empty token and does not call BlobContainer.service when offline", async () => {
    setOnlineStatus(false);
    const requestTokenStub = sinon.stub().rejects(new Error("should not be called"));
    BlobContainer.service = { requestToken: requestTokenStub } as any;

    const token = await CloudSqlite.requestToken(args);

    expect(token).to.equal("");
    expect(requestTokenStub.called).to.be.false;
  });

  it("returns the token from BlobContainer.service when online and request succeeds", async () => {
    setOnlineStatus(true);
    BlobContainer.service = {
      requestToken: sinon.stub().resolves({ token: "my-sas-token" }),
    } as any;

    const token = await CloudSqlite.requestToken(args);

    expect(token).to.equal("my-sas-token");
  });

  describe("when the caller supplies the baseUri it will send the token to", () => {
    const serviceBaseUri = "https://trusted.blob.core.windows.net";
    const setServiceResponse = (response: Partial<BlobContainer.TokenProps>) => {
      BlobContainer.service = { requestToken: sinon.stub().resolves(response) } as any;
    };

    it("returns the token if the baseUri matches the one reported by the service", async () => {
      setServiceResponse({ token: "my-sas-token", baseUri: serviceBaseUri });
      expect(await CloudSqlite.requestToken({ ...args, baseUri: serviceBaseUri })).to.equal("my-sas-token");
    });

    it("ignores case and trailing slashes when comparing baseUris", async () => {
      setServiceResponse({ token: "my-sas-token", baseUri: `${serviceBaseUri}/` });
      expect(await CloudSqlite.requestToken({ ...args, baseUri: serviceBaseUri.toUpperCase() })).to.equal("my-sas-token");
    });

    it("withholds the token if the baseUri does not match the one reported by the service", async () => {
      setServiceResponse({ token: "my-sas-token", baseUri: serviceBaseUri });
      expect(await CloudSqlite.requestToken({ ...args, baseUri: "http://127.0.0.1:18971" })).to.equal("");
    });

    it("withholds the token if the service does not report a baseUri", async () => {
      setServiceResponse({ token: "my-sas-token" });
      expect(await CloudSqlite.requestToken({ ...args, baseUri: serviceBaseUri })).to.equal("");
    });
  });
});

describe("CloudSqlite.createCloudContainer token-refresh scheduling", () => {
  afterEach(() => sinon.restore());

  it("does not reschedule the refresh timer if the container is disconnected while a refresh is in flight", async () => {
    // eslint-disable-next-line @typescript-eslint/naming-convention
    const fakeNativeLib = { CloudContainer: FakeNativeCloudContainer };
    sinon.stub(NativeLibrary, "nativeLib").get(() => fakeNativeLib);

    let resolveTokenFn: (token: string) => void = () => { };
    const deferredToken = new Promise<string>((resolve) => { resolveTokenFn = resolve; });

    const container = CloudSqlite.createCloudContainer({
      containerId: "test-container",
      baseUri: "https://example.invalid",
      storageType: "azure",
      accessToken: "",
      tokenRefreshSeconds: 0.01,
      tokenFn: async () => deferredToken,
    }) as TestCloudContainer;

    container.onConnected?.(container);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(container.refreshPromise, "doRefresh should be in flight").to.not.be.undefined;

    container.onDisconnect?.(container, false);
    expect(container.timer, "timer should be cleared on disconnect").to.be.undefined;

    resolveTokenFn("late-token");
    await deferredToken;
    // flush the microtask queue so the rest of the refresh callback (including the reschedule check) runs
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.timer, "a disconnected container must not have its refresh timer rescheduled").to.be.undefined;
  });

  it("does not let a stale refresh overwrite a newer token or clobber a newer refresh's promise after reconnect", async () => {
    // eslint-disable-next-line @typescript-eslint/naming-convention
    const fakeNativeLib = { CloudContainer: FakeNativeCloudContainer };
    sinon.stub(NativeLibrary, "nativeLib").get(() => fakeNativeLib);

    const resolveFns: Array<(token: string) => void> = [];
    const tokenFn = async () => new Promise<string>((resolve) => resolveFns.push(resolve));

    const container = CloudSqlite.createCloudContainer({
      containerId: "test-container",
      baseUri: "https://example.invalid",
      storageType: "azure",
      accessToken: "",
      tokenRefreshSeconds: 0.01,
      tokenFn,
    }) as TestCloudContainer;

    try {
      container.onConnected?.(container);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(resolveFns, "first (stale) refresh should be in flight").to.have.lengthOf(1);

      // disconnect and reconnect while the first refresh is still in flight; this starts a second, newer refresh
      container.onDisconnect?.(container, false);
      container.onConnected?.(container);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(resolveFns, "second refresh should now also be in flight").to.have.lengthOf(2);

      // let the newer refresh reschedule and start its next refresh, so there's a live `refreshPromise` for the stale one to clobber
      resolveFns[1]("newer-token");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(resolveFns, "the newer generation's next refresh should now be in flight").to.have.lengthOf(3);
      const currentRefreshPromise = container.refreshPromise;
      expect(currentRefreshPromise, "a refresh should currently be in flight").to.not.be.undefined;

      resolveFns[0]("stale-token");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(container.accessToken, "the stale refresh must not overwrite the newer token").to.equal("newer-token");
      expect(container.refreshPromise, "the stale refresh must not clobber the current generation's in-flight refreshPromise").to.equal(currentRefreshPromise);
    } finally {
      container.onDisconnect?.(container, false);
    }
  });
});
