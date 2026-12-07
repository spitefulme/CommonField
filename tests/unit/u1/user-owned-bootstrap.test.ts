import { randomBytes } from "node:crypto";
import argon2 from "argon2";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../src/server/app.js";

const origin = "https://board.example.test";
const validPayload = { teamName: "Owner Team" };
let operatorRecord: {
  normalizedEmail: string;
  displayName: string;
  passwordHash: string;
};
beforeAll(async () => {
  operatorRecord = Object.freeze({
    normalizedEmail: "owner@example.test",
    displayName: "First Owner",
    passwordHash: await argon2.hash(randomBytes(24), {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
      hashLength: 32,
      salt: randomBytes(16),
    }),
  });
});

function bootstrapHarness(options: Record<string, unknown> = {}) {
  let claimed = false;
  const writes: { sql: string; params?: unknown[] }[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql))
      return { rowCount: null, rows: [] };
    if (
      sql.includes("FROM writer_epoch") ||
      sql.includes("FROM public.commonfield_bootstrap_epoch_fence()")
    )
      return {
        rowCount: 1,
        rows: [{ generation: "17", owner_nonce: "owner" }],
      };
    if (sql.startsWith("SELECT pg_advisory_xact_lock_shared"))
      return { rowCount: 1, rows: [{}] };
    if (sql.startsWith("INSERT INTO bootstrap_state")) {
      if (claimed) return { rowCount: 0, rows: [] };
      claimed = true;
      return { rowCount: 1, rows: [{ singleton: true }] };
    }
    writes.push({ sql, ...(params ? { params } : {}) });
    return { rowCount: 1, rows: [] };
  });
  const events: unknown[] = [];
  const app = createApp(
    { connect: async () => ({ query, release: vi.fn() }), query } as never,
    {
      publicOrigin: origin,
      writerGeneration: () => 17n,
      writerNonce: () => "owner",
      bootstrapOperatorRecord: operatorRecord,
      logger: { event: (...args: unknown[]) => events.push(args) } as never,
      ...options,
    } as Parameters<typeof createApp>[1],
  );
  return { app, writes, events, query };
}

describe("protected first bootstrap", () => {
  it("uses the pinned server record, exact named Team and no auto-session", async () => {
    const { app, writes, events, query } = bootstrapHarness();
    const response = await app.inject({
      method: "POST",
      url: "/api/bootstrap",
      headers: { origin },
      payload: validPayload,
    });
    expect(response.statusCode).toBe(201);
    expect(Object.keys(response.json()).sort()).toEqual(["boardId", "teamId"]);
    expect(response.headers["set-cookie"]).toBeUndefined();
    const user = writes.find(({ sql }) => sql.startsWith("INSERT INTO users"));
    expect(user?.params?.[1] === operatorRecord.normalizedEmail).toBe(true);
    expect(user?.params?.[2] === operatorRecord.displayName).toBe(true);
    expect(user?.params?.[3] === operatorRecord.passwordHash).toBe(true);
    expect(
      writes.find(({ sql }) => sql.startsWith("INSERT INTO teams"))
        ?.params?.[1],
    ).toBe("Owner Team");
    expect(
      writes.find(({ sql }) => sql.startsWith("INSERT INTO memberships"))?.sql,
    ).toContain("'administrator'");
    expect(JSON.stringify(events).includes(operatorRecord.passwordHash)).toBe(
      false,
    );
    expect(response.body.includes(operatorRecord.passwordHash)).toBe(false);
    expect(query).toHaveBeenCalledWith("COMMIT");
    await app.close();
  });
  it("rejects foreign origin and every client credential/extra field before writes", async () => {
    const { app, writes } = bootstrapHarness();
    const foreign = await app.inject({
      method: "POST",
      url: "/api/bootstrap",
      headers: { origin: "https://evil.example" },
      payload: validPayload,
    });
    expect(foreign.statusCode).toBe(403);
    for (const field of [
      "displayName",
      "email",
      "password",
      "passwordHash",
      "credential",
      "extra",
    ]) {
      const r = await app.inject({
        method: "POST",
        url: "/api/bootstrap",
        headers: { origin },
        payload: { ...validPayload, [field]: "rejected" },
      });
      expect(r.statusCode).toBe(422);
    }
    expect(writes).toEqual([]);
    await app.close();
  });
  it("retains singleton/concurrent/replay behavior without pretending fake SQL proves PG atomicity", async () => {
    const { app, writes } = bootstrapHarness();
    const request = () =>
      app.inject({
        method: "POST",
        url: "/api/bootstrap",
        headers: { origin },
        payload: validPayload,
      });
    expect(
      (await Promise.all([request(), request()]))
        .map((r) => r.statusCode)
        .sort(),
    ).toEqual([201, 409]);
    expect((await request()).statusCode).toBe(409);
    expect(
      writes.filter(({ sql }) => sql.startsWith("INSERT INTO users")),
    ).toHaveLength(1);
    expect(
      writes.filter(({ sql }) => sql.startsWith("INSERT INTO teams")),
    ).toHaveLength(1);
    await app.close();
  });
  it.each(["", " ".repeat(4), "x".repeat(101), "a\nb", "a\u0000b", "\ud800"])(
    "rejects invalid teamName %#",
    async (teamName) => {
      const { app, writes } = bootstrapHarness();
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/bootstrap",
            headers: { origin },
            payload: { teamName },
          })
        ).statusCode,
      ).toBe(422);
      expect(writes).toEqual([]);
      await app.close();
    },
  );
  it.each([" \r\nCafe\u0301\r\n ", "\u0085Cafe\u0301\u0085"])(
    "normalizes Unicode name without inventing its value %#",
    async (teamName) => {
      const { app, writes } = bootstrapHarness();
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/bootstrap",
            headers: { origin },
            payload: { teamName },
          })
        ).statusCode,
      ).toBe(201);
      expect(
        writes.find(({ sql }) => sql.startsWith("INSERT INTO teams"))
          ?.params?.[1],
      ).toBe("Café");
      await app.close();
    },
  );
  it("fails closed when the provisioned record is absent", async () => {
    const { app, writes } = bootstrapHarness({
      bootstrapOperatorRecord: undefined,
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/bootstrap",
          headers: { origin },
          payload: validPayload,
        })
      ).statusCode,
    ).toBe(503);
    expect(writes).toEqual([]);
    await app.close();
  });
  it.each(["generation", "nonce"] as const)(
    "rolls back if local %s changes before commit",
    async (kind) => {
      let generation: bigint | null = 17n;
      let nonce: string | null = "owner";
      const { app, query } = bootstrapHarness({
        writerGeneration: () => generation,
        writerNonce: () => nonce,
        beforeMutationCommit: async () => {
          if (kind === "generation") generation = null;
          else nonce = "replacement";
        },
      });
      const r = await app.inject({
        method: "POST",
        url: "/api/bootstrap",
        headers: { origin },
        payload: validPayload,
      });
      expect(r.statusCode).toBe(503);
      expect(query).toHaveBeenCalledWith("ROLLBACK");
      expect(query.mock.calls.some(([sql]) => sql === "COMMIT")).toBe(false);
      await app.close();
    },
  );
});
