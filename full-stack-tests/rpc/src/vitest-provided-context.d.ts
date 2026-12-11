/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import type {} from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** The RPC transport of a Chrome project. The global setup starts the matching backend. */
    rpcEnvironment: "http" | "websocket";
    /** Node inspector port for this project's backend when `VITEST_RPC_DEBUG=1`. Projects in one run need distinct ports. */
    rpcBackendInspectorPort: number;
  }
}
