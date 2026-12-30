import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Files that start a local anvil chain deploy core's contracts first.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
