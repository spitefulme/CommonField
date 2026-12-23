/// <reference types="vite/client" />
import { describe, expect, it, vi } from "vitest";
const modules = import.meta.glob("../../../src/web/teams-session.ts", { eager: true });
const api = modules["../../../src/web/teams-session.ts"] as typeof import("../../../src/web/teams-session.js") | undefined;
import { decodeTeamsFrame } from "../../../src/collaboration/teams-protocol.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = { boardId: id(1), teamId: id(2) };
const grant = { tabId: id(3), proof: "fixture-continuity" };
const profile = "teams-v1-dual-proof";
const ready = { type: "subscription.ready", connectionId: "socket-1", writerEpoch: "1", eventCursor: "7", commandProof: "fixture-command" };
const item = { id: id(4), boardId: scope.boardId, kind: "sticky", text: "Original", x: 0, y: 0, width: 200, height: 200,
  colour: "yellow", creationAspectRatio: { a: 1, b: 1 }, version: "1", fields: [] };
const snapshot = { contract: "teams-v1", board: { ...scope, title: "Board", lifecycle: "live", lifecycleRevision: "3" },
  eventCursor: "7", snapshotRevision: "19", objects: [item], connectors: [], deleted: [] };
const frame = (cursor: string, upserts: unknown[] = [{ ...item, version: "2", text: "New" }]) => ({
  type: "board.committed", event: { contract: "teams-v1", boardId: scope.boardId, eventCursor: cursor, upserts, deletions: [] },
});
const session = () => api?.createTeamsSession(scope, grant);
function start() {
  const state = session();
  const token = state?.open(profile);
  if (token) {
    state?.subscribe(token);
    state?.receive(token, ready);
    state?.installSnapshot(token, snapshot, true);
  }
  return { state, token };
}

