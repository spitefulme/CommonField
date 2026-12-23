import { describe, expect, it } from "vitest";
import { TeamsPresence, type PresenceConnection } from "../../../src/collaboration/teams-presence.js";

function connection(overrides: Partial<PresenceConnection> = {}): PresenceConnection {
  return { boardId: "board-a", actorId: "actor-a", sessionId: "session-a", connectionId: "connection-a",
    tabId: "tab-a", writerEpoch: "1", displayName: "Ari", ...overrides };
}

const current = () => true;

describe("Teams presence", () => {
  it("returns only the exact board and eligible connections using the existing flat projection", () => {
    const presence = new TeamsPresence();
    presence.join(connection());
    presence.join(connection({ connectionId: "b", tabId: "b" }));
    presence.join(connection({ boardId: "board-b", tabId: "c", connectionId: "c" }));
    expect(presence.frame("board-a", (entry) => entry.connectionId !== "b")).toEqual({
      type: "presence.changed", participants: [
        { actorId: "actor-a", connectionId: "connection-a", displayName: "Ari" },
      ],
    });
    expect(presence.frame("board-a", current).participants.map((item) => item.actorId)).toEqual(["actor-a", "actor-a"]);
  });

  it("replaces an actor's displaced tab and rejects an old connection's update and cleanup", () => {
    const presence = new TeamsPresence();
    const old = connection();
    const next = connection({ connectionId: "replacement", writerEpoch: "2" });
    presence.join(old);
    expect(presence.join(next)).toBe(true);
    expect(presence.update(old, { x: 1, y: 1 }, 0)).toBe(false);
    expect(presence.leave(old)).toBe(false);
    expect(presence.frame("board-a", current).participants[0]?.connectionId).toBe("replacement");
  });

  it("removes current entries at terminal cutoff without removing an eligible sibling tab", () => {
    const presence = new TeamsPresence();
    presence.join(connection());
    presence.join(connection({ sessionId: "session-b", tabId: "tab-b", connectionId: "connection-b" }));
    expect(presence.removeWhere((entry) => entry.sessionId === "session-a")).toEqual(["board-a"]);
    expect(presence.frame("board-a", current).participants.map((item) => item.connectionId)).toEqual(["connection-b"]);
  });

  it("shows only freshly confirmed lease indications and clears them while the connection stays live", () => {
    const presence = new TeamsPresence();
    presence.join(connection());
    expect(presence.frame("board-a", current, () => "object-a").participants[0]?.editingObjectId).toBe("object-a");
    expect(presence.frame("board-a", current).participants[0]).not.toHaveProperty("editingObjectId");
  });

  it("shares ten cursor updates per rolling second across an actor's tabs and coalesces per connection", () => {
    const presence = new TeamsPresence();
    const a = connection();
    const b = connection({ tabId: "b", connectionId: "b" });
    presence.join(a);
    presence.join(b);
    for (let i = 0; i < 10; i++) expect(presence.update(a, { x: i, y: 0 }, i)).toBe(true);
    expect(presence.update(b, { x: 0, y: 0 }, 999)).toBe(false);
    expect(presence.update(b, { x: 1, y: 1 }, 1000)).toBe(true);
    expect(presence.frame("board-a", current).participants.map((entry) => entry.cursor))
      .toEqual([{ x: 9, y: 0 }, { x: 1, y: 1 }]);
  });

  it("rejects optional presence after the per-actor and per-board capacity bounds", () => {
    const presence = new TeamsPresence();
    for (let i = 0; i < 8; i++) expect(presence.join(connection({ tabId: String(i), connectionId: String(i) }))).toBe(true);
    expect(presence.join(connection({ tabId: "overflow", connectionId: "overflow" }))).toBe(false);
    for (let i = 8; i < 128; i++) {
      expect(presence.join(connection({ actorId: String(i), tabId: String(i), connectionId: String(i) }))).toBe(true);
    }
    expect(presence.join(connection({ actorId: "other", tabId: "overflow", connectionId: "overflow" }))).toBe(false);
  });

  it("retains an actor's current rate window across disconnect while another board remains independent", () => {
    const presence = new TeamsPresence();
    const before = connection();
    const after = connection({ connectionId: "replacement" });
    const other = connection({ boardId: "board-b", connectionId: "another-board" });
    presence.join(before);
    for (let i = 0; i < 10; i++) expect(presence.update(before, undefined, i)).toBe(true);
    expect(presence.leave(before)).toBe(true);
    presence.join(after);
    presence.join(other);
    expect(presence.update(after, undefined, 999)).toBe(false);
    expect(presence.update(other, undefined, 999)).toBe(true);
    expect(presence.update(after, undefined, 1000)).toBe(true);
  });

  it("omits optional cursors before clearing an oversized projection and does not expose private fields", () => {
    const presence = new TeamsPresence();
    presence.join(connection({ displayName: "a".repeat(17_000) }));
    expect(presence.frame("board-a", current)).toEqual({ type: "presence.changed", participants: [] });
  });
});

it("expires transient cursors while retaining the admitted connection", () => {
  const presence = new TeamsPresence();
  const origin = connection();
  presence.join(origin);
  expect(presence.update(origin, { x: 2, y: 3 }, 100)).toBe(true);
  expect(presence.frame("board-a", current, undefined, { now: 5099 }).participants[0]?.cursor).toEqual({ x: 2, y: 3 });
  expect(presence.frame("board-a", current, undefined, { now: 5100 }).participants[0]).not.toHaveProperty("cursor");
  expect(presence.frame("board-a", current, undefined, { now: 5100 }).participants).toHaveLength(1);
  expect(presence.frame("board-a", current).participants[0]).not.toHaveProperty("cursor");
});

it("bounds the entire process and reclaims capacity on exact retirement", () => {
  const presence = new TeamsPresence();
  for (let i = 0; i < 4096; i++) expect(presence.join(connection({
    boardId: "board-" + Math.floor(i / 128), actorId: "actor-" + i, tabId: "tab-" + i, connectionId: "connection-" + i,
  }))).toBe(true);
  const extra = connection({ boardId: "extra" });
  expect(presence.join(extra)).toBe(false);
  expect(presence.leave(connection({ boardId: "board-0", actorId: "actor-0", tabId: "tab-0", connectionId: "connection-0" }))).toBe(true);
  expect(presence.join(extra)).toBe(true);
});

it("U3 follow-up R6 preserves the shared actor cap and expires a rate-limited departure", () => {
  const presence = new TeamsPresence();
  const a = connection(), b = connection({ tabId: "b", connectionId: "b" });
  expect(presence.join(a)).toBe(true);
  expect(presence.join(b)).toBe(true);
  expect(presence.update(a, { x: 1, y: 2 }, 0)).toBe(true);
  for (let i = 1; i < 10; i++) expect(presence.update(b, { x: i, y: 0 }, i)).toBe(true);
  expect(presence.update(a, undefined, 10)).toBe(false);
  expect(presence.frame("board-a", current, undefined, { now: 4999 }).participants[0]?.cursor).toEqual({ x: 1, y: 2 });
  expect(presence.frame("board-a", current, undefined, { now: 5000 }).participants[0]).not.toHaveProperty("cursor");
  expect(presence.update(a, { x: 3, y: 4 }, 5001)).toBe(true);
});
