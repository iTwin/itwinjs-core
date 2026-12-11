/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { GuidString } from "@itwin/core-bentley";
import { IModelConnection } from "@itwin/core-frontend";
import { DtaRpcInterface } from "../common/DtaRpcInterface";

/** Mesh export to use for the frontend tiles of an iModel, instead of querying the mesh export service for the most recent one. */
const exportIds = new Map<GuidString, GuidString>();
const lookups = new Map<GuidString, Promise<URL | undefined>>();

/** Registers (or, if `exportId` is undefined, clears) the mesh export to use for the tiles of the iModel. */
export function setMeshExportId(iModelId: GuidString, exportId: GuidString | undefined): void {
  lookups.delete(iModelId);
  if (exportId)
    exportIds.set(iModelId, exportId.toLowerCase());
  else
    exportIds.delete(iModelId);
}

export function getMeshExportId(iModelId: GuidString): GuidString | undefined {
  return exportIds.get(iModelId);
}

const apiHeaders = (accessToken: string, accept: string) => ({ Authorization: accessToken, Accept: accept }); // eslint-disable-line @typescript-eslint/naming-convention

async function fetchMeshExport(exportId: GuidString, accessToken: string, urlPrefix: string | undefined): Promise<any> {
  const response = await fetch(`https://${urlPrefix ?? ""}api.bentley.com/mesh-export/${exportId}`, {
    headers: apiHeaders(accessToken, "application/vnd.bentley.itwin-platform.v1+json"),
  });
  if (!response.ok)
    throw new Error(`could not be retrieved (HTTP ${response.status})`);

  return (await response.json()).export;
}

/** Id of the latest changeset of the iModel, or "" if it has none. */
async function queryLatestChangesetId(iModelId: GuidString, accessToken: string, urlPrefix: string | undefined): Promise<string> {
  const response = await fetch(`https://${urlPrefix ?? ""}api.bentley.com/imodels/${iModelId}/changesets?$orderBy=index+desc&$top=1`, {
    headers: apiHeaders(accessToken, "application/vnd.bentley.itwin-platform.v2+json"),
  });
  if (!response.ok)
    throw new Error(`could not query the latest changeset of iModel ${iModelId} (HTTP ${response.status})`);

  return (await response.json()).changesets?.[0]?.id ?? "";
}

/** Checks that the mesh export was produced from the iModel and from the changeset that is about to be opened (the latest one if `changesetId` is undefined).
 * Throws if it was not (the error is also logged to the backend, so that it shows in the Electron console).
 */
export async function validateMeshExport(iModelId: GuidString, changesetId: string | undefined, exportId: GuidString, accessToken: string, urlPrefix: string | undefined): Promise<void> {
  const rpc = DtaRpcInterface.getClient();
  try {
    let meshExport: any;
    try {
      meshExport = await fetchMeshExport(exportId, accessToken, urlPrefix);
    } catch (err: any) {
      throw new Error(`Mesh export ${exportId} ${err.message ?? err}`);
    }

    const exportedIModelId: string = meshExport?.request?.iModelId ?? "";
    if (exportedIModelId.toLowerCase() !== iModelId.toLowerCase())
      throw new Error(`Mesh export ${exportId} was exported from iModel ${exportedIModelId || "(unknown)"}, not from iModel ${iModelId}`);

    const exportedChangesetId: string = meshExport?.request?.changesetId ?? "";
    const openedChangesetId = changesetId ?? await queryLatestChangesetId(iModelId, accessToken, urlPrefix);
    if (exportedChangesetId !== openedChangesetId)
      throw new Error(`Mesh export ${exportId} was exported at changeset ${exportedChangesetId || "(baseline)"}, but the checkpoint to open is at changeset ${openedChangesetId || "(baseline)"}${changesetId ? "" : " (the latest)"}`);
  } catch (err: any) {
    await rpc.logInfo(`ERROR: not opening the checkpoint of iModel ${iModelId}. ${err.message ?? err}`);
    throw err;
  }
}

/** Obtains the url of the tileset of the given mesh export, cached per iModel until a new export id is registered.
 * The export is validated against the iModel and the changeset before the checkpoint is opened, see [[validateMeshExport]].
 */
export async function obtainRegisteredTilesetUrl(iModel: IModelConnection, exportId: GuidString, accessToken: string, urlPrefix: string | undefined): Promise<URL | undefined> {
  const iModelId = iModel.iModelId!;
  let lookup = lookups.get(iModelId);
  if (!lookup) {
    lookup = queryExport(iModelId, exportId, accessToken, urlPrefix);
    lookups.set(iModelId, lookup);
  }

  return lookup;
}

async function queryExport(iModelId: GuidString, exportId: GuidString, accessToken: string, urlPrefix: string | undefined): Promise<URL | undefined> {
  const rpc = DtaRpcInterface.getClient();
  const log = async (message: string) => rpc.logInfo(`Mesh export ${exportId} (iModel ${iModelId}): ${message}`);

  let meshExport: any;
  try {
    meshExport = await fetchMeshExport(exportId, accessToken, urlPrefix);
  } catch (err: any) {
    await log(`WARNING: ${err.message ?? err}, no frontend tiles`);
    return undefined;
  }

  if ("Complete" !== meshExport?.status)
    await log(`WARNING: status is ${meshExport?.status}`);

  const href: string | undefined = meshExport?._links?.mesh?.href;
  if (!href) {
    await log("WARNING: has no tileset (yet), no frontend tiles");
    return undefined;
  }

  const url = new URL(href);
  url.pathname = `${url.pathname}/tileset.json`;
  await rpc.logInfo(`Frontend tiles for iModel ${iModelId} loaded from mesh export ${exportId}: ${url}`);
  return url;
}
