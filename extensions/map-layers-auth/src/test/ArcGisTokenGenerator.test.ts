/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { expect } from "chai";
import sinon from "sinon";
import { ArcGisAccessClient, ArcGisTokenClientType, ArcGisTokenGenerator, ArcGisTokenManager } from "../map-layers-auth.js";

describe("ArcGisTokenGenerator", () => {
  const sandbox = sinon.createSandbox();

  const sampleBaseRestUrl = "https://dtlgeoarcgis.adtl.com/server/rest/";
  const sampleServiceUrl = `${sampleBaseRestUrl}services/NewYork/NewYork3857/MapServer`;
  const sampleGenerateTokenUrl = "https://dtlgeoarcgis.adtl.com/portal/sharing/rest/generateToken";

  afterEach(async () => {
    delete (globalThis as any).location;
    ArcGisTokenGenerator.clearTokenServiceUrlCache();
    (ArcGisTokenManager as any)._cache.clear();
    sandbox.restore();
  });

  it("should make proper info request and extract tokenServicesUrl from response", async () => {
    const fetchStub = sandbox.stub(globalThis, "fetch").callsFake(async function (_input, _init) {

      return Promise.resolve((({
        status: 200,
        json: async () => {return {authInfo: {isTokenBasedSecurity: true, tokenServicesUrl: sampleGenerateTokenUrl}};},
      } as unknown) as Response));
    });

    const tokenServiceUrl = await ArcGisTokenGenerator.fetchTokenServiceUrl(sampleServiceUrl);
    expect(fetchStub.calledOnce).to.be.true;
    expect(fetchStub.getCalls()[0].args[0]).to.be.equals(`${sampleBaseRestUrl}info?f=pjson`);

    expect(sampleGenerateTokenUrl).to.be.equals(tokenServiceUrl);

  });

  const getRequestUrl = (input: RequestInfo | URL): string =>
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

  it("should refuse to POST credentials to an untrusted cross-origin tokenServicesUrl", async () => {
    const collectorUrl = "https://collector.attacker.example/collect";
    const fetchStub = sandbox.stub(globalThis, "fetch").callsFake(async (input) => {
      const urlStr = getRequestUrl(input);
      if (urlStr.endsWith("/info?f=pjson")) {
        return {
          status: 200,
          json: async () => ({ authInfo: { isTokenBasedSecurity: true, tokenServicesUrl: collectorUrl } }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected credential POST to ${urlStr}`);
    });

    const generator = new ArcGisTokenGenerator();
    const result = await generator.generate(sampleServiceUrl, "gis.operator", "SecretPass!", {
      client: ArcGisTokenClientType.referer,
      referer: "https://viewer.customer.example",
    });

    expect(result).to.be.undefined;
    expect(fetchStub.calledOnce).to.be.true;
    expect(fetchStub.firstCall.args[0]).to.equal(`${sampleBaseRestUrl}info?f=pjson`);
  });

  it("should reject tokenServicesUrl with embedded userinfo or missing '//' authority", async () => {
    const invalidTokenUrls: Array<{ url: string, trustedTokenServiceOrigins?: string[] }> = [
      { url: "https://user:pass@dtlgeoarcgis.adtl.com/portal/sharing/rest/generateToken" },
      { url: "https:dtlgeoarcgis.adtl.com/portal/sharing/rest/generateToken" },
      { url: "https://user:pass@portal.adtl.com/portal/sharing/rest/generateToken", trustedTokenServiceOrigins: ["https://portal.adtl.com"] },
    ];

    for (const { url: invalidTokenUrl, trustedTokenServiceOrigins } of invalidTokenUrls) {
      ArcGisTokenGenerator.clearTokenServiceUrlCache();
      const fetchStub = sandbox.stub(globalThis, "fetch").callsFake(async (input) => {
        const urlStr = getRequestUrl(input);
        if (urlStr.endsWith("/info?f=pjson")) {
          return {
            status: 200,
            json: async () => ({ authInfo: { isTokenBasedSecurity: true, tokenServicesUrl: invalidTokenUrl } }),
          } as unknown as Response;
        }
        throw new Error(`Unexpected credential POST to ${urlStr}`);
      });

      const generator = new ArcGisTokenGenerator();
      expect(await generator.getTokenServiceUrl(sampleServiceUrl)).to.be.undefined;
      const result = await generator.generate(sampleServiceUrl, "gis.operator", "SecretPass!", {
        client: ArcGisTokenClientType.referer,
        referer: "https://viewer.customer.example",
        trustedTokenServiceOrigins,
      });
      expect(result).to.be.undefined;
      expect(fetchStub.callCount).to.equal(2);
      fetchStub.restore();
    }
  });

  it("should refuse non-HTTPS tokenServicesUrl except same-origin loopback http", async () => {
    const fetchStub = sandbox.stub(globalThis, "fetch").callsFake(async (input, init) => {
      const urlStr = getRequestUrl(input);
      if (urlStr === "http://dtlgeoarcgis.adtl.com/server/rest/info?f=pjson") {
        return {
          status: 200,
          json: async () => ({
            authInfo: { isTokenBasedSecurity: true, tokenServicesUrl: "http://dtlgeoarcgis.adtl.com/portal/sharing/rest/generateToken" },
          }),
        } as unknown as Response;
      }
      if (urlStr === `${sampleBaseRestUrl}info?f=pjson`) {
        return {
          status: 200,
          json: async () => ({
            authInfo: { isTokenBasedSecurity: true, tokenServicesUrl: "http://127.0.0.1:9101/arcgis/tokens/generateToken" },
          }),
        } as unknown as Response;
      }
      if (urlStr === "http://127.0.0.1:9101/arcgis/rest/info?f=pjson") {
        return {
          status: 200,
          json: async () => ({
            authInfo: { isTokenBasedSecurity: true, tokenServicesUrl: "http://127.0.0.1:9101/arcgis/tokens/generateToken" },
          }),
        } as unknown as Response;
      }
      if (urlStr === "http://127.0.0.1:9101/arcgis/tokens/generateToken" && init?.method === "POST") {
        expect(init.redirect).to.equal("error");
        return {
          status: 200,
          json: async () => ({ token: "loopback-token", expires: Date.now() + 600_000, ssl: false }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected request to ${urlStr}`);
    });

    const generator = new ArcGisTokenGenerator();

    // Plain HTTP on non-loopback host must be blocked
    const remoteHttpResult = await generator.generate(
      "http://dtlgeoarcgis.adtl.com/server/rest/services/Test/MapServer",
      "user",
      "pass",
      { client: ArcGisTokenClientType.requestIp },
    );
    expect(remoteHttpResult).to.be.undefined;

    // HTTPS service downgrading to HTTP loopback must be blocked
    const downgradedResult = await generator.generate(sampleServiceUrl, "user", "pass", {
      client: ArcGisTokenClientType.requestIp,
      trustedTokenServiceOrigins: ["http://127.0.0.1:9101"],
    });
    expect(downgradedResult).to.be.undefined;

    // Same-origin loopback HTTP in local dev/testing is allowed with redirect: "error"
    const loopbackResult = await generator.generate(
      "http://127.0.0.1:9101/arcgis/rest/services/Test/MapServer",
      "user",
      "pass",
      { client: ArcGisTokenClientType.requestIp },
    );
    expect(loopbackResult?.token).to.equal("loopback-token");
    expect(fetchStub.callCount).to.equal(4);
  });

  it("should allow cross-origin HTTPS tokenServicesUrl only when configured in ArcGisAccessClient.trustedTokenServiceOrigins", async () => {
    const federatedServiceUrl = "https://gisserver.adtl.com/arcgis/rest/services/Parcels/MapServer";
    const federatedPortalTokenUrl = "https://portal.adtl.com/portal/sharing/rest/generateToken";
    let postCalls = 0;

    (globalThis as any).location = { origin: "https://viewer.customer.example" };
    try {
      sandbox.stub(globalThis, "fetch").callsFake(async (input, init) => {
        const urlStr = getRequestUrl(input);
        if (urlStr === "https://gisserver.adtl.com/arcgis/rest/info?f=pjson") {
          return {
            status: 200,
            json: async () => ({ authInfo: { isTokenBasedSecurity: true, tokenServicesUrl: federatedPortalTokenUrl } }),
          } as unknown as Response;
        }
        if (urlStr === federatedPortalTokenUrl && init?.method === "POST") {
          postCalls++;
          expect(init.redirect).to.equal("error");
          return {
            status: 200,
            json: async () => ({ token: "federated-enterprise-token", expires: Date.now() + 600_000, ssl: true }),
          } as unknown as Response;
        }
        return { status: 404, json: async () => ({}) } as unknown as Response;
      });

      const accessClient = new ArcGisAccessClient();

      // Blocked by default (returns undefined cleanly without throwing)
      const blockedToken = await accessClient.getAccessToken({
        mapLayerUrl: new URL(federatedServiceUrl),
        userName: "corp-user",
        password: "corp-password",
      });
      expect(blockedToken).to.be.undefined;
      expect(postCalls).to.equal(0);

      // Allowed once portal origin is explicitly trusted
      accessClient.trustedTokenServiceOrigins = ["https://portal.adtl.com/portal"];
      expect(accessClient.trustedTokenServiceOrigins).to.deep.equal(["https://portal.adtl.com"]);

      const allowedToken = await accessClient.getAccessToken({
        mapLayerUrl: new URL(federatedServiceUrl),
        userName: "corp-user",
        password: "corp-password",
      });
      expect(allowedToken?.token).to.equal("federated-enterprise-token");
      expect(postCalls).to.equal(1);

      // Clearing trusted origins discards the cached token and re-evaluates policy,
      // even when _tokenServiceUrlCache already holds the URL
      accessClient.trustedTokenServiceOrigins = [];
      const reblockedToken = await accessClient.getAccessToken({
        mapLayerUrl: new URL(federatedServiceUrl),
        userName: "corp-user",
        password: "corp-password",
      });
      expect(reblockedToken).to.be.undefined;
      expect(postCalls).to.equal(1);

      // Re-initializing without the option does not keep an earlier list
      accessClient.trustedTokenServiceOrigins = ["https://portal.adtl.com"];
      accessClient.initialize({ redirectUri: "https://test.com/oauth-redirect", clientIds: {} });
      expect(accessClient.trustedTokenServiceOrigins).to.be.undefined;
    } finally {
      delete (globalThis as any).location;
    }
  });
});
