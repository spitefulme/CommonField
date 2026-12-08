import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("builds the verbatim Lucide notice into the web artifact copied to runtime images", () => {
  const root = new URL("../", import.meta.url);
  const notice = new URL("dist/web/lucide-LICENSE.txt", root);
  // A retained artifact must not hide a regression in the normal build step.
  rmSync(notice, { force: true });
  execFileSync(process.execPath, ["scripts/build-text-layout-assets.mjs"], {
    cwd: fileURLToPath(root), timeout: 5000, stdio: "pipe",
  });
  const source = readFileSync(new URL("src/web/lucide-LICENSE.txt", root));
  const artifact = readFileSync(notice);
  const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  expect(artifact.equals(source)).toBe(true);
  expect(hash(artifact)).toBe(hash(source));
  const dockerfile = readFileSync(new URL("Dockerfile", root), "utf8");
  expect(dockerfile.split("AS runtime")[1]).toContain("COPY --from=build /app/dist ./dist");
  const scripts = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).scripts;
  expect(scripts.build).toContain("node scripts/build-text-layout-assets.mjs");
});
