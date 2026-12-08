import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("documents the executable isolated operator provisioning before starting services", () => {
  const readme = readFileSync("README.md", "utf8");
  const provision = readme.indexOf(
    "commonfield-local:operator docker/provision-operator.mjs",
  );
  expect(provision).toBeGreaterThan(0);
  expect(provision).toBeLessThan(readme.indexOf("docker compose up"));
  expect(readme).toContain("--network none");
});

import { mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionOperator } from "../src/server/provision-operator.js";

it("publishes exactly one protected record and refuses replacement or alias", async () => {
  const dir = await mkdtemp(join(tmpdir(), "commonfield-operator-"));
  const owner = { uid: process.getuid!(), gid: process.getgid!() };
  const input = {
    email: " OPERATOR@example.test ",
    name: " First Owner ",
    password: "inert fixture password",
  };
  try {
    await expect(
      provisionOperator(dir, owner, { ...input, password: "short" }),
    ).rejects.toThrow();
    await provisionOperator(dir, owner, input);
    const file = join(dir, "first-admin.json");
    const saved = await readFile(file, "utf8");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(saved)).toMatchObject({
      normalizedEmail: "operator@example.test",
      displayName: "First Owner",
    });
    expect(saved).not.toContain(input.password);
    await expect(provisionOperator(dir, owner, input)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(saved);
    const alias = join(dir, "alias");
    await symlink(dir, alias);
    await expect(provisionOperator(alias, owner, input)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
