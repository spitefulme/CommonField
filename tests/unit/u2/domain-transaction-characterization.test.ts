import type { Client, Pool, PoolClient } from "pg";
import { expect, it } from "vitest";
import { commitPositionGroup, type PositionMutationAuthority } from "../../../src/collaboration/canvas-mutation-repository.js";
import { insertGroupCopies, type CopyGroup } from "../../../src/collaboration/canvas-group-copies.js";
import { recoverInvitationDeliveries } from "../../../src/access-control/delivery-recovery.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const command = { operationId: id(1), expectedBoardRevision: "3", writes: [
  { stickyId: id(9), x: 1.25, y: 2, expectedRevision: "4", expectedHead: id(4) },
  { stickyId: id(8), x: 3, y: 4, expectedRevision: "4", expectedHead: id(4) },
] };
type Call = { sql: string; values: readonly unknown[] };
function transactionFixture(options: { deniedAt?: number; missing?: boolean; commitError?: boolean; receipt?: object } = {}) {
  const calls: Call[] = [];
  let checks = 0;
  const db = { query: async (sql: string, values: readonly unknown[] = []) => {
    calls.push({ sql, values });
    if (sql === "COMMIT" && options.commitError) throw Object.assign(new Error("uncertain"), { code: "23514" });
    if (sql.includes("FROM public.boards")) return { rowCount: 1, rows: [] };
    if (sql.includes("FROM public.canvas_operation_receipts")) return { rows: options.receipt ? [options.receipt] : [] };
    if (sql.includes("SELECT s.id,s.x")) return { rows: options.missing ? [] : command.writes.map((w) => ({
      id: w.stickyId, x: 0, y: 0, revision: "4", logical_head: id(4),
    })) };
    if (sql.includes("RETURNING canvas_event_cursor")) return { rows: [{ canvas_event_cursor: "12" }] };
    return { rowCount: 1, rows: [] };
  } } as unknown as Client;
  const authority: PositionMutationAuthority<Client> = {
    actorId: id(2), teamId: id(3), boardId: id(5), tabId: id(6), digestKey: Buffer.alloc(32, 7),
    checkAuthority: async () => { checks++; return checks === options.deniedAt ? null : { boardRevision: "3" }; },
  };
  return { calls, db, authority, checks: () => checks };
}

it("preserves transaction boundaries, sorted detached writes and final authority recheck", async () => {
  const f = transactionFixture();
  const before = structuredClone(command);
  expect(await commitPositionGroup(f.db, f.authority, command))
    .toEqual({ status: "committed", eventCursor: "12", boardRevision: "3" });
  expect(f.calls[0]?.sql).toBe("BEGIN");
  expect(f.calls.at(-1)?.sql).toBe("COMMIT");
  expect(f.checks()).toBe(2);
  expect(f.calls.filter(({ sql }) => sql.startsWith("UPDATE public.stickies")).map(({ values }) => values[3]))
    .toEqual([id(8), id(9)]);
  expect(command).toEqual(before);
  expect(f.calls.some(({ sql }) => sql === "ROLLBACK")).toBe(false);
});

it("rolls back denied or missing-head operations without commit", async () => {
  for (const options of [{ deniedAt: 1 }, { deniedAt: 2 }, { missing: true }]) {
    const f = transactionFixture(options);
    expect(await commitPositionGroup(f.db, f.authority, command))
      .toEqual({ status: options.missing ? "conflict" : "denied" });
    expect(f.calls.at(-1)?.sql).toBe("ROLLBACK");
    expect(f.calls.some(({ sql }) => sql === "COMMIT")).toBe(false);
  }
});

it("keeps commit failure uncertain even for a normally conflicting database code", async () => {
  const f = transactionFixture({ commitError: true });
  await expect(commitPositionGroup(f.db, f.authority, command)).rejects.toThrow("uncertain");
  expect(f.calls.slice(-2).map(({ sql }) => sql)).toEqual(["COMMIT", "ROLLBACK"]);
});

