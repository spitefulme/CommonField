import { setTimeout as wait } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../../../src/server/app.js";
import type { ProtectedBootstrapPgFixture } from "./protected-bootstrap.pg.js";

const fixture = Reflect.get(
  globalThis,
  Symbol.for("commonfield.protected-bootstrap.pg.fixture.v1"),
) as ProtectedBootstrapPgFixture;
if (fixture?.protocol !== "commonfield-protected-bootstrap-pg/v1")
  throw new Error("fixture_protocol_missing");

let app: ReturnType<typeof createApp>;
const origin = fixture.origin;

beforeEach(async () => {
  await fixture.attest();
  await fixture.reset();
  await fixture.restoreAuthority();
});
afterEach(async () => {
  await app?.close();
});

async function login(options: Parameters<typeof createApp>[1] = {}) {
  app = createApp(fixture.appPool, {
    publicOrigin: origin,
    bootstrapOperatorRecord: fixture.operatorRecord,
    writerGeneration: () => fixture.permit().generation,
    writerNonce: () => fixture.permit().nonce,
    ...options,
  });
  const created = await app.inject({
    method: "POST",
    url: "/api/bootstrap",
    headers: { origin },
    payload: { teamName: "Lifecycle tests" },
  });
  expect(created.statusCode).toBe(201);
  const session = await app.inject({
    method: "POST",
    url: "/api/login",
    headers: { origin },
    payload: {
      email: fixture.operatorRecord.normalizedEmail,
      password: fixture.loginPassword,
    },
  });
  expect(session.statusCode).toBe(200);
  const { csrf, boardId, teamId } = session.json();
  const cookie = session.cookies.find(
    ({ name }) => name === "commonfield_session",
  );
  expect(cookie).toBeDefined();
  return {
    boardId,
    teamId,
    headers: {
      origin,
      cookie: `commonfield_session=${cookie!.value}`,
      "x-csrf-token": csrf,
    },
  };
}

const sticky = {
  operationId: "10000000-0000-4000-8000-000000000025",
  text: "Lifecycle test note",
  x: 10,
  y: 10,
  color: "yellow",
  expectedVersion: 0,
};
const counts = async () =>
  (
    await fixture.appPool.query(
      "SELECT (SELECT count(*)::int FROM stickies) AS stickies,(SELECT count(*)::int FROM operation_receipts) AS receipts",
    )
  ).rows[0];

it("rejects and rolls back a spatial transaction crossing its PostgreSQL idle cutoff", async () => {
  const { boardId, headers } = await login({
    beforeMutationCommit: () => wait(1600),
  });
  await fixture.appPool.query(
    "UPDATE sessions SET idle_expires_at=clock_timestamp()+interval '1.5 seconds'",
  );
  const result = await app.inject({
    method: "POST",
    url: `/api/boards/${boardId}/stickies`,
    headers,
    payload: sticky,
  });
  expect(result.statusCode).toBe(401);
  expect(await counts()).toEqual({ stickies: 0, receipts: 0 });
});

it("renews a replay without a second sticky or receipt", async () => {
  const { boardId, headers } = await login();
  const request = {
    method: "POST" as const,
    url: `/api/boards/${boardId}/stickies`,
    headers,
    payload: sticky,
  };
  const original = await app.inject(request);
  expect(original.statusCode).toBe(201);
  const version = async () =>
    BigInt(
      (await fixture.appPool.query("SELECT deadline_version FROM sessions"))
        .rows[0].deadline_version,
    );
  const prior = await version();
  const replay = await app.inject(request);
  expect(replay.statusCode).toBe(200);
  expect(replay.json()).toEqual(original.json());
  expect(await version()).toBe(prior + 1n);
  expect(await counts()).toEqual({ stickies: 1, receipts: 1 });
});

