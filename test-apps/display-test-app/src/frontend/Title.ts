/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

import { OpenMode } from "@itwin/core-bentley";
import { IModelConnection } from "@itwin/core-frontend";
import { getMeshExportId } from "./MeshExportOverrides";

export function setTitle(imodel: IModelConnection) {
  let prefix = "";
  if (OpenMode.ReadWrite === imodel.openMode && imodel.isBriefcaseConnection())
    prefix = imodel.editingScope ? "[ EDIT ] " : "[ R/W ] ";

  // For an iModel of the hub: the changeset it is opened at, and the mesh export the tiles come from if one was specified.
  let details = "";
  if (imodel.iModelId) {
    const changeset = imodel.changeset;
    details = ` - changeset ${changeset.index ?? (changeset.id || "(baseline)")}`;
    const exportId = getMeshExportId(imodel.iModelId);
    if (exportId)
      details += ` - export ${exportId}`;
  }

  document.title = `${prefix}${imodel.key}${details} - Display Test App`;
}
