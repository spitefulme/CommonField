import type { Client, PoolClient } from "pg";
import { readCanvasStickies } from "../collaboration/canvas-sticky-state.js";
import { checkTeamsOrigin, type TeamsBoardOrigin, type TeamsOriginDenial } from "./teams-position-authority.js";
import { fitsTextLayoutV1, textLayoutVersion, type createTextLayoutV1 } from "../board-content/text-layout-v1.js";
import { snapshotSchema } from "../collaboration/teams-protocol.js";

type Connection = Client | PoolClient;
type Cut = { name: string; lifecycle_revision: string; canvas_snapshot_revision: string; canvas_event_cursor: string };

export async function readCanvasConnectors(db: Connection, boardId: string, ids: readonly string[] | null = null) {
  const { rows } = await db.query<{ object: Record<string, unknown> | null }>(
    `SELECT CASE WHEN c.appearance IS NULL THEN NULL ELSE c.appearance || jsonb_build_object(
       'id',c.id,'boardId',c.board_id,'version',c.version::text,'route',c.route,'bends',c.bends,'zOrderKey',c.z_order_key::text,
       'sceneRank',COALESCE(c.promoted_scene_rank,0)::text,
       'start', CASE WHEN c.start_kind='free' THEN jsonb_build_object('kind','free','point',jsonb_build_object('x',c.start_x,'y',c.start_y))
          ELSE jsonb_build_object('kind','attached','objectId',c.start_object_id,'anchor',c.start_anchor) END,
       'end', CASE WHEN c.end_kind='free' THEN jsonb_build_object('kind','free','point',jsonb_build_object('x',c.end_x,'y',c.end_y))
          ELSE jsonb_build_object('kind','attached','objectId',c.end_object_id,'anchor',c.end_anchor) END,
       'fields',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',c.id,'field',h.field_group,
             'revision',h.revision::text,'head',h.logical_head) ORDER BY h.field_group)
          FROM public.canvas_field_heads h WHERE h.board_id=c.board_id AND h.target_kind='connector' AND h.target_id=c.id),'[]'::jsonb)
      ) END AS object FROM public.canvas_connectors c WHERE c.board_id=$1 AND ($2::uuid[] IS NULL OR c.id=ANY($2))
      ORDER BY c.z_order_key,c.id`, [boardId, ids],
  );
  return rows.map(({ object }) => object);
}

async function withBoardCut<T>(
  db: Connection, origin: TeamsBoardOrigin, read: (cut: Cut) => Promise<T>,
  onDenial?: (reason: TeamsOriginDenial) => void,
  handoff?: (result: T) => void,
) {
  const admitted = async () => {
    const result = await checkTeamsOrigin(db, origin);
    if (!("denied" in result)) return true;
    onDenial?.(result.denied);
    return false;
  };
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL transaction_timeout = '2s'");
    await db.query("SET LOCAL lock_timeout = '1s'");
    if (!await admitted()) return null;
    const { rows: [cut] } = await db.query<Cut>(
      `SELECT name,lifecycle_revision,canvas_snapshot_revision,canvas_event_cursor
       FROM public.boards WHERE id=$1 AND team_id=$2 FOR SHARE`,
      [origin.boardId, origin.teamId],
    );
    if (!cut) return null;
    const result = await read(cut);
    if (!await admitted()) return null;
    handoff?.(result);
    return result;
  } finally {
    await db.query("ROLLBACK");
  }
}

// The legacy projection needs only an ordered cursor notification. The
// recipient joins a snapshot at or above it rather than applying sparse deltas.
export function notifyAuthorizedBoardCut(
  db: Connection, origin: TeamsBoardOrigin, notify: (cursor: string) => void,
  onDenial: (reason: TeamsOriginDenial) => void,
) {
  return withBoardCut(db, origin, async (cut) => cut.canvas_event_cursor, onDenial, notify);
}

// Identifiers in the bounded durable deletion stream are content-free.
// A deletion remains positive evidence when its projection row is absent;
// callers still rule out a currently live incarnation under the same lock.
export async function readRecentDeletionMarkers(db: Connection, boardId: string) {
  const { rows } = await db.query<{ id: string; boardId: string; kind: string; revision: string }>(`
    SELECT DISTINCT ON (marker.id) marker.id,$1::uuid AS "boardId",marker.kind,marker.revision
    FROM (SELECT event_cursor,payload FROM public.canvas_board_events
          WHERE board_id=$1 ORDER BY event_cursor DESC LIMIT 128) AS event
    CROSS JOIN LATERAL jsonb_to_recordset(event.payload->'deletions') AS marker(id uuid,kind text,revision text)
    WHERE marker.kind IN ('sticky','text','connector')
      AND NOT EXISTS (SELECT 1 FROM public.stickies WHERE board_id=$1 AND id=marker.id)
      AND NOT EXISTS (SELECT 1 FROM public.canvas_text_objects WHERE board_id=$1 AND id=marker.id AND is_live)
      AND NOT EXISTS (SELECT 1 FROM public.canvas_connectors WHERE board_id=$1 AND id=marker.id)
    ORDER BY marker.id,event.event_cursor DESC`, [boardId]);
  return rows;
}

