import {
  decodeTeamsFrame, dualProofProfile, snapshotSchema, tabGrantSchema,
  type TeamsBoardEvent, type TeamsSnapshot,
} from "../collaboration/teams-protocol.js";
import { projectConnector, type ConnectorObject } from "../board-content/connector-geometry.js";

import { createTeamsRecovery } from "./teams-recovery.js";

type Scope = Readonly<{ boardId: string; teamId: string }>;
type Status = "awaiting-ready" | "resnapshot" | "ready" | "reconnect" | "invalidated";
export type TeamsSessionView = Readonly<{ status: Status; snapshot: TeamsSnapshot | null }>;
type Admission = {
  tabProof: string; connectionId: string; writerEpoch: string; expectedBoardRevision: string;
};

function coherent(snapshot: TeamsSnapshot, scope: Scope) {
  if (snapshot.board.boardId !== scope.boardId || snapshot.board.teamId !== scope.teamId ||
      snapshot.board.lifecycle !== "live") return false;
  const used = new Set<string>();
  for (const item of [...snapshot.objects, ...snapshot.connectors, ...snapshot.deleted]) {
    if (item.boardId !== scope.boardId || used.has(item.id)) return false;
    used.add(item.id);
  }
  if (snapshot.deleted.some((item) => item.kind === "board")) return false;
  const geometry = new Map<string, ConnectorObject>();
  for (const item of snapshot.objects) {
    if ((item.x + item.width > 1_000_000 || item.y + item.height > 1_000_000) &&
        (item.kind !== "sticky" || item.admission !== "legacy-projected")) return false;
    const { admission, ...rectangle } = item;
    geometry.set(item.id, { ...rectangle, ...(admission ? { admission } : {}), status: "live" });
  }
  return snapshot.connectors.every((item) => projectConnector(item, geometry) !== null);
}

type LiveSessionObject = TeamsSnapshot["objects"][number] | TeamsSnapshot["connectors"][number];
function sessionObjectKind(item: LiveSessionObject) {
  return "kind" in item ? item.kind : "connector";
}
function rejectUpsert(item: LiveSessionObject, previous: LiveSessionObject | undefined, deleted: boolean) {
  return deleted || (previous !== undefined && (BigInt(item.version) <= BigInt(previous.version) ||
    sessionObjectKind(previous) !== sessionObjectKind(item)));
}

function applyEvent(snapshot: TeamsSnapshot, event: TeamsBoardEvent, scope: Scope): TeamsSnapshot | null {
  const objects = new Map(snapshot.objects.map((item) => [item.id, item]));
  const connectors = new Map(snapshot.connectors.map((item) => [item.id, item]));
  const deleted = new Map(snapshot.deleted.map((item) => [item.id, item]));
  const touched = new Set<string>();
  for (const item of [...event.upserts, ...event.deletions]) {
    if (item.boardId !== scope.boardId || touched.has(item.id)) return null;
    touched.add(item.id);
  }
  for (const item of event.upserts) {
    const previous = objects.get(item.id) ?? connectors.get(item.id);
    if (rejectUpsert(item, previous, deleted.has(item.id))) return null;
    if ("kind" in item) objects.set(item.id, item);
    else connectors.set(item.id, item);
  }
  for (const item of event.deletions) {
    const target = objects.get(item.id) ?? connectors.get(item.id);
    if (!target || sessionObjectKind(target) !== item.kind) return null;
    objects.delete(item.id);
    connectors.delete(item.id);
    deleted.set(item.id, item);
  }
  const updated = {
    ...snapshot, eventCursor: event.eventCursor, objects: [...objects.values()],
    connectors: [...connectors.values()], deleted: [...deleted.values()],
  };
  return coherent(updated, scope) ? updated : null;
}

