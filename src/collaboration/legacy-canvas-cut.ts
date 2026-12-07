import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { readCanvasStickies } from "./canvas-sticky-state.js";

export async function lockLegacyCanvasWrite(db: PoolClient, boardId: string, operationId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`commonfield:canvas-operation:${operationId}`]);
  const result = await db.query("SELECT id FROM public.boards WHERE id=$1 FOR UPDATE", [boardId]);
  if (result.rowCount !== 1) throw new Error("legacy_canvas_scope_lost");
}

export async function publishLegacyCanvasWrite(
  db: PoolClient, boardId: string, operationId: string, target: string, fields: readonly string[],
) {
  const head = randomUUID();
  await db.query(
    `INSERT INTO public.canvas_field_heads(board_id,target_kind,target_id,field_group,revision,logical_head)
     SELECT $1,'sticky',$2,unnest($3::text[]),1,$4
     ON CONFLICT(board_id,target_kind,target_id,field_group) DO UPDATE
     SET revision=canvas_field_heads.revision+1,logical_head=EXCLUDED.logical_head`,
    [boardId, target, fields, head],
  );
  const { rows: [cut] } = await db.query<{ canvas_event_cursor: string }>(
    `UPDATE public.boards SET canvas_event_cursor=canvas_event_cursor+1,canvas_snapshot_revision=canvas_snapshot_revision+1
     WHERE id=$1 RETURNING canvas_event_cursor`, [boardId],
  );
  if (!cut) throw new Error("legacy_canvas_scope_lost");
  const upserts = await readCanvasStickies(db, boardId, [target]);
  if (upserts.length !== 1) throw new Error("legacy_canvas_event_unavailable");
  const event = JSON.stringify({ contract: "teams-v1", boardId, operationId,
    eventCursor: cut.canvas_event_cursor, upserts, deletions: [] });
  await db.query("INSERT INTO public.canvas_board_events(board_id,event_cursor,operation_id,payload) VALUES($1,$2,NULL,$3)",
    [boardId, cut.canvas_event_cursor, Buffer.byteLength(event) <= 256 * 1024 ? event : null]);
}

export const createdStickyFields = ["position", "text", "colour", "size", "lifecycle"];
