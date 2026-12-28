import { decodeTeamsFrame, dualProofProfile } from "../../../src/collaboration/teams-protocol.js";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import argon2 from "argon2";
import type WebSocket from "ws";
import { createApp } from "../../../src/server/app.js";
import { StructuredLogger } from "../../../src/shared/structured-logger.js";
import { sealInvitationSecret } from "../../../src/access-control/invitation-envelope.js";
import { operationBinding } from "../../../src/collaboration/protocol.js";

const origin = "https://board.example.test";
const user = "00000000-0000-4000-8000-000000000001";
const team = "00000000-0000-4000-8000-000000000002";
const board = "00000000-0000-4000-8000-000000000003";
const note = "00000000-0000-4000-8000-000000000004";
const operationId = "00000000-0000-4000-8000-000000000005";
const invitationId = "00000000-0000-4000-8000-000000000006";
const key = "a".repeat(64);
const token = "invitation-secret-".repeat(4);
const digest = (s: string) => createHash("sha256").update(s).digest();
const headers = {
  origin,
  cookie: "commonfield_session=session",
  "x-csrf-token": "csrf",
};
const ok = (rows: object[] = []) => ({ rows, rowCount: rows.length });
type QueryReply = ReturnType<typeof ok>;
type Override = (
  sql: string,
  params: unknown[],
) => QueryReply | undefined | Promise<QueryReply | undefined>;
const apps: ReturnType<typeof createApp>[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
});
function invitation(overrides: Record<string, unknown> = {}) {
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  return {
    id: invitationId,
    team_id: team,
    email: "invitee@example.test",
    role: "member",
    status: "pending",
    expires_at: expiresAt,
    delivery_status: "not_requested",
    delivery_attempts: 0,
    team_name: "Team",
    inviter_name: "Owner",
    secret_envelope: sealInvitationSecret(
      token,
      {
        invitationId,
        teamId: team,
        email: "invitee@example.test",
        role: "member",
        expiresAt,
        canonicalOrigin: origin,
      },
      key,
    ),
    ...overrides,
  };
}
function harness(
  override: Override = () => undefined,
  options: Parameters<typeof createApp>[1] = {},
) {
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const custom = await override(sql, params);
    if (custom !== undefined) return custom;
    if (sql.startsWith("SELECT user_id,csrf_digest"))
      return ok(
        Buffer.isBuffer(params[0]) && params[0].equals(digest("session"))
          ? [{ user_id: user, csrf_digest: digest("csrf") }]
          : [],
      );
    if (sql.includes("FROM writer_epoch") || sql.includes("FROM public.commonfield_bootstrap_epoch_fence()"))
      return ok([{ generation: "1", owner_nonce: "owner" }]);
    if (
      (sql.startsWith("SELECT 1 FROM sessions") &&
        sql.includes("revoked_at")) ||
      sql.startsWith("SELECT id_digest FROM sessions")
    )
      return ok([{ id_digest: digest("session") }]);
    if (sql.startsWith("SELECT 1 FROM boards") || sql.startsWith("SELECT 1,b.team_id FROM boards")) return ok([{ team_id: team }]);

    if (sql.startsWith("SELECT i.team_id FROM invitations")) return ok([{ team_id: team }]);
    if (sql.startsWith("SELECT id, delivery_status, delivery_attempts")) return ok([{ id: invitationId, delay_ms: "60000", delivery_status: "not_requested", delivery_attempts: 0 }]);
    if (sql.startsWith("WITH due AS")) return ok();
    if (sql.startsWith("SELECT GREATEST")) return ok([{ delay_ms: "60000" }]);
    if (sql.startsWith("SELECT 1 FROM memberships")) return ok([{}]);
    if (sql.startsWith("SELECT id FROM memberships"))
      return ok([{ id: "membership" }]);
    if (sql.startsWith("SELECT b.team_id")) return ok([{ team_id: team }]);
    if (sql.startsWith("SELECT public.reserve_login_attempt")) return ok([{ admitted: true }]);
    if (sql.startsWith("SELECT b.id,m.team_id"))
      return ok([{ id: board, team_id: team, role: "administrator" }]);
    if (sql.startsWith("SELECT b.id,b.name"))
      return ok([{ id: board, name: "Team board" }]);
    if (sql.startsWith("SELECT u.id,u.email"))
      return ok([
        { id: user, email: "owner@example.test", role: "administrator" },
      ]);
    if (sql.startsWith("SELECT watermark_ms FROM invitation_lookup_clock"))
      return ok([{ watermark_ms: "0" }]);
    if (sql.startsWith("SELECT floor(extract(epoch FROM clock_timestamp())"))
      return ok([{ now_ms: String(Date.now()) }]);
    if (sql.startsWith("SELECT i.id")) return ok([invitation()]);
    if (sql.startsWith("SELECT id,team_id,email,role FROM invitations"))
      return ok([
        {
          id: invitationId,
          team_id: team,
          email: "invitee@example.test",
          role: "member",
        },
      ]);
    if (
      sql.startsWith("SELECT") ||
      ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)
    )
      return ok();
    if (sql.startsWith("UPDATE") || sql.startsWith("INSERT"))
      return ok([{ id: invitationId, deadline_version: "2" }]);
    throw new Error("Unexpected SQL in test harness");
  });
  const release = vi.fn();
  const app = createApp(
    { query, connect: async () => ({ query, release }) } as never,
    {
      publicOrigin: origin,
      invitationEnvelopeKey: key,
      generateSecret: () => token,
      ...options,
    },
  );
  apps.push(app);
  const request = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: object,
    extraHeaders = headers,
  ) =>
    app.inject({
      method,
      url,
      headers: extraHeaders,
      ...(payload ? { payload } : {}),
    });
  return { app, request, query, release };
}

