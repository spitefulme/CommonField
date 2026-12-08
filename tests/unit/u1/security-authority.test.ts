import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  openInvitationSecret,
  sealInvitationSecret,
  type InvitationEnvelopeContext,
} from "../../../src/access-control/invitation-envelope.js";
import { PostgresWriterAuthority } from "../../../src/writer-authority/postgres-writer-authority.js";

const context: InvitationEnvelopeContext = {
  invitationId: "inv-1",
  teamId: "team-1",
  email: "member@example.test",
  role: "member",
  expiresAt: "2026-11-16T00:00:00.000Z",
  canonicalOrigin: "http://127.0.0.1:4412",
};

describe("invitation authenticated envelope", () => {
  it("round-trips only with the matching key and complete context", () => {
    const envelope = sealInvitationSecret(
      "secret-fragment",
      context,
      Buffer.alloc(32, 7),
    );
    expect(openInvitationSecret(envelope, context, Buffer.alloc(32, 7))).toBe(
      "secret-fragment",
    );
    expect(() =>
      openInvitationSecret(
        envelope,
        { ...context, role: "administrator" },
        Buffer.alloc(32, 7),
      ),
    ).toThrow();
    expect(() =>
      openInvitationSecret(envelope, context, Buffer.alloc(32, 8)),
    ).toThrow();
  });

  it("uses a fresh nonce for each envelope", () => {
    const key = Buffer.alloc(32, 7);
    expect(sealInvitationSecret("same", context, key)).not.toEqual(
      sealInvitationSecret("same", context, key),
    );
  });

  it.each([Buffer.alloc(0), Buffer.alloc(27)])(
    "rejects malformed envelopes before deciphering",
    (envelope) =>
      expect(() => openInvitationSecret(envelope, context, "key")).toThrow(
        "invitation_envelope_invalid",
      ),
  );
});

class FakeClient extends EventEmitter {
  release = vi.fn();
  query = vi.fn();
}

