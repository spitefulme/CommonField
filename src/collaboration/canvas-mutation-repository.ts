import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Client, PoolClient } from "pg";
import { readCanvasStickies } from "./canvas-sticky-state.js";

type Connection = Client | PoolClient;
type PositionWrite = Readonly<{
  stickyId: string;
  x: number;
  y: number;
  expectedRevision: string;
  expectedHead: string;
}>;

export type PositionGroupCommand = Readonly<{
  operationId: string;
  expectedBoardRevision: string;
  writes: readonly PositionWrite[];
}>;

export type PositionMutationAuthority<C extends Connection> = Readonly<{
  actorId: string;
  teamId: string;
  boardId: string;
  tabId: string;
  digestKey: Buffer;
  historyRetentionDays?: number;
  // Supplied by the trusted caller. It must check the original admission and
  // hold the necessary authority locks on this connection through commit.
  checkAuthority: (db: C) => Promise<{ boardRevision: string } | null>;
}>;

type Result =
  | { status: "committed" | "replayed"; eventCursor: string; boardRevision: string }
  | { status: "conflict" | "denied" };

type Receipt = {
  actor_id: string;
  team_id: string;
  board_id: string;
  operation_kind: string;
  digest_version: number;
  keyed_digest: Buffer;
  board_revision: string;
  event_cursor: string;
};

type PositionState = { id: string; x: number; y: number; revision: string; logical_head: string };
const digestVersion = 1;
const operationKind = "transform-selection";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const revisionPattern = /^(?:0|[1-9]\d{0,18})$/;

function validCoordinate(value: number) {
  return Math.abs(value) <= 1_000_000 && Number.isInteger(value * 4);
}

function validCommand(command: PositionGroupCommand) {
  return (
    uuidPattern.test(command.operationId) &&
    revisionPattern.test(command.expectedBoardRevision) &&
    command.writes.length > 0 &&
    new Set(command.writes.map(({ stickyId }) => stickyId)).size === command.writes.length &&
    command.writes.every((write) =>
      uuidPattern.test(write.stickyId) && uuidPattern.test(write.expectedHead) &&
      revisionPattern.test(write.expectedRevision) &&
      validCoordinate(write.x) && validCoordinate(write.y),
    )
  );
}

function binding(
  authority: Pick<PositionMutationAuthority<Connection>, "actorId" | "teamId" | "boardId" | "tabId" | "digestKey">,
  command: PositionGroupCommand,
  writes: readonly PositionWrite[],
) {
  return createHmac("sha256", authority.digestKey).update(JSON.stringify([
    digestVersion, operationKind, authority.actorId, authority.teamId,
    authority.boardId, authority.tabId, command.operationId,
    command.expectedBoardRevision,
    writes.map(({ stickyId, x, y, expectedRevision, expectedHead }) =>
      [stickyId, x, y, expectedRevision, expectedHead]),
  ])).digest();
}

function databaseCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined;
}

async function replayPositionReceipt<C extends Connection>(db: C, authority: PositionMutationAuthority<C>, prior: Receipt, digest: Buffer): Promise<Result> {
      if (!(await authority.checkAuthority(db)) ||
          prior.actor_id !== authority.actorId || prior.team_id !== authority.teamId ||
          prior.board_id !== authority.boardId)
        return { status: "denied" };
      if (prior.operation_kind !== operationKind || prior.digest_version !== digestVersion ||
          prior.keyed_digest.length !== digest.length || !timingSafeEqual(prior.keyed_digest, digest))
        return { status: "conflict" };
      return {
        status: "replayed", eventCursor: prior.event_cursor, boardRevision: prior.board_revision,
      };
}

function positionHeadsMatch(writes: readonly PositionWrite[], before: ReadonlyMap<string, PositionState>) {
  for (const write of writes) {
    const state = before.get(write.stickyId);
    if (state?.revision !== write.expectedRevision || state.logical_head !== write.expectedHead) return false;
  }
  return true;
}

async function settlePositionFailure(db: Connection, error: unknown, committing: boolean): Promise<Result> {
  try {
    await db.query("ROLLBACK");
  } catch (rollbackError) {
    throw new AggregateError([error, rollbackError], "canvas_transaction_settlement_unproved");
  }
  if (!committing && databaseCode(error) === "23514") return { status: "conflict" };
  throw error;
}