// Characterization of the public Fastify handlers against a deterministic DB boundary.
// These tests intentionally pass against existing behavior, not invented bug REDs.
describe("portable application routes", () => {
  it("rejects a Teams command with no originating ready connection before starting a transaction", async () => {
    const h = harness(undefined, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1) });
    const body = {
      contract: "teams-v1", boardId: board, operationId: invitationId, tabProof: "unbound-fixture",
      expectedBoardRevision: "0", preconditions: [], action: {
        kind: "transform-selection", ids: [board], transform: { type: "translate", dx: 1, dy: 0 },
      },
    };
    const target = `/api/teams/v1/boards/${board}/commands`;
    expect((await h.request("POST", target, body)).json()).toEqual({ code: "connection_unavailable" });
    expect((await h.request("POST", target, { ...body, actorId: user })).statusCode).toBe(422);
    expect((await h.request("POST", target, body, { ...headers, origin: "https://foreign.invalid" })).statusCode).toBe(403);
    expect(h.query.mock.calls.some(([sql]) => sql === "BEGIN")).toBe(false);
  });

  it("requires the existing session before looking up a Teams receipt", async () => {
    const h = harness(undefined, { writerGeneration: () => 1n, writerNonce: () => "owner" });
    const response = await h.app.inject({ method: "GET", url: `/api/teams/v1/boards/${board}/receipts/${invitationId}` });
    expect(response.statusCode).toBe(401);
    expect(h.query.mock.calls.some(([sql]) => sql.includes("canvas_operation_receipts"))).toBe(false);
  });
  it("serves readiness and preserves unavailable readiness details", async () => {
    expect((await harness().request("GET", "/api/ready")).json()).toEqual({
      ready: true,
    });
    const a = harness(() => undefined, {
      readiness: () => ({ ready: false, code: "database_unavailable" }),
    });
    expect((await a.request("GET", "/api/ready")).statusCode).toBe(503);
    expect(
      (
        await harness(() => undefined, { isWriterReady: () => false }).request(
          "GET",
          "/api/ready",
        )
      ).json().code,
    ).toBe("writer_ownership_lost");
  });
  it.each(["/api/missing", "/ws/missing", "/missing.js"])(
    "does not serve the SPA for %s",
    async (url) => {
      const r = await harness().request("GET", url);
      expect(r.statusCode).toBe(404);
      expect(r.json()).toEqual({ code: "not_found" });
    },
  );
  it.each([
    ["POST", "/api/logout"],
    ["POST", `/api/teams/${team}/invitations`],
    ["DELETE", `/api/teams/${team}/invitations/${invitationId}`],
    ["GET", `/api/teams/${team}/invitations`],
    ["POST", `/api/invitations/${invitationId}/revoke`],
    ["POST", `/api/invitations/${invitationId}/delivery-attempts`],
    ["DELETE", `/api/teams/${team}/members/${user}`],
    ["GET", "/api/session"],
    ["GET", `/api/boards/${board}`],
    ["POST", `/api/boards/${board}/stickies`],
    ["PUT", `/api/boards/${board}/sticky`],
  ] as const)("requires authentication for %s %s", async (method, url) => {
    const h = harness();
    const r = await h.request(
      method,
      url,
      {},
      { origin, cookie: "", "x-csrf-token": "csrf" },
    );
    expect(r.statusCode).toBe(401);
    expect(r.json().code).toBe("authentication_required");
    expect(h.release).not.toHaveBeenCalled();
  });
  it.each([
    ["POST", "/api/logout"],
    ["POST", `/api/teams/${team}/invitations`],
    ["DELETE", `/api/teams/${team}/invitations/${invitationId}`],
    ["POST", `/api/invitations/${invitationId}/revoke`],
    ["POST", `/api/invitations/${invitationId}/delivery-attempts`],
    ["DELETE", `/api/teams/${team}/members/${user}`],
    ["POST", `/api/boards/${board}/stickies`],
    ["PUT", `/api/boards/${board}/sticky`],
  ] as const)(
    "protects mutation %s %s from foreign origins",
    async (method, url) => {
      const h = harness();
      const r = await h.request(
        method,
        url,
        {},
        { ...headers, origin: "https://foreign.example.test" },
      );
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe("request_protection_failed");
      expect(h.release).not.toHaveBeenCalled();
    },
  );
  it("rejects revoked or expired sessions", async () => {
    const r = await harness((sql) =>
      sql.startsWith("SELECT user_id") ? ok() : undefined,
    ).request("GET", "/api/session");
    expect(r.statusCode).toBe(401);
  });
  it("logs in with normalized identity and sends only an HttpOnly secure session cookie", async () => {
    const hash = await argon2.hash("correct horse battery");
    const h = harness(
      (sql) =>
        sql.startsWith("SELECT id,password_hash")
          ? ok([{ id: user, password_hash: hash }])
          : undefined,
      { secureCookies: true },
    );
    const r = await h.request("POST", "/api/login", {
      email: "Owner@Example.Test",
      password: "correct horse battery",
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      boardId: board,
      teamId: team,
      role: "administrator",
      csrf: expect.any(String),
    });
    expect(r.headers["set-cookie"]).toContain("HttpOnly");
    expect(r.headers["set-cookie"]).toContain("Secure");
    expect(r.body).not.toContain(token);
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("WHERE email=$1"),
      ["owner@example.test"],
    );
    expect(h.release).toHaveBeenCalledOnce();
  });
  it.each([{}, { email: "unknown@example.test", password: "password" }])(
    "denies malformed or unknown login",
    async (payload) => {
      const r = await harness().request("POST", "/api/login", payload);
      expect(r.statusCode).toBe(401);
      expect(r.json().code).toBe("authentication_denied");
    },
  );
  it("denies an incorrect password", async () => {
    const hash = await argon2.hash("correct horse battery");
    expect(
      (
        await harness((sql) =>
          sql.startsWith("SELECT id,password_hash")
            ? ok([{ id: user, password_hash: hash }])
            : undefined,
        ).request("POST", "/api/login", {
          email: "owner@example.test",
          password: "wrong",
        })
      ).statusCode,
    ).toBe(401);
  });
  it("revokes the current session and clears its cookie", async () => {
    const h = harness();
    const r = await h.request("POST", "/api/logout");
    expect(r.statusCode).toBe(204);
    expect(r.headers["set-cookie"]).toContain("Max-Age=0");
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("SET revoked_at=now()"),
      [digest("session")],
    );
    expect(h.query).toHaveBeenCalledWith("COMMIT");
    expect(h.release).toHaveBeenCalledOnce();
  });
  it("recovers the same CSRF across shared-cookie tabs and exposes only active team state", async () => {
    const h = harness();
    const r = await h.request("GET", "/api/session");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      boardId: board,
      teamId: team,
      role: "administrator",
      members: [
        { id: user, email: "owner@example.test", role: "administrator" },
      ],
      deliveryAvailable: false,
    });
    expect(r.json().invitations[0].invitationUrl).toContain(
      encodeURIComponent(token),
    );
    const sibling = await h.request("GET", "/api/session");
    expect(sibling.statusCode).toBe(200);
    expect(sibling.json().csrf).toBe(r.json().csrf);
    expect(h.query.mock.calls.some(([sql]) => sql.includes("csrf_digest=$2"))).toBe(false);

  });
  it("reads the roster under the requesting member's authorization locks", async () => {
    let locked = false;
    const h = harness((sql) => {
      if (sql.startsWith("SELECT b.id,m.team_id")) {
        locked = true;
        return ok([{ id: board, team_id: team, role: "member" }]);
      }
      if (sql === "COMMIT") locked = false;
      if (sql.startsWith("SELECT u.id,u.email")) {
        expect(locked).toBe(true);
        return ok([]);
      }
    });
    expect((await h.request("GET", "/api/session")).statusCode).toBe(200);
  });

  it("does not expose invitations to ordinary members or query a nonexistent team", async () => {
    for (const rows of [[{ id: board, team_id: team, role: "member" }], []]) {
      const h = harness((sql) =>
        sql.startsWith("SELECT b.id,m.team_id") ? ok(rows) : undefined,
      );
      const r = await h.request("GET", "/api/session");
      expect(r.statusCode).toBe(200);
      expect(r.json().invitations).toEqual([]);
      expect(
        h.query.mock.calls.some(([sql]) => sql.startsWith("SELECT i.id")),
      ).toBe(false);
    }
  });
  it("rolls back a session that expires during renewal", async () => {
    const h = harness((sql) =>
      sql.startsWith("UPDATE sessions SET last_seen_at") ? ok() : undefined,
    );
    expect((await h.request("GET", "/api/session")).statusCode).toBe(401);
    expect(h.query).toHaveBeenCalledWith("ROLLBACK");
    expect(h.release).toHaveBeenCalledTimes(2);
  });
  it("returns numeric spatial coordinates and versions without leaking DB encodings", async () => {
    const h = harness((sql) =>
      sql.startsWith("SELECT id,text,x,y,color,version")
        ? ok([
            {
              id: note,
              text: "hello",
              x: "2.25",
              y: "-3.5",
              color: "pink",
              version: "7",
            },
          ])
        : undefined,
    );
    expect((await h.request("GET", `/api/boards/${board}`)).json()).toEqual({
      id: board,
      name: "Team board",
      stickies: [
        {
          id: note,
          text: "hello",
          x: 2.25,
          y: -3.5,
          color: "pink",
          version: 7,
        },
      ],
      sticky: {
        id: note,
        text: "hello",
        x: 2.25,
        y: -3.5,
        color: "pink",
        version: 7,
      },
    });
  });
  it("returns an empty board and hides inaccessible board existence", async () => {
    expect(
      (await harness().request("GET", `/api/boards/${board}`)).json().sticky,
    ).toBeNull();
    const r = await harness((sql) =>
      sql.startsWith("SELECT b.id,b.name") ? ok() : undefined,
    ).request("GET", `/api/boards/${board}`);
    expect(r.statusCode).toBe(404);
    expect(r.json().code).toBe("board_not_found");
  });
});

