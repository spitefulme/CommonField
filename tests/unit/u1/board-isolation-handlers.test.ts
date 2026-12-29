import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../src/server/app.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(1),
  B = id(2),
  C = id(3),
  T1 = id(4),
  T2 = id(5),
  note = id(6);
const users = { alice: id(10), dana: id(11), bob: id(12), carol: id(13) };
const activeMembershipSql =
  "SELECT 1 FROM memberships m JOIN boards b ON b.team_id=m.team_id WHERE m.user_id=$1 AND m.status='active' AND b.id=$2 AND b.deleted_at IS NULL";
const origin = "https://board.example.test";
const digest = (s: string) => createHash("sha256").update(s).digest();
const ok = (rows: object[] = []) => ({ rows, rowCount: rows.length });
class Socket extends EventEmitter {
  messages: string[] = [];
  closed = false;
  get readyState() { return this.closed ? 3 : 1; }
  send = vi.fn((m: string) => {
    if (this.closed) throw new Error("send_after_close");
    this.messages.push(m);
  });
  close = vi.fn(() => {
    this.closed = true;
    this.emit("close");
  });
}
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0)) await close();
  } finally {
    vi.useRealTimers();
  }
});
async function harness() {
  let generation: bigint | null = 17n;
  let loss: () => void = () => {};
  let current: object[] = [];
  let committed = false;
  let pendingWrite = false;
  const teamForBoard = (board: unknown) =>
    board === B ? T2 : board === A || board === C ? T1 : undefined;
  const memberships = new Map([
    [T1, new Set([users.alice, users.dana, users.carol])],
    [T2, new Set([users.bob])],
  ]);
  const access = (board: unknown, user: unknown) => {
    const team = teamForBoard(board);
    return typeof user === "string" && team !== undefined &&
      memberships.get(team)?.has(user);
  };
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT user_id,csrf_digest")) {
      const name = Object.keys(users).find((n) =>
        digest(n).equals(params[0] as Buffer),
      ) as keyof typeof users | undefined;
      return ok(
        name ? [{ user_id: users[name], csrf_digest: digest("csrf") }] : [],
      );
    }
    if (sql.startsWith("SELECT pg_advisory_xact_lock_shared")) return ok();
    if (sql === "SET LOCAL transaction_timeout = '2s'" || sql === "SET LOCAL lock_timeout = '1s'") return ok();
    if (sql.startsWith("SELECT 1 FROM public.sessions")) {
      const identity = Object.entries(users).find(([name]) => digest(name).equals(params[0] as Buffer));
      return ok(identity?.[1] === params[1] ? [{}] : []);
    }
    if (sql.startsWith("SELECT b.lifecycle_revision FROM public.memberships"))
      return ok(teamForBoard(params[0]) === params[1] && access(params[0], params[2]) ? [{ lifecycle_revision: "0" }] : []);
    if (sql.startsWith("SELECT name,lifecycle_revision,canvas_snapshot_revision,canvas_event_cursor"))
      return ok(teamForBoard(params[0]) === params[1] ? [{ name: "Board", lifecycle_revision: "0", canvas_snapshot_revision: "0", canvas_event_cursor: "0" }] : []);
    if (sql.includes("FROM writer_epoch"))
      return ok([{ generation: "17", owner_nonce: "owner" }]);
    if (sql.startsWith("SELECT GREATEST")) return ok([{ delay_ms: "60000" }]);
    if (
      sql.startsWith("SELECT 1 FROM boards") ||
      sql.startsWith("SELECT 1,b.team_id FROM boards") ||
      sql.startsWith("SELECT b.team_id")
    )
      return ok(
        access(params[0], params[1])
          ? [{ team_id: params[0] === B ? T2 : T1 }]
          : [],
      );
    if (sql === activeMembershipSql) {
      if (params.length !== 2) throw new Error("invalid membership query bindings");
      const [user, board] = params;
      return ok(access(board, user) ? [{}] : []);
    }
    if (
      sql.startsWith("SELECT 1 FROM sessions") ||
      sql.startsWith("SELECT id_digest FROM sessions")
    )
      return ok([{}]);
    if (
      sql.startsWith("SELECT text,x,y") ||
      sql.startsWith("SELECT id,text,version")
    )
      return ok(current);
    if (sql.startsWith("SELECT request_digest")) return ok();
    if (sql.startsWith("UPDATE sessions"))
      return ok([{ deadline_version: "2" }]);
    if (sql === "BEGIN") return ok();
    if (sql === "COMMIT") {
      if (pendingWrite) committed = true;
      pendingWrite = false;
      return ok();
    }
    if (sql === "ROLLBACK") { pendingWrite = false; return ok(); }
    if (sql.startsWith("INSERT INTO") || sql.startsWith("UPDATE stickies")) { pendingWrite = true; return ok(); }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  const app = createApp(
    { query, connect: async () => ({ query, release() {} }) } as never,
    {
      publicOrigin: origin,
      writerGeneration: () => generation,
      writerNonce: () => "owner",
      onAuthorityLoss: (cb) => {
        loss = cb;
      },
    },
  );
  type Admission = (socket: Socket, request: FastifyRequest) => Promise<void>;
  let admission: Admission | undefined;
  // Capture the real declaration before the WS plugin wraps its HTTP handler.
  app.addHook("onRoute", (route) => {
    if (route.url === "/ws/boards/:boardId" && route.method === "GET")
      admission = route.handler as unknown as Admission;
  });
  await app.ready();
  expect(admission).toBeTypeOf("function");
  const sockets: Socket[] = [];
  cleanup.push(async () => {
    sockets.forEach((s) => s.close());
    await app.close();
  });
  async function subscribe(boardId: string, user: keyof typeof users) {
    const socket = new Socket();
    sockets.push(socket);
    await admission!.call(app, socket, {
      params: { boardId },
      headers: {
        origin,
        cookie: `commonfield_session=${user}`,
        "sec-websocket-protocol": "commonfield-csrf.csrf",
      },
    } as unknown as FastifyRequest);
    if (access(boardId, users[user])) expect(socket.closed).toBe(false);
    if (!socket.closed)
      expect(socket.messages).toEqual(['{"type":"subscription.ready"}']);
    socket.messages.length = 0;
    socket.send.mockImplementation((m) => {
      if (socket.closed) throw new Error("send_after_close");
      expect(committed, "payload must follow SQL COMMIT").toBe(true);
      socket.messages.push(m);
    });
    return socket;
  }
  const mutate = (boardId: string, kind: string, forge = B) => {
    committed = false;
    current =
      kind === "create" || kind === "legacy"
        ? []
        : [
            {
              id: note,
              text: "before",
              x: 0,
              y: 0,
              color: "yellow",
              version: "1",
            },
          ];
    return app.inject({
      method: kind === "legacy" ? "PUT" : kind === "create" ? "POST" : "PATCH",
      url: `/api/boards/${boardId}/${kind === "legacy" ? "sticky" : `stickies${kind === "create" ? "" : `/${note}`}`}`,
      headers: {
        origin,
        cookie: `commonfield_session=${boardId === B ? "bob" : "alice"}`,
        "x-csrf-token": "csrf",
      },
      payload: {
        operationId: randomUUID(),
        stickyId: note,
        text: "SOURCE_PRIVATE",
        x: 4,
        y: 8,
        color: "pink",
        expectedVersion: kind === "create" || kind === "legacy" ? 0 : 1,
        ...(kind !== "legacy" ? { operationKind: kind } : {}),
        boardId: forge,
        teamId: T2,
        sourceBoardId: forge,
      },
    });
  };
  return {
    subscribe,
    mutate,
    query,
    revoke: (team: string, user: string) => memberships.get(team)?.delete(user),
    lose: () => {
      generation = null;
      loss();
    },
    replace: () => {
      generation = 18n;
    },
  };
}

