import { coverageConfigDefaults, defineConfig } from 'vitest/config';
export default defineConfig({
  esbuild: {
    target: "es2022",
  },
  test: {
    dir: "src",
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
    // The tests are plain JavaScript with no native modules, so worker threads are safe and start faster than forks.
    pool: "threads",
    maxWorkers: 3,
  },
  optimizeDeps: {
    force: !(process.env.CI || process.env.TF_BUILD),
    esbuildOptions: {
      target: "es2022",
    },
  }
})