const inviteUrl = `/api/teams/${team}/invitations`;
const deliveryUrl = `/api/invitations/${invitationId}/delivery-attempts`;
describe("invitation inventory and delivery handlers", () => {
  it("creates a normalized invitation, retains an encrypted secret and returns no-cache headers", async () => {
    const h = harness();
    const r = await h.request("POST", inviteUrl, {
      email: "Invitee@Example.Test",
      role: "member",
    });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({
      email: "invitee@example.test",
      role: "member",
      token,
      deliveryStatus: "unsent",
      lifecycleStatus: "pending",
    });
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    const insert = h.query.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO invitations"),
    )!;
    expect(insert[1]![4]).toEqual(digest(token));
    expect(insert[1]![6]).toBeInstanceOf(Buffer);
    expect((insert[1]![6] as Buffer).toString()).not.toContain(token);
  });
  it.each([
    ["invalid", 422, "invalid_invitation"],
    ["configuration", 503, "invitation_configuration_unavailable"],
    ["admin", 404, "team_not_found"],
    ["member", 409, "already_member"],
    ["currentAdmin", 404, "team_not_found"],
  ])(
    "rejects invitation creation at %s boundary",
    async (which, status, code) => {
      const h = harness(
        (sql) => {
          if (which === "admin" && sql.startsWith("SELECT 1 FROM memberships"))
            return ok();
          if (which === "member" && sql.startsWith("SELECT 1 FROM users"))
            return ok([{}]);
          if (
            which === "currentAdmin" &&
            sql.startsWith("SELECT id FROM memberships")
          )
            return ok();
          return undefined;
        },
        which === "configuration" ? { invitationEnvelopeKey: "" } : {},
      );
      const r = await h.request(
        "POST",
        inviteUrl,
        which === "invalid"
          ? {}
          : { email: "invitee@example.test", role: "member" },
      );
      expect(r.statusCode).toBe(status);
      expect(r.json().code).toBe(code);
      expect(
        h.query.mock.calls.some(([sql]) =>
          sql.startsWith("INSERT INTO invitations"),
        ),
      ).toBe(false);
    },
  );
  it.each([
    { status: "accepted" },
    { status: "revoked" },
    { expires_at: new Date(0) },
    { secret_envelope: Buffer.from("corrupt") },
    { secret_envelope: null },
  ])(
    "does not redisclose terminal, expired, absent or unreadable secrets: %j",
    async (changes) => {
      const h = harness((sql) =>
        sql.startsWith("SELECT i.id") ? ok([invitation(changes)]) : undefined,
      );
      const r = await h.request("GET", inviteUrl);
      expect(r.statusCode).toBe(200);
      expect(r.json().invitations[0].invitationUrl).toBeUndefined();
      if (changes.expires_at)
        expect(r.json().invitations[0].lifecycleStatus).toBe("expired");
    },
  );
  it("settles expired invitations durably before inventory is disclosed", async () => {
    const h = harness();
    expect((await h.request("GET", inviteUrl)).statusCode).toBe(200);
    const calls = h.query.mock.calls.map(([sql]) => sql);
    const expiry = calls.findIndex((sql) => sql.includes("status='expired',secret_envelope=NULL"));
    expect(expiry).toBeGreaterThan(-1);
    expect(calls[expiry]).toContain("status='uncertain'");
    expect(expiry).toBeLessThan(calls.findIndex((sql) => sql.startsWith("SELECT i.id")));
  });

  it("does not disclose a new invite after the issuing writer changes during commit", async () => {
    let generation = 1n;
    const h = harness((sql) => { if (sql === "COMMIT") generation = 2n; return undefined; },
      { writerGeneration: () => generation, writerNonce: () => "owner" });
    const response = await h.request("POST", inviteUrl, { email: "new@example.test", role: "member" });
    expect(response.statusCode).toBe(503);
    expect(response.json().invitationUrl).toBeUndefined();
    expect(h.query).not.toHaveBeenCalledWith("ROLLBACK");
  });

  it("rejects a bare confirmation before resending an uncertain invitation", async () => {
    const send = vi.fn(async () => "sent" as const);
    const h = harness((sql) => sql.startsWith("SELECT i.id") ?
      ok([invitation({delivery_status: "uncertain", delivery_attempts: 4, team_name: "Team", inviter_name: "Owner"})]) : undefined,
      {deliverInvitation: send});
    const response = await h.request("POST", deliveryUrl, {uncertainResendConfirmed: true});
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(send).not.toHaveBeenCalled();
  });

  it("denies invitation redisclosure when its durable audit cannot be written", async () => {
    const h = harness((sql) => {
      if (sql.startsWith("INSERT INTO invitation_lookup_audit")) throw new Error("audit unavailable");
      return undefined;
    });
    const r = await h.request("GET", inviteUrl);
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toContain(token);
    expect(h.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE sessions"))).toBe(false);
  });

  it("shares the durable last slot across concurrent inventory lookups", async () => {
    const now = Date.now();
    const charges = Array<number>(29).fill(now);
    let unlock: (() => void) | undefined;
    let tail = Promise.resolve();
    let locked = false;
    const h = harness(async (sql, params) => {
      if (sql.startsWith("SELECT watermark_ms FROM invitation_lookup_clock")) {
        const previous = tail;
        tail = new Promise<void>((resolve) => {
          void previous.then(() => {
            unlock = resolve;
          });
        });
        await previous;
        locked = true;
        return ok([{ watermark_ms: String(now) }]);
      }
      if (sql.startsWith("SELECT last_trusted_ms"))
        return ok([{ last_trusted_ms: String(now), charged_ms: [...charges] }]);
      if (sql.startsWith("SELECT floor(extract"))
        return ok([{ now_ms: String(now) }]);
      if (sql.startsWith("INSERT INTO invitation_lookup_quota"))
        charges.splice(0, charges.length, ...(params[3] as number[]));
      if (sql === "COMMIT" && locked) {
        locked = false;
        unlock?.();
      }
      return undefined;
    });
    const [a, b] = await Promise.all([h.request("GET", inviteUrl), h.request("GET", inviteUrl)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 429]);
    expect(charges).toHaveLength(30);
    const refused = [a,b].find((r) => r.statusCode === 429)!;
    expect(refused.headers["retry-after"]).toBe("60");
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect(refused.body).not.toContain(token);
  });

  it("audits unscoped denial without charging and fails closed on clock regression", async () => {
    const denied = harness((sql) => sql.startsWith("SELECT 1 FROM memberships") ? ok() : undefined);
    expect((await denied.request("GET", inviteUrl)).statusCode).toBe(404);
    expect(denied.query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO invitation_lookup_audit"), [user, null, "denied"]);
    expect(denied.query.mock.calls.some(([sql]) => sql.includes("invitation_lookup_quota"))).toBe(false);
    const regressed = harness((sql) => sql.startsWith("SELECT watermark_ms") ? ok([{watermark_ms: String(Date.now() + 60_000)}]) : undefined);
    const response = await regressed.request("GET", inviteUrl);
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain(token);
    expect(regressed.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO invitation_lookup_quota"))).toBe(false);
  });

  it("hides the inventory from nonadministrators", async () => {
    expect(
      (
        await harness((sql) =>
          sql.startsWith("SELECT 1 FROM memberships") ? ok() : undefined,
        ).request("GET", inviteUrl)
      ).statusCode,
    ).toBe(404);
  });
  it.each([
    `${inviteUrl}/${invitationId}`,
    `/api/invitations/${invitationId}/revoke`,
  ])("revokes only eligible invitation at %s", async (url) => {
    const method = url.endsWith("revoke") ? "POST" : "DELETE";
    const h = harness();
    expect((await h.request(method, url)).statusCode).toBe(204);
    expect(
      h.query.mock.calls.find(([sql]) =>
        sql.startsWith("UPDATE invitations"),
      )?.[0],
    ).toContain("secret_envelope=NULL");
    const calls = h.query.mock.calls.map(([sql]) => sql);
    const settlement = calls.findIndex((sql) =>
      sql.startsWith("UPDATE invitation_delivery_attempts") &&
      sql.includes("status='uncertain'") && sql.includes("status='sending'"),
    );
    expect(settlement).toBeGreaterThan(calls.findIndex((sql) => sql.startsWith("UPDATE invitations")));
    expect(settlement).toBeLessThan(calls.indexOf("COMMIT"));
    const denied = harness((sql) =>
      sql.startsWith("UPDATE invitations") ? ok() : undefined,
    );
    const r = await denied.request(method, url);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("invitation_terminal");
  });
  it.each(["sent", "failed", "uncertain", "throws"] as const)(
    "persists transport outcome %s after claiming delivery",
    async (outcome) => {
      const send = vi.fn(async () => {
        if (outcome === "throws") throw new Error("transport failed");
        return outcome;
      });
      const h = harness(() => undefined, { deliverInvitation: send });
      const r = await h.request("POST", deliveryUrl, {});
      const expected = outcome === "throws" ? "uncertain" : outcome;
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({
        deliveryStatus: expected,
        deliveryTransport: "local_capture",
      });
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: "invitee@example.test",
          text: expect.stringContaining(token),
          html: expect.stringContaining("Team"),
        }),
      );
      expect(h.query).toHaveBeenCalledWith(
        expect.stringContaining("last_delivery_at=now()"),
        [invitationId, expect.any(String), expected],
      );
      expect(h.release).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    ["missing", "invitation_not_deliverable"],
    ["expired", "invitation_not_deliverable"],
    ["revoked", "invitation_not_deliverable"],
    ["queued", "delivery_not_eligible"],
    ["uncertain", "uncertain_resend_confirmation_required"],
    ["corrupt", "invitation_secret_unavailable"],
  ])("does not send when delivery is %s", async (state, code) => {
    const send = vi.fn(async () => "sent" as const);
    const h = harness(
      (sql) =>
        sql.startsWith("SELECT i.id")
          ? ok(
              state === "missing"
                ? []
                : [
                    invitation(
                      state === "expired"
                        ? { expires_at: new Date(0) }
                        : state === "revoked"
                          ? { status: "revoked" }
                          : state === "corrupt"
                            ? { secret_envelope: Buffer.from("bad") }
                            : { delivery_status: state },
                    ),
                  ],
            )
          : undefined,
      { deliverInvitation: send },
    );
    const r = await h.request("POST", deliveryUrl, {});
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe(code);
    expect(send).not.toHaveBeenCalled();
  });
  it("requires delivery configuration and a closed confirmation body", async () => {
    expect((await harness().request("POST", deliveryUrl, {})).statusCode).toBe(
      503,
    );
    expect(
      (
        await harness(() => undefined, {
          deliverInvitation: async () => "sent",
        }).request("POST", deliveryUrl, { unexpected: true })
      ).statusCode,
    ).toBe(422);
  });
  it.each(["admin", "claim", "unique", "completion"])(
    "does not report a successful delivery when %s loses a race",
    async (phase) => {
      const send = vi.fn(async () => "sent" as const);
      const h = harness(
        (sql) => {
          if (phase === "admin" && sql.startsWith("SELECT 1 FROM memberships"))
            return ok();
          if (
            phase === "claim" &&
            sql.startsWith("UPDATE invitations SET delivery_status='queued'")
          )
            return ok();
          if (
            phase === "unique" &&
            sql.startsWith("INSERT INTO invitation_delivery_attempts")
          )
            throw Object.assign(new Error("collision"), { code: "23505" });
          if (
            phase === "completion" &&
            sql.startsWith("UPDATE invitations SET delivery_status=$3")
          )
            return ok();
          return undefined;
        },
        { deliverInvitation: send },
      );
      const r = await h.request("POST", deliveryUrl, {});
      expect(r.statusCode).toBe(phase === "admin" ? 404 : 409);
      expect(send).toHaveBeenCalledTimes(phase === "completion" ? 1 : 0);
      expect(h.release).toHaveBeenCalledTimes(phase === "completion" ? 2 : 1);
      if (phase === "completion")
        expect(h.query).toHaveBeenCalledWith(
          expect.stringContaining("UPDATE invitation_delivery_attempts"),
          [expect.any(String), "uncertain"],
        );
    },
  );
  it("allows only the currently reviewed attempt when resending an uncertain SMTP delivery", async () => {
    const attempt = { id: invitationId, generation: 4 };
    const send = vi.fn(async () => "sent" as const);
    const h = harness((sql) => {
      const row = { delivery_status: "uncertain", delivery_attempts: 4, current_delivery_attempt_id: invitationId, current_attempt_generation: 4 };
      if (sql.startsWith("SELECT i.id")) return ok([invitation(row)]);
      if (sql.startsWith("SELECT id, delivery_status, delivery_attempts"))
        return ok([{ ...row, delay_ms: "60000" }]);
      return undefined;
    }, { deliverInvitation: send, deliveryTransport: "smtp" });
    expect((await h.request("POST", deliveryUrl, {confirmAttempt: {...attempt, generation: 3}})).statusCode).toBe(409);
    expect(send).not.toHaveBeenCalled();
    expect((await h.request("POST", deliveryUrl, {confirmAttempt: attempt})).json())
      .toMatchObject({ deliveryStatus: "sent", deliveryTransport: "smtp", currentAttempt: {generation: 5} });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("acceptance and membership handlers", () => {
  const payload = {
    token,
    email: "invitee@example.test",
    displayName: "Invitee",
    password: "correct horse battery",
  };
  it("creates an invited identity, membership and session in one transaction", async () => {
    const h = harness();
    const r = await h.request("POST", "/api/invitations/accept", payload);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({
      userId: expect.any(String),
      csrf: expect.any(String),
    });
    expect(r.headers["set-cookie"]).toContain("HttpOnly");
    const insert = h.query.mock.calls.find(([sql]) =>
      sql.startsWith("INSERT INTO users"),
    )!;
    expect(await argon2.verify(String(insert[1]![3]), payload.password)).toBe(
      true,
    );
    expect(h.query).toHaveBeenCalledWith("COMMIT");
    expect(h.release).toHaveBeenCalledOnce();
  });
  it.each([
    {},
    { ...payload, email: "wrong@example.test" },
    { ...payload, displayName: undefined },
    { ...payload, password: "short" },
  ])("rejects invalid acceptance without creating a user: %j", async (body) => {
    const h = harness();
    const r = await h.request("POST", "/api/invitations/accept", body);
    expect([409, 422]).toContain(r.statusCode);
    expect(
      h.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO users")),
    ).toBe(false);
  });
  it("requires existing identity login and accepts only that identity", async () => {
    for (const id of [user, "other-user"]) {
      const h = harness((sql) =>
        sql.startsWith("SELECT id FROM users") ? ok([{ id }]) : undefined,
      );
      const r = await h.request("POST", "/api/invitations/accept", payload);
      expect(r.statusCode).toBe(id === user ? 200 : 401);
      if (id === user) expect(r.json()).toEqual({ userId: user });
      else expect(r.json().code).toBe("existing_identity_login_required");
    }
  });
  it("refuses to revoke the last active administrator", async () => {
    const h = harness((sql) => sql.startsWith("SELECT user_id,role,status")
      ? ok([{ user_id: user, role: "administrator", status: "active" }])
      : undefined);
    const response = await h.request("DELETE", `/api/teams/${team}/members/${user}`);
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("last_administrator");
    expect(h.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE memberships"))).toBe(false);
  });
  it("revokes a member only when the actor is an active administrator", async () => {
    for (const role of ["administrator", "member"]) {
      const h = harness((sql) =>
        sql.startsWith("SELECT user_id,role,status")
          ? ok([{ user_id: user, role, status: "active" }, { user_id: note, role: "administrator", status: "active" }])
          : undefined,
      );
      const r = await h.request("DELETE", `/api/teams/${team}/members/${user}`);
      expect(r.statusCode).toBe(role === "administrator" ? 204 : 404);
      expect(
        h.query.mock.calls.some(([sql]) =>
          sql.startsWith("UPDATE memberships"),
        ),
      ).toBe(role === "administrator");
      expect(h.release).toHaveBeenCalledOnce();
    }
  });
});

const spatial = {
  operationId,
  stickyId: note,
  text: "hello",
  expectedVersion: 0,
  x: 2.25,
  y: -3.5,
  color: "pink",
};
describe("board mutation transaction boundaries", () => {
  it.each([true, false])(
    "persists a spatial %s creation flag and its receipt",
    async (creating) => {
      const h = harness((sql) =>
        !creating && sql.startsWith("SELECT text,x,y")
          ? ok([{ text: "old", x: 0, y: 0, color: "yellow", version: "1" }])
          : undefined,
      );
      const r = await h.request(
        creating ? "POST" : "PATCH",
        `/api/boards/${board}/stickies${creating ? "" : `/${note}`}`,
        { ...spatial, expectedVersion: creating ? 0 : 1 },
      );
      expect(r.statusCode).toBe(creating ? 201 : 200);
      expect(r.json()).toEqual({
        id: note,
        text: "hello",
        x: 2.25,
        y: -3.5,
        color: "pink",
        version: creating ? 1 : 2,
      });
      expect(
        h.query.mock.calls.some(([sql]) =>
          sql.startsWith("INSERT INTO operation_receipts"),
        ),
      ).toBe(true);
      expect(h.query).toHaveBeenCalledWith("COMMIT");
      expect(h.release).toHaveBeenCalledOnce();
    },
  );
  it.each(["spatial", "legacy"])(
    "rejects invalid %s mutation inputs and unavailable writers",
    async (kind) => {
      const method = kind === "spatial" ? "POST" : "PUT";
      const url = `/api/boards/${board}/${kind === "spatial" ? "stickies" : "sticky"}`;
      for (const payload of [{}, { ...spatial, text: "x".repeat(10001) }])
        expect((await harness().request(method, url, payload)).statusCode).toBe(
          422,
        );
      expect(
        (
          await harness(() => undefined, {
            isWriterReady: () => false,
          }).request(method, url, spatial)
        ).statusCode,
      ).toBe(503);
    },
  );
  it.each([
    "session",
    "access",
    "renewal",
    "kind",
    "existing",
    "missing",
    "version",
    "receipt",
  ])("rolls back a spatial mutation at %s", async (failure) => {
    const h = harness((sql) => {
      if (failure === "session" && sql.startsWith("SELECT 1 FROM sessions"))
        return ok();
      if (failure === "access" && sql.startsWith("SELECT b.team_id"))
        return ok();
      if (
        failure === "renewal" &&
        sql.startsWith("UPDATE sessions SET last_seen")
      )
        return ok();
      if (
        ["existing", "version"].includes(failure) &&
        sql.startsWith("SELECT text,x,y")
      )
        return ok([
          { text: "canonical", x: 1, y: 2, color: "blue", version: "2" },
        ]);
      if (failure === "receipt" && sql.startsWith("SELECT request_digest"))
        return ok([
          {
            request_digest: Buffer.from("different"),
            operation_kind: "create",
          },
        ]);
      return undefined;
    });
    const patch = ["missing", "version"].includes(failure);
    const r = await h.request(
      patch ? "PATCH" : "POST",
      `/api/boards/${board}/stickies${patch ? `/${note}` : ""}`,
      { ...spatial, ...(failure === "kind" ? { operationKind: "text" } : {}) },
    );
    expect(r.statusCode).toBe(
      ["session", "renewal"].includes(failure)
        ? 401
        : failure === "access"
          ? 404
          : 409,
    );
    expect(h.query).toHaveBeenCalledWith("ROLLBACK");
    expect(h.query).not.toHaveBeenCalledWith("COMMIT");
    expect(h.release).toHaveBeenCalledOnce();
    if (failure === "existing" || failure === "version")
      expect(r.json().canonical).toMatchObject({
        id: note,
        text: "canonical",
        version: 2,
      });
    if (failure === "missing") expect(r.json().canonical).toBeNull();
  });
  it("never adopts a replacement writer during spatial admission", async () => {
    let generation = 1n;
    let owner = "owner";
    const h = harness((sql) => {
      if (sql.startsWith("SELECT user_id,csrf_digest")) {
        generation = 2n;
        owner = "replacement";
      }
      if (sql.includes("FROM writer_epoch"))
        return ok([{ generation: String(generation), owner_nonce: owner }]);
      return undefined;
    }, { writerGeneration: () => generation, writerNonce: () => owner });
    const response = await h.request("POST", `/api/boards/${board}/stickies`, spatial);
    expect(response.statusCode).toBe(503);
    expect(h.query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO stickies"))).toBe(false);
  });

  it("rolls back a spatial write when its session expires during precommit", async () => {
    let expired = false;
    const h = harness(
      (sql) =>
        expired && sql.startsWith("UPDATE sessions SET last_seen_at=") &&
        sql.includes("absolute_expires_at>clock_timestamp()") &&
        sql.includes("idle_expires_at>clock_timestamp()")
          ? ok()
          : undefined,
      { beforeMutationCommit: async () => { expired = true; } },
    );
    const response = await h.request("POST", `/api/boards/${board}/stickies`, spatial);
    expect(response.statusCode).toBe(401);
    expect(h.query).toHaveBeenCalledWith("ROLLBACK");
    expect(h.query).not.toHaveBeenCalledWith("COMMIT");
  });

  it.each([note, undefined])("replays a bound spatial operation with request sticky ID %s without writing again", async (stickyId) => {
    const binding = operationBinding({
      actorId: user,
      teamId: team,
      boardId: board,
      stickyId: note,
      text: "create\u0000hello\u00002.25\u0000-3.5\u0000pink",
      expectedVersion: "0",
    });
    const h = harness((sql) =>
      sql.startsWith("SELECT request_digest")
        ? ok([
            {
              request_digest: Buffer.from(binding, "hex"),
              operation_kind: "create",
              sticky_id: note,
              committed_text: "hello",
              committed_x: "2.25",
              committed_y: "-3.5",
              committed_color: "pink",
              committed_version: "1",
            },
          ])
        : undefined,
    );
    const r = await h.request("POST", `/api/boards/${board}/stickies`, { ...spatial, stickyId });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: note, version: 1, x: 2.25 });
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("deadline_version=deadline_version+1"), [digest("session")],
    );
    expect(
      h.query.mock.calls.some(([sql]) =>
        sql.startsWith("INSERT INTO stickies"),
      ),
    ).toBe(false);
  });
  it.each([false, true])(
    "creates or updates legacy sticky (existing=%s)",
    async (existing) => {
      const h = harness((sql) =>
        existing && sql.startsWith("SELECT id,text,version")
          ? ok([{ id: note, text: "old", version: "1" }])
          : undefined,
      );
      const r = await h.request("PUT", `/api/boards/${board}/sticky`, {
        ...spatial,
        expectedVersion: existing ? 1 : 0,
      });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({
        text: "hello",
        version: existing ? 2 : 1,
      });
      expect(
        h.query.mock.calls.some(([sql]) =>
          sql.startsWith(existing ? "UPDATE stickies" : "INSERT INTO stickies"),
        ),
      ).toBe(true);
    },
  );
  it.each(["session", "access", "version", "receipt"])(
    "rolls back legacy %s conflicts",
    async (failure) => {
      const h = harness((sql) => {
        if (
          failure === "session" &&
          sql.startsWith("SELECT id_digest FROM sessions")
        )
          return ok();
        if (failure === "access" && sql.startsWith("SELECT b.team_id"))
          return ok();
        if (failure === "receipt" && sql.startsWith("SELECT request_digest"))
          return ok([{ request_digest: Buffer.from("different") }]);
        return undefined;
      });
      const r = await h.request("PUT", `/api/boards/${board}/sticky`, {
        ...spatial,
        expectedVersion: failure === "version" ? 3 : 0,
      });
      expect(r.statusCode).toBe(
        failure === "session" ? 401 : failure === "access" ? 404 : 409,
      );
      expect(h.query).toHaveBeenCalledWith("ROLLBACK");
    },
  );
  it.each([null, 2n, 1n])(
    "fences writer epoch %s against the database",
    async (generation) => {
      const h = harness(() => undefined, {
        writerGeneration: () => generation,
        writerNonce: () => "owner",
      });
      const r = await h.request(
        "POST",
        `/api/boards/${board}/stickies`,
        spatial,
      );
      expect(r.statusCode).toBe(generation === 1n ? 201 : 503);
    },
  );
});

async function connectSocket(
  h: ReturnType<typeof harness>,
  offered = "commonfield-csrf.csrf",
  cookieValue = headers.cookie,
  requestOrigin = origin,
) {
  await h.app.ready();
  const messages: string[] = [];
  const closed: { code: number; reason: string }[] = [];
  const socket = await h.app.injectWS(
    `/ws/boards/${board}`,
    {
      headers: {
        origin: requestOrigin,
        cookie: cookieValue,
        "sec-websocket-protocol": offered,
      },
    },
    {
      onInit(ws) {
        ws.on("message", (data) => messages.push(data.toString()));
        ws.on("close", (code, reason) =>
          closed.push({ code, reason: reason.toString() }),
        );
      },
    },
  );
  sockets.push(socket);
  return { socket, messages, closed };
}

describe("live websocket authorization and lifecycle", () => {
  it("refuses an upgrade whose originating acquisition changes during authentication", async () => {
    let generation = 1n;
    let started!: () => void;
    let resume!: () => void;
    const authenticating = new Promise<void>((resolve) => { started = resolve; });
    const delayed = new Promise<void>((resolve) => { resume = resolve; });
    const h = harness(async (sql) => {
      if (sql.startsWith("SELECT user_id,csrf_digest")) { started(); await delayed; }
      if (sql.includes("FROM writer_epoch")) return ok([{ generation: String(generation), owner_nonce: String(generation) }]);
      return undefined;
    }, { writerGeneration: () => generation, writerNonce: () => String(generation) });
    const opening = connectSocket(h);
    await authenticating;
    generation = 2n;
    resume();
    const ws = await opening;
    await vi.waitFor(() => expect(ws.closed[0]?.code).toBe(1013));
    expect(ws.messages).toEqual([]);
  });

  it("replaces the old socket timer with the committed renewal version", async () => {
    const h = harness((sql) => {
      if (sql.startsWith("SELECT GREATEST")) return ok([{ delay_ms: "300", deadline_version: "1" }]);
      if (sql.startsWith("UPDATE sessions SET last_seen_at"))
        return ok([{ delay_ms: "60000", deadline_version: "2" }]);
      return undefined;
    });
    const ws = await connectSocket(h);
    await vi.waitFor(() => expect(ws.messages).toContain('{"type":"subscription.ready"}'));
    ws.socket.send("ping");
    await vi.waitFor(() => expect(ws.messages).toContain('{"type":"session.pong"}'));
    await new Promise((resolve) => setTimeout(resolve, 340));
    expect(ws.closed).toEqual([]);
    expect(h.query.mock.calls.some(([sql]) => sql.startsWith("SELECT LEAST"))).toBe(false);
  });

  it("authenticates via cookie and renews the session on ping", async () => {
    const h = harness();
    const ws = await connectSocket(h);
    await vi.waitFor(() =>
      expect(ws.messages).toContain('{"type":"subscription.ready"}'),
    );
    ws.socket.send("ping");
    await vi.waitFor(() =>
      expect(ws.messages).toContain('{"type":"session.pong"}'),
    );
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("deadline_version=deadline_version+1"),
      [digest("session")],
    );
  });
  it.each([
    ["no-session", 4401, "session_invalid"],
    ["origin", 4403, "request_protection_failed"],
    ["csrf", 4403, "request_protection_failed"],
    ["membership", 1008, "board_not_found"],
  ] as const)(
    "denies %s websocket admission",
    async (failure, code, reason) => {
      const h = harness((sql) =>
        failure === "membership" && sql.startsWith("SELECT 1,b.team_id FROM boards")
          ? ok()
          : undefined,
      );
      const ws = await connectSocket(
        h,
        failure === "csrf" ? "other-protocol" : undefined,
        failure === "no-session" ? "" : undefined,
        failure === "origin" ? "https://foreign.example.test" : undefined,
      );
      await vi.waitFor(() => expect(ws.closed).toEqual([{ code, reason }]));
      expect(ws.messages).toEqual([]);
    },
  );
  it.each(["authentication", "session", "membership", "authority", "database"])(
    "closes a ping when %s is lost",
    async (failure) => {
      let lost = false;
      const h = harness(
        (sql) => {
          if (!lost) return undefined;
          if (failure === "authentication" && sql.startsWith("SELECT user_id"))
            return ok();
          if (
            failure === "session" &&
            sql.startsWith("SELECT id_digest FROM sessions")
          )
            return ok();
          if (
            failure === "membership" &&
            sql.startsWith("SELECT 1 FROM boards")
          )
            return ok();
          if (
            failure === "database" &&
            sql.startsWith("SELECT id_digest FROM sessions")
          )
            throw new Error("database unavailable");
          return undefined;
        },
        failure === "authority"
          ? { writerGeneration: () => (lost ? null : 1n) }
          : {},
      );
      const ws = await connectSocket(h);
      await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
      lost = true;
      ws.socket.send("ping");
      const code =
        failure === "membership"
          ? 4403
          : ["authority", "database"].includes(failure)
            ? 1013
            : 4401;
      await vi.waitFor(() => expect(ws.closed[0]?.code).toBe(code));
      expect(ws.messages).not.toContain('{"type":"session.pong"}');
    },
  );
  it.each(["session", "membership", "database"])(
    "periodically terminates a %s-inactive subscription",
    async (failure) => {
      let lost = false;
      const h = harness((sql) => {
        if (!lost) return undefined;
        if (failure === "session" && sql.startsWith("SELECT 1 FROM sessions"))
          return ok();
        if (
          failure === "membership" &&
          sql.startsWith("SELECT 1 FROM memberships")
        )
          return ok();
        if (failure === "database" && sql.startsWith("SELECT 1 FROM sessions"))
          throw new Error("database unavailable");
        return undefined;
      });
      const ws = await connectSocket(h);
      await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
      lost = true;
      await vi.waitFor(() =>
        expect(ws.closed[0]?.code).toBe(
          failure === "session" ? 4401 : failure === "membership" ? 4403 : 1013,
        ),
      );
    },
  );
  it.each(["expired", "renewed", "database", "authority"])(
    "checks the actual session deadline for %s",
    async (state) => {
      const h = harness(
        (sql) => {
          if (sql.startsWith("SELECT GREATEST"))
            return ok([{ delay_ms: "25" }]);
          if (sql.startsWith("SELECT LEAST")) {
            if (state === "database") throw new Error("database unavailable");
            return ok([{ expired: state === "expired" }]);
          }
          return undefined;
        },
        state === "authority" ? { writerGeneration: () => null } : {},
      );
      const ws = await connectSocket(h);
      if (state !== "authority")
        await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
      if (state === "renewed") {
        await vi.waitFor(() =>
          expect(
            h.query.mock.calls.some(([sql]) => sql.startsWith("SELECT LEAST")),
          ).toBe(true),
        );
        expect(ws.closed).toEqual([]);
        expect(h.query).toHaveBeenCalledWith("ROLLBACK");
      } else {
        await vi.waitFor(() =>
          expect(ws.closed[0]?.code).toBe(state === "expired" ? 4401 : 1013),
        );
        if (state === "expired")
          expect(h.query).toHaveBeenCalledWith(
            expect.stringContaining("revoked_at=COALESCE"),
            [digest("session")],
          );
      }
    },
  );
  it.each([undefined, 1n])(
    "delivers committed mutations to generation %s subscribers",
    async (generation) => {
      const h = harness(
        (sql, params) => {
          if (sql === "SET LOCAL transaction_timeout = '2s'" || sql === "SET LOCAL lock_timeout = '1s'") return ok();
          if (sql.startsWith("SELECT 1 FROM public.sessions")) {
            expect(params).toEqual([digest("session"), user]); return ok([{}]);
          }
          if (sql.startsWith("SELECT b.lifecycle_revision FROM public.memberships")) {
            expect(params).toEqual([board, team, user]); return ok([{ lifecycle_revision: "0" }]);
          }
          if (sql.startsWith("SELECT name,lifecycle_revision,canvas_snapshot_revision,canvas_event_cursor")) {
            expect(params).toEqual([board, team]);
            return ok([{ name: "Team board", lifecycle_revision: "0", canvas_snapshot_revision: "0", canvas_event_cursor: "0" }]);
          }
          return undefined;
        },
        generation === undefined ? {} : { writerGeneration: () => generation, writerNonce: () => "owner" },
      );
      const ws = await connectSocket(h);
      await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
      expect(
        (await h.request("POST", `/api/boards/${board}/stickies`, spatial))
          .statusCode,
      ).toBe(201);
      await vi.waitFor(() =>
        expect(ws.messages.map((s) => JSON.parse(s))).toContainEqual({
          type: "sticky.committed",
          sticky: {
            id: note,
            text: "hello",
            x: 2.25,
            y: -3.5,
            color: "pink",
            version: 1,
          },
        }),
      );
      ws.socket.close();
      await vi.waitFor(() => expect(ws.closed).toHaveLength(1));
    },
  );
  it("terminates all subscriptions on authority loss", async () => {
    let lose!: () => void;
    const h = harness(() => undefined, {
      writerGeneration: () => 1n,
      onAuthorityLoss: (listener) => {
        lose = listener;
      },
    });
    const ws = await connectSocket(h);
    await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
    lose();
    await vi.waitFor(() =>
      expect(ws.closed).toEqual([
        { code: 1013, reason: "writer_ownership_lost" },
      ]),
    );
  });
  it("closes the exact session's subscriptions on logout", async () => {
    const h = harness(() => undefined, { writerGeneration: () => 1n });
    const ws = await connectSocket(h);
    await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
    expect((await h.request("POST", "/api/logout")).statusCode).toBe(204);
    await vi.waitFor(() => expect(ws.closed[0]?.code).toBe(4401));
  });
  it("retries the exact pending socket termination", async () => {
    const terminate = vi.fn(async (socket: { close(code: number, reason: string): void }) => {
      if (terminate.mock.calls.length === 1) throw new Error("termination pending");
      socket.close(4403, "membership_revoked");
    });
    const h = harness((sql) => sql.startsWith("SELECT user_id,role,status")
      ? ok([{user_id: user, role: "administrator", status: "active"}, {user_id: note, role: "administrator", status: "active"}]) : undefined,
      { writerGeneration: () => 1n, terminateSubscription: terminate });
    const ws = await connectSocket(h);
    await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
    const url = `/api/teams/${team}/members/${user}`;
    expect((await h.request("DELETE", url)).statusCode).toBe(503);
    expect((await h.request("DELETE", url)).statusCode).toBe(204);
    expect(terminate).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(ws.closed[0]?.code).toBe(4403));
  });

  it.each([false, true])(
    "revokes live membership and reports termination failure=%s",
    async (fails) => {
      const terminate = vi.fn(
        async (socket: { close(code: number, reason: string): void }) => {
          if (fails) throw new Error("termination pending");
          socket.close(4403, "membership_revoked");
        },
      );
      const h = harness(
        (sql) =>
          sql.startsWith("SELECT user_id,role,status")
            ? ok([{ user_id: user, role: "administrator", status: "active" }, { user_id: note, role: "administrator", status: "active" }])
            : undefined,
        { writerGeneration: () => 1n, terminateSubscription: terminate },
      );
      const ws = await connectSocket(h);
      await vi.waitFor(() => expect(ws.messages).toHaveLength(1));
      const r = await h.request("DELETE", `/api/teams/${team}/members/${user}`);
      expect(r.statusCode).toBe(fails ? 503 : 204);
      expect(terminate).toHaveBeenCalledOnce();
      if (fails)
        expect(r.json()).toEqual({
          code: "revocation_termination_pending",
          retryable: true,
        });
      else await vi.waitFor(() => expect(ws.closed[0]?.code).toBe(4403));
    },
  );
});