describe("C07/C08 client admission", () => {
  it("isolates the ready proof by the exact negotiated profile", () => {
    const legacy = { type: ready.type, connectionId: ready.connectionId, writerEpoch: ready.writerEpoch, eventCursor: ready.eventCursor };
    expect(decodeTeamsFrame(profile, ready)?.type).toBe("subscription.ready");
    expect(decodeTeamsFrame("teams-v1", ready)).toBeNull();
    expect(decodeTeamsFrame(profile, legacy)).toBeNull();
    expect(decodeTeamsFrame("teams-v1", legacy)?.type).toBe("subscription.ready");
    expect(session()?.open("teams-v1")).toBeNull();
  });
  it("rejects malformed and proof-bearing non-ready frames", () => {
    expect(decodeTeamsFrame(profile, { ...ready, eventCursor: "07" })).toBeNull();
    expect(decodeTeamsFrame(profile, { type: "session.pong", commandProof: "unexpected" })).toBeNull();
    expect(decodeTeamsFrame(profile, { ...ready, commandProof: "" })).toBeNull();
    expect(decodeTeamsFrame(profile, "{")).toBeNull();
  });
  it("uses continuity on subscribe and the new proof only after ready and snapshot", () => {
    const state = session(), token = state?.open(profile);
    expect(state?.subscribe(token!)).toEqual({ type: "subscribe", tabProof: grant.proof });
    expect(state?.subscribe(token!)).toBeNull();
    const send = vi.fn();
    expect(state?.handoff(token!, send)).toBe(false);
    expect(state?.receive(token!, ready)).toBe("accepted");
    expect(state?.handoff(token!, send)).toBe(false);
    expect(state?.installSnapshot(token!, snapshot, true)).toBe(true);
    expect(state?.handoff(token!, send)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      tabProof: "fixture-command", connectionId: "socket-1", writerEpoch: "1", expectedBoardRevision: "3",
    });
    expect(JSON.stringify(state?.view())).not.toContain("fixture-");
  });
  it("fences a lost ready and ignores old callbacks after replacement", () => {
    const state = session(), first = state?.open(profile);
    state?.subscribe(first!);
    const second = state?.open(profile);
    expect(state?.subscribe(second!)).toMatchObject({ tabProof: grant.proof });
    expect(state?.receive(first!, ready)).toBe("ignored");
    expect(state?.receive(second!, { ...ready, connectionId: "socket-2", commandProof: "new-proof" })).toBe("accepted");
    expect(state?.installSnapshot(second!, snapshot, true)).toBe(true);
    state?.close(first!);
    expect(state?.handoff(first!, vi.fn())).toBe(false);
    const send = vi.fn();
    expect(state?.handoff(second!, send)).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ tabProof: "new-proof" }));
  });
  it("rejects replayed ready on the same connection and disables on close", () => {
    const { state, token } = start();
    expect(state?.receive(token!, ready)).toBe("reconnect");
    expect(state?.handoff(token!, vi.fn())).toBe(false);
    const next = state?.open(profile);
    expect(state?.subscribe(next!)).toMatchObject({ tabProof: grant.proof });
    state?.close(next!);
    expect(state?.receive(next!, ready)).toBe("ignored");
  });
  it("rejects a retired ready identity and a regressed writer epoch", () => {
    const { state, token } = start();
    state?.close(token!);
    const next = state?.open(profile);
    state?.subscribe(next!);
    expect(state?.receive(next!, ready)).toBe("reconnect");
    const stale = state?.open(profile);
    state?.subscribe(stale!);
    expect(state?.receive(stale!, { ...ready, connectionId: "socket-3", writerEpoch: "0" })).toBe("reconnect");
    expect(state?.handoff(stale!, vi.fn())).toBe(false);
  });
  it("requires a separate command proof and permanently clears binding on authority invalidation", () => {
    const wrong = session(), first = wrong?.open(profile);
    wrong?.subscribe(first!);
    expect(wrong?.receive(first!, { ...ready, commandProof: grant.proof })).toBe("reconnect");
    const { state, token } = start();
    expect(state?.receive(token!, { type: "authority.invalidated", reason: "membership" })).toBe("invalidated");
    expect(state?.view()).toEqual({ status: "invalidated", snapshot: null });
    expect(state?.open(profile)).toBeNull();
  });
  it("applies one explained delta without rewriting the lifecycle or snapshot revision", () => {
    const { state, token } = start();
    expect(state?.receive(token!, frame("8"))).toBe("accepted");
    expect(state?.view().snapshot).toMatchObject({
      eventCursor: "8", snapshotRevision: "19", board: { lifecycleRevision: "3" }, objects: [{ text: "New" }],
    });
    expect(state?.receive(token!, frame("8"))).toBe("ignored");
    expect(state?.receive(token!, frame("10"))).toBe("resnapshot");
    expect(state?.handoff(token!, vi.fn())).toBe(false);
    expect(state?.installSnapshot(token!, { ...snapshot, eventCursor: "9" }, true)).toBe(false);
    expect(state?.installSnapshot(token!, { ...snapshot, eventCursor: "10" }, true)).toBe(true);
  });
  it("rejects malformed or contradictory deltas without applying their valid members", () => {
    const { state, token } = start();
    expect(state?.receive(token!, frame("8", [{ ...item, version: "2", text: "New" }, { ...item, boardId: id(8) }])))
      .toBe("resnapshot");
    expect(state?.view().snapshot?.objects[0]?.text).toBe("Original");
    expect(state?.handoff(token!, vi.fn())).toBe(false);
  });
  it("keeps writes disabled when the supplied layout qualification mismatches", () => {
    const { state, token } = start();
    expect(state?.installSnapshot(token!, snapshot, false)).toBe(false);
    expect(state?.view().status).toBe("resnapshot");
    expect(state?.receive(token!, frame("8"))).toBe("resnapshot");
    expect(state?.handoff(token!, vi.fn())).toBe(false);
  });
  it("ignores a stale board deletion and clears content on a current deleted snapshot", () => {
    const { state, token } = start();
    const old = frame("6", []);
    expect(state?.receive(token!, {
      ...old, event: { ...old.event, deletions: [{ id: scope.boardId, boardId: scope.boardId, kind: "board", revision: "2" }] },
    })).toBe("ignored");
    expect(state?.installSnapshot(token!, {
      ...snapshot, board: { ...snapshot.board, lifecycle: "deleted", lifecycleRevision: "4" },
    }, true)).toBe(false);
    expect(state?.view()).toEqual({ status: "invalidated", snapshot: null });
  });
});

it("admits only the exact same-object text tombstone comparison heads", () => {
  const fields = ["lifecycle", "position", "size", "text"].map((field) => ({
    id: item.id, field, head: id(8), revision: "2",
  }));
  const marker = { id: item.id, boardId: scope.boardId, kind: "text", revision: "2", fields };
  const event = (deletion: unknown) => ({
    type: "board.committed",
    event: { contract: "teams-v1", boardId: scope.boardId, eventCursor: "8", upserts: [], deletions: [deletion] },
  });
  expect(decodeTeamsFrame(profile, event(marker))).toMatchObject({ event: { deletions: [marker] } });
  expect(decodeTeamsFrame(profile, event({ ...marker, kind: "connector" }))).toBeNull();
  expect(decodeTeamsFrame(profile, event({ ...marker, fields: [...fields.slice(0, 3), fields[0]] }))).toBeNull();
  expect(decodeTeamsFrame(profile, event({
    ...marker, fields: [...fields.slice(0, 3), { ...fields[3], id: id(9) }],
  }))).toBeNull();
});

