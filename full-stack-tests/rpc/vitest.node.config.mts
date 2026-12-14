/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "unit",
    dir: "src/test",
    include: ["**/*.test.ts"],
  },
});