describe("originating writer acknowledgement across protected routes", () => {
  const routes = [
    ["POST", "/api/bootstrap", { teamName: "Team" }],
    ["POST", "/api/login", { email: "owner@example.test", password: "correct horse battery" }],
    ["POST", "/api/logout", {}],
    ["POST", inviteUrl, { email: "new@example.test", role: "member" }],
    ["DELETE", `${inviteUrl}/${invitationId}`, {}],
    ["POST", `/api/invitations/${invitationId}/revoke`, {}],
    ["POST", "/api/invitations/accept", { token, email: "invitee@example.test", displayName: "New owner", password: "correct horse battery" }],
    ["DELETE", `/api/teams/${team}/members/${user}`, {}],
    ["GET", "/api/session", {}],
    ["GET", `/api/boards/${board}`, {}],
    ["GET", inviteUrl, {}],
    ["POST", `/api/boards/${board}/stickies`, spatial],
    ["PUT", `/api/boards/${board}/sticky`, spatial],
  ] as const;

  it.each(routes)("fails closed across COMMIT on %s %s", async (method, url, payload) => {
    const passwordHash = await argon2.hash("correct horse battery", {
      type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1, hashLength: 32,
    });
    const bootstrapOptions = { bootstrapOperatorRecord: {
      normalizedEmail: "owner@example.test", displayName: "Owner", passwordHash,
    } };
    let generation = 1n;
    const h = harness((sql) => {
      if (sql.startsWith("SELECT id,password_hash")) return ok([{ id: user, password_hash: bootstrapOptions.bootstrapOperatorRecord!.passwordHash }]);
      if (sql.startsWith("SELECT user_id,role,status"))
        return ok([{user_id: user, role: "administrator", status: "active"}, {user_id: note, role: "administrator", status: "active"}]);
      if (sql === "COMMIT") generation = 2n;
      return undefined;
    }, { ...bootstrapOptions, writerGeneration: () => generation, writerNonce: () => "owner" });
    const response = await h.request(method, url, payload);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({code: "writer_ownership_lost"});
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(h.query).toHaveBeenCalledWith("COMMIT");
    expect(h.query).not.toHaveBeenCalledWith("ROLLBACK");
  });
});

