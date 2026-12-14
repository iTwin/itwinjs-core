/*---------------------------------------------------------------------------------------------
 * Copyright (c) Bentley Systems, Incorporated. All rights reserved.
 * See LICENSE.md in the project root for license terms and full copyright notice.
 *--------------------------------------------------------------------------------------------*/
import path from "node:path";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { electron } from "@itwin/vitest-browser-bridge/electron-provider";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);
const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(packageRoot, ".env");
if (existsSync(envFile)) {
  const envResult = require("dotenv").config({ path: envFile });
  if (envResult.error)
    throw envResult.error;

  require("dotenv-expand")(envResult);
}
const testEnvironment = Object.fromEntries(
  Object.entries(process.env)
    .filter(([key, value]) => value !== undefined && /^(IMJS_|TEST_|ITWINJS_)/.test(key)),
);
const define: Record<string, string> = {
  "process.env.ITWINJS_FRONTEND_INTEGRATION_TEST_LOG_TO_CONSOLE": JSON.stringify(process.env.ITWINJS_FRONTEND_INTEGRATION_TEST_LOG_TO_CONSOLE) ?? "undefined",
  "process.env.IMODELJS_CORE_DIRNAME": JSON.stringify(path.resolve(packageRoot, "../..")),
};
for (const [key, value] of Object.entries(testEnvironment))
  define[`process.env.${key}`] = JSON.stringify(value);
const isDebug = process.env.VITEST_CORE_DEBUG === "1";
const grep = process.env.VITEST_CORE_GREP ?? "#integration|#performance";
const invert = process.env.VITEST_CORE_GREP_INVERT !== "false";
const testNamePattern = new RegExp(invert ? `^(?!.*(?:${grep})).*$` : grep);

export default defineConfig({
  define,
  resolve: {
    alias: [
      {
        find: "path",
        replacement: require.resolve("path-browserify"),
      },
      {
        find: /^@itwin\/core-frontend\/lib\/cjs\//,
        replacement: "@itwin/core-frontend/lib/esm/",
      },
    ],
  },
  esbuild: { target: "esnext" },
  optimizeDeps: {
    force: !(process.env.CI || process.env.TF_BUILD),
    include: [
      "@itwin/core-bentley",
      "@itwin/core-common",
      "@itwin/core-frontend",
      "@itwin/core-frontend/lib/esm/internal/test-support",
      "@itwin/core-frontend/lib/esm/internal/tile/DynamicIModelTile",
      "@itwin/core-frontend/lib/esm/internal/tile/IModelTileTree",
      "@itwin/core-frontend/lib/esm/internal/tile/ThreeDTileFormatInterpreter",
      "@itwin/core-frontend/lib/esm/tile/TileAdmin",
      "@itwin/core-frontend/lib/esm/tile/internal",
      "@itwin/core-geometry",
      "@itwin/core-quantity",
      "@itwin/ecschema-metadata",
      "@itwin/ecschema-rpcinterface-common",
      "@itwin/editor-common",
    ],
    exclude: ["electron", "@itwin/imodels-access-frontend", "@itwin/electron-authorization/Renderer"],
    esbuildOptions: {
      target: "esnext",
    },
  },
  server: {
    // Avoid Electron's resource failures when revalidating cached modules across tester iframes.
    headers: { "Cache-Control": "no-store" },
    fs: {
      allow: [path.resolve(packageRoot, "../.."), path.resolve(packageRoot, "../../core/electron")],
    },
  },
  test: {
    // A distinct name gives this project its own Vite dependency cache, so it can run concurrently with Chrome.
    name: "core-electron",
    dir: "src/frontend",
    // QueryExtents owns the performance partition; do not create tester frames for unrelated suites.
    include: !invert && grep === "#performance" ? ["**/QueryExtents.test.ts"] : ["**/*.test.ts"],
    exclude: [
      // Chrome's HTTP server health check does not apply to the in-process Electron backend.
      "**/Backend.test.ts",
      // Run expensive pixel assertions in Chrome rather than repeat them in Electron.
      "**/map/BackgroundMap.test.ts",
      "**/map/PlanProjection.test.ts",
      "**/map/PlanarClipMask.test.ts",
    ],
    setupFiles: [path.resolve(packageRoot, "src/frontend/vitest.setup.ts")],
    globals: true,
    testNamePattern,
    testTimeout: isDebug ? 0 : 240000,
    hookTimeout: isDebug ? 0 : 240000,
    fileParallelism: false,
    // Run every test file in one tester page, as Certa did; the suites start and shut down the frontend themselves.
    // Pass --isolate (e.g. `npm run test:electron:vitest -- --isolate`) to give each file a fresh page when tracking down
    // state leaking between files.
    isolate: false,
    reporters: [
      "default",
      ["junit", { outputFile: process.env.VITEST_CORE_JUNIT_FILE ?? "lib/test/junit_results_electron.xml" }],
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
