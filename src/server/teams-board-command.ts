import { connectorOrderKey } from "../collaboration/teams-protocol.js";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Client, PoolClient } from "pg";
import { z } from "zod";
import { connectorEndpointGeometryGroups, selectionGeometryInputGroups, planConnectorAttachment, projectConnector, projectConnectorRoute, projectSelectionMove, type RoutedConnector, type ConnectorObject } from "../board-content/connector-geometry.js";
import { fitsTextLayoutV1, projectMixedResizeV1, type createTextLayoutV1 } from "../board-content/text-layout-v1.js";
import { projectLegacyStickyGeometry } from "../board-content/sticky-geometry.js";
import { validateStickyText } from "../board-content/sticky-text.js";
import { translateSelection } from "../board-content/selection-geometry.js";
import { readCanvasStickies } from "../collaboration/canvas-sticky-state.js";
import { canvasIdentityTaken, copyFields, insertGroupCopies, retainGroupCopy,
  type CopyGroup, type CopyMember, type RetainedVersion } from "../collaboration/canvas-group-copies.js";
import { planUndo } from "../collaboration/undo-plan.js";
import { readCanvasConnectors, readCanvasText, readRecentDeletionMarkers } from "./teams-board-state.js";
import { admitTeamsOrigin, renewTeamsOriginActivity, type TeamsOrigin } from "./teams-position-authority.js";
import { beginInverseTextLease, hasTeamsConnection, hasTeamsTextLease, teamsTextLeaseHeld } from "./teams-tab-lease.js";

type Db = Client | PoolClient;
// Callers can omit layout support or explicitly pass an unavailable layout.
type CommandTextLayout = ReturnType<typeof createTextLayoutV1> | undefined;
export type CommandOrigin = TeamsOrigin & { connectionId: string; textLayout?: CommandTextLayout };
const id = z.uuid();
const revision = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const quarter = (bound: number) => z.number().min(-bound).max(bound).multipleOf(0.25);
const stickyColour = z.enum(["yellow", "pink", "blue", "green", "orange", "purple"]);
const point = z.strictObject({ x: quarter(1_000_000), y: quarter(1_000_000) });
const anchor = z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
const attached = z.strictObject({ kind: z.literal("attached"), objectId: id, anchor });
const endpoint = z.discriminatedUnion("kind", [attached, z.strictObject({ kind: z.literal("free"), point })]);
const endpoints = z.strictObject({ start: endpoint, end: endpoint });
const routing = z.enum(["straight", "elbow"]);
const bendsSchema = z.array(point).max(8);
const tip = z.enum(["none", "open-arrow", "filled-triangle", "circle"]);
const style = z.enum(["solid", "dashed", "dotted"]);
const appearance = z.strictObject({
  width: z.union([z.literal(1.5), z.literal(3), z.literal(6)]), style, startTip: tip, endTip: tip, lineJumps: z.boolean(),
});
const connectorInput = appearance.extend({
  id, start: attached, end: attached, route: z.enum(["straight", "elbow"]), bends: z.array(point).max(8),
  zOrderKey: connectorOrderKey,
});
const precondition = z.strictObject({ id, field: z.string().min(1).max(32), revision, head: id });
const leaseProof = z.strictObject({ leaseId: id, token: z.string().min(1).max(128), connectionId: id, writerEpoch: revision });
export const teamsCommand = z.strictObject({
  contract: z.literal("teams-v1"), operationId: id, boardId: id, tabProof: z.string().min(1).max(128),
  expectedBoardRevision: revision, preconditions: z.array(precondition).max(500),
  leases: z.array(leaseProof).max(1).optional(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("create-connector"), connector: connectorInput }),
    z.strictObject({ kind: z.literal("reorder-connector"), id, zOrderKey: connectorOrderKey }),
    z.strictObject({ kind: z.literal("edit-connector"), id,
      change: z.discriminatedUnion("field", [
        appearance.partial().extend({ field: z.literal("appearance") }),
        endpoints.extend({ field: z.literal("endpoints"), bends: bendsSchema.optional() }),
        z.strictObject({ field: z.literal("route"), route: routing, bends: bendsSchema }),
      ]) }),
    z.strictObject({ kind: z.literal("transform-selection"), ids: z.array(id).min(1).max(100),
      transform: z.discriminatedUnion("type", [
        z.strictObject({ type: z.literal("translate"), dx: quarter(2_000_000), dy: quarter(2_000_000) }),
        z.strictObject({ type: z.literal("resize"), anchor: point, scale: z.number().positive() }),
      ]) }),
    z.strictObject({ kind: z.literal("undo"), historyActionId: id }),
    z.strictObject({ kind: z.literal("redo"), historyActionId: id }),
    z.strictObject({ kind: z.literal("replace-text"), id, text: z.string().max(4000) }),
    z.strictObject({ kind: z.literal("create-sticky"), id, text: z.string().max(4000), position: point, colour: stickyColour }),
    z.strictObject({ kind: z.literal("set-sticky-colour"), id, colour: stickyColour }),
    z.strictObject({ kind: z.literal("create-object"), id, kindOfObject: z.literal("text"),
      text: z.string().max(4000), position: point, width: z.number().min(40).max(1600).multipleOf(0.25) }),
    z.strictObject({ kind: z.literal("duplicate"), ids: z.array(id).min(1).max(100),
      newIds: z.array(z.strictObject({ sourceId: id, newId: id })).min(1).max(200) }),
    z.strictObject({ kind: z.literal("delete"), ids: z.array(id).min(1).max(100) }),
  ]),
});
type Command = z.infer<typeof teamsCommand>;
type Action<K extends Command["action"]["kind"]> = Extract<Command["action"], { kind: K }>;
type Outcome = { operationId: string; affectedIds: string[]; committedRevisions: { id: string; revision: string }[];
  eventCursor: string; historyActionId?: string };
type Result = { status: "denied" | "conflict" | "history-expired" } | (Outcome & { status: "committed" | "already-committed" });
const denied = { status: "denied" } as const;
const conflict = { status: "conflict" } as const;
const digestVersion = 2;
const leafNames = ["width", "style", "startTip", "endTip", "lineJumps"] as const;
const connectorFields = new Set([...leafNames, "endpoints", "route", "bends", "zOrderKey"]);
type HistoryField = { key: string; beforeHead: string; afterHead: string; before: unknown; after: unknown };
type HistoryDependency = { key: string; head: string };
type Head = { field_group: string; revision: string; logical_head: string };
type TextCreation = { target: string; head: string; predecessor: string };
type Deletion = { id: string; boardId: string; kind: TargetKind; revision: string; fields?: Command["preconditions"] };
type Effects = { ids: string[]; kind: "objects" | "connector" | "mixed"; inverse?: HistoryField[];
  creation?: TextCreation; copies?: CopyGroup; deletions?: Deletion[]; dependencies?: HistoryDependency[]; legacyRoutes?: string[] };
const textCreationFields = ["position", "size", "text", "lifecycle"];
type TargetKind = "sticky" | "text" | "connector";
type ConnectorAppearance = z.infer<typeof appearance>;
type AppearancePatch = { [K in keyof ConnectorAppearance]?: ConnectorAppearance[K] | undefined };
type GeometryObject = ConnectorObject & { text: string; colour?: string };
const connectorProjection = z.object({ ...appearance.shape, id, boardId: id, start: endpoint, end: endpoint, route: routing, bends: bendsSchema });
const orderedConnectors = z.array(connectorProjection.extend({ zOrderKey: connectorOrderKey, sceneRank: connectorOrderKey.optional() }));
const size = z.strictObject({ width: z.number().positive().multipleOf(0.25), height: z.number().positive().multipleOf(0.25) });

function compareUtf16(a: string, b: string) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compareUtf16(a, b))
    .map(([key, item]) => [key, canonical(item)]));
}

function exactHeads(command: Command, expected: readonly FieldComparison[]) {
  return command.preconditions.length === expected.length && expected.every(({ id, field, row }) =>
    command.preconditions.some((p) => p.id === id && p.field === field && p.revision === row.revision && p.head === row.logical_head));
}

async function fieldHeads(db: Db, origin: TeamsOrigin, kind: TargetKind, target: string, fields: readonly string[]) {
  return (await db.query<Head>(
    `SELECT field_group,revision,logical_head FROM public.canvas_field_heads
     WHERE board_id=$1 AND target_kind=$2 AND target_id=$3 AND field_group=ANY($4::text[])
     ORDER BY field_group FOR UPDATE`, [origin.boardId, kind, target, fields],
  )).rows;
}

async function advanceHead(db: Db, origin: TeamsOrigin, kind: TargetKind, target: string, field: string, head: string) {
  await db.query(
    `UPDATE public.canvas_field_heads SET revision=revision+1,logical_head=$1
     WHERE board_id=$2 AND target_kind=$3 AND target_id=$4 AND field_group=$5`,
    [head, origin.boardId, kind, target, field],
  );
}