it("admits only one concurrent last-slot invitation lookup and durably audits both outcomes", async () => {
  const { teamId, headers } = await login({
    invitationEnvelopeKey: Buffer.alloc(32, 12),
  });
  const issued = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/invitations`,
    headers,
    payload: { email: "quota-boundary@example.test", role: "member" },
  });
  expect(issued.statusCode).toBe(201);
  const actor = (
    await fixture.appPool.query("SELECT id FROM users WHERE email=$1", [
      fixture.operatorRecord.normalizedEmail,
    ])
  ).rows[0].id;
  await fixture.appPool.query(
    `WITH sampled AS (
      SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms
    ), advanced AS (
      UPDATE invitation_lookup_clock
      SET watermark_ms=greatest(watermark_ms,sampled.now_ms)
      FROM sampled WHERE singleton=true
      RETURNING watermark_ms AS now_ms
    ) INSERT INTO invitation_lookup_quota (actor_id,team_id,last_trusted_ms,charged_ms)
      SELECT $1,$2,now_ms,array_fill(now_ms,ARRAY[29]) FROM advanced
      ON CONFLICT (actor_id,team_id) DO UPDATE
      SET last_trusted_ms=EXCLUDED.last_trusted_ms,charged_ms=EXCLUDED.charged_ms`,
    [actor, teamId],
  );
  const auditStart = (
    await fixture.appPool.query(
      "SELECT coalesce(max(id),0)::text AS id FROM invitation_lookup_audit",
    )
  ).rows[0].id;
  const request = {
    method: "GET" as const,
    url: `/api/teams/${teamId}/invitations`,
    headers,
  };
  const responses = await Promise.all([
    app.inject(request),
    app.inject(request),
  ]);
  expect(responses.map((response) => response.statusCode).sort()).toEqual([
    200, 429,
  ]);
  const allowed = responses.find((response) => response.statusCode === 200)!;
  const throttled = responses.find((response) => response.statusCode === 429)!;
  const invitationUrl = allowed.json().invitations[0].invitationUrl;
  expect(invitationUrl).toEqual(expect.any(String));
  expect(invitationUrl.length).toBeGreaterThan(0);
  expect(throttled.json()).toEqual({ code: "lookup_rate_limited" });
  expect(throttled.body).not.toContain(invitationUrl);
  expect(Number(throttled.headers["retry-after"])).toBeGreaterThan(0);
  const quota = await fixture.appPool.query(
    "SELECT cardinality(charged_ms)::int AS charged FROM invitation_lookup_quota WHERE actor_id=$1 AND team_id=$2",
    [actor, teamId],
  );
  expect(quota.rows).toEqual([{ charged: 30 }]);
  const audit = await fixture.appPool.query(
    "SELECT actor_id,team_id,outcome FROM invitation_lookup_audit WHERE id>$1 ORDER BY id",
    [auditStart],
  );
  expect(audit.rows).toEqual([
    { actor_id: actor, team_id: teamId, outcome: "allowed" },
    { actor_id: actor, team_id: teamId, outcome: "throttled" },
  ]);
});

it("drops the envelope and settles a sending attempt when provider completion crosses expiry", async () => {
  let submitted = false;
  const { teamId, headers } = await login({
    invitationEnvelopeKey: Buffer.alloc(32, 12),
    deliverInvitation: async () => {
      submitted = true;
      await fixture.appPool.query(
        "UPDATE invitations SET expires_at=clock_timestamp()-interval '1 second'",
      );
      return "sent";
    },
  });
  const issued = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/invitations`,
    headers,
    payload: { email: "lifecycle-invitee@example.test", role: "member" },
  });
  expect(issued.statusCode).toBe(201);
  const { invitationId } = issued.json();
  const completed = await app.inject({
    method: "POST",
    url: `/api/invitations/${invitationId}/delivery-attempts`,
    headers,
    payload: {},
  });
  expect(submitted).toBe(true);
  expect(completed.statusCode).toBe(409);
  const { rows } = await fixture.appPool.query(
    "SELECT i.status,i.secret_envelope IS NULL AS erased,a.status AS attempt FROM invitations i JOIN invitation_delivery_attempts a ON a.id=i.current_delivery_attempt_id WHERE i.id=$1",
    [invitationId],
  );
  expect(rows).toEqual([
    { status: "expired", erased: true, attempt: "uncertain" },
  ]);
  const list = await app.inject({
    method: "GET",
    url: `/api/teams/${teamId}/invitations`,
    headers,
  });
  expect(list.statusCode).toBe(200);
  expect(list.json().invitations[0].invitationUrl).toBeUndefined();
});

it("rejects delivery completion from an acquisition replaced during provider work", async () => {
  let original: bigint | null = null;
  const { teamId, headers } = await login({
    invitationEnvelopeKey: Buffer.alloc(32, 12),
    deliverInvitation: async () => {
      original = fixture.permit().generation;
      await fixture.loseAuthority();
      await fixture.restoreAuthority();
      return "sent";
    },
  });
  const issued = await app.inject({
    method: "POST",
    url: `/api/teams/${teamId}/invitations`,
    headers,
    payload: { email: "lifecycle-replacement@example.test", role: "member" },
  });
  expect(issued.statusCode).toBe(201);
  const { invitationId } = issued.json();
  const completion = await app.inject({
    method: "POST",
    url: `/api/invitations/${invitationId}/delivery-attempts`,
    headers,
    payload: {},
  });
  expect(original).not.toBeNull();
  expect(fixture.permit().generation).not.toEqual(original);
  expect(completion.statusCode).toBe(503);
  const { rows } = await fixture.appPool.query(
    "SELECT i.delivery_status,a.status FROM invitations i JOIN invitation_delivery_attempts a ON a.id=i.current_delivery_attempt_id WHERE i.id=$1",
    [invitationId],
  );
  expect(rows).toEqual([{ delivery_status: "queued", status: "sending" }]);
});
