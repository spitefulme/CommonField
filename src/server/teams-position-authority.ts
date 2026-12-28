import type { Client, PoolClient } from "pg";
import {
  commitPositionGroup, type PositionGroupCommand,
} from "../collaboration/canvas-mutation-repository.js";

type Connection = Client | PoolClient;
export type TeamsBoardOrigin = Readonly<{
  actorId: string;
  teamId: string;
  boardId: string;
  sessionDigest: Buffer;
  writerGeneration: string;
  writerNonce: string;
  isOriginCurrent: () => boolean;
}>;
export type TeamsTabOrigin = TeamsBoardOrigin & Readonly<{ tabId: string }>;
export type TeamsOrigin = TeamsTabOrigin & Readonly<{ digestKey: Buffer }>;

// Same barrier as writer rotation. The transaction holds the shared lock
// until settlement, including across the repository's precommit recheck.
export async function lockWriterGeneration(
  client: Connection,
  writerGeneration?: bigint | null,
  writerNonce?: string | null,
): Promise<boolean> {
  if (writerGeneration === undefined) return true;
  if (writerGeneration === null) return false;
  await client.query("SELECT pg_advisory_xact_lock_shared($1)", [741922]);
  const { rows: [epoch] } = await client.query<{ generation: string; owner_nonce: string | null }>(
    "SELECT generation,owner_nonce FROM writer_epoch WHERE singleton=true",
  );
  return epoch !== undefined && BigInt(epoch.generation) === writerGeneration &&
    (writerNonce === undefined || writerNonce === epoch.owner_nonce);
}

// Only server-captured origin data belongs here. The repository owns BEGIN,
// COMMIT and rollback; this adapter must use its transaction connection.
export function commitAuthorizedPositionGroup<C extends Connection>(
  db: C, origin: TeamsOrigin, command: PositionGroupCommand,
) {
  const { actorId, teamId, boardId, tabId } = origin;
  const captured = { ...origin, sessionDigest: Buffer.from(origin.sessionDigest) };
  return commitPositionGroup(db, {
    actorId, teamId, boardId, tabId, digestKey: Buffer.from(origin.digestKey),
    checkAuthority: (client) => admitTeamsOrigin(client, captured),
  }, command);
}

export type TeamsOriginDenial = "request_protection_failed" | "writer_ownership_lost" | "session_invalid" | "membership_revoked";

export async function checkTeamsOrigin(client: Connection, origin: TeamsBoardOrigin, renewSession = false): Promise<{ boardRevision: string } | { denied: TeamsOriginDenial }> {
  const { actorId, teamId, boardId, writerNonce, isOriginCurrent, sessionDigest } = origin;
  if (!/^[1-9]\d*$/.test(origin.writerGeneration) || !writerNonce ||
      sessionDigest.length !== 32) return { denied: "request_protection_failed" };
  const generation = BigInt(origin.writerGeneration);
  if (!(await lockWriterGeneration(client, generation, writerNonce))) return { denied: "writer_ownership_lost" };
  const session = await client.query(
        `SELECT 1 FROM public.sessions
         WHERE id_digest=$1 AND user_id=$2 AND revoked_at IS NULL
           AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp()
         FOR ${renewSession ? "UPDATE" : "SHARE"}`, [sessionDigest, actorId],
  );
  if (session.rowCount !== 1) return { denied: "session_invalid" };
  const membership = await client.query<{ lifecycle_revision: string }>(
        `SELECT b.lifecycle_revision FROM public.memberships m
         JOIN public.boards b ON b.team_id=m.team_id
         WHERE b.id=$1 AND b.team_id=$2 AND m.user_id=$3 AND m.status='active' AND b.deleted_at IS NULL
         FOR SHARE OF m`, [boardId, teamId, actorId],
  );
  if (membership.rowCount !== 1) return { denied: "membership_revoked" };
  if (!isOriginCurrent()) return { denied: "writer_ownership_lost" };
  return { boardRevision: membership.rows[0]!.lifecycle_revision };
}

export async function admitTeamsOrigin(client: Connection, origin: TeamsBoardOrigin, renewSession = false) {
  const result = await checkTeamsOrigin(client, origin, renewSession);
  return "denied" in result ? null : result;
}

// The caller already owns the session write lock and commits this renewal
// with the admitted protected activity.
export async function renewTeamsOriginActivity(client: Connection, origin: TeamsBoardOrigin) {
  const renewed = await client.query(
    `UPDATE public.sessions
     SET idle_expires_at=LEAST(absolute_expires_at,clock_timestamp()+interval '30 minutes'),
         last_seen_at=clock_timestamp(), deadline_version=deadline_version+1
     WHERE id_digest=$1 AND user_id=$2 AND revoked_at IS NULL
       AND LEAST(absolute_expires_at,idle_expires_at)>clock_timestamp()`,
    [origin.sessionDigest, origin.actorId],
  );
  return renewed.rowCount === 1;
}