describe("U3 atomic recovery cut", () => {
  function recovering() {
    const state = session()!, token = state.open(profile)!;
    state.subscribe(token);
    state.receive(token, ready);
    return { state, token };
  }
  it("joins out-of-order early events and duplicates without publishing any partial cut", () => {
    const { state, token } = recovering();
    state.receive(token, frame("9", [{ ...item, version: "3", text: "Final" }]));
    state.receive(token, frame("8"));
    state.receive(token, frame("8"));
    expect(state.view().snapshot).toBeNull();
    expect(state.handoff(token, vi.fn())).toBe(false);
    expect(state.installSnapshot(token, snapshot, true)).toBe(true);
    expect(state.view()).toMatchObject({ status: "ready", snapshot: { eventCursor: "9", objects: [{ text: "Final" }] } });
    expect(state.handoff(token, vi.fn())).toBe(true);
  });
  it("refuses partial or contradictory early cuts", () => {
    const { state, token } = recovering();
    state.receive(token, frame("8"));
    state.receive(token, frame("10"));
    expect(state.installSnapshot(token, snapshot, true)).toBe(false);
    expect(state.view().snapshot).toBeNull();
    expect(state.installSnapshot(token, { ...snapshot, eventCursor: "10" }, true)).toBe(true);
    const next = recovering();
    next.state.receive(next.token, frame("8"));
    next.state.receive(next.token, frame("8", [{ ...item, version: "2", text: "Contradiction" }]));
    expect(next.state.installSnapshot(next.token, snapshot, true)).toBe(false);
    expect(next.state.view().snapshot).toBeNull();
    expect(next.state.installSnapshot(next.token, { ...snapshot, eventCursor: "8" }, true)).toBe(true);
  });
  it("discards the old connection's buffered events and ignores its late callback", () => {
    const { state, token } = recovering();
    state.receive(token, frame("8"));
    state.close(token);
    const replacement = state.open(profile)!;
    state.subscribe(replacement);
    state.receive(replacement, { ...ready, connectionId: "socket-2", commandProof: "new-proof" });
    expect(state.receive(token, frame("9"))).toBe("ignored");
    expect(state.installSnapshot(token, snapshot, true)).toBe(false);
    expect(state.installSnapshot(replacement, snapshot, true)).toBe(true);
    expect(state.view().snapshot?.objects[0]?.text).toBe("Original");
  });
});

it("invalidates a staged recovery cut when a newer event arrives or the connection retires", () => {
  const state = session()!, token = state.open(profile)!;
  state.subscribe(token);
  state.receive(token, ready);
  state.receive(token, frame("8"));
  const staged = state.stageSnapshot(token, snapshot);
  expect(typeof staged).toBe("object");
  if (typeof staged === "string") throw new Error("expected staged cut");
  state.receive(token, frame("9", [{ ...item, version: "3", text: "Latest" }]));
  expect(staged.isCurrent()).toBe(false);
  expect(staged.commit()).toBe(false);
  expect(state.view().snapshot).toBeNull();
  const replacementCut = state.stageSnapshot(token, snapshot);
  expect(typeof replacementCut).toBe("object");
  if (typeof replacementCut === "string") throw new Error("expected replacement cut");
  expect(replacementCut.snapshot.objects[0]?.text).toBe("Latest");
  state.close(token);
  expect(replacementCut.commit()).toBe(false);
  expect(state.view().status).toBe("reconnect");
  expect(state.handoff(token, vi.fn())).toBe(false);
});

it("requires a cut covering observed higher events after an invalid frame", () => {
  const state = session()!, token = state.open(profile)!;
  state.subscribe(token);
  state.receive(token, ready);
  state.receive(token, frame("9"));
  expect(state.receive(token, { type: "not-a-frame" })).toBe("resnapshot");
  expect(state.installSnapshot(token, snapshot, true)).toBe(false);
  expect(state.view().snapshot).toBeNull();
  expect(state.installSnapshot(token, { ...snapshot, eventCursor: "9" }, true)).toBe(true);
});

it("never lowers the required recovery cut after refusing layout qualification", () => {
  const state = session()!, token = state.open(profile)!;
  state.subscribe(token);
  state.receive(token, ready);
  state.receive(token, frame("9"));
  expect(state.installSnapshot(token, snapshot, false)).toBe(false);
  expect(state.receive(token, frame("8"))).toBe("resnapshot");
  expect(state.installSnapshot(token, { ...snapshot, eventCursor: "8" }, true)).toBe(false);
  expect(state.view().snapshot).toBeNull();
  expect(state.handoff(token, vi.fn())).toBe(false);
  expect(state.installSnapshot(token, { ...snapshot, eventCursor: "9" }, true)).toBe(true);
});
