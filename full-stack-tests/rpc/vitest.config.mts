/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { defineConfig } from "vitest/config";
import { rpcBrowserProject } from "./vitest.browser.config.mts";

// One Vitest run for every RPC transport. The projects run concurrently; each browser project owns its backend and
// uses its own page port, from which the backend ports are derived. Run one project with `--project <name>`.
export default defineConfig({
  test: {
    projects: [
      "./vitest.node.config.mts",
      rpcBrowserProject("http", 3020),
      rpcBrowserProject("websocket", 3030),
      "./vitest.electron.config.mts",
    ],
    reporters: [
      "default",
      ["junit", { outputFile: "lib/test/rpc_junit_results.xml" }],
    ],
  },
});
