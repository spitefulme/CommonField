import { defineConfig } from "@playwright/test";

export default defineConfig({
  testMatch: "unit1.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "dot",
  use: {
    viewport: { width: 1440, height: 900 },
    actionTimeout: 8_000,
    navigationTimeout: 10_000,
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