async function persistGeometry(db: Db, origin: TeamsOrigin, target: GeometryObject) {
  const args = [target.x, target.y, target.width * 4, origin.boardId, target.id];
  const result = target.kind === "sticky" ? await db.query(
    "UPDATE public.stickies SET x=$1,y=$2,width_q=$3,height_q=$6,version=version+1,updated_at=now() WHERE board_id=$4 AND id=$5",
    [...args, target.height * 4],
  ) : await db.query(
    "UPDATE public.canvas_text_objects SET x=$1,y=$2,width_q=$3,version=version+1 WHERE board_id=$4 AND id=$5 AND is_live", args,
  );
  if (result.rowCount !== 1) throw new Error("canvas_geometry_target_lost");
}

async function readGeometryObjects(db: Db, origin: Pick<CommandOrigin, "boardId" | "textLayout">, ids: readonly string[] | null = null) {
  const text = await readCanvasText(db, origin.boardId, origin.textLayout, ids);
  if (!text) return null;
  const objects = new Map<string, GeometryObject>();
  for (const row of [...await readCanvasStickies(db, origin.boardId, ids), ...text.objects]) {
    const item = { ...row, status: "live" } as GeometryObject;
    if (objects.has(item.id)) return null;
    objects.set(item.id, item);
  }
  return objects;
}

async function affectedConnectors(db: Db, origin: Pick<CommandOrigin, "boardId">) {
  const rows = await readCanvasConnectors(db, origin.boardId);
  return rows.includes(null) ? null : rows as unknown as RoutedConnector[];
}

async function persistText(
  db: Db, origin: CommandOrigin, objects: Map<string, GeometryObject>, item: GeometryObject, value: unknown,
  inverse?: { legacyRoutes: ReadonlySet<string> | undefined },
) {
  if (typeof value !== "string") return null;
  const valid = validateStickyText(value);
  if (!valid.ok || valid.value !== value) return null;
  const legacyRoutes: string[] = [];
  if (item.kind === "text") {
    const layout = origin.textLayout?.(value, item.width);
    const connectors = await affectedConnectors(db, origin);
    if (!layout || !fitsTextLayoutV1(item, layout) || !connectors) return null;
    const changed = new Set([item.id]);
    if (!inverse) legacyRoutes.push(...legacyIncidentRoutes(connectors, objects, changed));
    objects.set(item.id, { ...item, text: value, height: layout.height });
    if (!canProjectConnections(connectors, objects, changed, inverse ? inverse.legacyRoutes : new Set(legacyRoutes)))
      return null;
  }
  const updated = await db.query(item.kind === "sticky"
    ? "UPDATE public.stickies SET text=$1,version=version+1,updated_at=now() WHERE board_id=$2 AND id=$3"
    : "UPDATE public.canvas_text_objects SET text=$1,version=version+1 WHERE board_id=$2 AND id=$3 AND is_live",
  [value, origin.boardId, item.id]);
  return updated.rowCount === 1 ? legacyRoutes : null;
}

function attachedToChanged(item: RoutedConnector, changed: ReadonlySet<string>) {
  return [item.start, item.end].some((end) => end.kind === "attached" && changed.has(end.objectId));
}

function legacyIncidentRoutes(
  connectors: readonly RoutedConnector[], objects: ReadonlyMap<string, GeometryObject>, changed: ReadonlySet<string>,
) {
  return connectors.filter((item) => attachedToChanged(item, changed) && !projectConnectorRoute(item, objects, true, true))
    .map(({ id }) => id);
}

function canProjectConnections(
  connectors: readonly RoutedConnector[], objects: ReadonlyMap<string, GeometryObject>, changed: ReadonlySet<string>,
  legacyRoutes?: ReadonlySet<string>,
) {
  return connectors.every((item) => !attachedToChanged(item, changed) ||
    projectConnectorRoute(item, objects, true, legacyRoutes !== undefined && !legacyRoutes.has(item.id)) !== null);
}

export async function canPersistOrderedStickyPosition(
  db: Db, origin: Pick<CommandOrigin, "boardId" | "textLayout">, id: string, x: number, y: number,
) {
  const changed = new Set([id]);
  const connectors = await affectedConnectors(db, origin);
  if (!connectors) return false;
  const affected = connectors.filter((item) => attachedToChanged(item, changed));
  if (!affected.length) return true;
  const ids = [...new Set(affected.flatMap(({ start, end }) => [start, end].flatMap(
    (endpoint) => endpoint.kind === "attached" ? [endpoint.objectId] : [],
  )))];
  const objects = await readGeometryObjects(db, origin, ids);
  const sticky = objects?.get(id);
  if (!objects || sticky?.kind !== "sticky") return false;
  const legacyRoutes = new Set(legacyIncidentRoutes(affected, objects, changed));
  objects.set(id, { ...sticky, x, y });
  return canProjectConnections(affected, objects, changed, legacyRoutes);
}

type FieldComparison = { id: string; field: string; row: Head };
type ObservedHead = FieldComparison & { kind: TargetKind };

async function readEndpointHeads(db: Db, origin: CommandOrigin, endpoints: readonly z.infer<typeof endpoint>[]) {
  const ids = [...new Set(endpoints.flatMap((end) => end.kind === "attached" ? [end.objectId] : []))];
  const objects = await readGeometryObjects(db, origin, ids);
  if (objects?.size !== ids.length) return null;
  const result: ObservedHead[] = [];
  for (const target of ids) {
    const item = objects.get(target)!;
    const heads = await fieldHeads(db, origin, item.kind, target, connectorEndpointGeometryGroups(item.kind));
    if (!["position", "size"].every((field) => heads.some((row) => row.field_group === field))) return null;
    result.push(...heads.map((row) => ({ id: target, kind: item.kind, field: row.field_group, row })));
  }
  return result;
}

function dependencyHistory(heads: readonly ObservedHead[]): HistoryDependency[] {
  return heads.map(({ kind, id, field, row }) => ({ key: `${kind}:${id}:${field}`, head: row.logical_head }));
}

async function writeConnectorOrder(db: Db, origin: CommandOrigin, target: string, patch: Record<string, unknown>) {
  const order = z.union([connectorOrderKey,
    z.strictObject({ key: connectorOrderKey, rank: connectorOrderKey })]).safeParse(patch.zOrderKey);
  if (!order.success || Object.keys(patch).length !== 1) return false;
  const pair = typeof order.data === "string" ? { key: order.data } : order.data;
  const updated = await db.query(
    "UPDATE public.canvas_connectors SET z_order_key=$1::numeric,version=version+1, promoted_scene_rank=CASE WHEN $4::boolean THEN NULLIF($5::numeric,0) ELSE promoted_scene_rank END WHERE board_id=$2 AND id=$3 AND z_order_key IS NOT NULL",
    [pair.key, origin.boardId, target, "rank" in pair, "rank" in pair ? pair.rank : null],
  );
  return updated.rowCount === 1;
}

async function writeConnectorAppearance(db: Db, origin: CommandOrigin, target: string, styles: AppearancePatch) {
  if (styles.width !== undefined) {
    const [old] = await readCanvasConnectors(db, origin.boardId, [target]);
    const current = connectorProjection.safeParse(old);
    if (!current.success) return false;
    const objects = await readGeometryObjects(db, origin);
    if (!objects || projectConnectorRoute(current.data, objects, true, true) &&
        !projectConnectorRoute({ ...current.data, width: styles.width }, objects, true, true)) return false;
  }
  const updated = await db.query(
    "UPDATE public.canvas_connectors SET appearance=appearance || $1::jsonb,version=version+1 WHERE board_id=$2 AND id=$3 AND appearance IS NOT NULL",
    [styles, origin.boardId, target],
  );
  return updated.rowCount === 1;
}

function canChangeConnectorEndpoints(
  next: z.infer<typeof connectorProjection>, link: z.infer<typeof connectorProjection>, objects: ReadonlyMap<string, GeometryObject>, historyDependencies: Readonly<Record<string, string>> | undefined,
) {
  for (const side of ["start", "end"] as const) {
    const value = next[side];
    if (JSON.stringify(canonical(value)) === JSON.stringify(canonical(link[side]))) continue;
    if (value.kind === "free") {
      if (!historyDependencies) return false;
    } else if (!planConnectorAttachment(next, { kind: "reattach", side, endpoint: value }, objects)) return false;
  }
  return true;
}

async function canWriteConnectorRoute(
  db: Db, origin: CommandOrigin, routed: RoutedConnector, objects: ReadonlyMap<string, GeometryObject>, freshRoute: boolean, historyDependencies: Readonly<Record<string, string>> | undefined,
) {
  if (!projectConnectorRoute(routed, objects, false, freshRoute)) {
    // An inverse can restore an authored route that was following a moved
    // attachment. Recheck the restored endpoints against that action's
    // stored geometry dependencies before allowing the display projection.
    if (!historyDependencies || !projectConnectorRoute(routed, objects, true)) return false;
    const endpointHeads = await readEndpointHeads(db, origin, [routed.start, routed.end]);
    if (!endpointHeads || dependencyHistory(endpointHeads).some(({ key, head }) => historyDependencies[key] !== head))
      return false;
  }
  return true;
}

