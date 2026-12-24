/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

/* eslint-disable @typescript-eslint/no-deprecated -- unsavedQueryParams must keep working until it is removed. */
import { IModelApp, MapLayerAuthenticationFailedError, MapLayerFormatRegistry, MapLayerSource, MapLayerSourceStatus } from "@itwin/core-frontend";
import { expect } from "chai";
import sinon from "sinon";
import { OgcApiFeaturesMapLayerFormat } from "../../OgcApiFeatures/OgcApiFeaturesFormat.js";

describe("OgcApiFeaturesMapLayerFormat", () => {
  const sandbox = sinon.createSandbox();

  const sourceUrl = "https://maps.example.com/landing";
  const sameOriginCollectionsUrl = "https://maps.example.com/collections";
  const crossOriginCollectionsUrl = "https://third-party.example.org/collections";

  const makeLandingPage = (collectionsHref: string) => ({
    links: [{ rel: "data", type: "application/json", href: collectionsHref }],
  });
  const collectionsDoc = { collections: [{ id: "c1", itemType: "feature", title: "c1" }] };

  let registry: MapLayerFormatRegistry;
  let fetchCalls: { url: string, init?: RequestInit }[];

  /** `finalUrlByUrl` simulates fetch transparently following a redirect: the response reports a `url`
   * that may differ in origin from the one that was requested.
   */
  const stubFetch = (responses: { [url: string]: unknown }, statusByUrl?: { [url: string]: number }, finalUrlByUrl?: { [url: string]: string }) =>
    sandbox.stub(globalThis, "fetch").callsFake(async function (input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init });
      const status = statusByUrl?.[url] ?? 200;
      return ({
        json: async () => responses[url],
        ok: status === 200,
        status,
        url: finalUrlByUrl?.[url],
      } as unknown) as Response;
    });

  const getAuthorization = (init?: RequestInit): string | null =>
    init?.headers instanceof Headers ? init.headers.get("Authorization") : null;

  const createSource = (url = sourceUrl) => {
    const source = MapLayerSource.fromJSON({ name: "test", url, formatId: OgcApiFeaturesMapLayerFormat.formatId });
    expect(source).to.not.be.undefined;
    source!.userName = "user1";
    source!.password = "pass1";
    return source!;
  };

  beforeEach(() => {
    registry = new MapLayerFormatRegistry({});
    sandbox.stub(IModelApp, "mapLayerFormatRegistry").get(() => registry);
    fetchCalls = [];
  });

  afterEach(() => {
    sandbox.restore();
  });

  it("reports InvalidCredentials when the landing request is challenged before returning JSON", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch({}, { [sourceUrl]: 401 });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(fetchCalls.length).to.equals(1);
    expect(getAuthorization(fetchCalls[0].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidCredentials);
  });

  it("reports UntrustedOrigin when the landing request is redirected and rejected by an untrusted origin", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch(
      {},
      { [sourceUrl]: 403 },
      { [sourceUrl]: "https://evil.example.net/landing" },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[0].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.UntrustedOrigin);
    expect(validation.blockedOrigin).to.equal("https://evil.example.net");
  });

  it("withholds credentials from an opaque landing URL and reports UntrustedOrigin when challenged", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    const opaqueSourceUrl = "myapp://maps/landing";
    stubFetch({}, { [opaqueSourceUrl]: 401 });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource(opaqueSourceUrl) });

    expect(fetchCalls.length).to.equals(1);
    expect(getAuthorization(fetchCalls[0].init)).to.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.UntrustedOrigin);
  });

  it("withholds basic-auth credentials from a cross-origin advertised collections link when restriction is enabled", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch({
      [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl),
      [crossOriginCollectionsUrl]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(fetchCalls.length).to.equals(2);
    // The landing page shares the source origin, so credentials are attached...
    expect(getAuthorization(fetchCalls[0].init)).to.not.be.null;
    // ...but the collections URL is advertised by the server-controlled landing document
    // and targets an untrusted origin, so credentials must be withheld.
    expect(fetchCalls[1].url).to.equals(crossOriginCollectionsUrl);
    expect(getAuthorization(fetchCalls[1].init)).to.be.null;
    // The anonymous request succeeded, so validation still succeeds.
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("reports UntrustedOrigin when the credential-less cross-origin collections fetch is challenged", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch(
      { [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl) },
      { [crossOriginCollectionsUrl]: 401 },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[1].init)).to.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.UntrustedOrigin);
    expect(validation.blockedOrigin).to.equal("https://third-party.example.org");
  });

  it("reports UntrustedOrigin when the credential-less cross-origin collections fetch is rejected with 403", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch(
      { [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl) },
      { [crossOriginCollectionsUrl]: 403 },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[1].init)).to.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.UntrustedOrigin);
    expect(validation.blockedOrigin).to.equal("https://third-party.example.org");
  });

  it("attaches basic-auth credentials to a whitelisted cross-origin collections link", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    registry.trustedCredentialsOrigins = ["https://third-party.example.org"];
    stubFetch({
      [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl),
      [crossOriginCollectionsUrl]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("reports InvalidCredentials when the credentialed collections fetch is challenged", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    registry.trustedCredentialsOrigins = ["https://third-party.example.org"];
    stubFetch(
      { [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl) },
      { [crossOriginCollectionsUrl]: 401 },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidCredentials);
  });

  it("reports UntrustedOrigin when a credentialed collections fetch is redirected to an untrusted origin", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    registry.trustedCredentialsOrigins = ["https://third-party.example.org"];
    stubFetch(
      { [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl) },
      { [crossOriginCollectionsUrl]: 401 },
      { [crossOriginCollectionsUrl]: "https://evil.example.net/collections" },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    // Credentials were attached because the advertised link was trusted, but fetch stripped them across the
    // cross-origin redirect: the challenge comes from an origin that must not receive them.
    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.UntrustedOrigin);
    expect(validation.blockedOrigin).to.equal("https://evil.example.net");
  });

  it("does not report UntrustedOrigin when an anonymous collections fetch is redirected to a trusted origin", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    registry.trustedCredentialsOrigins = ["https://redirect.example.net"];
    stubFetch(
      { [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl) },
      { [crossOriginCollectionsUrl]: 401 },
      { [crossOriginCollectionsUrl]: "https://redirect.example.net/collections" },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    // The challenge comes from an origin trusted to receive credentials, so this is an authentication
    // failure rather than an origin our policy blocked.
    expect(getAuthorization(fetchCalls[1].init)).to.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidCredentials);
  });

  it("reports InvalidUrl when the collections fetch fails for a non-auth reason", async () => {
    stubFetch(
      { [sourceUrl]: makeLandingPage(sameOriginCollectionsUrl) },
      { [sameOriginCollectionsUrl]: 500 },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidUrl);
  });

  it("attaches basic-auth credentials to a same-origin collections link when restriction is enabled", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch({
      [sourceUrl]: makeLandingPage(sameOriginCollectionsUrl),
      [sameOriginCollectionsUrl]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("resolves a relative collections link against the landing page URL", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch({
      [sourceUrl]: makeLandingPage("/collections"),
      [sameOriginCollectionsUrl]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(fetchCalls[1].url).to.equals(sameOriginCollectionsUrl);
    // The resolved link shares the source origin, so credentials remain attached.
    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("applies handler headers and query parameters to both validation requests", async () => {
    registry.register(OgcApiFeaturesMapLayerFormat);
    registry.addMapLayerFetchHandler(async (request, fetchRequest) => {
      const searchParams = new URLSearchParams(request.searchParams);
      searchParams.set("clientParam", "clientParamValue");
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer secret-jwt");
      return fetchRequest({ ...request, searchParams, headers });
    });
    const source = createSource();
    source.queryParams = { saved: "1" };
    source.unsavedQueryParams = { unsaved: "2" };
    // Settings custom params are appended first, then the fetch handler customizes the request.
    const shapedLanding = `${sourceUrl}?saved=1&unsaved=2&clientParam=clientParamValue`;
    const shapedCollections = `${sameOriginCollectionsUrl}?saved=1&unsaved=2&clientParam=clientParamValue`;
    stubFetch({
      [shapedLanding]: makeLandingPage(sameOriginCollectionsUrl),
      [shapedCollections]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source });

    expect(fetchCalls.length).to.equals(2);
    expect(fetchCalls[0].url).to.equals(shapedLanding);
    // The handler has full control: its Authorization header wins over settings-derived basic auth.
    expect(getAuthorization(fetchCalls[0].init)).to.equals("Bearer secret-jwt");
    expect(fetchCalls[1].url).to.equals(shapedCollections);
    expect(getAuthorization(fetchCalls[1].init)).to.equals("Bearer secret-jwt");
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("reports RequireAuth when the handler classifies a validation request as an authentication failure", async () => {
    registry.register(OgcApiFeaturesMapLayerFormat);
    registry.addMapLayerFetchHandler(async (request, fetchRequest) => {
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer secret-jwt");
      const response = await fetchRequest({ ...request, headers });
      if (response.status === 403)
        throw new MapLayerAuthenticationFailedError(request.url);
      return response;
    });
    stubFetch({}, { [sourceUrl]: 403 });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    // The fetch handler is the authentication authority: RequireAuth, not InvalidCredentials.
    expect(validation.status).to.equals(MapLayerSourceStatus.RequireAuth);
  });

  it("lets the handler classify protocol-specific validation failures", async () => {
    registry.register(OgcApiFeaturesMapLayerFormat);
    registry.addMapLayerFetchHandler(async (request, fetchRequest) => {
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer secret-jwt");
      const response = await fetchRequest({ ...request, headers });
      if (response.status === 407)
        throw new MapLayerAuthenticationFailedError(request.url);
      return response;
    });
    stubFetch({}, { [sourceUrl]: 407 });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(validation.status).to.equals(MapLayerSourceStatus.RequireAuth);
  });

  it("does not classify a 401 the handler returns as its own", async () => {
    registry.register(OgcApiFeaturesMapLayerFormat);
    registry.addMapLayerFetchHandler(async (request, fetchRequest) => {
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer secret-jwt");
      return fetchRequest({ ...request, headers });
    });
    stubFetch({}, { [sourceUrl]: 401 });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    // The handler did not throw MapLayerAuthenticationFailedError, so this is a plain failure, not InvalidCredentials.
    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidUrl);
  });

  it("still classifies a 401 when the handler declines the request", async () => {
    registry.register(OgcApiFeaturesMapLayerFormat);
    registry.addMapLayerFetchHandler(async () => undefined);
    stubFetch({}, { [sourceUrl]: 401 });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidCredentials);
  });

  it("does not report UntrustedOrigin for a 401 the handler returns as its own from an unlisted collections origin", async () => {
    registry.register(OgcApiFeaturesMapLayerFormat);
    registry.restrictCredentialsToTrustedOrigins = true;
    // The handler authenticates the third-party origin itself; the framework's own credentials are withheld.
    registry.addMapLayerFetchHandler(async (request, fetchRequest) => {
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer secret-jwt");
      return fetchRequest({ ...request, headers });
    });
    stubFetch(
      { [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl) },
      { [crossOriginCollectionsUrl]: 401 },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    // The handler did not throw MapLayerAuthenticationFailedError: a plain failure, not an origin-trust problem.
    expect(getAuthorization(fetchCalls[1].init)).to.equals("Bearer secret-jwt");
    expect(validation.status).to.equals(MapLayerSourceStatus.InvalidUrl);
    expect(validation.blockedOrigin).to.be.undefined;
  });

  it("resolves a relative collections link and appends saved and unsaved query params", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    const source = createSource();
    source.queryParams = { saved: "1" };
    source.unsavedQueryParams = { unsaved: "2" };
    stubFetch({
      [`${sourceUrl}?saved=1&unsaved=2`]: makeLandingPage("./collections"),
      [`${sameOriginCollectionsUrl}?saved=1&unsaved=2`]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source });

    expect(fetchCalls[1].url).to.equals(`${sameOriginCollectionsUrl}?saved=1&unsaved=2`);
    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("resolves a relative collections link against the post-redirect landing page URL", async () => {
    registry.restrictCredentialsToTrustedOrigins = true;
    stubFetch(
      {
        [sourceUrl]: makeLandingPage("/collections"),
        [crossOriginCollectionsUrl]: collectionsDoc,
      },
      undefined,
      { [sourceUrl]: "https://third-party.example.org/landing" },
    );

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    // The landing document was served from another origin, so the relative link resolves there too,
    // and credentials must be withheld from it.
    expect(fetchCalls[1].url).to.equals(crossOriginCollectionsUrl);
    expect(getAuthorization(fetchCalls[1].init)).to.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("attaches basic-auth credentials to a cross-origin collections link when restriction is disabled (legacy default)", async () => {
    stubFetch({
      [sourceUrl]: makeLandingPage(crossOriginCollectionsUrl),
      [crossOriginCollectionsUrl]: collectionsDoc,
    });

    const validation = await OgcApiFeaturesMapLayerFormat.validate({ source: createSource() });

    expect(getAuthorization(fetchCalls[1].init)).to.not.be.null;
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });

  it("withholds saved and unsaved query params from an unlisted cross-origin collections link unless trusted", async () => {
    const source = createSource();
    source.queryParams = { saved: "1" };
    source.unsavedQueryParams = { unsaved: "2" };
    stubFetch({
      [`${sourceUrl}?saved=1&unsaved=2`]: makeLandingPage(crossOriginCollectionsUrl),
      [crossOriginCollectionsUrl]: collectionsDoc,
      [`${crossOriginCollectionsUrl}?saved=1&unsaved=2`]: collectionsDoc,
    });

    let validation = await OgcApiFeaturesMapLayerFormat.validate({ source });
    expect(fetchCalls[1].url).to.equals(crossOriginCollectionsUrl);
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);

    registry.trustedCredentialsOrigins = ["https://third-party.example.org"];
    fetchCalls.length = 0;
    validation = await OgcApiFeaturesMapLayerFormat.validate({ source });
    expect(fetchCalls[1].url).to.equals(`${crossOriginCollectionsUrl}?saved=1&unsaved=2`);
    expect(validation.status).to.equals(MapLayerSourceStatus.Valid);
  });
});
