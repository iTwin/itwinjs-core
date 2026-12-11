/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/// <reference path="./src/vitest-provided-context.d.ts" />
import path from "node:path";
import { fileURLToPath } from "node:url";
import { playwright } from "@vitest/browser-playwright";
import { defineProject } from "vitest/config";
import { loopbackHost } from "@itwin/vitest-browser-bridge/ports";

const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const isDebug = process.env.VITEST_RPC_DEBUG === "1";

/** The browser RPC transports, each run as its own Vitest project against its own backend. */
export type RpcBrowserEnvironment = "http" | "websocket";

/** Create the Chrome project for one RPC transport.
 * @param frontendPort Port of the Vitest page. The global setup reads the port Vitest resolved and derives the
 * backend ports from it. Vitest starts every browser project's server when the run starts, so projects need distinct ports.
 * @param backendInspectorPort Node inspector port for the backend when `VITEST_RPC_DEBUG=1`. Each project's backend
 * stays alive for the whole run, so projects need distinct inspector ports.
 */
export function rpcBrowserProject(environment: RpcBrowserEnvironment, frontendPort: number, backendInspectorPort: number) {
  return defineProject({
    define: { "process.env.VITEST_RPC_ENVIRONMENT": JSON.stringify(environment) },
    esbuild: { target: "es2022" },
    resolve: {
      alias: {
        "@itwin/core-mobile/lib/cjs/MobileFrontend": path.resolve(packageRoot, "../../core/mobile/src/MobileFrontend.ts"),
      },
    },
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
      host: loopbackHost,
      port: frontendPort,
      strictPort: true,
    },
    test: {
      name: `chrome-${environment}`,
      dir: "src/frontend",
      include: ["**/*.test.ts"],
      exclude: [
        "**/Rpc.ElectronProtocol.test.ts",
        ...(environment === "http"
          ? ["**/IpcInvoke.test.ts"]
          : ["**/Mobile.test.ts", "**/Routing.test.ts", "**/security.test.ts"]),
      ],
      provide: { rpcEnvironment: environment, rpcBackendInspectorPort: backendInspectorPort },
      setupFiles: [path.resolve(packageRoot, "src/frontend/vitest.browser.setup.ts")],
      globalSetup: path.resolve(packageRoot, "src/browser-global-setup.ts"),
      globals: true,
      testTimeout: isDebug ? 0 : 120000,
      hookTimeout: isDebug ? 0 : 120000,
      fileParallelism: false,
      browser: {
        api: { host: loopbackHost, port: frontendPort, strictPort: true },
        enabled: true,
        provider: playwright({
          launchOptions: {
            args: [
              "--disable-web-security",
              "--no-sandbox",
              ...(isDebug ? ["--remote-debugging-port=9223"] : []),
            ],
          },
        }),
        instances: [{ browser: "chromium" }],
        headless: !isDebug,
        screenshotFailures: false,
      },
    },
  });
}