describe("transaction exceptions", () => {
  it.each([
    [
      "POST",
      "/api/bootstrap",
      {
        teamName: "Team",
      },
      "INSERT INTO bootstrap_state",
    ],
    ["POST", "/api/logout", {}, "UPDATE sessions SET revoked_at"],
    [
      "POST",
      inviteUrl,
      { email: "invitee@example.test", role: "member" },
      "INSERT INTO invitations",
    ],
    ["DELETE", `${inviteUrl}/${invitationId}`, {}, "UPDATE invitations"],
    [
      "POST",
      `/api/invitations/${invitationId}/revoke`,
      {},
      "UPDATE invitations",
    ],
    [
      "POST",
      "/api/invitations/accept",
      {
        token,
        email: "invitee@example.test",
        displayName: "Invitee",
        password: "correct horse battery",
      },
      "INSERT INTO users",
    ],
    [
      "DELETE",
      `/api/teams/${team}/members/${user}`,
      {},
      "SELECT user_id,role,status",
    ],
    ["GET", "/api/session", {}, "UPDATE sessions SET last_seen_at"],
    ["POST", `/api/boards/${board}/stickies`, spatial, "INSERT INTO stickies"],
    ["PUT", `/api/boards/${board}/sticky`, spatial, "INSERT INTO stickies"],
    ["POST", deliveryUrl, {}, "INSERT INTO invitation_delivery_attempts"],
    ["POST", deliveryUrl, {}, "UPDATE invitations SET delivery_status=$3"],
  ] as const)(
    "rolls back and releases %s %s when %s fails",
    async (method, url, payload, prefix) => {
      const bootstrapOptions = url === "/api/bootstrap" ? {
        writerGeneration: () => 1n,
        writerNonce: () => "owner",
        bootstrapOperatorRecord: {
          normalizedEmail: "owner@example.test",
          displayName: "Owner",
          passwordHash: await argon2.hash(randomBytes(24), {
            type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1,
            hashLength: 32, salt: randomBytes(16),
          }),
        },
      } : {};
      const h = harness(
        (sql) => {
          if (sql.startsWith(prefix)) throw new Error("database unavailable");
          return undefined;
        },
        { deliverInvitation: async () => "sent", ...bootstrapOptions },
      );
      const r = await h.request(method, url, payload);
      expect(r.statusCode).toBe(url === "/api/session" ? 503 : 500);
      expect(h.query).toHaveBeenCalledWith("ROLLBACK");
      expect(h.release).toHaveBeenCalled();
    },
  );
});