// Requires an exclusively checked-out connection with no open transaction.
// The caller owns connection disposal and must treat COMMIT errors as uncertain.
export async function commitPositionGroup<C extends Connection>(
  db: C,
  authority: PositionMutationAuthority<C>,
  command: PositionGroupCommand,
): Promise<Result> {
  if (!validCommand(command)) return { status: "conflict" };
  if (authority.digestKey.length < 32) throw new Error("canvas_digest_key_invalid");
  const retentionDays = authority.historyRetentionDays ?? 30;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 30)
    throw new Error("canvas_history_retention_invalid");

  const writes = command.writes.map((write) => ({ ...write }));
  writes.sort((a, b) => {
    if (a.stickyId < b.stickyId) return -1;
    return a.stickyId === b.stickyId ? 0 : 1;
  });
  const { operationId, expectedBoardRevision } = command;
  const digest = binding(authority, { operationId, expectedBoardRevision, writes }, writes);
  const scope = [authority.boardId, authority.teamId];
  const targets = writes.map(({ stickyId }) => stickyId);
  let committing = false;
  await db.query("BEGIN");
  async function finish(result: Result): Promise<Result> {
    await db.query("ROLLBACK");
    return result;
  }

  try {
    await db.query("SET LOCAL transaction_timeout = '2s'");
    await db.query("SET LOCAL lock_timeout = '1s'");
    const admitted = await authority.checkAuthority(db);
    if (!admitted) return await finish({ status: "denied" });

    // Serialize uses of an operation ID across boards. The board lock then
    // serializes current position writes and cursor allocation within a board.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `commonfield:canvas-operation:${operationId}`,
    ]);
    const board = await db.query("SELECT id FROM public.boards WHERE id=$1 AND team_id=$2 AND deleted_at IS NULL FOR UPDATE", scope);
    if (board.rowCount !== 1) return await finish({ status: "denied" });

    const prior = (await db.query<Receipt>(
      `SELECT actor_id,team_id,board_id,operation_kind,digest_version,keyed_digest,
              board_revision,event_cursor
       FROM public.canvas_operation_receipts WHERE operation_id=$1`, [operationId],
    )).rows[0];
    if (prior) {
      return await finish(await replayPositionReceipt(db, authority, prior, digest));
    }
    if (admitted.boardRevision !== expectedBoardRevision)
      return await finish({ status: "conflict" });

    const { rows: current } = await db.query<PositionState>(
      `SELECT s.id,s.x,s.y,h.revision,h.logical_head FROM public.stickies s
       JOIN public.canvas_field_heads h ON h.board_id=s.board_id AND h.target_id=s.id
         AND h.target_kind='sticky' AND h.field_group='position'
       WHERE s.board_id=$1 AND s.id=ANY($2::uuid[]) ORDER BY s.id FOR UPDATE OF s,h`,
      [authority.boardId, targets],
    );
    const before = new Map(current.map((state) => [state.id, state]));
    if (!positionHeadsMatch(writes, before)) return await finish({ status: "conflict" });

    const action = randomUUID();
    for (const write of writes) {
      await db.query(
        "UPDATE public.stickies SET x=$1,y=$2,version=version+1,updated_at=now() WHERE board_id=$3 AND id=$4",
        [write.x, write.y, authority.boardId, write.stickyId],
      );
      await db.query(
        `UPDATE public.canvas_field_heads SET revision=revision+1,logical_head=$1
         WHERE board_id=$2 AND target_kind='sticky' AND target_id=$3 AND field_group='position'`,
        [action, authority.boardId, write.stickyId],
      );
    }
    const cut = await db.query<{ canvas_event_cursor: string }>(
      `UPDATE public.boards SET canvas_event_cursor=canvas_event_cursor+1,
         canvas_snapshot_revision=canvas_snapshot_revision+1
       WHERE id=$1 RETURNING canvas_event_cursor`,
      [authority.boardId],
    );
    const eventCursor = cut.rows[0]!.canvas_event_cursor;
    await db.query(
      `INSERT INTO public.canvas_operation_receipts
         (operation_id,actor_id,team_id,board_id,operation_kind,digest_version,keyed_digest,board_revision,event_cursor,affected_ids)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [operationId, authority.actorId, authority.teamId, authority.boardId, operationKind,
        digestVersion, digest, expectedBoardRevision, eventCursor, targets],
    );
    const payload = JSON.stringify({
      contract: "teams-v1", boardId: authority.boardId, eventCursor, operationId,
      upserts: await readCanvasStickies(db, authority.boardId, targets), deletions: [],
    });
    await db.query(
      "INSERT INTO public.canvas_board_events(board_id,event_cursor,operation_id,payload) VALUES($1,$2,$3,$4)",
      [authority.boardId, eventCursor, operationId, Buffer.byteLength(payload) <= 256 * 1024 ? payload : null],
    );
    const fields = targets.map((id) => `sticky:${id}:position`);
    await db.query(
      `INSERT INTO public.canvas_history_actions
         (id,operation_id,actor_id,tab_id,board_id,affected_fields,predecessor_heads,
          action_heads,dependency_heads,inverse_state,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,'{}',$9,now()+make_interval(days => $10))`,
      [action, operationId, authority.actorId, authority.tabId, authority.boardId,
        JSON.stringify(fields),
        Object.fromEntries(targets.map((id, i) => [fields[i]!, before.get(id)!.logical_head])),
        Object.fromEntries(fields.map((field) => [field, action])),
        { positions: targets.map((id) => ({ id, x: before.get(id)!.x, y: before.get(id)!.y })) },
        retentionDays],
    );

    const currentAuthority = await authority.checkAuthority(db);
    if (!currentAuthority) return await finish({ status: "denied" });
    if (currentAuthority.boardRevision !== expectedBoardRevision)
      return await finish({ status: "conflict" });
    committing = true;
    await db.query("COMMIT");
    return { status: "committed", eventCursor, boardRevision: expectedBoardRevision };
  } catch (error) {
    return await settlePositionFailure(db, error, committing);
  }
}
