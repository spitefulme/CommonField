// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TeamsBoardTransport } from "../../../src/web/teams-transport.js";
import { decodeTeamsFrame, decodeTeamsPresenceInput } from "../../../src/collaboration/teams-protocol.js";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const boardId = id(1), otherBoardId = id(2), teamId = id(3), tabId = id(4);
const sockets: Socket[] = [];
class Socket {
  protocol = "teams-v1-dual-proof";
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  send = vi.fn();
  close = vi.fn();
  constructor() { sockets.push(this); }
  frame(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
}

const ready = (connectionId: string) => ({
  type: "subscription.ready", connectionId, writerEpoch: "1", eventCursor: "0", commandProof: "command-fixture",
});
const presence = {
  type: "presence.changed",
  participants: [
    { actorId: id(5), displayName: "Riley", connectionId: "current" },
    { actorId: id(5), displayName: "Riley", connectionId: "other-tab", tabLabel: "Design tab", editingObjectId: id(7) },
    { actorId: id(6), displayName: "Morgan", connectionId: "peer-tab", cursor: { x: 12.5, y: 18 } },
    { actorId: id(6), displayName: "Morgan", connectionId: "peer-second", editingObjectId: id(8) },
  ],
};

it("rejects an oversized presence roster before it can be retained", () => {
  const profile = "teams-v1-dual-proof";
  const large = { ...presence, participants: Array.from({ length: 129 }, (_, i) => ({
    actorId: id(i + 10), displayName: "Participant", connectionId: "connection-" + i,
  })) };
  expect(decodeTeamsFrame(profile, large)).toBeNull();
  expect(decodeTeamsFrame(profile, { ...presence, participants: [
    { ...presence.participants[0], displayName: "界".repeat(6000) },
  ] })).toBeNull();
  expect(decodeTeamsFrame(profile, presence)?.type).toBe("presence.changed");
  expect(decodeTeamsFrame(profile, JSON.stringify(presence) + " ".repeat(16_384))).toBeNull();
});

function fixture(boardShell = false) {
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path.endsWith("/tabs")) return Response.json({ tabId, proof: "continuity-fixture" }, { status: 201 });
    const scope = path.includes(otherBoardId) ? otherBoardId : boardId;
    return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId: scope, teamId, title: scope === boardId ? "Current board" : "Other board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: "0", eventCursor: "0", objects: [], connectors: [], deleted: [] });
  }));
  return render(<TeamsBoardTransport boardId={boardId} teamId={teamId} csrf="fixture" boardShell={boardShell} />);
}

async function open(index = 0, connection = "current", title = "Current board") {
  await waitFor(() => expect(sockets).toHaveLength(index + 1));
  const socket = sockets[index]!;
  act(() => { socket.onopen?.(); socket.frame(ready(connection)); });
  await screen.findByRole("heading", { name: title });
  return socket;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); sockets.length = 0; });

it("projects a remote cursor into world coordinates and clears it with presence", async () => {
  fixture();
  const socket = await open();
  act(() => socket.frame(presence));
  const cursor = document.querySelector<HTMLElement>(".teams-peer-cursor")!;
  expect(cursor).toBeTruthy();
  expect(cursor.style.left).toBe("12.5px");
  expect(cursor.style.top).toBe("18px");
  expect(cursor.textContent).toContain("Morgan");
  act(() => socket.frame({ ...presence, participants: [] }));
  expect(document.querySelector(".teams-peer-cursor")).toBeNull();
});

it("renders one entry per actor and nests own tabs with readable editing status", async () => {
  fixture();
  const socket = await open();
  act(() => socket.frame(presence));
  const list = within(screen.getByRole("list", { name: "Board participants" }));
  expect(list.getAllByText("Riley")).toHaveLength(1);
  expect(list.getAllByText("Morgan")).toHaveLength(1);
  expect(list.getByText("This tab")).toBeTruthy();
  expect(list.getByText("Design tab — Editing")).toBeTruthy();
  expect(list.getByText("Editing")).toBeTruthy();
});