async function writeConnectorRoute(db: Db, origin: CommandOrigin, target: string, styles: AppearancePatch,
  { endpointsPatch, routePatch, bendsPatch }: { endpointsPatch: unknown; routePatch: unknown; bendsPatch: unknown },
  historyDependencies: Readonly<Record<string, string>> | undefined) {
  const [old] = await readCanvasConnectors(db, origin.boardId, [target]);
  const prior = connectorProjection.safeParse(old);
  const objects = await readGeometryObjects(db, origin);
  if (!prior.success || !objects) return false;
  const link = prior.data;
  const proposed = endpoints.safeParse(endpointsPatch ?? { start: link.start, end: link.end });
  const route = routing.safeParse(routePatch ?? link.route);
  const bends = bendsSchema.safeParse(bendsPatch ?? link.bends);
  if (!proposed.success || !route.success || !bends.success) return false;
  const next = { ...link, ...proposed.data };
  const projection = projectConnector(next, objects);
  if (!projection) return false;
  if (!canChangeConnectorEndpoints(next, link, objects, historyDependencies)) return false;
  const routed = { ...next, route: route.data, bends: bends.data };
  const freshRoute = !historyDependencies && (routePatch !== undefined || endpointsPatch !== undefined);
  if (!await canWriteConnectorRoute(db, origin, routed, objects, freshRoute, historyDependencies)) return false;
  const toColumns = (value: z.infer<typeof endpoint>) => value.kind === "free"
    ? ["free", null, null, value.point.x, value.point.y]
    : [objects.get(value.objectId)!.kind, value.objectId, value.anchor, null, null];
  const updated = await db.query(
    `UPDATE public.canvas_connectors SET appearance=appearance || $1::jsonb,route=$2,bends=$3,version=version+1,
      start_kind=$4,start_object_id=$5,start_anchor=$6,start_x=$7,start_y=$8,
      end_kind=$9,end_object_id=$10,end_anchor=$11,end_x=$12,end_y=$13 WHERE board_id=$14 AND id=$15`,
    [styles, route.data, JSON.stringify(bends.data), ...toColumns(next.start), ...toColumns(next.end), origin.boardId, target],
  );
  return updated.rowCount === 1;
}

async function writeConnectorFields(
  db: Db, origin: CommandOrigin, target: string, patch: Record<string, unknown>,
  historyDependencies?: Readonly<Record<string, string>>,
) {
  if (Object.hasOwn(patch, "zOrderKey"))
    return writeConnectorOrder(db, origin, target, patch);
  const { endpoints: endpointsPatch, route: routePatch, bends: bendsPatch, ...leaves } = patch;
  const styles = appearance.partial().safeParse(leaves);
  if (!styles.success) return false;
  if (endpointsPatch === undefined && routePatch === undefined && bendsPatch === undefined)
    return writeConnectorAppearance(db, origin, target, styles.data);
  return writeConnectorRoute(db, origin, target, styles.data, { endpointsPatch, routePatch, bendsPatch }, historyDependencies);
}

function selectedDeletionObjects(
  objects: ReadonlyMap<string, GeometryObject>, links: z.infer<typeof orderedConnectors>, selected: ReadonlySet<string>,
): CopyMember[] | null {
  const members: CopyMember[] = [];
  for (const target of selected) {
    const object = objects.get(target);
    if (!object) {
      if (!links.some((link) => link.id === target)) return null;
      continue;
    }
    if (object.kind === "sticky") {
      if (!object.colour) return null;
      members.push({ ...object, kind: "sticky", colour: object.colour });
    } else members.push({ ...object, kind: "text" });
  }
  return members;
}

function deletionMembers(
  objects: ReadonlyMap<string, GeometryObject>, links: z.infer<typeof orderedConnectors>, selected: ReadonlySet<string>,
): CopyMember[] | null {
  const members = selectedDeletionObjects(objects, links, selected);
  if (!members) return null;
  for (const link of links) {
    if (!selected.has(link.id) && ![link.start, link.end].some((end) => end.kind === "attached" && selected.has(end.objectId))) continue;
    if (!projectConnector(link, objects)) return null;
    const kind = (end: z.infer<typeof endpoint>) => end.kind === "free" ? "free" : objects.get(end.objectId)!.kind;
    members.push({ ...link, kind: "connector", startKind: kind(link.start), endKind: kind(link.end),
      ...(projectConnectorRoute(link, objects, true, true) ? { strictRoute: true } : {}),
      look: appearance.parse(Object.fromEntries(leafNames.map((leaf) => [leaf, link[leaf]]))) });
  }
  return members;
}

async function removeGroupMembers(
  db: Db, origin: CommandOrigin, actionId: string, members: readonly CopyMember[], headMap: ReadonlyMap<string, Head[]>,
) {
  const deletions: Deletion[] = [];
  for (const member of [...members].reverse()) {
    if (member.kind !== "connector")
      await db.query("DELETE FROM public.canvas_text_leases WHERE board_id=$1 AND object_id=$2", [origin.boardId, member.id]);
    deletions.push(await retainGroupCopy(db, origin.boardId, actionId, member, headMap.get(member.id)!));
  }
  return deletions;
}

async function deleteSelection(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"delete">, actionId: string,
): Promise<Effects | null> {
  const objects = await readGeometryObjects(db, origin);
  const links = orderedConnectors.safeParse(await readCanvasConnectors(db, origin.boardId));
  const selected = new Set(action.ids);
  if (!objects || !links.success || selected.size !== action.ids.length) return null;
  const members = deletionMembers(objects, links.data, selected);
  if (!members?.length || members.length > 200) return null;
  const headMap = new Map<string, Head[]>();
  const comparisons: FieldComparison[] = [];
  for (const member of members) {
    const heads = await fieldHeads(db, origin, member.kind, member.id, copyFields(member.kind));
    if (!heads.length) return null;
    headMap.set(member.id, heads);
    comparisons.push(...heads.map((row) => ({ id: member.id, field: row.field_group, row })));
  }
  if (!exactHeads(command, comparisons)) return null;
  const originalHeads = Object.fromEntries(members.map(({ id }) => [id,
    Object.fromEntries(headMap.get(id)!.map((row) => [row.field_group, row.logical_head]))]));
  const deletions = await removeGroupMembers(db, origin, actionId, members, headMap);
  return { kind: "mixed", ids: members.map(({ id }) => id), copies: { head: actionId, members, originalHeads }, deletions };
}

function duplicateSources(source: ReadonlyMap<string, GeometryObject>, ids: ReadonlySet<string>, mapping: ReadonlyMap<string, string>) {
  const originals: GeometryObject[] = [];
  for (const item of ids) {
    const object = source.get(item);
    if (!object || object.admission === "legacy-projected" || !mapping.has(item)) return null;
    originals.push(object);
  }
  return originals;
}

async function readCopySourceHeads(db: Db, origin: CommandOrigin, sources: readonly { id: string; kind: TargetKind }[]) {
  const comparison: FieldComparison[] = [];
  for (const item of sources) {
    const heads = await fieldHeads(db, origin, item.kind, item.id, copyFields(item.kind));
    comparison.push(...heads.map((row) => ({ id: item.id, field: row.field_group, row })));
  }
  return comparison;
}

function buildDuplicateObjects(
  copies: NonNullable<ReturnType<typeof translateSelection>>, source: ReadonlyMap<string, GeometryObject>, mapping: ReadonlyMap<string, string>, group: CopyGroup,
) {
  const copyObjects = new Map<string, ConnectorObject>();
  for (const copy of copies) {
    const original = source.get(copy.id)!;
    const geometry = { ...copy, id: mapping.get(copy.id)!, text: original.text };
    copyObjects.set(geometry.id, { ...original, ...geometry });
    if (original.kind === "sticky" && !original.colour) return null;
    group.members.push(original.kind === "sticky" ? { ...geometry, kind: "sticky", colour: original.colour! } :
      { ...geometry, kind: "text" });
  }
  return copyObjects;
}

function appendDuplicateConnectors(origin: CommandOrigin, links: z.infer<typeof orderedConnectors>, inside: z.infer<typeof orderedConnectors>,
  { source, mapping }: { source: ReadonlyMap<string, GeometryObject>; mapping: ReadonlyMap<string, string> },
  { dx, dy }: { dx: number; dy: number }, copyObjects: ReadonlyMap<string, ConnectorObject>, group: CopyGroup) {
  let highest = links.reduce((max, link) => BigInt(link.zOrderKey) > max ? BigInt(link.zOrderKey) : max, 0n);
  for (const link of inside) {
    if (link.start.kind !== "attached" || link.end.kind !== "attached") return false;
    const bends = bendsSchema.safeParse(link.bends.map(({ x, y }) => ({ x: x + dx, y: y + dy })));
    if (!bends.success) return false;
    const translated = { ...link, boardId: origin.boardId, id: mapping.get(link.id)!,
      start: { ...link.start, objectId: mapping.get(link.start.objectId)! },
      end: { ...link.end, objectId: mapping.get(link.end.objectId)! },
      bends: bends.data };
    if (!projectConnectorRoute(translated, copyObjects, false, true)) return false;
    group.members.push({ kind: "connector", id: translated.id, start: translated.start, end: translated.end,
      startKind: source.get(link.start.objectId)!.kind, endKind: source.get(link.end.objectId)!.kind,
      look: appearance.parse(Object.fromEntries(leafNames.map((leaf) => [leaf, link[leaf]]))),
      route: link.route, bends: bends.data, zOrderKey: (++highest).toString() });
  }
  return true;
}

