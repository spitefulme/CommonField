import { execFileSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import {
  registration,
  verifyTarget,
} from "../../integration/u1/registration.js";
const now = 1000;
const bound = {
  schema: 1,
  project: "miro-mvp-install-qa",
  appId: "a".repeat(64),
  postgresId: "b".repeat(64),
  pgPort: 18849,
  appPort: 18846,
  databaseOid: "16384",
  serverAddress: "172.28.0.2",
  issuedAt: now,
  expiresAt: now + 900_000,
};
test("accepts a fresh run suffix while rejecting unrelated or malformed projects", () => {
  const fresh = { ...bound, project: "miro-mvp-install-qa-0123456789abcdef" };
  expect(registration(fresh, now)).toEqual(fresh);
  for (const project of [
    "miro-mvp-install-qa-x",
    "miro-mvp-install-qa-0123456789abcdeg",
    "production-0123456789abcdef",
  ])
    expect(() => registration({ ...bound, project }, now)).toThrow(
      "u1_registration_invalid",
    );
});

test("requires a current exact disposable registration with no ambient fallback", () => {
  expect(registration(bound, now)).toEqual(bound);
  for (const value of [
    { ...bound, project: "commonfield" },
    { ...bound, pgPort: 5432 },
    { ...bound, expiresAt: now },
    { ...bound, expiresAt: now + 900_001 },
    { ...bound, appId: bound.postgresId },
    { ...bound, connectionString: "ambient" },
  ]) {
    expect(() => registration(value, now)).toThrow("u1_registration_invalid");
  }
});

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
test("matches the exact registered loopback container before proceeding", () => {
  const run = {
    r: registration(bound, now),
    directory: "/inert",
    origin: "http://127.0.0.1:18846",
    remaining: () => 1000,
  };
  const row: unknown[] = [
    bound.postgresId,
    {
      "com.docker.compose.project": bound.project,
      "com.docker.compose.service": "postgres",
    },
    "running",
    { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(bound.pgPort) }] },
    { [bound.project + "_default"]: { IPAddress: bound.serverAddress } },
    { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(bound.pgPort) }] },
  ];
  vi.mocked(execFileSync).mockReturnValue(
    row.map((value) => JSON.stringify(value)).join("\n"),
  );
  expect(() => verifyTarget(run, "postgres", "running")).not.toThrow();
  expect(execFileSync).toHaveBeenCalledWith(
    "/usr/bin/docker",
    expect.arrayContaining(["inspect", bound.postgresId]),
    expect.objectContaining({ timeout: 1000 }),
  );
  for (const index of [0, 1, 2, 3, 4, 5]) {
    const changed = [...row];
    changed[index] = null;
    vi.mocked(execFileSync).mockReturnValue(
      changed.map((value) => JSON.stringify(value)).join("\n"),
    );
    expect(() => verifyTarget(run, "postgres", "running")).toThrow(
      "u1_container_binding",
    );
  }
  for (const effective of [
    { "5432/tcp": null },
    { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: String(bound.pgPort) }] },
  ]) {
    const changed = [...row];
    changed[5] = effective;
    vi.mocked(execFileSync).mockReturnValue(
      changed.map((value) => JSON.stringify(value)).join("\n"),
    );
    expect(() => verifyTarget(run, "postgres", "running")).toThrow(
      "u1_container_binding",
    );
  }
});
