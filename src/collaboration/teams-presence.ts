export type PresenceConnection = {
  boardId: string;
  actorId: string;
  sessionId: string;
  connectionId: string;
  tabId: string;
  writerEpoch: string;
  displayName: string;
};

type Point = { x: number; y: number };
type Participant = Pick<PresenceConnection, "actorId" | "connectionId" | "displayName"> & {
  cursor?: Point;
  editingObjectId?: string;
};
type PresenceFrame = { type: "presence.changed"; participants: Participant[] };

type Entry = { connection: Readonly<PresenceConnection>; cursor?: { point: Point; at: number } };
type Board = { actors: Map<string, Map<string, Entry>>; size: number };
type Eligibility = (connection: Readonly<PresenceConnection>) => boolean;
type CurrentLease = (connection: Readonly<PresenceConnection>) => string | undefined;
type PresenceProjection = {
  now: number;
  displayName?: (connection: Readonly<PresenceConnection>) => string;
  onOverflow?: (reason: "cursor_omitted" | "roster_omitted") => void;
};
const PROCESS_CAP = 4096;
export const presenceBoardCap = 128;
const ACTOR_CAP = 8;
export const presenceProjectionCap = 16 * 1024;
const encoder = new TextEncoder();

function sameConnection(current: PresenceConnection, candidate: PresenceConnection): boolean {
  return current.connectionId === candidate.connectionId && current.sessionId === candidate.sessionId &&
    current.writerEpoch === candidate.writerEpoch;
}

function boundPresenceFrame(frame: PresenceFrame, projection: PresenceProjection | undefined): PresenceFrame {
  if (encoder.encode(JSON.stringify(frame)).byteLength <= presenceProjectionCap) return frame;
  const hadCursor = frame.participants.some(participant => participant.cursor !== undefined);
  for (const participant of frame.participants) delete participant.cursor;
  if (encoder.encode(JSON.stringify(frame)).byteLength <= presenceProjectionCap) {
    if (hadCursor) projection?.onOverflow?.("cursor_omitted");
    return frame;
  }
  projection?.onOverflow?.("roster_omitted");
  return { type: "presence.changed", participants: [] };
}

// The caller admits every join/update and rechecks protected deliveries.
// This process-local registry never authenticates a socket or renews a session.
export class TeamsPresence {
  private readonly boards = new Map<string, Board>();
  private readonly activity = new Map<string, number[]>();
  private size = 0;

  join(connection: PresenceConnection): boolean {
    const { boardId, actorId, tabId, writerEpoch, sessionId, connectionId, displayName } = connection;
    const board = this.boards.get(boardId) ?? { actors: new Map<string, Map<string, Entry>>(), size: 0 };
    const tabs = board.actors.get(actorId) ?? new Map<string, Entry>();
    const previous = tabs.get(tabId);
    if (previous) {
      if (BigInt(previous.connection.writerEpoch) > BigInt(writerEpoch)) return false;
      if (sameConnection(previous.connection, connection)) return true;
    } else {
      if (this.size >= PROCESS_CAP || board.size >= presenceBoardCap || tabs.size >= ACTOR_CAP) return false;
      this.size++;
      board.size++;
    }
    tabs.set(tabId, { connection: Object.freeze({ boardId, actorId, tabId, writerEpoch, sessionId, connectionId, displayName }) });
    board.actors.set(actorId, tabs);
    this.boards.set(boardId, board);
    return true;
  }

  leave(connection: PresenceConnection): boolean {
    const board = this.boards.get(connection.boardId);
    const tabs = board?.actors.get(connection.actorId);
    const entry = tabs?.get(connection.tabId);
    if (!board || !tabs || !entry || !sameConnection(entry.connection, connection)) return false;
    tabs.delete(connection.tabId);
    this.size--;
    board.size--;
    if (!tabs.size) board.actors.delete(connection.actorId);
    if (!board.size) this.boards.delete(connection.boardId);
    return true;
  }

  update(connection: PresenceConnection, cursor: Point | undefined, now: number): boolean {
    const entry = this.boards.get(connection.boardId)?.actors.get(connection.actorId)?.get(connection.tabId);
    if (!entry || !sameConnection(entry.connection, connection) || !this.acceptActivity(connection, now)) return false;
    if (cursor) entry.cursor = { point: { x: cursor.x, y: cursor.y }, at: now };
    else delete entry.cursor;
    return true;
  }

  private acceptActivity(connection: PresenceConnection, now: number): boolean {
    if (!Number.isFinite(now)) return false;
    const key = JSON.stringify([connection.boardId, connection.actorId]);
    const recent = (this.activity.get(key) ?? []).filter((time) => now - time < 1000);
    if (recent.length >= 10) return false;
    // Keep recent activity through disconnect so cycling connections cannot
    // reset the actor's window. Expired buckets are reclaimed before allocation.
    if (!this.activity.has(key) && this.activity.size >= PROCESS_CAP) {
      for (const [actor, times] of this.activity) {
        if (now - times.at(-1)! >= 1000) this.activity.delete(actor);
      }
      if (this.activity.size >= PROCESS_CAP) return false;
    }
    recent.push(now);
    this.activity.set(key, recent);
    return true;
  }

  removeWhere(matches: Eligibility): string[] {
    const affected = new Set<string>();
    for (const board of this.boards.values()) {
      for (const tabs of board.actors.values()) {
        for (const { connection } of tabs.values()) {
          if (matches(connection) && this.leave(connection)) affected.add(connection.boardId);
        }
      }
    }
    return [...affected];
  }

  frame(boardId: string, isCurrent: Eligibility, editingObject?: CurrentLease,
    projection?: PresenceProjection,
  ): PresenceFrame {
    const frame: PresenceFrame = { type: "presence.changed", participants: [] };
    const board = this.boards.get(boardId);
    if (!board) return frame;
    for (const tabs of board.actors.values()) {
      for (const entry of tabs.values()) {
        if (projection && entry.cursor && projection.now - entry.cursor.at >= 5_000) delete entry.cursor;
        const { connection, cursor } = entry;
        if (!isCurrent(connection)) continue;
        const { actorId, connectionId } = connection;
        const displayName = projection?.displayName?.(connection) ?? connection.displayName;
        const editingObjectId = editingObject?.(connection);
        frame.participants.push({ actorId, connectionId, displayName,
          ...(cursor && { cursor: { ...cursor.point } }), ...(editingObjectId !== undefined && { editingObjectId }),
        });
      }
    }
    return boundPresenceFrame(frame, projection);
  }
}