async function duplicateSelection(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"duplicate">, actionId: string,
): Promise<Effects | null> {
  const source = await readGeometryObjects(db, origin);
  const ids = new Set(action.ids);
  const mapping = new Map(action.newIds.map(({ sourceId, newId }) => [sourceId, newId]));
  if (!source || ids.size !== action.ids.length || mapping.size !== action.newIds.length ||
      new Set(mapping.values()).size !== mapping.size || await canvasIdentityTaken(db, origin.boardId, [...mapping.values()])) return null;
  const originals = duplicateSources(source, ids, mapping);
  if (!originals) return null;
  const copies = translateSelection(originals, { x: 24, y: 24 });
  if (!copies) return null;
  const links = orderedConnectors.safeParse(await readCanvasConnectors(db, origin.boardId));
  if (!links.success) return null;
  const inside = links.data.filter((link) => link.start.kind === "attached" && link.end.kind === "attached" &&
    ids.has(link.start.objectId) && ids.has(link.end.objectId));
  if (mapping.size !== ids.size + inside.length || inside.some(({ id }) => !mapping.has(id))) return null;
  const sources = [...originals, ...inside.map((link) => ({ id: link.id, kind: "connector" as const }))];
  const comparison = await readCopySourceHeads(db, origin, sources);
  if (!exactHeads(command, comparison)) return null;
  const group: CopyGroup = { head: actionId, members: [] };
  const dx = copies[0]!.x - originals[0]!.x;
  const dy = copies[0]!.y - originals[0]!.y;
  const copyObjects = buildDuplicateObjects(copies, source, mapping, group);
  if (!copyObjects || !appendDuplicateConnectors(origin, links.data, inside, { source, mapping }, { dx, dy }, copyObjects, group))
    return null;
  await insertGroupCopies(db, origin.boardId, group);
  return { ids: group.members.map(({ id }) => id), kind: "mixed", copies: group };
}

async function createSticky(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"create-sticky">, actionId: string,
): Promise<Effects | null> {
  const geometry = projectLegacyStickyGeometry(action.position);
  const text = validateStickyText(action.text);
  if (command.preconditions.length || !text.ok || geometry?.admission !== "current" ||
      await canvasIdentityTaken(db, origin.boardId, [action.id])) return null;
  const copies: CopyGroup = { head: actionId, members: [{
    ...geometry, kind: "sticky", id: action.id, text: text.value, colour: action.colour,
  }] };
  await insertGroupCopies(db, origin.boardId, copies);
  return { ids: [action.id], kind: "objects", copies };
}

async function setStickyColour(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"set-sticky-colour">, actionId: string,
): Promise<Effects | null> {
  const [head] = await fieldHeads(db, origin, "sticky", action.id, ["colour"]);
  const [sticky] = await readCanvasStickies(db, origin.boardId, [action.id]);
  if (!head || !sticky || !exactHeads(command, [{ id: action.id, field: "colour", row: head }])) return null;
  const changed = await db.query(
    "UPDATE public.stickies SET color=$3,version=version+1,updated_at=now() WHERE board_id=$1 AND id=$2",
    [origin.boardId, action.id, action.colour],
  );
  if (changed.rowCount !== 1) return null;
  await advanceHead(db, origin, "sticky", action.id, "colour", actionId);
  return { ids: [action.id], kind: "objects", inverse: [{ key: `sticky:${action.id}:colour`,
    beforeHead: head.logical_head, afterHead: actionId, before: sticky.colour, after: action.colour }] };
}

async function createTextObject(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"create-object">, actionId: string,
): Promise<Effects | null> {
  if (command.preconditions.length) return null;
  const layout = origin.textLayout?.(action.text, action.width);
  if (!layout || !fitsTextLayoutV1(action.position, layout)) return null;
  if (await canvasIdentityTaken(db, origin.boardId, [action.id])) return null;
  await db.query(
    "INSERT INTO public.canvas_text_objects(id,board_id,text,version,x,y,width_q) VALUES($1,$2,$3,1,$4,$5,$6)",
    [action.id, origin.boardId, action.text, action.position.x, action.position.y, action.width * 4],
  );
  await db.query(
    `INSERT INTO public.canvas_field_heads(board_id,target_kind,target_id,field_group,revision,logical_head)
       SELECT $1,'text',$2,unnest($3::text[]),1,$4`,
    [origin.boardId, action.id, textCreationFields, actionId],
  );
  return { ids: [action.id], kind: "objects",
    creation: { target: action.id, head: actionId, predecessor: randomUUID() } };
}

async function createConnector(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"create-connector">, actionId: string,
): Promise<Effects | null> {
  const { id, start, end, route, bends, zOrderKey: initialOrder, ...look } = action.connector;
  const objects = await readGeometryObjects(db, origin, [start.objectId, end.objectId]);
  if (!objects || await canvasIdentityTaken(db, origin.boardId, [id]) || !planConnectorAttachment(
    { id, boardId: origin.boardId, start, end }, { kind: "create" }, objects,
  ) || !projectConnectorRoute({ id, boardId: origin.boardId, start, end, route, bends, width: look.width }, objects, false, true)) return null;
  const geometryHeads = await readEndpointHeads(db, origin, [start, end]);
  if (!geometryHeads || !exactHeads(command, geometryHeads)) return null;
  const dependencies = dependencyHistory(geometryHeads);
  // The command already holds the board write cut. A concurrently committed
  // connector can change the allocation, never the original receipt binding.
  const { rows: [order] } = await db.query<{ next: string | null }>(
    "SELECT (max(z_order_key)+1)::text AS next FROM public.canvas_connectors WHERE board_id=$1",
    [origin.boardId],
  );
  const zOrderKey = order?.next ?? initialOrder;
  const copies: CopyGroup = { head: actionId, members: [{
    kind: "connector", id, start, end, look, route, bends, zOrderKey,
    startKind: objects.get(start.objectId)!.kind, endKind: objects.get(end.objectId)!.kind,
  }] };
  await insertGroupCopies(db, origin.boardId, copies);
  return { ids: [id], kind: "connector", copies, dependencies };
}

async function reorderConnector(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"reorder-connector">, actionId: string,
): Promise<Effects | null> {
  const [order] = await fieldHeads(db, origin, "connector", action.id, ["zOrderKey"]);
  const [current] = await readCanvasConnectors(db, origin.boardId, [action.id]);
  if (!order || !current || !exactHeads(command, [{ id: action.id, field: "zOrderKey", row: order }])) return null;
  // The board row is already locked by the command executor.
  const { rows: [top] } = await db.query<{ next: string }>(
    "SELECT (GREATEST(COALESCE(max(promoted_scene_rank),0),2)+1)::text AS next FROM public.canvas_connectors WHERE board_id=$1",
    [origin.boardId],
  );
  if (!top) return null;
  const before = { key: current.zOrderKey, rank: current.sceneRank };
  const after = { key: action.zOrderKey, rank: top.next };
  if (!await writeConnectorFields(db, origin, action.id, { zOrderKey: after })) return null;
  await advanceHead(db, origin, "connector", action.id, "zOrderKey", actionId);
  return { ids: [action.id], kind: "connector", inverse: [{ key: `connector:${action.id}:zOrderKey`,
    beforeHead: order.logical_head, afterHead: actionId, before, after }] };
}

function connectorEditPatch(change: Action<"edit-connector">["change"]): Record<string, unknown> {
  if (change.field === "appearance")
    return Object.fromEntries(leafNames.filter((leaf) => Object.hasOwn(change, leaf)).map((leaf) => [leaf, change[leaf]]));
  if (change.field === "route") return { route: change.route, bends: change.bends };
  return { endpoints: { start: change.start, end: change.end },
    ...(change.bends === undefined ? {} : { bends: change.bends }) };
}

async function readConnectorEditGuards(db: Db, origin: CommandOrigin, target: string,
  change: Exclude<Action<"edit-connector">["change"], { field: "appearance" }>, current: unknown, fields: string[]) {
  const link = connectorProjection.safeParse(current);
  if (!link.success) return null;
  if (change.field === "endpoints" && change.bends !== undefined) {
    const changed = (["start", "end"] as const).filter((side) =>
      JSON.stringify(canonical(change[side])) !== JSON.stringify(canonical(link.data[side])));
    if (link.data.route !== "elbow" || !link.data.bends.length || changed.length !== 1) return null;
  }
  const endpointHeads = await readEndpointHeads(db, origin, [link.data.start, link.data.end,
    ...(change.field === "endpoints" ? [change.start, change.end] : [])]);
  if (!endpointHeads) return null;
  const groups = change.field === "route" ? ["endpoints"] : ["route", "bends"].filter((field) => !fields.includes(field));
  const topology = await fieldHeads(db, origin, "connector", target, groups);
  if (topology.length !== groups.length) return null;
  const guards: ObservedHead[] = [
    ...topology.map((row) => ({ id: target, kind: "connector" as const, field: row.field_group, row })),
    ...endpointHeads,
  ];
  // Terminal geometry also depends on width. Capture it under the same
  // board cut so Undo cannot restore a route admitted at another width.
  const [widthHead] = await fieldHeads(db, origin, "connector", target, ["width"]);
  if (!widthHead) return null;
  return { guards, widthHead };
}

