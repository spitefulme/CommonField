import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import type { Pool } from "pg";
import { createApp } from "../../../src/server/app.js";

export const actor = "00000000-0000-4000-8000-000000000001";
export const team = "00000000-0000-4000-8000-000000000002";
export const board = "00000000-0000-4000-8000-000000000003";
export const objectId = "00000000-0000-4000-8000-000000000004";
export const tabId = "00000000-0000-4000-8000-000000000005";
export const operationId = "00000000-0000-4000-8000-000000000006";
export const connectionId = "00000000-0000-4000-8000-000000000007";
export const leaseId = "00000000-0000-4000-8000-000000000008";
export const proof = "p".repeat(43);
export const token = "t".repeat(43);
export const digest = (value: string) => createHash("sha256").update(value).digest();
export const headers = { origin: "https://route.example.test", cookie: "commonfield_session=session", "x-csrf-token": "csrf" };
export const origin = { actorId: actor, teamId: team, boardId: board, tabId,
  writerGeneration: "7", writerNonce: "writer", sessionDigest: digest("session"), isOriginCurrent: () => true };
export const leaseProof = { leaseId, token, connectionId, writerEpoch: "7" };
const answer = (rows: object[] = []) => ({ rows, rowCount: rows.length });
export function database() {
  const state = {
    generation: "7", nonce: "writer", session: true, membership: true, board: true, target: 1, renewal: true,
    cut: true, cursor: "0", snapshotRevision: "1", title: "Private board", owner: false, held: false, inverseRelease: true,
    tab: { continuity_digest: digest(proof), command_digest: digest(proof), connection_id: connectionId as string | null, writer_epoch: "7" },
    lease: null as null | { lease_id: string; tab_id: string; connection_id: string; token_digest: Buffer },
    receipt: null as null | { actor_id: string; board_id: string; team_id: string; outcome: Record<string, unknown> | null },
    text: [] as object[], connectors: [] as object[], stickies: [] as object[], retained: [] as object[], markers: [] as object[],
    events: [] as { event_cursor: string; payload: unknown }[],
    fail: "", afterQuery: (() => { /* Tests replace this observer to probe transaction race boundaries. */ }) as (sql: string) => void,
  };
  const unexpected: string[] = [];
  const releases: ReturnType<typeof vi.fn>[] = [];
  const mutations: { sql: string; values: unknown[] }[] = [];
  function connection() {
    let transaction = false;
    let writer = false;
    let session = false;
    let member = false;
    let locked = false;
    let pending: (() => void)[] = [];
    const query = async (sql: string, values: unknown[] = []) => {
      const q = sql.replace(/\s+/g, " ").trim();
      const scoped = (actual: unknown[], expected: unknown[]) => expect(actual).toEqual(expected);
      const authority = () => {
        if (!transaction || !writer || !session || !member || !locked) {
          unexpected.push("missing transaction authority: " + q);
          throw new Error("fixture missing transaction authority: " + q);
        }
      };
      let result;
      if (q === "BEGIN") { transaction = true; writer = session = member = locked = false; pending = []; result = answer(); }
      else if (q === "ROLLBACK") { transaction = false; pending = []; result = answer(); }
      else if (q === "COMMIT") { pending.forEach(apply => apply()); pending = []; transaction = false; result = answer(); }
      else if (["SET LOCAL transaction_timeout = '2s'", "SET LOCAL lock_timeout = '1s'"].includes(q)) {
        expect(transaction).toBe(true); result = answer();
      } else if (q === "SELECT pg_advisory_xact_lock_shared($1)") {
        expect(transaction).toBe(true); scoped(values, [741922]); result = answer();
      } else if (q === "SELECT generation,owner_nonce FROM writer_epoch WHERE singleton=true") {
        writer = state.generation === "7" && state.nonce === "writer"; result = answer([{ generation: state.generation, owner_nonce: state.nonce }]);
      } else if (q.startsWith("SELECT user_id,csrf_digest FROM sessions")) {
        expect(Buffer.isBuffer(values[0])).toBe(true);
        result = answer(state.session && (values[0] as Buffer).equals(digest("session")) ? [{ user_id: actor, csrf_digest: digest("csrf") }] : []);
      } else if (q.startsWith("SELECT 1 FROM public.sessions")) {
        expect(writer).toBe(true); scoped(values, [digest("session"), actor]);
        session = state.session; result = answer(session ? [{}] : []);
      } else if (q.startsWith("SELECT b.lifecycle_revision FROM public.memberships")) {
        expect(session).toBe(true); scoped(values, [board, team, actor]);
        member = state.membership; result = answer(member ? [{ lifecycle_revision: "1" }] : []);
      } else if (q.startsWith("SELECT 1 FROM public.board_lifecycle_receipts")) {
        scoped(values, [operationId]); result = answer();
      } else if (q.startsWith("SELECT b.team_id FROM public.boards b JOIN public.memberships")) {
        scoped(values, [board, actor]); result = answer(state.board && state.membership ? [{ team_id: team }] : []);
      } else if (q.startsWith("SELECT name,lifecycle_revision,canvas_snapshot_revision,canvas_event_cursor FROM public.boards") || q.startsWith("SELECT canvas_event_cursor FROM public.boards")) {
        expect(writer && session && member).toBe(true); scoped(values, [board, team]); locked = state.cut;
        result = answer(state.cut ? [{ name: state.title, lifecycle_revision: "1", canvas_snapshot_revision: state.snapshotRevision, canvas_event_cursor: state.cursor }] : []);
      } else if (q.startsWith("SELECT id FROM public.boards WHERE id=$1 FOR UPDATE")) {
        expect(writer).toBe(true); scoped(values, [board]); locked = true; result = answer([{ id: board }]);
      } else if (q.startsWith("SELECT continuity_digest,command_digest,connection_id,writer_epoch")) {
        authority(); scoped(values, [tabId, board, actor, digest("session")]); result = answer([state.tab]);
      } else if (q.startsWith("SELECT tab_id FROM public.canvas_tabs")) {
        scoped(values, [board, actor, digest("session"), digest(proof)]); result = answer([{ tab_id: tabId }]);
      } else if (q.startsWith("INSERT INTO public.canvas_tabs")) {
        authority(); expect(values.slice(1, 4)).toEqual([board, actor, digest("session")]); expect(values[4]).toBeInstanceOf(Buffer);
        mutations.push({ sql: q, values }); result = answer();
      } else if (q.startsWith("UPDATE public.canvas_tabs SET connection_id")) {
        authority(); expect(values[0]).toBe(tabId); expect(values[3]).toBe("7");
        mutations.push({ sql: q, values }); pending.push(() => { state.tab.connection_id = values[1] as string; state.tab.command_digest = Buffer.from(values[2] as Buffer); }); result = answer();
      } else if (q.startsWith("UPDATE public.sessions")) {
        authority(); scoped(values, [digest("session"), actor]); result = answer(state.renewal ? [{}] : []);
      } else if (q.startsWith("SELECT 1 FROM public.stickies WHERE board_id")) {
        authority(); scoped(values, [board, objectId]); result = { rows: [], rowCount: state.target };
      } else if (q.startsWith("SELECT lease_id,tab_id,connection_id,token_digest")) {
        authority(); scoped(values, [board, objectId]); result = answer(state.lease ? [state.lease] : []);
      } else if (q.startsWith("SELECT u.display_name FROM public.canvas_tabs")) {
        authority(); expect(values).toEqual([board, state.lease?.connection_id, state.lease?.tab_id, "7"]); result = answer(state.owner ? [{ display_name: "Authorized editor" }] : []);
      } else if (q.startsWith("SELECT token_digest FROM public.canvas_text_leases")) {
        scoped(values, [board, objectId, tabId, connectionId, leaseId]); result = answer(state.lease ? [{ token_digest: state.lease.token_digest }] : []);
      } else if (q.startsWith("SELECT 1 FROM public.canvas_text_leases l JOIN public.canvas_tabs")) {
        scoped(values, [board, objectId, 7n]); result = answer(state.held ? [{}] : []);
      } else if (q.startsWith("INSERT INTO public.canvas_text_leases")) {
        authority(); expect(values.slice(0, 4)).toEqual([board, objectId, tabId, state.tab.connection_id]);
        mutations.push({ sql: q, values }); pending.push(() => { state.lease = { lease_id: values[4] as string, tab_id: tabId, connection_id: values[3] as string, token_digest: values[5] as Buffer }; });
        result = answer([{ server_time: new Date(0), expires_at: new Date(30_000) }]);
      } else if (q.startsWith("DELETE FROM public.canvas_text_leases")) {
        if (!transaction || !writer || !locked) throw new Error("fixture missing cleanup authority");
        if (q.startsWith("DELETE FROM public.canvas_text_leases WHERE lease_id=$1")) {
          expect(values).toEqual([mutations.filter(item => item.sql.startsWith("INSERT INTO public.canvas_text_leases")).at(-1)?.values[4]]);
        } else if (q.includes("USING public.canvas_tabs")) scoped(values, [board, tabId, state.tab.connection_id, "7"]);
        else if (q.includes("object_id=$2")) scoped(values, [board, objectId]);
        else scoped(values, [board, tabId]);
        mutations.push({ sql: q, values }); pending.push(() => { state.lease = null; });
        result = q.includes("WHERE lease_id=$1") ? { rows: [], rowCount: state.inverseRelease ? 1 : 0 } : answer();
      } else if (q.startsWith("SELECT actor_id,board_id,team_id,outcome")) {
        authority(); scoped(values, [operationId]); result = answer(state.receipt ? [state.receipt] : []);
      } else if (q.startsWith("SELECT CASE WHEN c.appearance")) {
        authority(); scoped(values, [board, null]); result = answer(state.connectors.map(object => ({ object })));
      } else if (q.startsWith("SELECT t.id,t.text,t.x,t.y,t.width_q")) {
        authority(); scoped(values, [board, null]); result = answer(state.text);
      } else if (q.startsWith("SELECT object_id AS id,board_id AS")) {
        authority(); scoped(values, [board]); result = answer(state.retained);
      } else if (q.startsWith("SELECT DISTINCT ON (marker.id)")) {
        authority(); scoped(values, [board]); result = answer(state.markers);
      } else if (q.includes("FROM public.stickies s JOIN public.canvas_sticky_geometry")) {
        authority(); scoped(values, [board, null]); result = answer(state.stickies.map(object => ({ object })));
      } else if (q.startsWith("SELECT event_cursor,payload FROM public.canvas_board_events")) {
        authority(); expect(values[0]).toBe(board); result = answer(state.events);
      } else if (q.startsWith("SELECT t.actor_id,t.connection_id,u.display_name")) {
        authority(); expect(values.slice(0, 2)).toEqual([board, "7"]); result = answer();
      } else {
        unexpected.push(q); throw new Error("Unexpected SQL: " + q);
      }
      if (state.fail && q.includes(state.fail)) throw new Error("synthetic database failure: private-detail");
      state.afterQuery(q);
      return result;
    };
    const release = vi.fn(); releases.push(release);
    return { query: (sql: string, values?: unknown[]) => calls(sql, values, query), release };
  }
  const calls = vi.fn(async (sql: string, values: unknown[] | undefined, execute: (sql: string, values?: unknown[]) => Promise<ReturnType<typeof answer>>) => execute(sql, values));
  const direct = connection();
  const connect = vi.fn(async () => connection());
  const pool = { query: direct.query, connect } as unknown as Pool;
  return { state, pool, direct, connect, calls, mutations, releases, unexpected,
    clean: () => expect(unexpected).toEqual([]),
    sql: () => calls.mock.calls.map(([sql]) => sql.replace(/\s+/g, " ").trim()),
  };
}
export function appFixture(options: Parameters<typeof createApp>[1] = {}) {
  const db = database();
  const app = createApp(db.pool, { publicOrigin: headers.origin, writerGeneration: () => 7n,
    writerNonce: () => "writer", isWriterReady: () => true, receiptDigestKey: Buffer.alloc(32, 1), ...options });
  return { app, db };
}
