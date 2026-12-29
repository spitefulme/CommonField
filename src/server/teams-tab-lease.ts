import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Client, PoolClient } from "pg";
import { dualProofProfile } from "../collaboration/teams-protocol.js";
import { checkTeamsOrigin, lockWriterGeneration, renewTeamsOriginActivity, type TeamsOriginDenial, type TeamsBoardOrigin, type TeamsTabOrigin } from "./teams-position-authority.js";
import { readEventRange } from "./teams-board-state.js";

type Connection = Client | PoolClient;
type LeaseProof = { leaseId: string; token: string; connectionId: string; writerEpoch: string };
type LeaseRequest = {
  action: "acquire" | "renew" | "release";
  objectId: string;
  tabProof: string;
  proof?: LeaseProof;
};
type LeaseOutcome = { status: "denied" | "released" } | { status: "conflict"; ownerDisplayName?: string } | {
  status: "granted";
  lease: { objectId: string; proof: LeaseProof; serverTime: string; expiresAt: string };
};
type Tab = {
  continuity_digest: Buffer;
  command_digest: Buffer | null;
  connection_id: string | null;
  writer_epoch: string | null;
};

const denied = { status: "denied" } as const;
const digest = (proof: string) => createHash("sha256").update(proof).digest();
const newProof = () => randomBytes(32).toString("base64url");
const matches = (stored: Buffer | null, proof: string) =>
  stored !== null && /^[A-Za-z0-9_-]{43}$/.test(proof) && timingSafeEqual(stored, digest(proof));