async function editConnector(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"edit-connector">, actionId: string,
): Promise<Effects | null> {
  const change = action.change;
  const patch = connectorEditPatch(change);
  const fields = Object.keys(patch);
  const heads = await fieldHeads(db, origin, "connector", action.id, fields);
  const [current] = await readCanvasConnectors(db, origin.boardId, [action.id]);
  if (!current || !fields.length || heads.length !== fields.length) return null;
  const compared = heads.map((row) => ({ id: action.id, field: row.field_group, row }));
  let dependencies: HistoryDependency[] | undefined;
  if (change.field !== "appearance") {
    const observed = await readConnectorEditGuards(db, origin, action.id, change, current, fields);
    if (!observed) return null;
    compared.push(...observed.guards);
    dependencies = dependencyHistory([...observed.guards,
      { id: action.id, kind: "connector", field: "width", row: observed.widthHead }]);
  }
  if (!exactHeads(command, compared)) return null;
  if (!await writeConnectorFields(db, origin, action.id, patch)) return null;
  for (const field of fields) await advanceHead(db, origin, "connector", action.id, field, actionId);
  return { ids: [action.id], kind: "connector", ...(dependencies ? { dependencies } : {}), inverse: heads.map((row) => {
    const field = row.field_group;
    return { key: `connector:${action.id}:${field}`, beforeHead: row.logical_head, afterHead: actionId,
      before: field === "endpoints" ? { start: current.start, end: current.end } : current[field], after: patch[field] };
  }) };
}

async function readSelectionHeads(
  db: Db, origin: CommandOrigin, ids: readonly string[], objects: ReadonlyMap<string, GeometryObject>, fields: readonly string[],
) {
  const expected: FieldComparison[] = [];
  const guards = new Map<string, ObservedHead>();
  for (const target of ids) {
    const { kind } = objects.get(target)!;
    const inputs = selectionGeometryInputGroups(kind);
    const heads = await fieldHeads(db, origin, kind, target, inputs);
    if (heads.length !== inputs.length) return null;
    for (const row of heads) {
      const field = row.field_group;
      if (fields.includes(field)) expected.push({ id: target, field, row });
      else guards.set(target + ":" + field, { id: target, field, kind, row });
    }
  }
  return { expected, guards };
}

async function addSelectionConnectorGuards(db: Db, origin: CommandOrigin, ids: readonly string[], connectors: readonly RoutedConnector[],
  expected: readonly FieldComparison[], guards: Map<string, ObservedHead>) {
  const touched = new Set(expected.map(({ id, field }) => id + ":" + field));
  const affected = connectors.filter(({ start, end }) => [start, end].some(
    (endpoint) => endpoint.kind === "attached" && ids.includes(endpoint.objectId)));
  for (const connector of affected) {
    const link = connectorProjection.safeParse(connector);
    if (!link.success) return false;
    const endpointHeads = await readEndpointHeads(db, origin, [link.data.start, link.data.end]);
    const topology = await fieldHeads(db, origin, "connector", connector.id, ["endpoints", "route", "bends"]);
    if (!endpointHeads || topology.length !== 3) return false;
    for (const guard of [...endpointHeads, ...topology.map((row) => ({
      id: connector.id, field: row.field_group, kind: "connector" as const, row,
    }))]) {
      const key = guard.id + ":" + guard.field;
      if (!touched.has(key)) guards.set(key, guard);
    }
  }
  return true;
}

async function persistSelectionTransform(db: Db, origin: CommandOrigin, next: readonly GeometryObject[], objects: ReadonlyMap<string, GeometryObject>,
  expected: readonly FieldComparison[], actionId: string) {
  const inverse: HistoryField[] = [];
  for (const item of next) {
    const before = objects.get(item.id)!;
    await persistGeometry(db, origin, item);
    for (const entry of expected.filter(({ id }) => id === item.id)) {
      const field = entry.field;
      await advanceHead(db, origin, item.kind, item.id, field, actionId);
      const value = (item: GeometryObject) => field === "position" ? { x: item.x, y: item.y } :
        { width: item.width, height: item.height };
      inverse.push({ key: `${item.kind}:${item.id}:${field}`, beforeHead: entry.row.logical_head,
        afterHead: actionId, before: value(before), after: value(item) });
    }
  }
  return inverse;
}

async function transformSelection(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"transform-selection">, actionId: string,
): Promise<Effects | null> {
  const ids = [...new Set(action.ids)].sort(compareUtf16);
  if (ids.length !== action.ids.length) return null;
  const objects = await readGeometryObjects(db, origin);
  const connectors = await affectedConnectors(db, origin);
  if (!objects || !connectors) return null;
  const selected = ids.map((target) => objects.get(target));
  if (selected.some((object) => !object)) return null;
  const transform = action.transform;
  const moved = transform.type === "translate"
    ? projectSelectionMove(objects, connectors, ids, { x: transform.dx, y: transform.dy })?.objects
    : origin.textLayout && projectMixedResizeV1(selected as GeometryObject[], transform.anchor, transform.scale, origin.textLayout);
  if (!moved) return null;
  const next = moved.map((item) => ({ ...objects.get(item.id)!, x: item.x, y: item.y,
    width: item.width, height: item.height }));
  const projected = new Map(objects);
  for (const item of next) projected.set(item.id, item);
  const changed = new Set(ids);
  const legacyRoutes = legacyIncidentRoutes(connectors, objects, changed);
  if (!canProjectConnections(connectors, projected, changed, new Set(legacyRoutes))) return null;
  const fields = transform.type === "translate" ? ["position"] : ["position", "size"];
  const observed = await readSelectionHeads(db, origin, ids, objects, fields);
  if (!observed) return null;
  const { expected, guards } = observed;
  if (!await addSelectionConnectorGuards(db, origin, ids, connectors, expected, guards)) return null;
  if (!exactHeads(command, [...expected, ...guards.values()])) return null;
  const inverse = await persistSelectionTransform(db, origin, next, objects, expected, actionId);
  return { ids, kind: "objects", inverse, legacyRoutes, dependencies: dependencyHistory([...guards.values()]) };
}

async function replaceText(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"replace-text">, actionId: string,
): Promise<Effects | null> {
  const objects = await readGeometryObjects(db, origin);
  const item = objects?.get(action.id);
  if (!objects || !item) return null;
  const [head] = await fieldHeads(db, origin, item.kind, item.id, ["text"]);
  if (!head || !exactHeads(command, [{ id: item.id, field: "text", row: head }])) return null;
  const legacyRoutes = await persistText(db, origin, objects, item, action.text);
  if (!legacyRoutes) return null;
  await advanceHead(db, origin, item.kind, item.id, "text", actionId);
  return { ids: [item.id], kind: "objects", legacyRoutes, inverse: [{ key: `${item.kind}:${item.id}:text`,
    beforeHead: head.logical_head, afterHead: actionId, before: item.text, after: action.text }] };
}

type HistoryRow = {
  inverse_state: { fields?: HistoryField[]; creation?: TextCreation; copies?: CopyGroup; legacyRoutes?: string[] };
  dependency_heads: unknown;
  expires_at: Date;
  server_time: Date;
};

async function isTopRedoAction(db: Db, origin: CommandOrigin, historyActionId: string) {
  const { rows: [top] } = await db.query<{ history_action_id: string }>(
    `SELECT history_action_id FROM public.canvas_redo_stack
       WHERE board_id=$1 AND actor_id=$2 AND tab_id=$3 ORDER BY undo_cursor DESC LIMIT 1`,
    [origin.boardId, origin.actorId, origin.tabId],
  );
  return top?.history_action_id === historyActionId;
}

function canRestoreGroupMembers(origin: CommandOrigin, members: readonly CopyMember[], objects: Map<string, GeometryObject>) {
  for (const member of members) {
    if (member.kind === "connector") {
      const look = appearance.safeParse(member.look);
      if (!look.success || !projectConnectorRoute({ ...member, boardId: origin.boardId, width: look.data.width },
        objects, true, member.strictRoute === true))
        return false;
      continue;
    }
    if (objects.has(member.id)) return false;
    if (member.kind === "text") {
      const layout = origin.textLayout?.(member.text, member.width);
      if (!layout || !fitsTextLayoutV1(member, layout)) return false;
    }
    objects.set(member.id, { ...member, status: "live", boardId: origin.boardId });
  }
  return true;
}

