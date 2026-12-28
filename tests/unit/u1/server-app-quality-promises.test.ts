import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type WebSocket from "ws";
import { expect, it, vi } from "vitest";
import { createApp } from "../../../src/server/app.js";

const origin = "https://board.example.test";
const user = "00000000-0000-4000-8000-000000000001";
const team = "00000000-0000-4000-8000-000000000002";
const board = "00000000-0000-4000-8000-000000000003";
const headers = { origin, cookie: "commonfield_session=session", "x-csrf-token": "csrf" };
const digest = (value: string) => createHash("sha256").update(value).digest();
const rows = (...entries: object[]) => ({ rows: entries, rowCount: entries.length });
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("skips overlapping expiration sweeps, releases after completion or rejection, and waits on close", async () => {
  const interval = vi.spyOn(globalThis, "setInterval");
  let hold = deferred();
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith("WITH due AS")) await hold.promise;
    return rows();
  });
  const connect = vi.fn(async () => ({ query, release }));
  const app = createApp({ connect } as unknown as Pool, { isWriterReady: () => true });
  try {
    await app.ready();
    const tick = interval.mock.calls.find(([, ms]) => ms === 30_000)?.[0] as () => void;
    expect(tick).toBeTypeOf("function");
    expect(connect).not.toHaveBeenCalled();
    tick();
    tick();
    await vi.waitFor(() => expect(query.mock.calls.some(([sql]) => sql.startsWith("WITH due AS"))).toBe(true));
    expect(connect).toHaveBeenCalledTimes(1);
    hold.resolve();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    expect(query).toHaveBeenCalledWith("COMMIT");
    hold = deferred();
    tick();
    await vi.waitFor(() => expect(query.mock.calls.filter(([sql]) => sql.startsWith("WITH due AS"))).toHaveLength(2));
    let closed = false;
    const closing = app.close().then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    hold.reject(new Error("expiration failed"));
    await closing;
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    hold.resolve();
    await app.close();
    interval.mockRestore();
  }
});

it("shares an outstanding membership termination, retries rejection, and clears completed termination", async () => {
  let hold = deferred();
  const terminateSubscription = vi.fn(async (socket: { close(code: number, reason: string): void }) => {
    await hold.promise;
    socket.close(4403, "membership_revoked");
  });
  const activeSessionSql =
    "SELECT 1 FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp()";
  const activeMembershipSql =
    "SELECT 1 FROM memberships m JOIN boards b ON b.team_id=m.team_id WHERE m.user_id=$1 AND m.status='active' AND b.id=$2 AND b.deleted_at IS NULL";
  let membershipRevoked = false;
  let revocationPending = false;
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT user_id,csrf_digest")) return rows({ user_id: user, csrf_digest: digest("csrf") });
    if (sql.startsWith("SELECT id_digest FROM sessions")) return rows({});
    if (sql === activeSessionSql) {
      const [session] = params;
      return params.length === 1 && Buffer.isBuffer(session) && session.equals(digest("session"))
        ? rows({}) : rows();
    }
    if (sql === activeMembershipSql)
      return params.length === 2 && params[0] === user && params[1] === board && !membershipRevoked
        ? rows({}) : rows();
    if (sql === "UPDATE memberships SET status='revoked',revoked_at=COALESCE(revoked_at,now()) WHERE team_id=$1 AND user_id=$2"
        && params[0] === team && params[1] === user) revocationPending = true;
    if (sql === "COMMIT" && revocationPending) membershipRevoked = true;
    if (sql === "COMMIT" || sql === "ROLLBACK") revocationPending = false;
    if (sql.startsWith("SELECT 1,b.team_id FROM boards")) return rows({ team_id: team });
    if (sql.startsWith("SELECT GREATEST")) return rows({ delay_ms: "60000", deadline_version: "1" });
    if (sql.startsWith("SELECT user_id,role,status"))
      return rows({ user_id: user, role: "administrator", status: "active" }, { user_id: board, role: "administrator", status: "active" });
    if (sql.startsWith("UPDATE sessions")) return rows({ deadline_version: "2" });
    return rows();
  });
  const release = vi.fn();
  const app = createApp({ query, connect: async () => ({ query, release }) } as unknown as Pool, {
    publicOrigin: origin, terminateSubscription,
  });
  let peer: WebSocket | undefined;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const frames: string[] = [];
    const closes: number[] = [];
    await app.ready();
    await app.injectWS(`/ws/boards/${board}`, { headers: {
      ...headers, "sec-websocket-protocol": "commonfield-csrf.csrf",
    } }, { onInit(socket) {
      peer = socket;
      socket.on("message", data => frames.push(data.toString()));
      socket.once("close", code => closes.push(code));
    } });
    await vi.waitFor(() => expect(frames).toEqual(['{"type":"subscription.ready"}']));
    await vi.advanceTimersByTimeAsync(500);
    expect(query).toHaveBeenCalledWith(activeSessionSql, [digest("session")]);
    expect(query).toHaveBeenCalledWith(activeMembershipSql, [user, board]);
    await vi.waitFor(() => expect(closes).toEqual([]));
    const revoke = () => app.inject({ method: "DELETE", url: `/api/teams/${team}/members/${user}`, headers });
    expect(terminateSubscription).not.toHaveBeenCalled();
    const first = revoke();
    await vi.waitFor(() => expect(terminateSubscription).toHaveBeenCalledTimes(1));
    const second = revoke();
    await vi.waitFor(() => expect(query.mock.calls.filter(([sql]) => sql.startsWith("UPDATE memberships"))).toHaveLength(2));
    expect(terminateSubscription).toHaveBeenCalledTimes(1);
    hold.reject(new Error("termination failed"));
    for (const result of await Promise.all([first, second])) {
      expect(result.statusCode).toBe(503);
      expect(result.json()).toEqual({ code: "revocation_termination_pending", retryable: true });
    }
    hold = deferred();
    const retry = revoke();
    await vi.waitFor(() => expect(terminateSubscription).toHaveBeenCalledTimes(2));
    hold.resolve();
    expect((await retry).statusCode).toBe(204);
    await vi.waitFor(() => expect(closes).toEqual([4403]));
    expect((await revoke()).statusCode).toBe(204);
    expect(terminateSubscription).toHaveBeenCalledTimes(2);
  } finally {
    hold.resolve();
    peer?.terminate();
    try {
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  }
});
