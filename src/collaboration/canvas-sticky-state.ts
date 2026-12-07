import type { Client, PoolClient } from "pg";

// Current sticky projection shared by the snapshot and the durable delta.
export async function readCanvasStickies(
  db: Client | PoolClient, boardId: string, ids: readonly string[] | null,
) {
  const { rows } = await db.query<{ object: Record<string, unknown> }>(
    `SELECT jsonb_build_object(
       'id',s.id,'boardId',s.board_id,'kind','sticky','text',s.text,'colour',s.color,
       'x',s.x,'y',s.y,'width',g.width,'height',g.height,'admission',g.admission,
       'version',s.version::text,
       'creationAspectRatio',jsonb_build_object(
         'a',s.width_q/gcd(s.width_q,s.height_q),'b',s.height_q/gcd(s.width_q,s.height_q)),
       'fields',COALESCE((SELECT jsonb_agg(jsonb_build_object(
           'id',s.id,'field',h.field_group,'revision',h.revision::text,'head',h.logical_head)
           ORDER BY h.field_group)
         FROM public.canvas_field_heads h
         WHERE h.board_id=s.board_id AND h.target_kind='sticky' AND h.target_id=s.id),'[]'::jsonb)
     ) AS object
     FROM public.stickies s JOIN public.canvas_sticky_geometry g ON g.id=s.id
     WHERE s.board_id=$1 AND ($2::uuid[] IS NULL OR s.id=ANY($2::uuid[]))
     ORDER BY s.id`, [boardId, ids],
  );
  return rows.map(({ object }) => object);
}
