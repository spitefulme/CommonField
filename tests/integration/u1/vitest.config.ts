import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/integration/u1/registered.pg.ts"],
    setupFiles: ["tests/integration/u1/fixture.ts"],
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    teardownTimeout: 30_000,
    allowOnly: false,
  },
});