it("replays an identical receipt without resending durable writes", async () => {
  const first = transactionFixture();
  await commitPositionGroup(first.db, first.authority, command);
  const receipt = first.calls.find(({ sql }) => sql.startsWith("INSERT INTO public.canvas_operation_receipts"));
  expect(receipt).toBeDefined();
  const replay = transactionFixture({ receipt: {
    actor_id: id(2), team_id: id(3), board_id: id(5), operation_kind: "transform-selection",
    digest_version: 1, keyed_digest: receipt!.values[6], board_revision: "3", event_cursor: "12",
  } });
  expect(await commitPositionGroup(replay.db, replay.authority, command))
    .toEqual({ status: "replayed", boardRevision: "3", eventCursor: "12" });
  expect(replay.checks()).toBe(2);
  expect(replay.calls.at(-1)?.sql).toBe("ROLLBACK");
  expect(replay.calls.some(({ sql }) => sql.startsWith("INSERT") || sql.startsWith("UPDATE"))).toBe(false);
});

it("checks authority before a mismatched existing receipt without replaying writes", async () => {
  const f = transactionFixture({ receipt: { actor_id: "different" } });
  expect(await commitPositionGroup(f.db, f.authority, command)).toEqual({ status: "denied" });
  expect(f.checks()).toBe(2);
  expect(f.calls.at(-1)?.sql).toBe("ROLLBACK");
  expect(f.calls.some(({ sql }) => sql.startsWith("UPDATE"))).toBe(false);
});

it("inserts copies and heads in member order with retained revision and endpoint column identity", async () => {
  const calls: Call[] = [];
  const db = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return { rows: [] }; } } as unknown as Client;
  const anchor = { x: 1, y: .5 };
  const members: CopyGroup["members"] = [
    { id: "sticky", kind: "sticky", text: "s", x: 1, y: 2, width: 80, height: 80, colour: "yellow" },
    { id: "text", kind: "text", text: "t", x: 3, y: 4, width: 40, height: 24 },
    { id: "link", kind: "connector", startKind: "sticky", endKind: "free",
      start: { kind: "attached", objectId: "sticky", anchor }, end: { kind: "free", point: { x: 50, y: 60 } },
      route: "straight", bends: [], zOrderKey: "5", sceneRank: "0", look: {} },
  ];
  await insertGroupCopies(db, "board", { head: "creation", members }, new Map([
    ["sticky", { object_id: "sticky", kind: "sticky", revision: "7", field_revisions: { position: "9" } }],
  ]));
  expect(calls.filter(({ sql }) => !sql.includes("canvas_field_heads")).map(({ sql }) => sql.split("(")[0]))
    .toEqual(["INSERT INTO public.stickies", "INSERT INTO public.canvas_text_objects", "INSERT INTO public.canvas_connectors", "DELETE FROM public.canvas_retained_group_ids WHERE board_id=$1 AND creation_id=$2"]);
  expect(calls[0]?.values).toEqual(["sticky", "board", "s", "8", 1, 2, 320, 320, "yellow"]);
  expect(calls.find(({ values }) => values[2] === "sticky" && values[3] === "position")?.values[4]).toBe("10");
  const link = calls.find(({ sql }) => sql.startsWith("INSERT INTO public.canvas_connectors"));
  expect(link?.values.slice(2, 12)).toEqual(["sticky", "sticky", anchor, null, null, "free", null, null, 50, 60]);
  expect(link?.values[4]).toBe(anchor);
  expect(link?.values.at(-1)).toBeNull();
});

it("fences recovery before uncertain transitions and releases on stale generation", async () => {
  for (const generation of [7n, 8n]) {
    const calls: string[] = [];
    const client = { query: async (sql: string) => {
      calls.push(sql);
      return { rows: sql.includes("FROM writer_epoch") ? [{ generation: "7", owner_nonce: "nonce" }] : [] };
    }, release: () => calls.push("release") } as unknown as PoolClient;
    const pool = { connect: async () => client } as unknown as Pool;
    if (generation === 7n) await recoverInvitationDeliveries(pool, generation, "nonce");
    else await expect(recoverInvitationDeliveries(pool, generation, "nonce")).rejects.toThrow("writer_ownership_lost");
    expect(calls.at(-1)).toBe("release");
    expect(calls.at(-2)).toBe(generation === 7n ? "COMMIT" : "ROLLBACK");
    expect(calls.some((sql) => sql.includes("restart_uncertain"))).toBe(generation === 7n);
    expect(calls.some((sql) => sql.includes("status='failed'"))).toBe(false);
  }
});