describe("PostgreSQL writer authority", () => {
  it("does not let a rejected probe destroy a later acquisition of the same pooled client", async () => {
    const client = new FakeClient();
    let generation = 0;
    let rejectProbe!: (error: Error) => void;
    client.query.mockImplementation(async (sql: string) => {
      if (sql === "SELECT 1") return new Promise((_, reject) => { rejectProbe = reject; });
      const rows = sql.includes("pg_try_advisory_lock") ? [{ acquired: true }]
        : sql.startsWith("UPDATE") ? [{ generation: String(++generation) }]
        : sql.includes("pg_backend_pid") ? [{ pid: 42 }] : [];
      return { rows };
    });
    const authority = new PostgresWriterAuthority(
      { connect: vi.fn().mockResolvedValue(client) } as never,
      { lockKey: 41, probeMs: 60_000 },
    );
    try {
      await authority.acquire(1000);
      const pending = (authority as unknown as { prove(): Promise<void> }).prove();
      await authority.acquire(1000);
      rejectProbe(new Error("superseded probe"));
      await pending;
      expect(authority.generation()).toBe(2n);
      expect(client.release).not.toHaveBeenCalledWith(true);
    } finally { await authority.close(); }
  });

  it("removes its error listener when a healthy client returns to the pool", async () => {
    const client = new FakeClient();
    client.query.mockImplementation(async (sql: string) => ({
      rows: sql.includes("pg_try_advisory_lock")
        ? [{ acquired: true }]
        : sql.startsWith("UPDATE")
          ? [{ generation: "1" }]
          : sql.includes("pg_backend_pid")
            ? [{ pid: 42 }]
            : [],
    }));
    const authority = new PostgresWriterAuthority(
      { connect: vi.fn().mockResolvedValue(client) } as never,
      { lockKey: 41, probeMs: 60_000 },
    );
    try {
      await authority.acquire(1000);
      expect(client.listenerCount("error")).toBe(1);
    } finally {
      await authority.close();
    }
    expect(client.listenerCount("error")).toBe(0);
  });
  it("an old destroyed client's later error cannot revoke its replacement", async () => {
    const first = new FakeClient(),
      second = new FakeClient();
    for (const client of [first, second])
      client.query.mockImplementation(async (sql: string) => ({
        rows: sql.includes("pg_try_advisory_lock")
          ? [{ acquired: true }]
          : sql.startsWith("UPDATE")
            ? [{ generation: "1" }]
            : sql.includes("pg_backend_pid")
              ? [{ pid: 42 }]
              : [],
      }));
    const authority = new PostgresWriterAuthority(
      {
        connect: vi
          .fn()
          .mockResolvedValueOnce(first)
          .mockResolvedValueOnce(second),
      } as never,
      { lockKey: 41, probeMs: 60_000 },
    );
    try {
      await authority.acquire(1000);
      first.emit("error", new Error("first_lost"));
      await authority.acquire(1000);
      first.emit("error", new Error("late_first_error"));
      expect(authority.generation()).toBe(1n);
      expect(second.release).not.toHaveBeenCalled();
    } finally {
      await authority.close();
    }
  });
  it("acquires, increments generation, exposes PID, and closes cleanly", async () => {
    const client = new FakeClient();
    client.query
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ generation: "9" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ pid: 123 }] })
      .mockResolvedValueOnce({ rows: [{ pg_advisory_unlock: true }] });
    const authority = new PostgresWriterAuthority(
      { connect: vi.fn().mockResolvedValue(client) } as never,
      { lockKey: 41, probeMs: 60_000 },
    );
    await expect(authority.acquire(10)).resolves.toBe(true);
    expect(authority.generation()).toBe(9n);
    expect(authority.backendPid()).toBe(123);
    await authority.close();
    expect(client.release).toHaveBeenCalledWith();
    expect(authority.generation()).toBeNull();
  });

  it("rolls back and destroys the connection when epoch rotation fails", async () => {
    const client = new FakeClient();
    client.query
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error("rotation failed"))
      .mockResolvedValueOnce({ rows: [] });
    const authority = new PostgresWriterAuthority(
      { connect: vi.fn().mockResolvedValue(client) } as never,
      { lockKey: 41, probeMs: 100 },
    );
    await expect(authority.acquire(10)).rejects.toThrow("rotation failed");
    expect(client.query).toHaveBeenCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it("marks ownership lost once on connection error", async () => {
    const client = new FakeClient();
    client.query
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ generation: "2" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ pid: 77 }] });
    const onLoss = vi.fn();
    const authority = new PostgresWriterAuthority(
      { connect: vi.fn().mockResolvedValue(client) } as never,
      { lockKey: 41, probeMs: 60_000, onLoss },
    );
    await authority.acquire(10);
    client.emit("error", new Error("closed"));
    client.emit("error", new Error("closed again"));
    expect(authority.generation()).toBeNull();
    expect(client.release).toHaveBeenCalledWith(true);
    expect(onLoss).toHaveBeenCalledExactlyOnceWith("client-error");
  });
});

it.each(["probe-query-rejected", "probe-timeout"] as const)("reports %s without exposing the probe error", async (reason) => {
  const client = new FakeClient();
  client.query.mockImplementation(async (sql: string) => {
    if (sql === "SELECT 1") {
      if (reason === "probe-query-rejected") throw new Error("writer_probe_timeout");
      return new Promise(() => {});
    }
    const rows = sql.includes("pg_try_advisory_lock") ? [{ acquired: true }]
      : sql.startsWith("UPDATE") ? [{ generation: "1" }]
      : sql.includes("pg_backend_pid") ? [{ pid: 42 }] : [];
    return { rows };
  });
  const onLoss = vi.fn();
  const authority = new PostgresWriterAuthority(
    { connect: vi.fn().mockResolvedValue(client) } as never,
    { lockKey: 41, probeMs: 500, onLoss },
  );
  vi.useFakeTimers();
  try {
    expect(await authority.acquire(1000)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onLoss).toHaveBeenCalledExactlyOnceWith(reason);
    expect(authority.generation()).toBeNull();
  } finally {
    await authority.close();
    vi.useRealTimers();
  }
  expect(onLoss).toHaveBeenCalledOnce();
});