it.each([
  ["gap", 1013, "backpressure_resync"],
  ["revocation", 4401, "session_invalid"],
  ["pressure", 1013, "backpressure_resync"],
  ["read failure", 1013, "database_unavailable"],
  ["writer loss", 1013, "writer_ownership_lost"],
  ["admitted connection displacement", 1013, "backpressure_resync"],
  ["writer loss at reconnect admission", 1013, "writer_ownership_lost"],
  ["writer loss at reconnect recheck", 1013, "writer_ownership_lost"],
  ["presence and lease ownership", 1000, "fixture"],
  ["observed close", 1000, "fixture"],
] as const)("distinguishes a stored Teams %s on the actual WebSocket route", async (event, code, reason) => {
  let cursor = "0";
  let sessionActive = true;
  let readFailed = false;
  let epoch = "1";
  const continuity = "x".repeat(43);
  let tab: { continuity_digest: Buffer; command_digest: Buffer; connection_id: string; writer_epoch: string } = {
    continuity_digest: digest(continuity), command_digest: Buffer.alloc(32),
    connection_id: "", writer_epoch: "1" };
  const h = harness((sql, params) => {
    if (sql.startsWith("SET LOCAL")) return ok();
    if (sql.includes("FROM writer_epoch")) return ok([{ generation: epoch, owner_nonce: "owner" }]);
    if (sql.includes("FROM public.sessions")) {
      if (readFailed) throw new Error("synthetic read failure");
      return ok(sessionActive ? [{}] : []);
    }
    if (sql.includes("FROM public.memberships")) return ok([{ lifecycle_revision: "1" }]);
    if (sql.includes("FROM public.boards") && sql.includes("JOIN public.memberships")) return ok([{ team_id: team }]);
    if (sql.startsWith("SELECT id FROM public.boards")) return ok([{ id: board }]);
    if (sql.startsWith("SELECT canvas_event_cursor")) return ok([{ canvas_event_cursor: cursor }]);
    if (sql.startsWith("SELECT t.actor_id,t.connection_id")) return ok(event === "presence and lease ownership" ? [{
      actor_id: user, connection_id: tab.connection_id, display_name: "Fixture participant",
      tab_id: invitationId, session_digest: digest("session"), session_remaining_ms: "60000",
      object_id: note, expires_at: new Date(Date.now() + 30_000), lease_remaining_ms: "30000",
    }] : []);
    if (sql.includes("FROM public.canvas_tabs"))
      return ok(sql.startsWith("SELECT tab_id") ? [{ tab_id: invitationId }] : [tab]);
    if (sql.startsWith("DELETE FROM public.canvas_text_leases")) return ok();
    if (sql.startsWith("UPDATE public.canvas_tabs")) {
      tab = { ...tab, connection_id: params[1] as string, command_digest: params[2] as Buffer };
      if (event === "writer loss at reconnect recheck") epoch = "2";
      return ok();
    }
    return undefined;
  }, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1) });
  await h.app.ready();
  const frames: Array<{ type: string; eventCursor?: string }> = [];
  const closed: Array<{ code: number; reason: string }> = [];
  const socket = await h.app.injectWS(`/ws/teams/v1/boards/${board}`, {
    headers: { ...headers, "sec-websocket-protocol": "teams-v1-dual-proof, commonfield-csrf.csrf" },
  }, { onInit(ws) {
    ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
    ws.on("close", (actual, message) => closed.push({ code: actual, reason: message.toString() }));
  } });
  sockets.push(socket);
  if (event === "writer loss at reconnect admission") epoch = "2";
  socket.send(JSON.stringify({ type: "subscribe", tabProof: continuity }));
  if (event === "writer loss at reconnect admission" || event === "writer loss at reconnect recheck") {
    await vi.waitFor(() => expect(closed).toEqual([{ code, reason }]));
    expect(frames).toEqual([]);
    expect(h.query).toHaveBeenCalledWith("ROLLBACK");
    expect(h.query).not.toHaveBeenCalledWith("COMMIT");
    return;
  }
  await vi.waitFor(() => expect(frames.map(({ type }) => type),
    JSON.stringify(h.query.mock.calls.map(([sql]) => sql.split("\n")[0]))).toEqual(["subscription.ready"]));
  if (event === "presence and lease ownership") {
    socket.send(JSON.stringify({ type: "presence.update", cursor: { x: 12.13, y: 40.06 } }));
    socket.send('{"type":"ping"}');
    await vi.waitFor(() => expect(frames).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "presence.changed", participants: [expect.objectContaining({
        connectionId: tab.connection_id, cursor: { x: 12.25, y: 40 }, editingObjectId: note,
      })] }),
      expect.objectContaining({ type: "lease.changed", objectId: note, ownerConnectionId: tab.connection_id }),
    ])));
    expect(decodeTeamsFrame(dualProofProfile, frames.find(({ type }) => type === "presence.changed"))?.type)
      .toBe("presence.changed");
    return;
  }
  if (event === "observed close") {
    socket.close(1000, "fixture");
    await vi.waitFor(() => expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM public.canvas_text_leases l USING public.canvas_tabs t"),
      [board, invitationId, tab.connection_id, "1"],
    ));
    return;
  }
  if (event === "gap") cursor = "1";
  if (event === "revocation") sessionActive = false;
  if (event === "pressure") {
    const peer = [...h.app.websocketServer.clients][0]!;
    vi.spyOn(peer, "bufferedAmount", "get").mockReturnValue(128 * 1024 + 1);
  }
  if (event === "read failure") readFailed = true;
  if (event === "writer loss") epoch = "2";
  if (event === "admitted connection displacement") tab = { ...tab, connection_id: board };
  socket.send('{"type":"ping"}');
  await vi.waitFor(() => expect(closed).toEqual([{ code, reason }]));
  expect(frames.slice(1)).toEqual(event === "gap"
    ? [{ type: "resync.required", reason: "gap", eventCursor: "1" }] : []);
});

it("keeps a timed-out Teams reconnect read recoverable without extending first-frame deadline", async () => {
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  let enteredRead = false;
  const h = harness(async (sql) => {
    if (sql.startsWith("SELECT user_id,csrf_digest")) {
      enteredRead = true;
      await stalled;
    }
    return undefined;
  }, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1) });
  await h.app.ready();
  const closed: Array<{ code: number; reason: string }> = [];
  const socket = await h.app.injectWS(`/ws/teams/v1/boards/${board}`, {
    headers: { ...headers, "sec-websocket-protocol": "teams-v1-dual-proof, commonfield-csrf.csrf" },
  }, { onInit(peer) {
    peer.on("close", (code, reason) => closed.push({ code, reason: reason.toString() }));
  } });
  sockets.push(socket);
  try {
    socket.send(JSON.stringify({ type: "subscribe", tabProof: "x".repeat(43) }));
    await vi.waitFor(() => expect(enteredRead).toBe(true));
    await vi.waitFor(() => expect(closed).toEqual([{ code: 1013, reason: "database_unavailable" }]), { timeout: 3_000 });
  } finally {
    release();
  }
});