it("applies presence replacement and empty updates without keeping old names", async () => {
  fixture();
  const socket = await open();
  act(() => socket.frame(presence));
  expect(within(screen.getByRole("list", { name: "Board participants" })).getByText("Morgan")).toBeTruthy();
  act(() => socket.frame({ ...presence, participants: presence.participants.slice(0, 1) }));
  expect(screen.queryByText("Morgan")).toBeNull();
  act(() => socket.frame({ ...presence, participants: [] }));
  expect(screen.queryByRole("list", { name: "Board participants" })).toBeNull();
});

it("does not display a presence frame before the ready handshake", async () => {
  fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onopen?.(); sockets[0]!.frame(presence); });
  expect(screen.queryByText("Riley")).toBeNull();
});

it("clears presence on interruption and ignores old sockets after a fresh connection", async () => {
  fixture();
  const old = await open();
  act(() => old.frame(presence));
  expect(within(screen.getByRole("list", { name: "Board participants" })).getByText("Morgan")).toBeTruthy();
  act(() => old.onclose?.({ code: 1006 }));
  expect(screen.queryByText("Morgan")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await open(1, "new");
  act(() => old.frame(presence));
  expect(screen.queryByText("Morgan")).toBeNull();
});

it("clears presence on scope change and revocation", async () => {
  const { rerender } = fixture();
  const old = await open();
  act(() => old.frame(presence));
  expect(within(screen.getByRole("list", { name: "Board participants" })).getByText("Morgan")).toBeTruthy();
  rerender(<TeamsBoardTransport boardId={otherBoardId} teamId={teamId} csrf="fixture" />);
  const current = await open(1, "other", "Other board");
  act(() => old.frame(presence));
  expect(screen.queryByText("Morgan")).toBeNull();
  act(() => current.frame(presence));
  expect(within(screen.getByRole("list", { name: "Board participants" })).getByText("Morgan")).toBeTruthy();
  act(() => current.frame({ type: "authority.invalidated", reason: "membership" }));
  expect(screen.queryByText("Morgan")).toBeNull();
});

it("withholds an early current roster until the canonical recovery cut is installed", async () => {
  let release!: (value: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", vi.fn(async (path: string) =>
    path.endsWith("/tabs") ? Response.json({ tabId, proof: "continuity-fixture" }, { status: 201 }) : held));
  render(<TeamsBoardTransport boardId={boardId} teamId={teamId} csrf="fixture" />);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => {
    sockets[0]!.onopen?.();
    sockets[0]!.frame(ready("current"));
    sockets[0]!.frame(presence);
  });
  expect(screen.queryByRole("list", { name: "Board participants" })).toBeNull();
  expect(document.querySelector(".teams-peer-cursor")).toBeNull();
  await act(async () => release(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Held presence board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: "0", eventCursor: "0", objects: [], connectors: [], deleted: [] })));
  await screen.findByRole("heading", { name: "Held presence board" });
  const list = screen.getByRole("list", { name: "Board participants" });
  expect(within(list).getByText("This tab")).toBeTruthy();
  expect(within(list).getByText("Morgan")).toBeTruthy();
  expect(document.querySelector(".teams-peer-cursor")).toBeTruthy();
});

it("exposes the native board participant disclosure and publishes bounded C08 cursor input", async () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  fixture(true);
  const socket = await open();
  act(() => socket.frame(presence));
  const summary = screen.getByText("Participants (2)");
  expect(summary.tagName).toBe("SUMMARY");
  expect((summary.parentElement as HTMLDetailsElement).open).toBe(false);
  summary.focus();
  expect(document.activeElement).toBe(summary);
  fireEvent.click(summary);
  expect((summary.parentElement as HTMLDetailsElement).open).toBe(true);
  const list = within(screen.getByRole("list", { name: "Board participants" }));
  expect(list.getAllByText("Riley")).toHaveLength(1);
  expect(list.getByText("This tab")).toBeTruthy();
  expect(list.getByText("Design tab — Editing")).toBeTruthy();
  expect(list.getByText("Morgan")).toBeTruthy();
  const viewport = document.querySelector<HTMLElement>(".teams-snapshot-viewport")!;
  const move = new MouseEvent("pointermove", { bubbles: true, clientX: 12.13, clientY: 40.06 });
  Object.defineProperty(move, "pointerId", { value: 1 });
  fireEvent(viewport, move);
  const wire = socket.send.mock.calls.map(([value]) => decodeTeamsPresenceInput("teams-v1-dual-proof", String(value))).filter(Boolean);
  expect(wire).toHaveLength(1);
  expect(wire[0]).toMatchObject({ type: "presence", cursor: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }) });
  act(() => socket.frame({ type: "authority.invalidated", reason: "session" }));
  expect(screen.queryByText("Participants (2)")).toBeNull();
  expect(document.querySelector(".teams-peer-cursor")).toBeNull();
});

