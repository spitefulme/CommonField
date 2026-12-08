import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { expect, vi } from "vitest";
import { createTextLayoutV1 } from "../../../src/board-content/text-layout-v1.js";
import { copyFields } from "../../../src/collaboration/canvas-group-copies.js";
import {
  executeTeamsBoardCommand,
  type CommandOrigin,
} from "../../../src/server/teams-board-command.js";

export const uid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const board = uid(1),
  target = uid(10),
  other = uid(11),
  link = uid(12),
  oldHead = uid(90);
export const proof = "a".repeat(43),
  token = "b".repeat(43);
export const hash = (s: string) => createHash("sha256").update(s).digest();
type Row = Record<string, unknown>;
type ObjectRow = {
  id: string;
  boardId: string;
  kind: string;
  text?: string;
  colour?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  version: string;
  is_live?: boolean;
  [key: string]: unknown;
};
type Head = { field_group: string; revision: string; logical_head: string };
type HistoryField = {
  key: string;
  beforeHead: string;
  afterHead: string;
  before: unknown;
  after: unknown;
};
type History = {
  inverse_state: {
    fields?: HistoryField[];
    copies?: {
      members: Row[];
      originalHeads?: Record<string, Record<string, string>>;
    };
    creation?: Row;
    legacyRoutes?: unknown;
  };
  dependency_heads: unknown;
  expires_at: Date;
  server_time: Date;
};
type Receipt = {
  actor_id: string;
  team_id: string;
  board_id: string;
  digest_version: number;
  keyed_digest: Buffer;
  outcome: unknown;
};
type Retained = {
  object_id: string;
  kind: string;
  revision: string;
  creation_id?: string;
  field_revisions?: Record<string, string>;
};
type Event = { upserts: Row[]; deletions: Row[]; [key: string]: unknown };
type Preconditions = {
  id: string;
  field: string;
  revision: string;
  head: string;
}[];
type QueryArgs = unknown[];
function restore<T>(map: Map<string, T>, saved: Map<string, T>) {
  map.clear();
  for (const [k, v] of saved) map.set(k, v);
}
const answer = (rows: Row[] = []) => ({ rows, rowCount: rows.length });
export async function actualLayout() {
  const require = createRequire(import.meta.url);
  const { decompress } = require("wawoff2");
  const fonts: ArrayBuffer[] = [];
  for (const subset of [
    "cyrillic-ext",
    "cyrillic",
    "greek-ext",
    "greek",
    "vietnamese",
    "latin-ext",
    "latin",
  ]) {
    fonts.push(
      Uint8Array.from(
        await decompress(
          await readFile(
            `node_modules/@fontsource/inter/files/inter-${subset}-400-normal.woff2`,
          ),
        ),
      ).buffer,
    );
  }
  return createTextLayoutV1(fonts);
}