it("bounds a missing first Teams subscribe without calling it authority revocation", async () => {
  const h = harness(undefined, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1) });
  await h.app.ready();
  const closed: Array<{ code: number; reason: string }> = [];
  const frames: unknown[] = [];
  const socket = await h.app.injectWS(`/ws/teams/v1/boards/${board}`, {
    headers: { ...headers, "sec-websocket-protocol": "teams-v1-dual-proof, commonfield-csrf.csrf" },
  }, { onInit(peer) {
    peer.on("close", (code, reason) => closed.push({ code, reason: reason.toString() }));
    peer.on("message", (frame) => frames.push(frame));
  } });
  sockets.push(socket);
  await vi.waitFor(() => expect(closed).toEqual([{ code: 1013, reason: "backpressure_resync" }]), { timeout: 3_000 });
  expect(frames).toEqual([]);
  expect(h.query).not.toHaveBeenCalledWith("COMMIT");
});

it.each(["snapshot", "receipts"] as const)(
  "reports retryable writer loss at the ordered Teams %s HTTP read",
  async (route) => {
    const h = harness((sql) => {
      if (sql.startsWith("SET LOCAL")) return ok();
      if (sql.includes("JOIN public.memberships m")) return ok([{ team_id: team }]);
      if (sql.includes("FROM writer_epoch")) return ok([{ generation: "2", owner_nonce: "replacement" }]);
      return undefined;
    }, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1) });
    const response = await h.request("GET", `/api/teams/v1/boards/${board}/${route}${route === "receipts" ? "/" + invitationId : ""}`);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "writer_ownership_lost" });
    expect(h.query).toHaveBeenCalledWith("ROLLBACK");
  },
);

it("keeps a still-authorized Teams snapshot retryable when its canonical projection is incomplete", async () => {
  const h = harness((sql) => {
    if (sql.startsWith("SET LOCAL")) return ok();
    if (sql.includes("FROM public.sessions")) return ok([{}]);
    if (sql.includes("JOIN public.memberships m")) return ok([{ team_id: team }]);
    if (sql.includes("FROM public.memberships m")) return ok([{ lifecycle_revision: "1" }]);
    if (sql.startsWith("SELECT name,lifecycle_revision")) return ok([{
      name: "Current board", lifecycle_revision: "1", canvas_snapshot_revision: "1", canvas_event_cursor: "1",
    }]);
    if (sql.includes("FROM public.canvas_connectors")) return ok([{ object: null }]);
    return undefined;
  }, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1) });
  const response = await h.request("GET", `/api/teams/v1/boards/${board}/snapshot`);
  expect(h.query.mock.calls.some(([text]) => text.includes("FROM public.canvas_connectors"))).toBe(true);
  expect(response.statusCode).toBe(503);
  expect(response.json()).toEqual({ code: "database_unavailable" });
  expect(h.query).toHaveBeenCalledWith("ROLLBACK");
});

it.each(["update", "commit", "claim commit"] as const)("reconciles the same attempt when completion %s fails", async (fault) => {
  let dispatched = false, claimed = false, rejected = false;
  const deliverInvitation = vi.fn(async () => { dispatched = true; return "sent" as const; });
  const h = harness((sql) => {
    if (sql.startsWith("INSERT INTO invitation_delivery_attempts")) claimed = true;
    const fails = fault === "claim commit" ? claimed && !dispatched && sql === "COMMIT"
      : dispatched && (fault === "commit" ? sql === "COMMIT" : sql.startsWith("UPDATE invitations SET delivery_status=$3"));
    if (!rejected && fails) {
      rejected = true;
      throw new Error("inert completion failure");
    }
    return undefined;
  }, { deliverInvitation, isWriterReady: () => true, writerGeneration: () => 1n, writerNonce: () => "owner" });
  const interval = vi.spyOn(globalThis, "setInterval");
  try {
    expect((await h.request("POST", deliveryUrl, {})).statusCode).toBeGreaterThanOrEqual(500);
    const sweep = interval.mock.calls.find(([, ms]) => ms === 30_000)?.[0];
    expect(sweep).toBeTypeOf("function");
    (sweep as () => void)();
    await vi.waitFor(() => expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("completion_uncertain"), [invitationId, expect.any(String)],
    ));
    expect(deliverInvitation).toHaveBeenCalledTimes(fault === "claim commit" ? 0 : 1);
  } finally { interval.mockRestore(); }
});

