import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["tests/integration/u4/*.pg.ts"], fileParallelism: false } });
