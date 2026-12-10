/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { defineConfig } from "vitest/config";
import { rpcBrowserProject } from "./vitest.browser.config.mts";

// One Vitest run for every RPC transport. Vitest runs the projects one after another, but starts every browser
// project's server, and each Chrome project's backend, when the run starts. So each Chrome project needs its own page
// port (backend ports are derived from it) and backend inspector port. Run one project with `--project <name>`.
export default defineConfig({
  test: {
    projects: [
      "./vitest.node.config.mts",
      rpcBrowserProject("http", 3020, 5858),
      rpcBrowserProject("websocket", 3030, 5859),
      "./vitest.electron.config.mts",
    ],
    reporters: [
      "default",
      ["junit", { outputFile: "lib/test/rpc_junit_results.xml" }],
    ],
  },
});
