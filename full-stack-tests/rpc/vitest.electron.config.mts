/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { electron } from "@itwin/vitest-browser-bridge/electron-provider";
import { defineConfig } from "vitest/config";

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const isDebug = process.env.VITEST_RPC_DEBUG === "1";

export default defineConfig({
  define: { "process.env.VITEST_RPC_ENVIRONMENT": JSON.stringify("electron") },
  resolve: {
    alias: {
      "@itwin/core-mobile/lib/cjs/MobileFrontend": path.resolve(packageRoot, "../../core/mobile/src/MobileFrontend.ts"),
    },
  },
  esbuild: { target: "esnext" },
  optimizeDeps: {
    force: !(process.env.CI || process.env.TF_BUILD),
    include: [
      "@itwin/core-bentley",
      "@itwin/core-common",
      "@itwin/core-frontend",
    ],
    exclude: ["electron"],
    esbuildOptions: { target: "esnext" },
  },
  server: {
    fs: {
      allow: [path.resolve(packageRoot, "../..")],
    },
  },
  test: {
    dir: "src/frontend",
    include: ["**/*.test.ts"],
    exclude: ["**/Mobile.test.ts", "**/Routing.test.ts", "**/security.test.ts"],
    setupFiles: [path.resolve(packageRoot, "src/frontend/vitest.setup.ts")],
    globals: true,
    testTimeout: isDebug ? 0 : 120000,
    hookTimeout: isDebug ? 0 : 120000,
    fileParallelism: false,
    reporters: [
      "default",
      ["junit", { outputFile: "lib/test/electron_junit_results.xml" }],
    ],
    browser: {
      enabled: true,
      provider: electron({
        backendInitModule: path.resolve(packageRoot, "lib/backend/vitest-electron.js"),
        preloadModule: path.resolve(packageRoot, "../../core/electron/lib/cjs/backend/ElectronPreload.js"),
        remoteDebuggingPort: isDebug ? 9223 : undefined,
        // A breakpoint in backend initialization or page loading must not time out startup.
        startupTimeout: isDebug ? 0 : undefined,
      }),
      instances: [{ browser: "electron" }],
      headless: !isDebug,
      screenshotFailures: false,
    },
  },
});
