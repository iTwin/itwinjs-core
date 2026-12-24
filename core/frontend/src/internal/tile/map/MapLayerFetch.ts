/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import { IModelApp } from "../../../IModelApp";
import { MapLayerRequest } from "../../../tile/internal";
import type { MapLayerProviderProperties } from "@itwin/core-common";

/** The outcome of [[fetchMapLayerRequest]].
 * @internal
 */
export interface MapLayerFetchResult {
  response: Response;
  /** True when a [[MapLayerFetchHandler]] returned this response as its own — from a credentialed send or
   * by short-circuiting. The framework then applies none of its default response handling (status-code or
   * protocol-error classification into `RequireAuth`, `UntrustedOrigin`, etc.): the handler reports failures
   * by throwing [[MapLayerAuthenticationFailedError]]. False when no handler managed the request — none is
   * registered, or every one declined — and we issued our own original request, which is exactly what we would
   * have sent without handlers and gets the default handling.
   */
  managedByHandler: boolean;
}

/** Routes an outgoing map-layer request through the pipeline of [[MapLayerFetchHandler]]s registered via
 * [[MapLayerFormatRegistry.addMapLayerFetchHandler]]; issues the default send directly when there is none or
 * every handler declines. A handler may decline, pass a copy of the request with other query parameters or
 * headers to `fetchRequest` (which offers it to the remaining handlers, then sends it credentialed), call it
 * any number of times, short-circuit with its own response, or throw [[MapLayerAuthenticationFailedError]].
 * @internal
 */
export async function fetchMapLayerRequest(args: {
  url: string;
  formatId: string;
  layerUrl: string;
  /** The layer's provider-specific settings properties, exposed as [[MapLayerRequest.layerProperties]]. */
  layerProperties?: MapLayerProviderProperties;
  /** Pre-populated headers (e.g. settings-derived basic auth), if any. */
  headers?: Headers;
  /** The call site's default send. `credentialed` is true when the send may carry handler-injected credentials
   * (every send requested by a handler), false when the request is our own original one (no handler, or all
   * declined).
   */
  send: (request: MapLayerRequest, credentialed: boolean) => Promise<Response>;
}): Promise<MapLayerFetchResult> {
  const headers = args.headers ?? new Headers();
  const { layerUrl, layerProperties, formatId } = args;
  // Snapshot: registrations changing while a handler awaits must not shift the pipeline of a request in flight.
  const handlers = [...(IModelApp.mapLayerFormatRegistry?.mapLayerFetchHandlers ?? [])];
  let parsed: URL | undefined;
  if (handlers.length > 0) {
    try {
      // Relative URLs are valid targets (fetch resolves them against the document); resolve them the same way so
      // they are not opted out of the pipeline. Parsing only: the URL sent stays the caller's unless its query changes.
      parsed = new URL(args.url, typeof document !== "undefined" ? document.baseURI : undefined);
    } catch {
      // Not a parseable URL; issue the original request unhandled.
    }
  }

  if (!parsed) {
    const unhandled = await args.send({ url: args.url, layerUrl, layerProperties, formatId, searchParams: new URLSearchParams(), headers }, false);
    return { response: unhandled, managedByHandler: false };
  }

  const original = parsed;
  const originalSearch = original.searchParams.toString();
  const request: MapLayerRequest = { url: args.url, layerUrl, layerProperties, formatId, searchParams: original.searchParams, headers };
  // Copies the mutable fields (including provider properties and their arrays; `readonly` is shallow), so a handler that
  // mutates its request in place and then declines cannot leak the mutation to the next handler or to the default
  // send. The URL string stays ours verbatim (URL serialization would normalize it) unless the query parameters
  // changed, in which case it is recomputed from them; the target never changes.
  const snapshot = (source: MapLayerRequest): MapLayerRequest => {
    const searchParams = new URLSearchParams(source.searchParams);
    let url = args.url;
    if (searchParams.toString() !== originalSearch) {
      const changed = new URL(original);
      changed.search = searchParams.toString();
      url = changed.toString();
    }
    // Properties are informational layer context, not handler-editable request data. Always clone the
    // original settings, not source.layerProperties, so forwarding a modified copy cannot change that context.
    return { url, layerUrl, layerProperties: layerProperties === undefined ? undefined : structuredClone(layerProperties), formatId, searchParams, headers: new Headers(source.headers) };
  };
  // Offers the request to handlers[index..]: a declined request goes unchanged to the next handler; a request a
  // handler sends is offered to the remaining ones, then issued credentialed.
  const dispatch = async (index: number, toOffer: MapLayerRequest): Promise<Response | undefined> => {
    for (let i = index; i < handlers.length; ++i) {
      const handled = await handlers[i](snapshot(toOffer), async (toSend) => {
        const next = snapshot(toSend);
        return (await dispatch(i + 1, next)) ?? args.send(next, true);
      });
      if (handled)
        return handled;
    }

    return undefined;
  };

  const response = await dispatch(0, request);
  if (response)
    return { response, managedByHandler: true };

  return { response: await args.send(request, false), managedByHandler: false };
}

/** The redirect policy for a request that carries credentials: browser credentials (see
 * [[MapLayerImageryProvider.includeUserCredentials]]), settings-derived basic auth, or values a fetch handler
 * injected (see [[MapLayerFetchRequest]]).
 *
 * When [[MapLayerFormatRegistry.restrictCredentialsToTrustedOrigins]] is enabled, redirects are refused
 * outright (`"error"`). `fetch` cannot be asked to follow only same-origin redirects, and by the time a
 * followed redirect can be inspected the credentials have already been delivered to the destination — so
 * refusing is the only way to honour the guarantee that credentials reach none but the origins listed in
 * [[MapLayerFormatRegistry.trustedCredentialsOrigins]]. Legitimate same-origin redirects fail as a result;
 * that is the cost of the opt-in restriction.
 *
 * When the restriction is disabled (the default), redirects are followed as before and
 * [[MapLayerImageryProvider.checkCredentialedRedirect]] reports the destination after the fact.
 * @internal
 */
export function credentialedFetchRedirect(): RequestRedirect | undefined {
  return IModelApp.mapLayerFormatRegistry?.restrictCredentialsToTrustedOrigins ? "error" : undefined;
}