async function restoreInverseGroup(
  db: Db, origin: CommandOrigin, command: Command, group: CopyGroup, ids: string[],
): Promise<Effects | null> {
  const { rows: retained } = await db.query<RetainedVersion>(
    `SELECT object_id,kind,revision,field_revisions FROM public.canvas_retained_group_ids
         WHERE board_id=$1 AND creation_id=$2 FOR UPDATE`, [origin.boardId, group.head],
  );
  const byId = new Map(retained.map((item) => [item.object_id, item]));
  if (command.preconditions.length || retained.length !== ids.length ||
      group.members.some((item) => byId.get(item.id)?.kind !== item.kind)) return null;
  const objects = await readGeometryObjects(db, origin);
  if (!objects) return null;
  if (!canRestoreGroupMembers(origin, group.members, objects)) return null;
  await insertGroupCopies(db, origin.boardId, group, byId);
  return { ids, kind: "mixed" };
}

async function readInverseGroupHeads(db: Db, origin: CommandOrigin, group: CopyGroup) {
  const expected: FieldComparison[] = [];
  const heads = new Map<string, Head[]>();
  for (const member of group.members) {
    const original = group.originalHeads?.[member.id];
    const fields = original ? Object.keys(original) : copyFields(member.kind);
    const rows = await fieldHeads(db, origin, member.kind, member.id, fields);
    if (rows.length !== fields.length || rows.some((row) => row.logical_head !== (original?.[row.field_group] ?? group.head)))
      return null;
    heads.set(member.id, rows);
    expected.push(...rows.map((row) => ({ id: member.id, field: row.field_group, row })));
    if (!group.originalHeads && member.kind !== "connector" &&
        await teamsTextLeaseHeld(db, origin.boardId, member.id, BigInt(origin.writerGeneration)))
      return null;
  }
  return { expected, heads };
}

async function removeInverseGroup(
  db: Db, origin: CommandOrigin, command: Command, group: CopyGroup, ids: string[],
): Promise<Effects | null> {
  const observed = await readInverseGroupHeads(db, origin, group);
  if (!observed || !exactHeads(command, observed.expected)) return null;
  const attachedOutside = await db.query(
    `SELECT 1 FROM public.canvas_connectors WHERE board_id=$1 AND NOT(id=ANY($2::uuid[]))
       AND (start_object_id=ANY($2::uuid[]) OR end_object_id=ANY($2::uuid[])) LIMIT 1`, [origin.boardId, ids],
  );
  if (attachedOutside.rowCount) return null;
  const deletions = await removeGroupMembers(db, origin, group.head, group.members, observed.heads);
  return { ids, kind: "mixed", deletions };
}

async function inverseCopyGuardsMatch(db: Db, origin: CommandOrigin, dependencyHeads: unknown) {
  const guards = z.record(z.string(), z.uuid()).safeParse(dependencyHeads);
  if (!guards.success) return false;
  for (const [key, expected] of Object.entries(guards.data)) {
    const [kind, target, group, ...extra] = key.split(":");
    if (extra.length || !target || !group || (kind !== "sticky" && kind !== "text")) return false;
    const [row] = await fieldHeads(db, origin, kind, target, [group]);
    if (row?.logical_head !== expected) return false;
  }
  return true;
}

async function applyInverseGroup(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"undo" | "redo">, history: HistoryRow,
): Promise<Effects | null> {
  if (!await inverseCopyGuardsMatch(db, origin, history.dependency_heads)) return null;
  const group = history.inverse_state.copies!;
  if (group.head !== action.historyActionId) return null;
  const ids = group.members.map(({ id }) => id);
  if (action.kind === (group.originalHeads ? "undo" : "redo"))
    return restoreInverseGroup(db, origin, command, group, ids);
  return removeInverseGroup(db, origin, command, group, ids);
}

async function applyInverseTextCreation(
  db: Db, origin: CommandOrigin, command: Command, creation: TextCreation, undo: boolean,
): Promise<Effects | null> {
  const { target, head, predecessor } = creation;
  const rows = await fieldHeads(db, origin, "text", target, textCreationFields);
  if (rows.length !== textCreationFields.length ||
      rows.some((row) => row.logical_head !== (row.field_group === "lifecycle" && !undo ? predecessor : head)) ||
      !exactHeads(command, rows.map((row) => ({ id: target, field: row.field_group, row })))) return null;
  const { rows: [item] } = await db.query<{ is_live: boolean; text: string; x: number; y: number; width_q: number }>(
    "SELECT is_live,text,x,y,width_q FROM public.canvas_text_objects WHERE board_id=$1 AND id=$2 FOR UPDATE",
    [origin.boardId, target],
  );
  if (!item) return null;
  if (item.is_live !== undo) return null;
  const incident = await db.query(
    "SELECT 1 FROM public.canvas_connectors WHERE board_id=$1 AND (start_text_id=$2 OR end_text_id=$2) LIMIT 1",
    [origin.boardId, target],
  );
  if (incident.rowCount || await teamsTextLeaseHeld(db, origin.boardId, target, BigInt(origin.writerGeneration))) return null;
  if (!undo) {
    const layout = origin.textLayout?.(item.text, item.width_q / 4);
    if (!layout || !fitsTextLayoutV1(item, layout)) return null;
  }
  const { rows: [updated] } = await db.query<{ version: string }>(
    `UPDATE public.canvas_text_objects SET deleted_at=CASE WHEN $3::boolean THEN clock_timestamp() ELSE NULL END,version=version+1
       WHERE board_id=$1 AND id=$2 RETURNING version`, [origin.boardId, target, undo],
  );
  if (!updated) return null;
  await db.query("DELETE FROM public.canvas_text_leases WHERE board_id=$1 AND object_id=$2", [origin.boardId, target]);
  await advanceHead(db, origin, "text", target, "lifecycle", undo ? predecessor : head);
  if (!undo) return { ids: [target], kind: "objects" };
  const retained = await fieldHeads(db, origin, "text", target, textCreationFields);
  return { ids: [target], kind: "objects", deletions: [{
    id: target, boardId: origin.boardId, kind: "text", revision: updated.version,
    fields: retained.map((row) => ({ id: target, field: row.field_group, revision: row.revision, head: row.logical_head })),
  }] };
}

type InverseFieldType = "connector" | "text" | "colour" | "geometry";

function isInverseField(kind: string | undefined, key: string, fieldType: InverseFieldType) {
  if (fieldType === "connector") return kind === "connector" && connectorFields.has(key);
  if (kind !== "sticky" && kind !== "text") return false;
  if (fieldType === "text") return key === "text";
  if (fieldType === "colour") return key === "colour";
  return key === "position" || key === "size";
}

async function readInverseFieldHeads(db: Db, origin: CommandOrigin, fields: readonly HistoryField[], fieldType: InverseFieldType) {
  const heads = new Map<string, { head: string; revision: bigint }>();
  const expected: FieldComparison[] = [];
  for (const field of fields) {
    const [targetKind, target, key] = field.key.split(":");
    if (!target || !key || !isInverseField(targetKind, key, fieldType)) return null;
    const [row] = await fieldHeads(db, origin, targetKind as TargetKind, target, [key]);
    if (!row) return null;
    expected.push({ id: target, field: key, row });
    heads.set(field.key, { head: row.logical_head, revision: BigInt(row.revision) });
  }
  return { heads, expected };
}

async function readInverseDependencyHeads(db: Db, origin: CommandOrigin, dependencies: readonly HistoryDependency[],
  heads: Map<string, { head: string; revision: bigint }>) {
  for (const { key } of dependencies) {
    const [kind, target, group, ...extra] = key.split(":");
    if (extra.length || !target || !group ||
        (kind !== "sticky" && kind !== "text" && kind !== "connector")) return false;
    const [row] = await fieldHeads(db, origin, kind, target, [group]);
    if (!row) return false;
    heads.set(key, { head: row.logical_head, revision: BigInt(row.revision) });
  }
  return true;
}

async function applyInverseColour(db: Db, origin: CommandOrigin, ids: string[], write: InverseWrite | undefined): Promise<Effects | null> {
  const colour = stickyColour.safeParse(write?.value);
  const target = ids[0];
  if (!write || !target || !colour.success) return null;
  const changed = await db.query(
    "UPDATE public.stickies SET color=$3,version=version+1,updated_at=now() WHERE board_id=$1 AND id=$2",
    [origin.boardId, target, colour.data],
  );
  if (changed.rowCount !== 1) return null;
  await advanceHead(db, origin, "sticky", target, "colour", write.head);
  return { ids, kind: "objects" };
}

async function applyInverseText(db: Db, origin: CommandOrigin, command: Command, geometry: Map<string, GeometryObject>, ids: string[],
  write: InverseWrite | undefined, legacyRouteSet: ReadonlySet<string> | undefined): Promise<Effects | null> {
  const target = ids[0]!;
  const item = geometry.get(target);
  if (!item || !write?.key.startsWith(item.kind + ":")) return null;
  const release = await beginInverseTextLease(db, origin, origin.connectionId, target, command.leases?.[0]);
  if (!release || !await persistText(db, origin, geometry, item, write.value, { legacyRoutes: legacyRouteSet })) return null;
  await advanceHead(db, origin, item.kind, item.id, "text", write.head);
  if (!await release()) return null;
  return { ids, kind: "objects" };
}