// The transport must supply the actual negotiated WebSocket protocol and must
// close/invalidate this binding on socket/readiness/authority loss. This
// controller deliberately owns no socket, submission queue or durable state.
export function createTeamsSession(scope: Scope, rawGrant: unknown) {
  const grant = tabGrantSchema.safeParse(rawGrant);
  let continuity = grant.success ? grant.data.proof : null;
  let handle: symbol | null = null;
  let subscribed = false;
  let ready: { connectionId: string; writerEpoch: string; commandProof: string } | null = null;
  let lastConnectionId: string | null = null;
  let minimumWriterEpoch = 0n;
  let minimumCursor = 0n;
  let status: Status = continuity ? "reconnect" : "invalidated";
  let snapshot: TeamsSnapshot | null = null;
  const recovery = createTeamsRecovery(scope.boardId);
  let generation = 0;
  let acceptEarly = true;

  function close(connection: symbol) {
    if (handle !== connection) return;
    recovery.reset(connection, minimumCursor.toString());
    generation++;
    handle = null;
    subscribed = false;
    ready = null;
    status = "reconnect";
  }
  function invalidate(connection: symbol) {
    if (handle !== connection) return;
    close(connection);
    continuity = null;
    snapshot = null;
    status = "invalidated";
  }
  function resnapshot(cursor?: string) {
    if (cursor !== undefined && BigInt(cursor) > minimumCursor) minimumCursor = BigInt(cursor);
    generation++;
    status = "resnapshot";
    return "resnapshot" as const;
  }
  function receiveBoardEvent(connection: symbol, event: TeamsBoardEvent) {
      if (event.boardId !== scope.boardId) {
        recovery.requireCut(connection, minimumCursor.toString());
        return resnapshot();
      }
      const cursor = BigInt(event.eventCursor);
      if (snapshot && cursor <= BigInt(snapshot.eventCursor)) return "ignored" as const;
      const boardDeletion = event.deletions.find((item) => item.kind === "board");
      if (boardDeletion) {
        if (boardDeletion.id !== scope.boardId || boardDeletion.boardId !== scope.boardId) {
          recovery.requireCut(connection, event.eventCursor);
          return resnapshot(event.eventCursor);
        }
        invalidate(connection);
        return "invalidated" as const;
      }
      if (status !== "ready" || !snapshot) {
        if (!acceptEarly) {
          resnapshot(event.eventCursor);
          recovery.requireCut(connection, minimumCursor.toString());
          return "resnapshot" as const;
        }
        const held = recovery.hold(connection, event);
        if (held !== "ignored") generation++;
        return held === "resnapshot" ? "resnapshot" as const : "ignored" as const;
      }
      if (cursor !== BigInt(snapshot.eventCursor) + 1n) {
        resnapshot(event.eventCursor);
        recovery.reset(connection, minimumCursor.toString());
        return "resnapshot" as const;
      }
      const next = applyEvent(snapshot, event, scope);
      if (!next) {
        resnapshot(event.eventCursor);
        recovery.reset(connection, minimumCursor.toString());
        return "resnapshot" as const;
      }
      snapshot = next;
      minimumCursor = cursor;
      generation++;
      return "accepted" as const;
  }
  // Stage the complete cut before any asynchronous layout qualification.
  // A later event or connection retirement invalidates the staged candidate.
  function stageSnapshot(connection: symbol, input: unknown) {
    if (handle !== connection || !ready) return "invalid" as const;
    const next = snapshotSchema.safeParse(input);
    if (next.success && next.data.board.boardId === scope.boardId &&
        next.data.board.teamId === scope.teamId && next.data.board.lifecycle !== "live" &&
        BigInt(next.data.eventCursor) >= minimumCursor &&
        (!snapshot || BigInt(next.data.board.lifecycleRevision) >= BigInt(snapshot.board.lifecycleRevision))) {
      invalidate(connection);
      return "invalid" as const;
    }
    if (!next.success || !coherent(next.data, scope) ||
        (snapshot && (BigInt(next.data.snapshotRevision) < BigInt(snapshot.snapshotRevision) ||
          BigInt(next.data.board.lifecycleRevision) < BigInt(snapshot.board.lifecycleRevision)))) return "invalid" as const;
    if (BigInt(next.data.eventCursor) < minimumCursor) return "stale" as const;
    const events = recovery.preview(connection, next.data.eventCursor);
    if (!events) {
      recovery.reconcile(connection, next.data.eventCursor);
      return "retry" as const;
    }
    let candidate = next.data;
    for (const event of events) {
      const applied = applyEvent(candidate, event, scope);
      if (!applied) {
        minimumCursor = BigInt(events.at(-1)!.eventCursor);
        recovery.reset(connection, minimumCursor.toString());
        resnapshot();
        return "retry" as const;
      }
      candidate = applied;
    }
    const stagedAt = generation;
    const isCurrent = () => handle === connection && generation === stagedAt;
    return {
      snapshot: candidate,
      isCurrent,
      commit() {
        if (!isCurrent()) return false;
        snapshot = candidate;
        minimumCursor = BigInt(candidate.eventCursor);
        recovery.reset(connection, candidate.eventCursor);
        generation++;
        acceptEarly = true;
        status = "ready";
        return true;
      },
    };
  }

  return {
    open(profile: string): symbol | null {
      if (handle !== null) close(handle);
      if (profile !== dualProofProfile || !continuity) return null;
      // A closure from an earlier socket can never use the new handle.
      handle = Symbol();
      status = "awaiting-ready";
      return handle;
    },
    subscribe(connection: symbol) {
      if (handle !== connection || subscribed || !continuity) return null;
      subscribed = true;
      return { type: "subscribe" as const, tabProof: continuity };
    },
    close,
    invalidate,
    receive(connection: symbol, input: unknown) {
      if (handle !== connection || !subscribed) return "ignored" as const;
      const frame = decodeTeamsFrame(dualProofProfile, input);
      if (frame?.type === "authority.invalidated") {
        invalidate(connection);
        return "invalidated" as const;
      }
      if (!ready || frame?.type === "subscription.ready") {
        if (ready || frame?.type !== "subscription.ready" || !("commandProof" in frame) ||
            typeof frame.commandProof !== "string" ||
            frame.commandProof === continuity || frame.connectionId === lastConnectionId ||
            BigInt(frame.writerEpoch) < minimumWriterEpoch) {
          close(connection);
          return "reconnect" as const;
        }
        ready = { connectionId: frame.connectionId, writerEpoch: frame.writerEpoch, commandProof: frame.commandProof };
        lastConnectionId = frame.connectionId;
        minimumWriterEpoch = BigInt(frame.writerEpoch);
        resnapshot(frame.eventCursor);
        acceptEarly = true;
        recovery.reset(connection, minimumCursor.toString());
        return "accepted" as const;
      }
      if (!frame) {
        recovery.requireCut(connection, minimumCursor.toString());
        return resnapshot();
      }
      if (frame.type === "resync.required") {
        resnapshot(frame.eventCursor);
        recovery.requireCut(connection, minimumCursor.toString());
        return "resnapshot" as const;
      }
      if (frame.type !== "board.committed") return "ignored" as const;
      return receiveBoardEvent(connection, frame.event);
    },
    stageSnapshot,
    installSnapshot(connection: symbol, input: unknown, layoutCompatible: boolean) {
      if (handle !== connection || !ready) return false;
      const staged = stageSnapshot(connection, input);
      if (layoutCompatible && typeof staged !== "string") return staged.commit();
      if (handle === connection) {
        if (!layoutCompatible) acceptEarly = false;
        resnapshot();
      }
      return false;
    },
    // Used at the synchronous transport handoff only. No proof enters the
    // view, is stored by a queue, or is returned from this method.
    handoff(connection: symbol, send: (admission: Admission) => undefined) {
      if (handle !== connection || status !== "ready" || !ready || !snapshot) return false;
      send({
        tabProof: ready.commandProof, connectionId: ready.connectionId, writerEpoch: ready.writerEpoch,
        expectedBoardRevision: snapshot.board.lifecycleRevision,
      });
      return true;
    },
    view(): TeamsSessionView { return { status, snapshot }; },
  };
}