// Called with a dedicated connection. The existing writer and board gates
// are held until settlement. Capture origin before awaiting any database work.
async function underBoard<T, Origin extends TeamsBoardOrigin>(
  db: Connection, source: Origin, work: (origin: Origin, cursor: string) => Promise<T | null>,
  renewSession = false, reportDenial?: (reason: TeamsOriginDenial) => void,
): Promise<T | null> {
  const origin = { ...source, sessionDigest: Buffer.from(source.sessionDigest) };
  const admitted = async (renew = false) => {
    const result = await checkTeamsOrigin(db, origin, renew);
    if (!("denied" in result)) return true;
    reportDenial?.(result.denied);
    return false;
  };
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL transaction_timeout = '2s'");
    await db.query("SET LOCAL lock_timeout = '1s'");
    if (await admitted(renewSession)) {
      const { rows: [board] } = await db.query<{ canvas_event_cursor: string }>(
        "SELECT canvas_event_cursor FROM public.boards WHERE id=$1 AND team_id=$2 AND deleted_at IS NULL FOR UPDATE",
        [origin.boardId, origin.teamId],
      );
      if (board) {
        const result = await work(origin, board.canvas_event_cursor);
        if (result !== null && await admitted()) {
          await db.query("COMMIT");
          return result;
        }
      }
    }
    await db.query("ROLLBACK");
    return null;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function findTab(db: Connection, origin: TeamsTabOrigin) {
  const { rows: [tab] } = await db.query<Tab>(
    `SELECT continuity_digest,command_digest,connection_id,writer_epoch
     FROM public.canvas_tabs WHERE tab_id=$1 AND board_id=$2 AND actor_id=$3 AND session_digest=$4`,
    [origin.tabId, origin.boardId, origin.actorId, origin.sessionDigest],
  );
  return tab;
}

// Requires the same board lock that serializes socket replacement.
export async function hasTeamsConnection(
  db: Connection, origin: TeamsTabOrigin, connectionId: string, commandProof: string,
) {
  const tab = await findTab(db, origin);
  return Boolean(tab?.connection_id === connectionId && tab.writer_epoch === origin.writerGeneration &&
    matches(tab.command_digest, commandProof) && origin.isOriginCurrent());
}

export async function hasTeamsTextLease(
  db: Connection, origin: TeamsTabOrigin, connectionId: string, objectId: string, proof: LeaseProof,
) {
  if (proof.connectionId !== connectionId || proof.writerEpoch !== origin.writerGeneration) return false;
  const { rows: [lease] } = await db.query<{ token_digest: Buffer }>(
    `SELECT token_digest FROM public.canvas_text_leases
     WHERE board_id=$1 AND object_id=$2 AND tab_id=$3 AND connection_id=$4
       AND lease_id=$5 AND expires_at>clock_timestamp()`,
    [origin.boardId, objectId, origin.tabId, connectionId, proof.leaseId],
  );
  return Boolean(lease && matches(lease.token_digest, proof.token));
}

// A lease is authoritative only while its exact tab owner is still admitted.
const leaseOwnerJoins = `JOIN public.boards b ON b.id=t.board_id
  JOIN public.sessions s ON s.id_digest=t.session_digest AND s.user_id=t.actor_id
  JOIN public.memberships m ON m.team_id=b.team_id AND m.user_id=t.actor_id AND m.status='active'`;
const liveLeaseSession = "s.revoked_at IS NULL AND LEAST(s.absolute_expires_at,s.idle_expires_at)>clock_timestamp()";

export async function teamsTextLeaseHeld(
  db: Connection, boardId: string, objectId: string, generation: bigint | null | undefined,
) {
  const result = await db.query(
    `SELECT 1 FROM public.canvas_text_leases l JOIN public.canvas_tabs t
       ON t.board_id=l.board_id AND t.tab_id=l.tab_id AND t.connection_id=l.connection_id
     ${leaseOwnerJoins}
     WHERE l.board_id=$1 AND l.object_id=$2 AND t.writer_epoch=$3 AND l.expires_at>clock_timestamp()
       AND ${liveLeaseSession}`,
    [boardId, objectId, generation ?? null],
  );
  return result.rowCount === 1;
}

// The caller holds the board lock through rollback or commit. This lease is
// created and released within that same transaction if no live holder exists.
export async function beginInverseTextLease(
  db: Connection, origin: TeamsTabOrigin, connectionId: string, objectId: string, proof?: LeaseProof,
) {
  if (await teamsTextLeaseHeld(db, origin.boardId, objectId, BigInt(origin.writerGeneration))) {
    if (!proof || !await hasTeamsTextLease(db, origin, connectionId, objectId, proof)) return null;
    return async () => hasTeamsTextLease(db, origin, connectionId, objectId, proof);
  }
  const leaseId = randomUUID();
  await db.query(
    `INSERT INTO public.canvas_text_leases(board_id,object_id,tab_id,connection_id,lease_id,token_digest,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,statement_timestamp()+interval '2 seconds')
     ON CONFLICT(board_id,object_id) DO UPDATE SET
       tab_id=excluded.tab_id,connection_id=excluded.connection_id,lease_id=excluded.lease_id,
       token_digest=excluded.token_digest,expires_at=excluded.expires_at`,
    [origin.boardId, objectId, origin.tabId, connectionId, leaseId, digest(newProof())],
  );
  return async () => {
    const released = await db.query("DELETE FROM public.canvas_text_leases WHERE lease_id=$1 AND expires_at>clock_timestamp()", [leaseId]);
    return released.rowCount === 1;
  };
}

export function issueTeamsTabGrant(db: Connection, source: TeamsBoardOrigin) {
  return underBoard(db, source, async (origin) => {
    const tabId = randomUUID();
    const proof = newProof();
    await db.query(
      "INSERT INTO public.canvas_tabs(tab_id,board_id,actor_id,session_digest,continuity_digest) VALUES($1,$2,$3,$4,$5)",
      [tabId, origin.boardId, origin.actorId, origin.sessionDigest, digest(proof)],
    );
    return await renewTeamsOriginActivity(db, origin) ? { tabId, proof } : null;
  }, true);
}

export function acceptTeamsSubscription(
  db: Connection, source: TeamsTabOrigin, profile: string, tabProof: string,
  reportDenial?: (reason: TeamsOriginDenial) => void,
) {
  if (profile !== dualProofProfile) return Promise.resolve(null);
  return underBoard(db, source, async (origin, eventCursor) => {
    const tab = await findTab(db, origin);
    if (!tab || !matches(tab.continuity_digest, tabProof)) return null;
    const connectionId = randomUUID();
    const commandProof = newProof();
    await db.query("DELETE FROM public.canvas_text_leases WHERE board_id=$1 AND tab_id=$2", [origin.boardId, origin.tabId]);
    await db.query(
      `UPDATE public.canvas_tabs SET connection_id=$2, command_digest=$3, writer_epoch=$4,
       connection_generation=connection_generation+1 WHERE tab_id=$1`,
      [origin.tabId, connectionId, digest(commandProof), origin.writerGeneration],
    );
    return { type: "subscription.ready" as const, connectionId, commandProof, writerEpoch: origin.writerGeneration, eventCursor };
  }, false, reportDenial);
}

type TeamsContinuity =
  | { origin: TeamsTabOrigin; ready: NonNullable<Awaited<ReturnType<typeof acceptTeamsSubscription>>> }
  | { denied: TeamsOriginDenial };

export async function acceptTeamsContinuity(
  db: Connection, source: TeamsBoardOrigin, profile: string, proof: string,
): Promise<TeamsContinuity> {
  if (profile !== dualProofProfile || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return { denied: "request_protection_failed" };
  const { rows: [tab] } = await db.query<{ tab_id: string }>(
    `SELECT tab_id FROM public.canvas_tabs WHERE board_id=$1 AND actor_id=$2
     AND session_digest=$3 AND continuity_digest=$4`,
    [source.boardId, source.actorId, source.sessionDigest, digest(proof)],
  );
  if (!tab) return { denied: "request_protection_failed" };
  const origin = { ...source, tabId: tab.tab_id };
  let failure: TeamsOriginDenial = "request_protection_failed";
  const ready = await acceptTeamsSubscription(db, origin, profile, proof, (reason) => { failure = reason; });
  return ready ? { origin, ready } : { denied: failure };
}

// Delivery takes a fresh ordered read cut. Perform the synchronous send while
// the session, membership, epoch, tab and board barriers still cover the cut.
export type TeamsDeliveryFailure = TeamsOriginDenial | "backpressure_resync";
type CollaborationRow = { actor_id: string; connection_id: string; tab_id: string;
  session_digest: Buffer; display_name: string; session_remaining_ms: string;
  object_id: string | null; expires_at: Date | null; lease_remaining_ms: string | null };
type DeliveryProjection = {
  readonly connections?: readonly string[];
  readonly onOverflow?: () => void;
};


export async function deliverTeamsConnection(
  db: Connection, origin: TeamsTabOrigin, connectionId: string, commandProof: string,
  afterCursor: string | null, send: (range: Awaited<ReturnType<typeof readEventRange>> | null,
    collaboration?: CollaborationRow[]) => TeamsDeliveryFailure | null,
  { connections, onOverflow: onProjectionOverflow }: DeliveryProjection = {},
): Promise<TeamsDeliveryFailure | null> {
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL transaction_timeout = '2s'");
    await db.query("SET LOCAL lock_timeout = '1s'");
    const admission = await checkTeamsOrigin(db, origin);
    if ("denied" in admission) return admission.denied;
    const { rows: [board] } = await db.query<{ canvas_event_cursor: string }>(
      "SELECT canvas_event_cursor FROM public.boards WHERE id=$1 AND team_id=$2 AND deleted_at IS NULL FOR SHARE",
      [origin.boardId, origin.teamId],
    );
    if (!board) return "membership_revoked";
    const tab = await findTab(db, origin);
    if (!tab) return "request_protection_failed";
    if (tab.writer_epoch !== origin.writerGeneration) return "writer_ownership_lost";
    if (tab.connection_id !== connectionId) return "backpressure_resync";
    if (!matches(tab.command_digest, commandProof)) return "request_protection_failed";
    const range = afterCursor === null ? null : await readEventRange(db, origin.boardId, afterCursor, board.canvas_event_cursor);
    const collaboration = connections?.length ? (await db.query<CollaborationRow>(
      `SELECT t.actor_id,t.connection_id,u.display_name,l.object_id,l.expires_at,t.tab_id,t.session_digest,
         GREATEST(0,floor(EXTRACT(EPOCH FROM (LEAST(s.absolute_expires_at,s.idle_expires_at)-clock_timestamp()))*1000))::bigint AS session_remaining_ms,
         CASE WHEN l.object_id IS NOT NULL THEN
           GREATEST(0,floor(EXTRACT(EPOCH FROM (l.expires_at-clock_timestamp()))*1000))::bigint
         END AS lease_remaining_ms
       FROM public.canvas_tabs t ${leaseOwnerJoins}
       JOIN public.users u ON u.id=t.actor_id
       LEFT JOIN public.canvas_text_leases l ON l.board_id=t.board_id AND l.tab_id=t.tab_id
         AND l.connection_id=t.connection_id AND l.expires_at>clock_timestamp()
       WHERE t.board_id=$1 AND t.writer_epoch=$2 AND t.connection_id=ANY($3::uuid[])
         AND ${liveLeaseSession}
       ORDER BY t.connection_id,l.object_id LIMIT 129 FOR SHARE OF t,s,m SKIP LOCKED`, [origin.boardId, origin.writerGeneration, connections],
    )).rows : undefined;
    // The optional projection has an independent bound. Withhold it on
    // overflow without discarding the ordered committed range.
    const overflow = collaboration !== undefined && collaboration.length > 128;
    if (overflow) onProjectionOverflow?.();
    const boundedCollaboration = overflow ? [] : collaboration;
    const beforeSend = await checkTeamsOrigin(db, origin);
    return "denied" in beforeSend ? beforeSend.denied : send(range, boundedCollaboration);
  } finally {
    await db.query("ROLLBACK");
  }
}

/** Retire only the observed connection's leases, even after session revocation. */
export async function retireTeamsConnectionLeases(db: Connection, origin: TeamsTabOrigin, connectionId: string) {
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL transaction_timeout = '2s'");
    await db.query("SET LOCAL lock_timeout = '1s'");
    if (await lockWriterGeneration(db, BigInt(origin.writerGeneration), origin.writerNonce)) {
      // The common board lock orders cleanup against acquire and replacement.
      const board = await db.query("SELECT id FROM public.boards WHERE id=$1 FOR UPDATE", [origin.boardId]);
      if (board.rowCount) await db.query(
        `DELETE FROM public.canvas_text_leases l USING public.canvas_tabs t
         WHERE l.board_id=$1 AND l.tab_id=$2 AND l.connection_id=$3
           AND t.board_id=l.board_id AND t.tab_id=l.tab_id AND t.connection_id=l.connection_id
           AND t.writer_epoch=$4`,
        [origin.boardId, origin.tabId, connectionId, origin.writerGeneration],
      );
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

export async function applyTeamsTextLease(db: Connection, source: TeamsTabOrigin, input: LeaseRequest): Promise<LeaseOutcome> {
  const request = { ...input, proof: input.proof && { ...input.proof } };
  return (await underBoard<LeaseOutcome, TeamsTabOrigin>(db, source, async (origin) => {
    const tab = await findTab(db, origin);
    if (!tab?.connection_id || tab.writer_epoch !== origin.writerGeneration ||
        !matches(tab.command_digest, request.tabProof)) return null;
    const key = [origin.boardId, request.objectId];
    const { rowCount: target } = await db.query(
      `SELECT 1 FROM public.stickies WHERE board_id=$1 AND id=$2
       UNION ALL SELECT 1 FROM public.canvas_text_objects WHERE board_id=$1 AND id=$2 AND is_live`, key,
    );
    if (target !== 1) return null;
    const { rows: [current] } = await db.query<{
      lease_id: string; tab_id: string; connection_id: string; token_digest: Buffer;
    }>(
      `SELECT lease_id,tab_id,connection_id,token_digest FROM public.canvas_text_leases
       WHERE board_id=$1 AND object_id=$2 AND expires_at>clock_timestamp()`, key,
    );
    if (request.action === "acquire") {
      if (current) {
        const { rows: [owner] } = await db.query<{ display_name: string }>(
          `SELECT u.display_name FROM public.canvas_tabs t
           JOIN public.users u ON u.id=t.actor_id
           ${leaseOwnerJoins}
           WHERE t.board_id=$1 AND t.connection_id=$2 AND t.tab_id=$3 AND t.writer_epoch=$4
             AND ${liveLeaseSession}`,
          [origin.boardId, current.connection_id, current.tab_id, origin.writerGeneration],
        );
        if (owner) return { status: "conflict", ownerDisplayName: owner.display_name };
      }
    } else {
      const proof = request.proof;
      if (!proof || current?.tab_id !== origin.tabId || current.connection_id !== tab.connection_id ||
          proof.connectionId !== tab.connection_id || proof.writerEpoch !== origin.writerGeneration ||
          proof.leaseId !== current.lease_id || !matches(current.token_digest, proof.token)) return null;
      if (request.action === "release") {
        await db.query("DELETE FROM public.canvas_text_leases WHERE board_id=$1 AND object_id=$2", key);
        return { status: "released" };
      }
    }
    const leaseId = request.action === "renew" ? request.proof!.leaseId : randomUUID();
    const token = request.action === "renew" ? request.proof!.token : newProof();
    const { rows: [time] } = await db.query<{ server_time: Date; expires_at: Date }>(
      `INSERT INTO public.canvas_text_leases(board_id,object_id,tab_id,connection_id,lease_id,token_digest,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,statement_timestamp()+interval '30 seconds')
       ON CONFLICT(board_id,object_id) DO UPDATE SET
         tab_id=excluded.tab_id,connection_id=excluded.connection_id,lease_id=excluded.lease_id,
         token_digest=excluded.token_digest,expires_at=excluded.expires_at
       RETURNING statement_timestamp() AS server_time,expires_at`,
      [...key, origin.tabId, tab.connection_id, leaseId, digest(token)],
    );
    return { status: "granted", lease: { objectId: request.objectId,
      proof: { leaseId, token, connectionId: tab.connection_id, writerEpoch: origin.writerGeneration },
      serverTime: time!.server_time.toISOString(), expiresAt: time!.expires_at.toISOString() } };
  })) ?? denied;
}
