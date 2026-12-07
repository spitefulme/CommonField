import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../../src/server/app.js";

// Intentionally not *.test.ts: only the parent's reviewed, registered selector
// may execute this actual-PG suite. No env URL, connection or fixture fallback.
type OperatorRecord = Readonly<{
  normalizedEmail: string;
  displayName: string;
  passwordHash: string;
}>;
type Boundary =
  | "bootstrap_state"
  | "users"
  | "teams"
  | "memberships"
  | "boards"
  | "before_commit";
export type ProtectedBootstrapPgFixture = {
  readonly protocol: "commonfield-protected-bootstrap-pg/v1";
  readonly uid: 1000;
  readonly gid: 1000;
  readonly origin: string;
  readonly appPool: Pool;
  readonly operatorRecord: OperatorRecord;
  readonly loginPassword: string;
  permit(): { generation: bigint | null; nonce: string | null };
  attest(): Promise<void>;
  reset(): Promise<void>;
  restoreAuthority(): Promise<void>;
  loseAuthority(): Promise<void>;
  armFailure(boundary: Boundary): void;
};
const offered: unknown = Reflect.get(
  globalThis,
  Symbol.for("commonfield.protected-bootstrap.pg.fixture.v1"),
);
if (!offered || typeof offered !== "object")
  throw new Error("fixture_protocol_missing");
const h = offered as ProtectedBootstrapPgFixture;
if (
  h.protocol !== "commonfield-protected-bootstrap-pg/v1" ||
  h.uid !== 1000 ||
  h.gid !== 1000 ||
  !h.appPool ||
  !h.operatorRecord ||
  typeof h.loginPassword !== "string" ||
  [
    h.attest,
    h.reset,
    h.restoreAuthority,
    h.loseAuthority,
    h.armFailure,
    h.permit,
  ].some((v) => typeof v !== "function")
)
  throw new Error("fixture_protocol_invalid");

