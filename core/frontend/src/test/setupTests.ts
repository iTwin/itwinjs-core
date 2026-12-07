// By importing a barrel file within a setup file, we would be disabling vitest's ability to mock modules. But it's the easiest way to avoid circular import runtime errors within vitest.
// Link to a section covering this issue: https://vitest.dev/guide/common-errors.html#cannot-mock-mocked-file-js-because-it-is-already-loaded
import "../core-frontend";
import { afterAll } from "vitest";
import { IModelApp } from "../IModelApp";
// Import custom matchers
import "./setupCustomMatchers";

// Test files share a page unless VITEST_ISOLATE=true. Shut down an IModelApp that a file left running, so its
// listeners and state cannot affect later files.
afterAll(async () => {
  if (IModelApp.initialized)
    await IModelApp.shutdown();
});