it("keeps parser and origin boundaries on the actual invitation acceptance route", async () => {
  const h = harness();
  const url = "/api/invitations/accept";
  for (const type of ["text/plain", "application/x-www-form-urlencoded"]) {
    const response = await h.app.inject({
      method: "POST", url, headers: { ...headers, "content-type": type }, payload: "fixture",
    });
    expect(response.statusCode).toBe(type === "text/plain" ? 422 : 415);
  }
  const response = await h.request(
    "POST", `/api/invitations/${invitationId}/revoke`, {}, { ...headers, origin: "https://foreign.invalid" },
  );
  expect(response.statusCode).toBe(403);
  expect(h.query.mock.calls.some(([sql]) => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
});

it("shares transient cursor allowance across admitted tabs and isolates foreign boards on the actual Teams socket route", async () => {
  const otherBoard = operationId;
  const otherUser = "00000000-0000-4000-8000-000000000007";
  const otherTab = "00000000-0000-4000-8000-000000000008";
  const records = [invitationId, note, team, otherTab].map((tabId, i) => ({
    tabId, boardId: i === 2 ? otherBoard : board, actorId: i === 3 ? otherUser : user,
    session: i === 3 ? "peer-session" : "session", token: String(i + 1).repeat(43),
    continuity_digest: digest(String(i + 1).repeat(43)), command_digest: Buffer.alloc(32),
    connection_id: "", writer_epoch: "1",
  }));
  const leaseExpiresAt = new Date(Date.now() + 30_000);
  let leaseActive = true;
  let leaseRemainingMs = "30000";
  let sessionActive = true;
  let rowFault: "tab" | "session" | "expiry" | undefined;
  let rowOverflow = false;
  let eventCursor = "0";
  let snapshotAvailable = true;
  const metrics: Record<string, unknown>[] = [];
  let failOptionalMetric = false;
  const h = harness((sql, params) => {
    if (sql.startsWith("SELECT user_id,csrf_digest")) {
      if ((params[0] as Buffer).equals(digest("peer-session")))
        return ok([{ user_id: otherUser, csrf_digest: digest("csrf") }]);
      if ((params[0] as Buffer).equals(digest("other-session")))
        return ok([{ user_id: otherUser, csrf_digest: digest("csrf") }]);
    }
    if (sql.startsWith("SET LOCAL")) return ok();
    if (sql.includes("FROM writer_epoch")) return ok([{ generation: "1", owner_nonce: "owner" }]);
    if (sql.includes("FROM public.sessions")) return ok(sessionActive ? [{}] : []);
    if (sql.includes("FROM public.memberships")) return ok([{ lifecycle_revision: "1" }]);
    if (sql.includes("FROM public.boards") && sql.includes("JOIN public.memberships")) return ok([{ team_id: team }]);
    if (sql.trimStart().startsWith("SELECT DISTINCT ON (marker.id)")) return ok();
    if (sql.startsWith("SELECT name,lifecycle_revision"))
      return ok(snapshotAvailable ? [{ name: "Current board", lifecycle_revision: "1",
        canvas_snapshot_revision: eventCursor, canvas_event_cursor: eventCursor }] : []);
    if (sql.startsWith("SELECT canvas_event_cursor"))
      return ok([{ canvas_event_cursor: params[0] === board ? eventCursor : "0" }]);
    if (sql.startsWith("SELECT event_cursor,payload") && params[0] === board && params[1] === "0" && params[2] === "1")
      return ok([{ event_cursor: "1", payload: { contract: "teams-v1", boardId: board, eventCursor: "1",
        upserts: [], deletions: [] } }]);
    if (sql.startsWith("SELECT t.actor_id,t.connection_id")) {
      const rows = records.filter(r => r.boardId === params[0] && (params[2] as string[]).includes(r.connection_id))
        .map(r => ({
          actor_id: r.actorId, connection_id: r.connection_id,
          tab_id: r.tabId === invitationId && rowFault === "tab" ? note : r.tabId,
          session_digest: digest(r.tabId === invitationId && rowFault === "session" ? "unrelated" : r.session),
          display_name: r.actorId === otherUser ? "Peer" : "Participant",
          session_remaining_ms: r.tabId === invitationId && rowFault === "expiry" ? "0" : "60000",
          object_id: leaseActive && r.tabId === invitationId ? note : null,
          lease_remaining_ms: leaseActive && r.tabId === invitationId ? leaseRemainingMs : null,
          expires_at: leaseActive && r.tabId === invitationId ? leaseExpiresAt : null,
        }));
      if (rowOverflow && params[0] === board && rows[0]) return ok(Array.from({ length: 129 }, (_, index) => ({
        ...rows[0]!, object_id: "00000000-0000-4000-8000-" + String(1000 + index).padStart(12, "0"),
        lease_remaining_ms: "30000", expires_at: leaseExpiresAt,
      })));
      return ok(rows);
    }
    if (sql.startsWith("SELECT tab_id FROM public.canvas_tabs"))
      return ok(records.filter(r => r.boardId === params[0] && params[1] === r.actorId &&
        (params[2] as Buffer).equals(digest(r.session)) && r.continuity_digest.equals(params[3] as Buffer))
        .map(r => ({ tab_id: r.tabId })));
    if (sql.includes("FROM public.canvas_tabs"))
      return ok(records.filter(r => r.tabId === params[0] && r.boardId === params[1] &&
        params[2] === r.actorId && (params[3] as Buffer).equals(digest(r.session))));
    if (sql.startsWith("UPDATE public.canvas_tabs")) {
      const row = records.find(r => r.tabId === params[0])!;
      row.connection_id = params[1] as string;
      row.command_digest = Buffer.from(params[2] as Buffer);
      return ok();
    }
    if (sql.startsWith("DELETE FROM public.canvas_text_leases")) return ok();
    return undefined;
  }, { writerGeneration: () => 1n, writerNonce: () => "owner", receiptDigestKey: Buffer.alloc(32, 1),
    logger: new StructuredLogger(event => {
      metrics.push(event);
      if (failOptionalMetric && event.result === "presence_dropped" && event.errorCode === "row_overflow")
        throw new Error("synthetic optional diagnostics failure");
    }) });
  await h.app.ready();
  type Participant = { actorId: string; connectionId: string; cursor?: { x: number; y: number }; editingObjectId?: string };
  type Frame = { type: string; participants?: Participant[] };
  async function open(record: typeof records[number]) {
    const frames: Frame[] = [];
    const closed: number[] = [];
    const socket = await h.app.injectWS("/ws/teams/v1/boards/" + record.boardId, {
      headers: { ...headers, cookie: "commonfield_session=" + record.session,
        "sec-websocket-protocol": "teams-v1-dual-proof, commonfield-csrf.csrf" },
    }, { onInit(peer) {
      peer.on("message", data => frames.push(JSON.parse(data.toString())));
      peer.on("close", code => closed.push(code));
    } });
    sockets.push(socket);
    socket.send(JSON.stringify({ type: "subscribe", tabProof: record.token }));
    await vi.waitFor(() => expect(frames[0]?.type).toBe("subscription.ready"));
    return { socket, frames, closed, connectionId: record.connection_id };
  }
  const a = await open(records[0]!);
  const b = await open(records[1]!);
  const foreign = await open(records[2]!);
  const roster = (peer: typeof a) => peer.frames.findLast(frame => frame.type === "presence.changed")?.participants ?? [];
  async function poll(peer: typeof a) {
    const before = peer.frames.filter(frame => frame.type === "session.pong").length;
    peer.socket.send('{"type":"ping"}');
    await vi.waitFor(() => expect(peer.frames.filter(frame => frame.type === "session.pong")).toHaveLength(before + 1));
  }
  const base = Math.floor(performance.now());
  let now = base;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const sendCursor = (peer: typeof a, x: number) => peer.socket.send(JSON.stringify({ type: "presence.update", cursor: { x, y: 0 } }));
  for (let i = 0; i < 10; i++) {
    now = base + i * 100;
    sendCursor(a, i);
    await poll(a);
  }
  expect(roster(a).find(p => p.connectionId === a.connectionId)?.cursor).toEqual({ x: 9, y: 0 });
  expect(roster(a).find(p => p.connectionId === a.connectionId)?.editingObjectId).toBe(note);
  expect(roster(a).map(p => p.actorId)).toEqual([user, user]);
  now = base + 999;
  sendCursor(b, 77);
  await poll(b);
  expect(roster(b).find(p => p.connectionId === b.connectionId)?.cursor).toBeUndefined();
  sendCursor(foreign, 55);
  await poll(foreign);
  expect(roster(foreign).map(p => p.connectionId)).toEqual([foreign.connectionId]);
  expect(roster(foreign)[0]?.cursor).toEqual({ x: 55, y: 0 });
  now = base + 1000;
  sendCursor(b, 88);
  await poll(b);
  expect(roster(b).find(p => p.connectionId === b.connectionId)?.cursor).toEqual({ x: 88, y: 0 });
  const c = await open(records[3]!);
  await poll(c);
  expect(new Set(roster(c).map(p => p.actorId))).toEqual(new Set([user, otherUser]));
  expect(roster(c).some(p => p.connectionId === foreign.connectionId)).toBe(false);
  // An idle peer and its unchanged lease were already published, so normal
  // recipient deduplication suppresses both. A same-socket snapshot recovery
  // must request a fresh authorized projection rather than reuse this cache.
  const projectionFrames = (peer: typeof c) => peer.frames.filter(frame =>
    frame.type === "presence.changed" || frame.type === "lease.changed");
  const beforeRefresh = projectionFrames(c).length;
  await poll(c);
  expect(projectionFrames(c)).toHaveLength(beforeRefresh);
  const refreshHeaders = { ...headers, cookie: "commonfield_session=peer-session",
    "x-commonfield-presence-refresh": c.connectionId };
  // Unrelated actor, another session of the same actor, and another board
  // may read their own authorized snapshot; none can refresh c's delivery.
  const rejectedRefreshHints: Array<[string, typeof headers & { "x-commonfield-presence-refresh": string }]> = [
    [board, { ...headers, "x-commonfield-presence-refresh": c.connectionId }],
    [board, { ...refreshHeaders, cookie: "commonfield_session=other-session" }],
    [otherBoard, refreshHeaders],
    [board, { ...refreshHeaders, "x-commonfield-presence-refresh": "invalid" }],
  ];
  for (const [scope, requestHeaders] of rejectedRefreshHints) {
    expect((await h.request("GET", "/api/teams/v1/boards/" + scope + "/snapshot", undefined, requestHeaders)).statusCode).toBe(200);
    await poll(c);
    expect(projectionFrames(c)).toHaveLength(beforeRefresh);
  }
  snapshotAvailable = false;
  expect((await h.request("GET", "/api/teams/v1/boards/" + board + "/snapshot", undefined, refreshHeaders)).statusCode).toBe(503);
  snapshotAvailable = true;
  await poll(c);
  expect(projectionFrames(c)).toHaveLength(beforeRefresh);
  const otherCount = projectionFrames(b).length;
  const snapshot = await h.request("GET", "/api/teams/v1/boards/" + board + "/snapshot", undefined, refreshHeaders);
  expect(snapshot.statusCode, JSON.stringify(h.query.mock.calls.slice(-15).map(([sql]) => sql.trim().split("\n")[0]))).toBe(200);
  await poll(c);
  expect(projectionFrames(c).slice(beforeRefresh)).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "presence.changed", participants: expect.arrayContaining([
      expect.objectContaining({ connectionId: a.connectionId, editingObjectId: note }),
    ]) }),
    expect.objectContaining({ type: "lease.changed", objectId: note, ownerConnectionId: a.connectionId }),
  ]));
  expect(projectionFrames(c)).toHaveLength(beforeRefresh + 2);
  await poll(c);
  expect(projectionFrames(c)).toHaveLength(beforeRefresh + 2);
  await poll(b);
  // b may observe c's recent join, but must never receive a duplicate lease.
  expect(projectionFrames(b).slice(otherCount).filter(frame => frame.type === "lease.changed")).toEqual([]);
  for (const fault of ["tab", "session", "expiry"] as const) {
    rowFault = fault;
    await poll(c);
    expect(roster(c).some(p => p.connectionId === a.connectionId)).toBe(false);
    rowFault = undefined;
    await poll(c);
    expect(roster(c).some(p => p.connectionId === a.connectionId)).toBe(true);
  }
  leaseRemainingMs = "0";
  await poll(c);
  expect(roster(c).find(p => p.connectionId === a.connectionId)).toBeDefined();
  expect(roster(c).find(p => p.connectionId === a.connectionId)?.editingObjectId).toBeUndefined();
  leaseRemainingMs = "30000";
  await poll(c);
  expect(roster(c).find(p => p.connectionId === a.connectionId)?.editingObjectId).toBe(note);
  leaseActive = false;
  const beforeRelease = projectionFrames(c).length;
  expect((await h.request("GET", "/api/teams/v1/boards/" + board + "/snapshot", undefined, refreshHeaders)).statusCode).toBe(200);
  await poll(c);
  expect(projectionFrames(c).slice(beforeRelease)).toEqual(expect.arrayContaining([
    { type: "lease.changed", objectId: note, ownerConnectionId: null },
    expect.objectContaining({ type: "presence.changed", participants: expect.arrayContaining([
      expect.objectContaining({ connectionId: a.connectionId }),
    ]) }),
  ]));
  expect(projectionFrames(c).slice(beforeRelease).some(frame =>
    frame.type === "lease.changed" && "ownerConnectionId" in frame && frame.ownerConnectionId !== null)).toBe(false);
  expect(roster(c).find(p => p.connectionId === a.connectionId)?.editingObjectId).toBeUndefined();
  await poll(a);
  expect(roster(a).find(p => p.connectionId === a.connectionId)?.editingObjectId).toBeUndefined();
  await poll(c);
  now = base + 2000;
  c.socket.send(JSON.stringify({ type: "presence", cursor: { x: 10.25, y: 0 }, editingObjectId: note }));
  await poll(c);
  expect(roster(c).find(p => p.connectionId === c.connectionId)?.cursor).toEqual({ x: 10.25, y: 0 });
  expect(roster(c).find(p => p.connectionId === c.connectionId)?.editingObjectId).toBeUndefined();
  c.socket.send(JSON.stringify({ type: "presence", cursor: { x: 99, y: 0 }, actorId: user }));
  await poll(c);
  expect(roster(c).find(p => p.connectionId === c.connectionId)?.cursor).toEqual({ x: 10.25, y: 0 });

  // A disposable roster cannot close a healthy recipient merely because
  // the ordered socket has enough room for a pong but not a roster frame.
  const serverC = [...h.app.websocketServer.clients][3]!;
  const pressure = vi.spyOn(serverC, "bufferedAmount", "get").mockReturnValue(128 * 1024 - 64);
  now = base + 2200;
  sendCursor(b, 91);
  await poll(c);
  expect(c.closed).toEqual([]);
  expect(roster(c).find(p => p.connectionId === b.connectionId)?.cursor).toEqual({ x: 88, y: 0 });
  pressure.mockReturnValue(0);
  await poll(c);
  expect(roster(c).find(p => p.connectionId === b.connectionId)?.cursor).toEqual({ x: 91, y: 0 });

  rowOverflow = true;
  failOptionalMetric = true;
  eventCursor = "1";
  await poll(c);
  expect(c.frames.some(frame => frame.type === "board.committed")).toBe(true);
  expect(roster(c)).toEqual([]);
  expect(c.closed).toEqual([]);
  rowOverflow = false;
  failOptionalMetric = false;
  await poll(c);
  expect(roster(c)).toHaveLength(3);

  const replacement = await open(records[0]!);
  await vi.waitFor(() => expect(a.closed).toEqual([1013]));
  expect(replacement.connectionId).not.toBe(a.connectionId);
  await poll(b);
  expect(roster(b).some(p => p.connectionId === a.connectionId)).toBe(false);
  expect(roster(b).find(p => p.connectionId === replacement.connectionId)?.cursor).toBeUndefined();
  replacement.socket.close(1000);
  await vi.waitFor(() => expect(replacement.closed).toEqual([1000]));
  await poll(b);
  expect(new Set(roster(b).map(p => p.connectionId))).toEqual(new Set([b.connectionId, c.connectionId]));
  sessionActive = false;
  b.socket.send('{"type":"ping"}');
  await vi.waitFor(() => expect(b.closed).toEqual([4401]));
  expect(h.query.mock.calls.some(([sql]) => sql.startsWith("UPDATE public.sessions"))).toBe(false);
  const drops = metrics.filter(entry => entry.result === "presence_dropped");
  expect(drops.map(entry => entry.errorCode)).toEqual(expect.arrayContaining([
    "update_refused", "stale_projection", "socket_pressure", "row_overflow",
  ]));
  for (const entry of drops) {
    expect(Object.keys(entry).sort()).toEqual(["count", "errorCode", "event", "result", "timestamp"]);
    expect(entry.count).toBe(1);
  }
});