const apps: ReturnType<typeof createApp>[] = [];
function application(beforeMutationCommit?: () => Promise<void>) {
  const options = {
    publicOrigin: h.origin,
    bootstrapOperatorRecord: Object.freeze({ ...h.operatorRecord }),
    writerGeneration: () => h.permit().generation,
    writerNonce: () => h.permit().nonce,
    ...(beforeMutationCommit ? { beforeMutationCommit } : {}),
  };
  // Baseline accepts unknown options at runtime. This cast keeps a missing
  // future record seam a behavioral failure rather than a TS/setup failure.
  const app = createApp(h.appPool, options as Parameters<typeof createApp>[1]);
  apps.push(app);
  return app;
}
const teamName = "Synthetic bootstrap team";
function submit(
  app: ReturnType<typeof createApp>,
  payload: object = { teamName },
) {
  return app.inject({
    method: "POST",
    url: "/api/bootstrap",
    headers: { origin: h.origin },
    payload,
  });
}
async function counts() {
  const result = await h.appPool.query<{
    users: number;
    teams: number;
    memberships: number;
    boards: number;
    markers: number;
    sessions: number;
  }>(`SELECT
    (SELECT count(*)::int FROM users) users,
    (SELECT count(*)::int FROM teams) teams,
    (SELECT count(*)::int FROM memberships) memberships,
    (SELECT count(*)::int FROM boards) boards,
    (SELECT count(*)::int FROM bootstrap_state) markers,
    (SELECT count(*)::int FROM sessions) sessions`);
  return result.rows[0];
}
const empty = {
  users: 0,
  teams: 0,
  memberships: 0,
  boards: 0,
  markers: 0,
  sessions: 0,
};
const complete = {
  users: 1,
  teams: 1,
  memberships: 1,
  boards: 1,
  markers: 1,
  sessions: 0,
};
beforeEach(async () => {
  // These operations belong to the reviewed parent executor. Each must enforce
  // operation-specific exclusive target/role/expiry barriers before SQL.
  await h.attest();
  await h.reset();
  await h.restoreAuthority();
  expect(await counts()).toEqual(empty);
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe("registered actual-PG protected bootstrap", () => {
  it("C1 rejects the historical credential-bearing body before domain writes", async () => {
    const r = await submit(application(), {
      teamName,
      displayName: h.operatorRecord.displayName,
      email: h.operatorRecord.normalizedEmail,
      password: h.loginPassword,
    });
    expect(r.statusCode).toBe(422);
    expect(await counts()).toEqual(empty);
  });
  it.each([
    "password",
    "passwordHash",
    "email",
    "displayName",
    "credential",
    "extra",
  ])(
    "C1 rejects extra %s without public credential fallback",
    async (field) => {
      const r = await submit(application(), {
        teamName,
        [field]: "rejected-extra",
      });
      expect(r.statusCode).toBe(422);
      expect(await counts()).toEqual(empty);
    },
  );
  it("C4 atomically stores the pinned operator and exact named Team without auto-session", async () => {
    const r = await submit(application());
    expect(r.statusCode).toBe(201);
    expect(Object.keys(r.json()).sort()).toEqual(["boardId", "teamId"]);
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(await counts()).toEqual(complete);
    const result = await h.appPool.query<{ matched: boolean }>(
      `SELECT EXISTS(
      SELECT 1 FROM users u JOIN memberships m ON m.user_id=u.id
      JOIN teams t ON t.id=m.team_id JOIN boards b ON b.team_id=t.id
      WHERE u.email=$1 AND u.display_name=$2 AND u.password_hash=$3
      AND t.name=$4 AND m.role='administrator' AND m.status='active'
      AND b.id=$5 AND t.id=$6) matched`,
      [
        h.operatorRecord.normalizedEmail,
        h.operatorRecord.displayName,
        h.operatorRecord.passwordHash,
        teamName,
        r.json().boardId,
        r.json().teamId,
      ],
    );
    expect(result.rows[0]?.matched).toBe(true);
    expect(r.body.includes(h.operatorRecord.passwordHash)).toBe(false);
    expect(r.body.includes(h.loginPassword)).toBe(false);
  });
  it("C5 parallel first requests and replay leave exactly one complete singleton set", async () => {
    const app = application();
    const replies = await Promise.all([submit(app), submit(app)]);
    expect(replies.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect((await submit(app)).statusCode).toBe(409);
    expect(await counts()).toEqual(complete);
  });
  it.each<Boundary>([
    "bootstrap_state",
    "users",
    "teams",
    "memberships",
    "boards",
    "before_commit",
  ])(
    "C6 actual writes roll back at %s and a clean retry completes",
    async (boundary) => {
      h.armFailure(boundary);
      const app = application();
      const failed = await submit(app);
      expect(failed.statusCode).toBe(500);
      expect(await counts()).toEqual(empty);
      expect((await submit(app)).statusCode).toBe(201);
      expect(await counts()).toEqual(complete);
    },
  );
  it("C6 authority loss before commit never acknowledges an unfenced bootstrap", async () => {
    const app = application(() => h.loseAuthority());
    const r = await submit(app);
    expect(r.statusCode).toBe(503);
    expect(await counts()).toEqual(empty);
  });
  it("C7 uses ordinary login with the provisioned record and retains generic denial", async () => {
    const app = application();
    expect((await submit(app)).statusCode).toBe(201);
    const login = (email: string, password: string) =>
      app.inject({
        method: "POST",
        url: "/api/login",
        headers: { origin: h.origin },
        payload: { email, password },
      });
    const accepted = await login(
      h.operatorRecord.normalizedEmail,
      h.loginPassword,
    );
    expect(accepted.statusCode).toBe(200);
    expect(Boolean(accepted.headers["set-cookie"])).toBe(true);
    const wrong = await login(
      h.operatorRecord.normalizedEmail,
      "synthetic-wrong-password",
    );
    const unknown = await login(
      "unknown@example.test",
      "synthetic-wrong-password",
    );
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ code: "authentication_denied" });
    expect(unknown.json()).toEqual({ code: "authentication_denied" });
    expect(accepted.body.includes(h.loginPassword)).toBe(false);
    expect(accepted.body.includes(h.operatorRecord.passwordHash)).toBe(false);
  });
});
