/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { BentleyError, DbResult, Logger } from "@itwin/core-bentley";
import { CloudSqlite } from "../CloudSqlite";
import { IModelHost } from "../IModelHost";
import { IModelJsFs } from "../IModelJsFs";

export function getCloudCacheDir(args: CloudSqlite.CreateCloudCacheArg) {
  return args.cacheDir ?? join(IModelHost.profileDir, "CloudCaches", args.cacheName);
}

/** Retry a corrupt read-only cache once, protecting any local databases stored under its root. */
export function getReadOnlyCloudCache(args: CloudSqlite.CreateCloudCacheArg, localDir: string) {
  try {
    return CloudSqlite.CloudCaches.getCache(args);
  } catch (error) {
    if (typeof error !== "object" || error === null || !("errorNumber" in error)
      || (error.errorNumber !== DbResult.BE_SQLITE_CORRUPT && error.errorNumber !== DbResult.BE_SQLITE_NOTADB))
      throw error;

    const cacheDir = getCloudCacheDir(args);
    const cacheExists = IModelJsFs.existsSync(cacheDir);
    if (cacheExists && IModelJsFs.existsSync(localDir)) {
      const localPath = relative(realpathSync.native(cacheDir), realpathSync.native(localDir));
      if (!isAbsolute(localPath) && localPath !== ".." && !localPath.startsWith(`..${sep}`))
        throw error;
    }

    Logger.logWarning("CloudSqlite", `Recreating corrupt cache at ${cacheDir}`, { errorNumber: error.errorNumber, ...BentleyError.getErrorProps(error) });
    if (cacheExists)
      IModelJsFs.removeSync(cacheDir);
    return CloudSqlite.CloudCaches.getCache(args);
  }
}
