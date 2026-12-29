import { createHmac, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { fitsTextLayoutV1, type createTextLayoutV1 } from "../board-content/text-layout-v1.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const revision = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const title = z.string().max(4096).transform(value => value.trim().normalize("NFC"))
  .refine(value => !/[\p{Cc}\p{Cs}]/u.test(value) && [...value].length >= 1 && [...value].length <= 100);
const base = { operationId: uuid, boardId: uuid };
export const lifecycleCommand = z.discriminatedUnion("action", [
  z.strictObject({ ...base, action: z.literal("create"), title }),
  z.strictObject({ ...base, action: z.literal("rename"), title, expectedRevision: revision }),
  z.strictObject({ ...base, action: z.literal("delete"), expectedRevision: revision, confirmedBoardId: uuid }),
  z.strictObject({ ...base, action: z.literal("restore"), expectedRevision: revision, confirmedBoardId: uuid }),
]);

type Command = z.infer<typeof lifecycleCommand>;
type Action = Command["action"];
export type TeamRole = "administrator" | "member";
type Board = { id: string; team_id: string; name: string; lifecycle_revision: string; deleted_at: Date | null;
  purged_at: Date | null; retained: boolean };
type Receipt = { operation_id: string; board_id: string; team_id: string; actor_id: string;
  action: Action; request_digest: Buffer; committed_revision: string };
const missing = { status: 404, code: "board_not_found" } as const;
const conflict = { status: 409, code: "operation_conflict" } as const;
const unavailable = { status: 410, code: "restore_unavailable" } as const;
const adminAction = (action: Action) => action === "delete" || action === "restore";
const project = (row: Receipt, replay: boolean) => ({ operationId: row.operation_id,
  boardId: row.board_id, action: row.action, committedLifecycleRevision: row.committed_revision,
  outcomeCode: "applied" as const, status: replay ? "already-committed" as const : "committed" as const });

export async function lockBoardRole(db: PoolClient, teamId: string, actorId: string) {
  const { rows: [row] } = await db.query<{ role: TeamRole }>(
    "SELECT role FROM public.memberships WHERE team_id=$1 AND user_id=$2 AND status='active' FOR SHARE", [teamId, actorId]);
  return row?.role;
}

export async function boardTeam(db: PoolClient, boardId: string) {
  const { rows: [row] } = await db.query<{ team_id: string }>("SELECT team_id FROM public.boards WHERE id=$1", [boardId]);
  return row?.team_id;
}

type PreviewItem = { id: string; kind: "sticky" | "text"; x: number; y: number; width: number; height: number;
  color: string | null; text: string };
type PreviewConnector = { start: { objectId: string }; end: { objectId: string } };

export async function listBoards(db: PoolClient, teamId: string, includeDeleted: boolean,
  layout: ReturnType<typeof createTextLayoutV1> | undefined) {
  // Freeze the roster before reading content; a later create does not belong
  // to this cut. Lock lifecycle rows in stable identity order.
  const cut = await db.query<{ id: string }>(`SELECT id FROM public.boards WHERE team_id=$1 AND purged_at IS NULL
    AND (deleted_at IS NULL OR ($2 AND restore_until>clock_timestamp())) ORDER BY id FOR SHARE`, [teamId, includeDeleted]);
  // Miniature comes from the current board cut only, never a sample or a
  // deleted board's retained content. Bound object count and text per card.
  const { rows } = await db.query<Board & { preview: PreviewItem[] | null; connectors: PreviewConnector[] | null }>(`
    SELECT b.id,b.team_id,b.name,b.lifecycle_revision,b.deleted_at,p.preview,p.connectors
    FROM public.boards b LEFT JOIN LATERAL (
      WITH items AS MATERIALIZED (
        SELECT id,'sticky' AS kind,x,y,width_q / 4.0 AS width,height_q / 4.0 AS height,color,left(text,96) AS text
          FROM public.stickies WHERE board_id=b.id AND b.deleted_at IS NULL
        UNION ALL
        SELECT id,'text',x,y,width_q / 4.0,24,NULL,text
          FROM public.canvas_text_objects WHERE board_id=b.id AND b.deleted_at IS NULL AND is_live
        ORDER BY y,x,id,kind LIMIT 24
      )
      SELECT (SELECT jsonb_agg(i ORDER BY i.y,i.x,i.id,i.kind) FROM items i) AS preview,
        (SELECT jsonb_agg(link.object ORDER BY link.z_order_key,link.id) FROM (
          SELECT c.id,c.z_order_key,jsonb_build_object('id',c.id,'route',c.route,'bends',c.bends,'width',c.appearance->'width',
            'start',jsonb_build_object('kind','attached','objectId',c.start_object_id,'anchor',c.start_anchor),
            'end',jsonb_build_object('kind','attached','objectId',c.end_object_id,'anchor',c.end_anchor)) AS object
          FROM public.canvas_connectors c
          JOIN items s ON (s.id,s.kind)=(c.start_object_id,c.start_kind)
          JOIN items e ON (e.id,e.kind)=(c.end_object_id,c.end_kind)
          WHERE c.board_id=b.id AND c.appearance IS NOT NULL
          ORDER BY c.z_order_key,c.id LIMIT 24
        ) link) AS connectors
    ) p ON b.deleted_at IS NULL
    WHERE b.team_id=$1 AND b.purged_at IS NULL
      AND (b.deleted_at IS NULL OR ($2 AND b.restore_until>clock_timestamp()))
      AND b.id=ANY($3::uuid[])
    ORDER BY b.created_at,b.id`, [teamId, includeDeleted, cut.rows.map(row => row.id)]);
  return rows.map(row => {
    const geometry = new Set<string>();
    const preview = row.preview?.map(({ kind, ...item }) => {
      if (kind === "sticky") { geometry.add(item.id); return item; }
      const shaped = layout?.(item.text, item.width);
      const usable = shaped && fitsTextLayoutV1(item, shaped);
      if (usable) geometry.add(item.id);
      return { ...item, height: usable ? shaped.height : item.height, text: [...item.text].slice(0, 96).join("") };
    });
    const links = row.connectors?.filter(link => geometry.has(link.start.objectId) && geometry.has(link.end.objectId));
    return { boardId: row.id, teamId: row.team_id, title: row.name,
      lifecycleRevision: row.lifecycle_revision, lifecycle: row.deleted_at ? "deleted" as const : "live" as const,
      ...(preview ? { preview } : {}), ...(links?.length ? { previewConnectors: links } : {}) };
  });
}

async function lockBoard(db: PoolClient, boardId: string, teamId: string, write = false) {
  const { rows: [row] } = await db.query<Board>(`SELECT id,team_id,name,lifecycle_revision,deleted_at,purged_at,
    restore_until>clock_timestamp() AS retained FROM public.boards WHERE id=$1 AND team_id=$2 FOR ${write ? "UPDATE" : "SHARE"}`, [boardId, teamId]);
  return row;
}

async function loadReceipt(db: PoolClient, id: string) {
  const { rows: [row] } = await db.query<Receipt>(`SELECT operation_id,board_id,team_id,actor_id,action,request_digest,committed_revision
    FROM public.board_lifecycle_receipts WHERE operation_id=$1`, [id]);
  return row;
}

export async function readLifecycleOutcome(db: PoolClient, actorId: string, boardId: string, operationId: string) {
  const row = await loadReceipt(db, operationId);
  if (!row) return null; // Use the ordinary object receipt path; it never admits a deleted target.
  if (row.board_id !== boardId || row.actor_id !== actorId) return missing;
  const role = await lockBoardRole(db, row.team_id, actorId);
  if (!role || (adminAction(row.action) && role !== "administrator")) return missing;
  const board = await lockBoard(db, boardId, row.team_id);
  if (!board || board.purged_at || (board.deleted_at && (!board.retained || role !== "administrator"))) return missing;
  return { operationId, state: "committed" as const, receiptKind: "board-lifecycle" as const, outcome: project(row, true) };
}

type LifecycleScope = { actorId: string; teamId: string; role: TeamRole };

function rejectLifecycleCommand(command: Command, role: TeamRole) {
  if (adminAction(command.action) && role !== "administrator") return missing;
  if ("confirmedBoardId" in command && command.confirmedBoardId !== command.boardId)
    return { status: 422, code: "invalid_lifecycle" } as const;
  return undefined;
}

function lifecycleDigest(command: Command, scope: LifecycleScope, key: Buffer) {
  return createHmac("sha256", key).update(JSON.stringify(["board-lifecycle/v1", scope.actorId, scope.teamId,
    command.action, command.operationId, command.boardId, "expectedRevision" in command ? command.expectedRevision : null,
    "title" in command ? command.title : null, "confirmedBoardId" in command ? command.confirmedBoardId : null])).digest();
}

function replayLifecycleReceipt(board: Board | undefined, receipt: Receipt, command: Command, scope: LifecycleScope, digest: Buffer) {
  const { actorId, teamId, role } = scope;
  if (!board || board.purged_at || (board.deleted_at && (!board.retained || role !== "administrator")) ||
      receipt.actor_id !== actorId || receipt.team_id !== teamId || receipt.board_id !== command.boardId ||
      (adminAction(receipt.action) && role !== "administrator")) return missing;
  return timingSafeEqual(receipt.request_digest, digest) ? { outcome: project(receipt, true), fence: false } : conflict;
}

type Update = Exclude<Command, { action: "create" }>;
function rejectLifecycleUpdate(board: Board | undefined, command: Update, role: TeamRole) {
  if (!board || board.purged_at) return missing;
  if (command.action === "restore" && board.deleted_at && !board.retained) return unavailable;
  if (board.deleted_at && (role !== "administrator" || command.action === "rename")) return missing;
  if (board.lifecycle_revision !== command.expectedRevision || (!!board.deleted_at !== (command.action === "restore"))) return conflict;
  return undefined;
}

function updateLifecycleBoard(db: PoolClient, command: Update, retentionDays: number) {
  const { action, boardId } = command;
  if (action === "rename") return db.query<{ lifecycle_revision: string }>(
    "UPDATE public.boards SET name=$2,lifecycle_revision=lifecycle_revision+1 WHERE id=$1 RETURNING lifecycle_revision", [boardId, command.title]);
  if (action === "delete") return db.query<{ lifecycle_revision: string }>(`WITH cut AS (SELECT clock_timestamp() AS at)
    UPDATE public.boards SET deleted_at=cut.at,restore_until=cut.at+($2::int * interval '24 hours'),lifecycle_revision=lifecycle_revision+1
    FROM cut WHERE id=$1 RETURNING lifecycle_revision`, [boardId, retentionDays]);
  return db.query<{ lifecycle_revision: string }>(`UPDATE public.boards SET deleted_at=NULL,restore_until=NULL,lifecycle_revision=lifecycle_revision+1
    WHERE id=$1 AND restore_until>clock_timestamp() RETURNING lifecycle_revision`, [boardId]);
}

// Caller holds current session/member authority. The operation lock is shared
// by retries even before a create has a board row. The board lock orders every
// other lifecycle transition with content edits and subscription delivery.
export async function executeLifecycle(db: PoolClient, command: Command,
  scope: LifecycleScope, key: Buffer, retentionDays: number) {
  const { action, operationId, boardId } = command;
  const { actorId, teamId, role } = scope;
  const denied = rejectLifecycleCommand(command, role);
  if (denied) return denied;
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('commonfield:board-lifecycle:' || $1,0))", [operationId]);
  const board = await lockBoard(db, boardId, teamId, true);
  const digest = lifecycleDigest(command, scope, key);
  const receipt = await loadReceipt(db, operationId);
  if (receipt) return replayLifecycleReceipt(board, receipt, command, scope, digest);
  let committedRevision: string;
  if (action === "create") {
    if (board) return conflict;
    const created = await db.query(`INSERT INTO public.boards(id,team_id,name,lifecycle_revision)
      VALUES ($1,$2,$3,1) ON CONFLICT(id) DO NOTHING`, [boardId, teamId, command.title]);
    if (!created.rowCount) return missing;
    committedRevision = "1";
  } else {
    const refusal = rejectLifecycleUpdate(board, command, role);
    if (refusal) return refusal;
    const update = await updateLifecycleBoard(db, command, retentionDays);
    if (!update.rows[0]) return unavailable;
    committedRevision = update.rows[0].lifecycle_revision;
    if (adminAction(action)) {
      // FK cascade retires text leases and continuity/command proofs together.
      await db.query("DELETE FROM public.canvas_tabs WHERE board_id=$1", [boardId]);
    }
  }
  await db.query(`INSERT INTO public.board_lifecycle_receipts(operation_id,actor_id,team_id,board_id,action,request_digest,committed_revision)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [operationId, actorId, teamId, boardId, action, digest, committedRevision]);
  return { outcome: project({ operation_id: operationId, actor_id: actorId, team_id: teamId,
    board_id: boardId, action, request_digest: digest, committed_revision: committedRevision }, false), fence: action === "delete" };
}
