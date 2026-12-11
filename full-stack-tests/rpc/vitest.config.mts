/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { defineConfig } from "vitest/config";
import { rpcBrowserProject } from "./vitest.browser.config.mts";

// One Vitest run for every RPC transport. Test files still run one at a time: the browser projects set
// fileParallelism: false, so Vitest runs every project's files in one sequential group. Only startup overlaps: Vitest
// creates all projects' Vite servers concurrently, and each Chrome project's global setup starts its backend before any
// test runs. The time saved therefore comes from three fewer Vitest processes, not from running tests in parallel.
// Because the servers and backends coexist for the whole run, each Chrome project needs its own page port (backend
// ports are derived from it) and backend inspector port. Run one project with `--project <name>`.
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
