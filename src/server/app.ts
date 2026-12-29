import { expireInvitations } from "../access-control/delivery-recovery.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { assertInstalledUnit4Schema } from "./installed-schema.js";
import { createSocketSessionWatch } from "./socket-session-watch.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import argon2 from "argon2";
import type { Pool, PoolClient } from "pg";
import type WebSocket from "ws";
import type { RawData } from "ws";
import { lockWriterGeneration, type TeamsBoardOrigin, type TeamsOriginDenial } from "./teams-position-authority.js";
import { notifyAuthorizedBoardCut, readAuthorizedTeamsReceipt, readAuthorizedTeamsSnapshot, readRecentDeletionMarkers } from "./teams-board-state.js";
import { boardTeam, executeLifecycle, lifecycleCommand, listBoards, lockBoardRole, readLifecycleOutcome } from "./board-lifecycle.js";
import { canPersistOrderedStickyPosition, executeTeamsBoardCommand, teamsCommand } from "./teams-board-command.js";
import { createdStickyFields, lockLegacyCanvasWrite, publishLegacyCanvasWrite } from "../collaboration/legacy-canvas-cut.js";
import { reservedForLegacySticky } from "../collaboration/canvas-group-copies.js";
import { acceptTeamsContinuity, applyTeamsTextLease, deliverTeamsConnection, issueTeamsTabGrant, retireTeamsConnectionLeases, hasTeamsConnection, hasTeamsTextLease, type TeamsDeliveryFailure } from "./teams-tab-lease.js";
import { decodeTeamsPresenceInput, dualProofProfile } from "../collaboration/teams-protocol.js";
import { TeamsPresence, presenceBoardCap, type PresenceConnection } from "../collaboration/teams-presence.js";
import { z } from "zod";
import {
  decideLookupQuota,
  normalizeEmail,
  validatePassword,
} from "../access-control/policies.js";
import { validateStickyText } from "../board-content/sticky-text.js";
import { createVerifiedTextLayoutV1, interRegularSubsets } from "../board-content/text-layout-v1.js";
import { operationBinding } from "../collaboration/protocol.js";
import { generateUniqueSecret } from "../access-control/unique-secret.js";
import {
  openInvitationSecret,
  sealInvitationSecret,
  type InvitationEnvelopeContext,
} from "../access-control/invitation-envelope.js";
import {
  buildInvitationMessage,
  deliveryRetryDecision,
} from "../access-control/delivery-policy.js";
import { buildInvitationUrl } from "../access-control/invitation-url.js";
import type { StructuredLogger } from "../shared/structured-logger.js";
import { validateBootstrapOperatorRecord, normalizeBootstrapTeamName, type BootstrapOperatorRecord, type readinessResponse } from "./runtime-config.js";
import {
  GenerationDeliveryRegistry,
  type GenerationSubscription,
} from "../collaboration/generation-delivery.js";
import { fileURLToPath } from "node:url";
import {
  isRequestOriginAllowed,
} from "./public-origin.js";

const BOOTSTRAP = z
  .object({
    teamName: z.string().refine(value => normalizeBootstrapTeamName(value) !== null)
      .transform(value => normalizeBootstrapTeamName(value)!),
  })
  .strict();
const LOGIN = z.object({ email: z.string().max(320).trim().pipe(z.email()), password: z.string().max(256) });
// A discarded random input was hashed with the normal account parameters.
const dummyLoginHash = "$argon2id$v=19$m=65536,t=3,p=1$qSeori7T1YzJX4ItHREVag$nSzm0U3bmmWglrZxrSLIgVZIOHuiMbeto6ypNpyVm68";
const legacyLeaseSchema = z.strictObject({
  tabProof: z.string().min(1).max(128),
  proof: z.strictObject({
    leaseId: z.uuid(), token: z.string().min(1).max(128),
    connectionId: z.string().min(1).max(128), writerEpoch: z.string().regex(/^[1-9]\d{0,18}$/),
  }),
});
const canonicalUuid = z.uuid().transform(id => id.toLowerCase());
const MUTATION = z.object({
  operationId: canonicalUuid,
  text: z.string(),
  expectedVersion: z.number().int().min(0),
});
const SPATIAL_MUTATION = MUTATION.extend({
  stickyId: canonicalUuid.optional(),
  legacySpatialTab: z.string().max(112).optional(),
  operationKind: z.enum(["create", "text", "position", "color"]).optional(),
  color: z
    .enum(["yellow", "pink", "blue", "green", "orange", "purple"])
    .default("yellow"),
  x: z
    .number()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((value) => Number.isInteger(value * 4)),
  y: z
    .number()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((value) => Number.isInteger(value * 4)),
});
const INVITE = z.object({
  email: z.email(),
  role: z.enum(["administrator", "member"]),
});
const ACCEPT = z.object({
  token: z.string().min(32),
  email: z.email(),
  displayName: z.string().min(1).max(100).optional(),
  password: z.string().optional(),
});

function isWriterOwnershipError(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "writer_ownership_lost";
}

function accessFailureStatus(code: string): 401 | 404 {
  return code === "authentication_required" ? 401 : 404;
}

function writerPermitExpired(
  permitGeneration: bigint | null | undefined,
  currentGeneration: bigint | null | undefined,
): boolean {
  return (
    permitGeneration !== undefined && currentGeneration !== permitGeneration
  );
}
const digest = (value: string) => createHash("sha256").update(value).digest();
const hashPassword = (password: string) =>
  argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32,
    salt: randomBytes(16),
  });

type Auth = { userId: string; csrf: Buffer; csrfToken: string; sessionDigest: Buffer };
// Recover the same token for each tab without persisting the session secret.
function sessionCsrf(session: string): string {
  return createHmac("sha256", session).update("commonfield:session-csrf:v1").digest("base64url");
}
function validCsrf(auth: Auth, token: string): boolean {
  const candidate = digest(token);
  return candidate.equals(digest(auth.csrfToken)) || candidate.equals(auth.csrf);
}
async function authenticate(
  request: FastifyRequest,
  pool: Pool,
): Promise<Auth | null> {
  const offered = request.headers["sec-websocket-protocol"];
  const cookieHeader = request.headers.cookie;
  const headerSession =
    typeof cookieHeader === "string"
      ? cookieHeader
          .split(";")
          .map((value) => value.trim())
          .find((value) => value.startsWith("commonfield_session="))
          ?.slice("commonfield_session=".length)
      : undefined;
  const raw =
    request.cookies?.["commonfield_session"] ??
    headerSession ??
    (typeof offered === "string" && offered.startsWith("commonfield-session.")
      ? offered.slice("commonfield-session.".length)
      : undefined);
  if (!raw) return null;
  const result = await pool.query<{ user_id: string; csrf_digest: Buffer }>(
    "SELECT user_id,csrf_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp()",
    [digest(raw)],
  );
  if (!result.rows[0]) return null;
  return {
    userId: result.rows[0].user_id,
    csrf: result.rows[0].csrf_digest,
    csrfToken: sessionCsrf(raw),
    sessionDigest: digest(raw),
  };
}
function protectedMutation(
  request: FastifyRequest,
  auth: Auth,
  canonicalOrigin: string,
): boolean {
  const origin = request.headers.origin;
  return (
    typeof origin === "string" &&
    isRequestOriginAllowed(origin, canonicalOrigin) &&
    typeof request.headers["x-csrf-token"] === "string" &&
    validCsrf(auth, request.headers["x-csrf-token"])
  );
}

function protectedWebSocket(
  request: FastifyRequest,
  auth: Auth,
  canonicalOrigin: string,
): boolean {
  if (!isRequestOriginAllowed(request.headers.origin, canonicalOrigin))
    return false;
  const offered = request.headers["sec-websocket-protocol"];
  if (typeof offered !== "string") return false;
  const csrf = offered
    .split(",")
    .map((value) => value.trim())
    .find((value) => value.startsWith("commonfield-csrf."))
    ?.slice("commonfield-csrf.".length);
  return Boolean(csrf && validCsrf(auth, csrf));
}

type ManagedSocket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
};
function teamsSocketCloseCode(reason: string) {
  switch (reason) {
    case "session_invalid": return 4401;
    case "board_not_found": return 1008;
    case "request_protection_failed":
    case "membership_revoked": return 4403;
    default: return 1013;
  }
}

// Match ws RawData's existing default string conversion, not a new frame codec.
// In particular, ArrayBuffer stays non-JSON and Buffer[] stays comma-separated.
function socketMessageText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return data.join(",");
  return Object.prototype.toString.call(data);
}

