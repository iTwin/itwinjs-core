import { coverageConfigDefaults, defineConfig } from "vitest/config";
import { playwright } from '@vitest/browser-playwright';

export default defineConfig({
  esbuild: {
    target: "es2022",
  },
  test: {
    dir: "src",
    // include: ["**/<insert-file-name-here>.test.ts"],
    exclude: ["**/PrimitiveConverters.test.ts"],
    browser: {
      provider: playwright(),
      enabled: true,
      instances: [
        { browser: "chromium" }
      ],
      headless: true,
      screenshotFailures: false
    },
    coverage: {
      provider: "v8",
      include: [
        "src/**/*"
      ],
      exclude: [
        ...coverageConfigDefaults.exclude,
        "src/test/**/*",
        "**/*.d.ts",
        "**/*.d.tsx"
      ],
      reporter: [
        "text-summary",
        "lcov",
        "cobertura"
      ],
      reportsDirectory: "./lib/cjs/test/coverage",
    },
    minWorkers: 1,
    maxWorkers: 3,
  },
  optimizeDeps: {
    force: !(process.env.CI || process.env.TF_BUILD),
    esbuildOptions: {
      target: "es2022",
    },
  }
})