/** Strict query-boundary adapter, not a PostgreSQL locking/RLS simulation. */
export function fixture() {
  const origin: CommandOrigin = {
    actorId: uid(2),
    teamId: uid(3),
    boardId: board,
    tabId: uid(4),
    connectionId: uid(5),
    writerGeneration: "1",
    writerNonce: "owner",
    sessionDigest: hash("session"),
    digestKey: Buffer.alloc(32, 7),
    isOriginCurrent: () => state.current,
  };
  const state = {
    current: true,
    session: true,
    membership: true,
    nonce: "owner",
    connection: origin.connectionId,
    tabDigest: hash(proof),
    renewal: true,
    revision: "1",
    cursor: 6,
    collision: false,
    lease: true,
    held: false,
    pruned: false,
    commitError: undefined as Error | undefined,
    queryError: undefined as { match: string; error: Error } | undefined,
    onQuery: undefined as ((sql: string) => void) | undefined,
  };
  const objects = new Map<string, ObjectRow>();
  const heads = new Map<string, Head>();
  const receipts = new Map<string, Receipt>();
  const histories = new Map<string, History>();
  const retained = new Map<string, Retained>();
  const redo: string[] = [];
  const events: Event[] = [];
  const seed = (id = target, kind = "sticky", patch: Row = {}) => {
    const object = {
      id,
      boardId: board,
      kind,
      text: "before",
      colour: "yellow",
      x: id === other ? 400 : 24,
      y: 48,
      width: 200,
      height: 200,
      admission: "current",
      version: "1",
      fields: [],
      ...patch,
    };
    objects.set(id, object);
    for (const field of copyFields(kind as never))
      heads.set(`${id}:${field}`, {
        field_group: field,
        revision: "1",
        logical_head: oldHead,
      });
    return object;
  };
  const conditions = (id: string, fields: string[]) =>
    fields.map((field) => {
      const h = heads.get(`${id}:${field}`)!;
      return { id, field, revision: h.revision, head: h.logical_head };
    });
  const project = (kind: string, ids: unknown) =>
    [...objects.values()]
      .filter(
        (o) =>
          o.kind === kind && (ids === null || (ids as string[]).includes(o.id)),
      )
      .map((o) => ({
        object: {
          ...o,
          fields: conditions(
            o.id,
            [...heads.keys()]
              .filter((k) => k.startsWith(o.id + ":"))
              .map((k) => k.slice(o.id.length + 1)),
          ),
        },
      }));
  let snapshot: {
    objects: typeof objects;
    heads: typeof heads;
    receipts: typeof receipts;
    histories: typeof histories;
    retained: typeof retained;
    redo: string[];
    events: Event[];
    cursor: number;
  };
  const query = vi.fn(async (raw: string, p: QueryArgs = []) => {
    const sql = raw.replace(/\s+/g, " ").trim();
    state.onQuery?.(sql);
    if (state.queryError && sql.includes(state.queryError.match))
      throw state.queryError.error;
    if (sql === "BEGIN") {
      snapshot = structuredClone({
        objects,
        heads,
        receipts,
        histories,
        retained,
        redo,
        events,
        cursor: state.cursor,
      });
      return answer();
    }
    if (sql === "ROLLBACK") {
      restore(objects, snapshot.objects);
      restore(heads, snapshot.heads);
      restore(receipts, snapshot.receipts);
      restore(histories, snapshot.histories);
      restore(retained, snapshot.retained);
      redo.splice(0, redo.length, ...snapshot.redo);
      events.splice(0, events.length, ...snapshot.events);
      state.cursor = snapshot.cursor;
      return answer();
    }
    if (sql === "COMMIT") {
      if (state.commitError) throw state.commitError;
      return answer();
    }
    if (
      [
        "SET LOCAL transaction_timeout = '2s'",
        "SET LOCAL lock_timeout = '1s'",
      ].includes(sql)
    ) {
      expect(p).toEqual([]);
      return answer();
    }
    if (sql === "SELECT pg_advisory_xact_lock_shared($1)") {
      expect(p).toEqual([741922]);
      return answer();
    }
    if (
      sql ===
      "SELECT generation,owner_nonce FROM writer_epoch WHERE singleton=true"
    )
      return answer([{ generation: "1", owner_nonce: state.nonce }]);
    if (sql.startsWith("SELECT 1 FROM public.sessions")) {
      expect(p).toEqual([hash("session"), origin.actorId]);
      return answer(state.session ? [{}] : []);
    }
    if (sql.startsWith("SELECT b.lifecycle_revision FROM public.memberships")) {
      expect(p).toEqual([board, origin.teamId, origin.actorId]);
      return answer(
        state.membership ? [{ lifecycle_revision: state.revision }] : [],
      );
    }
    if (sql.startsWith("SELECT pg_advisory_xact_lock(hashtextextended")) {
      expect(p[0]).toMatch(/^commonfield:canvas-operation:/);
      return answer();
    }
    if (sql.startsWith("SELECT lifecycle_revision FROM public.boards")) {
      expect(p).toEqual([board, origin.teamId]);
      return answer([{ lifecycle_revision: state.revision }]);
    }
    if (sql.startsWith("SELECT continuity_digest,command_digest")) {
      expect(p).toEqual([origin.tabId, board, origin.actorId, hash("session")]);
      return answer([
        {
          continuity_digest: hash("continuity"),
          command_digest: state.tabDigest,
          connection_id: state.connection,
          writer_epoch: "1",
        },
      ]);
    }
    if (sql.startsWith("SELECT actor_id,team_id,board_id,digest_version")) {
      const a = p as [string];
      expect(a).toHaveLength(1);
      return answer(receipts.has(a[0]) ? [receipts.get(a[0])!] : []);
    }
    if (sql.startsWith("SELECT 1 FROM public.stickies WHERE id=ANY")) {
      const a = p as [string, string[]];
      expect(a[0]).toBe(board);
      return answer(
        state.collision ||
          a[1].some((id: string) => objects.has(id) || retained.has(id))
          ? [{}]
          : [],
      );
    }
    if (
      sql.includes("FROM public.stickies s JOIN public.canvas_sticky_geometry")
    ) {
      expect(p[0]).toBe(board);
      return answer(project("sticky", p[1]));
    }
    if (
      sql.startsWith(
        "SELECT t.id,t.text,t.x,t.y,t.width_q,t.version,t.is_live,",
      )
    ) {
      const a = p as [string, string[] | null];
      expect(a[0]).toBe(board);
      return answer(
        [...objects.values()]
          .filter(
            (o) => o.kind === "text" && (a[1] === null || a[1].includes(o.id)),
          )
          .map((o) => ({
            ...o,
            width_q: Number(o.width) * 4,
            is_live: o.is_live !== false,
            fields: [],
          })),
      );
    }
    if (sql.includes("AS object FROM public.canvas_connectors c")) {
      expect(p[0]).toBe(board);
      return answer(project("connector", p[1]));
    }
    if (sql.startsWith("SELECT field_group,revision,logical_head")) {
      const a = p as [string, string, string, string[]];
      expect(a[0]).toBe(board);
      expect(["sticky", "text", "connector"]).toContain(a[1]);
      return answer(
        a[3].flatMap((f: string) =>
          heads.has(`${a[2]}:${f}`) ? [{ ...heads.get(`${a[2]}:${f}`)! }] : [],
        ),
      );
    }
    if (sql.startsWith("INSERT INTO public.stickies")) {
      const a = p as [
        string,
        string,
        string,
        string,
        number,
        number,
        number,
        number,
        string,
      ];
      expect(a[1]).toBe(board);
      objects.set(a[0], {
        id: a[0],
        boardId: board,
        kind: "sticky",
        text: a[2],
        version: a[3],
        x: a[4],
        y: a[5],
        width: a[6] / 4,
        height: a[7] / 4,
        colour: a[8],
        admission: "current",
      });
      return answer();
    }
    if (sql.startsWith("INSERT INTO public.canvas_text_objects")) {
      const a = p as [
        string,
        string,
        string,
        number | string,
        number,
        number,
        number?,
      ];
      expect(a[1]).toBe(board);
      const copied = sql.includes("VALUES($1,$2,$3,$4,$5,$6,$7)");
      objects.set(a[0], {
        id: a[0],
        boardId: board,
        kind: "text",
        text: a[2],
        version: copied ? String(a[3]) : "1",
        x: copied ? a[4] : Number(a[3]),
        y: copied ? a[5] : a[4],
        width: Number(copied ? a[6] : a[5]) / 4,
      });
      return answer();
    }
    if (sql.startsWith("INSERT INTO public.canvas_connectors")) {
      const a = p as [
        string,
        string,
        string,
        string,
        Row,
        number,
        number,
        string,
        string,
        Row,
        number,
        number,
        Row,
        string,
        string,
        string,
        string,
        string | null,
      ];
      expect(a[1]).toBe(board);
      const end = (i: number) =>
        a[i] === "free"
          ? { kind: "free", point: { x: a[i + 3], y: a[i + 4] } }
          : { kind: "attached", objectId: a[i + 1], anchor: a[i + 2] };
      objects.set(a[0], {
        id: a[0],
        boardId: board,
        kind: "connector",
        start: end(2),
        end: end(7),
        ...a[12],
        route: a[13],
        bends: JSON.parse(a[14]),
        zOrderKey: a[15],
        version: a[16],
        sceneRank: a[17] ?? "0",
      });
      return answer();
    }
    if (sql.startsWith("INSERT INTO public.canvas_field_heads")) {
      const a = p as [string, string, string, string, string, string];
      expect(a[0]).toBe(board);
      if (sql.includes("unnest")) {
        for (const f of p[2] as string[])
          heads.set(`${p[1]}:${f}`, {
            field_group: f,
            revision: "1",
            logical_head: p[3] as string,
          });
      } else
        heads.set(`${a[2]}:${a[3]}`, {
          field_group: a[3],
          revision: a[4],
          logical_head: a[5],
        });
      return answer();
    }
    if (sql.startsWith("UPDATE public.canvas_field_heads")) {
      const a = p as [string, string, string, string, string];
      expect(a[1]).toBe(board);
      const h = heads.get(`${a[3]}:${a[4]}`)!;
      h.revision = String(BigInt(h.revision) + 1n);
      h.logical_head = a[0];
      return answer([{}]);
    }
    if (sql.startsWith("UPDATE public.stickies SET color=")) {
      const a = p as [string, string, string];
      expect(a[0]).toBe(board);
      const o = objects.get(a[1]);
      if (!o) return answer();
      o.colour = a[2];
      o.version = String(BigInt(o.version) + 1n);
      return answer([{}]);
    }
    if (sql.startsWith("UPDATE public.stickies SET text=")) {
      const a = p as [string, string, string];
      expect(a[1]).toBe(board);
      const o = objects.get(a[2]);
      if (!o) return answer();
      o.text = a[0];
      o.version = String(BigInt(o.version) + 1n);
      return answer([{}]);
    }
    if (sql.startsWith("UPDATE public.stickies SET x=")) {
      const a = p as [number, number, number, string, string, number];
      expect(a[3]).toBe(board);
      const o = objects.get(a[4]);
      if (!o) return answer();
      Object.assign(o, {
        x: a[0],
        y: a[1],
        width: a[2] / 4,
        height: a[5] / 4,
        version: String(BigInt(o.version) + 1n),
      });
      return answer([{}]);
    }
    if (sql.startsWith("SELECT (max(z_order_key)+1)")) {
      expect(p).toEqual([board]);
      return answer([{ next: "8" }]);
    }
    if (sql.startsWith("SELECT (GREATEST(COALESCE(max(promoted_scene_rank)")) {
      expect(p).toEqual([board]);
      return answer([{ next: "9" }]);
    }
    if (sql.startsWith("UPDATE public.canvas_connectors SET z_order_key=")) {
      const a = p as [string, string, string, boolean, string];
      expect(a[1]).toBe(board);
      const o = objects.get(a[2]);
      if (!o) return answer();
      Object.assign(o, {
        zOrderKey: a[0],
        sceneRank: a[4],
        version: String(BigInt(o.version) + 1n),
      });
      return answer([{}]);
    }
    if (sql.startsWith("UPDATE public.canvas_connectors SET appearance=")) {
      const a = p as [Row, string, string];
      expect(a[1]).toBe(board);
      const o = objects.get(a[2]);
      if (!o) return answer();
      Object.assign(o, a[0], { version: String(BigInt(o.version) + 1n) });
      return answer([{}]);
    }
    if (sql.startsWith("SELECT token_digest FROM public.canvas_text_leases")) {
      expect(p.slice(0, 4)).toEqual([
        board,
        target,
        origin.tabId,
        origin.connectionId,
      ]);
      expect(p[4]).toBe(uid(70));
      return answer(state.lease ? [{ token_digest: hash(token) }] : []);
    }
    if (sql.startsWith("SELECT 1 FROM public.canvas_text_leases l")) {
      expect(p).toEqual([board, target, 1n]);
      return answer(state.held ? [{}] : []);
    }
    if (sql.startsWith("SELECT 1 FROM public.canvas_retained_group_ids r")) {
      expect(p).toEqual([board, target]);
      return answer(retained.has(target) ? [{}] : []);
    }
    if (sql.startsWith("SELECT DISTINCT ON (marker.id)")) {
      expect(p).toEqual([board]);
      return answer();
    }
    if (
      sql.startsWith("DELETE FROM public.canvas_text_leases WHERE board_id=")
    ) {
      expect(p[0]).toBe(board);
      return answer();
    }
    if (
      /^DELETE FROM public\.(stickies|canvas_connectors|canvas_text_objects) WHERE/.test(
        sql,
      )
    ) {
      const a = p as [string, string];
      expect(a[0]).toBe(board);
      const o = objects.get(a[1]);
      objects.delete(a[1]);
      for (const key of heads.keys())
        if (key.startsWith(a[1] + ":")) heads.delete(key);
      return answer(o ? [{ version: o.version }] : []);
    }
    if (sql.startsWith("INSERT INTO public.canvas_retained_group_ids")) {
      const a = p as [
        string,
        string,
        string,
        string,
        string,
        Record<string, string>,
      ];
      expect(a[0]).toBe(board);
      retained.set(a[1], {
        object_id: a[1],
        kind: a[2],
        revision: a[3],
        creation_id: a[4],
        field_revisions: a[5],
      });
      return answer();
    }
    if (sql.startsWith("SELECT inverse_state,dependency_heads")) {
      const a = p as [string, string, string, string];
      expect(a.slice(1)).toEqual([origin.actorId, origin.tabId, board]);
      return answer(histories.has(a[0]) ? [histories.get(a[0])!] : []);
    }
    if (sql.startsWith("SELECT public.canvas_history_was_pruned")) {
      expect(p.slice(1)).toEqual([origin.actorId, origin.tabId, board]);
      return answer([{ pruned: state.pruned }]);
    }
    if (
      sql.startsWith("SELECT history_action_id FROM public.canvas_redo_stack")
    ) {
      expect(p).toEqual([board, origin.actorId, origin.tabId]);
      return answer(redo.length ? [{ history_action_id: redo.at(-1) }] : []);
    }
    if (sql.startsWith("INSERT INTO public.canvas_redo_stack")) {
      const a = p as [string, string, string, string, string];
      expect(a.slice(1, 4)).toEqual([board, origin.actorId, origin.tabId]);
      redo.push(a[0]);
      return answer();
    }
    if (
      sql.startsWith(
        "DELETE FROM public.canvas_redo_stack WHERE history_action_id=",
      )
    ) {
      const a = p as [string];
      const i = redo.indexOf(a[0]);
      if (i >= 0) redo.splice(i, 1);
      return answer();
    }
    if (
      sql.startsWith("DELETE FROM public.canvas_redo_stack WHERE board_id=")
    ) {
      expect(p).toEqual([board, origin.actorId, origin.tabId]);
      redo.length = 0;
      return answer();
    }
    if (sql.startsWith("UPDATE public.boards SET canvas_event_cursor=")) {
      expect(p).toEqual([board]);
      return answer([{ canvas_event_cursor: String(++state.cursor) }]);
    }
    if (sql.startsWith("INSERT INTO public.canvas_operation_receipts")) {
      const a = p as [
        string,
        string,
        string,
        string,
        string,
        number,
        Buffer,
        string,
        string,
        string[],
        unknown,
      ];
      expect(a.slice(1, 4)).toEqual([origin.actorId, origin.teamId, board]);
      expect(a[5]).toBe(2);
      expect(Buffer.isBuffer(a[6]) && a[6].length === 32).toBe(true);
      receipts.set(a[0], {
        actor_id: a[1],
        team_id: a[2],
        board_id: a[3],
        digest_version: a[5],
        keyed_digest: Buffer.from(a[6]),
        outcome: a[10],
      });
      return answer();
    }
    if (sql.startsWith("INSERT INTO public.canvas_history_actions")) {
      const a = p as [
        string,
        string,
        string,
        string,
        string,
        string,
        unknown,
        unknown,
        unknown,
        History["inverse_state"],
      ];
      expect(a.slice(2, 5)).toEqual([origin.actorId, origin.tabId, board]);
      histories.set(a[0], {
        inverse_state: a[9],
        dependency_heads: a[8],
        expires_at: new Date("2030-01-01"),
        server_time: new Date("2026-01-01"),
      });
      return answer();
    }
    if (sql.startsWith("INSERT INTO public.canvas_board_events")) {
      const a = p as [string, string, string, string];
      expect(a[0]).toBe(board);
      events.push(JSON.parse(a[3]));
      return answer();
    }
    if (sql.startsWith("UPDATE public.sessions SET idle_expires_at=")) {
      expect(p).toEqual([hash("session"), origin.actorId]);
      return answer(state.renewal ? [{}] : []);
    }
    if (
      sql.startsWith(
        "SELECT object_id,kind,revision,field_revisions FROM public.canvas_retained_group_ids",
      )
    ) {
      expect(p[0]).toBe(board);
      return answer(
        [...retained.values()].filter((r) => r.creation_id === p[1]),
      );
    }
    if (
      sql.startsWith(
        "DELETE FROM public.canvas_retained_group_ids WHERE board_id=",
      )
    ) {
      expect(p[0]).toBe(board);
      for (const [id, r] of retained)
        if (r.creation_id === p[1]) retained.delete(id);
      return answer();
    }
    if (
      sql.startsWith(
        "SELECT 1 FROM public.canvas_connectors WHERE board_id=$1 AND NOT(id=ANY",
      )
    ) {
      expect(p[0]).toBe(board);
      return answer();
    }
    if (
      sql.startsWith(
        "INSERT INTO public.canvas_text_leases(board_id,object_id,tab_id,connection_id,lease_id,token_digest",
      )
    ) {
      expect(p.slice(0, 4)).toEqual([
        board,
        target,
        origin.tabId,
        origin.connectionId,
      ]);
      expect(p[4]).toEqual(expect.any(String));
      expect(Buffer.isBuffer(p[5])).toBe(true);
      return answer();
    }
    if (
      sql.startsWith("DELETE FROM public.canvas_text_leases WHERE lease_id=")
    ) {
      expect(p[0]).toEqual(expect.any(String));
      return answer([{}]);
    }
    throw new Error(`PR5 unexpected SQL: ${sql}`);
  });
  const command = (
    action: Row,
    preconditions: Preconditions = [],
    extra: Row = {},
  ) => ({
    contract: "teams-v1",
    operationId: uid(100),
    boardId: board,
    tabProof: proof,
    expectedBoardRevision: "1",
    preconditions,
    action,
    ...extra,
  });
  const notify = vi.fn();
  const run = (input: unknown) =>
    executeTeamsBoardCommand({ query } as never, origin, input, notify);
  const lease = {
    leaseId: uid(70),
    token,
    connectionId: origin.connectionId,
    writerEpoch: "1",
  };
  return {
    origin,
    state,
    objects,
    heads,
    receipts,
    histories,
    retained,
    redo,
    events,
    seed,
    conditions,
    query,
    command,
    run,
    notify,
    lease,
  };
}
export function reportAssertions() {
  const { currentTestName, assertionCalls } = expect.getState();
  console.info(
    "PR5_ASSERTIONS " +
      JSON.stringify({ testId: currentTestName, assertions: assertionCalls }),
  );
}
export type Fixture = ReturnType<typeof fixture>;
export function historyId(
  result: Awaited<ReturnType<typeof executeTeamsBoardCommand>>,
) {
  expect(result.status).toBe("committed");
  if (!("historyActionId" in result) || !result.historyActionId)
    throw new Error("expected history action");
  return result.historyActionId;
}
export const sqls = (f: Fixture) =>
  f.query.mock.calls.map(([s]) => s.replace(/\s+/g, " ").trim());