export function createApp(
  pool: Pool,
  options: {
    requireInstalledSchema?: boolean;
    socketSessionPool?: Pick<Pool, "query">;
    bootstrapOperatorRecord?: BootstrapOperatorRecord;
    terminateSubscription?: (socket: ManagedSocket) => Promise<void>;
    isWriterReady?: () => boolean;
    writerGeneration?: () => bigint | null;
    writerNonce?: () => string | null;
    onAuthorityLoss?: (listener: () => void) => void;
    secureCookies?: boolean;
    beforeMutationCommit?: () => Promise<void>;
    snapshotDiagnostic?: (request: FastifyRequest, category: string) => void;
    generateSecret?: () => string;
    secretRetryAttempts?: number;
    readiness?: () =>
      | ReturnType<typeof readinessResponse>
      | Promise<ReturnType<typeof readinessResponse>>;
    logger?: StructuredLogger;
    webRoot?: string;
    publicOrigin?: string;
    invitationEnvelopeKey?: string | Buffer;
    receiptDigestKey?: Buffer;
    boardRetentionDays?: number;
    loginAttemptKey?: Buffer;
    loginLimits?: { identityLimit?: number; identitySeconds?: number; globalLimit?: number; globalSeconds?: number };
    deliveryTransport?: "local_capture" | "smtp";
    deliverInvitation?: (input: {
      messageId: string;
      to: string;
      subject: string;
      text: string;
      html: string;
    }) => Promise<"sent" | "failed" | "uncertain">;
  } = {},
) {
  const app = Fastify({ logger: false });
  const sessionWatch = options.socketSessionPool && createSocketSessionWatch(options.socketSessionPool);
  if (sessionWatch) app.addHook("onClose", async () => { sessionWatch.close(); });
  if (options.requireInstalledSchema) app.addHook("onReady", async () => assertInstalledUnit4Schema(pool));
  const receiptDigestKey = options.receiptDigestKey?.length === 32 ? Buffer.from(options.receiptDigestKey) : undefined;
  function spatialTabTag(session: Buffer, boardId: string, revision: string, nonce: string) {
    return createHmac("sha256", receiptDigestKey!).update("legacy-spatial-tab/v1\0")
      .update(JSON.stringify([session.toString("hex"), boardId, revision, nonce])).digest();
  }
  const boardRetentionDays = options.boardRetentionDays ?? 30;
  if (!Number.isInteger(boardRetentionDays) || boardRetentionDays < 1 || boardRetentionDays > 30)
    throw new Error("invalid_board_retention_days");
  const loginKey = options.loginAttemptKey ? Buffer.from(options.loginAttemptKey) : randomBytes(32);
  const loginLimits = { identityLimit: 5, identitySeconds: 900, globalLimit: 120, globalSeconds: 60, ...options.loginLimits };
  if (loginKey.length !== 32 || [loginLimits.identityLimit, loginLimits.identitySeconds, loginLimits.globalLimit, loginLimits.globalSeconds]
    .some((value, i) => !Number.isInteger(value) || value < 1 || value > [100, 86400, 1000, 3600][i]!))
    throw new Error("invalid_login_attempt_policy");
  let activePasswordChecks = 0;
  const generateSecret =
    options.generateSecret ?? (() => randomBytes(32).toString("base64url"));
  const secretRetryAttempts = options.secretRetryAttempts ?? 4;
  const publicOrigin = options.publicOrigin ?? "http://127.0.0.1:4412";
  const webRoot = options.webRoot ?? fileURLToPath(new URL("../../../web", import.meta.url));
  let textLayout: Promise<Awaited<ReturnType<typeof createVerifiedTextLayoutV1>> | undefined> | undefined;
  const loadTextLayout = () => textLayout ??= Promise.all(interRegularSubsets.map(async (subset) =>
    Uint8Array.from(await readFile(join(webRoot, "text-layout", subset + ".ttf"))).buffer,
  )).then(createVerifiedTextLayoutV1).catch(() => undefined);
  // Production startup supplies the mandatory validated loader result. Factory
  // callers may omit it for unrelated routes; bootstrap then fails closed.
  const bootstrapRecord = options.bootstrapOperatorRecord === undefined ? null :
    validateBootstrapOperatorRecord(options.bootstrapOperatorRecord);
  const capturePermit = () => ({ generation: options.writerGeneration?.(), nonce: options.writerNonce?.() });
  type Permit = ReturnType<typeof capturePermit>;
  const ownsPermit = (permit: Permit) =>
    permit.generation !== null && permit.generation === options.writerGeneration?.() &&
    permit.nonce === options.writerNonce?.() && (!options.isWriterReady || options.isWriterReady());
  const permits = new WeakMap<PoolClient, Permit>();
  const committed = new WeakSet<PoolClient>();
  const httpPermits = new WeakMap<FastifyRequest, Permit>();
  const protectedErrorResponses = new WeakSet<FastifyRequest>();
  const legacyLeaseResponses = new WeakSet<FastifyRequest>();
  const httpConnectionChecks = new WeakMap<FastifyRequest, () => boolean>();
  type TeamsConnection = Extract<Awaited<ReturnType<typeof acceptTeamsContinuity>>, { ready: unknown }>;
  const teamsConnections = new Map<string, TeamsConnection>();
  // A successful recovery snapshot can request a fresh disposable projection
  // for exactly its current connection. No participant or lease data is cached here.
  const presenceRefreshes = new WeakSet<TeamsConnection>();
  const teamTabs = new Map<string, string>();
  const presence = new TeamsPresence();
  type PresenceDrop = "capacity" | "update_refused" | "stale_projection" | "cursor_omitted" |
    "roster_omitted" | "peer_overflow" | "row_overflow" | "socket_pressure";
  const presenceDrops = new Map<PresenceDrop, number>();
  function notePresenceDrop(reason: PresenceDrop) {
    const count = Math.min(Number.MAX_SAFE_INTEGER, (presenceDrops.get(reason) ?? 0) + 1);
    presenceDrops.set(reason, count);
    // Aggregate disposable drops with sparse content-free cumulative receipts.
    if (count === 1 || count % 128 === 0) {
      try {
        options.logger?.event("subscription.lifecycle", { result: "presence_dropped", errorCode: reason, count });
      } catch {
        // A disposable diagnostic cannot fail protected delivery.
      }
    }
  }
  const presenceConnection = ({ origin, ready }: TeamsConnection): PresenceConnection => ({
    boardId: origin.boardId, actorId: origin.actorId, tabId: origin.tabId,
    sessionId: origin.sessionDigest.toString("hex"), connectionId: ready.connectionId,
    writerEpoch: origin.writerGeneration, displayName: "",
  });
  const currentTeamsPeer = (peer: TeamsConnection) => {
    const key = digest(peer.ready.commandProof).toString("hex");
    return teamsConnections.get(key) === peer && teamTabs.get(peer.origin.tabId) === key &&
      peer.origin.isOriginCurrent();
  };
  const cursorFrame = z.strictObject({ type: z.literal("presence.update"), cursor: z.strictObject({
    x: z.number().min(-1_000_000).max(1_000_000),
    y: z.number().min(-1_000_000).max(1_000_000),
  }).nullable() });
  const closeTeamsConnections = new Map<string, (reason: TeamsDeliveryFailure | 'board_not_found') => void>();
  let leaseCleanups = 0;
  const closeTeams = (match: (connection: TeamsConnection) => boolean, reason: TeamsDeliveryFailure | 'board_not_found') => {
    for (const [key, connection] of teamsConnections)
      if (match(connection)) closeTeamsConnections.get(key)?.(reason);
  };
  const ownershipFailure = () => Object.assign(new Error("writer_ownership_lost"), { statusCode: 503, code: "writer_ownership_lost" });
  async function commitOwned(client: PoolClient) {
    const permit = permits.get(client);
    if (!permit || !ownsPermit(permit)) throw ownershipFailure();
    await client.query("COMMIT");
    committed.add(client);
    if (!ownsPermit(permit)) throw ownershipFailure();
  }
  async function rollbackUncommitted(client: PoolClient) {
    if (!committed.has(client)) await client.query("ROLLBACK");
  }

  app.addHook("onRequest", async (request) => {
    // PostgreSQL compares UUID values, but registry and delivery keys are strings.
    const params = request.params as Record<string, unknown> | undefined;
    if (params) for (const key of ["teamId", "boardId", "userId", "stickyId", "operationId"]) {
      const id = canonicalUuid.safeParse(params[key]);
      if (id.success) params[key] = id.data;
    }
    if (request.url.startsWith("/api/") && request.url.split("?")[0] !== "/api/ready")
      httpPermits.set(request, capturePermit());
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const permit = httpPermits.get(request);
    const connectionCurrent = httpConnectionChecks.get(request);
    const protectedPayload = reply.statusCode < 400 || protectedErrorResponses.has(request);
    if (protectedPayload && connectionCurrent && !connectionCurrent()) {
      if (legacyLeaseResponses.has(request)) {
        reply.code(503).type("application/json");
        return JSON.stringify({ code: "operation_outcome_unknown" });
      }
      reply.code(403).type("application/json");
      return JSON.stringify({ code: "connection_unavailable" });
    }
    if (!permit || !protectedPayload || ownsPermit(permit)) return payload;
    reply.removeHeader("set-cookie").code(503).type("application/json");
    return JSON.stringify({ code: "writer_ownership_lost" });
  });
  app.setErrorHandler((error: Error & { code?: string }, _request, reply) => {
    if (error.code === "writer_ownership_lost") return reply.code(503).send({ code: error.code });
    return reply.send(error);
  });
  const beginAuthorityTransaction = async (
    client: PoolClient,
    permit = capturePermit(),
  ) => {
    if (!ownsPermit(permit)) return false;
    await client.query("BEGIN");
    committed.delete(client);
    permits.set(client, permit);
    const fenced = await lockWriterGeneration(client, permit.generation, permit.nonce);
    if (!fenced) if (!committed.has(client)) await client.query("ROLLBACK");
    return fenced;
  };
  const deliverySettlements = new Map<string, { invitationId: string; permit: Permit; recover: boolean }>();
  async function sweepInvitations(permit: Permit) {
    const client = await pool.connect();
    let discard = false;
    try {
      if (!(await beginAuthorityTransaction(client, permit))) return;
      await expireInvitations(client);
      const reconciled: string[] = [];
      for (const [attempt, pending] of deliverySettlements) {
        if (!pending.recover) continue;
        if (pending.permit.generation !== permit.generation || pending.permit.nonce !== permit.nonce) {
          // The new writer's startup recovery owns older attempts.
          deliverySettlements.delete(attempt);
          continue;
        }
        await client.query(
          `WITH changed AS (
                   UPDATE invitations SET delivery_status='uncertain'
                   WHERE id=$1 AND status='pending' AND delivery_status='queued' AND current_delivery_attempt_id=$2
                     AND EXISTS (SELECT 1 FROM invitation_delivery_attempts WHERE id=$2 AND invitation_id=$1 AND status='sending')
                   RETURNING id
                 )
                 UPDATE invitation_delivery_attempts a SET status='uncertain',outcome_code='completion_uncertain',completed_at=clock_timestamp()
                 FROM changed WHERE a.id=$2 AND a.invitation_id=changed.id AND a.status='sending'`,
          [pending.invitationId, attempt],
        );
        reconciled.push(attempt);
        if (reconciled.length === 8) break;
      }
      await commitOwned(client);
      for (const attempt of reconciled) deliverySettlements.delete(attempt);
    } catch {
      if (!committed.has(client)) await client.query("ROLLBACK").catch(() => { discard = true; });
    } finally {
      client.release(discard);
    }
  }
  if (options.isWriterReady) {
    let timer: ReturnType<typeof setInterval>;
    let sweep: Promise<void> | undefined;
    app.addHook("onReady", async () => {
      timer = setInterval(() => {
        if (sweep !== undefined || !options.isWriterReady?.()) return;
        const permit = capturePermit();
        sweep = sweepInvitations(permit)
          .catch(() => {}).finally(() => { sweep = undefined; });
      }, 30_000);
      timer.unref();
    });
    app.addHook("onClose", async () => {
      clearInterval(timer);
      await sweep;
    });
  }
  type InvitationRecord = {
    id: string;
    team_id: string;
    email: string;
    role: "member" | "administrator";
    status: "pending" | "accepted" | "revoked" | "expired";
    expires_at: Date | string;
    secret_envelope: Buffer | null;
    delivery_status:
      | "not_requested"
      | "queued"
      | "sent"
      | "failed"
      | "uncertain";
    delivery_attempts?: number;
    current_delivery_attempt_id?: string | null;
    current_attempt_generation?: number | null;
    delivery_transport?: "local_capture" | "smtp" | null;
  };
  const invitationContext = (
    row: InvitationRecord,
    canonicalOrigin = publicOrigin,
  ): InvitationEnvelopeContext => ({
    invitationId: row.id,
    teamId: row.team_id,
    email: row.email,
    role: row.role,
    expiresAt: new Date(row.expires_at).toISOString(),
    canonicalOrigin,
  });
  const openRetainedInvitationSecret = (row: InvitationRecord): string => {
    if (!row.secret_envelope || !options.invitationEnvelopeKey)
      throw new Error("invitation_envelope_invalid");
    return openInvitationSecret(row.secret_envelope, invitationContext(row), options.invitationEnvelopeKey);
  };
  async function settleTerminalInvitationDelivery(
    client: PoolClient,
    invitationIds: string[],
  ): Promise<void> {
    if (!invitationIds.length) return;
    await client.query(
      "UPDATE invitation_delivery_attempts a SET status='uncertain',outcome_code='uncertain',completed_at=clock_timestamp() FROM invitations i WHERE i.id=ANY($1::uuid[]) AND a.id=i.current_delivery_attempt_id AND a.status='sending'",
      [invitationIds],
    );
  }

  const invitationDto = (row: InvitationRecord, disclose: boolean) => {
    const expired =
      row.status === "pending" &&
      new Date(row.expires_at).getTime() <= Date.now();
    let invitationUrl: string | undefined;
    if (
      disclose &&
      !expired &&
      row.status === "pending" &&
      row.secret_envelope &&
      options.invitationEnvelopeKey
    ) {
      try {
        invitationUrl = buildInvitationUrl(
          publicOrigin,
          openRetainedInvitationSecret(row),
        );
      } catch {
        // Old or unreadable envelopes remain visible without redisclosing a secret.
      }
    }
    return {
      invitationId: row.id,
      deliveryTransport: row.delivery_transport ?? null,
      ...(row.current_delivery_attempt_id && row.current_attempt_generation != null && { currentAttempt: { id: row.current_delivery_attempt_id, generation: row.current_attempt_generation } }),
      email: row.email,
      role: row.role,
      lifecycleStatus: expired ? "expired" : row.status,
      deliveryStatus:
        row.delivery_status === "not_requested"
          ? "unsent"
          : row.delivery_status,
      ...(invitationUrl ? { invitationUrl } : {}),
    };
  };
  const lookupHeaders = {
    "cache-control": "no-store",
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
  };
  const readInvitationInventory = (client: PoolClient, teamId: string) =>
    client.query<InvitationRecord>(
      "SELECT i.id,i.team_id,i.email,i.role,i.status,i.expires_at,CASE WHEN i.status='pending' AND i.expires_at>clock_timestamp() THEN i.secret_envelope END AS secret_envelope,i.delivery_status,i.delivery_attempts,i.current_delivery_attempt_id,a.generation AS current_attempt_generation,a.transport delivery_transport FROM invitations i LEFT JOIN invitation_delivery_attempts a ON a.id=i.current_delivery_attempt_id WHERE i.team_id=$1 ORDER BY i.created_at,i.id FOR SHARE OF i",
      [teamId],
    );
  const lockLookupAdmin = async (client: PoolClient, auth: Auth, teamId: string) => {
    const session = await client.query(
      "SELECT id_digest FROM sessions WHERE id_digest=$1 AND user_id=$2 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
      [auth.sessionDigest, auth.userId],
    );
    if (!session.rowCount) return false;
    const member = await client.query(
      "SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2 AND role='administrator' AND status='active' FOR SHARE",
      [teamId, auth.userId],
    );
    return Boolean(member.rowCount);
  };
  const auditLookup = (client: PoolClient, actor: string, team: string | null, outcome: "allowed" | "denied" | "throttled") =>
    client.query("INSERT INTO invitation_lookup_audit (actor_id,team_id,outcome) VALUES ($1,$2,$3)", [actor, team, outcome]);
  async function readLookupDecision(client: PoolClient, auth: Auth, teamId: string) {
    const { rows: [clock] } = await client.query<{ watermark_ms: string }>(
      "SELECT watermark_ms FROM invitation_lookup_clock WHERE singleton=true FOR UPDATE",
    );
    if (!clock) throw new Error("invitation_lookup_clock_missing");
    const { rows: [prior] } = await client.query<{ last_trusted_ms: string; charged_ms: string[] }>(
      "SELECT last_trusted_ms,charged_ms FROM invitation_lookup_quota WHERE actor_id=$1 AND team_id=$2 FOR UPDATE",
      [auth.userId, teamId],
    );
    const { rows: [time] } = await client.query<{ now_ms: string }>(
      "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms",
    );
    const decision = decideLookupQuota({
      eligible: true,
      trustedNowMs: Number(time?.now_ms),
      globalWatermarkMs: Number(clock.watermark_ms),
      lastTrustedTimeMs: Number(prior?.last_trusted_ms ?? 0),
      chargedAtMs: prior ? prior.charged_ms.map(Number) : [],
    });
    return decision;
  }
  async function chargeLookup(
    client: PoolClient,
    auth: Auth,
    teamId: string,
    decision: Extract<ReturnType<typeof decideLookupQuota>, { kind: "allowed" | "throttled" }>,
  ) {
    const state = decision.proposal;
    await client.query("UPDATE invitation_lookup_clock SET watermark_ms=$1 WHERE singleton=true", [state.globalWatermarkMs]);
    await client.query(
      "INSERT INTO invitation_lookup_quota (actor_id,team_id,last_trusted_ms,charged_ms) VALUES ($1,$2,$3,$4) ON CONFLICT (actor_id,team_id) DO UPDATE SET last_trusted_ms=EXCLUDED.last_trusted_ms,charged_ms=EXCLUDED.charged_ms",
      [auth.userId, teamId, state.lastTrustedTimeMs, state.chargedAtMs],
    );
    await auditLookup(client, auth.userId, teamId, decision.kind);
  }
  async function discloseChargedInvitations(client: PoolClient, auth: Auth, teamId: string, reply: FastifyReply, permit: Permit) {
    // A completed charge survives a failed redisclosure. Lock and read again
    // so revocation or expiration between the two transactions can deny it.
    if (!(await beginAuthorityTransaction(client, permit))) {
      reply.code(503).send({ code: "writer_ownership_lost" });
      return null;
    }
    if (!(await lockLookupAdmin(client, auth, teamId))) {
      await auditLookup(client, auth.userId, null, "denied");
      await commitOwned(client);
      reply.code(404).send({ code: "team_not_found" });
      return null;
    }
    await expireInvitations(client, { teamId });
    const fresh = await readInvitationInventory(client, teamId);
    const response = fresh.rows.map((row) => invitationDto(row, true));
    if (!(await commitActivity(client, auth, reply))) return null;
    if (permit.generation !== options.writerGeneration?.() || permit.nonce !== options.writerNonce?.()) {
      reply.code(503).send({ code: "writer_ownership_lost" });
      return null;
    }
    return response;
  }
  const lookupInvitations = async (auth: Auth, teamId: string, reply: FastifyReply, permit: Permit) => {
    reply.headers(lookupHeaders);
    const client = await pool.connect().catch(() => null);
    if (!client) return reply.code(503).send({ code: "invitation_lookup_unavailable" });
    let discard = false;
    try {
      if (!(await beginAuthorityTransaction(client, permit)))
        return reply.code(503).send({ code: "writer_ownership_lost" });
      if (!(await lockLookupAdmin(client, auth, teamId))) {
        await auditLookup(client, auth.userId, null, "denied");
        await commitOwned(client);
        return reply.code(404).send({ code: "team_not_found" });
      }
      await expireInvitations(client, { teamId });
      const inventory = await readInvitationInventory(client, teamId);
      if (!options.invitationEnvelopeKey || !inventory.rows.some((row) =>
        row.status === "pending" && row.secret_envelope && new Date(row.expires_at).getTime() > Date.now()
      )) {
        await auditLookup(client, auth.userId, teamId, "denied");
        if (!(await commitActivity(client, auth, reply))) return reply;
        return inventory.rows.map((row) => invitationDto(row, false));
      }
      const decision = await readLookupDecision(client, auth, teamId);
      if (decision.kind !== "allowed" && decision.kind !== "throttled") {
        await auditLookup(client, auth.userId, teamId, "denied");
        await commitOwned(client);
        return reply.code(503).send({ code: "invitation_lookup_unavailable" });
      }
      await chargeLookup(client, auth, teamId, decision);
      await commitOwned(client);
      if (decision.kind === "throttled")
        return reply.header("retry-after", String(decision.retryAfterSeconds)).code(429).send({ code: "lookup_rate_limited" });

      const disclosed = await discloseChargedInvitations(client, auth, teamId, reply, permit);
      return disclosed ?? reply;
    } catch (error) {
      if (isWriterOwnershipError(error)) {
        await rollbackUncommitted(client);
        throw error;
      }
      try {
        await rollbackUncommitted(client);
      } catch {
        discard = true;
        return reply.code(503).send({ code: "invitation_lookup_unavailable" });
      }
      return reply.code(503).send({ code: "invitation_lookup_unavailable" });
    } finally {
      client.release(discard);
    }
  };
  const deliveryAttemptConflict = (
    row: InvitationRecord | undefined,
    uncertainResendConfirmed: boolean,
  ) => {
    if (row?.status !== "pending" || !row.secret_envelope || new Date(row.expires_at).getTime() <= Date.now())
      return "invitation_not_deliverable";
    const decision = deliveryRetryDecision(
      row.delivery_status,
      uncertainResendConfirmed,
    );
    if (decision === "confirmation_required")
      return "uncertain_resend_confirmation_required";
    if (decision === "not_eligible") return "delivery_not_eligible";
    return undefined;
  };
  const uniqueSecret = (
    table: "sessions" | "invitations",
    client: Pick<Pool, "query"> | PoolClient = pool,
  ) =>
    generateUniqueSecret({
      attempts: secretRetryAttempts,
      generate: generateSecret,
      digestExists: async (candidate) =>
        Boolean(
          (
            await client.query(
              `SELECT 1 FROM ${table} WHERE ${table === "sessions" ? "id_digest" : "token_digest"}=$1`,
              [candidate],
            )
          ).rowCount,
        ),
    });
  const deliveryClaimFailure = (error: unknown, reply: FastifyReply) => {
    if ((error as { code?: string }).code === "23505")
      return reply.code(409).send({ code: "delivery_not_eligible" });
    throw error;
  };
  const sendInvitation = async (
    message: Parameters<NonNullable<typeof options.deliverInvitation>>[0],
  ): Promise<"sent" | "failed" | "uncertain"> => {
    try {
      return await options.deliverInvitation!(message);
    } catch {
      return "uncertain";
    }
  };
  async function commitActivity(
    client: PoolClient, auth: Auth, reply: FastifyReply,
  ): Promise<boolean> {
    const renewed = await renewSession(client, auth.sessionDigest);
    if (!renewed.allowed) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(401).send({ code: "authentication_required" });
      return false;
    }
    await commitOwned(client);
    publishDeadline(auth.sessionDigest, renewed);
    return true;
  }

  function publishDeadline(sessionDigest: Buffer, renewal: SessionRenewal) {
    if (!renewal.deadline) return;
    const key = sessionDigest.toString("hex");
    for (const set of subscriptions.values())
      for (const subscription of set)
        if (subscription.sessionDigest === key)
          subscription.armDeadline?.(renewal.deadline);
  }

  type Subscription = {
    userId: string;
    sessionDigest: string;
    socket: ManagedSocket & { terminate?(): void; readyState?: number; once(event: "close", listener: () => void): unknown; off(event: "close", listener: () => void): unknown };
    generationSubscription?: GenerationSubscription;
    orderedLegacy?: boolean;
    armDeadline?: (deadline: SessionDeadline) => void;
    deadline?: SessionDeadline;
    invalidated?: boolean;
    teamId: string;
    termination?: Promise<void>;
  };
  const subscriptions = new Map<string, Set<Subscription>>();
  const pendingTerminations = new Set<Subscription>();
  const deliveries = new GenerationDeliveryRegistry();
  async function requestMembershipSocketClose(socket: Subscription["socket"]) {
    if (socket.readyState === 3) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let force: ReturnType<typeof setTimeout> | undefined;
    let closed!: () => void;
    const terminal = new Promise<void>((resolve, reject) => {
      closed = resolve;
      socket.once("close", closed);
      timer = setTimeout(() => reject(new Error("termination pending")), 1_500);
    });
    try {
      const requested = Promise.resolve().then(async () => {
        if (options.terminateSubscription) await options.terminateSubscription(socket);
        else socket.close(4403, "membership_revoked");
        if (socket.readyState === 3) closed();
        else force = setTimeout(() => socket.terminate?.(), 250);
      });
      await Promise.race([terminal, requested.then(() => terminal)]);
    } finally {
      clearTimeout(timer);
      clearTimeout(force);
      socket.off("close", closed);
    }
  }
  async function terminateMembershipSocket(subscription: Subscription) {
    if (subscription.termination !== undefined) return subscription.termination;
    subscription.termination = requestMembershipSocketClose(subscription.socket);
    try {
      await subscription.termination;
      pendingTerminations.delete(subscription);
    } finally {
      delete subscription.termination;
    }
  }
  options.onAuthorityLoss?.(() => {
    const generation = deliveries.currentGeneration();
    if (generation !== null) deliveries.lose(generation);
    for (const set of subscriptions.values())
      for (const subscription of set)
        subscription.socket.close(1013, "writer_ownership_lost");
    subscriptions.clear();
  });
  app.register(cookie);
  app.register(websocket);
  app.register(fastifyStatic, {
    root: webRoot,
    wildcard: false,
  });
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?", 1)[0]!;
    const isSpaNavigation =
      request.method === "GET" &&
      !pathname.startsWith("/api/") &&
      !pathname.startsWith("/ws/") &&
      !pathname.split("/").at(-1)?.includes(".");
    return isSpaNavigation
      ? reply.type("text/html").sendFile("index.html")
      : reply.code(404).send({ code: "not_found" });
  });
  app.get("/api/ready", async (_request, reply) => {
    const state = await options.readiness?.();
    if (state) return state.ready ? state : reply.code(503).send(state);
    return options.isWriterReady && !options.isWriterReady()
      ? reply.code(503).send({ ready: false, code: "writer_ownership_lost" })
      : { ready: true };
  });
  async function writeBootstrapBoard(client: PoolClient, record: BootstrapOperatorRecord, teamName: string) {
    const userId = randomUUID(),
      teamId = randomUUID(),
      boardId = randomUUID();
    await client.query(
      "INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
      [userId, record.normalizedEmail, record.displayName, record.passwordHash],
    );
    await client.query("INSERT INTO teams(id,name) VALUES($1,$2)", [
      teamId,
      teamName,
    ]);
    await client.query(
      "INSERT INTO memberships(id,team_id,user_id,role) VALUES($1,$2,$3,'administrator')",
      [randomUUID(), teamId, userId],
    );
    await client.query(
      "INSERT INTO boards(id,team_id,name) VALUES($1,$2,$3)",
      [boardId, teamId, "Team board"],
    );
    return { boardId, teamId };
  }
  async function bootstrapEpochCurrent(client: PoolClient, permit: Permit, permitCurrent: () => boolean) {
    const epoch = await client.query<{generation:string;owner_nonce:string|null}>(
      "SELECT generation,owner_nonce FROM public.commonfield_bootstrap_epoch_fence()",
    );
    return Boolean(epoch.rows[0]) && BigInt(epoch.rows[0]!.generation) === permit.generation &&
      epoch.rows[0]!.owner_nonce === permit.nonce && permitCurrent();
  }
  function bootstrapWriterCurrent(permit: Permit) {
    return typeof permit.generation === "bigint" &&
      typeof permit.nonce === "string" && permit.nonce.length > 0 &&
      options.writerGeneration?.() === permit.generation && options.writerNonce?.() === permit.nonce &&
      (!options.isWriterReady || options.isWriterReady());
  }

  app.post("/api/bootstrap", async (request, reply) => {
    if (!isRequestOriginAllowed(request.headers.origin, publicOrigin))
      return reply.code(403).send({ code: "request_protection_failed" });
    const parsed = BOOTSTRAP.safeParse(request.body);
    if (!parsed.success)
      return reply.code(422).send({ code: "invalid_bootstrap" });
    if (!bootstrapRecord)
      return reply.code(503).send({ code: "configuration_invalid" });
    const permit = httpPermits.get(request)!;
    const permitCurrent = () => bootstrapWriterCurrent(permit);
    if (!permitCurrent()) return reply.code(503).send({ code: "writer_ownership_lost" });
    const client = await pool.connect();
    let discardClient = false;
    try {
      if (!(await beginAuthorityTransaction(client, permit)))
        return reply.code(503).send({ code: "writer_ownership_lost" });
      // Hold the epoch row through COMMIT in addition to the rotation barrier.
      if (!(await bootstrapEpochCurrent(client, permit, permitCurrent))) {
        await rollbackUncommitted(client);
        return reply.code(503).send({ code: "writer_ownership_lost" });
      }
      const state = await client.query(
        "INSERT INTO bootstrap_state(singleton) VALUES(true) ON CONFLICT DO NOTHING RETURNING singleton",
      );
      if (!state.rowCount) {
        await rollbackUncommitted(client);
        return reply.code(409).send({ code: "bootstrap_unavailable" });
      }
      const { boardId, teamId } = await writeBootstrapBoard(client, bootstrapRecord, parsed.data.teamName);
      await options.beforeMutationCommit?.();
      if (!permitCurrent()) {
        await rollbackUncommitted(client);
        return reply.code(503).send({ code: "writer_ownership_lost" });
      }
      await commitOwned(client);
      options.logger?.event("bootstrap.completed", { result: "created" });
      return reply.code(201).send({ boardId, teamId });
    } catch (error) {
      if (isWriterOwnershipError(error)) {
        await rollbackUncommitted(client);
        throw error;
      }
      // A failed or uncertain transaction must not leak SQL/credential detail
      // or return a potentially poisoned client to the reusable pool.
      discardClient = true;
      await rollbackUncommitted(client).catch(() => { /* retain failure */ });
      throw new Error("bootstrap_persistence_failed");
    } finally {
      if (discardClient) client.release(true);
      else client.release();
    }
  });
  app.post("/api/login", async (request, reply) => {
    const deny = () => reply.code(401).send({ code: "authentication_denied" });
    reply.header("Cache-Control", "no-store");
    if (request.headers.origin !== undefined && !isRequestOriginAllowed(request.headers.origin, publicOrigin)) return deny();
    const parsed = LOGIN.safeParse(request.body);
    if (!parsed.success) return deny();
    const email = normalizeEmail(parsed.data.email);
    const bucket = createHmac("sha256", loginKey).update("login-identity/v1\0").update(email).digest();
    const { rows: [admitted] } = await pool.query<{ admitted: boolean }>(
      "SELECT public.reserve_login_attempt($1,$2,$3,$4,$5) AS admitted",
      [bucket, loginLimits.identityLimit, loginLimits.identitySeconds, loginLimits.globalLimit, loginLimits.globalSeconds]);
    if (!admitted?.admitted || activePasswordChecks >= 8) return deny();
    activePasswordChecks++;
    const identity = await (async () => {
      try {
        const { rows: [user] } = await pool.query<{ id: string; password_hash: string }>(
          "SELECT id,password_hash FROM users WHERE email=$1", [email]);
        return await argon2.verify(user?.password_hash ?? dummyLoginHash, parsed.data.password).catch(() => false) ? user : undefined;
      } finally { activePasswordChecks--; }
    })();
    if (!identity) {
      options.logger?.event("authentication.outcome", { result: "denied" });
      return deny();
    }
    const client = await pool.connect();
    let session: string;
    let csrf: string;
    let board: { rows: { id: string | null; team_id: string; role: string }[] };
    try {
      if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
        return reply.code(503).send({ code: "writer_ownership_lost" });
      // A password verified before replacement cannot mint a session after it.
      const { rows: [current] } = await client.query<{ password_hash: string }>(
        "SELECT id,password_hash FROM users WHERE id=$1 FOR SHARE", [identity.id]);
      if (current?.password_hash !== identity.password_hash) {
        await rollbackUncommitted(client);
        return deny();
      }
      const generated = await uniqueSecret("sessions", client);
      session = generated.raw;
      csrf = sessionCsrf(session);
      await client.query(
        "INSERT INTO sessions(id_digest,user_id,csrf_digest,absolute_expires_at,idle_expires_at) VALUES($1,$2,$3,now()+interval '12 hours',now()+interval '30 minutes')",
        [generated.digest, identity.id, digest(csrf)],
      );
      board = await client.query<{
        id: string | null;
        team_id: string;
        role: string;
      }>(
        "SELECT b.id,m.team_id AS team_id,m.role FROM memberships m LEFT JOIN boards b ON m.team_id=b.team_id AND b.deleted_at IS NULL WHERE m.user_id=$1 AND m.status='active' ORDER BY b.created_at NULLS LAST,b.id,m.team_id LIMIT 1",
        [identity.id],
      );
      await commitOwned(client);
    } catch (error) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    reply.setCookie("commonfield_session", session, {
      httpOnly: true,
      sameSite: "lax",
      secure: options.secureCookies ?? false,
      path: "/",
      maxAge: 12 * 60 * 60,
    });
    options.logger?.event("authentication.outcome", {
      result: "accepted",
      actorId: identity.id,
    });
    return {
      csrf,
      boardId: board.rows[0]?.id ?? undefined,
      teamId: board.rows[0]?.team_id,
      role: board.rows[0]?.role,
    };
  });
  function invalidateSessionSubscriptions(auth: Auth) {
    for (const set of subscriptions.values())
      for (const sub of set)
        if (sub.sessionDigest === auth.sessionDigest.toString("hex")) sub.invalidated = true;
  }
  function closeSessionSubscriptions(auth: Auth) {
    for (const set of subscriptions.values())
      for (const subscription of set)
        if (subscription.sessionDigest === auth.sessionDigest.toString("hex")) {
          subscription.invalidated = true;
          set.delete(subscription);
          if (subscription.generationSubscription)
            deliveries.unsubscribe(subscription.generationSubscription);
          subscription.socket.close(4401, "session_invalid");
        }
  }
  app.post("/api/logout", async (request, reply) => {
    const auth = await authenticate(request, pool);
    if (!auth) return reply.code(401).send({ code: "authentication_required" });
    if (!protectedMutation(request, auth, publicOrigin))
      return reply.code(403).send({ code: "request_protection_failed" });
    const client = await pool.connect();
    try {
      if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
        return reply.code(503).send({ code: "writer_ownership_lost" });
      await client.query(
        "SELECT id_digest FROM sessions WHERE id_digest=$1 FOR UPDATE",
        [auth.sessionDigest],
      );
      await client.query(
        "UPDATE sessions SET revoked_at=now(),deadline_version=deadline_version+1 WHERE id_digest=$1",
        [auth.sessionDigest],
      );
      invalidateSessionSubscriptions(auth);
      await commitOwned(client);
    } catch (error) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    closeSessionSubscriptions(auth);
    closeTeams(({ origin }) => origin.sessionDigest.equals(auth.sessionDigest), "session_invalid");
    reply.clearCookie("commonfield_session", { path: "/" });
    return reply.code(204).send();
  });
  app.post<{ Params: { teamId: string } }>(
    "/api/teams/:teamId/invitations",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      if (!protectedMutation(request, auth, publicOrigin))
        return reply.code(403).send({ code: "request_protection_failed" });
      const parsed = INVITE.safeParse(request.body);
      if (!parsed.success)
        return reply.code(422).send({ code: "invalid_invitation" });
      if (!options.invitationEnvelopeKey)
        return reply
          .code(503)
          .send({ code: "invitation_configuration_unavailable" });
      const admin = await pool.query(
        "SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2 AND role='administrator' AND status='active'",
        [request.params.teamId, auth.userId],
      );
      if (!admin.rowCount)
        return reply.code(404).send({ code: "team_not_found" });
      const email = normalizeEmail(parsed.data.email);
      const member = await pool.query(
        "SELECT 1 FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.team_id=$1 AND u.email=$2 AND m.status='active'",
        [request.params.teamId, email],
      );
      if (member.rowCount)
        return reply.code(409).send({ code: "already_member" });
      const invitationId = randomUUID();
      const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
      const client = await pool.connect();
      try {
        if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
          return reply.code(503).send({ code: "writer_ownership_lost" });
        await client.query(
          "SELECT id_digest FROM sessions WHERE id_digest=$1 FOR UPDATE",
          [auth.sessionDigest],
        );
        const currentAdmin = await client.query(
          "SELECT id FROM memberships WHERE team_id=$1 AND user_id=$2 AND role='administrator' AND status='active' FOR UPDATE",
          [request.params.teamId, auth.userId],
        );
        if (!currentAdmin.rowCount) {
          if (!committed.has(client)) await client.query("ROLLBACK");
          return reply.code(404).send({ code: "team_not_found" });
        }
        const { raw: token, digest: tokenDigest } = await uniqueSecret(
          "invitations",
          client,
        );
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [`${request.params.teamId}:${email}`],
        );
        await expireInvitations(client, { teamId: request.params.teamId });
        const replaced = await client.query<{ id: string }>(
          "UPDATE invitations SET status='revoked',revoked_at=now(),secret_envelope=NULL,delivery_status=CASE WHEN delivery_status='queued' THEN 'uncertain' ELSE delivery_status END WHERE team_id=$1 AND email=$2 AND status='pending' RETURNING id",
          [request.params.teamId, email],
        );
        await settleTerminalInvitationDelivery(
          client, replaced.rows.map(({ id }) => id),
        );
        const envelope = sealInvitationSecret(
          token,
          {
            invitationId,
            teamId: request.params.teamId,
            email,
            role: parsed.data.role,
            expiresAt: expiresAt.toISOString(),
            canonicalOrigin: publicOrigin,
          },
          options.invitationEnvelopeKey,
        );
        await client.query(
          "INSERT INTO invitations(id,team_id,email,role,token_digest,expires_at,secret_envelope) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            invitationId,
            request.params.teamId,
            email,
            parsed.data.role,
            tokenDigest,
            expiresAt,
            envelope,
          ],
        );
        if (!(await commitActivity(client, auth, reply))) return reply;
        options.logger?.event("invitation.lifecycle", {
          result: "created",
          actorId: auth.userId,
          teamId: request.params.teamId,
          targetId: invitationId,
        });
        reply.headers({
          "cache-control": "no-store",
          pragma: "no-cache",
          "referrer-policy": "no-referrer",
        });
        return reply.code(201).send({
          ...invitationDto({
            id: invitationId,
            team_id: request.params.teamId,
            email,
            role: parsed.data.role,
            expires_at: expiresAt,
            secret_envelope: envelope,
            status: "pending",
            delivery_status: "not_requested",
          }, true),
          token,
        });
      } catch (error) {
        if (!committed.has(client)) await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  );
  app.delete<{ Params: { teamId: string; invitationId: string } }>(
    "/api/teams/:teamId/invitations/:invitationId",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      if (!protectedMutation(request, auth, publicOrigin))
        return reply.code(403).send({ code: "request_protection_failed" });
      const admin = await pool.query(
        "SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2 AND role='administrator' AND status='active'",
        [request.params.teamId, auth.userId],
      );
      if (!admin.rowCount)
        return reply.code(404).send({ code: "invitation_not_found" });
      const client = await pool.connect();
      let revoked;
      try {
        if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
          return reply.code(503).send({ code: "writer_ownership_lost" });
        await client.query(
          "SELECT id_digest FROM sessions WHERE id_digest=$1 FOR UPDATE",
          [auth.sessionDigest],
        );
        if (!(await lockLookupAdmin(client, auth, request.params.teamId))) {
          if (!committed.has(client)) await client.query("ROLLBACK");
          return reply.code(404).send({ code: "invitation_not_found" });
        }
        await expireInvitations(client, { invitationId: request.params.invitationId });
        revoked = await client.query(
          "UPDATE invitations SET status='revoked',revoked_at=COALESCE(revoked_at,now()),secret_envelope=NULL,delivery_status=CASE WHEN delivery_status='queued' THEN 'uncertain' ELSE delivery_status END WHERE id=$1 AND team_id=$2 AND status IN ('pending','revoked') RETURNING status",
          [request.params.invitationId, request.params.teamId],
        );
        if (revoked.rowCount) {
          await settleTerminalInvitationDelivery(client, [request.params.invitationId]);
          if (!(await commitActivity(client, auth, reply))) return reply;
        } else {
          await commitOwned(client);
        }
      } catch (error) {
        if (!committed.has(client)) await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      if (!revoked.rowCount)
        return reply.code(409).send({ code: "invitation_terminal" });
      return reply.code(204).send();
    },
  );
  app.get<{ Params: { teamId: string } }>(
    "/api/teams/:teamId/invitations",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      const invitations = await lookupInvitations(auth, request.params.teamId, reply, httpPermits.get(request)!);
      if (reply.sent) return reply;
      return { invitations };
    },
  );

  app.post<{ Params: { invitationId: string } }>(
    "/api/invitations/:invitationId/revoke",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      if (!protectedMutation(request, auth, publicOrigin))
        return reply.code(403).send({ code: "request_protection_failed" });
      const client = await pool.connect();
      let revoked;
      try {
        if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
          return reply.code(503).send({ code: "writer_ownership_lost" });
        await client.query(
          "SELECT id_digest FROM sessions WHERE id_digest=$1 FOR UPDATE",
          [auth.sessionDigest],
        );
        const scope = await client.query<{ team_id: string }>(
          "SELECT i.team_id FROM invitations i JOIN memberships m ON m.team_id=i.team_id WHERE i.id=$1 AND m.user_id=$2 AND m.role='administrator' AND m.status='active' FOR SHARE OF m",
          [request.params.invitationId, auth.userId],
        );
        if (!scope.rowCount) {
          if (!committed.has(client)) await client.query("ROLLBACK");
          return reply.code(409).send({ code: "invitation_terminal" });
        }
        await expireInvitations(client, { invitationId: request.params.invitationId });
        revoked = await client.query(
          "UPDATE invitations i SET status='revoked',revoked_at=COALESCE(i.revoked_at,now()),secret_envelope=NULL,delivery_status=CASE WHEN i.delivery_status='queued' THEN 'uncertain' ELSE i.delivery_status END FROM memberships m WHERE i.id=$1 AND m.team_id=i.team_id AND m.user_id=$2 AND m.role='administrator' AND m.status='active' AND i.status='pending' RETURNING i.id",
          [request.params.invitationId, auth.userId],
        );
        if (revoked.rowCount) {
          await settleTerminalInvitationDelivery(client, [request.params.invitationId]);
          if (!(await commitActivity(client, auth, reply))) return reply;
        } else {
          await commitOwned(client);
        }
      } catch (error) {
        if (!committed.has(client)) await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      if (!revoked.rowCount)
        return reply.code(409).send({ code: "invitation_terminal" });
      return reply.code(204).send();
    },
  );

  type ReviewedAttempt = { id: string; generation: number };
  type DeliveryInvitation = InvitationRecord & { team_name: string; inviter_name: string };
  type DeliverySettlement = { recover: boolean };

  function deliveryAttemptChanged(
    current: Pick<InvitationRecord, "delivery_status" | "current_delivery_attempt_id" | "current_attempt_generation">,
    deliveryRow: DeliveryInvitation,
    reference: ReviewedAttempt | undefined,
  ) {
    if (current.delivery_status !== deliveryRow.delivery_status) return true;
    if (current.delivery_status !== "uncertain") return Boolean(reference);
    if (!reference) return true;
    return reference.id !== current.current_delivery_attempt_id ||
      reference.generation !== current.current_attempt_generation;
  }

  async function claimInvitationDelivery(
    deliveryRow: DeliveryInvitation,
    auth: Auth,
    deliveryPermit: Permit,
    attemptId: string,
    reference: ReviewedAttempt | undefined,
    settlement: DeliverySettlement,
    reply: FastifyReply,
  ) {
    const claimClient = await pool.connect();
    let claimCommitStarted = false;
    try {
      if (!(await beginAuthorityTransaction(claimClient, deliveryPermit))) {
        reply.code(503).send({ code: "writer_ownership_lost" });
        return null;
      }
      if (!(await lockLookupAdmin(claimClient, auth, deliveryRow.team_id))) {
        await rollbackUncommitted(claimClient);
        reply.code(404).send({ code: "team_not_found" });
        return null;
      }
      await expireInvitations(claimClient, { invitationId: deliveryRow.id });
      const checkedAt = performance.now();
      const eligible = await claimClient.query<{ delay_ms: string; delivery_status: InvitationRecord["delivery_status"]; delivery_attempts: number; current_delivery_attempt_id: string | null; current_attempt_generation: number | null }> (
        "SELECT id, delivery_status, delivery_attempts, current_delivery_attempt_id, (SELECT generation FROM invitation_delivery_attempts WHERE id=invitations.current_delivery_attempt_id) AS current_attempt_generation, GREATEST(0,floor(EXTRACT(EPOCH FROM (expires_at-clock_timestamp()))*1000))::bigint AS delay_ms FROM invitations WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() FOR UPDATE",
        [deliveryRow.id],
      );
      if (!eligible.rowCount) {
        await commitOwned(claimClient);
        reply.code(409).send({ code: "delivery_not_eligible" });
        return null;
      }
      const current = eligible.rows[0]!;
      if (deliveryAttemptChanged(current, deliveryRow, reference)) {
        await rollbackUncommitted(claimClient);
        reply.code(409).send({ code: "delivery_attempt_changed" });
        return null;
      }
      const attemptGeneration = current.delivery_attempts + 1;
      const sendDeadline = checkedAt + Number(eligible.rows[0]?.delay_ms ?? Number.POSITIVE_INFINITY);
      let invitationUrl: string;
      try {
        invitationUrl = buildInvitationUrl(
          publicOrigin,
          openRetainedInvitationSecret(deliveryRow),
        );
      } catch {
        await rollbackUncommitted(claimClient);
        reply.code(409).send({ code: "invitation_secret_unavailable" });
        return null;
      }
      const message = buildInvitationMessage({
        teamName: deliveryRow.team_name,
        inviterName: deliveryRow.inviter_name,
        role: deliveryRow.role,
        expiresAt: new Date(deliveryRow.expires_at).toISOString(),
        invitationUrl,
      });
      await claimClient.query(
        "INSERT INTO invitation_delivery_attempts(id,invitation_id,generation,status,recipient_email,selected_role,transport) VALUES($1,$2,$3,'sending',$4,$5,$6)",
        [
          attemptId,
          deliveryRow.id,
          attemptGeneration,
          deliveryRow.email,
          deliveryRow.role,
          options.deliveryTransport ?? "local_capture",
        ],
      );
      const claimed = await claimClient.query(
        "UPDATE invitations SET delivery_status='queued',delivery_attempts=$3,current_delivery_attempt_id=$4 WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() AND delivery_status=$2 RETURNING id",
        [
          deliveryRow.id,
          deliveryRow.delivery_status,
          attemptGeneration,
          attemptId,
        ],
      );
      if (!claimed.rowCount) {
        await rollbackUncommitted(claimClient);
        reply.code(409).send({ code: "delivery_not_eligible" });
        return null;
      }
      claimCommitStarted = true;
      await commitOwned(claimClient);
      return { message, sendDeadline, attemptGeneration };
    } catch (error) {
      // A lost claim acknowledgement may have committed without any send.
      settlement.recover = claimCommitStarted;
      if (!committed.has(claimClient)) {
        await claimClient.query("ROLLBACK").catch(() => { settlement.recover ||= claimCommitStarted; });
      }
      if (isWriterOwnershipError(error)) throw error;
      deliveryClaimFailure(error, reply);
      return null;
    } finally {
      claimClient.release(settlement.recover);
    }
  }

  async function completeInvitationDelivery(
    deliveryRow: DeliveryInvitation,
    auth: Auth,
    deliveryPermit: Permit,
    attemptId: string,
    outcome: Awaited<ReturnType<typeof sendInvitation>>,
    settlement: DeliverySettlement,
    reply: FastifyReply,
  ) {
    let completionClient: PoolClient | undefined;
    let completed;
    let completionRenewal: SessionRenewal | undefined;
    try {
      completionClient = await pool.connect();
      if (!(await beginAuthorityTransaction(completionClient, deliveryPermit))) {
        reply.code(503).send({ code: "writer_ownership_lost" });
        return null;
      }
      const currentAdmin = await lockLookupAdmin(completionClient, auth, deliveryRow.team_id);
      await expireInvitations(completionClient, { invitationId: deliveryRow.id });
      completed = await completionClient.query(
        "UPDATE invitations SET delivery_status=$3,last_delivery_at=now() WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() AND current_delivery_attempt_id=$2 RETURNING id",
        [deliveryRow.id, attemptId, outcome],
      );
      if (!completed.rowCount)
        await expireInvitations(completionClient, { invitationId: deliveryRow.id });
      await completionClient.query(
        "UPDATE invitation_delivery_attempts SET status=$2,outcome_code=$2,completed_at=now() WHERE id=$1 AND status='sending'",
        [attemptId, completed.rowCount ? outcome : "uncertain"],
      );
      if (completed.rowCount && currentAdmin)
        completionRenewal = await renewSession(completionClient, auth.sessionDigest);
      await commitOwned(completionClient);
      return { completed, completionRenewal };
    } catch (error) {
      settlement.recover = true;
      if (completionClient && !committed.has(completionClient)) await completionClient.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      completionClient?.release(settlement.recover);
    }
  }

  app.post<{ Params: { invitationId: string } }>(
    "/api/invitations/:invitationId/delivery-attempts",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      if (!protectedMutation(request, auth, publicOrigin))
        return reply.code(403).send({ code: "request_protection_failed" });
      if (!options.deliverInvitation || !options.invitationEnvelopeKey)
        return reply
          .code(503)
          .send({ code: "delivery_configuration_unavailable" });
      const confirmed = z
        .object({ confirmAttempt: z.object({ id: z.uuid(), generation: z.number().int().positive() }).strict().optional() })
        .strict()
        .safeParse(request.body);
      if (!confirmed.success)
        return reply.code(422).send({ code: "delivery_request_invalid" });
      const found = await pool.query<
        InvitationRecord & { team_name: string; inviter_name: string }
      >(
        "SELECT i.id,i.team_id,i.email,i.role,i.status,i.expires_at,i.secret_envelope,i.delivery_status,i.delivery_attempts,i.current_delivery_attempt_id,t.name team_name,u.display_name inviter_name FROM invitations i JOIN teams t ON t.id=i.team_id JOIN memberships m ON m.team_id=i.team_id AND m.user_id=$2 AND m.role='administrator' AND m.status='active' JOIN users u ON u.id=$2 WHERE i.id=$1",
        [request.params.invitationId, auth.userId],
      );
      const row = found.rows[0];
      const conflict = deliveryAttemptConflict(
        row,
        Boolean(confirmed.data.confirmAttempt),
      );
      if (conflict) return reply.code(409).send({ code: conflict });
      const deliveryRow = row!;
      const attemptId = randomUUID();
      const deliveryPermit = httpPermits.get(request)!;
      if (deliverySettlements.size >= 64)
        return reply.code(503).send({ code: "delivery_reconciliation_busy" });
      const settlement = { invitationId: deliveryRow.id, permit: deliveryPermit, recover: false };
      deliverySettlements.set(attemptId, settlement);
      try {
        const claim = await claimInvitationDelivery(deliveryRow, auth, deliveryPermit, attemptId, confirmed.data.confirmAttempt, settlement, reply);
        if (!claim) return reply;
        const { message, sendDeadline, attemptGeneration } = claim;
        if (deliveryPermit.generation !== options.writerGeneration?.() || deliveryPermit.nonce !== options.writerNonce?.())
          return reply.code(503).send({ code: "writer_ownership_lost" });
        const outcome = performance.now() >= sendDeadline
          ? "uncertain"
          : await sendInvitation({ messageId: attemptId, to: deliveryRow.email, ...message });
        const completion = await completeInvitationDelivery(deliveryRow, auth, deliveryPermit, attemptId, outcome, settlement, reply);
        if (!completion) return reply;
        const { completed, completionRenewal } = completion;
        if (!completed.rowCount)
          return reply.code(409).send({ code: "invitation_terminal" });
        if (!completionRenewal?.allowed)
          return reply.code(401).send({ code: "authentication_required" });
        publishDeadline(auth.sessionDigest, completionRenewal);
        return { deliveryStatus: outcome, currentAttempt: { id: attemptId, generation: attemptGeneration }, deliveryTransport: options.deliveryTransport ?? "local_capture" };
      } finally {
        if (!settlement.recover || !options.isWriterReady) deliverySettlements.delete(attemptId);
      }
    },
  );
  type AcceptedInvitation = { id: string; team_id: string; email: string; role: string };

  async function acceptExistingInvitation(
    client: PoolClient, row: AcceptedInvitation, userId: string, authenticated: Auth | null, reply: FastifyReply,
  ) {
    if (authenticated?.userId !== userId) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply
        .code(401)
        .send({ code: "existing_identity_login_required" });
      return;
    }
    await client.query(
      "INSERT INTO memberships(id,team_id,user_id,role) VALUES($1,$2,$3,$4) ON CONFLICT(team_id,user_id) WHERE status='active' DO NOTHING",
      [randomUUID(), row.team_id, authenticated.userId, row.role],
    );
    const accepted = await client.query(
      "UPDATE invitations SET status='accepted',accepted_at=now(),secret_envelope=NULL,delivery_status=CASE WHEN delivery_status='queued' THEN 'uncertain' ELSE delivery_status END WHERE id=$1 AND expires_at>clock_timestamp() RETURNING id",
      [row.id],
    );
    if (!accepted.rowCount) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(409).send({ code: "invitation_invalid" });
      return;
    }
    await settleTerminalInvitationDelivery(client, [row.id]);
    if (!(await commitActivity(client, authenticated, reply))) return;
    reply.code(200).send({ userId: authenticated.userId });
  }

  async function acceptNewInvitation(
    client: PoolClient, row: AcceptedInvitation, data: z.output<typeof ACCEPT>, reply: FastifyReply,
  ) {
    if (
      !data.displayName ||
      !data.password ||
      !validatePassword(data.password).ok
    ) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(422).send({ code: "invitation_invalid" });
      return;
    }
    const userId = randomUUID();
    const { raw: session, digest: sessionDigest } = await uniqueSecret(
      "sessions",
      client,
    );
    const csrf = sessionCsrf(session);
    await client.query(
      "INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,$3,$4)",
      [
        userId,
        row.email,
        data.displayName,
        await hashPassword(data.password),
      ],
    );
    await client.query(
      "INSERT INTO memberships(id,team_id,user_id,role) VALUES($1,$2,$3,$4)",
      [randomUUID(), row.team_id, userId, row.role],
    );
    const accepted = await client.query(
      "UPDATE invitations SET status='accepted',accepted_at=now(),secret_envelope=NULL,delivery_status=CASE WHEN delivery_status='queued' THEN 'uncertain' ELSE delivery_status END WHERE id=$1 AND expires_at>clock_timestamp() RETURNING id",
      [row.id],
    );
    if (!accepted.rowCount) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(409).send({ code: "invitation_invalid" });
      return;
    }
    await settleTerminalInvitationDelivery(client, [row.id]);
    await client.query(
      "INSERT INTO sessions(id_digest,user_id,csrf_digest,absolute_expires_at,idle_expires_at) VALUES($1,$2,$3,now()+interval '12 hours',now()+interval '30 minutes')",
      [sessionDigest, userId, digest(csrf)],
    );
    await commitOwned(client);
    reply.setCookie("commonfield_session", session, {
      httpOnly: true,
      sameSite: "lax",
      secure: options.secureCookies ?? false,
      path: "/",
      maxAge: 12 * 60 * 60,
    });
    reply.code(201).send({ userId, csrf });
  }

  app.post("/api/invitations/accept", async (request, reply) => {
    const parsed = ACCEPT.safeParse(request.body);
    if (!parsed.success)
      return reply.code(422).send({ code: "invitation_invalid" });
    const authenticated = await authenticate(request, pool);
    const client = await pool.connect();
    try {
      if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
        return reply.code(503).send({ code: "writer_ownership_lost" });
      if (authenticated) {
        const active = await client.query(
          "SELECT id_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
          [authenticated.sessionDigest],
        );
        if (!active.rowCount) {
          await rollbackUncommitted(client);
          return reply.code(401).send({ code: "authentication_required" });
        }
      }
      await expireInvitations(client, { tokenDigest: digest(parsed.data.token) });
      const invitation = await client.query<AcceptedInvitation>(
        "SELECT id,team_id,email,role FROM invitations WHERE token_digest=$1 AND status='pending' AND expires_at>clock_timestamp() FOR UPDATE",
        [digest(parsed.data.token)],
      );
      const row = invitation.rows[0];
      if (!row) {
        await commitOwned(client);
        return reply.code(409).send({ code: "invitation_invalid" });
      }
      if (row.email !== normalizeEmail(parsed.data.email)) {
        await rollbackUncommitted(client);
        return reply.code(409).send({ code: "invitation_invalid" });
      }
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM users WHERE email=$1",
        [row.email],
      );
      if (existing.rowCount) {
        await acceptExistingInvitation(client, row, existing.rows[0]!.id, authenticated, reply);
        return reply;
      }
      await acceptNewInvitation(client, row, parsed.data, reply);
      return reply;
    } catch (error) {
      await rollbackUncommitted(client);
      throw error;
    } finally {
      client.release();
    }
  });
  async function closeRevokedSubscriptions(subscriptionsToClose: Subscription[], userId: string, teamId: string) {
    for (const subscription of subscriptionsToClose) pendingTerminations.add(subscription);
    const affected = [...pendingTerminations].filter(
      (sub) => sub.userId === userId && sub.teamId === teamId,
    );
    for (const set of subscriptions.values())
      for (const subscription of affected) {
        set.delete(subscription);
        if (subscription.generationSubscription) deliveries.unsubscribe(subscription.generationSubscription);
      }
    try {
      await Promise.all(affected.map(terminateMembershipSocket));
    } catch {
      return false;
    }
    return true;
  }

  app.delete<{ Params: { teamId: string; userId: string } }>(
    "/api/teams/:teamId/members/:userId",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      if (!protectedMutation(request, auth, publicOrigin))
        return reply.code(403).send({ code: "request_protection_failed" });
      const target = canonicalUuid.safeParse(request.params.userId);
      const team = canonicalUuid.safeParse(request.params.teamId);
      if (!target.success || !team.success) return reply.code(404).send({ code: "team_not_found" });
      const affectedSubscriptions = () => [...subscriptions.values()]
        .flatMap((set) => [...set])
        .filter((sub) => sub.userId === target.data && sub.teamId === team.data);
      let captured: Subscription[] = [];
      const client = await pool.connect();
      try {
        if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
          return reply.code(503).send({ code: "writer_ownership_lost" });
        await client.query(
          "SELECT id_digest FROM sessions WHERE user_id IN ($1,$2) ORDER BY id_digest FOR UPDATE",
          [auth.userId, request.params.userId],
        );
        const memberships = await client.query<{
          user_id: string;
          role: string;
          status: string;
        }>(
          "SELECT user_id,role,status FROM memberships WHERE team_id=$1 AND (user_id IN ($2,$3) OR (role='administrator' AND status='active')) ORDER BY user_id FOR UPDATE",
          [request.params.teamId, auth.userId, request.params.userId],
        );
        const admin = memberships.rows.some(
          (row) =>
            row.user_id === auth.userId &&
            row.role === "administrator" &&
            row.status === "active",
        );
        if (!admin) {
          await rollbackUncommitted(client);
          return reply.code(404).send({ code: "team_not_found" });
        }
        // Lock active administrators in the same order as the target so two
        // concurrent removals cannot each rely on the other administrator.
        const activeAdmins = memberships.rows.filter(({ role, status }) =>
          role === "administrator" && status === "active");
        if (activeAdmins.length === 1 && activeAdmins[0]?.user_id === request.params.userId) {
          await rollbackUncommitted(client);
          return reply.code(409).send({ code: "last_administrator" });
        }
        await client.query(
          "UPDATE memberships SET status='revoked',revoked_at=COALESCE(revoked_at,now()) WHERE team_id=$1 AND user_id=$2",
          [request.params.teamId, request.params.userId],
        );
        const renewed = await renewSession(client, auth.sessionDigest);
        if (!renewed.allowed) {
          await rollbackUncommitted(client);
          return reply.code(401).send({ code: "authentication_required" });
        }
        captured = affectedSubscriptions();
        const teams = [...teamsConnections.entries()].filter(([, { origin }]) =>
          origin.actorId === target.data && origin.teamId === team.data).map(([key]) => closeTeamsConnections.get(key));
        try { await commitOwned(client); }
        finally {
          if (committed.has(client)) {
            for (const sub of captured) { sub.invalidated = true; pendingTerminations.add(sub); }
            for (const close of teams) close?.("membership_revoked");
          }
        }
        publishDeadline(auth.sessionDigest, renewed);
      } catch (error) {
        await rollbackUncommitted(client);
        throw error;
      } finally {
        client.release();
      }
      options.logger?.event("membership.revocation", {
        result: "committed",
        actorId: auth.userId,
        teamId: request.params.teamId,
        targetId: request.params.userId,
      });
      if (!await closeRevokedSubscriptions(captured, target.data, team.data))
        return reply.code(503).send({ code: "revocation_termination_pending", retryable: true });
      return reply.code(204).send();
    },
  );
  app.get<{ Querystring: { team?: string } }>("/api/session", async (request, reply) => {
    const auth = await authenticate(request, pool);
    if (!auth) return reply.code(401).send({ code: "authentication_required" });
    const selected = z.uuid().optional().safeParse(request.query.team);
    if (!selected.success) return reply.code(404).send({ code: "team_not_found" });
    const client = await pool.connect();
    let board: { rows: { id: string | null; team_id: string; role: string }[] };
    let members: { id: string; email: string; role: string }[] = [];
    let teams: { teamId: string; name: string; role: string }[] = [];
    let displayName: string | undefined;
    try {
      if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
        return reply.code(503).send({ code: "writer_ownership_lost" });
      const session = await client.query(
        "SELECT id_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
        [auth.sessionDigest],
      );
      if (!session.rowCount) {
        await rollbackUncommitted(client);
        return reply.code(401).send({ code: "authentication_required" });
      }
      board = await client.query<{
        id: string | null;
        team_id: string;
        role: string;
      }>(
        "SELECT b.id,m.team_id AS team_id,m.role FROM memberships m LEFT JOIN boards b ON m.team_id=b.team_id AND b.deleted_at IS NULL WHERE m.user_id=$1 AND m.status='active' AND ($2::uuid IS NULL OR m.team_id=$2) ORDER BY b.created_at NULLS LAST,b.id,m.team_id LIMIT 1 FOR SHARE OF m",
        [auth.userId, selected.data ?? null],
      );
      const teamId = board.rows[0]?.team_id;
      if (selected.data && !teamId) {
        await rollbackUncommitted(client);
        return reply.code(404).send({ code: "team_not_found" });
      }
      const { rows: scopes } = await client.query<{ teamId: string; name: string; role: string; display_name: string }>(
        `SELECT t.id AS "teamId",t.name,m.role,u.display_name FROM public.memberships m
         JOIN public.teams t ON t.id=m.team_id JOIN public.users u ON u.id=m.user_id
         WHERE m.user_id=$1 AND m.status='active' ORDER BY t.name,t.id FOR SHARE OF m`, [auth.userId]);
      displayName = scopes[0]?.display_name;
      teams = scopes.map(({ teamId, name, role }) => ({ teamId, name, role }));
      if (teamId) {
        // Capture private roster data while the session and requester
        // membership locks still order this read against revocation.
        members = (await client.query<{ id: string; email: string; role: string }>(
          "SELECT u.id,u.email,m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.team_id=$1 AND m.status='active' ORDER BY u.email,u.id",
          [teamId],
        )).rows;
      }
      if (board.rows[0]?.role === "administrator") {
        await commitOwned(client);
      } else if (!(await commitActivity(client, auth, reply))) {
        return reply;
      }
    } catch (error) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const teamId = board.rows[0]?.team_id;
    const invitations =
      teamId && board.rows[0]?.role === "administrator"
        ? await lookupInvitations(auth, teamId, reply, httpPermits.get(request)!)
        : [];
    if (reply.sent) return reply;
    reply.header("Cache-Control", "no-store");
    return {
      csrf: auth.csrfToken,
      actorId: auth.userId,
      boardId: board.rows[0]?.id ?? undefined,
      teamId,
      role: board.rows[0]?.role,
      members,
      teams,
      displayName,
      invitations,
      deliveryAvailable: Boolean(options.deliverInvitation),
      deliveryTransport: options.deliveryTransport ?? "local_capture",
    };
  });
  type LegacyBoardCut = { canvas_event_cursor: string; lifecycle_revision: string };
  function legacyBoardCutFields(cut: LegacyBoardCut | undefined, sessionDigest: Buffer, boardId: string) {
    if (!cut) return {};
    const nonce = randomBytes(16).toString("hex");
    return { legacyTextLease: true, eventCursor: cut.canvas_event_cursor, teamsCanvas: "teams-v1",
      legacySpatialTab: `${nonce}.${spatialTabTag(sessionDigest, boardId, cut.lifecycle_revision, nonce).toString("hex")}` };
  }
  app.get<{ Params: { boardId: string }; Querystring: { team?: string } }>(
    "/api/boards/:boardId",
    async (request, reply) => {
      const auth = await authenticate(request, pool);
      if (!auth)
        return reply.code(401).send({ code: "authentication_required" });
      const selected = z.uuid().optional().safeParse(request.query.team);
      if (!selected.success) return reply.code(404).send({ code: "board_not_found" });
      const client = await pool.connect();
      try {
        if (!(await beginAuthorityTransaction(client, httpPermits.get(request))))
          return reply.code(503).send({ code: "writer_ownership_lost" });
        const session = await client.query(
          "SELECT id_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
          [auth.sessionDigest],
        );
        if (!session.rowCount) {
          await rollbackUncommitted(client);
          return reply.code(401).send({ code: "authentication_required" });
        }
        const result = await client.query(
          `SELECT b.id,b.name FROM boards b JOIN memberships m ON m.team_id=b.team_id AND m.user_id=$2 AND m.status='active'
           WHERE b.id=$1 AND b.deleted_at IS NULL ${selected.data ? "AND b.team_id=$3" : ""} FOR SHARE OF m,b`,
          [request.params.boardId, auth.userId, ...(selected.data ? [selected.data] : [])],
        );
        if (!result.rows[0]) {
          await rollbackUncommitted(client);
          return reply.code(404).send({ code: "board_not_found" });
        }
        const row = result.rows[0];
        const cut = receiptDigestKey ? (await client.query<LegacyBoardCut>(
          "SELECT canvas_event_cursor,lifecycle_revision FROM public.boards WHERE id=$1 AND deleted_at IS NULL FOR SHARE", [request.params.boardId],
        )).rows[0] : undefined;
        if (receiptDigestKey && !cut) {
          await client.query("ROLLBACK");
          return reply.code(404).send({ code: "board_not_found" });
        }
        const notes = await client.query(
          "SELECT id,text,x,y,color,version FROM stickies WHERE board_id=$1 ORDER BY updated_at,id",
          [request.params.boardId],
        );
        const stickies = notes.rows.map((note) => ({
          ...note,
          x: Number(note.x),
          y: Number(note.y),
          color: note.color,
          version: Number(note.version),
        }));
        if (!(await commitActivity(client, auth, reply))) return reply;
        if (cut) reply.header("Cache-Control", "no-store");
        return {
          id: row.id,
          name: row.name,
          ...legacyBoardCutFields(cut, auth.sessionDigest, row.id),
          stickies,
          sticky: stickies[0] ?? null,
        };
      } catch (error) {
        await rollbackUncommitted(client);
        throw error;
      } finally {
        client.release();
      }
    },
  );
  app.post<{ Params: { boardId: string } }>(
    "/api/boards/:boardId/stickies",
    async (request, reply) => spatialMutation(request, reply, true),
  );
  app.patch<{ Params: { boardId: string; stickyId: string } }>(
    "/api/boards/:boardId/stickies/:stickyId",
    async (request, reply) => spatialMutation(request, reply, false),
  );
  async function prepareSpatialMutation(
    request: FastifyRequest<{ Params: { boardId: string; stickyId?: string } }>,
    reply: FastifyReply,
  ) {
    if (options.isWriterReady && !options.isWriterReady()) {
      reply.code(503).send({ code: "writer_ownership_lost" });
      return null;
    }
    const { generation: permitGeneration, nonce: permitNonce } = httpPermits.get(request)!;
    if (permitGeneration !== undefined && permitGeneration !== null)
      deliveries.activate(permitGeneration);
    const checkLease = captureLegacyLease(request, httpPermits.get(request)!);
    const auth = await authenticate(request, pool);
    if (!auth) {
      reply.code(401).send({ code: "authentication_required" });
      return null;
    }
    if (!protectedMutation(request, auth, publicOrigin)) {
      reply.code(403).send({ code: "request_protection_failed" });
      return null;
    }
    const body = request.body as { stickyId?: string };
    const parsed = SPATIAL_MUTATION.safeParse({
      ...body,
      stickyId: request.params.stickyId ?? body.stickyId,
    });
    if (!parsed.success) {
      reply.code(422).send({ code: "invalid_mutation" });
      return null;
    }
    const valid = validateStickyText(parsed.data.text);
    if (!valid.ok) {
      reply.code(422).send({ code: valid.code });
      return null;
    }
    return { auth, data: parsed.data, text: valid.value, permitGeneration, permitNonce, checkLease: checkLease(auth) };
  }

  async function classifySpatialStatus(
    client: PoolClient,
    prior: Awaited<ReturnType<typeof readSpatialReceipt>>,
    auth: Auth,
    teamId: string,
    boardId: string,
    data: z.output<typeof SPATIAL_MUTATION>,
    text: string,
  ): Promise<"committed" | "retired" | "conflict" | "not-recorded" | null> {
    if (prior) {
      const target = data.stickyId ?? prior.sticky_id;
      const binding = Buffer.from(spatialBinding(auth.userId, teamId, boardId, target,
        data, text, data.operationKind!), "hex");
      if (prior.operation_kind !== data.operationKind || prior.request_digest.length !== binding.length ||
          !timingSafeEqual(prior.request_digest, binding))
        return null;
      return "committed";
    }
    if (data.operationKind === "create") return "not-recorded";
    const stored = await client.query<{ version: string | null; retired: boolean }>(`
          SELECT (SELECT version FROM public.stickies WHERE board_id=$1 AND id=$2) AS version,
                 EXISTS(SELECT 1 FROM public.canvas_retained_group_ids WHERE board_id=$1 AND object_id=$2 AND kind='sticky') AS retired`,
      [boardId, data.stickyId]);
    const row = stored.rows[0];
    if (row?.version != null) return BigInt(row.version) > BigInt(data.expectedVersion) ? "conflict" : "not-recorded";
    if (row?.retired || (await readRecentDeletionMarkers(client, boardId)).some((item) =>
      item.id === data.stickyId && item.kind === "sticky")) return "retired";
    return null;
  }
  app.post<{ Params: { boardId: string } }>("/api/boards/:boardId/operation-status", async (request, reply) => {
    if (!receiptDigestKey) return reply.code(404).send({ code: "board_not_found" });
    const prepared = await prepareSpatialMutation(request, reply);
    if (!prepared) return;
    const { auth, data, text } = prepared;
    const boardId = request.params.boardId;
    if (!z.uuid().safeParse(boardId).success || !data.operationKind ||
        (data.operationKind !== "create" && !data.stickyId)) return reply.code(422).send({ code: "invalid_mutation" });
    const permit = httpPermits.get(request);
    const client = await pool.connect();
    try {
      if (!(await beginAuthorityTransaction(client, permit))) throw ownershipFailure();
      await client.query("SET LOCAL transaction_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      const access = await spatialAccess(client, auth, boardId);
      if (access.code) return reply.code(accessFailureStatus(access.code)).send({ code: access.code });
      await lockLegacyCanvasWrite(client, boardId, data.operationId);
      if (!permit || !ownsPermit(permit)) throw ownershipFailure();
      const prior = await readSpatialReceipt(client, data.operationId);
      const state = await classifySpatialStatus(client, prior, auth, access.teamId!, boardId, data, text);
      if (!state) return reply.code(404).send({ code: "board_not_found" });
      const alive = await spatialAccess(client, auth, boardId);
      if (alive.code) return reply.code(accessFailureStatus(alive.code)).send({ code: alive.code });
      if (!ownsPermit(permit)) throw ownershipFailure();
      const { rows: [cut] } = await client.query<{ canvas_event_cursor: string }>(
        "SELECT canvas_event_cursor FROM public.boards WHERE id=$1", [boardId],
      );
      return reply.header("Cache-Control", "no-store").send({ state, operationId: data.operationId,
        eventCursor: cut!.canvas_event_cursor,
        ...(state === "committed" && prior ? { targetId: prior.sticky_id, version: Number(prior.committed_version) } : {}) });
    } finally {
      let discard = false;
      await client.query("ROLLBACK").catch(() => { discard = true; });
      client.release(discard);
    }
  });

  type PreparedSpatialMutation = NonNullable<Awaited<ReturnType<typeof prepareSpatialMutation>>>;
  type SpatialReplay = Extract<ReturnType<typeof spatialReceipt>, { state: "replay" }>["outcome"];

  async function acknowledgeSpatialReplay(
    client: PoolClient, prepared: PreparedSpatialMutation, outcome: SpatialReplay, reply: FastifyReply,
  ) {
    const { auth, permitGeneration, permitNonce } = prepared;
    await options.beforeMutationCommit?.();
    const renewed = await renewSession(client, auth.sessionDigest);
    if (!renewed.allowed) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(401).send({ code: "authentication_required" });
      return null;
    }
    await commitOwned(client);
    publishDeadline(auth.sessionDigest, renewed);
    if (writerPermitExpired(permitGeneration, options.writerGeneration?.()) ||
        permitNonce !== options.writerNonce?.()) {
      reply.code(503).send({ code: "writer_ownership_lost" });
      return null;
    }
    return outcome;
  }

  function spatialFieldsChanged(
    kind: NonNullable<z.output<typeof SPATIAL_MUTATION>["operationKind"]>,
    { data, text }: PreparedSpatialMutation,
    prior: { text: string; x: number; y: number; color: string },
  ) {
    return (kind !== "text" && text !== prior.text) ||
      (kind !== "position" && (data.x !== prior.x || data.y !== prior.y)) ||
      (kind !== "color" && data.color !== prior.color);
  }

  async function checkSpatialTarget(
    client: PoolClient,
    prepared: PreparedSpatialMutation,
    boardId: string,
    id: string,
    creating: boolean,
    operationKind: NonNullable<z.output<typeof SPATIAL_MUTATION>["operationKind"]>,
    reply: FastifyReply,
  ) {
    const { data, checkLease } = prepared;
    const current = await client.query<{
      text: string;
      x: number;
      y: number;
      color: string;
      version: string;
    }>(
      "SELECT text,x,y,color,version FROM stickies WHERE id=$1 AND board_id=$2 FOR UPDATE",
      [id, boardId],
    );
    const version = current.rows[0] ? Number(current.rows[0].version) : 0;
    if (receiptDigestKey && !creating && operationKind === "text" && current.rows[0] && !await checkLease(client, id)) {
      await client.query("ROLLBACK");
      reply.code(403).send({ code: "connection_unavailable" });
      return null;
    }
    const conflict = spatialVersionConflict(
      current.rows[0],
      creating,
      data.expectedVersion,
      id,
    );
    if (conflict !== undefined) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(409).send({
        code: "version_conflict",
        canonical: conflict,
      });
      return null;
    }
    const prior = current.rows[0];
    if (receiptDigestKey && prior && spatialFieldsChanged(operationKind, prepared, prior)) {
      await client.query("ROLLBACK");
      reply.code(409).send({ code: "version_conflict", canonical: { ...prior, id, version } });
      return null;
    }
    if (receiptDigestKey && prior && operationKind === "position" &&
        !await canPersistOrderedStickyPosition(client, {
          boardId, textLayout: await loadTextLayout(),
        }, id, data.x, data.y)) {
      await client.query("ROLLBACK");
      reply.code(409).send({ code: "operation_conflict" });
      return null;
    }
    return { version, prior };
  }
  async function writeSpatialOutcome(
    client: PoolClient,
    prepared: PreparedSpatialMutation,
    { boardId, teamId, id }: { boardId: string; teamId: string; id: string },
    creating: boolean,
    operationKind: NonNullable<z.output<typeof SPATIAL_MUTATION>["operationKind"]>,
    next: number,
    binding: string,
  ) {
    const { data, text, auth } = prepared;
    await persistSpatialSticky(client, creating, {
      id,
      boardId,
      text,
      x: data.x,
      y: data.y,
      color: data.color,
      version: next,
    });
    if (receiptDigestKey) {
      const fields = creating ? createdStickyFields : [operationKind === "color" ? "colour" : operationKind];
      await publishLegacyCanvasWrite(client, boardId, data.operationId, id, fields);
    }
    await client.query(
      "INSERT INTO operation_receipts(operation_id,actor_id,team_id,board_id,sticky_id,request_digest,committed_version,committed_text,committed_x,committed_y,committed_color,operation_kind) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
      [
        data.operationId,
        auth.userId,
        teamId,
        boardId,
        id,
        Buffer.from(binding, "hex"),
        next,
        text,
        data.x,
        data.y,
        data.color,
        operationKind,
      ],
    );
  }
  async function commitSpatialOutcome(
    client: PoolClient, prepared: PreparedSpatialMutation,
    { id, hasPrior, operationKind }: { id: string; hasPrior: boolean; operationKind: string },
    boardId: string, version: number, reply: FastifyReply,
  ) {
    const { auth, checkLease, permitGeneration, permitNonce, data, text } = prepared;
    await options.beforeMutationCommit?.();
    const renewed = await renewSession(client, auth.sessionDigest);
    if (!renewed.allowed) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      reply.code(401).send({ code: "authentication_required" });
      return null;
    }
    if (receiptDigestKey && hasPrior && operationKind === "text" && !await checkLease(client, id)) {
      await client.query("ROLLBACK");
      reply.code(403).send({ code: "connection_unavailable" });
      return null;
    }
    const admitted = captureLegacyDelivery(boardId);
    await commitOwned(client);
    publishDeadline(auth.sessionDigest, renewed);
    const outcome = {
      id,
      text,
      x: data.x,
      y: data.y,
      color: data.color,
      version,
    };
    if (writerPermitExpired(permitGeneration, options.writerGeneration?.()) ||
        permitNonce !== options.writerNonce?.()) {
      reply.code(503).send({ code: "writer_ownership_lost" });
      return null;
    }
    deliverCommittedSticky(boardId, permitGeneration, outcome, data.operationId, admitted);
    return outcome;
  }
  async function prepareSpatialTarget(
    client: PoolClient,
    request: FastifyRequest<{ Params: { boardId: string; stickyId?: string } }>,
    { auth, data, text }: PreparedSpatialMutation,
    creating: boolean,
    reply: FastifyReply,
  ) {
    const access = await spatialAccess(client, auth, request.params.boardId);
    if (access.code) {
      await rollbackUncommitted(client);
      reply
        .code(accessFailureStatus(access.code))
        .send({ code: access.code });
      return null;
    }
    const operationKind =
      data.operationKind ?? (creating ? "create" : "text");
    if (!validOperationKind(creating, operationKind)) {
      await rollbackUncommitted(client);
      reply.code(409).send({ code: "operation_conflict" });
      return null;
    }
    if (receiptDigestKey && operationKind !== "text") {
      const tab = /^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(data.legacySpatialTab ?? "");
      if (!tab || !access.lifecycleRevision || !timingSafeEqual(Buffer.from(tab[2]!, "hex"),
        spatialTabTag(auth.sessionDigest, request.params.boardId, access.lifecycleRevision, tab[1]!))) {
        await rollbackUncommitted(client);
        reply.code(409).send({ code: "board_tab_stale" });
        return null;
      }
    }
    if (receiptDigestKey) await lockLegacyCanvasWrite(client, request.params.boardId, data.operationId);
    const receiptRow = await readSpatialReceipt(client, data.operationId);
    const id = creating
      ? (data.stickyId ?? receiptRow?.sticky_id ?? randomUUID())
      : request.params.stickyId!;
    const binding = spatialBinding(auth.userId, access.teamId!, request.params.boardId, id, data, text, operationKind);
    const receipt = spatialReceipt(receiptRow, binding, operationKind);
    if (receipt.state === "conflict") {
      await rollbackUncommitted(client);
      reply.code(409).send({ code: "operation_conflict" });
      return null;
    }
    if (receipt.state !== "replay" && receiptDigestKey && creating && await reservedForLegacySticky(client, request.params.boardId, id)) {
      await client.query("ROLLBACK");
      reply.code(409).send({ code: "operation_conflict" });
      return null;
    }
    return { operationKind, id, binding, teamId: access.teamId!, receipt };
  }

  async function spatialMutation(
    request: FastifyRequest<{ Params: { boardId: string; stickyId?: string } }>,
    reply: FastifyReply,
    creating: boolean,
  ) {
    const prepared = await prepareSpatialMutation(request, reply);
    if (!prepared) return;
    const { permitGeneration, permitNonce } = prepared;
    const client = await pool.connect();
    try {
      if (!(await beginAuthorityTransaction(client, { generation: permitGeneration, nonce: permitNonce }))) {
        return reply.code(503).send({ code: "writer_ownership_lost" });
      }
      const target = await prepareSpatialTarget(client, request, prepared, creating, reply);
      if (!target) return reply;
      if (target.receipt.state === "replay") {
        const outcome = await acknowledgeSpatialReplay(client, prepared, target.receipt.outcome, reply);
        return outcome ?? reply;
      }
      const { operationKind, id, binding, teamId } = target;
      const current = await checkSpatialTarget(client, prepared, request.params.boardId, id, creating, operationKind, reply);
      if (!current) return reply;
      const { version, prior } = current;
      const next = version + 1;
      await writeSpatialOutcome(client, prepared, { boardId: request.params.boardId, teamId, id }, creating, operationKind, next, binding);
      const outcome = await commitSpatialOutcome(client, prepared, { id, hasPrior: Boolean(prior), operationKind }, request.params.boardId, next, reply);
      if (!outcome) return reply;
      return reply.code(creating ? 201 : 200).send(outcome);
    } catch (error) {
      await rollbackUncommitted(client);
      throw error;
    } finally {
      client.release();
    }
  }
  async function prepareLegacyMutation(
    request: FastifyRequest<{ Params: { boardId: string; operationId?: string } }>,
    reply: FastifyReply,
  ) {
    if (options.isWriterReady && !options.isWriterReady()) {
      reply.code(503).send({ code: "writer_ownership_lost" });
      return null;
    }
    const { generation: permitGeneration, nonce: permitNonce } = httpPermits.get(request)!;
    if (permitGeneration !== undefined && permitGeneration !== null)
      deliveries.activate(permitGeneration);
    const checkLease = captureLegacyLease(request, httpPermits.get(request)!);
    const auth = await authenticate(request, pool);
    if (!auth) {
      reply.code(401).send({ code: "authentication_required" });
      return null;
    }
    if (!protectedMutation(request, auth, publicOrigin)) {
      reply.code(403).send({ code: "request_protection_failed" });
      return null;
    }
    const parsed = MUTATION.safeParse(request.body);
    if (!parsed.success) {
      reply.code(422).send({ code: "invalid_mutation" });
      return null;
    }
    const validation = validateStickyText(parsed.data.text);
    if (!validation.ok) {
      reply.code(422).send({ code: validation.code });
      return null;
    }
    return {
      auth,
      parsed: parsed.data,
      text: validation.value,
      checkLease: checkLease(auth),
      permitGeneration,
      permitNonce,
    };
  }

  function sendProtected(subscription: Subscription, message: string) {
    if (!subscription.invalidated && subscription.deadline &&
        performance.now() < subscription.deadline.at)
      subscription.socket.send(message);
  }

  function captureLegacyDelivery(boardId: string) {
    const peers = [...(subscriptions.get(boardId.toLowerCase()) ?? [])];
    const handles = new Set(peers.flatMap(peer => peer.generationSubscription ? [peer.generationSubscription] : []));
    return { peers, handles };
  }

  function deliverCommittedSticky(
    boardId: string,
    permitGeneration: bigint | null | undefined,
    outcome: { id: string; text: string; version: number; x?: number; y?: number; color?: string },
    operationId?: string,
    admitted?: ReturnType<typeof captureLegacyDelivery>,
  ) {
    const message = JSON.stringify({
      type: "sticky.committed",
      sticky: outcome,
      ...(receiptDigestKey && operationId ? { operationId } : {}),
    });
    deliverLegacyFrame(boardId, permitGeneration, message, admitted);
  }

  function deliverLegacyFrame(boardId: string, permitGeneration: bigint | null | undefined, message: string,
    admitted = captureLegacyDelivery(boardId)) {
    if (permitGeneration === undefined) {
      for (const subscription of admitted.peers)
        sendProtected(subscription, message);
      return;
    }
    if (permitGeneration !== null)
      deliveries.deliver(permitGeneration, message, () => {}, boardId, admitted.handles);
  }

  app.put<{ Params: { boardId: string } }>(
    "/api/boards/:boardId/sticky",
    async (request, reply) => {
      const prepared = await prepareLegacyMutation(request, reply);
      if (!prepared) return;
      const { auth, parsed, text, permitGeneration, permitNonce, checkLease } = prepared;
      const client = await pool.connect();
      try {
        permits.set(client, { generation: permitGeneration, nonce: permitNonce });
        committed.delete(client);
        let admitted: ReturnType<typeof captureLegacyDelivery> | undefined;
        const outcome = await mutate(client, reply, {
          userId: auth.userId,
          boardId: request.params.boardId,
          operationId: parsed.operationId,
          text,
          expectedVersion: parsed.expectedVersion,
          writerGeneration: permitGeneration,
          writerNonce: permitNonce,
          sessionDigest: auth.sessionDigest,
          beforeCommit: async () => {
            await options.beforeMutationCommit?.();
            admitted = captureLegacyDelivery(request.params.boardId);
          },
          canvasCut: receiptDigestKey !== undefined,
          checkLease,
          commit: commitOwned,
          committed: () => committed.has(client),
        });
        if (outcome && "version" in outcome) {
          if (
            writerPermitExpired(permitGeneration, options.writerGeneration?.()) ||
            permitNonce !== options.writerNonce?.()
          )
            return reply.code(503).send({ code: "writer_ownership_lost" });
          const { renewal, replay, ...sticky } = outcome;
          publishDeadline(auth.sessionDigest, renewal);
          if (!replay) deliverCommittedSticky(request.params.boardId, permitGeneration, sticky, parsed.operationId, admitted);
          options.logger?.event("mutation.committed", {
            result: "delivered",
            operationId: parsed.operationId,
            actorId: auth.userId,
            targetId: outcome.id,
            committedVersion: outcome.version,
            ...(permitGeneration !== undefined && permitGeneration !== null
              ? { authorityGeneration: permitGeneration.toString() }
              : {}),
          });
        }
        return outcome && "version" in outcome ? { id: outcome.id, text: outcome.text, version: outcome.version } : outcome;
      } finally {
        client.release();
      }
    },
  );
  async function closeInactiveSubscription(
    socket: { close(code: number, reason: string): void },
    subscription: Subscription,
    set: Set<Subscription>,
    auth: Auth,
    boardId: string,
  ): Promise<void> {
    const activeSession = await pool.query(
      "SELECT 1 FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp()",
      [auth.sessionDigest],
    );
    if (!activeSession.rowCount) {
      subscription.invalidated = true;
      set.delete(subscription);
      socket.close(4401, "session_invalid");
      return;
    }
    const activeMembership = await pool.query(
      "SELECT 1 FROM memberships m JOIN boards b ON b.team_id=m.team_id WHERE m.user_id=$1 AND m.status='active' AND b.id=$2 AND b.deleted_at IS NULL",
      [auth.userId, boardId],
    );
    if (!activeMembership.rowCount) {
      subscription.invalidated = true;
      set.delete(subscription);
      socket.close(4403, "membership_revoked");
    }
  }

  async function answerSocketMessage(
    socket: {
      close(code: number, reason: string): void;
      send(value: string): void;
    },
    request: FastifyRequest<{ Params: { boardId: string } }>,
    permit: { generation: bigint | null | undefined; nonce: string | null | undefined },
    subscription: Subscription,
  ): Promise<void> {
    if (permit.generation !== options.writerGeneration?.() || permit.nonce !== options.writerNonce?.()) {
      subscription.invalidated = true;
      socket.close(1013, "writer_ownership_lost");
      return;
    }
    const current = await authenticate(request, pool);
    if (!current) {
      socket.close(4401, "session_invalid");
      return;
    }
    const client = await pool.connect();
    try {
      if (!(await beginAuthorityTransaction(client, permit))) {
        socket.close(1013, "writer_ownership_lost");
        return;
      }
      const session = await client.query(
        "SELECT id_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
        [current.sessionDigest],
      );
      if (!session.rowCount) {
        await rollbackUncommitted(client);
        socket.close(4401, "session_invalid");
        return;
      }
      const membership = await client.query(
        "SELECT 1 FROM boards b JOIN memberships m ON m.team_id=b.team_id AND m.user_id=$2 AND m.status='active' WHERE b.id=$1 AND b.deleted_at IS NULL FOR SHARE OF m,b",
        [request.params.boardId, current.userId],
      );
      if (!membership.rowCount) {
        await rollbackUncommitted(client);
        socket.close(4403, "membership_revoked");
        return;
      }
      const renewed = await renewSession(client, current.sessionDigest);
      if (!renewed.allowed) {
        await rollbackUncommitted(client);
        socket.close(4401, "session_invalid");
        return;
      }
      await commitOwned(client);
      publishDeadline(current.sessionDigest, renewed);
    } catch (error) {
      await rollbackUncommitted(client);
      throw error;
    } finally {
      client.release();
    }
    if (permit.generation === options.writerGeneration?.() && permit.nonce === options.writerNonce?.())
      sendProtected(subscription, JSON.stringify({ type: "session.pong" }));
  }

  async function transitionExpiredSession(
    auth: Auth,
    deadline: SessionDeadline,
    permit: { generation: bigint | null | undefined; nonce: string | null | undefined },
  ): Promise<boolean> {
    const client = await pool.connect();
    try {
      if (!(await beginAuthorityTransaction(client, permit)))
        throw new Error("writer_ownership_lost");
      const session = await client.query<{ expired: boolean; deadline_version?: string }>(
        "SELECT LEAST(absolute_expires_at,idle_expires_at)<=clock_timestamp() AS expired,deadline_version FROM sessions WHERE id_digest=$1 FOR UPDATE",
        [auth.sessionDigest],
      );
      const row = session.rows[0];
      if (!row?.expired || (row.deadline_version !== undefined && BigInt(row.deadline_version) !== deadline.version)) {
        if (!committed.has(client)) await client.query("ROLLBACK");
        return false;
      }
      await client.query(
        "UPDATE sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()),deadline_version=deadline_version+1 WHERE id_digest=$1 AND revoked_at IS NULL",
        [auth.sessionDigest],
      );
      await commitOwned(client);
      return true;
    } catch (error) {
      if (!committed.has(client)) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function readSessionDeadline(auth: Auth, source: Pool | PoolClient = pool): Promise<SessionDeadline> {
    const started = performance.now();
    const { rows } = await source.query<{ delay_ms: string; deadline_version?: string }>(
      "SELECT GREATEST(0,ceil(EXTRACT(EPOCH FROM (LEAST(absolute_expires_at,idle_expires_at)-clock_timestamp()))*1000))::bigint AS delay_ms,deadline_version FROM sessions WHERE id_digest=$1",
      [auth.sessionDigest],
    );
    return { version: BigInt(rows[0]?.deadline_version ?? 0), at: started + Number(rows[0]?.delay_ms ?? 0) };
  }

  function sendTeamsReadResult(
    reply: FastifyReply, permit: Permit, action: "snapshot" | "tab" | "receipt",
    result: unknown, denial: TeamsOriginDenial | undefined, diagnostic: (category: string) => void,
  ) {
    diagnostic(result ? "cut-result" : "cut-empty");
    if (!ownsPermit(permit) || denial === "writer_ownership_lost") throw ownershipFailure();
    if (denial === "session_invalid") return reply.code(401).send({ code: "authentication_required" });
    if (action === "snapshot" && !result && !denial)
      return reply.code(503).send({ code: "database_unavailable" });
    if (!result) return reply.code(404).send({ code: "board_not_found" });
    return reply.header("Cache-Control", "no-store").code(action === "tab" ? 201 : 200).send(result);
  }

  function recordSnapshotPresenceRefresh(
    request: FastifyRequest, result: unknown, denial: TeamsOriginDenial | undefined,
    permit: Permit, origin: TeamsBoardOrigin,
  ) {
    const refreshConnection = z.uuid().safeParse(request.headers["x-commonfield-presence-refresh"]);
    if (result && !denial && ownsPermit(permit) && refreshConnection.success) {
      for (const peer of teamsConnections.values()) {
        if (peer.ready.connectionId === refreshConnection.data &&
            peer.origin.boardId === origin.boardId && peer.origin.teamId === origin.teamId &&
            peer.origin.actorId === origin.actorId && peer.origin.sessionDigest.equals(origin.sessionDigest) &&
            peer.origin.writerGeneration === origin.writerGeneration && peer.origin.writerNonce === origin.writerNonce &&
            currentTeamsPeer(peer)) {
          presenceRefreshes.add(peer);
          break;
        }
      }
    }
  }

  function snapshotCutDiagnostic(layout: Awaited<ReturnType<typeof loadTextLayout>>) {
    return layout ? "cut-start" : "cut-start-no-layout";
  }

  async function teamsBoardRead(
    request: FastifyRequest<{ Params: { boardId: string; operationId?: string } }>,
    reply: FastifyReply,
    action: "snapshot" | "tab" | "receipt",
  ) {
    const diagnostic = (category: string) => {
      if (action === "snapshot") options.snapshotDiagnostic?.(request, category);
    };
    diagnostic("handler-enter");
    try {
      const permit = httpPermits.get(request);
      if (!permit?.generation || !permit.nonce || !ownsPermit(permit)) throw ownershipFailure();
      diagnostic("auth-start");
      const auth = await authenticate(request, pool);
      diagnostic(auth ? "auth-ok" : "auth-denied");
      if (!auth) return reply.code(401).send({ code: "authentication_required" });
      if (action === "tab" && !protectedMutation(request, auth, publicOrigin))
        return reply.code(403).send({ code: "request_protection_failed" });
      const boardId = z.uuid().safeParse(request.params.boardId);
      if (!boardId.success) return reply.code(404).send({ code: "board_not_found" });
      diagnostic("pool-wait");
      const client = await pool.connect();
      diagnostic("pool-acquired");
      try {
        const operationId = z.uuid().safeParse(request.params.operationId);
        if (action === "receipt" && operationId.success) {
          const exists = await client.query("SELECT 1 FROM public.board_lifecycle_receipts WHERE operation_id=$1", [operationId.data]);
          if (exists.rowCount) {
            return await withLifecycleClient(client, request, reply, false, auth, async () => {
              const outcome = await readLifecycleOutcome(client, auth.userId, boardId.data.toLowerCase(), operationId.data.toLowerCase());
              if (!outcome || "code" in outcome) return missingBoard(reply);
              await commitOwned(client);
              return reply.header("Cache-Control", "no-store").send(outcome);
            });
          }
        }
        const { rows: [board] } = await client.query<{ team_id: string }>(
          `SELECT b.team_id FROM public.boards b JOIN public.memberships m ON b.team_id=m.team_id
         WHERE b.id=$1 AND m.user_id=$2 AND m.status='active' AND b.deleted_at IS NULL`, [boardId.data, auth.userId],
        );
        if (!board) return reply.code(404).send({ code: "board_not_found" });
        const origin = {
          actorId: auth.userId, teamId: board.team_id, boardId: boardId.data,
          sessionDigest: auth.sessionDigest, writerGeneration: String(permit.generation), writerNonce: permit.nonce,
          isOriginCurrent: () => ownsPermit(permit),
        };
        let denial: TeamsOriginDenial | undefined;
        const recordDenial = (reason: TeamsOriginDenial) => { denial = reason; };
        let result;
        if (action === "snapshot") {
          diagnostic("layout-start");
          const layout = await loadTextLayout();
          diagnostic(snapshotCutDiagnostic(layout));
          result = await readAuthorizedTeamsSnapshot(client, origin, layout, recordDenial);
          recordSnapshotPresenceRefresh(request, result, denial, permit, origin);
        } else if (action === "tab") {
          result = await issueTeamsTabGrant(client, origin);
        } else {
          result = operationId.success && await readAuthorizedTeamsReceipt(client, origin, operationId.data, recordDenial);
        }
        return sendTeamsReadResult(reply, permit, action, result, denial, diagnostic);
      } finally {
        client.release();
      }
    } finally { diagnostic("handler-exit"); }
  }

  const boardsCollection = "/api/teams/v1/teams/:teamId/boards";
  async function withLifecycleSession<T>(request: FastifyRequest, reply: FastifyReply, csrf: boolean,
    work: (client: PoolClient, auth: Auth) => Promise<T>) {
    const auth = await authenticate(request, pool);
    if (!auth) return reply.code(401).send({ code: "authentication_required" });
    if (csrf && !protectedMutation(request, auth, publicOrigin))
      return reply.code(403).send({ code: "request_protection_failed" });
    const client = await pool.connect();
    try { return await withLifecycleClient(client, request, reply, csrf, auth, () => work(client, auth)); }
    finally { client.release(); }
  }

  async function withLifecycleClient<T>(client: PoolClient, request: FastifyRequest, reply: FastifyReply, csrf: boolean,
    auth: Auth, work: () => Promise<T>) {
    try {
      if (!(await beginAuthorityTransaction(client, httpPermits.get(request)))) throw ownershipFailure();
      await client.query("SET LOCAL transaction_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      const session = await client.query(`SELECT 1 FROM public.sessions WHERE id_digest=$1 AND user_id=$2
        AND revoked_at IS NULL AND LEAST(absolute_expires_at,idle_expires_at)>clock_timestamp() FOR ${csrf ? "UPDATE" : "SHARE"}`,
      [auth.sessionDigest, auth.userId]);
      if (!session.rowCount) return reply.code(401).send({ code: "authentication_required" });
      return await work();
    } catch (error) {
      if (["55P03", "57014", "40P01", "40001"].includes((error as { code?: string }).code ?? ""))
        return reply.code(503).send({ code: "operation_outcome_unknown" });
      throw error;
    } finally {
      await rollbackUncommitted(client);
    }
  }

  const missingBoard = (reply: FastifyReply) => reply.code(404).send({ code: "board_not_found" });
  app.get<{ Params: { teamId: string }; Querystring: { includeDeleted?: string } }>(boardsCollection, async (request, reply) => {
    // Font loading must finish before acquiring the authorized content cut.
    const auth = await authenticate(request, pool);
    if (!auth) return reply.code(401).send({ code: "authentication_required" });
    const layout = await loadTextLayout();
    const client = await pool.connect();
    try { return await withLifecycleClient(client, request, reply, false, auth, async () => {
      const team = z.uuid().safeParse(request.params.teamId);
      if (!team.success) return missingBoard(reply);
      const role = await lockBoardRole(client, team.data, auth.userId);
      const includeDeleted = request.query.includeDeleted === "true";
      if (!role || (includeDeleted && role !== "administrator")) return missingBoard(reply);
      if (request.query.includeDeleted !== undefined && !["true", "false"].includes(request.query.includeDeleted))
        return reply.code(422).send({ code: "invalid_lifecycle" });
      const boards = await listBoards(client, team.data, includeDeleted, layout);
      const active = await client.query(`SELECT 1 FROM public.sessions WHERE id_digest=$1 AND user_id=$2
        AND revoked_at IS NULL AND LEAST(absolute_expires_at,idle_expires_at)>clock_timestamp()`, [auth.sessionDigest, auth.userId]);
      if (!active.rowCount) return reply.code(401).send({ code: "authentication_required" });
      // Hand off while the session, membership and selected boards remain locked.
      return await reply.header("Cache-Control", "no-store").send(boards);
    }); } finally { client.release(); }
  });

  function captureDeletedBoardFence(boardId: string) {
    // Capture while the board lock excludes new handoffs. Do not sweep a
    // connection established by a later restore after COMMIT was committed.
    const teamPeers = [...teamsConnections.entries()].filter(([, peer]) => peer.origin.boardId === boardId)
      .map(([key]) => closeTeamsConnections.get(key));
    const legacyPeers = [...(subscriptions.get(boardId) ?? [])];
    return () => {
      for (const close of teamPeers) close?.("board_not_found");
      for (const sub of legacyPeers) {
        sub.invalidated = true;
        if (sub.generationSubscription) deliveries.unsubscribe(sub.generationSubscription);
        sub.socket.close(1008, "board_not_found");
      }
    };
  }

  function mutateLifecycle(request: FastifyRequest, reply: FastifyReply, target: string, create: boolean) {
    return withLifecycleSession(request, reply, true, async (client, auth) => {
      const targetId = z.uuid().safeParse(target);
      if (!targetId.success) return missingBoard(reply);
      const teamId = create ? targetId.data : await boardTeam(client, targetId.data);
      const role = teamId && await lockBoardRole(client, teamId, auth.userId);
      if (!teamId || !role || !receiptDigestKey) return missingBoard(reply);
      const input = lifecycleCommand.safeParse(request.body);
      if (!input.success || create !== (input.data.action === "create") || (!create && input.data.boardId !== targetId.data.toLowerCase()))
        return reply.code(422).send({ code: "invalid_lifecycle" });
      const result = await executeLifecycle(client, input.data, { actorId: auth.userId, teamId, role }, receiptDigestKey, boardRetentionDays);
      if ("code" in result) return reply.code(result.status).send({ code: result.code });
      const renewed = await renewSession(client, auth.sessionDigest);
      if (!renewed.allowed) return reply.code(401).send({ code: "authentication_required" });
      const fence = result.fence ? captureDeletedBoardFence(input.data.boardId) : undefined;
      try { await commitOwned(client); }
      finally { if (committed.has(client)) fence?.(); }
      publishDeadline(auth.sessionDigest, renewed);
      return reply.header("Cache-Control", "no-store").code(create && result.outcome.status === "committed" ? 201 : 200).send(result.outcome);
    });
  }
  app.post<{ Params: { teamId: string } }>(boardsCollection, (request, reply) => mutateLifecycle(request, reply, request.params.teamId, true));
  app.post<{ Params: { boardId: string } }>("/api/teams/v1/boards/:boardId/lifecycle", (request, reply) =>
    mutateLifecycle(request, reply, request.params.boardId, false));


  app.get<{ Params: { boardId: string } }>("/api/teams/v1/boards/:boardId/snapshot",
    (request, reply) => teamsBoardRead(request, reply, "snapshot"));
  app.post<{ Params: { boardId: string } }>("/api/teams/v1/boards/:boardId/tabs",
    (request, reply) => teamsBoardRead(request, reply, "tab"));
  app.get<{ Params: { boardId: string; operationId: string } }>("/api/teams/v1/boards/:boardId/receipts/:operationId",
    (request, reply) => teamsBoardRead(request, reply, "receipt"));
  const leaseRequest = z.strictObject({
    action: z.enum(["acquire", "renew", "release"]), objectId: z.uuid(), tabProof: z.string().min(1).max(128),
    proof: z.strictObject({ leaseId: z.uuid(), token: z.string().min(1).max(128),
      connectionId: z.string().min(1).max(128), writerEpoch: z.string().regex(/^(0|[1-9]\d{0,18})$/) }).optional(),
  }).refine(({ action, proof }) => action === "acquire" || proof !== undefined);
  const legacyTeamsProjection = z.object({
    id: z.uuid(), kind: z.literal("sticky"), text: z.string(), x: z.number(), y: z.number(),
    colour: SPATIAL_MUTATION.shape.color, version: z.string().regex(/^\d+$/),
  });
  function captureLegacyLease(request: FastifyRequest<{ Params: { boardId: string } }>, permit: ReturnType<typeof capturePermit>) {
    const parsed = z.object({ legacyLease: legacyLeaseSchema }).safeParse(request.body);
    const key = parsed.success ? digest(parsed.data.legacyLease.tabProof).toString("hex") : "";
    const captured = teamsConnections.get(key);
    async function check(auth: Auth, client: PoolClient, objectId: string) {
      if (!parsed.success || !captured) return false;
      const { tabProof, proof } = parsed.data.legacyLease;
      const origin = captured.origin;
      const current = () => ownsPermit(permit) && teamsConnections.get(key) === captured &&
        teamTabs.get(origin.tabId) === key && origin.isOriginCurrent();
      if (!current() || origin.boardId !== request.params.boardId || origin.actorId !== auth.userId ||
          !origin.sessionDigest.equals(auth.sessionDigest) || origin.writerGeneration !== String(permit.generation) ||
          origin.writerNonce !== permit.nonce) return false;
      if (!await hasTeamsConnection(client, { ...origin, isOriginCurrent: current }, captured.ready.connectionId, tabProof) ||
          !await hasTeamsTextLease(client, origin, captured.ready.connectionId, objectId, proof) || !current()) return false;
      legacyLeaseResponses.add(request);
      httpConnectionChecks.set(request, current);
      return true;
    }
    return (auth: Auth) => check.bind(undefined, auth);
  }

  async function protectTeamsMutation<T extends { tabProof: string }>(
    request: FastifyRequest<{ Params: { boardId: string } }>, reply: FastifyReply,
    parse: (input: unknown) => { success: true; data: T } | { success: false },
    invalidCode: "invalid_lease" | "invalid_mutation",
  ) {
    const permit = httpPermits.get(request);
    if (!permit?.generation || !permit.nonce || !ownsPermit(permit)) throw ownershipFailure();
    const input = parse(request.body);
    const key = input.success ? digest(input.data.tabProof).toString("hex") : "";
    const captured = teamsConnections.get(key);
    const auth = await authenticate(request, pool);
    if (!auth) { reply.code(401).send({ code: "authentication_required" }); return null; }
    if (!protectedMutation(request, auth, publicOrigin)) {
      reply.code(403).send({ code: "request_protection_failed" }); return null;
    }
    if (!input.success) { reply.code(422).send({ code: invalidCode }); return null; }
    const origin = captured?.origin;
    const current = () => Boolean(origin && ownsPermit(permit) && teamsConnections.get(key) === captured &&
      teamTabs.get(origin.tabId) === key && origin.isOriginCurrent());
    if (!captured || !origin || !current() || origin.boardId !== request.params.boardId || origin.actorId !== auth.userId ||
        !origin.sessionDigest.equals(auth.sessionDigest) ||
        origin.writerGeneration !== String(permit.generation) || origin.writerNonce !== permit.nonce) {
      reply.code(403).send({ code: "connection_unavailable" }); return null;
    }
    httpConnectionChecks.set(request, current);
    return { origin: { ...origin, isOriginCurrent: current }, data: input.data, connectionId: captured.ready.connectionId };
  }

  app.post<{ Params: { boardId: string } }>("/api/teams/v1/boards/:boardId/commands", async (request, reply) => {
    const bound = await protectTeamsMutation(request, reply, (input) => teamsCommand.safeParse(input), "invalid_mutation");
    if (!bound) return;
    if (!receiptDigestKey) return reply.code(503).send({ code: "command_unavailable" });
    const client = await pool.connect();
    let destroy = false;
    let admitted: ReturnType<typeof captureLegacyDelivery> | undefined;
    try {
      const result = await executeTeamsBoardCommand(client,
        { ...bound.origin, connectionId: bound.connectionId, digestKey: receiptDigestKey,
          textLayout: await loadTextLayout() }, bound.data, (upserts, deletions) => {
            for (const item of deletions) {
              if (item.kind !== "sticky") continue;
              const version = Number(item.revision);
              if (Number.isSafeInteger(version))
                deliverLegacyFrame(bound.origin.boardId, BigInt(bound.origin.writerGeneration),
                  JSON.stringify({ type: "sticky.deleted", id: item.id, version }), admitted);
            }
            for (const item of upserts) {
              const parsed = legacyTeamsProjection.safeParse(item);
              if (!parsed.success) continue;
              const { id, text, x, y, colour, version: encoded } = parsed.data;
              const version = Number(encoded);
              if (Number.isSafeInteger(version))
                deliverCommittedSticky(bound.origin.boardId, BigInt(bound.origin.writerGeneration),
                  { id, text, x, y, color: colour, version }, bound.data.operationId, admitted);
            }
          }, () => { admitted = captureLegacyDelivery(bound.origin.boardId); });
      if (!bound.origin.isOriginCurrent() || result.status === "denied")
        return reply.code(403).send({ code: "connection_unavailable" });
      if (result.status === "history-expired") {
        protectedErrorResponses.add(request);
        return reply.header("Cache-Control", "no-store").code(410).send({ code: "history_expired" });
      }
      if (result.status === "conflict") return reply.code(409).send({ code: "command_conflict" });
      return reply.header("Cache-Control", "no-store").send(result);
    } catch {
      destroy = true;
      return reply.code(503).send({ code: "operation_outcome_unknown" });
    } finally {
      client.release(destroy);
    }
  });

  app.post<{ Params: { boardId: string } }>("/api/teams/v1/boards/:boardId/leases", async (request, reply) => {
    const bound = await protectTeamsMutation(request, reply, (input) => leaseRequest.safeParse(input), "invalid_lease");
    if (!bound) return;
    const client = await pool.connect();
    try {
      const { proof, ...fields } = bound.data;
      const outcome = await applyTeamsTextLease(client, bound.origin,
        { ...fields, ...(proof ? { proof } : {}) });
      if (!bound.origin.isOriginCurrent() || outcome.status === "denied")
        return reply.code(403).send({ code: "connection_unavailable" });
      if (outcome.status === "conflict") {
        if (outcome.ownerDisplayName) protectedErrorResponses.add(request);
        return reply.header("Cache-Control", "no-store").code(409).send({ code: "lease_conflict",
          ...(outcome.ownerDisplayName ? { ownerDisplayName: outcome.ownerDisplayName } : {}) });
      }
      if (outcome.status === "released") return reply.code(204).send();
      if (outcome.status === "granted") return reply.header("Cache-Control", "no-store").send(outcome.lease);
    } finally {
      client.release();
    }
  });


  async function retireSocketLeases(client: PoolClient, connection: TeamsConnection) {
    let discard = false;
    try {
      await retireTeamsConnectionLeases(client, connection.origin, connection.ready.connectionId);
    } catch { discard = true; }
    finally { client.release(discard); }
  }

  function handleTeamsSocket(socket: WebSocket, request: FastifyRequest<{ Params: { boardId: string } }>) {
    const permit = capturePermit();
    if (socket.protocol !== dualProofProfile) {
      socket.close(4403, "request_protection_failed");
      return;
    }
    if (!permit.generation || !permit.nonce || !ownsPermit(permit)) {
      socket.close(1013, "writer_ownership_lost");
      return;
    }
    const generation = String(permit.generation);
    const nonce = permit.nonce;
    let closed = false;
    let busy = false;
    let pongRequested = false;
    let ready: TeamsConnection | undefined;
    let connectionKey: string | undefined;
    let cursor = "0";
    let dropped = false;
    let stopSessionWatch: (() => void) | undefined;
    const dropConnection = () => {
      stopSessionWatch?.();
      if (dropped || !connectionKey || !ready) return;
      dropped = true;
      const closedConnection = ready;
      closeTeamsConnections.delete(connectionKey);
      presence.leave(presenceConnection(closedConnection));
      teamsConnections.delete(connectionKey);
      if (teamTabs.get(ready.origin.tabId) === connectionKey) teamTabs.delete(ready.origin.tabId);
      // Cleanup is best effort with bounded concurrent work. Expiry remains
      // the fallback for process death, overload or a failed database call.
      if (leaseCleanups >= 16 || !ownsPermit(permit)) return;
      leaseCleanups++;
      pool.connect().then((client) => retireSocketLeases(client, closedConnection)).catch(() => {}).finally(() => { leaseCleanups--; });
    };
    const finish = (reason: TeamsDeliveryFailure | "database_unavailable" | "board_not_found") => {
      if (closed) return;
      closed = true;
      dropConnection();
      clearTimeout(firstFrame);
      clearInterval(poll);
      socket.close(teamsSocketCloseCode(reason), reason);
    };
    const close = () => finish("request_protection_failed");
    const unavailable = () => finish("database_unavailable");
    const firstFrame = setTimeout(() => busy ? unavailable() : finish("backpressure_resync"), 2_000);
    const current = () => !closed && socket.readyState === 1 && ownsPermit(permit);
    const send = (message: unknown): TeamsDeliveryFailure | null => {
      if (!ownsPermit(permit)) return "writer_ownership_lost";
      if (!current() || (ready && !currentTeamsPeer(ready))) return "backpressure_resync";
      const serialized = JSON.stringify(message);
      if (socket.bufferedAmount + Buffer.byteLength(serialized) > 128 * 1024) return "backpressure_resync";
      socket.send(serialized);
      return null;
    };
    let presenceFingerprint: string | undefined = "[]";
    const reportedLeases = new Map<string, string>();
    type SendDelivery = Parameters<typeof deliverTeamsConnection>[5];

    type CollaborationRow = NonNullable<Parameters<SendDelivery>[1]>[number];
    function rowCurrent(row: CollaborationRow, peer: TeamsConnection | undefined, elapsed: number) {
      const remaining = Number(row.session_remaining_ms);
      return peer !== undefined && currentTeamsPeer(peer) && row.actor_id === peer.origin.actorId &&
        row.tab_id === peer.origin.tabId && Buffer.isBuffer(row.session_digest) &&
        row.session_digest.equals(peer.origin.sessionDigest) && Number.isFinite(remaining) && remaining > elapsed;
    }

    function sendActiveLease(row: CollaborationRow, leases: Map<string, string>, refresh: boolean) {
      if (!row.object_id || !row.expires_at) return null;
      const frame = { type: "lease.changed", objectId: row.object_id, ownerConnectionId: row.connection_id,
        ownerDisplayName: row.display_name, expiresAt: row.expires_at.toISOString() };
      const fingerprint = JSON.stringify(frame);
      if (leases.get(row.object_id) === fingerprint) return null;
      leases.set(row.object_id, fingerprint);
      // Multiple rows for a single lease still produce at most one frame
      // during this delivery, including a requested full projection.
      if (!refresh && reportedLeases.get(row.object_id) === fingerprint) return null;
      return send(frame);
    }

    function reconcileReportedLeases(leases: Map<string, string>) {
      for (const objectId of reportedLeases.keys()) {
        if (leases.has(objectId)) continue;
        const denied = send({ type: "lease.changed", objectId, ownerConnectionId: null });
        if (denied) return denied;
      }
      reportedLeases.clear();
      for (const [objectId, fingerprint] of leases) reportedLeases.set(objectId, fingerprint);
      return null;
    }

    type EditingByConnection = Map<string, { objectId: string; remaining: number }>;

    function sendRosterLease(row: CollaborationRow, elapsed: number, editing: EditingByConnection,
      leases: Map<string, string>, refresh: boolean): TeamsDeliveryFailure | null {
      const remaining = Number(row.lease_remaining_ms);
      if (row.object_id && row.expires_at && Number.isFinite(remaining) && remaining > elapsed) {
        if (!editing.has(row.connection_id)) editing.set(row.connection_id, { objectId: row.object_id, remaining });
        return sendActiveLease(row, leases, refresh);
      }
      return null;
    }

    function sendRoster(collaboration: CollaborationRow[], peers: ReadonlyMap<string, TeamsConnection>, readStarted: number, refresh: boolean): TeamsDeliveryFailure | null {
      const eligible = new Map<string, CollaborationRow>();
      const editing: EditingByConnection = new Map();
      const leases = new Map<string, string>();
      for (const row of collaboration) {
        const elapsed = performance.now() - readStarted;
        if (!rowCurrent(row, peers.get(row.connection_id), elapsed)) {
          notePresenceDrop("stale_projection");
          continue;
        }
        eligible.set(row.connection_id, row);
        const denied = sendRosterLease(row, elapsed, editing, leases, refresh);
        if (denied) return denied;
      }
      const deniedLease = reconcileReportedLeases(leases);
      if (deniedLease) return deniedLease;
      const now = performance.now();
      for (const [id, row] of eligible) {
        if (!rowCurrent(row, peers.get(id), now - readStarted)) eligible.delete(id);
      }
      const frame = presence.frame(ready!.origin.boardId,
        connection => eligible.has(connection.connectionId),
        connection => {
          const lease = editing.get(connection.connectionId);
          return lease && lease.remaining > now - readStarted ? lease.objectId : undefined;
        },
        { now, displayName: connection => eligible.get(connection.connectionId)!.display_name,
          onOverflow: notePresenceDrop });
      const fingerprint = JSON.stringify(frame.participants);
      if (fingerprint === presenceFingerprint) return null;
      // Optional cursor/roster delivery never evicts committed events or closes
      // a connection just because its socket currently has no disposable space.
      if (socket.bufferedAmount + Buffer.byteLength(JSON.stringify(frame)) > 128 * 1024) {
        notePresenceDrop("socket_pressure");
        return null;
      }
      const deniedPresence = send(frame);
      if (deniedPresence) return deniedPresence;
      presenceFingerprint = fingerprint;
      return null;
    }

    const sendDelivery = (range: Parameters<SendDelivery>[0], collaboration: CollaborationRow[] | undefined,
      peers: ReadonlyMap<string, TeamsConnection>, readStarted: number, refresh: boolean) => {
      if (!range) return "request_protection_failed";
      if (range.status === "gap")
        return send({ type: "resync.required", reason: "gap", eventCursor: range.eventCursor }) ?? "backpressure_resync";
      for (const event of range.events) {
        const failure = send({ type: "board.committed", event });
        if (failure) return failure;
      }
      cursor = range.eventCursor;
      if (collaboration) {
        const denied = sendRoster(collaboration, peers, readStarted, refresh);
        if (denied) return denied;
      }
      if (!pongRequested) return null;
      // The same authorized delivery services a ping received while
      // it was waiting; no parallel or unfenced pong is sent.
      pongRequested = false;
      return send({ type: "session.pong" });
    };

    async function deliver(pong = false) {
      if (pong) pongRequested = true;
      if (!ready || busy || !current()) return;
      busy = true;
      const { origin, ready: proof } = ready;
      // Consume only at the start of a new authorized read. A snapshot
      // completing during an in-flight delivery belongs to the next read.
      const refresh = presenceRefreshes.delete(ready);
      if (refresh) presenceFingerprint = undefined;
      const client = await pool.connect();
      try {
        if (!current()) return;
        const peers = new Map<string, TeamsConnection>();
        let overflow = false;
        for (const peer of teamsConnections.values()) {
          if (peer.origin.boardId !== origin.boardId || peer.origin.teamId !== origin.teamId ||
              peer.origin.writerGeneration !== origin.writerGeneration || peer.origin.writerNonce !== origin.writerNonce ||
              !currentTeamsPeer(peer)) continue;
          if (peers.size >= presenceBoardCap) { overflow = true; notePresenceDrop("peer_overflow"); break; }
          peers.set(peer.ready.connectionId, peer);
        }
        const readStarted = performance.now();
        const failure = await deliverTeamsConnection(client, origin, proof.connectionId, proof.commandProof,
          cursor, (range, rows) => sendDelivery(range, overflow ? [] : rows, peers, readStarted, refresh),
          { connections: overflow ? [] : [...peers.keys()], onOverflow: () => notePresenceDrop("row_overflow") });
        if (failure) finish(failure);
      } finally {
        client.release();
        busy = false;
      }
    }
    const poll = setInterval(() => {
      if (!current()) finish("writer_ownership_lost");
      else deliver().catch(unavailable);
    }, 500);
    socket.once("close", () => {
      closed = true;
      dropConnection();
      clearTimeout(firstFrame);
      clearInterval(poll);
    });
    socket.on("error", () => finish("backpressure_resync"));
    async function subscribe(value: string) {
      let input: unknown;
      try { input = JSON.parse(value); } catch { close(); return; }
      const frame = z.strictObject({ type: z.literal("subscribe"), tabProof: z.string().max(128),
        afterCursor: z.string().regex(/^(0|[1-9]\d{0,18})$/).optional() }).safeParse(input);
      const boardId = z.uuid().safeParse(request.params.boardId);
      if (!frame.success || !boardId.success) return close();
      if (!current()) return finish("writer_ownership_lost");
      const auth = await authenticate(request, pool);
      if (!auth) return finish("session_invalid");
      if (!protectedWebSocket(request, auth, publicOrigin)) return close();
      if (!current()) return finish("writer_ownership_lost");
      const client = await pool.connect();
      try {
        const { rows: [board] } = await client.query<{ team_id: string }>(
          `SELECT b.team_id FROM public.boards b JOIN public.memberships m ON b.team_id=m.team_id
               WHERE b.id=$1 AND m.user_id=$2 AND m.status='active' AND b.deleted_at IS NULL`, [boardId.data, auth.userId],
        );
        if (!board) return finish("board_not_found");
        if (!current()) return finish("writer_ownership_lost");
        const acceptance = await acceptTeamsContinuity(client, {
          actorId: auth.userId, teamId: board.team_id, boardId: boardId.data, sessionDigest: auth.sessionDigest,
          writerGeneration: generation, writerNonce: nonce, isOriginCurrent: current,
        }, socket.protocol, frame.data.tabProof);
        if ("denied" in acceptance) return finish(acceptance.denied);
        const { origin, ready: proof } = acceptance;
        const failure = await deliverTeamsConnection(client, origin, proof.connectionId, proof.commandProof, null, () => {
          const failure = send(proof);
          if (failure) return failure;
          const oldKey = teamTabs.get(origin.tabId);
          if (oldKey) closeTeamsConnections.get(oldKey)?.("backpressure_resync");
          ready = acceptance;
          connectionKey = digest(proof.commandProof).toString("hex");
          teamsConnections.set(connectionKey, acceptance);
          closeTeamsConnections.set(connectionKey, finish);
          stopSessionWatch = sessionWatch?.watch(origin.sessionDigest, finish);
          teamTabs.set(origin.tabId, connectionKey);
          if (!presence.join(presenceConnection(acceptance))) notePresenceDrop("capacity");
          return null;
        });
        if (failure) return finish(failure);
        cursor = frame.data.afterCursor ?? proof.eventCursor;
        clearTimeout(firstFrame);
      } finally {
        client.release();
      }
    }

    function receivePresenceUpdate(value: string, peer: TeamsConnection) {
      let input: unknown;
      try { input = JSON.parse(value); } catch { return; }
      const update = decodeTeamsPresenceInput(socket.protocol, value);
      const legacy = cursorFrame.safeParse(input);
      if (!(update || legacy.success) || !currentTeamsPeer(peer)) return;
      // Legacy clients send continuous coordinates; preserve their
      // quarter-unit canonicalization. The C08 input already uses Point.
      let point;
      if (update) point = update.cursor;
      else if (legacy.success) point = legacy.data.cursor;
      const cursor = point ? { x: Math.round(point.x * 4) / 4, y: Math.round(point.y * 4) / 4 } : undefined;
      if (!presence.update(presenceConnection(peer), cursor, performance.now())) notePresenceDrop("update_refused");
    }

    socket.on("message", (data, binary) => {
      const value = socketMessageText(data);
      if (binary || Buffer.byteLength(value) > 2048) { close(); return; }
      if (ready) {
        if (value === '{"type":"ping"}') {
          deliver(true).catch(unavailable);
          return;
        }
        receivePresenceUpdate(value, ready);
        return;
      }
      if (busy) { close(); return; }
      busy = true;
      subscribe(value).catch(unavailable).finally(() => { busy = false; });
    });
  }

  async function handleLegacySocket(
    socket: WebSocket,
    request: FastifyRequest<{ Params: { boardId: string }; Querystring: { recovery?: string } }>,
  ) {
    const permit = capturePermit();
    const authenticated = await authenticate(request, pool);
    if (!authenticated) {
      socket.close(4401, "session_invalid");
      return;
    }
    const auth: Auth = authenticated;
    if (!protectedWebSocket(request, auth, publicOrigin)) {
      socket.close(4403, "request_protection_failed");
      return;
    }
    let set = subscriptions.get(request.params.boardId) ?? new Set<Subscription>();
    const subscription: Subscription = {
      userId: auth.userId,
      teamId: "",
      sessionDigest: auth.sessionDigest.toString("hex"),
      socket,
      invalidated: false,
      orderedLegacy: Boolean(receiptDigestKey && request.query?.recovery === "ordered"),
    };
    let sessionExpiryTimer: ReturnType<typeof setTimeout> | undefined;
    let hardExpiryTimer: ReturnType<typeof setTimeout> | undefined;
    const liveness: { stopWatch: (() => void) | undefined; timer?: ReturnType<typeof setInterval> } = { stopWatch: undefined };
    const currentPermit = () => ownsPermit(permit);
    const invalidate = (code: number, reason: string) => {
      subscription.invalidated = true;
      liveness.stopWatch?.();
      clearInterval(liveness.timer);
      clearTimeout(sessionExpiryTimer);
      clearTimeout(hardExpiryTimer);
      set.delete(subscription);
      if (!set.size && subscriptions.get(request.params.boardId) === set) subscriptions.delete(request.params.boardId);
      if (subscription.generationSubscription)
        deliveries.unsubscribe(subscription.generationSubscription);
      socket.close(code, reason);
    };
    async function expireSocketDeadline(deadline: SessionDeadline) {
      if (subscription.deadline !== deadline || subscription.invalidated) return;
      if (!currentPermit()) {
        invalidate(1013, "writer_ownership_lost");
        return;
      }
      hardExpiryTimer = setTimeout(() => {
        if (!subscription.invalidated && subscription.deadline === deadline)
          invalidate(4401, "session_invalid");
      }, 1_000);
      hardExpiryTimer.unref();
      if (await transitionExpiredSession(auth, deadline, permit)) {
        invalidate(4401, "session_invalid");
      } else if (subscription.deadline === deadline && !subscription.invalidated) {
        const nextDeadline = await readSessionDeadline(auth);
        if (subscription.deadline === deadline)
          subscription.armDeadline?.(nextDeadline);
      }
    }

    function handleDeadlineError(deadline: SessionDeadline, error: unknown) {
      if (subscription.deadline !== deadline || subscription.invalidated) return;
      invalidate(1013, error instanceof Error && error.message === "writer_ownership_lost"
        ? "writer_ownership_lost" : "database_unavailable");
    }

    subscription.armDeadline = (deadline) => {
      if (subscription.invalidated ||
          (subscription.deadline && subscription.deadline.version > deadline.version)) return;
      clearTimeout(sessionExpiryTimer);
      clearTimeout(hardExpiryTimer);
      subscription.deadline = deadline;
      sessionExpiryTimer = setTimeout(() => {
        expireSocketDeadline(deadline).catch(handleDeadlineError.bind(undefined, deadline));
      }, Math.max(1, Math.ceil(deadline.at - performance.now())));
      sessionExpiryTimer.unref();
    };
    async function admitSubscription() {
      const admission = await pool.connect();
      let firstDeadline: SessionDeadline;
      try {
        if (!(await beginAuthorityTransaction(admission, permit))) {
          invalidate(1013, "writer_ownership_lost");
          return;
        }
        const active = await admission.query(
          "SELECT id_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR SHARE",
          [auth.sessionDigest],
        );
        if (!active.rowCount) {
          if (!committed.has(admission)) await admission.query("ROLLBACK");
          invalidate(4401, "session_invalid");
          return;
        }
        const allowed = await admission.query<{ team_id: string }>(
          "SELECT 1,b.team_id FROM boards b JOIN memberships m ON m.team_id=b.team_id AND m.user_id=$2 AND m.status='active' WHERE b.id=$1 AND b.deleted_at IS NULL FOR SHARE OF m,b",
          [request.params.boardId, auth.userId],
        );
        if (!allowed.rowCount) {
          if (!committed.has(admission)) await admission.query("ROLLBACK");
          invalidate(1008, "board_not_found");
          return;
        }
        subscription.teamId = allowed.rows[0]!.team_id;
        firstDeadline = await readSessionDeadline(auth, admission);
        const currentSet = subscriptions.get(request.params.boardId);
        if (currentSet && currentSet !== set) {
          // Another socket may have installed its bucket while admission waited.
          set = currentSet;
        }
        set.add(subscription);
        subscriptions.set(request.params.boardId, set);
        await commitOwned(admission);
      } catch {
        if (!committed.has(admission)) await admission.query("ROLLBACK").catch(() => {});
        invalidate(1013, currentPermit() ? "database_unavailable" : "writer_ownership_lost");
        return;
      } finally {
        admission.release();
      }
      return firstDeadline;
    }

    const firstDeadline = await admitSubscription();
    if (!firstDeadline) return;
    if (subscription.invalidated) return;
    if (!currentPermit()) {
      invalidate(1013, "writer_ownership_lost");
      return;
    }
    if (socket.readyState !== 1) { invalidate(1013, "connection_unavailable"); return; }
    subscription.armDeadline(firstDeadline);
    liveness.stopWatch = sessionWatch?.watch(auth.sessionDigest, reason => invalidate(teamsSocketCloseCode(reason), reason));
    let checking = false;
    liveness.timer = setInterval(() => {
      if (checking || subscription.invalidated) return;
      checking = true;
      closeInactiveSubscription(socket, subscription, set, auth, request.params.boardId)
        .catch(() => { if (!subscription.invalidated) invalidate(1013, "database_unavailable"); })
        .finally(() => { checking = false; });
    }, 500);
    const generation = permit.generation;
    if (!subscription.orderedLegacy && generation !== undefined && generation !== null) {
      deliveries.activate(generation);
      let sending = false;
      async function deliverCurrent(message: string) {
        if (subscription.invalidated || !currentPermit()) return;
        if (sending) { invalidate(1013, "backpressure_resync"); return; }
        sending = true;
        let connection: PoolClient | undefined;
        try {
          connection = await pool.connect();
          if (subscription.invalidated || socket.readyState !== 1) return;
          let denial: TeamsOriginDenial | undefined;
          const cut = await notifyAuthorizedBoardCut(connection, {
            actorId: auth.userId, teamId: subscription.teamId, boardId: request.params.boardId,
            sessionDigest: auth.sessionDigest, writerGeneration: String(permit.generation), writerNonce: permit.nonce ?? "",
            isOriginCurrent: () => currentPermit() && !subscription.invalidated && socket.readyState === 1,
          }, () => { sendProtected(subscription, message); }, reason => { denial = reason; });
          if (cut === null && !subscription.invalidated) {
            if (denial === "session_invalid") invalidate(4401, denial);
            else if (denial === "membership_revoked") invalidate(4403, denial);
            else invalidate(1013, "backpressure_resync");
          }
        } catch {
          if (!subscription.invalidated) invalidate(1013, "database_unavailable");
        } finally { connection?.release(); sending = false; }
      }
      subscription.generationSubscription = deliveries.subscribe(
        generation,
        (message) => { void deliverCurrent(message); },
        request.params.boardId,
      );
    }
    let cursor: string | undefined;
    let cutBusy = false;
    let cutTimer: ReturnType<typeof setInterval> | undefined;
    const notifyCut = async () => {
      if (cutBusy || subscription.invalidated || socket.readyState !== 1) return;
      cutBusy = true;
      let connection: PoolClient | undefined;
      try {
        if (!permit.generation || !permit.nonce || !currentPermit()) {
          invalidate(1013, "writer_ownership_lost"); return;
        }
        connection = await pool.connect();
        if (subscription.invalidated || socket.readyState !== 1) return;
        let denial: TeamsOriginDenial | undefined;
        const outcome = await notifyAuthorizedBoardCut(connection, {
          actorId: auth.userId, teamId: subscription.teamId, boardId: request.params.boardId,
          sessionDigest: auth.sessionDigest, writerGeneration: String(permit.generation),
          writerNonce: permit.nonce,
          isOriginCurrent: () => currentPermit() && !subscription.invalidated && socket.readyState === 1,
        }, (next) => {
          if (next === cursor) return;
          const frame = JSON.stringify({ type: cursor === undefined ? "subscription.ready" : "board.cut", eventCursor: next });
          if (socket.bufferedAmount + Buffer.byteLength(frame) > 128 * 1024) {
            invalidate(1013, "backpressure_resync"); return;
          }
          socket.send(frame);
          cursor = next;
        }, (reason) => { denial = reason; });
        if (outcome === null && !subscription.invalidated) {
          if (denial === "session_invalid") invalidate(4401, denial);
          else if (denial === "membership_revoked") invalidate(4403, denial);
          else invalidate(1013, denial === "writer_ownership_lost" ? denial : "database_unavailable");
        }
      } catch {
        if (!subscription.invalidated) invalidate(1013, "database_unavailable");
      } finally { connection?.release(); cutBusy = false; }
    };
    if (subscription.orderedLegacy) {
      cutTimer = setInterval(() => { notifyCut(); }, 250);
      socket.once("close", () => clearInterval(cutTimer));
      notifyCut();
    } else {
      socket.send(JSON.stringify({ type: "subscription.ready" }));
    }
    options.logger?.event("subscription.lifecycle", {
      result: "opened",
      actorId: auth.userId,
      targetId: request.params.boardId,
    });
    socket.on("message", (data, isBinary) => {
      if (isBinary || socketMessageText(data) !== "ping" || subscription.invalidated) return;
      answerSocketMessage(socket, request, permit, subscription).catch(
        socket.close.bind(socket, 1013, "database_unavailable"),
      );
    });
    socket.on("close", () => {
      subscription.invalidated = true;
      pendingTerminations.delete(subscription);
      liveness.stopWatch?.();
      clearInterval(liveness.timer);
      clearTimeout(sessionExpiryTimer);
      clearTimeout(hardExpiryTimer);
      set.delete(subscription);
      if (subscription.generationSubscription)
        deliveries.unsubscribe(subscription.generationSubscription);
      if (set.size === 0 && subscriptions.get(request.params.boardId) === set) subscriptions.delete(request.params.boardId);
      options.logger?.event("subscription.lifecycle", {
        result: "closed",
        actorId: auth.userId,
        targetId: request.params.boardId,
      });
    });
  }

  app.after(() => {
    app.get<{ Params: { boardId: string } }>("/ws/teams/v1/boards/:boardId", { websocket: true }, handleTeamsSocket);
    app.get<{ Params: { boardId: string }; Querystring: { recovery?: string } }>(
      "/ws/boards/:boardId", { websocket: true }, handleLegacySocket,
    );
  });
  return app;
}

type SessionDeadline = { version: bigint; at: number };
type SessionRenewal = { allowed: boolean; deadline?: SessionDeadline };

async function renewSession(client: PoolClient, digest: Buffer): Promise<SessionRenewal> {
  // The caller holds the Session lock acquired before any membership lock. The
  // UPDATE predicates compare the pre-renewal row, including both old deadlines.
  const started = performance.now();
  const { rowCount, rows } = await client.query<{ deadline_version: string; delay_ms: string }>(
    `UPDATE sessions SET last_seen_at=clock_timestamp(),
       idle_expires_at=LEAST(absolute_expires_at,clock_timestamp()+interval '30 minutes'),
       deadline_version=deadline_version+1
     WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp()
       AND idle_expires_at>clock_timestamp()
     RETURNING deadline_version, GREATEST(0,ceil(EXTRACT(EPOCH FROM (LEAST(absolute_expires_at,idle_expires_at)-clock_timestamp()))*1000))::bigint AS delay_ms`,
    [digest],
  );
  const row = rows[0];
  return {
    allowed: Boolean(rowCount),
    ...(row?.delay_ms !== undefined && {
      deadline: { version: BigInt(row.deadline_version), at: started + Number(row.delay_ms) },
    }),
  };
}

async function spatialAccess(
  client: PoolClient,
  auth: Auth,
  boardId: string,
): Promise<{
  teamId?: string;
  lifecycleRevision?: string;
  code?: "authentication_required" | "board_not_found";
}> {
  const activeSession = await client.query(
    "SELECT 1 FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
    [auth.sessionDigest],
  );
  if (!activeSession.rowCount) return { code: "authentication_required" };
  const access = await client.query<{ team_id: string; lifecycle_revision: string }>(
    "SELECT b.team_id,b.lifecycle_revision FROM boards b JOIN memberships m ON m.team_id=b.team_id AND m.user_id=$2 AND m.status='active' WHERE b.id=$1 AND b.deleted_at IS NULL FOR SHARE OF m FOR UPDATE OF b",
    [boardId, auth.userId],
  );
  return access.rows[0]
    ? { teamId: access.rows[0].team_id, lifecycleRevision: access.rows[0].lifecycle_revision }
    : { code: "board_not_found" };
}

async function persistSpatialSticky(
  client: PoolClient,
  creating: boolean,
  values: {
    id: string;
    boardId: string;
    text: string;
    x: number;
    y: number;
    color: string;
    version: number;
  },
) {
  if (creating) {
    await client.query(
      "INSERT INTO stickies(id,board_id,text,x,y,color,version) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [
        values.id,
        values.boardId,
        values.text,
        values.x,
        values.y,
        values.color,
        values.version,
      ],
    );
    return;
  }
  await client.query(
    "UPDATE stickies SET text=$2,x=$3,y=$4,color=$5,version=$6,updated_at=now() WHERE id=$1",
    [values.id, values.text, values.x, values.y, values.color, values.version],
  );
}

const validOperationKind = (creating: boolean, kind: string) =>
  creating ? kind === "create" : kind !== "create";

async function readSpatialReceipt(client: PoolClient, operationId: string) {
  const receipt = await client.query<{
    request_digest: Buffer;
    committed_text: string;
    committed_version: string;
    sticky_id: string;
    committed_x: number;
    committed_y: number;
    operation_kind: string;
    committed_color: string;
  }>(
    "SELECT request_digest,committed_text,committed_version,sticky_id,committed_x,committed_y,committed_color,operation_kind FROM operation_receipts WHERE operation_id=$1 FOR UPDATE",
    [operationId],
  );
  return receipt.rows[0];
}

function spatialBinding(actorId: string, teamId: string, boardId: string, stickyId: string,
  data: z.infer<typeof SPATIAL_MUTATION>, text: string, operationKind: string) {
  return operationBinding({ actorId, teamId, boardId, stickyId,
    text: `${operationKind}\u0000${text}\u0000${data.x}\u0000${data.y}\u0000${data.color}`,
    expectedVersion: String(data.expectedVersion) });
}

function spatialReceipt(
  row: Awaited<ReturnType<typeof readSpatialReceipt>> | undefined,
  binding: string,
  operationKind: string,
) {
  if (!row) return { state: "none" as const };
  if (
    row.request_digest.toString("hex") !== binding ||
    row.operation_kind !== operationKind
  )
    return { state: "conflict" as const };
  return {
    state: "replay" as const,
    outcome: {
      id: row.sticky_id,
      text: row.committed_text,
      x: Number(row.committed_x),
      y: Number(row.committed_y),
      color: row.committed_color,
      version: Number(row.committed_version),
    },
  };
}

function spatialVersionConflict(
  current:
    | { text: string; x: number; y: number; color: string; version: string }
    | undefined,
  creating: boolean,
  expectedVersion: number,
  id: string,
) {
  const version = current ? Number(current.version) : 0;
  if (
    (creating && current) ||
    (!creating && !current) ||
    version !== expectedVersion
  )
    return current
      ? {
          id,
          text: current.text,
          x: Number(current.x),
          y: Number(current.y),
          color: current.color,
          version,
        }
      : null;
  return undefined;
}

type LegacyMutation = {
  userId: string;
  boardId: string;
  operationId: string;
  text: string;
  expectedVersion: number;
  writerGeneration: bigint | null | undefined;
  writerNonce: string | null | undefined;
  sessionDigest: Buffer;
  beforeCommit: (() => Promise<void>) | undefined;
  canvasCut: boolean;
  checkLease(client: PoolClient, objectId: string): Promise<boolean>;
  commit(client: PoolClient): Promise<void>;
  committed(): boolean;
};

async function replayLegacyMutation(
  client: PoolClient, reply: FastifyReply, { beforeCommit, sessionDigest, commit }: LegacyMutation,
  receipt: { request_digest: Buffer; committed_text: string; committed_version: string; sticky_id: string },
  bindTarget: (target: string) => string,
) {
  if (receipt.request_digest.toString("hex") !== bindTarget(receipt.sticky_id)) {
    await client.query("ROLLBACK");
    reply.code(409).send({ code: "operation_conflict" });
    return null;
  }
  await beforeCommit?.();
  const renewal = await renewSession(client, sessionDigest);
  if (!renewal.allowed) {
    await client.query("ROLLBACK");
    reply.code(401).send({ code: "authentication_required" });
    return null;
  }
  await commit(client);
  return {
    renewal,
    replay: true,
    id: receipt.sticky_id,
    text: receipt.committed_text,
    version: Number(receipt.committed_version),
  };
}

async function admitLegacyMutation(
  client: PoolClient,
  reply: FastifyReply,
  { writerGeneration, writerNonce, sessionDigest, boardId, userId }: LegacyMutation,
) {
  if (!(await lockWriterGeneration(client, writerGeneration, writerNonce))) {
    await client.query("ROLLBACK");
    reply.code(503).send({ code: "writer_ownership_lost" });
    return null;
  }
  const session = await client.query(
    "SELECT id_digest FROM sessions WHERE id_digest=$1 AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp() FOR UPDATE",
    [sessionDigest],
  );
  if (!session.rowCount) {
    await client.query("ROLLBACK");
    reply.code(401).send({ code: "authentication_required" });
    return null;
  }
  const access = await client.query<{ team_id: string }>(
    "SELECT b.team_id FROM boards b JOIN memberships m ON m.team_id=b.team_id AND m.user_id=$2 AND m.status='active' WHERE b.id=$1 AND b.deleted_at IS NULL FOR SHARE OF m FOR UPDATE OF b",
    [boardId, userId],
  );
  const teamId = access.rows[0]?.team_id;
  if (!teamId) {
    await client.query("ROLLBACK");
    reply.code(404).send({ code: "board_not_found" });
    return null;
  }
  return teamId;
}

async function persistLegacyMutation(
  client: PoolClient,
  { boardId, text, canvasCut, operationId, userId }: LegacyMutation,
  teamId: string,
  rows: { id: string; text: string; version: string }[],
  stickyId: string,
  version: number,
  bindTarget: (target: string) => string,
) {
  if (rows[0])
    await client.query(
      "UPDATE stickies SET text=$2,version=$3,updated_at=now() WHERE id=$1",
      [stickyId, text, version],
    );
  else
    await client.query(
      "INSERT INTO stickies(id,board_id,text,version) VALUES($1,$2,$3,$4)",
      [stickyId, boardId, text, version],
    );
  if (canvasCut) await publishLegacyCanvasWrite(client, boardId, operationId, stickyId,
    rows[0] ? ["text"] : createdStickyFields);
  await client.query(
    "INSERT INTO operation_receipts(operation_id,actor_id,team_id,board_id,sticky_id,request_digest,committed_version,committed_text) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [
      operationId,
      userId,
      teamId,
      boardId,
      stickyId,
      Buffer.from(bindTarget(stickyId), "hex"),
      version,
      text,
    ],
  );
}

async function mutate(
  client: PoolClient,
  reply: FastifyReply,
  mutation: LegacyMutation,
) {
  const {
    userId,
    boardId,
    operationId,
    text,
    expectedVersion,
    sessionDigest,
    beforeCommit,
    canvasCut,
    checkLease,
    commit,
    committed,
  } = mutation;
  await client.query("BEGIN");
  try {
    const teamId = await admitLegacyMutation(client, reply, mutation);
    if (!teamId) return reply;
    if (canvasCut) await lockLegacyCanvasWrite(client, boardId, operationId);
    const receipt = await client.query<{
      request_digest: Buffer;
      committed_text: string;
      committed_version: string;
      sticky_id: string;
    }>(
      "SELECT request_digest,committed_text,committed_version,sticky_id FROM operation_receipts WHERE operation_id=$1 FOR UPDATE",
      [operationId],
    );
    const bindTarget = (target: string) => operationBinding({
      actorId: userId,
      teamId,
      boardId,
      stickyId: target,
      text,
      expectedVersion: String(expectedVersion),
    });
    if (receipt.rows[0]) {
      const replay = await replayLegacyMutation(client, reply, mutation, receipt.rows[0], bindTarget);
      return replay ?? reply;
    }
    const sticky = await client.query<{
      id: string;
      text: string;
      version: string;
    }>("SELECT id,text,version FROM stickies WHERE board_id=$1 FOR UPDATE", [
      boardId,
    ]);
    const stickyId = sticky.rows[0]?.id ?? randomUUID();
    if (canvasCut && sticky.rows[0] && !await checkLease(client, stickyId)) {
      await client.query("ROLLBACK");
      return reply.code(403).send({ code: "connection_unavailable" });
    }
    const current = sticky.rows[0] ? Number(sticky.rows[0].version) : 0;
    if (current !== expectedVersion) {
      await client.query("ROLLBACK");
      return reply.code(409).send({
        code: "version_conflict",
        canonical: sticky.rows[0]
          ? {
              id: sticky.rows[0].id,
              text: sticky.rows[0].text,
              version: current,
            }
          : null,
      });
    }
    const version = current + 1;
    await persistLegacyMutation(client, mutation, teamId, sticky.rows, stickyId, version, bindTarget);
    await beforeCommit?.();
    const renewal = await renewSession(client, sessionDigest);
    if (!renewal.allowed) {
      await client.query("ROLLBACK");
      return reply.code(401).send({ code: "authentication_required" });
    }
    if (canvasCut && sticky.rows[0] && !await checkLease(client, stickyId)) {
      await client.query("ROLLBACK");
      return reply.code(403).send({ code: "connection_unavailable" });
    }
    await commit(client);
    return { id: stickyId, text, version, renewal, replay: false };
  } catch (error) {
    if (!committed()) await client.query("ROLLBACK");
    throw error;
  }
}