it("discards an oversized optional roster without replacing the admitted board or decoding its JSON twice", async () => {
  fixture();
  const socket = await open();
  act(() => socket.frame(presence));
  expect(screen.getByRole("list", { name: "Board participants" })).toBeTruthy();
  const snapshotReads = () => vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("/snapshot")).length;
  expect(snapshotReads()).toBe(1);
  const wire = JSON.stringify(presence) + " ".repeat(16_384);
  const parse = vi.spyOn(JSON, "parse");
  try {
    act(() => socket.onmessage?.({ data: wire }));
    expect(parse.mock.calls.filter(([value]) => value === wire)).toHaveLength(1);
  } finally {
    parse.mockRestore();
  }
  expect(screen.getByRole("heading", { name: "Current board" })).toBeTruthy();
  expect(screen.queryByRole("list", { name: "Board participants" })).toBeNull();
  expect(document.querySelector(".teams-peer-cursor")).toBeNull();
  expect(snapshotReads()).toBe(1);
  expect(socket.close).not.toHaveBeenCalled();
});

it("U3 review F11 delivers a cursor departure within the throttle window and fences late clears", async () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  fixture(true);
  const socket = await open();
  const viewport = document.querySelector<HTMLElement>(".teams-snapshot-viewport")!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const move = new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 40 });
    Object.defineProperty(move, "pointerId", { value: 1 });
    fireEvent(viewport, move);
    const wire = () => socket.send.mock.calls.map(([value]) => decodeTeamsPresenceInput("teams-v1-dual-proof", String(value))).filter(Boolean);
    expect(wire()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(30); });
    fireEvent.pointerLeave(viewport);
    expect(wire()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(70); });
    expect(wire()).toHaveLength(2);
    expect(wire()[1]).toEqual({ type: "presence" });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    const nextMove = new MouseEvent("pointermove", { bubbles: true, clientX: 14, clientY: 42 });
    Object.defineProperty(nextMove, "pointerId", { value: 1 });
    fireEvent(viewport, nextMove);
    expect(wire()).toHaveLength(3);
    fireEvent.pointerLeave(viewport);
    act(() => socket.frame({ type: "authority.invalidated", reason: "session" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(101); });
    expect(wire()).toHaveLength(3);
  } finally { vi.useRealTimers(); }
});

it("U3 review F10 distinguishes unlabeled own tabs through roster reordering", async () => {
  fixture();
  const socket = await open();
  const current = { actorId: id(5), displayName: "Riley", connectionId: "current" };
  const first = { ...current, connectionId: "first-other", editingObjectId: id(7) };
  const second = { ...current, connectionId: "second-other" };
  act(() => socket.frame({ type: "presence.changed", participants: [current, first, second] }));
  const tabs = within(screen.getByRole("list", { name: "Your tabs" }));
  expect(tabs.getByText("Other tab 1 — Editing")).toBeTruthy();
  expect(tabs.getByText("Other tab 2")).toBeTruthy();
  act(() => socket.frame({ type: "presence.changed", participants: [second, current, first] }));
  expect(tabs.getByText("Other tab 1 — Editing")).toBeTruthy();
  expect(tabs.getByText("Other tab 2")).toBeTruthy();
});

it("U3 review F12 announces an own-tab lease distinctly from a different actor", async () => {
  fixture();
  const socket = await open();
  act(() => socket.frame(presence));
  act(() => socket.frame({ type: "lease.changed", objectId: id(7), ownerConnectionId: "other-tab" }));
  expect(screen.getByText("One object is being edited in another tab.")).toBeTruthy();
  expect(screen.queryByText("One object is being edited by a collaborator.")).toBeNull();
  act(() => socket.frame({ type: "lease.changed", objectId: id(7), ownerConnectionId: "peer-tab" }));
  expect(screen.getByText("One object is being edited by a collaborator.")).toBeTruthy();
});