async function persistInverseGeometry(db: Db, origin: CommandOrigin, ids: string[], geometry: Map<string, GeometryObject>,
  legacyRouteSet: ReadonlySet<string> | undefined) {
  for (const target of ids) {
    const item = geometry.get(target)!;
    if (item.kind === "text") {
      const current = origin.textLayout?.(item.text, item.width);
      if (!current || !fitsTextLayoutV1(item, current)) return false;
      geometry.set(target, { ...item, height: current.height });
    }
  }
  const connectors = await affectedConnectors(db, origin);
  if (!connectors || !canProjectConnections(connectors, geometry, new Set(ids), legacyRouteSet)) return false;
  for (const target of ids) await persistGeometry(db, origin, geometry.get(target)!);
  return true;
}

type InverseWrite = Extract<ReturnType<typeof planUndo>, { status: "ready" }>["fields"][number];

async function applyInverseGeometry(
  db: Db, origin: CommandOrigin, geometry: Map<string, GeometryObject>, ids: string[],
  fields: readonly InverseWrite[], legacyRouteSet: ReadonlySet<string> | undefined,
): Promise<Effects | null> {
  for (const write of fields) {
    const [kind, target, field] = write.key.split(":") as [TargetKind, string, string];
    const item = geometry.get(target);
    const value = field === "position" ? point.safeParse(write.value) : size.safeParse(write.value);
    if (!item) return null;
    if (item.kind !== kind || !value.success) return null;
    geometry.set(target, { ...item, ...value.data });
    await advanceHead(db, origin, kind, target, field, write.head);
  }
  if (!await persistInverseGeometry(db, origin, ids, geometry, legacyRouteSet)) return null;
  return { ids, kind: "objects" };
}

async function applyInverseConnectors(
  db: Db, origin: CommandOrigin, ids: string[], fields: readonly InverseWrite[],
  dependencies: Readonly<Record<string, string>>,
): Promise<Effects | null> {
  const changed = new Map<string, Record<string, unknown>>();
  for (const write of fields) {
    const [kind, target, field] = write.key.split(":") as [TargetKind, string, string];
    const patch = { ...changed.get(target), [field]: write.value };
    changed.set(target, patch);
    await advanceHead(db, origin, kind, target, field, write.head);
  }
  for (const [target, patch] of changed)
    if (!await writeConnectorFields(db, origin, target, patch, dependencies)) return null;
  return { ids, kind: "connector" };
}

function inverseFieldType(fields: readonly HistoryField[]): InverseFieldType {
  if (fields[0]!.key.startsWith("connector:")) return "connector";
  if (fields.length === 1 && fields[0]!.key.endsWith(":text")) return "text";
  if (fields.length === 1 && /^sticky:[^:]+:colour$/.test(fields[0]!.key)) return "colour";
  return "geometry";
}

async function applyInverseFields(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"undo" | "redo">, history: HistoryRow,
): Promise<Effects | null> {
  const fields = history.inverse_state.fields;
  if (!fields?.length) return null;
  const fieldType = inverseFieldType(fields);
  const observed = await readInverseFieldHeads(db, origin, fields, fieldType);
  if (!observed || !exactHeads(command, observed.expected)) return null;
  const { heads, expected } = observed;
  const storedDependencies = z.record(z.string(), z.uuid()).safeParse(history.dependency_heads);
  if (!storedDependencies.success) return null;
  const dependencies = Object.entries(storedDependencies.data).map(([key, head]) => ({ key, head }));
  if (!await readInverseDependencyHeads(db, origin, dependencies, heads)) return null;
  const plan = planUndo({ ...origin, expiresAt: +history.expires_at, fields, dependencies, lifecycle: [] },
    { ...origin, now: +history.server_time, heads, objects: new Map() }, action.kind);
  if (plan.status !== "ready") return null;
  const legacyRoutes = history.inverse_state.legacyRoutes === undefined
    ? undefined : z.array(z.uuid()).safeParse(history.inverse_state.legacyRoutes);
  if (legacyRoutes && !legacyRoutes.success) return null;
  const legacyRouteSet = legacyRoutes ? new Set(legacyRoutes.data) : undefined;
  const ids = [...new Set(expected.map(({ id }) => id))];
  if (fieldType === "colour") return applyInverseColour(db, origin, ids, plan.fields[0]);
  if (fieldType === "connector") return applyInverseConnectors(db, origin, ids, plan.fields, storedDependencies.data);
  const geometry = await readGeometryObjects(db, origin);
  if (!geometry) return null;
  if (fieldType === "text") return applyInverseText(db, origin, command, geometry, ids, plan.fields[0], legacyRouteSet);
  return applyInverseGeometry(db, origin, geometry, ids, plan.fields, legacyRouteSet);
}

async function applyInverse(
  db: Db, origin: CommandOrigin, command: Command, action: Action<"undo" | "redo">,
): Promise<Effects | "history-expired" | null> {
  const { rows: [history] } = await db.query<HistoryRow>(
    `SELECT inverse_state,dependency_heads,expires_at,clock_timestamp() AS server_time FROM public.canvas_history_actions
     WHERE id=$1 AND actor_id=$2 AND tab_id=$3 AND board_id=$4 FOR UPDATE`,
    [action.historyActionId, origin.actorId, origin.tabId, origin.boardId],
  );
  if (!history) {
    const { rows: [marker] } = await db.query<{ pruned: boolean }>(
      "SELECT public.canvas_history_was_pruned($1,$2,$3,$4) AS pruned",
      [action.historyActionId, origin.actorId, origin.tabId, origin.boardId],
    );
    return marker?.pruned ? "history-expired" : null;
  }
  if (+history.server_time >= +history.expires_at) return "history-expired";
  if (action.kind === "redo" && !await isTopRedoAction(db, origin, action.historyActionId)) return null;
  if (history.inverse_state.copies) return applyInverseGroup(db, origin, command, action, history);
  if (history.inverse_state.creation)
    return applyInverseTextCreation(db, origin, command, history.inverse_state.creation, action.kind === "undo");
  return applyInverseFields(db, origin, command, action, history);
}

async function applyAction(
  db: Db, origin: CommandOrigin, command: Command, actionId: string,
): Promise<Effects | "history-expired" | null> {
  const action = command.action;
  switch (action.kind) {
    case "delete": return deleteSelection(db, origin, command, action, actionId);
    case "duplicate": return duplicateSelection(db, origin, command, action, actionId);
    case "create-sticky": return createSticky(db, origin, command, action, actionId);
    case "set-sticky-colour": return setStickyColour(db, origin, command, action, actionId);
    case "create-object": return createTextObject(db, origin, command, action, actionId);
    case "create-connector": return createConnector(db, origin, command, action, actionId);
    case "reorder-connector": return reorderConnector(db, origin, command, action, actionId);
    case "edit-connector": return editConnector(db, origin, command, action, actionId);
    case "transform-selection": return transformSelection(db, origin, command, action, actionId);
    case "replace-text": return replaceText(db, origin, command, action, actionId);
    case "undo":
    case "redo": return applyInverse(db, origin, command, action);
  }
}

type AuthorityFence = () => ReturnType<typeof admitTeamsOrigin>;
type ConnectionFence = () => ReturnType<typeof hasTeamsConnection>;

function commandHistoryFields(changed: Effects) {
  if (changed.inverse) return changed.inverse;
  const { copies, creation } = changed;
  if (copies) return copies.members.flatMap((member) => {
    const original = copies.originalHeads?.[member.id];
    return (original ? Object.keys(original) : copyFields(member.kind)).map((field) => ({
      key: `${member.kind}:${member.id}:${field}`, beforeHead: original?.[field] ?? "", afterHead: copies.head,
    }));
  });
  return textCreationFields.map((field) => ({
    key: `text:${creation!.target}:${field}`, beforeHead: field === "lifecycle" ? creation!.predecessor : creation!.head,
    afterHead: creation!.head,
  }));
}

function commandInverseState(changed: Effects, fields: ReturnType<typeof commandHistoryFields>) {
  if (changed.copies) return { copies: changed.copies };
  if (changed.creation) return { creation: changed.creation };
  return { fields, ...(changed.legacyRoutes ? { legacyRoutes: changed.legacyRoutes } : {}) };
}

async function recordCommandHistory(db: Db, origin: CommandOrigin, operationId: string, actionId: string, changed: Effects) {
  const fields = commandHistoryFields(changed);
  await db.query(
    `INSERT INTO public.canvas_history_actions(id,operation_id,actor_id,tab_id,board_id,affected_fields,
          predecessor_heads,action_heads,dependency_heads,inverse_state,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '30 days')`,
    [actionId,operationId,origin.actorId,origin.tabId,origin.boardId,JSON.stringify(fields.map(({ key }) => key)),
      Object.fromEntries(fields.map(({ key, beforeHead }) => [key, beforeHead])),
      Object.fromEntries(fields.map(({ key, afterHead }) => [key, afterHead])),
      Object.fromEntries((changed.dependencies ?? []).map(({ key, head }) => [key, head])),
      commandInverseState(changed, fields)],
  );
}

