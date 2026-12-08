import type { Client, PoolClient } from "pg";
import type { ConnectorGeometry, ConnectorSceneOrder } from "../board-content/connector-geometry.js";
type Db = Client | PoolClient;
type Geometry = { id: string; x: number; y: number; width: number; height: number; text: string };
type EndpointKind = "sticky" | "text" | "free";
type Link = Omit<ConnectorGeometry, "boardId"> & { startKind: EndpointKind; endKind: EndpointKind;
  look: Record<string, unknown>; route: string; bends: { x: number; y: number }[]; zOrderKey: string; strictRoute?: true } & ConnectorSceneOrder;
export type CopyMember = (Geometry & ({ kind: "sticky"; colour: string } | { kind: "text" })) |
  (Link & { kind: "connector" });
export type CopyGroup = { head: string; members: CopyMember[]; originalHeads?: Record<string, Record<string, string>> };
export type RetainedVersion = {
  object_id: string; kind: CopyMember["kind"]; revision: string; field_revisions: Record<string, string>;
};
export function copyFields(kind: CopyMember["kind"]) {
  if (kind === "connector")
    return ["endpoints", "route", "bends", "width", "style", "startTip", "endTip", "lineJumps", "zOrderKey", "lifecycle"];
  return kind === "sticky" ? ["position", "size", "text", "colour", "lifecycle"] : ["position", "size", "text", "lifecycle"];
}

const surfaces = { sticky: "stickies", text: "canvas_text_objects", connector: "canvas_connectors" } as const;

export async function canvasIdentityTaken(db: Db, boardId: string, ids: readonly string[]) {
  const result = await db.query(
    `SELECT 1 FROM public.stickies WHERE id=ANY($2::uuid[]) AND board_id=$1
     UNION ALL SELECT 1 FROM public.canvas_text_objects WHERE id=ANY($2::uuid[]) AND board_id=$1
     UNION ALL SELECT 1 FROM public.canvas_connectors WHERE id=ANY($2::uuid[]) AND board_id=$1
     UNION ALL SELECT 1 FROM public.canvas_retained_group_ids WHERE object_id=ANY($2::uuid[])`, [boardId, ids],
  );
  return Boolean(result.rowCount);
}

export async function reservedForLegacySticky(db: Db, boardId: string, id: string) {
  const result = await db.query(
    `SELECT 1 FROM public.canvas_text_objects WHERE id=$2 AND board_id=$1
     UNION ALL SELECT 1 FROM public.canvas_connectors WHERE id=$2 AND board_id=$1
     UNION ALL SELECT 1 FROM public.canvas_retained_group_ids WHERE object_id=$2`, [boardId, id],
  );
  return Boolean(result.rowCount);
}

async function insertCopyMember(db: Db, boardId: string, item: CopyMember, version: string) {
    if (item.kind === "sticky") {
      await db.query(
        "INSERT INTO public.stickies(id,board_id,text,version,x,y,width_q,height_q,color) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [item.id, boardId, item.text, version, item.x, item.y, item.width * 4, item.height * 4, item.colour],
      );
    } else if (item.kind === "text") {
      await db.query("INSERT INTO public.canvas_text_objects(id,board_id,text,version,x,y,width_q) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [item.id, boardId, item.text, version, item.x, item.y, item.width * 4]);
    } else {
      const columns = (end: Link["start"], kind: EndpointKind) => end.kind === "free" ?
        [kind, null, null, end.point.x, end.point.y] : [kind, end.objectId, end.anchor, null, null];
      await db.query(
        `INSERT INTO public.canvas_connectors(id,board_id,start_kind,start_object_id,start_anchor,start_x,start_y,
          end_kind,end_object_id,end_anchor,end_x,end_y,appearance,route,bends,z_order_key,version,promoted_scene_rank)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [item.id, boardId, ...columns(item.start, item.startKind), ...columns(item.end, item.endKind),
          item.look, item.route, JSON.stringify(item.bends), item.zOrderKey, version, item.sceneRank && item.sceneRank !== "0" ? item.sceneRank : null],
      );
    }
}

async function insertCopyHeads(db: Db, boardId: string, group: CopyGroup, item: CopyMember, tombstone: RetainedVersion | undefined) {
    const original = group.originalHeads?.[item.id];
    for (const field of original ? Object.keys(original) : copyFields(item.kind)) {
      const prior = tombstone?.field_revisions[field];
      const revision = prior ? (BigInt(prior) + 1n).toString() : "1";
      await db.query(
        "INSERT INTO public.canvas_field_heads(board_id,target_kind,target_id,field_group,revision,logical_head) VALUES($1,$2,$3,$4,$5,$6)",
        [boardId, item.kind, item.id, field, revision, original?.[field] ?? group.head],
      );
    }
}

export async function insertGroupCopies(
  db: Db, boardId: string, group: CopyGroup, retained = new Map<string, RetainedVersion>(),
) {
  for (const item of group.members) {
    const tombstone = retained.get(item.id);
    const version = tombstone ? (BigInt(tombstone.revision) + 1n).toString() : "1";
    await insertCopyMember(db, boardId, item, version);
    await insertCopyHeads(db, boardId, group, item, tombstone);
  }
  if (retained.size) await db.query("DELETE FROM public.canvas_retained_group_ids WHERE board_id=$1 AND creation_id=$2",
    [boardId, group.head]);
}

export async function retainGroupCopy(
  db: Db, boardId: string, creation: string, item: CopyMember, fields: { field_group: string; revision: string }[],
) {
  const table = surfaces[item.kind];
  const { rows: [removed] } = await db.query<{ version: string }>(
    `DELETE FROM public.${table} WHERE board_id=$1 AND id=$2 RETURNING version`, [boardId, item.id],
  );
  if (!removed) throw new Error("duplicated_canvas_identity_lost");
  const revision = (BigInt(removed.version) + 1n).toString();
  await db.query(
    `INSERT INTO public.canvas_retained_group_ids(board_id,object_id,kind,revision,creation_id,field_revisions)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [boardId, item.id, item.kind, revision, creation,
      Object.fromEntries(fields.map(({ field_group, revision }) => [field_group, (BigInt(revision) + 1n).toString()]))],
  );
  return { id: item.id, boardId, kind: item.kind, revision };
}