it("U3 follow-up R6 delivers a pending departure after an authorized resnapshot", async () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  fixture(true);
  const socket = await open();
  const originalFetch = vi.mocked(fetch);
  let resume!: (response: Response) => void;
  let held = false;
  const initial = await originalFetch("/api/teams/v1/boards/" + boardId + "/snapshot");
  originalFetch.mockImplementationOnce(async () => {
    held = true;
    return new Promise<Response>(resolve => { resume = resolve; });
  });
  const viewport = document.querySelector<HTMLElement>(".teams-snapshot-viewport")!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const move = new MouseEvent("pointermove", { bubbles: true, clientX: 12, clientY: 40 });
    Object.defineProperty(move, "pointerId", { value: 1 });
    fireEvent(viewport, move);
    const wire = () => socket.send.mock.calls.map(([value]) => decodeTeamsPresenceInput("teams-v1-dual-proof", String(value))).filter(Boolean);
    expect(wire()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(30); });
    fireEvent.pointerLeave(viewport);
    await act(async () => { await vi.advanceTimersByTimeAsync(20); socket.frame({ type: "resync.required", reason: "gap", eventCursor: "0" }); });
    expect(held).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(wire()).toHaveLength(1);
    await act(async () => resume(initial));
    expect(screen.getByRole("heading", { name: "Current board" })).toBeTruthy();
    expect(wire()).toHaveLength(2);
    expect(wire()[1]).toEqual({ type: "presence" });
  } finally { vi.useRealTimers(); }
});

it("U3 follow-up R7 announces mixed owners and does not infer own actor from absent roster", async () => {
  fixture();
  const socket = await open();
  act(() => socket.frame(presence));
  act(() => socket.frame({ type: "lease.changed", objectId: id(7), ownerConnectionId: "other-tab" }));
  act(() => socket.frame({ type: "lease.changed", objectId: id(8), ownerConnectionId: "peer-tab" }));
  expect(screen.getByText("2 objects are being edited in other tabs and by collaborators.")).toBeTruthy();
  act(() => socket.frame({ ...presence, participants: [] }));
  expect(screen.getByText("2 objects are being edited in other connections.")).toBeTruthy();
  act(() => socket.frame({ type: "lease.changed", objectId: id(7), ownerConnectionId: null }));
  expect(screen.getByText("One object is being edited in another connection.")).toBeTruthy();
});

it("U3 terminal R-01 requests a fresh same-connection projection after resnapshot and withholds stale participants and leases", async () => {
  fixture();
  const socket = await open();
  const lease = { type: "lease.changed", objectId: id(8), ownerConnectionId: "peer-second" };
  act(() => { socket.frame(presence); socket.frame(lease); });
  expect(within(screen.getByRole("list", { name: "Board participants" })).getByText("Morgan")).toBeTruthy();
  expect(screen.getByText("One object is being edited by a collaborator.")).toBeTruthy();
  const originalFetch = vi.mocked(fetch);
  const snapshot = await originalFetch("/api/teams/v1/boards/" + boardId + "/snapshot");
  let resume!: (response: Response) => void;
  let refreshConnection: string | null = null;
  originalFetch.mockImplementationOnce(async (_path, init?: RequestInit) => {
    refreshConnection = new Headers(init?.headers).get("x-commonfield-presence-refresh");
    return new Promise<Response>(resolve => { resume = resolve; });
  });
  act(() => socket.frame({ type: "resync.required", reason: "gap", eventCursor: "0" }));
  expect(screen.queryByText("Morgan")).toBeNull();
  expect(screen.queryByText("One object is being edited by a collaborator.")).toBeNull();
  // The real route's dedup replay is separately exercised with the same hint.
  // Only a matched recovery request obtains a fresh unchanged projection.
  if (refreshConnection === "current") act(() => { socket.frame(presence); socket.frame(lease); });
  expect(screen.queryByText("Morgan")).toBeNull();
  await act(async () => resume(snapshot));
  expect(screen.getByRole("heading", { name: "Current board" })).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Board participants" })).getByText("Morgan")).toBeTruthy();
  expect(screen.getByText("One object is being edited by a collaborator.")).toBeTruthy();
  expect(sockets).toHaveLength(1);
});