async function admitCommandTransaction(
  db: Db, origin: CommandOrigin, command: Command, digest: Buffer, authority: AuthorityFence, current: ConnectionFence,
): Promise<Result | null> {
  const { operationId, expectedBoardRevision } = command;
  await db.query("SET LOCAL transaction_timeout = '2s'");
  await db.query("SET LOCAL lock_timeout = '1s'");
  if (!await authority()) return denied;
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`commonfield:canvas-operation:${operationId}`]);
  const { rows: [board] } = await db.query<{ lifecycle_revision: string }>(
    "SELECT lifecycle_revision FROM public.boards WHERE id=$1 AND team_id=$2 AND deleted_at IS NULL FOR UPDATE", [origin.boardId, origin.teamId],
  );
  if (!board || !await current()) return denied;
  const { rows: [prior] } = await db.query<{ actor_id: string; team_id: string; board_id: string; digest_version: number;
    keyed_digest: Buffer; outcome: Outcome | null }>(
    `SELECT actor_id,team_id,board_id,digest_version,keyed_digest,outcome
       FROM public.canvas_operation_receipts WHERE operation_id=$1`, [operationId],
  );
  if (prior) {
    if (!await authority() || !await current() || prior.actor_id !== origin.actorId ||
        prior.team_id !== origin.teamId || prior.board_id !== origin.boardId) return denied;
    return prior.digest_version === digestVersion && prior.outcome && timingSafeEqual(prior.keyed_digest, digest)
      ? { ...prior.outcome, status: "already-committed" } : conflict;
  }
  if (board.lifecycle_revision !== expectedBoardRevision) return conflict;
  return null;
}

async function settleMissingTextLease(
  db: Db, origin: CommandOrigin, command: Command, authority: AuthorityFence, current: ConnectionFence,
): Promise<Result> {
  const { action } = command;
  // This is an ordered refusal, not editing authority. Receipt replay was
  // checked first under the operation and board fences. A known removed
  // target cannot acquire a lease, but the old intent can still settle.
  const [head] = command.preconditions;
  if (action.kind !== "replace-text" || command.leases !== undefined ||
      command.preconditions.length !== 1 || head?.id !== action.id || head.field !== "text") return denied;
  const retired = await db.query(
    `SELECT 1 FROM public.canvas_retained_group_ids r
         WHERE r.board_id=$1 AND r.object_id=$2 AND r.kind IN ('sticky','text')
           AND NOT EXISTS (SELECT 1 FROM public.stickies s WHERE s.board_id=$1 AND s.id=$2)
           AND NOT EXISTS (SELECT 1 FROM public.canvas_text_objects t WHERE t.board_id=$1 AND t.id=$2 AND t.is_live)
         UNION
         SELECT 1 FROM public.canvas_text_objects t
         WHERE t.board_id=$1 AND t.id=$2 AND NOT t.is_live`,
    [origin.boardId, action.id],
  );
  const known = retired.rowCount === 1 ||
    (await readRecentDeletionMarkers(db, origin.boardId)).some((item) =>
      item.id === action.id && (item.kind === "text" || item.kind === "sticky"));
  return known && await authority() && await current() ? conflict : denied;
}

async function readCommandUpserts(db: Db, origin: CommandOrigin, changed: Effects) {
  const text = changed.kind !== "connector" ? await readCanvasText(db, origin.boardId, origin.textLayout, changed.ids) : null;
  const upserts = [
    ...(changed.kind !== "connector" ? [...await readCanvasStickies(db, origin.boardId, changed.ids), ...(text?.objects ?? [])] : []),
    ...(changed.kind !== "objects" ? await readCanvasConnectors(db, origin.boardId, changed.ids) : []),
  ];
  return upserts;
}

async function updateCommandRedoStack(db: Db, origin: CommandOrigin, action: Command["action"], eventCursor: string) {
  if (action.kind === "undo") {
    await db.query(
      `INSERT INTO public.canvas_redo_stack(history_action_id,board_id,actor_id,tab_id,undo_cursor)
         VALUES($1,$2,$3,$4,$5)`, [action.historyActionId,origin.boardId,origin.actorId,origin.tabId,eventCursor],
    );
  } else if (action.kind === "redo") {
    await db.query("DELETE FROM public.canvas_redo_stack WHERE history_action_id=$1", [action.historyActionId]);
  } else {
    await db.query("DELETE FROM public.canvas_redo_stack WHERE board_id=$1 AND actor_id=$2 AND tab_id=$3",
      [origin.boardId,origin.actorId,origin.tabId]);
  }
}

async function recordCommand(db: Db, origin: CommandOrigin, command: Command, actionId: string, digest: Buffer, changed: Effects,
  { upserts, deletions }: { upserts: Awaited<ReturnType<typeof readCommandUpserts>>; deletions: Deletion[] }) {
  const { operationId, action, expectedBoardRevision } = command;
  const { rows: [cut] } = await db.query<{ canvas_event_cursor: string }>(
    `UPDATE public.boards SET canvas_event_cursor=canvas_event_cursor+1,canvas_snapshot_revision=canvas_snapshot_revision+1
       WHERE id=$1 RETURNING canvas_event_cursor`, [origin.boardId],
  );
  const eventCursor = cut!.canvas_event_cursor;
  await updateCommandRedoStack(db, origin, action, eventCursor);
  const outcome: Outcome = { operationId, affectedIds: changed.ids, eventCursor,
    committedRevisions: [...upserts.map((item) => ({ id: String(item!.id), revision: String(item!.version) })),
      ...deletions.map(({ id, revision }) => ({ id, revision }))],
    ...(changed.inverse || changed.creation || changed.copies ? { historyActionId: actionId } : {}) };
  await db.query(
    `INSERT INTO public.canvas_operation_receipts(operation_id,actor_id,team_id,board_id,operation_kind,
       digest_version,keyed_digest,board_revision,event_cursor,affected_ids,outcome) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [operationId,origin.actorId,origin.teamId,origin.boardId,action.kind,digestVersion,digest,expectedBoardRevision,eventCursor,changed.ids,outcome],
  );
  if (changed.inverse || changed.creation || changed.copies)
    await recordCommandHistory(db, origin, operationId, actionId, changed);
  const event = JSON.stringify({ contract: "teams-v1", boardId: origin.boardId, operationId, eventCursor, upserts, deletions });
  await db.query("INSERT INTO public.canvas_board_events(board_id,event_cursor,operation_id,payload) VALUES($1,$2,$3,$4)",
    [origin.boardId,eventCursor,operationId,Buffer.byteLength(event) <= 256 * 1024 ? event : null]);
  return outcome;
}

export async function executeTeamsBoardCommand(
  db: Db, source: CommandOrigin, input: unknown, afterCommit?: (upserts: readonly unknown[], deletions: readonly Deletion[]) => void,
  beforeCommit?: () => void,
): Promise<Result> {
  const parsed = teamsCommand.safeParse(input);
  if (!parsed.success) return conflict;
  const origin = { ...source, sessionDigest: Buffer.from(source.sessionDigest), digestKey: Buffer.from(source.digestKey) };
  const command = parsed.data;
  if (origin.boardId !== command.boardId || origin.digestKey.length !== 32) return denied;
  const { operationId, action, tabProof, expectedBoardRevision } = command;
  const digest = createHmac("sha256", origin.digestKey).update(JSON.stringify(canonical([
    digestVersion, operationId, origin.actorId, origin.teamId, origin.boardId, origin.tabId, expectedBoardRevision,
    action, [...command.preconditions].sort((a, b) => (a.id + a.field).localeCompare(b.id + b.field, "en")),
  ]))).digest();
  let committing = false;
  await db.query("BEGIN");
  try {
    const authority = () => admitTeamsOrigin(db, origin, true);
    const current = () => hasTeamsConnection(db, origin, origin.connectionId, tabProof);
    const earlyResult = await admitCommandTransaction(db, origin, command, digest, authority, current);
    if (earlyResult) return earlyResult;
    const leaseCurrent = () => action.kind !== "replace-text" || Boolean(command.leases?.[0]) &&
      hasTeamsTextLease(db, origin, origin.connectionId, action.id, command.leases![0]!);
    if (!await leaseCurrent()) return await settleMissingTextLease(db, origin, command, authority, current);
    const actionId = randomUUID();
    const changed = await applyAction(db, origin, command, actionId);
    if (changed === "history-expired") return { status: "history-expired" };
    if (!changed) return conflict;
    const upserts = await readCommandUpserts(db, origin, changed);
    const deletions = changed.deletions ?? [];
    if (upserts.length + deletions.length !== changed.ids.length || upserts.some((item) => !item)) return conflict;
    const outcome = await recordCommand(db, origin, command, actionId, digest, changed, { upserts, deletions });
    if (!await authority() || !await current() || !await leaseCurrent() ||
        !await renewTeamsOriginActivity(db, origin) || !origin.isOriginCurrent()) return denied;
    beforeCommit?.();
    committing = true;
    await db.query("COMMIT");
    if (!origin.isOriginCurrent()) return denied;
    afterCommit?.(upserts, deletions);
    return { ...outcome, status: "committed" };
  } catch (error) {
    if (!committing && error && typeof error === "object" && "code" in error &&
        ["23503", "23505", "23514"].includes(String(error.code))) return conflict;
    throw error;
  } finally {
    if (!committing) await db.query("ROLLBACK");
  }
}
