import type { TeamsBoardEvent } from "../collaboration/teams-protocol.js";

const MAX_EVENTS = 128;
const MAX_WIRE_BYTES = 128 * 1024;

// Operates on decoded events from an already authorized subscription. The
// caller still owns snapshot and replay validation before publishing a view.
export function createTeamsRecovery(boardId: string) {
  const encoder = new TextEncoder();
  const events = new Map<bigint, TeamsBoardEvent>();
  let scope: symbol | undefined;
  let floor = 0n;
  let newest = 0n;
  let bytes = 0;

  function discard(cut: bigint) {
    events.clear();
    floor = newest = cut;
    bytes = 0;
  }

  function preview(origin: symbol, eventCursor: string): TeamsBoardEvent[] | null {
    if (origin !== scope) return null;
    const cut = BigInt(eventCursor);
    if (cut < floor) return null;
    const replay: TeamsBoardEvent[] = [];
    for (let cursor = cut + 1n; cursor <= newest; cursor++) {
      const event = events.get(cursor);
      if (!event) return null;
      replay.push(event);
    }
    return replay;
  }

  return {
    preview,
    requireCut(origin: symbol, cursor: string) {
      if (origin !== scope) return;
      const cut = BigInt(cursor);
      discard(cut > newest ? cut : newest);
    },
    reset(nextScope: symbol, eventCursor: string) {
      scope = nextScope;
      discard(BigInt(eventCursor));
    },
    hold(origin: symbol, event: TeamsBoardEvent) {
      if (origin !== scope || event.boardId !== boardId) return "ignored";
      const cursor = BigInt(event.eventCursor);
      if (cursor <= floor) return "ignored";
      if (cursor > newest) newest = cursor;
      const prior = events.get(cursor);
      const frame = JSON.stringify({ type: "board.committed", event });
      if (prior && frame === JSON.stringify({ type: "board.committed", event: prior })) return "ignored";
      const size = encoder.encode(frame).byteLength;
      if (prior || events.size >= MAX_EVENTS || bytes + size > MAX_WIRE_BYTES) {
        discard(newest);
        return "resnapshot";
      }
      bytes += size;
      events.set(cursor, event);
      return "buffered";
    },
    reconcile(origin: symbol, eventCursor: string): TeamsBoardEvent[] | null {
      const replay = preview(origin, eventCursor);
      if (origin === scope && BigInt(eventCursor) >= floor) {
        const cut = BigInt(eventCursor);
        discard(replay && cut > newest ? cut : newest);
      }
      return replay;
    },
  };
}
