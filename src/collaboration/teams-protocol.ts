import { z } from "zod";
import { validateStickyText } from "../board-content/sticky-text.js";
import { presenceBoardCap, presenceProjectionCap } from "./teams-presence.js";

export const teamsProfile = "teams-v1";
export const dualProofProfile = "teams-v1-dual-proof";
const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const revision = z.string().regex(/^(0|[1-9]\d*)$/);
const proof = z.string().min(1);
const coordinate = z.number().min(-1_000_000).max(1_000_000).multipleOf(0.25);
const point = z.strictObject({ x: coordinate, y: coordinate });
const size = z.number().positive().multipleOf(0.25);
const field = z.strictObject({
  id, revision, head: proof,
  field: z.enum(["text", "position", "size", "colour", "endpoints", "route", "bends", "stroke", "tips",
    "zOrderKey", "lifecycle", "width", "style", "startTip", "endTip", "lineJumps"]),
});
const text = z.string().refine((value) => {
  const result = validateStickyText(value);
  return result.ok && result.value === value;
});
const object = z.object({
  id, boardId: id, text, x: coordinate, y: coordinate, width: size, height: size,
  version: revision, fields: z.array(field), sceneRank: revision.optional(),
  admission: z.enum(["current", "legacy-projected"]).optional(),
});
const canvasObject = z.discriminatedUnion("kind", [
  object.extend({ kind: z.literal("text"), canonicalLines: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])).min(1).max(2001).optional() }),
  object.extend({
    kind: z.literal("sticky"), colour: z.enum(["yellow", "pink", "blue", "green", "orange", "purple"]),
    creationAspectRatio: z.strictObject({ a: z.number().int().positive(), b: z.number().int().positive() }),
  }),
]);
const endpoint = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("attached"), objectId: id,
    anchor: z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }),
  }),
  z.strictObject({ kind: z.literal("free"), point }),
]);
const tip = z.enum(["none", "open-arrow", "filled-triangle", "circle"]);
export const connectorOrderKey = z.string().regex(/^(0|[1-9]\d*)$/);
const connector = z.object({
  id, boardId: id, start: endpoint, end: endpoint, width: z.union([z.literal(1.5), z.literal(3), z.literal(6)]),
  style: z.enum(["solid", "dashed", "dotted"]), startTip: tip, endTip: tip,
  lineJumps: z.boolean(), zOrderKey: connectorOrderKey, sceneRank: connectorOrderKey.optional(), version: revision, fields: z.array(field),
  route: z.enum(["straight", "elbow"]), bends: z.array(point),
}).refine((value) => value.route !== "straight" || value.bends.length <= 8);
const deletion = z.object({
  id, boardId: id, kind: z.enum(["sticky", "text", "connector", "board"]), revision,
  fields: z.array(field).length(4).optional(),
}).refine((marker) => !marker.fields || (marker.kind === "text" &&
  new Set(marker.fields.map((item) => item.field)).size === 4 &&
  marker.fields.every((item) => item.id === marker.id && ["lifecycle", "position", "size", "text"].includes(item.field))));
export const snapshotSchema = z.object({
  contract: z.literal(teamsProfile), board: z.object({
    boardId: id, teamId: id, title: z.string(), lifecycle: z.enum(["live", "deleted", "purged"]),
    lifecycleRevision: revision,
  }),
  textLayoutVersion: z.string().min(1).max(64).optional(),
  snapshotRevision: revision, eventCursor: revision, objects: z.array(canvasObject),
  connectors: z.array(connector), deleted: z.array(deletion),
});
const boardEvent = z.object({
  contract: z.literal(teamsProfile), boardId: id, eventCursor: revision, operationId: id.optional(),
  upserts: z.array(z.union([canvasObject, connector])), deletions: z.array(deletion),
});

export const tabGrantSchema = z.object({ tabId: id, proof });
const baseReady = z.strictObject({
  type: z.literal("subscription.ready"), connectionId: proof, writerEpoch: revision, eventCursor: revision,
});
const dualReady = baseReady.extend({ commandProof: proof });
const commonFrames = [
  z.strictObject({ type: z.literal("board.committed"), event: boardEvent }),
  z.strictObject({ type: z.literal("presence.changed"), participants: z.array(z.object({
    actorId: id, connectionId: proof, displayName: z.string(), tabLabel: z.string().optional(),
    cursor: point.optional(), editingObjectId: id.optional(),
  })).max(presenceBoardCap) }),
  z.strictObject({
    type: z.literal("lease.changed"), objectId: id, ownerConnectionId: proof.nullable(),
    ownerDisplayName: z.string().nullable().optional(), expiresAt: z.iso.datetime({ offset: true }).optional(),
  }),
  z.strictObject({ type: z.literal("resync.required"), reason: z.enum(["gap", "backpressure"]), eventCursor: revision }),
  z.strictObject({ type: z.literal("authority.invalidated"), reason: z.enum(["session", "membership", "board", "epoch", "database"]) }),
  z.strictObject({ type: z.literal("session.pong") }),
] as const;
const baseFrames = z.discriminatedUnion("type", [baseReady, ...commonFrames]);
const dualFrames = z.discriminatedUnion("type", [dualReady, ...commonFrames]);
const frameEncoder = new TextEncoder();

export type TeamsSnapshot = z.infer<typeof snapshotSchema>;
export type TeamsBoardEvent = z.infer<typeof boardEvent>;

export function decodeTeamsFrame(profile: string, input: unknown) {
  if (profile !== teamsProfile && profile !== dualProofProfile) return null;
  let value = input;
  if (typeof input === "string") {
    try { value = JSON.parse(input) as unknown; } catch { return null; }
  }
  const frame = (profile === dualProofProfile ? dualFrames : baseFrames).safeParse(value);
  if (!frame.success) return null;
  if (frame.data.type === "presence.changed") {
    const wire = typeof input === "string" ? input : JSON.stringify(frame.data);
    if (frameEncoder.encode(wire).byteLength > presenceProjectionCap) return null;
  }
  return frame.data;
}

const presenceInput = z.strictObject({
  type: z.literal("presence"),
  cursor: point.optional(),
  editingObjectId: id.optional(),
});

// A client editing candidate can never establish lease ownership.
export function decodeTeamsPresenceInput(profile: string, wire: string) {
  if (profile !== dualProofProfile || frameEncoder.encode(wire).byteLength > 2048) return null;
  try {
    const input = presenceInput.safeParse(JSON.parse(wire));
    return input.success ? input.data : null;
  } catch {
    return null;
  }
}