export function readAuthorizedTeamsSnapshot(
  db: Connection, origin: TeamsBoardOrigin, layout?: ReturnType<typeof createTextLayoutV1>,
  onDenial?: (reason: TeamsOriginDenial) => void,
) {
  return withBoardCut(db, origin, async (cut) => {
    const connectors = await readCanvasConnectors(db, origin.boardId);
    if (connectors.some((connector) => connector === null)) return null;
    const text = await readCanvasText(db, origin.boardId, layout);
    if (!text) return null;
    const retained = await db.query(
      "SELECT object_id AS id,board_id AS \"boardId\",kind,revision FROM public.canvas_retained_group_ids WHERE board_id=$1 ORDER BY object_id",
      [origin.boardId],
    );
    const deleted = new Map([...text.deleted, ...retained.rows].map((item) => [item.id, item]));
    for (const marker of await readRecentDeletionMarkers(db, origin.boardId)) {
      if (!deleted.has(marker.id)) deleted.set(marker.id, marker);
    }
    const snapshot = snapshotSchema.safeParse({
      contract: "teams-v1", board: {
        boardId: origin.boardId, teamId: origin.teamId, title: cut.name, lifecycle: "live",
        lifecycleRevision: cut.lifecycle_revision,
      },
      ...(layout ? { textLayoutVersion } : {}),
      snapshotRevision: cut.canvas_snapshot_revision, eventCursor: cut.canvas_event_cursor,
      objects: [...await readCanvasStickies(db, origin.boardId, null), ...text.objects]
        .map((object) => ({ ...object, sceneRank: object.kind === "sticky" ? "1" : "2" })), connectors,
      deleted: [...deleted.values()],
    });
    return snapshot.success ? snapshot.data : null;
  }, onDenial);
}

export async function readCanvasText(
  db: Connection, boardId: string, layout?: ReturnType<typeof createTextLayoutV1>, ids: readonly string[] | null = null,
) {
    const { rows: text } = await db.query<{
      id: string; text: string; x: number; y: number; width_q: number; version: string; is_live: boolean; fields: unknown;
    }>(
      `SELECT t.id,t.text,t.x,t.y,t.width_q,t.version,t.is_live,
         COALESCE((SELECT jsonb_agg(jsonb_build_object(
           'id',t.id,'field',h.field_group,'revision',h.revision::text,'head',h.logical_head) ORDER BY h.field_group)
           FROM public.canvas_field_heads h WHERE h.board_id=t.board_id AND h.target_kind='text' AND h.target_id=t.id),
           '[]'::jsonb) AS fields
       FROM public.canvas_text_objects t WHERE t.board_id=$1 AND ($2::uuid[] IS NULL OR t.id=ANY($2)) ORDER BY t.id`,
      [boardId, ids],
    );
    if (text.length && !layout) return null;
    const objects = [];
    const deleted = [];
    for (const row of text) {
      if (!row.is_live) {
        deleted.push({ id: row.id, boardId, kind: "text", revision: row.version,
          ...(Array.isArray(row.fields) && row.fields.length === 4 ? { fields: row.fields } : {}) });
        continue;
      }
      const shaped = layout?.(row.text, row.width_q / 4);
      if (!shaped || !fitsTextLayoutV1(row, shaped)) return null;
      objects.push({ id: row.id, boardId, kind: "text" as const, text: row.text,
        x: row.x, y: row.y, width: shaped.width, height: shaped.height,
        canonicalLines: shaped.lines.map(({ start, end }) => [start, end]), version: row.version, fields: row.fields });
    }
    return { objects, deleted };
}

export function readAuthorizedBoardEvents(db: Connection, origin: TeamsBoardOrigin, afterCursor: string) {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(afterCursor)) return Promise.resolve(null);
  return withBoardCut(db, origin, (cut) => readEventRange(db, origin.boardId, afterCursor, cut.canvas_event_cursor));
}

export function readAuthorizedTeamsReceipt(
  db: Connection, origin: TeamsBoardOrigin, operationId: string,
  onDenial?: (reason: TeamsOriginDenial) => void,
) {
  return withBoardCut(db, origin, async () => {
    const { rows: [receipt] } = await db.query<{
      actor_id: string; board_id: string; team_id: string; outcome: Record<string, unknown> | null;
    }>(
      "SELECT actor_id,board_id,team_id,outcome FROM public.canvas_operation_receipts WHERE operation_id=$1", [operationId],
    );
    if (!receipt) return { operationId, state: "not-recorded" };
    if (receipt.actor_id !== origin.actorId || receipt.board_id !== origin.boardId ||
        receipt.team_id !== origin.teamId || !receipt.outcome) return null;
    return { operationId, state: "committed", receiptKind: "object-command",
      outcome: { ...receipt.outcome, status: "committed" } };
  }, onDenial);
}

// Callers hold the board cut and must authorize any subsequent handoff.
export async function readEventRange(db: Connection, boardId: string, afterCursor: string, throughCursor: string) {
    const start = BigInt(afterCursor);
    const end = BigInt(throughCursor);
    const gap = { status: "gap", eventCursor: throughCursor } as const;
    if (start > end || end - start > 128n) return gap;
    const { rows } = await db.query<{ event_cursor: string; payload: unknown }>(
      `SELECT event_cursor,payload FROM public.canvas_board_events
       WHERE board_id=$1 AND event_cursor>$2 AND event_cursor<=$3 ORDER BY event_cursor`,
      [boardId, afterCursor, throughCursor],
    );
    if (BigInt(rows.length) !== end - start ||
        rows.some((row, index) => row.payload === null || BigInt(row.event_cursor) !== start + BigInt(index + 1)))
      return gap;
    return { status: "events", eventCursor: throughCursor, events: rows.map(({ payload }) => payload) } as const;
}
