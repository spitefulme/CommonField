import { expect, it } from "vitest";
import type { TeamsBoardEvent } from "../../../src/collaboration/teams-protocol.js";

import { createTeamsRecovery } from "../../../src/web/teams-recovery.js";
const board = "00000000-0000-4000-8000-000000000001";
const scope = Symbol("scope");
const event = (cursor: number, operationId?: string): TeamsBoardEvent => ({
  contract: "teams-v1", boardId: board, eventCursor: String(cursor), upserts: [], deletions: [],
  ...(operationId !== undefined ? { operationId } : {}),
});
const start = () => {
  const recovery = createTeamsRecovery(board);
  recovery.reset(scope, "7");
  return recovery;
};

it("collects early events and supplies only contiguous post-cut events in order", () => {
  const recovery = start();
  expect(recovery.hold(scope, event(9))).toBe("buffered");
  expect(recovery.hold(scope, event(8))).toBe("buffered");
  expect(recovery.hold(scope, event(8))).toBe("ignored");
  expect(recovery.reconcile(scope, "8")).toEqual([event(9)]);
});

it("rejects stale generations and events for another board", () => {
  const recovery = start();
  const next = Symbol("next");
  recovery.hold(scope, event(8));
  recovery.reset(next, "7");
  expect(recovery.hold(scope, event(8))).toBe("ignored");
  expect(recovery.reconcile(scope, "8")).toBeNull();
  expect(recovery.hold(next, { ...event(8), boardId: "other" })).toBe("ignored");
  expect(recovery.reconcile(next, "7")).toEqual([]);
});

it("discards a partial handoff on a gap and requires a cut covering it", () => {
  const recovery = start();
  expect(recovery.hold(scope, event(8))).toBe("buffered");
  expect(recovery.hold(scope, event(10))).toBe("buffered");
  expect(recovery.reconcile(scope, "7")).toBeNull();
  expect(recovery.hold(scope, event(9))).toBe("ignored");
  expect(recovery.reconcile(scope, "9")).toBeNull();
  expect(recovery.reconcile(scope, "10")).toEqual([]);
});

it("requires a new cut after conflicting payloads at one cursor", () => {
  const recovery = start();
  expect(recovery.hold(scope, event(8, "00000000-0000-4000-8000-000000000002"))).toBe("buffered");
  expect(recovery.hold(scope, event(8, "00000000-0000-4000-8000-000000000003"))).toBe("resnapshot");
  expect(recovery.reconcile(scope, "7")).toBeNull();
  expect(recovery.reconcile(scope, "8")).toEqual([]);
});

it("caps the buffer at 128 events even when the payloads are small", () => {
  const recovery = start();
  for (let cursor = 8; cursor < 136; cursor++) expect(recovery.hold(scope, event(cursor))).toBe("buffered");
  expect(recovery.hold(scope, event(136))).toBe("resnapshot");
  expect(recovery.reconcile(scope, "135")).toBeNull();
  expect(recovery.reconcile(scope, "136")).toEqual([]);
});

it("counts UTF-8 bytes and requires a fresh cut on byte overflow", () => {
  const recovery = start();
  const largeEvent = (cursor: number): TeamsBoardEvent => ({
    ...event(cursor),
    upserts: Array.from({ length: 25 }, (_, index) => ({
      kind: "text", id: `00000000-0000-4000-8000-${String(index + 2).padStart(12, "0")}`, boardId: board,
      text: "é".repeat(1600), x: 0, y: 0, width: 200, height: 100, fields: [], version: String(cursor),
    })),
  });
  expect(recovery.hold(scope, largeEvent(8))).toBe("buffered");
  expect(recovery.hold(scope, largeEvent(9))).toBe("resnapshot");
  expect(recovery.reconcile(scope, "8")).toBeNull();
  expect(recovery.reconcile(scope, "9")).toEqual([]);
});

it("drops covered duplicates without raising the accepted cut", () => {
  const recovery = start();
  expect(recovery.hold(scope, event(7))).toBe("ignored");
  expect(recovery.hold(scope, event(8))).toBe("buffered");
  expect(recovery.reconcile(scope, "8")).toEqual([]);
  expect(recovery.reconcile(scope, "7")).toBeNull();
});