describe("real handlers board isolation with synthetic sockets", () => {
  it.each(["create", "text", "position", "color", "legacy"])(
    "commits %s only to source board, ignoring forged body scope",
    async (kind) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const h = await harness();
      const a = await h.subscribe(A, "alice"),
        peer = await h.subscribe(A, "dana");
      const b = await h.subscribe(B, "bob"),
        c = await h.subscribe(C, "carol");
      const r = await h.mutate(A, kind);
      expect(r.statusCode, r.body).toBe(kind === "create" ? 201 : 200);
      await vi.waitFor(() => { expect(a.messages).toHaveLength(1); expect(peer.messages).toEqual(a.messages); });
      expect(JSON.parse(a.messages[0]!).sticky).toEqual(r.json());
      expect.soft(b.messages, "cross-team foreign bytes").toEqual([]);
      expect
        .soft(c.messages, "same-team other-board foreign bytes")
        .toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      for (const [user, board] of [
        [users.alice, A], [users.dana, A], [users.bob, B], [users.carol, C],
      ]) {
        expect(h.query).toHaveBeenCalledWith(activeMembershipSql, [user, board]);
      }
      expect([a.closed, peer.closed, b.closed, c.closed]).toEqual([false, false, false, false]);
      const reverse = await h.mutate(B, kind, A);
      expect(reverse.statusCode, reverse.body).toBe(
        kind === "create" ? 201 : 200,
      );
      await vi.waitFor(() => expect(b.messages.at(-1)).toContain("SOURCE_PRIVATE"));
      expect.soft(a.messages).toHaveLength(1);
      expect.soft(c.messages).toEqual([]);
      const sameTeam = await h.mutate(C, kind, A);
      expect(sameTeam.statusCode, sameTeam.body).toBe(
        kind === "create" ? 201 : 200,
      );
      await vi.waitFor(() => expect(c.messages.at(-1)).toContain("SOURCE_PRIVATE"));
      expect.soft(a.messages).toHaveLength(1);
      expect.soft(b.messages).toHaveLength(1);
      for (const [sql, params] of h.query.mock.calls)
        if (sql.startsWith("INSERT INTO operation_receipts"))
          expect([A, B, C]).toContain(params?.[3]);
    },
  );
  it("rejects unauthorized WS admission and never sends to a closed handle", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = await harness();
    const denied = await h.subscribe(A, "bob");
    expect(denied.closed).toBe(true);
    const closed = await h.subscribe(A, "alice");
    closed.close();
    const peer = await h.subscribe(A, "dana");
    expect((await h.mutate(A, "create")).statusCode).toBe(201);
    await vi.waitFor(() => expect(peer.messages).toHaveLength(1));
    expect(closed.messages).toEqual([]);
    expect(denied.messages).toEqual([]);

    const revoked = await h.subscribe(C, "carol");
    const otherTeam = await h.subscribe(B, "bob");
    expect(h.revoke(T1, users.carol)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.query).toHaveBeenCalledWith(activeMembershipSql, [users.carol, C]);
    expect(revoked.close).toHaveBeenCalledWith(4403, "membership_revoked");
    expect(peer.closed).toBe(false);
    expect(otherTeam.closed).toBe(false);
    expect((await h.mutate(C, "create")).statusCode).toBe(201);
    expect(revoked.messages).toEqual([]);
    expect(peer.messages).toHaveLength(1);
    expect(otherTeam.messages).toEqual([]);
  });
  it.each(["lose", "replace"] as const)(
    "does not revive old sockets after generation %s",
    async (action) => {
      const h = await harness();
      const a = await h.subscribe(A, "alice");
      h[action]();
      const r = await h.mutate(A, "create");
      expect([201, 503]).toContain(r.statusCode);
      expect(a.messages).toEqual([]);
    },
  );
});