export function expectCommitted(
  f: Fixture,
  result: Awaited<ReturnType<typeof executeTeamsBoardCommand>>,
  ids: string[],
) {
  expect(result).toMatchObject({
    status: "committed",
    operationId: uid(100),
    affectedIds: ids,
    eventCursor: "7",
  });
  if (!("committedRevisions" in result))
    throw new Error("expected committed result");
  expect(result.committedRevisions.map((r: Row) => r.id)).toEqual(ids);
  expect(sqls(f)[0]).toBe("BEGIN");
  expect(sqls(f).at(-1)).toBe("COMMIT");
  expect(sqls(f)).not.toContain("ROLLBACK");
  expect(f.notify).toHaveBeenCalledExactlyOnceWith(
    f.events[0]!.upserts,
    f.events[0]!.deletions,
  );
  expect(f.events[0]).toMatchObject({
    contract: "teams-v1",
    boardId: board,
    operationId: uid(100),
    eventCursor: "7",
  });
  const receiptIndex = sqls(f).findIndex((s) =>
    s.startsWith("INSERT INTO public.canvas_operation_receipts"),
  );
  const renewalIndex = sqls(f).findIndex((s) =>
    s.startsWith("UPDATE public.sessions"),
  );
  expect(receiptIndex).toBeGreaterThan(0);
  expect(renewalIndex).toBeGreaterThan(receiptIndex);
  expect(f.receipts.get(uid(100))!.outcome).toEqual(
    expect.objectContaining({ affectedIds: ids, eventCursor: "7" }),
  );
}
