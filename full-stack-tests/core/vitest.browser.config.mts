import * as fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { loopbackHost } from "@itwin/vitest-browser-bridge/ports";

const require = createRequire(import.meta.url);
const packageRoot = path.dirname(fileURLToPath(import.meta.url));
/** Port of the Vitest page. The global setup reads the port Vitest resolved and derives the backend from it. */
const frontendPort = 3010;
const grep = process.env.VITEST_CORE_GREP ?? "#integration|#performance";
const invert = process.env.VITEST_CORE_GREP_INVERT !== "false";
const testNamePattern = new RegExp(invert ? `^(?!.*(?:${grep})).*$` : grep);
const dotenv = require("dotenv");
const dotenvExpand = require("dotenv-expand");
const envResult = dotenv.config({ path: path.join(packageRoot, ".env") });
if (!envResult.error)
  dotenvExpand(envResult);
const testEnvironment = Object.fromEntries(
  Object.entries(process.env)
    .filter(([key, value]) => value !== undefined && /^(IMJS_|TEST_|ITWINJS_)/.test(key)),
);
const define: Record<string, string> = {
  "process.env.IMODELJS_CORE_DIRNAME": JSON.stringify(path.resolve(packageRoot, "../..")),
};
for (const [key, value] of Object.entries(testEnvironment))
  define[`process.env.${key}`] = JSON.stringify(value);

const publicDirectories = [
  path.resolve(packageRoot, "../../core/frontend/lib/public"),
  path.resolve(packageRoot, "../../core/hypermodeling/lib/public"),
];
const contentTypes: Record<string, string> = {
  ".cur": "image/x-icon",
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".xml": "application/xml",
};

function serveTestPublicFiles() {
  return {
    name: "serve-core-test-public-files",
    configureServer(server: { middlewares: { use: (middleware: (request: any, response: any, next: () => void) => void) => void } }) {
      server.middlewares.use((request, response, next) => {
        if (request.url === undefined) {
          next();
          return;
        }

        const requestPath = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
        if (requestPath.includes("..")) {
          next();
          return;
        }

        for (const directory of publicDirectories) {
          const filePath = path.resolve(directory, `.${requestPath}`);
          if (!filePath.startsWith(`${directory}${path.sep}`) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile())
            continue;

          response.statusCode = 200;
          response.setHeader("Content-Type", contentTypes[path.extname(filePath)] ?? "application/octet-stream");
          fs.createReadStream(filePath).pipe(response);
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [serveTestPublicFiles()],
  publicDir: false,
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
    fs: {
      allow: [path.resolve(packageRoot, "../.."), path.resolve(packageRoot, "../../core/electron")],
    },
    host: loopbackHost,
    port: frontendPort,
    strictPort: true,
  },
  test: {
    // A distinct name gives this project its own Vite dependency cache, so it can run concurrently with Electron.
    name: "core-chrome",
    dir: "src/frontend",
    // QueryExtents owns the performance partition; do not create tester frames for unrelated suites.
    include: !invert && grep === "#performance" ? ["**/QueryExtents.test.ts"] : ["**/*.test.ts"],
    exclude: [
      // These suites require Electron's native-app/IPC APIs and run in the Electron project.
      "**/app/NativeApp.test.ts",
      "**/standalone/BriefcaseConnection.test.ts",
      "**/standalone/CatalogConnection.test.ts",
      "**/standalone/ITwinError.test.ts",
      "**/standalone/OpenStandalone.test.ts",
      "**/standalone/SnapshotConnection.test.ts",
    ],
    setupFiles: [path.resolve(packageRoot, "src/frontend/vitest.setup.ts")],
    globalSetup: path.resolve(packageRoot, "src/browser-global-setup.ts"),
    globals: true,
    testNamePattern,
    testTimeout: 240000,
    hookTimeout: 240000,
    fileParallelism: false,
    // Run every test file in one tester page, as Certa did; the suites start and shut down the frontend themselves.
    // Pass --isolate (e.g. `npm run test:chrome:vitest -- --isolate`) to give each file a fresh page when tracking down
    // state leaking between files.
    isolate: false,
    reporters: [
      "default",
      ["junit", { outputFile: process.env.VITEST_CORE_JUNIT_FILE ?? "lib/test/junit_results_chrome.xml" }],
    ],
    browser: {
      commands: {
        reportCoreChromeBackendFailure({ project }, message: string) {
          project.vitest.state.catchError(new Error(message), "Core Chrome backend preflight");
          void project.vitest.cancelCurrentRun("test-failure")
            .catch((error) => project.vitest.state.catchError(error, "Core Chrome cancellation"));
        },
      },
      api: { host: loopbackHost, port: frontendPort, strictPort: true },
      enabled: true,
      provider: playwright({
        launchOptions: { args: ["--disable-web-security", "--no-sandbox"] },
      }),
      instances: [{ browser: "chromium" }],
      headless: true,
      screenshotFailures: false,
    },
  },
});
