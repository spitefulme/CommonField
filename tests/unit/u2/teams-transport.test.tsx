// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { webcrypto } from "node:crypto";

const modules = import.meta.glob("../../../src/web/teams-transport.tsx", { eager: true });
const Panel = (Object.values(modules)[0] as { TeamsBoardTransport?: React.ComponentType<{
  boardId: string; teamId: string; csrf: string; boardShell?: boolean;
}> } | undefined)?.TeamsBoardTransport;
const boardId = "00000000-0000-4000-8000-000000000001";
const teamId = "00000000-0000-4000-8000-000000000002";
const tabId = "00000000-0000-4000-8000-000000000003";
let sockets: Socket[] = [];
const fontBytes = new Map<string, ArrayBuffer>();
beforeAll(async () => {
  const { interRegularSubsets } = await import("../../../src/board-content/text-layout-v1.js");
  const { decompress } = createRequire(import.meta.url)("wawoff2") as { decompress(bytes: Uint8Array): Promise<Uint8Array> };
  for (const subset of interRegularSubsets) {
    const source = await readFile(`node_modules/@fontsource/inter/files/inter-${subset}-400-normal.woff2`);
    const bytes = await decompress(Uint8Array.from(source));
    fontBytes.set(subset, Uint8Array.from(bytes).buffer);
  }
});
class Socket {
  protocol = "teams-v1-dual-proof";
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number; reason?: string }) => void;
  onerror?: () => void;
  send = vi.fn();
  close = vi.fn();
  constructor() { sockets.push(this); }
  frame(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
function fixture(objects: unknown[] = [], route?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined, connectors: unknown[] = [], boardShell = false) {
  expect(Panel, "U2_RED_TEAMS_BROWSER_TRANSPORT_MISSING").toBeTypeOf("function");
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("crypto", webcrypto);
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const reply = route?.(path, init);
    if (reply) return reply;
    if (path.startsWith("/text-layout/")) {
      const subset = path.slice("/text-layout/".length, -4);
      return new Response(fontBytes.get(subset));
    }
    if (path.endsWith("/tabs")) return Response.json({ tabId, proof: "continuity-fixture" }, { status: 201 });
    return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: { boardId, teamId, title: "Canonical board",
      lifecycle: "live", lifecycleRevision: "4" }, snapshotRevision: "0", eventCursor: "0",
    objects, connectors, deleted: [] });
  });
  vi.stubGlobal("fetch", fetch);
  render(React.createElement(Panel!, { boardId, teamId, csrf: "fixture", boardShell }));
  return fetch;
}
const ready = { type: "subscription.ready", connectionId: "connection-one", writerEpoch: "1",
  eventCursor: "0", commandProof: "command-fixture" };
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); sockets = []; });

it("renders a valid scoped snapshot only after dual-proof ready and clears it on revocation", async () => {
  const fetch = fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  expect(fetch).toHaveBeenCalledTimes(1);
  const socket = sockets[0]!;
  act(() => socket.onopen?.());
  expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "subscribe", tabProof: "continuity-fixture" }));
  act(() => socket.frame(ready));
  await screen.findByRole("heading", { name: "Canonical board" });
  act(() => socket.frame({ type: "authority.invalidated", reason: "session" }));
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  expect(socket.close).toHaveBeenCalled();
});

it("clears on interruption, retries with the same grant and ignores late frames", async () => {
  fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  act(() => { socket.onopen?.(); socket.frame(ready); });
  await screen.findByRole("heading", { name: "Canonical board" });
  act(() => socket.onclose?.({ code: 1006 }));
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => socket.frame(ready));
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  act(() => sockets[1]!.onopen?.());
  expect(sockets[1]!.send).toHaveBeenCalledWith(JSON.stringify({ type: "subscribe", tabProof: "continuity-fixture" }));
});

it("rejects an unnegotiated profile before sending the continuity proof", async () => {
  const fetch = fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  socket.protocol = "teams-v1";
  act(() => socket.onopen?.());
  expect(socket.send).not.toHaveBeenCalled();
  expect(socket.close).toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
});

it("hides the old board on a gap and refuses a snapshot behind the required cursor", async () => {
  const fetch = fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  act(() => { socket.onopen?.(); socket.frame(ready); });
  await screen.findByRole("heading", { name: "Canonical board" });
  act(() => socket.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  await screen.findByRole("button", { name: "Retry Teams view" });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(socket.close).toHaveBeenCalled();
});

it("checks a ready socket and clears a visible snapshot when protected pong is lost", async () => {
  fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
  act(() => vi.advanceTimersByTime(2_000));
  expect(socket.send).toHaveBeenLastCalledWith('{"type":"ping"}');
  act(() => vi.advanceTimersByTime(6_000));
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  expect(screen.getByRole("button", { name: "Retry Teams view" })).toBeTruthy();
});

it("requires a pong on the current socket and permits the next heartbeat after it", async () => {
  fixture();
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  act(() => vi.advanceTimersByTime(2_000));
  act(() => socket.frame({ type: "session.pong" }));
  act(() => vi.advanceTimersByTime(4_000));
  expect(socket.send.mock.calls.filter(([frame]) => frame === '{"type":"ping"}')).toHaveLength(2);
  expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
});

it("offers retry when tab issuance stalls and ignores the late grant", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("crypto", webcrypto);
  const grant = Response.json({ tabId, proof: "continuity-fixture" }, { status: 201 });
  let finish!: (response: Response) => void;
  const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(grant.clone());
  vi.stubGlobal("fetch", fetch);
  render(React.createElement(Panel!, { boardId, teamId, csrf: "fixture" }));
  await act(async () => { vi.advanceTimersByTime(4_000); });
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await act(async () => { finish(grant); });
  expect(sockets).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([96, 72])("requires canonical shared text height before exposing a snapshot (%s)", async (height) => {
  const text = "A\n\n👨‍👩‍👧‍👦\n";
  fixture([{ id: tabId, boardId, kind: "text", text, x: 0, y: 0, width: 100, height, version: "1", fields: [],
    canonicalLines: [[0,1],[2,2],[3,text.length-1],[text.length,text.length]] }]);
  await waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  act(() => { socket.onopen?.(); socket.frame(ready); });
  if (height === 96) {
    await screen.findByRole("heading", { name: "Canonical board" });
    expect(document.querySelectorAll(".teams-canonical-text > span")).toHaveLength(4);
    expect(document.querySelectorAll(".teams-fallback-glyph")).toHaveLength(1);
    expect(document.querySelector(".teams-canonical-text")?.textContent).toBe("A");
  } else {
    await screen.findByRole("button", { name: "Retry Teams view" });
    expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  }
});

const objectId = "00000000-0000-4000-8000-000000000004";
const head = "00000000-0000-4000-8000-000000000005";
const position = { id: objectId, field: "position", revision: "2", head };
const size = { ...position, field: "size" };
const textHead = { ...position, field: "text" };
const note = { id: objectId, boardId, kind: "sticky", text: "Current note", x: 0, y: 0,
  width: 100, height: 100, colour: "blue", creationAspectRatio: { a: 1, b: 1 }, version: "2", fields: [position, size, textHead] };

async function openPanel() {
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onopen?.(); sockets[0]!.frame(ready); });
  await screen.findByRole("heading", { name: "Canonical board" });
}
function selectNote() {
  const pick = screen.getByRole("button", { name: "Select sticky Current note" });
  fireEvent.click(pick);
  return pick;
}

it("retains exact semantic command and original operation after a content-free failure", async () => {
  const sent: Record<string, unknown>[] = [];
  const fetch = fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 503 });
    }
    if (path.includes("/receipts/")) return new Response(null, { status: 404 });
  });
  await openPanel();
  fireEvent.keyDown(selectNote(), { key: "ArrowRight" });
  const retry = await screen.findByRole("button", { name: "Retry move" });
  expect(sent[0]).toMatchObject({ expectedBoardRevision: "4", tabProof: "command-fixture",
    action: { kind: "transform-selection", ids: [objectId], transform: { type: "translate", dx: 10, dy: 0 } },
    preconditions: [position, size] });
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/receipts/" + sent[0]!.operationId))).toBe(true);
  expect(screen.queryByText("Move committed")).toBeNull();
  fireEvent.click(retry);
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toEqual(sent[0]);
});

it.each(["backpressure_resync", "database_unavailable", "writer_ownership_lost"] as const)(
  "reconnects after %s without losing the original unresolved operation", async (reason) => {
    const sent: Array<Record<string, unknown>> = [];
    let outstanding!: (response: Response) => void;
    let originalSignal: AbortSignal | null | undefined;
    fixture([note], (path, init) => {
      if (path.endsWith("/commands")) {
        sent.push(JSON.parse(String(init?.body)));
        if (sent.length === 1) {
          originalSignal = init?.signal;
          return new Promise<Response>((resolve) => { outstanding = resolve; });
        }
        return new Response(null, { status: 503 });
      }
      if (path.includes("/receipts/")) return new Response(null, { status: 404 });
    });
    await openPanel();
    fireEvent.keyDown(selectNote(), { key: "ArrowRight" });
    await waitFor(() => expect(sent).toHaveLength(1));
    act(() => sockets[0]!.onclose?.({ code: 1013, reason }));
    expect(originalSignal?.aborted).toBe(true);
    await act(async () => { outstanding(new Response(null, { status: 503 })); });
    fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    let replacement = sockets[1]!;
    if (reason === "writer_ownership_lost") {
      act(() => {
        replacement.onopen?.();
        replacement.onclose?.({ code: 1013, reason });
      });
      expect(sent).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
      await waitFor(() => expect(sockets).toHaveLength(3));
      replacement = sockets[2]!;
    }
    act(() => {
      replacement.onopen?.();
      replacement.frame({ ...ready, connectionId: "connection-two", commandProof: "replacement-proof" });
    });
    await screen.findByRole("heading", { name: "Canonical board" });
    fireEvent.click(await screen.findByRole("button", { name: "Retry move" }));
    await waitFor(() => expect(sent).toEqual([sent[0], { ...sent[0], tabProof: "replacement-proof" }]));
  },
);

it.each([
  ["Increase size", "transform-selection", [position, size]],
  ["Duplicate", "duplicate", [position, size, textHead]],
  ["Delete", "delete", [position, size, textHead]],
])("submits current heads for %s and exposes rejection without a false commit", async (button, kind, preconditions) => {
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: button }));
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ action: expect.objectContaining({ kind, ids: [objectId] }),
    expectedBoardRevision: "4", preconditions })]);
  expect(screen.queryByText(/committed$/)).toBeNull();
});

it("opens in-panel text creation and submits literal text with no prior object heads", async () => {
  const sent: unknown[] = [];
  fixture([], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Add text" }));
  const input = screen.getByRole("textbox", { name: "New text" });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "<b>literal</b>\nsecond line" } });
  fireEvent.click(screen.getByRole("button", { name: "Create text" }));
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({
    action: expect.objectContaining({ kind: "create-object", kindOfObject: "text", text: "<b>literal</b>\nsecond line" }),
    preconditions: [], expectedBoardRevision: "4",
  })]);
});

const lease = { leaseId: head, token: "lease-fixture", connectionId: ready.connectionId, writerEpoch: "1" };
const leaseGrant = { objectId, proof: lease, serverTime: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T00:00:30Z" };

it("acquires and releases the original lease on Discard without a content write", async () => {
  const sent: unknown[] = [];
  const fetch = fixture([note], (path, init) => {
    if (path.endsWith("/leases")) {
      sent.push(JSON.parse(String(init?.body)));
      return JSON.parse(String(init?.body)).action === "release"
        ? new Response(null, { status: 204 }) : Response.json(leaseGrant);
    }
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "ArrowRight", isComposing: true });
  fireEvent.change(input, { target: { value: "Unsent" } });
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull());
  expect(sent).toEqual([
    { action: "acquire", objectId, tabProof: "command-fixture" },
    { action: "release", objectId, tabProof: "command-fixture", proof: lease },
  ]);
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
});

it.each([409, 503, "lost"] as const)("reports unconfirmed editor release without resending text (%s)", async (reply) => {
  const fetch = fixture([note], (path, init) => {
    if (!path.endsWith("/leases")) return;
    if (JSON.parse(String(init?.body)).action !== "release") return Response.json(leaseGrant);
    if (reply === "lost") return Promise.reject(new Error("Synthetic lost reply"));
    return new Response(null, { status: reply });
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(await screen.findByText(reply === 409
    ? "Editing access release was refused."
    : "Editing access release could not be confirmed.")).toBeTruthy();
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
});

it("rejects a lease from a different originating connection", async () => {
  fixture([note], (path) => path.endsWith("/leases")
    ? Response.json({ ...leaseGrant, proof: { ...lease, connectionId: "other-connection" } }) : undefined);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Save text" })).toBeNull();
});

it.each(["not-recorded", "unavailable", "committed", "deleted", "missing proof of deletion", "restored", "peer-held"] as const)(
  "checks a %s receipt for a text operation before explicitly retrying under a new lease", async (state) => {
    const writes: Array<Record<string, unknown>> = [];
    const leaseRequests: Array<Record<string, unknown>> = [];
    const steps: string[] = [];
    let finishOriginal!: (reply: Response) => void;
    const replacementLease = { ...lease, connectionId: "replacement-editor", token: "new-lease-fixture" };
    fixture([note], (path, init) => {
      if (path.endsWith("/snapshot") && ["deleted", "missing proof of deletion", "restored"].includes(state) && sockets.length > 1)
        return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
          board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
          snapshotRevision: "1", eventCursor: "1", connectors: [],
          objects: state === "restored" ? [{ ...note, version: "4", text: "Peer restoration",
            fields: [position, size, { ...textHead, revision: "4" }] }] : [],
          deleted: state === "deleted" ? [{ id: objectId, boardId, kind: "sticky", revision: "3" }] : [],
        });
      if (path.endsWith("/leases")) {
        const body = JSON.parse(String(init?.body));
        leaseRequests.push(body);
        steps.push(body.action === "acquire" ? "lease" : "release");
        if ((state === "deleted" || state === "missing proof of deletion") && body.tabProof !== "command-fixture") return new Response(null, { status: 403 });
        if (state === "peer-held" && body.tabProof === "replacement-proof")
          return Response.json({ code: "lease_conflict", ownerDisplayName: "Another member" }, { status: 409 });
        if (body.action === "release") return new Response(null, { status: 204 });
        return Response.json(body.tabProof === "command-fixture" ? leaseGrant : { ...leaseGrant, proof: replacementLease });
      }
      if (path.endsWith("/commands")) {
        const body = JSON.parse(String(init?.body));
        writes.push(body);
        steps.push("write");
        if (writes.length === 1) return new Promise<Response>((resolve) => { finishOriginal = resolve; });
        if (state === "deleted" || state === "restored") return new Response(null, { status: 409 });
        return Response.json({ status: "committed", operationId: body.operationId, eventCursor: "0", affectedIds: [objectId] });
      }
      if (path.includes("/receipts/")) {
        steps.push("receipt");
        const operationId = writes[0]!.operationId;
        if (state === "unavailable") return new Response(null, { status: 503 });
        if (state === "committed") return Response.json({ operationId, state, receiptKind: "object-command",
          outcome: { status: "committed", operationId, eventCursor: "0", affectedIds: [objectId] } });
        return Response.json({ operationId, state: "not-recorded" });
      }
    });
    await openPanel();
    selectNote();
    fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
    const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    await waitFor(() => expect(draft.readOnly).toBe(false));
    fireEvent.change(draft, { target: { value: note.text + " retained replacement" } });
    fireEvent.click(screen.getByRole("button", { name: "Save text" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    act(() => sockets[0]!.onclose?.({ code: 1013, reason: "database_unavailable" }));
    await act(async () => { finishOriginal(new Response(null, { status: 503 })); });
    fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    act(() => {
      sockets[1]!.onopen?.();
      sockets[1]!.frame({ ...ready, connectionId: replacementLease.connectionId, commandProof: "replacement-proof" });
    });
    await screen.findByRole("heading", { name: "Canonical board" });
    expect(writes).toHaveLength(1);
    expect(leaseRequests).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry edit" }));
    if (state === "not-recorded") {
      await screen.findByText("Edit committed");
      expect(steps.slice(2, 5)).toEqual(["receipt", "lease", "write"]);
      expect(leaseRequests[1]).toEqual({ action: "acquire", objectId, tabProof: "replacement-proof" });
      expect(writes[1]).toEqual({ ...writes[0], tabProof: "replacement-proof", leases: [replacementLease] });
    } else if (state === "restored") {
      await screen.findByText("Edit rejected. Refreshing the board.");
      expect(writes[1]).toEqual({ ...writes[0], tabProof: "replacement-proof", leases: [replacementLease] });
      expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("readOnly", true);
    } else if (state === "peer-held") {
      await screen.findByText("Another member is editing this object.");
      expect(writes).toHaveLength(1);
      expect(leaseRequests).toHaveLength(2);
    } else if (state === "deleted") {
      await screen.findByText("Edit rejected. Refreshing the board.");
      expect(steps.slice(2, 4)).toEqual(["receipt", "write"]);
      const { leases: _oldLease, ...original } = writes[0]!;
      expect(_oldLease).toBeDefined();
      expect(writes[1]).toEqual({ ...original, tabProof: "replacement-proof" });
      expect(leaseRequests).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
    } else {
      await waitFor(() => expect(steps).toContain("receipt"));
      if (state === "committed") await screen.findByText("Edit committed");
      else expect(screen.getByText("Edit outcome unknown")).toBeTruthy();
      expect(writes).toHaveLength(1);
      expect(leaseRequests).toHaveLength(1);
    }
  },
);

it("clears protected draft on revocation without submitting or releasing through the dead connection", async () => {
  const fetch = fixture([note], (path) => path.endsWith("/leases") ? Response.json(leaseGrant) : undefined);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: "Current note with a new private suffix" } });
  act(() => sockets[0]!.frame({ type: "authority.invalidated", reason: "session" }));
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  expect(fetch.mock.calls.filter(([path]) => path.endsWith("/leases"))).toHaveLength(1);
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
});

it("purges a protected draft when the policy close beats a held resnapshot denial", async () => {
  let finishSnapshot: ((response: Response) => void) | undefined;
  let finishWrite: ((response: Response) => void) | undefined;
  let writeSignal: AbortSignal | null | undefined;
  let snapshots = 0;
  const fetch = fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/commands")) {
      writeSignal = init?.signal;
      expect(JSON.parse(String(init?.body)).action.text).toBe(note.text + " private suffix");
      return new Promise<Response>((resolve) => { finishWrite = resolve; });
    }
    if (path.endsWith("/snapshot") && ++snapshots === 2)
      return new Promise<Response>((resolve) => { finishSnapshot = resolve; });
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: note.text + " private suffix" } });
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  await waitFor(() => expect(finishWrite).toBeDefined());
  const socket = sockets[0]!;
  act(() => socket.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  await waitFor(() => expect(finishSnapshot).toBeDefined());
  act(() => socket.onclose?.({ code: 4403, reason: "membership_revoked" }));
  await act(async () => {
    finishSnapshot!(new Response(null, { status: 403 }));
    finishWrite!(new Response(null, { status: 503 }));
  });
  expect(writeSignal?.aborted).toBe(true);
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry Teams view" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  expect(fetch.mock.calls.filter(([path]) => path.endsWith("/commands"))).toHaveLength(1);
  expect(fetch.mock.calls.some(([path]) => path.includes("/receipts/"))).toBe(false);
});

it("keeps an authorized recovery draft across a gap without adopting a late denial from the replaced connection", async () => {
  let finishSnapshot: ((response: Response) => void) | undefined;
  let snapshotSignal: AbortSignal | null | undefined;
  let snapshots = 0;
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/snapshot") && ++snapshots === 2) {
      snapshotSignal = init?.signal;
      return new Promise<Response>((resolve) => { finishSnapshot = resolve; });
    }
    if (path.endsWith("/snapshot") && snapshots >= 3) return Response.json({
      contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: "5", eventCursor: "5", objects: [note], connectors: [], deleted: [],
    });
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: note.text + " local continuation" } });
  const old = sockets[0]!;
  act(() => old.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  await waitFor(() => expect(finishSnapshot).toBeDefined());
  act(() => old.onclose?.({ code: 1013, reason: "backpressure_resync" }));
  expect(snapshotSignal?.aborted).toBe(true);
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({ ...ready, connectionId: "connection-two", eventCursor: "5" }); });
  await screen.findByRole("heading", { name: "Canonical board" });
  await act(async () => {
    finishSnapshot!(new Response(null, { status: 401 }));
    old.onclose?.({ code: 4403, reason: "membership_revoked" });
  });
  expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("value", note.text + " local continuation");
});

const otherId = "00000000-0000-4000-8000-000000000015";
const linkId = "00000000-0000-4000-8000-000000000016";
const other = { ...note, id: otherId, text: "Other note", x: 240, fields: [] };
const start = { kind: "attached", objectId, anchor: { x: 1, y: 0.5 } };
const end = { kind: "attached", objectId: otherId, anchor: { x: 0, y: 0.5 } };
const linkHead = (field: string) => ({ field, id: linkId, revision: "3", head });
const link = { id: linkId, boardId, start, end, version: "3", zOrderKey: "9", route: "straight",
  bends: [], width: 3, style: "solid", startTip: "none", endTip: "open-arrow", lineJumps: false,
  fields: ["width", "style", "startTip", "endTip", "lineJumps", "route", "bends", "endpoints"].map(linkHead) };

it("creates a connector between distinct selected objects using the current scoped order", async () => {
  const sent: unknown[] = [];
  const otherFields = [position, size].map((field) => ({ ...field, id: otherId }));
  fixture([note, { ...other, fields: otherFields }], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [link]);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Other note" }), { shiftKey: true });
  fireEvent.click(screen.getByRole("button", { name: "Connect selected objects" }));
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ preconditions: [position, size, ...otherFields], expectedBoardRevision: "4",
    action: { kind: "create-connector", connector: expect.objectContaining({ start, end, zOrderKey: "10", lineJumps: true }) } })]);
});

it.each([
  ["Connector width", "6", { field: "appearance", width: 6 }, ["width"]],
  ["Connector route", "elbow", { field: "route", route: "elbow", bends: [] }, ["route", "bends"]],
])("compares the intended leaves and required route dependencies for %s", async (label, value, change, fields) => {
  const sent: unknown[] = [];
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [link]);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  fireEvent.change(screen.getByRole("combobox", { name: label }), { target: { value } });
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ preconditions: change.field === "route" ? [...fields.map(linkHead), linkHead("endpoints"), position, size] : fields.map(linkHead),
    action: { kind: "edit-connector", id: linkId, change } })]);
});

it("uses a matching receipt and waits for canonical cursor before showing commit or enabling history", async () => {
  let requested = false;
  let applyReadback!: (value: Response) => void;
  let operationId = "";
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      operationId = JSON.parse(String(init?.body)).operationId;
      return new Response(null, { status: 503 });
    }
    if (path.endsWith("/receipts/" + operationId)) {
      requested = true;
      return Response.json({ state: "committed", receiptKind: "object-command",
        outcome: { operationId, eventCursor: "1", status: "committed", affectedIds: [objectId], historyActionId: head } });
    }
    if (requested && path.endsWith("/snapshot")) return new Promise((resolve) => { applyReadback = resolve; });
  });
  await openPanel();
  fireEvent.keyDown(selectNote(), { key: "ArrowRight", isComposing: true });
  expect(operationId).toBe("");
  fireEvent.keyDown(selectNote(), { key: "ArrowRight" });
  await waitFor(() => expect(applyReadback).toBeTypeOf("function"));
  expect(screen.getByText("Move pending")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
  await act(async () => applyReadback(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: {
    boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4",
  }, snapshotRevision: "1", eventCursor: "1", objects: [{ ...note, x: 10 }], connectors: [], deleted: [] })));
  await screen.findByText("Move committed");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(false);
});

it("does not adopt an unrelated receipt or report a false save", async () => {
  fixture([note], (path) => {
    if (path.endsWith("/commands")) return new Response(null, { status: 503 });
    if (path.includes("/receipts/")) return Response.json({ state: "committed", receiptKind: "object-command",
      outcome: { operationId: otherId, eventCursor: "1", status: "committed", affectedIds: [objectId] } });
  });
  await openPanel();
  fireEvent.keyDown(selectNote(), { key: "ArrowRight" });
  await screen.findByRole("button", { name: "Retry move" });
  expect(screen.queryByText("Move committed")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
});

it("reattaches just the selected endpoint and retains the opposite normalized anchor", async () => {
  const thirdId = "00000000-0000-4000-8000-000000000017";
  const seen: unknown[] = [];
  fixture([note, other, { ...other, id: thirdId, text: "Third", x: 480 }], (path, init) => {
    if (path.endsWith("/commands")) {
      seen.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [link]);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  const endControl = screen.getByRole("combobox", { name: "End object" });
  expect((within(endControl).getByRole("option", { name: "sticky Current note" }) as HTMLOptionElement).disabled).toBe(true);
  fireEvent.change(endControl, { target: { value: thirdId } });
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(seen).toEqual([expect.objectContaining({ preconditions: [linkHead("endpoints"), linkHead("route"), linkHead("bends"), position, size],
    action: { kind: "edit-connector", id: linkId, change: { field: "endpoints", start, end: { ...end, objectId: thirdId } } } })]);
});

it.each(["expired", "absent"])("does not enable the editor for a %s lease", async (reason) => {
  const leases = vi.fn(() => reason === "absent" ? new Response(null, { status: 409 }) :
    Response.json({ ...leaseGrant, expiresAt: leaseGrant.serverTime }));
  fixture([note], (path) => path.endsWith("/leases") ? leases() : undefined);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  await waitFor(() => expect(leases).toHaveBeenCalledTimes(1));
  await screen.findByText("Editing is unavailable. Try again after the board updates.");
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull());
});

it("renews only the captured lease and retains an unsent draft if renewal fails", async () => {
  const leaseRequests: unknown[] = [];
  const fetch = fixture([note], (path, init) => {
    if (!path.endsWith("/leases")) return undefined;
    const body = JSON.parse(String(init?.body));
    leaseRequests.push(body);
    return body.action === "acquire" ? Response.json(leaseGrant) : new Response(null, { status: 409 });
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  selectNote();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit text" })); });
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(input.readOnly).toBe(false);
  fireEvent.change(input, { target: { value: "Renewal draft" } });
  for (const elapsed of [2_000, 4_000, 4_000]) {
    await act(async () => {
      vi.advanceTimersByTime(elapsed);
      socket.frame({ type: "session.pong" });
    });
  }
  expect(leaseRequests).toHaveLength(2);
  expect(leaseRequests[1]).toEqual({ action: "renew", objectId, tabProof: "command-fixture", proof: lease });
  expect(input.readOnly).toBe(true);
  expect(input.value).toBe("Renewal draft");
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
});

it("reacquires after interrupted composition without implicitly sending the retained text", async () => {
  const writes: unknown[] = [];
  const leases = vi.fn(async (_path: string, init?: RequestInit) => {
    const { action } = JSON.parse(String(init?.body));
    return action === "acquire" ? Response.json(leaseGrant) : new Response(null, { status: 409 });
  });
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return leases(path, init);
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 422 });
    }
    return undefined;
  }, [], true);
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
  await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" })); });
  const input = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  fireEvent.compositionStart(input());
  fireEvent.change(input(), { target: { value: "Unsent composition" } });
  for (const elapsed of [2_000, 4_000, 4_000]) {
    await act(async () => {
      vi.advanceTimersByTime(elapsed);
      socket.frame({ type: "session.pong" });
    });
  }
  expect(input().readOnly).toBe(true);
  expect(input().value).toBe("Unsent composition");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry editing" })); });
  expect(input().readOnly).toBe(false);
  expect(writes).toHaveLength(0);
  fireEvent.change(input(), { target: { value: "Resumed deliberate edit" } });
  await act(async () => { vi.advanceTimersByTime(501); });
  expect(writes).toEqual([expect.objectContaining({ action: expect.objectContaining({ text: "Resumed deliberate edit" }) })]);
});

it("keeps an interrupted composition unsent across a same-head resnapshot", async () => {
  const writes: unknown[] = [];
  let supplyCut: ((response: Response) => void) | undefined;
  let holdCut = false;
  const delayed = new Promise<Response>((resolve) => { supplyCut = resolve; });
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/snapshot") && holdCut) return delayed;
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 422 });
    }
    return undefined;
  }, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" }));
  const original = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(original.readOnly).toBe(false));
  vi.useFakeTimers();
  fireEvent.compositionStart(original);
  fireEvent.change(original, { target: { value: "Held local composition" } });
  holdCut = true;
  await act(async () => sockets[0]!.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  await act(async () => {
    supplyCut!(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: "5", eventCursor: "5", objects: [note], connectors: [], deleted: [] }));
  });
  const restored = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(restored).not.toBe(original);
  expect(restored.value).toBe("Held local composition");
  expect(restored).toBe(document.activeElement);
  await act(async () => { vi.advanceTimersByTime(501); });
  expect(writes).toHaveLength(0);
  fireEvent.change(restored, { target: { value: "Deliberate edit after cut" } });
  await act(async () => { vi.advanceTimersByTime(501); });
  expect(writes).toEqual([expect.objectContaining({ action: expect.objectContaining({ text: "Deliberate edit after cut" }) })]);
});

it("preserves the composing textarea while the viewport crosses the sticky editor breakpoint", async () => {
  vi.stubGlobal("innerWidth", 768);
  vi.stubGlobal("innerHeight", 580);
  const fetch = fixture([note], (path) => path.endsWith("/leases") ? Response.json(leaseGrant) : undefined, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Retained composition" } });
  vi.stubGlobal("innerHeight", 480);
  fireEvent(window, new Event("resize"));
  expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
  expect(input.value).toBe("Retained composition");
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
});

it("retains a new text composition across a cut without writing until the next deliberate input", async () => {
  const writes: unknown[] = [];
  let supplyCut!: (response: Response) => void;
  let holdCut = false;
  const nextCut = new Promise<Response>((resolve) => { supplyCut = resolve; });
  fixture([], (path, init) => {
    if (path.endsWith("/snapshot") && holdCut) return nextCut;
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 422 });
    }
    return undefined;
  }, [], true);
  await openPanel();
  await import("../../../src/web/text-layout-v1-entry.js").then(({ loadTextLayoutV1 }) => loadTextLayoutV1());
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const original = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New text" });
  vi.useFakeTimers();
  fireEvent.compositionStart(original);
  fireEvent.change(original, { target: { value: "Unsent new text" } });
  holdCut = true;
  await act(async () => sockets[0]!.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  expect(screen.queryByRole("textbox", { name: "New text" })).toBeNull();
  await act(async () => {
    supplyCut(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: "5", eventCursor: "5", objects: [], connectors: [], deleted: [] }));
  });
  const restored = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New text" });
  expect(restored.value).toBe("Unsent new text");
  expect(restored).toBe(document.activeElement);
  await act(async () => { vi.advanceTimersByTime(501); });
  expect(writes).toHaveLength(0);
  fireEvent.change(restored, { target: { value: "Intentional creation" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  vi.useRealTimers();
  await waitFor(() => expect(writes).toEqual([
    expect.objectContaining({ action: expect.objectContaining({ text: "Intentional creation" }) }),
  ]));
});

it("deletes a selected connector using its heads only and without selecting endpoint objects", async () => {
  const sent: unknown[] = [];
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [link]);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  const remove = screen.getByRole<HTMLButtonElement>("button", { name: /^Delete$/ });
  expect(remove.disabled).toBe(false);
  fireEvent.click(remove);
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ action: { kind: "delete", ids: [linkId] },
    preconditions: expect.arrayContaining([linkHead("endpoints"), linkHead("route")]) })]);
  expect((sent[0] as { preconditions: unknown[] }).preconditions).toHaveLength(link.fields.length);
});

it("coalesces a burst of focused movement into one exact original operation after 500 ms idle", async () => {
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  await openPanel();
  vi.useFakeTimers();
  const selected = selectNote();
  fireEvent.keyDown(selected, { key: "ArrowRight" });
  await act(async () => vi.advanceTimersByTime(300));
  fireEvent.keyDown(selected, { key: "ArrowDown", shiftKey: true });
  await act(async () => vi.advanceTimersByTime(499));
  expect(sent).toEqual([]);
  await act(async () => vi.advanceTimersByTime(1));
  expect(sent).toEqual([expect.objectContaining({ preconditions: [position, size],
    action: { kind: "transform-selection", ids: [objectId], transform: { type: "translate", dx: 10, dy: 1 } } })]);
});

it("carries a staged move across an unrelated cut without restarting its idle timer", async () => {
  const sent: unknown[] = [];
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [], true);
  await openPanel();
  const selected = selectNote();
  const frame = selected.closest("article")!;
  vi.useFakeTimers();
  fireEvent.keyDown(selected, { key: "ArrowRight" });
  await act(async () => vi.advanceTimersByTime(300));
  await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
    contract: "teams-v1", boardId, eventCursor: "1", deletions: [],
    upserts: [{ ...other, x: other.x + 10, version: "3", fields: [{ ...position, id: otherId, revision: "3" }] }],
  } }));
  expect(frame.style.transform).toBe("translate(10px, 0px)");
  expect(sent).toHaveLength(0);
  await act(async () => vi.advanceTimersByTime(200));
  expect(sent).toEqual([expect.objectContaining({ preconditions: [position, size],
    action: { kind: "transform-selection", ids: [objectId], transform: { type: "translate", dx: 10, dy: 0 } } })]);
});

it.each(["definite refusal", "unknown outcome", "authority loss"] as const)(
  "distinguishes staged drag projection settlement on %s", async (outcome) => {
  let settleMove: ((response: Response) => void) | undefined;
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (!path.endsWith("/commands")) return;
    sent.push(JSON.parse(String(init?.body)));
    return new Promise<Response>((resolve) => { settleMove = resolve; });
  }, [], true);
  await openPanel();
  const sticky = screen.getByRole("button", { name: "Select sticky Current note" });
  const pointer = (type: string, clientX: number) =>
    Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX }), { pointerId: 1 });
  const projection = () => sticky.closest("article")?.style.transform;
  vi.useFakeTimers();
  fireEvent(sticky, pointer("pointerdown", 10));
  fireEvent(sticky, pointer("pointerup", 40));
  expect(projection()).toBe(`translate(${note.x + 30}px, ${note.y}px)`);
  fireEvent(sticky, pointer("pointerdown", 40));
  fireEvent(sticky, pointer("pointerup", 50));
  expect(projection()).toBe(`translate(${note.x + 40}px, ${note.y}px)`);
  await act(async () => vi.advanceTimersByTime(499));
  expect(sent).toEqual([]);
  await act(async () => vi.advanceTimersByTime(1));
  expect(sent).toEqual([expect.objectContaining({ preconditions: [position, size],
    action: { kind: "transform-selection", ids: [objectId], transform: { type: "translate", dx: 40, dy: 0 } } })]);
  expect(projection()).toBe(`translate(${note.x + 40}px, ${note.y}px)`);
  if (outcome === "authority loss") {
    act(() => sockets[0]!.frame({ type: "authority.invalidated", reason: "session" }));
    expect(screen.queryByRole("button", { name: "Select sticky Current note" })).toBeNull();
    await act(async () => settleMove?.(new Response(null, { status: 409 })));
    expect(screen.queryByText(/Move not saved/)).toBeNull();
  } else {
    await act(async () => settleMove?.(new Response(null, { status: outcome === "definite refusal" ? 409 : 503 })));
    expect(projection()).toBe(`translate(${note.x + (outcome === "unknown outcome" ? 40 : 0)}px, ${note.y}px)`);
    if (outcome === "definite refusal") expect(screen.getByText(/Move not saved/)).toBeTruthy();
    else {
      const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Retry move" });
      expect(retry.disabled).toBe(false);
      await act(async () => fireEvent.click(retry));
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      await act(async () => settleMove?.(new Response(null, { status: 409 })));
    }
  }
});

it("coalesces two keyboard size steps into one resize with the original heads after 500 ms", async () => {
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (!path.endsWith("/commands")) return;
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 409 });
  });
  await openPanel();
  vi.useFakeTimers();
  const selected = selectNote();
  fireEvent.keyDown(selected, { key: "ArrowUp", altKey: true });
  await act(async () => vi.advanceTimersByTime(300));
  fireEvent.keyDown(selected, { key: "ArrowUp", altKey: true });
  await act(async () => vi.advanceTimersByTime(499));
  expect(sent).toEqual([]);
  await act(async () => vi.advanceTimersByTime(1));
  expect(sent).toEqual([expect.objectContaining({
    preconditions: [position, size],
    action: { kind: "transform-selection", ids: [objectId],
      transform: { type: "resize", anchor: { x: note.x, y: note.y }, scale: 1.4 } },
  })]);
});

it("drops a queued keyboard size when the protected connection is lost", async () => {
  const fetch = fixture([note]);
  await openPanel();
  vi.useFakeTimers();
  fireEvent.keyDown(selectNote(), { key: "ArrowUp", altKey: true });
  await act(async () => sockets[0]!.onclose?.({ code: 1006 }));
  await act(async () => vi.advanceTimersByTime(500));
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
  expect(screen.queryByText("Resize queued")).toBeNull();
});

it("keeps a rejected keyboard resize and retries only the same operation on unchanged heads", async () => {
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (!path.endsWith("/commands")) return;
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 409 });
  }, [], true);
  await openPanel();
  vi.useFakeTimers();
  const selected = selectNote();
  selected.focus();
  fireEvent.keyDown(selected, { key: "ArrowUp", altKey: true });
  await act(async () => vi.advanceTimersByTime(500));
  expect(screen.getAllByRole("alert").map((item) => item.textContent)).toEqual(["Resize not saved."]);
  expect(document.activeElement).toBe(selected);
  expect(screen.getByTestId("geometry-draft").style.width).toBe("120px");
  const retry = screen.getByRole("button", { name: "Try again" });
  await act(async () => fireEvent.click(retry));
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard resize" })));
  expect(screen.queryByText("Resize not saved.")).toBeNull();
  expect(screen.queryByTestId("geometry-draft")).toBeNull();
  expect(sent).toHaveLength(2);
});

it.each([[80, "ArrowUp", "ArrowDown"], [1600, "ArrowDown", "ArrowUp"]] as const)(
  "cancels opposite queued size steps at the original %i limit",
  async (width, first, second) => {
    const fetch = fixture([{ ...note, width, height: width }]);
    await openPanel();
    vi.useFakeTimers();
    const selected = selectNote();
    fireEvent.keyDown(selected, { key: first, altKey: true });
    await act(async () => vi.advanceTimersByTime(300));
    fireEvent.keyDown(selected, { key: second, altKey: true });
    await act(async () => vi.advanceTimersByTime(500));
    expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
    expect(screen.queryByText("Resize queued")).toBeNull();
  },
);

it.each([
  ["middle", [], "Add bend 1", [{ x: 170, y: 50 }]],
  ["arrow", [{ x: 170, y: 50 }], "Bend 1", [{ x: 170, y: 51 }]],
] as const)("edits a straight route from its %s canvas handle", async (mode, bends, label, expected) => {
  const sent: unknown[] = [];
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [{ ...link, bends }]);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  fireEvent.click(screen.getByRole("button", { name: "Edit bends" }));
  const handle = screen.getByRole("button", { name: label });
  expect(document.activeElement).toBe(handle);
  if (mode === "middle") fireEvent.click(handle);
  else fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
  await screen.findByText("Bend not saved.");
  expect(sent).toEqual([expect.objectContaining({ preconditions: [linkHead("route"), linkHead("bends"), linkHead("endpoints"), position, size],
    action: { kind: "edit-connector", id: linkId, change: { field: "route", route: "straight", bends: expected } } })]);
});

it.each(["keyboard", "menu", "narrow sheet", "keyboard context menu"] as const)("resizes the same mixed selection from the %s", async (route) => {
  if (route === "narrow sheet") vi.stubGlobal("innerWidth", 320);
  const sent: unknown[] = [];
  const second = { ...other, kind: "text", text: "Mixed text", height: 24, canonicalLines: [[0, 10]],
    fields: [{ ...position, id: otherId }, { ...size, id: otherId }, { ...textHead, id: otherId }] };
  fixture([note, second], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [], true);
  await openPanel();
  selectNote();
  const text = screen.getByRole("button", { name: "Select text object" });
  fireEvent.click(text, { shiftKey: true });
  if (route === "keyboard") {
    vi.useFakeTimers();
    fireEvent.keyDown(text, { key: "ArrowUp", altKey: true });
    await act(async () => vi.advanceTimersByTime(300));
    fireEvent.keyDown(text, { key: "ArrowUp", altKey: true });
    await act(async () => vi.advanceTimersByTime(499));
    expect(sent).toHaveLength(0);
    await act(async () => vi.advanceTimersByTime(1));
    vi.useRealTimers();
  } else if (route === "menu" || route === "narrow sheet") {
    fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
    const menu = route === "narrow sheet" ? within(screen.getByRole("dialog", { name: "Selection actions" })) : screen;
    const increase = menu.getByRole<HTMLButtonElement>("menuitem", { name: /^Increase size/ });
    expect(increase.disabled).toBe(false);
    await act(async () => { fireEvent.click(increase); });
  } else {
    fireEvent.keyDown(text, { key: "F10", shiftKey: true });
    const increase = screen.getByRole<HTMLButtonElement>("menuitem", { name: "Increase size" });
    expect(increase.disabled).toBe(false);
    await act(async () => { fireEvent.click(increase); });
  }
  expect(sent).toHaveLength(1);
  expect(sent[0]).toEqual(expect.objectContaining({ preconditions: [position, size, ...second.fields],
    action: { kind: "transform-selection", ids: [objectId, otherId],
      transform: { type: "resize", anchor: { x: 0, y: 0 },
        scale: expect.closeTo(1 + (route === "keyboard" ? 40 : 20) / 340, 12) } } }));
});

function secondSticky(overrides: Partial<typeof other> = {}) {
  return { ...other, fields: [{ ...position, id: otherId }, { ...size, id: otherId }], ...overrides };
}

function selectStickyGroup() {
  selectNote();
  const target = screen.getByRole("button", { name: "Select sticky Other note" });
  fireEvent.click(target, { shiftKey: true });
  return target;
}

it.each([[80, "Reduce size", "Minimum", "ArrowDown"], [1600, "Increase size", "Maximum", "ArrowUp"]] as const)(
  "disables only the constrained group direction at width %i and never writes a rounded no-op",
  async (width, action, limit, arrow) => {
    const fetch = fixture([{ ...note, width, height: width }, secondSticky({ x: 0, width, height: width })], undefined, [], true);
    await openPanel();
    const target = selectStickyGroup();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
    const constrained = screen.getByRole<HTMLButtonElement>("menuitem", { name: action });
    expect(constrained.disabled).toBe(true);
    expect(constrained.title).toBe(limit + " size reached");
    expect(screen.getByRole<HTMLButtonElement>("menuitem", {
      name: action === "Reduce size" ? "Increase size" : "Reduce size",
    }).disabled).toBe(false);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    vi.useFakeTimers();
    fireEvent.keyDown(target, { key: arrow, altKey: true });
    await act(async () => vi.advanceTimersByTime(500));
    expect(screen.getByText(limit + " size reached", { selector: "output" })).toBeTruthy();
    expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
  },
);

it("cancels opposite group steps across focus loss and drops a new batch on disconnect", async () => {
  const fetch = fixture([note, secondSticky()], undefined, [], true);
  await openPanel();
  const target = selectStickyGroup();
  vi.useFakeTimers();
  fireEvent.keyDown(target, { key: "ArrowUp", altKey: true });
  await act(async () => vi.advanceTimersByTime(300));
  fireEvent.blur(target);
  fireEvent.keyDown(target, { key: "ArrowDown", altKey: true });
  await act(async () => vi.advanceTimersByTime(500));
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
  fireEvent.keyDown(target, { key: "ArrowUp", altKey: true });
  expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Saving…");
  await act(async () => sockets[0]!.onclose?.({ code: 1006 }));
  await act(async () => vi.advanceTimersByTime(500));
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
  expect(screen.queryByText("Resize queued")).toBeNull();
});

it("drops a queued group resize when the displayed heads change instead of reauthoring", async () => {
  const fetch = fixture([note, secondSticky()], undefined, [], true);
  await openPanel();
  const target = selectStickyGroup();
  vi.useFakeTimers();
  fireEvent.keyDown(target, { key: "ArrowUp", altKey: true });
  await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
    contract: "teams-v1", boardId, eventCursor: "1", deletions: [],
    upserts: [{ ...note, x: 10, version: "3", fields: [{ ...position, revision: "3" }, size, textHead] }],
  } }));
  await act(async () => vi.advanceTimersByTime(500));
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
  expect(screen.queryByText("Resize queued")).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
});

it("retains the same group scale and operation ID while its receipt is unresolved", async () => {
  const sent: unknown[] = [];
  fixture([note, secondSticky()], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: sent.length === 1 ? 503 : 409 });
    }
    if (path.includes("/receipts/")) return new Response(null, { status: 503 });
  }, [], true);
  await openPanel();
  const target = selectStickyGroup();
  vi.useFakeTimers();
  fireEvent.keyDown(target, { key: "ArrowUp", altKey: true });
  await act(async () => vi.advanceTimersByTime(499));
  expect(sent).toHaveLength(0);
  await act(async () => vi.advanceTimersByTime(1));
  vi.useRealTimers();
  await screen.findByRole("button", { name: "Retry resize" });
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  expect(screen.getByText("Resized 2 objects")).toBeTruthy();
  expect(screen.getByText("Awaiting confirmation")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.keyDown(target, { key: "ArrowDown", altKey: true });
  expect(sent).toHaveLength(1);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry resize" }));
  await screen.findByText("Resize not saved.");
  expect(sent).toEqual([sent[0], sent[0]]);
});

it("commits a two-sticky keyboard burst as one scoped Undo and Redo", async () => {
  const original = [note, secondSticky()];
  const resized = [{ ...note, width: 111.75, height: 111.75 },
    secondSticky({ x: 268.25, width: 111.75, height: 111.75 })];
  const sent: Record<string, unknown>[] = [];
  let cut = 0;
  let objects = original;
  fixture(original, (path, init) => {
    if (path.endsWith("/commands")) {
      const command = JSON.parse(String(init?.body));
      sent.push(command);
      cut += 1;
      objects = (cut % 2 ? resized : original).map((object) => ({
        ...object, fields: object.fields.map((field) => ({ ...field, revision: String(cut + 2) })),
      }));
      return Response.json({ status: "committed", operationId: command.operationId,
        eventCursor: String(cut), affectedIds: [objectId, otherId], historyActionId: head });
    }
    if (cut && path.endsWith("/snapshot")) return Response.json({
      contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: String(cut), eventCursor: String(cut), objects, connectors: [], deleted: [],
    });
  }, [], true);
  await openPanel();
  const target = selectStickyGroup();
  vi.useFakeTimers();
  fireEvent.keyDown(target, { key: "ArrowUp", altKey: true });
  await act(async () => vi.advanceTimersByTime(300));
  fireEvent.keyDown(target, { key: "ArrowUp", altKey: true });
  fireEvent.blur(target);
  await act(async () => vi.advanceTimersByTime(499));
  expect(sent).toHaveLength(0);
  expect(screen.queryByText(/Size 380/)).toBeNull();
  await act(async () => vi.advanceTimersByTime(1));
  vi.useRealTimers();
  await screen.findByText("Saved");
  const history = screen.getByRole("button", { name: "History" });
  fireEvent.click(history);
  expect(screen.getByText("Resized 2 objects. Size 380 by 111.75")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ boardId, expectedBoardRevision: "4", tabProof: "command-fixture",
    action: { kind: "transform-selection", ids: [objectId, otherId],
      transform: { type: "resize", anchor: { x: 0, y: 0 }, scale: expect.closeTo(380 / 340, 12) } },
  });
  const undo = screen.getByRole<HTMLButtonElement>("button", { name: "Undo" });
  await act(async () => { fireEvent.click(undo); });
  const redo = screen.getByRole<HTMLButtonElement>("button", { name: "Redo" });
  expect(redo.disabled).toBe(false);
  expect(undo.isConnected).toBe(true);
  expect(undo.disabled).toBe(true);
  await act(async () => { fireEvent.click(redo); });
  expect(undo.isConnected).toBe(true);
  expect(undo.disabled).toBe(false);
  expect(history.isConnected).toBe(true);
  fireEvent.click(history);
  expect(screen.getByText("Undid board action · Resized 2 objects")).toBeTruthy();
  expect(screen.getByText("Redid board action · Resized 2 objects")).toBeTruthy();
  expect(sent.slice(1)).toEqual(["undo", "redo"].map((kind) =>
    expect.objectContaining({ boardId, expectedBoardRevision: "4", tabProof: "command-fixture",
      action: { kind, historyActionId: head } })));
  expect(new Set(sent.map(({ operationId }) => operationId)).size).toBe(3);
});

it("submits one common mixed pointer scale and exact position/size heads from the opposite corner", async () => {
  const sent: unknown[] = [];
  const second = { ...other, kind: "text", text: "Mixed text", height: 24, canonicalLines: [[0,10]],
    fields: [{ ...position, id: otherId }, { ...size, id: otherId }, { ...textHead, id: otherId }] };
  fixture([note, second], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  vi.stubGlobal("PointerEvent", MouseEvent);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Select text object" }), { shiftKey: true });
  const handle = screen.getByRole("button", { name: "Resize bottom right" });
  fireEvent.pointerDown(handle, { clientX: 340, clientY: 100, button: 0 });
  const frame = screen.getByRole("button", { name: "Select sticky Current note" }).closest<HTMLElement>(".teams-snapshot-object")!;
  const originalWidth = Number.parseFloat(frame.style.width);
  fireEvent.pointerMove(handle, { clientX: 425, clientY: 125 });
  const midWidth = Number.parseFloat(frame.style.width);
  expect(midWidth).toBeGreaterThan(originalWidth);
  fireEvent.pointerMove(handle, { clientX: 467, clientY: 137 });
  expect(Number.parseFloat(frame.style.width)).toBeGreaterThan(midWidth);
  expect(sent).toHaveLength(0);
  fireEvent.pointerUp(handle, { clientX: 510, clientY: 150, button: 0 });
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ preconditions: [position, size, ...second.fields],
    action: { kind: "transform-selection", ids: [objectId, otherId],
      transform: { type: "resize", anchor: { x: 0, y: 0 }, scale: 1.5 } } })]);
});

it.each(["rejection", "reply first", "event first", "authority loss"] as const)(
  "keeps a released resize visible through an unrelated cut: %s", async (order) => {
    let respond!: (value: Response) => void;
    const response = new Promise<Response>(resolve => { respond = resolve; });
    const commands: { operationId: string }[] = [];
    fixture([note, other], (path, init) => {
      if (path.endsWith("/commands")) {
        commands.push(JSON.parse(String(init?.body)));
        return response;
      }
    }, [], true);
    vi.stubGlobal("PointerEvent", MouseEvent);
    await openPanel();
    selectNote();
    const handle = screen.getByRole("button", { name: "Resize bottom right" });
    const frame = screen.getByRole("button", { name: "Select sticky Current note" }).closest<HTMLElement>(".teams-snapshot-object")!;
    const base = frame.style.width;
    fireEvent.pointerDown(handle, { clientX: 100, clientY: 100, button: 0 });
    fireEvent.pointerMove(handle, { clientX: 130, clientY: 130 });
    const held = frame.style.width;
    expect(Number.parseFloat(held)).toBeGreaterThan(Number.parseFloat(base));
    expect(commands).toHaveLength(0);
    fireEvent.pointerUp(handle, { clientX: 130, clientY: 130, button: 0 });
    expect(commands).toHaveLength(1);
    const released = frame.style.width;
    await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "1", deletions: [],
      upserts: [{ ...other, x: other.x + 10, version: "3",
        fields: [{ ...position, id: otherId, revision: "3" }] }],
    } }));
    const duringPeerCut = frame.style.width;
    expect(screen.getByRole("button", { name: "Select sticky Other note" }).closest<HTMLElement>(".teams-snapshot-object")!.style.transform)
      .toBe(`translate(${other.x + 10}px, ${other.y}px)`);
    expect({ released, duringPeerCut }).toEqual({ released: held, duringPeerCut: held });
    if (order === "rejection") {
      await act(async () => respond(new Response(null, { status: 409 })));
      expect(frame.style.width).toBe(base);
      return;
    }
    if (order === "authority loss") {
      act(() => sockets[0]!.frame({ type: "authority.invalidated", reason: "session" }));
      expect(frame.isConnected).toBe(false);
      await act(async () => respond(Response.json({ status: "committed", operationId: commands[0]!.operationId,
        eventCursor: "2", affectedIds: [objectId], historyActionId: head })));
      expect(frame.isConnected).toBe(false);
      return;
    }
    const reply = () => respond(Response.json({ status: "committed", operationId: commands[0]!.operationId,
      eventCursor: "2", affectedIds: [objectId], historyActionId: head }));
    const event = () => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "2", deletions: [],
      upserts: [{ ...note, width: Number.parseFloat(held), height: Number.parseFloat(held), version: "3",
        fields: [position, size].map(field => ({ ...field, revision: "3" })).concat(textHead) }],
    } });
    if (order === "reply first") {
      await act(async () => reply());
      expect(frame.style.width).toBe(held);
      await act(async () => event());
    } else {
      await act(async () => event());
      expect(frame.style.width).toBe(held);
      await act(async () => reply());
    }
    expect(frame.style.width).toBe(held);
    expect(commands).toHaveLength(1);
  });

it("clears held resize geometry on Escape and never commits its late release", async () => {
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  vi.stubGlobal("PointerEvent", MouseEvent);
  await openPanel();
  selectNote();
  const handle = screen.getByRole("button", { name: "Resize bottom right" });
  const frame = screen.getByRole("button", { name: "Select sticky Current note" }).closest<HTMLElement>(".teams-snapshot-object")!;
  const width = Number.parseFloat(frame.style.width);
  fireEvent.pointerDown(handle, { clientX: 100, clientY: 100, button: 0 });
  fireEvent.pointerMove(handle, { clientX: 130, clientY: 130 });
  expect(Number.parseFloat(frame.style.width)).toBeGreaterThan(width);
  fireEvent.keyDown(handle, { key: "Escape" });
  expect(Number.parseFloat(frame.style.width)).toBe(width);
  fireEvent.pointerUp(handle, { clientX: 130, clientY: 130, button: 0 });
  expect(sent).toEqual([]);
});

it("cancels a pointer gesture when the displayed authority cut is replaced mid-drag", async () => {
  const sent: unknown[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  vi.stubGlobal("PointerEvent", MouseEvent);
  await openPanel();
  selectNote();
  const handle = screen.getByRole("button", { name: "Resize bottom right" });
  fireEvent.pointerDown(handle, { clientX: 100, clientY: 100, button: 0 });
  await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
    contract: "teams-v1", boardId, eventCursor: "1",
    upserts: [{ ...note, x: 10, version: "3", fields: [{ ...position, revision: "3" }, size, textHead] }], deletions: [],
  } }));
  await waitFor(() => expect(handle.style.left).toBe("110px"));
  const layout = await import("../../../src/web/text-layout-v1-entry.js");
  await layout.loadTextLayoutV1();
  await act(async () => {
    fireEvent.pointerUp(handle, { clientX: 130, clientY: 130, button: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(sent).toEqual([]);
});

it("places a standalone text draft at the chosen quarter-grid world point and focuses it", async () => {
  const sent: unknown[] = [];
  fixture([], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Place text on canvas" }));
  expect(screen.queryByRole("textbox", { name: "New text" })).toBeNull();
  const viewport = document.querySelector(".teams-snapshot-viewport")!;
  fireEvent.click(viewport, { clientX: 61.25, clientY: 87.5 });
  const input = screen.getByRole("textbox", { name: "New text" });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "Placed text" } });
  fireEvent.click(screen.getByRole("button", { name: "Create text" }));
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ action: expect.objectContaining({
    kind: "create-object", text: "Placed text", position: { x: 61.25, y: 87.5 },
  }) })]);
});

it("reattaches a dragged endpoint at its actual normalized target point", async () => {
  const sent: unknown[] = [];
  const thirdId = "00000000-0000-4000-8000-000000000018";
  fixture([note, other, { ...other, id: thirdId, text: "Third note", x: 480 }], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [link]);
  vi.stubGlobal("PointerEvent", MouseEvent);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  fireEvent.click(screen.getByRole("button", { name: "Edit bends" }));
  const handle = screen.getByRole("button", { name: "End endpoint" });
  fireEvent.pointerDown(handle, { clientX: 240, clientY: 50, button: 0 });
  fireEvent.pointerUp(handle, { clientX: 505, clientY: 75, button: 0 });
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ preconditions: [linkHead("endpoints"), linkHead("route"), linkHead("bends"), position, size],
    action: { kind: "edit-connector", id: linkId, change: { field: "endpoints", start,
      end: { kind: "attached", objectId: thirdId, anchor: { x: 0.25, y: 0.75 } } } } })]);
});

it("moves an authored elbow segment only on its perpendicular axis", async () => {
  const moves: unknown[] = [];
  const bends = [{ x: 130, y: 50 }, { x: 130, y: 80 }, { x: 210, y: 80 }, { x: 210, y: 50 }];
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      moves.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [{ ...link, route: "elbow", bends }]);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  fireEvent.click(screen.getByRole("button", { name: "Edit elbow handles" }));
  const handle = screen.getByRole("button", { name: "Elbow segment 1" });
  expect(document.activeElement).toBe(handle);
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(screen.getByText("Use Left or Right to move this segment.")).toBeTruthy();
  expect(moves).toHaveLength(0);
  fireEvent.keyDown(handle, { key: "ArrowRight" });
  await screen.findByText("Bend not saved.");
  const retry = screen.getByRole("button", { name: "Try again" });
  await waitFor(() => expect(document.activeElement).toBe(retry));
  expect(moves).toEqual([expect.objectContaining({ preconditions: [linkHead("route"), linkHead("bends"), linkHead("endpoints"), position, size],
    action: { kind: "edit-connector", id: linkId, change: { field: "route", route: "elbow",
      bends: [{ x: 140, y: 50 }, { x: 140, y: 80 }, ...bends.slice(2)] } } })]);
  fireEvent.click(retry);
  await waitFor(() => expect(moves).toHaveLength(2));
  expect(moves[1]).toEqual(moves[0]);
  await screen.findByText("Bend not saved.");
  fireEvent.click(screen.getByRole("button", { name: "Discard bend" }));
  expect(screen.queryByText("Bend not saved.")).toBeNull();
});

it("cycles connector controls without leaving handle mode and returns focus to connector and menu", async () => {
  fixture([note, other], undefined, [{ ...link, bends: [{ x: 170, y: 50 }] }]);
  await openPanel();
  const connector = screen.getByRole("button", { name: /sticky Current note to sticky Other note/i });
  fireEvent.click(connector);
  fireEvent.keyDown(connector, { key: "Enter" });
  const bend = screen.getByRole("button", { name: /^Bend 1$/ });
  expect(document.activeElement).toBe(bend);
  const end = screen.getByRole("button", { name: "End endpoint" });
  end.focus();
  fireEvent.keyDown(end, { key: "Tab" });
  const start = screen.getByRole("button", { name: "Start endpoint" });
  expect(document.activeElement).toBe(start);
  fireEvent.keyDown(start, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(end);
  fireEvent.keyDown(end, { key: "Escape" });
  expect(document.activeElement).toBe(connector);
  fireEvent.keyDown(connector, { key: "Enter", ctrlKey: true });
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Connector width" }));
});

it("requests top connector ordering against its exact order leaf without touching appearance", async () => {
  const sent: unknown[] = [];
  const order = linkHead("zOrderKey");
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [{ ...link, zOrderKey: "900719925474099300001", fields: [...link.fields, order] }]);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: /sticky Current note to sticky Other note/i }));
  fireEvent.click(screen.getByRole("button", { name: "Bring connector to front" }));
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ preconditions: [order],
    action: { kind: "reorder-connector", id: linkId, zOrderKey: "900719925474099300002" } })]);
});

it("drags a mixed selection as one quarter-grid movement with observed dimensions and text", async () => {
  const sent: unknown[] = [];
  const otherPosition = { ...position, id: otherId };
  const otherSize = { ...size, id: otherId };
  const otherText = { ...textHead, id: otherId };
  const second = { ...other, kind: "text", text: "Mixed text", height: 24, canonicalLines: [[0,10]],
    fields: [otherPosition, otherSize, otherText] };
  fixture([note, second], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  });
  vi.stubGlobal("PointerEvent", MouseEvent);
  await openPanel();
  const pick = selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Select text object" }), { shiftKey: true });
  fireEvent.pointerDown(pick, { clientX: 15, clientY: 20, button: 0 });
  fireEvent.pointerUp(pick, { clientX: 36.25, clientY: 27.5, button: 0 });
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({ preconditions: [position, otherPosition, size, otherSize, otherText],
    action: { kind: "transform-selection", ids: [objectId, otherId],
      transform: { type: "translate", dx: 21.25, dy: 7.5 } } })]);
});

it("refuses an incompatible text-layout release even when the snapshot has no text yet", async () => {
  const fetch = fixture([], (path) => path.endsWith("/snapshot") ? Response.json({
    contract: "teams-v1", textLayoutVersion: "TextLayoutFuture",
    board: { boardId, teamId, title: "Incompatible board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: "0", eventCursor: "0", objects: [], connectors: [], deleted: [],
  }) : undefined);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onopen?.(); sockets[0]!.frame(ready); });
  await screen.findByRole("button", { name: "Retry Teams view" });
  expect(screen.queryByRole("heading", { name: "Incompatible board" })).toBeNull();
  expect(fetch.mock.calls.some(([path]) => path.endsWith("/commands"))).toBe(false);
});

it.each(["object", "connector"] as const)("deletes a focused selected %s with the authorized keyboard command", async (kind) => {
  const sent: unknown[] = [];
  fixture([note, other], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 409 });
    }
  }, [link]);
  await openPanel();
  const target = kind === "object" ? selectNote() : screen.getByRole("button", { name: /sticky Current note to sticky Other note/i });
  fireEvent.click(target);
  fireEvent.keyDown(target, { key: "Delete", isComposing: true });
  expect(sent).toHaveLength(0);
  expect(fireEvent.keyDown(target, { key: "Delete" })).toBe(false);
  await screen.findByText(/rejected\. Refreshing the board/);
  expect(sent).toEqual([expect.objectContaining({
    action: { kind: "delete", ids: [kind === "object" ? objectId : linkId] },
    preconditions: expect.arrayContaining([kind === "object" ? position : linkHead("endpoints")]),
  })]);
});

it("rejects different canonical line boundaries at the same layout version and height", async () => {
  fixture([{ id: tabId, boardId, kind: "text", text: "AAAA", x: 0, y: 0, width: 44.75,
    height: 48, version: "1", fields: [], canonicalLines: [[0, 2], [2, 4]] }]);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onopen?.(); sockets[0]!.frame(ready); });
  await screen.findByRole("button", { name: "Retry Teams view" });
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
});

it("keeps a competing editor denial read-only with its display name and draft recovery", async () => {
  fixture([note], (path) => path.endsWith("/leases")
    ? Response.json({ code: "lease_conflict", ownerDisplayName: "Avery" }, { status: 409 }) : undefined);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  await screen.findByText("Avery is editing this object.");
  expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("readOnly", true);
  expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Retry editing" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
});

it("keeps lost draft recovery outside the camera world when the object is still present", async () => {
  fixture([{ ...note, x: 9000, y: 9000 }], (path) => path.endsWith("/leases")
    ? Response.json({ code: "lease_conflict", ownerDisplayName: "Avery" }, { status: 409 }) : undefined, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" }));
  await screen.findByText("Avery is editing this object.");
  const discard = screen.getByRole("button", { name: "Discard" });
  expect(discard.closest(".board-draft-recovery")).not.toBeNull();
  expect(discard.closest(".teams-snapshot-world")).toBeNull();
  expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("readOnly", true);
  fireEvent.click(discard);
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
});

it.each(["receipt", "acquire", "command", "release"] as const)(
  "purges the current protected draft immediately on authentication denial from %s",
  async (boundary) => {
    fixture([note], (path, init) => {
      if (path.endsWith("/leases")) {
        const action = JSON.parse(String(init?.body)).action;
        return action === boundary ? new Response(null, { status: 401 }) : Response.json(leaseGrant);
      }
      if (path.endsWith("/commands")) return new Response(null, { status: boundary === "command" ? 401 : 503 });
      if (path.includes("/receipts/")) return new Response(null, { status: 401 });
    });
    await openPanel();
    selectNote();
    fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
    if (boundary !== "acquire") {
      const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
      await waitFor(() => expect(draft.readOnly).toBe(false));
      fireEvent.change(draft, { target: { value: note.text + " protected draft suffix" } });
      fireEvent.click(screen.getByRole("button", { name: boundary === "release" ? "Discard" : "Save text" }));
    }
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull());
    expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry edit" })).toBeNull();
  },
);

it("honors terminal policy close from the last socket after its error aborted the snapshot", async () => {
  let denySnapshot: ((reply: Response) => void) | undefined;
  let signal: AbortSignal | null | undefined;
  let reads = 0;
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/snapshot") && ++reads === 2) {
      signal = init?.signal;
      return new Promise<Response>((resolve) => { denySnapshot = resolve; });
    }
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(draft.readOnly).toBe(false));
  fireEvent.change(draft, { target: { value: note.text + " protected draft suffix" } });
  const old = sockets[0]!;
  act(() => old.frame({ type: "resync.required", reason: "gap", eventCursor: "1" }));
  await waitFor(() => expect(denySnapshot).toBeDefined());
  act(() => old.onerror?.());
  expect(signal?.aborted).toBe(true);
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
  act(() => old.onclose?.({ code: 4403, reason: "membership_revoked" }));
  await act(async () => { denySnapshot!(new Response(null, { status: 401 })); });
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
});

it("admits only the original Teams intent across unknown outcome and a second action", async () => {
  const sent: Record<string, unknown>[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: sent.length === 1 ? 503 : 409 });
    }
    if (path.includes("/receipts/")) return new Response(null, { status: 503 });
  });
  await openPanel();
  const control = selectNote();
  fireEvent.keyDown(control, { key: "ArrowRight" });
  await screen.findByText("Move outcome unknown");
  fireEvent.keyDown(control, { key: "ArrowDown" });
  expect(sent).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Retry move" }));
  await screen.findByText("Move rejected. Refreshing the board.");
  expect(sent).toEqual([sent[0], sent[0]]);
  fireEvent.keyDown(selectNote(), { key: "ArrowDown" });
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]!.operationId).not.toEqual(sent[0]!.operationId);
  expect(sent[2]!.action).not.toEqual(sent[0]!.action);
});

it("suspends protected draft access throughout replacement admission and restores it only on the current cut", async () => {
  fixture([note], (path) => path.endsWith("/leases") ? Response.json(leaseGrant) : undefined);
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(draft.readOnly).toBe(false));
  fireEvent.change(draft, { target: { value: note.text + " private suffix" } });
  const old = sockets[0]!;
  act(() => old.onclose?.({ code: 1013, reason: "backpressure_resync" }));
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => old.onclose?.({ code: 4401, reason: "session_invalid" }));
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
  act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({ ...ready, connectionId: "connection-two" }); });
  const restored = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(restored.readOnly).toBe(true);
  expect(restored.value).toBe(note.text + " private suffix");
  expect(screen.getByRole("button", { name: "Copy draft" })).toHaveProperty("disabled", false);
});

it("purges the held text mutation when renewal loses authentication and ignores its late success", async () => {
  let finish: ((response: Response) => void) | undefined;
  let sent: Record<string, unknown> | undefined;
  let signal: AbortSignal | null | undefined;
  const fetch = fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return JSON.parse(String(init?.body)).action === "acquire"
      ? Response.json(leaseGrant) : new Response(null, { status: 401 });
    if (path.endsWith("/commands")) {
      sent = JSON.parse(String(init?.body));
      signal = init?.signal;
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  selectNote();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit text" })); });
  fireEvent.change(screen.getByRole("textbox", { name: "Text draft" }), { target: { value: note.text + " private suffix" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save text" })); });
  expect(sent).toBeDefined();
  for (const elapsed of [2_000, 4_000, 4_000]) {
    await act(async () => {
      vi.advanceTimersByTime(elapsed);
      socket.frame({ type: "session.pong" });
    });
  }
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    finish!(Response.json({ status: "committed", affectedIds: [objectId],
      eventCursor: "1", operationId: sent!.operationId }));
  });
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy draft" })).toBeNull();
  expect(screen.queryByText("Edit committed")).toBeNull();
  expect(fetch.mock.calls.some(([path]) => path.includes("/receipts/"))).toBe(false);
});

it("reload requests a separate grant and drops the old draft and late command callbacks", async () => {
  let finishOld: ((reply: Response) => void) | undefined;
  let oldSignal: AbortSignal | null | undefined;
  const original = fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/commands")) {
      oldSignal = init?.signal;
      return new Promise<Response>((resolve) => { finishOld = resolve; });
    }
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const edit = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(edit.readOnly).toBe(false));
  fireEvent.change(edit, { target: { value: note.text + " old-page private text" } });
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  await waitFor(() => expect(finishOld).toBeDefined());
  const old = sockets[0]!;
  cleanup();
  expect(oldSignal?.aborted).toBe(true);
  const next = fixture([note], (path) => path.endsWith("/tabs")
    ? Response.json({ tabId: objectId, proof: "new-page-continuity" }, { status: 201 }) : undefined);
  await waitFor(() => expect(sockets).toHaveLength(2));
  const socket = sockets[1]!;
  act(() => { socket.onopen?.(); socket.frame({ ...ready, connectionId: "fresh-page", commandProof: "fresh-page-command" }); });
  await screen.findByRole("heading", { name: "Canonical board" });
  await act(async () => {
    old.onclose?.({ code: 4401 });
    finishOld!(new Response(null, { status: 401 }));
  });
  expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry edit" })).toBeNull();
  expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "subscribe", tabProof: "new-page-continuity" }));
  expect(original.mock.calls.filter(([path]) => path.endsWith("/commands"))).toHaveLength(1);
  expect(next.mock.calls.some(([path]) => path.includes("/receipts/") || path.endsWith("/commands"))).toBe(false);
});

it("creates a sticky from the original palette and settles a lost reply by exact status before retry", async () => {
  const requests: Record<string, unknown>[] = [];
  const statuses: string[] = [];
  let cut = "0";
  let releaseCut!: () => void;
  const heldCut = new Promise<void>((resolve) => { releaseCut = resolve; });
  const target = () => (requests[0]?.action as { id: string }).id;
  const committed = () => ({ status: "committed", operationId: requests[0]?.operationId, eventCursor: "1",
    affectedIds: [target()], committedRevisions: [{ id: target(), revision: "1" }], historyActionId: head });
  fixture([], async (path, init) => {
    if (path.endsWith("/commands")) {
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) throw new Error("test response lost before commit");
      cut = "1";
      return Response.json(committed());
    }
    if (path.includes("/receipts/")) {
      const operationId = path.split("/").at(-1)!;
      statuses.push(operationId);
      return Response.json({ state: "not-recorded", operationId, eventCursor: cut });
    }
    if (!path.endsWith("/snapshot")) {
      return Response.json({ tabId, proof: "continuity-fixture" }, { status: 201 });
    }
    if (cut === "1") await heldCut;
    return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: { boardId, teamId,
      title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: cut, eventCursor: cut, objects: cut === "0" ? [] : [{ ...note, id: target(), fields: note.fields.map((field) => ({ ...field, id: target() })), text: "New sticky" }],
      deleted: [], connectors: [] });
  }, [], true);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onopen?.(); sockets[0]!.frame(ready); });
  await screen.findByRole("heading", { name: "Canonical board" });
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 299, clientY: 199 });
  fireEvent.change(screen.getByRole("textbox", { name: "Sticky text" }), { target: { value: "New sticky" } });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky text" }), { key: "Escape" });
  const retry = await screen.findByRole("button", { name: "Retry create sticky" });
  fireEvent.click(retry);
  await waitFor(() => expect(statuses).toHaveLength(2));
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({ action: { kind: "create-sticky", text: "New sticky", colour: "yellow" }, preconditions: [] });
  expect(requests[1]).toEqual(requests[0]);
  expect(statuses).toEqual([requests[0]?.operationId, requests[0]?.operationId]);
  expect(screen.queryByText("Saved")).toBeNull();
  releaseCut();
  await screen.findByText("Saved");
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  expect(screen.getAllByText("Created sticky")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("textbox", { name: "Sticky text" })).toBeNull();
  expect(screen.getByRole("button", { name: "Select sticky New sticky" })).toBeTruthy();
});

it("applies contextual sticky colour only after an exact receipt and current canonical readback", async () => {
  const originals: Record<string, unknown>[] = [];
  let cut = "0";
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const sticky = { ...note, fields: [...note.fields, { ...position, field: "colour" }] };
  fixture([sticky], (path, init) => {
    if (path.endsWith("/commands")) {
      const command = JSON.parse(String(init?.body));
      originals.push(command);
      cut = "1";
      return Response.json({ status: "committed", operationId: command.operationId, eventCursor: "1",
        affectedIds: [objectId], committedRevisions: [{ id: objectId, revision: "3" }], historyActionId: head });
    }
    if (path.endsWith("/snapshot") && cut === "1") return held.then(() => Response.json({
      contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: { boardId, teamId, title: "Canonical board",
        lifecycle: "live", lifecycleRevision: "4" }, eventCursor: "1", snapshotRevision: "1",
      objects: [{ ...sticky, version: "3", colour: "pink" }], deleted: [], connectors: [],
    }));
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Pink" }));
  await waitFor(() => expect(originals).toHaveLength(1));
  expect(originals[0]).toMatchObject({ action: { kind: "set-sticky-colour", id: objectId, colour: "pink" }, preconditions: [{ ...position, field: "colour" }] });
  expect(screen.getByRole("button", { name: "Select sticky Current note" }).parentElement?.className).toContain("sticky-blue");
  expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Saving…");
  expect(screen.queryByText("Saved")).toBeNull();
  release();
  await screen.findByText("Saved");
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  expect(screen.getAllByText("Changed sticky colour")).toHaveLength(1);
  expect(screen.getByRole("dialog", { name: "History · this tab" }).textContent).not.toContain("Current note");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.getByRole("button", { name: "Select sticky Current note" }).parentElement?.className).toContain("sticky-pink");
  act(() => sockets[0]!.frame({ type: "authority.invalidated", reason: "session" }));
  expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  expect(screen.queryByText("Changed sticky colour")).toBeNull();
});

it("keeps a definitively rejected new sticky editable without classifying a pending receipt", async () => {
  let sent = 0;
  let lookedUp = 0;
  fixture([], (path) => {
    if (path.endsWith("/commands")) { sent++; return Response.json({ code: "invalid_mutation" }, { status: 422 }); }
    if (path.includes("/receipts/")) { lookedUp++; return new Response(null, { status: 422 }); }
  }, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 299, clientY: 199 });
  const input = screen.getByRole("textbox", { name: "Sticky text" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "Reworkable local sticky" } });
  await act(async () => fireEvent.keyDown(input, { key: "Escape" }));
  expect(sent).toBe(1);
  expect(lookedUp).toBe(0);
  expect(input.readOnly).toBe(false);
  expect(input.value).toBe("Reworkable local sticky");
  expect(screen.queryByRole("button", { name: "Retry create sticky" })).toBeNull();
});

it("sends one connector from the original board with displayed endpoint heads and current proof", async () => {
  const peerId = "00000000-0000-4000-8000-000000000077";
  const peer = { ...note, id: peerId, x: 400, text: "Peer note",
    fields: note.fields.map((field) => ({ ...field, id: peerId })) };
  const commands: Record<string, unknown>[] = [];
  fixture([note, peer], (path, init) => {
    if (!path.endsWith("/commands")) return;
    commands.push(JSON.parse(String(init?.body)));
    return Response.json({}, { status: 409 });
  }, [], true);
  await openPanel();
  fireEvent.mouseEnter(screen.getByRole("button", { name: "Select sticky Current note" }));
  fireEvent.click(screen.getByRole("button", { name: "Start connection from sticky Current note, right" }));
  const target = screen.getByRole("button", { name: "Select sticky Peer note" });
  fireEvent.mouseEnter(target);
  expect(screen.getByTestId("connector-preview")).toBeTruthy();
  expect(commands).toHaveLength(0);
  fireEvent.click(target);
  fireEvent.click(target);
  await waitFor(() => expect(commands).toHaveLength(1));
  expect(commands[0]).toMatchObject({
    boardId, tabProof: ready.commandProof, expectedBoardRevision: "4",
    operationId: expect.any(String),
    action: { kind: "create-connector", connector: {
      start: { kind: "attached", objectId, anchor: { x: 1, y: 0.5 } },
      end: { kind: "attached", objectId: peerId, anchor: { x: 0, y: 0.5 } },
    } },
    preconditions: expect.arrayContaining([position, size,
      { ...position, id: peerId }, { ...size, id: peerId }]),
  });
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  expect(screen.queryByText("Connector committed")).toBeNull();
});

it("finishes a changed in-place edit with Escape outside IME and fences a second finish", async () => {
  const commands: Record<string, unknown>[] = [];
  let finish!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { finish = resolve; });
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (!path.endsWith("/commands")) return;
    commands.push(JSON.parse(String(init?.body)));
    return held;
  }, [], true);
  await openPanel();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  expect(input.closest(".teams-original-draft")?.classList.contains("sticky-blue")).toBe(true);
  fireEvent.change(input, { target: { value: "Finished in place" } });
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  expect(commands).toHaveLength(0);
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ tabProof: ready.commandProof, preconditions: [textHead], leases: [lease],
    action: { kind: "replace-text", id: objectId, text: "Finished in place" } });
  await act(async () => finish(Response.json({}, { status: 409 })));
});

it("autosaves a valid original-board sticky draft after 500 ms without submitting a form", async () => {
  const writes: unknown[] = [];
  fixture([], (path, init) => {
    if (!path.endsWith("/commands")) return;
    writes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 422 });
  }, [], true);
  await openPanel();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 250, clientY: 200 });
  fireEvent.change(screen.getByRole("textbox", { name: "Sticky text" }), { target: { value: "Create by inactivity" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(499); });
  expect(writes).toHaveLength(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(writes).toEqual([expect.objectContaining({ action: expect.objectContaining({ kind: "create-sticky", text: "Create by inactivity" }), preconditions: [] })]);
  expect(screen.queryByRole("button", { name: "Create sticky" })).toBeNull();
});

it("flushes a leased original-board edit on blur and does not save composing text", async () => {
  const writes: { action: unknown }[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (!path.endsWith("/commands")) return;
    writes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 422 });
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "入力" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(writes).toHaveLength(0);
  fireEvent.compositionEnd(input);
  await act(async () => { fireEvent.blur(input); });
  expect(writes.map(({ action }) => action)).toEqual([{ kind: "replace-text", id: objectId, text: "入力" }]);
  expect(screen.queryByRole("button", { name: "Save text" })).toBeNull();
});

it("keeps newer original-board text across a held acknowledgement and flushes it with only the committed text head", async () => {
  const writes: Array<{ operationId: string; action: { text: string }; preconditions: Array<{ head: string }> }> = [];
  const firstHead = "00000000-0000-4000-8000-000000000061";
  let acknowledge!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { acknowledge = resolve; });
  let cut = "0";
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return writes.length === 1 ? held : new Promise<Response>(() => {});
    }
    if (path.endsWith("/snapshot") && cut === "1") {
      return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: {
        boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4",
      }, snapshotRevision: cut, eventCursor: cut, objects: [{ ...note, text: "First draft", version: "3",
        fields: note.fields.map((field) => field.field === "text" ? { ...field, head: firstHead, revision: "3" } : field),
      }], connectors: [], deleted: [] });
    }
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.change(input, { target: { value: "First draft" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(writes).toHaveLength(1);
  expect(writes[0]!.action.text).toBe("First draft");
  expect(input.readOnly).toBe(false);
  expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Saving…");
  fireEvent.change(input, { target: { value: "A newer multiline draft\nnext line" } });
  fireEvent.keyDown(input, { key: "Escape" });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(writes).toHaveLength(1);
  expect(input.value).toBe("A newer multiline draft\nnext line");
  expect(screen.queryByText("Saved")).toBeNull();
  cut = "1";
  await act(async () => acknowledge(Response.json({ status: "committed", operationId: writes[0]!.operationId,
    eventCursor: cut, affectedIds: [objectId], historyActionId: firstHead })));
  expect(writes).toHaveLength(2);
  expect(writes[1]!.operationId).not.toBe(writes[0]!.operationId);
  expect(writes[1]!.action.text).toBe("A newer multiline draft\nnext line");
  expect(writes[1]!.preconditions).toEqual([expect.objectContaining({ head: firstHead, revision: "3", field: "text" })]);
  expect(input.value).toBe("A newer multiline draft\nnext line");
  expect(screen.queryByText("Saved")).toBeNull();
});

it("discards an empty uncommitted text placement on Escape but keeps an invalid sticky for intentional discard", async () => {
  const fetch = fixture([], undefined, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const text = screen.getByRole("textbox", { name: "New text" });
  expect(document.activeElement).toBe(text);
  fireEvent.keyDown(text, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "New text" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const sticky = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sticky text" });
  fireEvent.change(sticky, { target: { value: " " } });
  fireEvent.keyDown(sticky, { key: "Escape" });
  expect(sticky.value).toBe(" ");
  expect(screen.getByText("Text is invalid. Edit or discard this draft.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
  expect(screen.queryByRole("textbox", { name: "Sticky text" })).toBeNull();
  expect(fetch.mock.calls.some(([path]) => /\/(stickies|commands)$/.test(path))).toBe(false);
});

it("opens a full-screen narrow sticky editor with optional Done and intentional Discard", async () => {
  vi.stubGlobal("innerWidth", 390);
  const writes: unknown[] = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (!path.endsWith("/commands")) return;
    writes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 422 });
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const dialog = await screen.findByRole("dialog", { name: "Mobile sticky editor" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(dialog.contains(input)).toBe(true);
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: "Narrow draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
  expect(writes).toEqual([expect.objectContaining({ action: expect.objectContaining({ text: "Narrow draft" }) })]);
});

it("does not generate another creation ID for an unchanged definitively rejected text draft", async () => {
  const writes: unknown[] = [];
  fixture([], (path, init) => {
    if (!path.endsWith("/commands")) return;
    writes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 422 });
  }, [], true);
  await openPanel();
  await import("../../../src/web/text-layout-v1-entry.js").then(({ loadTextLayoutV1 }) => loadTextLayoutV1());
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New text" });
  fireEvent.change(input, { target: { value: "Rejected by server" } });
  fireEvent.keyDown(input, { key: "Escape" });
  await screen.findByText("Not saved. Edit this draft and try again.");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)); });
  expect(writes).toHaveLength(1);
  expect(input.value).toBe("Rejected by server");
  expect(input.readOnly).toBe(false);
  fireEvent.change(screen.getByRole("textbox", { name: "New text" }), { target: { value: "A newer draft" } });
  await waitFor(() => expect(writes).toHaveLength(2));
});

it("finishes an unchanged opening editor without refocusing when its delayed lease arrives", async () => {
  const actions: string[] = [];
  let acquire!: (response: Response) => void;
  fixture([note], (path, init) => {
    if (!path.endsWith("/leases")) return;
    const { action } = JSON.parse(String(init?.body));
    actions.push(action);
    if (action === "acquire") return new Promise<Response>((resolve) => { acquire = resolve; });
    return new Response(null, { status: 204 });
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(input.readOnly).toBe(false);
  fireEvent.keyDown(input, { key: "Escape" });
  await act(async () => { acquire(Response.json(leaseGrant)); });
  expect(actions).toEqual(["acquire", "release"]);
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
});

it("releases a late acquisition after intentional discard without restoring discarded text", async () => {
  const actions: string[] = [];
  let acquire!: (response: Response) => void;
  fixture([note], (path, init) => {
    if (!path.endsWith("/leases")) return;
    const { action } = JSON.parse(String(init?.body));
    actions.push(action);
    if (action === "acquire") return new Promise<Response>((resolve) => { acquire = resolve; });
    return new Response(null, { status: 204 });
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.keyDown(screen.getByRole("button", { name: "Select sticky Current note" }), { key: "N" });
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(input.value).toBe("N");
  fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
  await act(async () => { acquire(Response.json(leaseGrant)); });
  expect(actions).toEqual(["acquire", "release"]);
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
});

it("continues newer text from a pending sticky creation through the committed sticky's own lease", async () => {
  const creations: string[] = [];
  const later: Array<{ action: { text: string }; preconditions: Array<{ head: string }> }> = [];
  let settle!: (response: Response) => void;
  let cut = "0";
  let original!: { operationId: string; action: { id: string; text: string } };
  const created = () => ({ ...note, id: original.action.id, text: "First sticky", version: "1",
    fields: note.fields.map((field) => ({ ...field, id: original.action.id, head })) });
  fixture([], (path, init) => {
    if (path.endsWith("/snapshot") && cut === "1") {
      return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: {
        boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4",
      }, snapshotRevision: cut, eventCursor: cut, objects: [created()], connectors: [], deleted: [] });
    }
    if (path.endsWith("/leases")) return Response.json({ ...leaseGrant, objectId: original.action.id });
    if (path.endsWith("/commands")) {
      const command = JSON.parse(String(init?.body));
      if (command.action.kind === "create-sticky") {
        original = command;
        creations.push(command.action.text);
        return new Promise<Response>((resolve) => { settle = resolve; });
      }
      later.push(command);
      return new Promise<Response>(() => {});
    }
  }, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const local = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sticky text" });
  fireEvent.change(local, { target: { value: "First sticky" } });
  fireEvent.keyDown(local, { key: "Escape" });
  expect(creations).toEqual(["First sticky"]);
  expect(local.readOnly).toBe(false);
  fireEvent.change(local, { target: { value: "Newer typing" } });
  cut = "1";
  await act(async () => { settle(Response.json({ status: "committed", operationId: original.operationId, eventCursor: "1", historyActionId: head, affectedIds: [original.action.id], committedRevisions: [{ id: original.action.id, revision: "1" }] })); });
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(editor.value).toBe("Newer typing");
  await waitFor(() => expect(later).toHaveLength(1));
  expect(later[0]!.action).toMatchObject({ kind: "replace-text", id: original.action.id, text: "Newer typing" });
  expect(later[0]!.preconditions).toEqual(created().fields.filter(({ field }) => field === "text"));
  expect(creations).toEqual(["First sticky"]);
});

it("sizes a newly placed standalone editor to its own content without sticky padding", async () => {
  fixture([], undefined, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const text = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "New text" });
  expect(text.getAttribute("data-draft-kind")).toBe("text");
  expect(text.style.height).toBe("24px");
  Object.defineProperty(text, "scrollHeight", { get: () => text.value.split("\n").length * 24 });
  fireEvent.change(text, { target: { value: "One\nTwo\nThree" } });
  expect(text.style.height).toBe("72px");
  expect(text.style.padding).toBe("0px");
  fireEvent.change(text, { target: { value: "AAAA" } });
  expect(text.style.height).toBe("24px");
});


it.each(["composing", "pending", "unknown"] as const)("separates discard from a %s autosave across peer delete and restore", async (phase) => {
  const writes: Array<{ operationId: string; action: unknown }> = [];
  const receipts: string[] = [];
  let restored = false;
  let reply!: (response: Response) => void;
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.includes("/receipts/")) {
      receipts.push(path.split("/").at(-1)!);
      return new Response(null, { status: 503 });
    }
    if (restored && path.endsWith("/snapshot")) return Response.json({
      contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: "2", eventCursor: "2", connectors: [], deleted: [],
      objects: [{ ...note, version: "4", fields: [position, size, { ...textHead, revision: "4" }] }],
    });
    if (!path.endsWith("/commands")) return;
    writes.push(JSON.parse(String(init?.body)));
    return new Promise<Response>((resolve) => { reply = resolve; });
  }, [], true);
  await openPanel();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(draft.readOnly).toBe(false));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  if (phase === "composing") fireEvent.compositionStart(draft);
  fireEvent.change(draft, { target: { value: "Private text" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(writes).toHaveLength(phase === "composing" ? 0 : 1);
  await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
    contract: "teams-v1", boardId, eventCursor: "1", upserts: [],
    deletions: [{ id: objectId, boardId, kind: "sticky", revision: "3" }],
  } }));
  expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("readOnly", true);
  restored = true;
  await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
    contract: "teams-v1", boardId, eventCursor: "2", deletions: [],
    upserts: [{ ...note, version: "4", fields: [position, size, { ...textHead, revision: "4" }] }],
  } }));
  expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("value", "Private text");
  expect(screen.getByRole("textbox", { name: "Text draft" })).toHaveProperty("readOnly", true);
  const discard = screen.getByRole<HTMLButtonElement>("button", { name: "Discard" });
  expect(discard.disabled).toBe(phase !== "composing");
  if (phase === "unknown") {
    await act(async () => reply(new Response(null, { status: 503 })));
    expect(receipts).toEqual([writes[0]!.operationId]);
    expect(document.querySelector(".teams-save-controls output")?.getAttribute("title")).toBe("Awaiting confirmation");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Discard" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
    expect(writes).toHaveLength(1);
    return;
  }
  if (phase === "pending") await act(async () => reply(new Response(null, { status: 409 })));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Discard" }).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(writes).toHaveLength(phase === "composing" ? 0 : 1);
});

function tapStickyObjectTwice(target: HTMLElement) {
  for (const [type, stamp] of [["pointerdown", 1000], ["pointerup", 1015],
    ["pointerdown", 1100], ["pointerup", 1115]] as const) {
    const event = Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: 20, clientY: 30 }),
      { pointerId: 1, pointerType: "touch", isPrimary: true });
    Object.defineProperty(event, "timeStamp", { value: stamp });
    fireEvent(target, event);
  }
}

const stickyAdmissionCases = (["double tap", "context Edit text"] as const).flatMap((entry) =>
  (["move", "text conflict", "revocation", "replacement"] as const).map((cut) => ({ entry, cut })),
);

it.each(stickyAdmissionCases)(
  "sticky admission timing: $entry with a delayed lease and $cut",
  async ({ entry, cut }) => {
    vi.stubGlobal("innerWidth", 390);
    let resolveAcquire!: (response: Response) => void;
    const fetch = fixture([note], (path, init) => {
      if (!path.endsWith("/leases")) return;
      const { action, objectId: target } = JSON.parse(String(init?.body));
      expect(action).toBe("acquire");
      expect(target).toBe(objectId);
      return new Promise<Response>((resolve) => { resolveAcquire = resolve; });
    }, [], true);
    await openPanel();
    const target = screen.getByRole("button", { name: "Select sticky Current note" });
    if (entry === "context Edit text") {
      fireEvent.contextMenu(target);
      expect(screen.getByRole("dialog", { name: "Note actions" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" }));
      expect(screen.queryByRole("dialog", { name: "Note actions" })).toBeNull();
    } else {
      tapStickyObjectTwice(target);
    }
    const dialog = await screen.findByRole("dialog", { name: "Mobile sticky editor" });
    const input = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    expect(input.readOnly).toBe(false);
    expect(input.value).toBe(note.text);
    expect(document.activeElement).toBe(input);
    if (cut === "move" || cut === "text conflict") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      fireEvent.change(input, { target: { value: "Private before lease" } });
    }
    expect(resolveAcquire).toBeTypeOf("function");
    if (cut === "revocation") {
      await act(async () => sockets[0]!.frame({ type: "authority.invalidated", reason: "session" }));
    } else if (cut === "replacement") {
      act(() => sockets[0]!.onclose?.({ code: 1006 }));
      expect(screen.queryByRole("dialog", { name: "Mobile sticky editor" })).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Reconnect board" }));
      await waitFor(() => expect(sockets).toHaveLength(2));
      act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({
        ...ready, connectionId: "connection-two", writerEpoch: "2",
      }); });
      await screen.findByRole("button", { name: "Select sticky Current note" });
    } else {
      const changedNote = cut === "move"
        ? { ...note, version: "3", x: 120, fields: [{ ...position, revision: "3" }, size, textHead] }
        : { ...note, version: "3", text: "Peer text", fields: [position, size, { ...textHead, revision: "3" }] };
      await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
        contract: "teams-v1", boardId, eventCursor: "1", upserts: [changedNote], deletions: [],
      } }));
      expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
      expect(input.readOnly).toBe(false);
    }
    await act(async () => resolveAcquire(cut === "text conflict" ? new Response(null, { status: 409 }) : Response.json(leaseGrant)));
    if (cut === "move") {
      expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
      expect(input.readOnly).toBe(false);
      expect(input.value).toBe("Private before lease");
      expect(document.activeElement).toBe(input);
    } else if (cut === "text conflict") {
      const recovery = screen.getByRole("textbox", { name: "Text draft" });
      expect(recovery).toBe(input);
      expect(recovery).toHaveProperty("value", "Private before lease");
      expect(recovery).toHaveProperty("readOnly", true);
      expect(screen.getByText("Editing is unavailable. Try again after the board updates.")).toBeTruthy();
    } else {
      expect(screen.queryByRole("dialog", { name: "Mobile sticky editor" })).toBeNull();
      if (cut === "revocation") expect(screen.queryByTestId("canvas")).toBeNull();
      else expect(screen.getByTestId("canvas")).toBeTruthy();
    }
    if (cut === "move" || cut === "text conflict") {
      await act(async () => vi.advanceTimersByTime(499));
    }
    expect(fetch.mock.calls.filter(([path]) => path.endsWith("/leases"))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([path]) => path.endsWith("/commands"))).toHaveLength(0);
  },
);

it.each([
  { outcome: "installs a valid first snapshot returned at 5500ms", releaseAt: 5_500 },
  { outcome: "reconnects at 6000ms and rejects the retired socket's first snapshot", releaseAt: 6_000 },
])("$outcome after subscription ready", async ({ releaseAt }) => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const cut = Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Held snapshot board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: "0", eventCursor: "0", objects: [note], connectors: [], deleted: [] });
  let snapshotRequests = 0;
  let firstSignal: AbortSignal | null | undefined;
  const fetch = fixture([note], (path, init) => {
    if (!path.endsWith("/snapshot")) return;
    if (++snapshotRequests === 1) {
      firstSignal = init?.signal;
      return held;
    }
  });
  const expectNoWrites = () => expect(fetch.mock.calls.some(([path]) => /\/(commands|leases)$/.test(path))).toBe(false);
  const expectBoardUnavailable = () => {
    expect(screen.queryByRole("heading", { name: "Held snapshot board" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Select sticky Current note" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expectNoWrites();
  };
  try {
    await waitFor(() => expect(sockets).toHaveLength(1));
    vi.useFakeTimers();
    const socket = sockets[0]!;
    await act(async () => { socket.onopen?.(); socket.frame(ready); });
    expect(snapshotRequests).toBe(1);
    expect(firstSignal?.aborted).toBe(false);

    act(() => vi.advanceTimersByTime(2_000));
    expect(socket.send).toHaveBeenLastCalledWith('{"type":"ping"}');
    act(() => socket.frame({ type: "session.pong" }));
    act(() => vi.advanceTimersByTime(3_000));
    expectBoardUnavailable();
    expect(socket.close).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Retry Teams view" })).toBeNull();
    expect(snapshotRequests).toBe(1);

    if (releaseAt === 5_500) {
      act(() => vi.advanceTimersByTime(500));
      await act(async () => { release(cut); });
      expect(screen.getByRole("heading", { name: "Held snapshot board" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Select sticky Current note" })).toBeTruthy();
      act(() => vi.advanceTimersByTime(500));
      expect(socket.send.mock.calls.filter(([frame]) => frame === '{"type":"ping"}')).toHaveLength(2);
      act(() => socket.frame({ type: "session.pong" }));
      expect(socket.close).not.toHaveBeenCalled();
      expect(snapshotRequests).toBe(1);
    } else {
      act(() => vi.advanceTimersByTime(999));
      expectBoardUnavailable();
      expect(firstSignal?.aborted).toBe(false);
      expect(socket.close).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(1));
      expect(firstSignal?.aborted).toBe(true);
      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Retry Teams view" })).toBeTruthy();
      expect(snapshotRequests).toBe(1);

      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" })); });
      expect(sockets).toHaveLength(2);
      const replacement = sockets[1]!;
      await act(async () => {
        replacement.onopen?.();
        replacement.frame({ ...ready, connectionId: "connection-two", commandProof: "replacement-command-fixture" });
      });
      expect(snapshotRequests).toBe(2);
      expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();

      // The old request ignores abort deliberately, exercising the transport generation fence.
      await act(async () => { release(cut); });
      expect(screen.queryByRole("heading", { name: "Held snapshot board" })).toBeNull();
      expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
      expect(replacement.close).not.toHaveBeenCalled();
      expectNoWrites();
      expect(snapshotRequests).toBe(2);
    }
  } finally {
    cleanup();
    await act(async () => { release(cut); });
  }
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["inside blur and Done", "opening blur then grant", "opening blur then connection loss"] as const)(
  "keeps immediate mobile finish fenced through %s", async (boundary) => {
    vi.stubGlobal("innerWidth", 390);
    const draftText = "Immediate mobile draft";
    const committedHead = "00000000-0000-4000-8000-000000000062";
    const writes: Array<{ operationId: string }> = [];
    const leaseActions: string[] = [];
    let grant!: (response: Response) => void;
    const pendingGrant = new Promise<Response>((resolve) => { grant = resolve; });
    let acknowledge!: (response: Response) => void;
    const pendingCommand = new Promise<Response>((resolve) => { acknowledge = resolve; });
    let committed = false;
    fixture([note], (path, init) => {
      if (path.endsWith("/leases")) {
        const { action } = JSON.parse(String(init?.body));
        leaseActions.push(action);
        if (action === "acquire") return boundary === "inside blur and Done" ? Response.json(leaseGrant) : pendingGrant;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/commands")) {
        writes.push(JSON.parse(String(init?.body)));
        return pendingCommand;
      }
      if (path.endsWith("/snapshot") && committed) {
        return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
          board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
          snapshotRevision: "1", eventCursor: "1", connectors: [], deleted: [],
          objects: [{ ...note, text: draftText, version: "3",
            fields: note.fields.map((field) => field.field === "text" ? { ...field, head: committedHead, revision: "3" } : field) }] });
      }
    }, [], true);

    try {
      await openPanel();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await act(async () => { fireEvent.doubleClick(selectNote()); });
      const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
      // jsdom queues selectionchange at zero delay when the editor takes focus.
      // Deliver that event before the controlled input/finish sequence, without advancing debounce time.
      act(() => vi.advanceTimersByTime(0));
      const done = screen.getByRole<HTMLButtonElement>("button", { name: "Done editing" });
      expect(leaseActions).toEqual(["acquire"]);
      expect(input.readOnly).toBe(false);
      expect(done.disabled).toBe(boundary !== "inside blur and Done");
      const inputTime = Date.now();
      fireEvent.input(input, { target: { value: draftText } });
      expect(input.value).toBe(draftText);
      expect(writes).toHaveLength(0);

      if (boundary === "inside blur and Done") {
        fireEvent.blur(input, { relatedTarget: done });
        expect(writes).toHaveLength(0);
        fireEvent.click(done);
      } else {
        fireEvent.click(done);
        expect(writes).toHaveLength(0);
        fireEvent.blur(input, { relatedTarget: null });
        expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
        expect(input.value).toBe(draftText);
        expect(writes).toHaveLength(0);
        if (boundary === "opening blur then connection loss") {
          const original = sockets[0]!;
          act(() => original.onclose?.({ code: 1013, reason: "writer_ownership_lost" }));
          await act(async () => { grant(Response.json(leaseGrant)); });
          expect(writes).toHaveLength(0);
          await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reconnect board" })); });
          expect(sockets).toHaveLength(2);
          await act(async () => {
            sockets[1]!.onopen?.();
            sockets[1]!.frame({ ...ready, connectionId: "connection-two", writerEpoch: "2", commandProof: "replacement-proof" });
          });
          const recovered = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
          expect(recovered.value).toBe(draftText);
          expect(recovered.readOnly).toBe(true);
          expect(screen.getByRole("button", { name: "Copy draft" })).toBeTruthy();
          expect(writes).toHaveLength(0);
          return;
        }
        await act(async () => { grant(Response.json(leaseGrant)); });
        // Dedicated mobile editing finishes only on an intentional action, not viewport blur.
        expect(writes).toHaveLength(0);
        expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
        fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
      }

      expect(Date.now()).toBe(inputTime);
      expect(writes).toEqual([expect.objectContaining({ operationId: expect.any(String), tabProof: ready.commandProof,
        preconditions: [textHead], leases: [lease], action: { kind: "replace-text", id: objectId, text: draftText } })]);
      expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
      expect(input.value).toBe(draftText);
      expect(leaseActions).toEqual(["acquire"]);
      committed = true;
      await act(async () => {
        acknowledge(Response.json({ status: "committed", operationId: writes[0]!.operationId,
          eventCursor: "1", affectedIds: [objectId], historyActionId: committedHead }));
      });
      expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
      expect(screen.getByRole("button", { name: "Select sticky " + draftText })).toBeTruthy();
      expect(leaseActions).toEqual(["acquire", "release"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(writes).toHaveLength(1);
    } finally {
      cleanup();
      await act(async () => {
        grant(new Response(null, { status: 409 }));
        acknowledge(new Response(null, { status: 409 }));
      });
      if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
    }
  },
);

it.each(["unsent", "unknown receipt", "committed"] as const)(
  "fences standalone text Discard with a %s edit", async (state) => {
    const original = { id: objectId, boardId, kind: "text", text: "AAAA", x: 0, y: 0, width: 100, height: 24,
      version: "2", fields: [textHead], canonicalLines: [[0, 4]] };
    const updated = { ...original, text: "BBBB", version: "3", fields: [{ ...textHead, revision: "3" }] };
    const writes: { operationId: string }[] = [];
    const leaseActions: string[] = [];
    let reply!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { reply = resolve; });
    let committed = false;
    fixture([original], (path, init) => {
      if (path.endsWith("/leases")) {
        const { action } = JSON.parse(String(init?.body));
        leaseActions.push(action);
        return action === "acquire" ? Response.json(leaseGrant) : new Response(null, { status: 204 });
      }
      if (path.endsWith("/commands")) {
        writes.push(JSON.parse(String(init?.body)));
        return pending;
      }
      if (path.includes("/receipts/")) return new Response(null, { status: 503 });
      if (path.endsWith("/snapshot") && committed) return Response.json({
        contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: {
          boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4",
        }, snapshotRevision: "1", eventCursor: "1", objects: [updated], connectors: [], deleted: [],
      });
    }, [], true);

    try {
      await openPanel();
      const target = screen.getByRole("button", { name: "Select text object" });
      await act(async () => {
        fireEvent.click(target);
        fireEvent.doubleClick(target);
      });
      const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
      expect(input.readOnly).toBe(false);
      const editor = within(screen.getByRole("region", { name: "Edit board object" }));
      const discard = editor.getByRole<HTMLButtonElement>("button", { name: "Discard" });

      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      fireEvent.input(input, { target: { value: updated.text } });
      await act(async () => { vi.advanceTimersByTime(499); });
      expect(writes).toHaveLength(0);
      if (state === "unsent") {
        fireEvent.blur(input, { relatedTarget: discard });
        await act(async () => { fireEvent.click(discard); });
        await act(async () => { vi.advanceTimersByTime(1); });
        expect(writes).toHaveLength(0);
        expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
        expect(within(screen.getByRole("button", { name: "Select text object" })).getByText(original.text)).toBeTruthy();
        expect(leaseActions).toEqual(["acquire", "release"]);
        return;
      }

      await act(async () => { vi.advanceTimersByTime(1); });
      expect(writes).toEqual([expect.objectContaining({ operationId: expect.any(String), tabProof: ready.commandProof,
        preconditions: [textHead], leases: [lease], action: { kind: "replace-text", id: objectId, text: updated.text } })]);
      expect(discard.disabled).toBe(true);
      fireEvent.click(discard);
      expect(input.value).toBe(updated.text);
      expect(leaseActions).toEqual(["acquire"]);

      if (state === "unknown receipt") {
        await act(async () => { reply(new Response(null, { status: 503 })); });
        expect(screen.getByRole("button", { name: "Retry edit" })).toBeTruthy();
        expect(discard.disabled).toBe(true);
        fireEvent.click(discard);
        expect(input.value).toBe(updated.text);
        expect(leaseActions).toEqual(["acquire"]);
        expect(writes).toHaveLength(1);
        return;
      }

      committed = true;
      vi.useRealTimers();
      await act(async () => { reply(Response.json({ status: "committed", operationId: writes[0]!.operationId,
        eventCursor: "1", affectedIds: [objectId], historyActionId: head })); });
      const saveControls = document.querySelector<HTMLElement>(".teams-save-controls");
      expect(saveControls).not.toBeNull();
      expect(await within(saveControls!).findByText("Saved")).toBeTruthy();
      const afterCommit = screen.getByRole<HTMLButtonElement>("button", { name: "Discard" });
      expect(afterCommit.disabled).toBe(false);
      await act(async () => { fireEvent.click(afterCommit); });
      expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
      expect(within(screen.getByRole("button", { name: "Select text object" })).getByText(updated.text)).toBeTruthy();
      expect(screen.queryByText(original.text)).toBeNull();
      expect(writes).toHaveLength(1);
      expect(leaseActions).toEqual(["acquire", "release"]);
    } finally {
      cleanup();
      await act(async () => { reply(new Response(null, { status: 409 })); });
    }
  },
);


it.each([false, true])("DRAFT-RECOVERY-REFRESH-%s preserves a post-ack readback requested during an older snapshot", async (reconnect) => {
  const writes: Array<{ operationId: string; action: { text: string } }> = [];
  let acknowledge!: (response: Response) => void;
  let olderRead!: (response: Response) => void;
  let readStarted = false;
  let holdNext = false;
  let committed = false;
  let readsAfterAck = 0;
  const committedHead = "00000000-0000-4000-8000-000000000091";
  const replacement = { ...lease, connectionId: "recovery-refresh", token: "recovery-refresh-token" };
  const snapshot = (saved: boolean) => Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: saved ? "1" : "0", eventCursor: saved ? "1" : "0",
    objects: [saved ? { ...note, text: "Recovered text", version: "3", fields: note.fields.map(field =>
      field.field === "text" ? { ...field, revision: "3", head: committedHead } : field) } : note],
    connectors: [], deleted: [] });
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) {
      const body = JSON.parse(String(init?.body));
      if (body.action === "release") return new Response(null, { status: 204 });
      return Response.json({ ...leaseGrant, proof: sockets.length > 1 ? replacement : lease });
    }
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      if (reconnect && writes.length === 1) return Promise.reject(new Error("dropped command"));
      return new Promise<Response>(resolve => { acknowledge = resolve; });
    }
    if (path.includes("/receipts/")) return Response.json({ state: "not-recorded", operationId: writes[0]!.operationId });
    if (path.endsWith("/snapshot")) {
      if (holdNext) {
        holdNext = false;
        readStarted = true;
        return new Promise<Response>(resolve => { olderRead = resolve; });
      }
      if (committed) readsAfterAck++;
      return snapshot(committed);
    }
  }, [], true);
  await openPanel();
  selectNote();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: "Recovered text" } });
  fireEvent.keyDown(input, { key: "Escape" });
  await waitFor(() => expect(writes).toHaveLength(1));
  if (reconnect) {
    await screen.findByRole("button", { name: "Retry edit" });
    act(() => sockets[0]!.onclose?.({ code: 1013, reason: "backpressure_resync" }));
    fireEvent.click(screen.getByRole("button", { name: "Reconnect board" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({ ...ready,
      connectionId: replacement.connectionId, commandProof: "recovery-refresh-proof" }); });
    await screen.findByRole("button", { name: "Retry edit" });
    fireEvent.click(screen.getByRole("button", { name: "Retry edit" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.operationId).toBe(writes[0]!.operationId);
  }
  // A resync starts a genuine pre-commit read; the command reply arrives while it is held.
  holdNext = true;
  act(() => sockets.at(-1)!.frame({ type: "resync.required", reason: "gap", eventCursor: "0" }));
  await waitFor(() => expect(readStarted).toBe(true));
  committed = true;
  await act(async () => acknowledge(Response.json({ status: "committed", operationId: writes.at(-1)!.operationId,
    eventCursor: "1", affectedIds: [objectId], historyActionId: committedHead })));
  expect(document.querySelector(".teams-save-controls output")?.textContent).not.toBe("Saved");
  await act(async () => olderRead(snapshot(false)));
  await waitFor(() => expect(readsAfterAck, "acknowledgement must schedule a later canonical read, not vanish into the older read").toBe(1));
  await waitFor(() => expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Saved"));
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(writes).toHaveLength(reconnect ? 2 : 1);
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  const history = await screen.findByRole("dialog", { name: "History · this tab" });
  expect(within(history).getByText("Edited object text")).toBeTruthy();
  expect(within(history).getByText("Saved")).toBeTruthy();
});

it("DRAFT-ACTION-ANCHOR keeps existing inline Discard viewport-anchored without changing mobile actions", async () => {
  const css = await readFile("src/web/style.css", "utf8");
  const style = document.createElement("style");
  // Only install the dedicated rule; jsdom cannot model layout, but does resolve declarations.
  style.textContent = css.match(/\.teams-original-draft\[data-existing-draft\] \.board-inline-draft > button\s*\{[^}]*\}/)?.[0] ?? "";
  document.head.append(style);
  try {
    fixture([note], path => path.endsWith("/leases") ? Response.json(leaseGrant) : undefined, [], true);
    await openPanel();
    selectNote();
    fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    await waitFor(() => expect(input.readOnly).toBe(false));
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "long draft\n".repeat(600) } });
    const discard = screen.getByRole("button", { name: "Discard" });
    expect(discard.closest("[data-existing-draft]")).not.toBeNull();
    const computed = getComputedStyle(discard);
    expect(computed.position, "normal-flow actions are clipped at intermediate scroll positions").toBe("sticky");
    expect(computed.bottom).toBe("0px");
    expect(computed.zIndex).toBe("1");
    // The same controls outside an existing canvas frame retain their old layout.
    const frame = discard.closest("[data-existing-draft]")!;
    frame.removeAttribute("data-existing-draft");
    expect(getComputedStyle(discard).position).not.toBe("sticky");
    frame.setAttribute("data-existing-draft", "true");
    expect(getComputedStyle(discard).position).toBe("sticky");
    fireEvent.click(discard);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull());
  } finally { style.remove(); }
});


it.each(["double-click", "double-tap", "menu"] as const)("UAT45 dedicated editor does not finish on viewport focus loss: %s", async (entry) => {
  vi.stubGlobal("innerWidth", 390);
  const visual = Object.assign(new EventTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0 });
  vi.stubGlobal("visualViewport", visual);
  let grant!: (response: Response) => void;
  const fetch = fixture([note], (path, init) => {
    if (!path.endsWith("/leases")) return;
    if (JSON.parse(String(init?.body)).action === "release") return new Response(null, { status: 204 });
    return new Promise<Response>((resolve) => { grant = resolve; });
  }, [], true);
  await openPanel();
  const target = screen.getByRole("button", { name: "Select sticky Current note" });
  if (entry === "menu") { fireEvent.contextMenu(target); fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" })); }
  else if (entry === "double-click") fireEvent.doubleClick(target);
  else tapStickyObjectTwice(target);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(document.activeElement).toBe(input);
  act(() => { visual.height = 330; visual.dispatchEvent(new Event("resize")); input.blur(); });
  // A keyboard/viewport focus transition must not be interpreted as deliberate Done.
  await act(async () => grant(Response.json(leaseGrant)));
  expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
  expect(input.readOnly).toBe(false);
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "Private retained" } });
  expect(fetch.mock.calls.filter(([path]) => path.endsWith("/commands"))).toHaveLength(0);
  act(() => { visual.height = 844; visual.dispatchEvent(new Event("resize")); });
  expect(screen.getByRole("textbox", { name: "Text draft" })).toBe(input);
  fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mobile sticky editor" })).toBeNull());
});

it("UAT45 mobile editing has one neutral status in the actions row and no global pill", async () => {
  vi.stubGlobal("innerWidth", 320);
  fixture([note], (path) => path.endsWith("/leases") ? Response.json(leaseGrant) : undefined, [], true);
  await openPanel();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const dialog = screen.getByRole("dialog", { name: "Mobile sticky editor" });
  await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Done editing" }).disabled).toBe(false));
  expect(dialog.querySelector(".mobile-sticky-actions output")).not.toBeNull();
  expect(dialog.querySelector(".board-editing-chip")).toBeNull();
  expect(document.querySelector(".teams-save-controls")).toBeNull();
  expect(dialog.querySelector(".mobile-editor-error")).toBeNull();
});


it.each([422, 503, "network"] as const)("UAT45 mobile failure stays actionable and retains text: %s", async (failure) => {
  vi.stubGlobal("innerWidth", 390);
  fixture([note], (path) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.includes("/receipts/")) return new Response(null, { status: 503 });
    if (path.endsWith("/commands")) {
      if (failure === "network") return Promise.reject(new TypeError("fixture network"));
      return new Response(null, { status: failure });
    }
  }, [], true);
  await openPanel();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Done editing" }).disabled).toBe(false));
  fireEvent.change(input, { target: { value: "Failure retained private draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
  await waitFor(() => expect(document.querySelector(".mobile-editor-error")).not.toBeNull());
  const dialog = screen.getByRole("dialog", { name: "Mobile sticky editor" });
  expect(within(dialog).getByRole("textbox", { name: "Text draft" })).toBe(input);
  expect(input.value).toBe("Failure retained private draft");
  expect(within(dialog).queryByText("Saved")).toBeNull();
  expect(dialog.querySelector(".mobile-editor-error")?.textContent).toMatch(/rejected|unknown|not saved/i);
  expect(within(dialog).getByRole("button", { name: "Discard draft" })).toBeTruthy();
  expect(document.querySelector(".teams-save-controls")).toBeNull();
});


it.each(["desktop textarea", "desktop discard", "mobile textarea", "mobile done", "mobile discard"] as const)(
  "transport native-control Escape preserves completion from %s", async (entry) => {
    vi.stubGlobal("innerWidth", entry.startsWith("mobile") ? 390 : 1280);
    const actions: string[] = [];
    const fetch = fixture([note], (path, init) => {
      if (!path.endsWith("/leases")) return;
      const { action } = JSON.parse(String(init?.body));
      actions.push(action);
      return action === "acquire" ? Response.json(leaseGrant) : new Response(null, { status: 204 });
    }, [], true);
    await openPanel();
    fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    await waitFor(() => expect(input.readOnly).toBe(false));
    let control: HTMLElement = input;
    if (entry.endsWith("done")) control = screen.getByRole("button", { name: "Done editing" });
    else if (entry.endsWith("discard")) control = screen.getByRole("button", { name: entry.startsWith("mobile") ? "Discard draft" : "Discard" });
    control.focus();
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull());
    expect(actions).toEqual(["acquire", "release"]);
    expect(fetch.mock.calls.filter(([path]) => path.endsWith("/commands"))).toHaveLength(0);
  },
);

it("transport native mobile status preserves the single left-of-actions output", async () => {
  vi.stubGlobal("innerWidth", 390);
  fixture([note], path => path.endsWith("/leases") ? Response.json(leaseGrant) : undefined, [], true);
  await openPanel();
  fireEvent.doubleClick(screen.getByRole("button", { name: "Select sticky Current note" }));
  const dialog = screen.getByRole("dialog", { name: "Mobile sticky editor" });
  await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Done editing" }).disabled).toBe(false));
  const status = within(dialog).getByRole("status");
  expect(status.tagName).toBe("OUTPUT");
  expect(status.className).toBe("mobile-save-status");
  expect(status.nextElementSibling).toBe(within(dialog).getByRole("button", { name: "Discard draft" }));
  expect(status.nextElementSibling?.nextElementSibling).toBe(within(dialog).getByRole("button", { name: "Done editing" }));
  expect(document.querySelector(".teams-save-controls")).toBeNull();
});

it("joins a held snapshot and early contiguous events in one publication without another fetch", async () => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const fetch = fixture([], (path) => path.endsWith("/snapshot") ? held : undefined);
  await waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  const observed: string[] = [];
  const observer = new MutationObserver(() => {
    const title = screen.queryByRole("heading", { name: "Joined board" });
    if (title) observed.push(document.body.textContent ?? "");
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    act(() => {
      socket.onopen?.();
      socket.frame(ready);
      for (const cursor of ["1", "1", "2"]) {
        socket.frame({ type: "board.committed", event: { contract: "teams-v1", boardId, eventCursor: cursor,
          upserts: [{ ...note, version: String(Number(cursor) + 1), text: cursor === "1" ? "Intermediate only" : "Joined final" }],
          deletions: [] } });
      }
    });
    expect(screen.queryByRole("heading", { name: "Joined board" })).toBeNull();
    release(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: {
      boardId, teamId, title: "Joined board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: "0", eventCursor: "0", objects: [{ ...note, version: "1", text: "Raw cut only" }],
    connectors: [], deleted: [] }));
    await screen.findByText("Joined final");
    expect(fetch.mock.calls.filter(([path]) => path.endsWith("/snapshot"))).toHaveLength(1);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((text) => text.includes("Joined final") && !text.includes("Intermediate only") &&
      !text.includes("Raw cut only"))).toBe(true);
  } finally {
    observer.disconnect();
  }
});

it("backs off an incomplete early recovery cut and publishes the later complete cut once", async () => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const cut = (cursor: string, text: string) => Response.json({
    contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Recovery board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: cursor, eventCursor: cursor,
    objects: [{ ...note, version: "4", text }], connectors: [], deleted: [],
  });
  let reads = 0;
  const fetch = fixture([], (path) => {
    if (path.endsWith("/snapshot")) return ++reads === 1 ? held : cut("3", "Authoritative recovery");
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => {
    socket.onopen?.();
    socket.frame(ready);
    for (const cursor of ["1", "3", "3"]) socket.frame({
      type: "board.committed", event: { contract: "teams-v1", boardId, eventCursor: cursor,
        upserts: [{ ...note, version: String(Number(cursor) + 1), text: "Unpublished delta" }], deletions: [] },
    });
    release(cut("0", "Unpublished cut"));
  });
  expect(reads).toBe(1);
  expect(screen.queryByRole("heading", { name: "Recovery board" })).toBeNull();
  await act(async () => vi.advanceTimersByTime(499));
  expect(reads).toBe(1);
  await act(async () => vi.advanceTimersByTime(1));
  expect(reads).toBe(2);
  expect(screen.getByText("Authoritative recovery")).toBeTruthy();
  expect(screen.queryByText("Unpublished delta")).toBeNull();
  expect(fetch.mock.calls.filter(([path]) => path.endsWith("/commands"))).toHaveLength(0);
});

it("retires the early recovery retry on disposal before its scheduled read", async () => {
  let reads = 0;
  fixture([], (path) => {
    if (path.endsWith("/snapshot")) {
      reads++;
      return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Unpublished cut", lifecycle: "live", lifecycleRevision: "4" },
        snapshotRevision: "0", eventCursor: "0", objects: [note], connectors: [], deleted: [] });
    }
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => {
    socket.onopen?.();
    socket.frame(ready);
    socket.frame({ type: "board.committed", event: { contract: "teams-v1", boardId, eventCursor: "3",
      upserts: [], deletions: [] } });
  });
  expect(reads).toBe(1);
  cleanup();
  await act(async () => vi.advanceTimersByTime(1_500));
  expect(reads).toBe(1);
  expect(socket.close).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["HTTP 503", "network rejection"] as const)("bounds transient recovery failures (%s) and exposes manual retry", async failure => {
  let reads = 0;
  fixture([], path => {
    if (path.endsWith("/snapshot")) {
      reads++;
      return failure === "HTTP 503" ? new Response(null, { status: 503 }) : Promise.reject(new Error("fixture network"));
    }
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  expect(reads).toBe(1);
  expect(socket.close).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  await act(async () => vi.advanceTimersByTime(499));
  expect(reads).toBe(1);
  await act(async () => vi.advanceTimersByTime(1));
  expect(reads).toBe(2);
  expect(socket.close).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTime(999));
  expect(reads).toBe(2);
  await act(async () => vi.advanceTimersByTime(1));
  expect(reads).toBe(3);
  expect(socket.close).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Retry Teams view" })).toBeTruthy();
  await act(async () => vi.advanceTimersByTime(6_000));
  expect(reads).toBe(3);
});

it("qualifies the merged text layout rather than the raw held cut", async () => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  let reads = 0;
  fixture([], path => {
    if (path.endsWith("/snapshot")) { reads++; return held; }
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  act(() => {
    socket.onopen?.();
    socket.frame(ready);
    socket.frame({ type: "board.committed", event: { contract: "teams-v1", boardId, eventCursor: "1",
      upserts: [{ id: tabId, boardId, kind: "text", text: "A", x: 0, y: 0, width: 100, height: 72,
        version: "1", fields: [], canonicalLines: [[0, 1]] }], deletions: [] } });
  });
  release(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Unqualified merged board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: "0", eventCursor: "0", objects: [], connectors: [], deleted: [] }));
  await screen.findByRole("button", { name: "Retry Teams view" });
  expect(screen.queryByRole("heading", { name: "Unqualified merged board" })).toBeNull();
  expect(reads).toBe(1);
});

it.each(["explicit gap", "overflow"] as const)("coalesces a newer %s during a held recovery read", async boundary => {
  let resolveFirst!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { resolveFirst = resolve; });
  const cut = (cursor: string) => Response.json({
    contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Coalesced recovery board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: cursor, eventCursor: cursor,
    objects: [{ ...note, text: cursor === "0" ? "Obsolete held cut" : "Current recovered cut" }],
    connectors: [], deleted: [],
  });
  let reads = 0;
  fixture([], path => {
    if (path.endsWith("/snapshot")) return ++reads === 1 ? first : cut("130");
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => {
    socket.onopen?.();
    socket.frame(ready);
    if (boundary === "overflow") {
      for (let cursor = 1; cursor <= 130; cursor++) socket.frame({
        type: "board.committed", event: { contract: "teams-v1", boardId,
          eventCursor: String(cursor), upserts: [], deletions: [] },
      });
    } else {
      for (const eventCursor of ["128", "129", "130"]) {
        socket.frame({ type: "resync.required", reason: "gap", eventCursor });
      }
    }
  });
  expect(reads).toBe(1);
  await act(async () => resolveFirst(cut("0")));
  expect(reads).toBe(1);
  expect(socket.close).not.toHaveBeenCalled();
  expect(screen.queryByText("Obsolete held cut")).toBeNull();
  await act(async () => vi.advanceTimersByTime(499));
  expect(reads).toBe(1);
  await act(async () => vi.advanceTimersByTime(1));
  expect(reads).toBe(2);
  expect(screen.getByText("Current recovered cut")).toBeTruthy();
  expect(screen.queryByText("Obsolete held cut")).toBeNull();
});

it("does not extend the original recovery deadline for a newer resync notification", async () => {
  let release!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  let reads = 0;
  fixture([], path => {
    if (path.endsWith("/snapshot")) { reads++; return held; }
  });
  await waitFor(() => expect(sockets).toHaveLength(1));
  vi.useFakeTimers();
  const socket = sockets[0]!;
  await act(async () => { socket.onopen?.(); socket.frame(ready); });
  act(() => vi.advanceTimersByTime(2_000));
  act(() => socket.frame({ type: "session.pong" }));
  act(() => vi.advanceTimersByTime(3_500));
  act(() => socket.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  expect(reads).toBe(1);
  act(() => vi.advanceTimersByTime(499));
  expect(socket.close).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(socket.close).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Retry Teams view" })).toBeTruthy();
  await act(async () => release(new Response(null, { status: 503 })));
  expect(reads).toBe(1);
});

it("resolves the original committed edit by receipt after an atomic reconnect without resending it", async () => {
  const savedText = "Recovered commit";
  const saved = { ...note, text: savedText, version: "3", fields: note.fields.map(field =>
    field.field === "text" ? { ...field, revision: "3", head: "00000000-0000-4000-8000-000000000093" } : field) };
  let finishWrite!: (reply: Response) => void;
  let finishCut!: (reply: Response) => void;
  const oldReply = new Promise<Response>(resolve => { finishWrite = resolve; });
  const oldCut = new Promise<Response>(resolve => { finishCut = resolve; });
  let operationId: string | undefined;
  let writes = 0, leaseCalls = 0, replacementReads = 0;
  const cut = (committed: boolean) => Response.json({
    contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: committed ? "1" : "0", eventCursor: committed ? "1" : "0",
    objects: [committed ? saved : note], connectors: [], deleted: [],
  });
  const fetch = fixture([note], (path, init) => {
    if (path.endsWith("/leases")) {
      leaseCalls++;
      return Response.json(leaseGrant);
    }
    if (path.endsWith("/commands")) {
      writes++;
      operationId = JSON.parse(String(init?.body)).operationId;
      return oldReply;
    }
    if (path.includes("/receipts/")) {
      if (path !== "/api/teams/v1/boards/" + boardId + "/receipts/" + operationId)
        return new Response(null, { status: 404 });
      return Response.json({ state: "committed", operationId, receiptKind: "object-command",
        outcome: { status: "committed", operationId, eventCursor: "1", affectedIds: [objectId] } });
    }
    if (path.endsWith("/snapshot") && sockets.length > 1) return ++replacementReads === 1 ? oldCut : cut(true);
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(draft.readOnly).toBe(false));
  fireEvent.change(draft, { target: { value: savedText } });
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  await waitFor(() => expect(writes).toBe(1));
  const originalId = operationId;
  act(() => sockets[0]!.onclose?.({ code: 1013, reason: "database_unavailable" }));
  await act(async () => finishWrite(new Response(null, { status: 503 })));
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  const replacement = sockets[1]!;
  act(() => {
    replacement.onopen?.();
    replacement.frame({ ...ready, connectionId: "atomic-receipt-connection", commandProof: "atomic-receipt-proof" });
    for (let i = 0; i < 2; i++) replacement.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "1", upserts: [saved], deletions: [], operationId: originalId,
    } });
  });
  expect(screen.queryByRole("heading", { name: "Canonical board" })).toBeNull();
  expect(writes).toBe(1);
  await act(async () => finishCut(cut(false)));
  await screen.findByRole("button", { name: "Select sticky " + savedText });
  expect(replacementReads).toBe(1);
  expect(screen.queryByText("Edit committed")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry edit" }));
  await screen.findByText("Edit committed");
  expect(fetch.mock.calls.filter(([path]) => path.includes("/receipts/")).map(([path]) => path.split("/").at(-1)))
    .toEqual([originalId]);
  expect(writes).toBe(1);
  expect(leaseCalls).toBe(1);
  expect(operationId).toBe(originalId);
});

it("U3 r648 offers an editable merge after a known rejected text intent and newer committed cut", async () => {
  const common = "Owners\nAlice";
  const mine = common + "\nBob";
  const theirs = common + "\nCarol";
  const baseNote = { ...note, text: common };
  const peerHead = { ...textHead, revision: "3", head: "00000000-0000-4000-8000-000000000009" };
  const peerNote = { ...baseNote, text: theirs, version: "3", fields: [position, size, peerHead] };
  const writes: Array<Record<string, unknown>> = [];
  const leases: Array<Record<string, unknown>> = [];
  let rejected = false;
  fixture([baseNote], (path, init) => {
    if (path.endsWith("/leases")) {
      const body = JSON.parse(String(init?.body));
      leases.push(body);
      return body.action === "release" ? new Response(null, { status: 204 }) : Response.json(leaseGrant);
    }
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      rejected = true;
      return new Response(null, { status: 409 });
    }
    if (rejected && path.endsWith("/snapshot")) {
      return Response.json({
        contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
        snapshotRevision: "1", eventCursor: "1",
        objects: [peerNote], connectors: [], deleted: [],
      });
    }
  });
  await openPanel();
  const { board, button } = conflictBoardNote(common);
  fireEvent.click(button);
  fireEvent.click(conflictEditTextButton(board));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  expect(input.value).toBe(common);
  fireEvent.change(input, { target: { value: mine } });
  fireEvent.click(conflictSaveTextButton());
  await screen.findByText("Edit rejected. Refreshing the board.");
  await screen.findByRole("button", { name: "Select sticky " + theirs });
  const editor = conflictEditor();
  const retainedDraft = connectedQueries(editor).getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(retainedDraft.value).toBe(mine);
  expect(retainedDraft.readOnly).toBe(true);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    action: { kind: "replace-text", id: objectId, text: mine },
    preconditions: [textHead],
    expectedBoardRevision: "4",
  });
  const originalWrite = structuredClone(writes[0]);
  const leaseCount = leases.length;

  // First intended RED: the current authorized comparison must expose the
  // reviewed explicit merge choice after the proven definite rejection.
  const merge = connectedQueries(editor).getByRole("button", { name: "Merge versions" });
  expect(connectedQueries(editor).getByRole("button", { name: "Keep theirs" })).toBeTruthy();
  expect(connectedQueries(editor).getByRole("button", { name: "Apply mine" })).toBeTruthy();
  fireEvent.click(merge);
  const dialog = connectedQueries(editor).getByRole("dialog", { name: "Merge versions" });
  const currentVersion = within(dialog).getByRole("region", { name: "Current board text" });
  const localVersion = within(dialog).getByRole("region", { name: "Your draft" });
  expect(currentVersion.textContent).toContain(theirs);
  expect(localVersion.textContent).toContain(mine);
  const proposal = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  expect(proposal.readOnly).toBe(false);
  expect(proposal.value.split("\n").sort()).toEqual(["Alice", "Bob", "Carol", "Owners"]);
  fireEvent.change(proposal, { target: { value: proposal.value + "\nDana" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to compare" }));
  expect(screen.queryByRole("dialog", { name: "Merge versions" })).toBeNull();
  expect(connectedQueries(editor).getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" }).value).toBe(mine);
  expect(writes).toEqual([originalWrite]);
  expect(leases).toHaveLength(leaseCount);
});

function conflictBoardNote(text: string) {
  const board = screen.getByRole("region", { name: "Canonical board" });
  const viewports = board.querySelectorAll<HTMLElement>(".teams-snapshot-viewport");
  expect(viewports).toHaveLength(1);
  const button = connectedQueries(viewports[0]!).getByRole("button", { name: "Select sticky " + text });
  return { board, button };
}

function conflictEditor() {
  return screen.getByRole("region", { name: "Teams text editor" });
}

function conflictEditTextButton(board: HTMLElement) {
  return connectedQueries(connectedQueries(board).getByRole("toolbar", { name: "Board editing" })).getByRole("button", { name: "Edit text" });
}

function conflictSaveTextButton() {
  return connectedQueries(conflictEditor()).getByRole("button", { name: "Save text" });
}

function connectedQueries(container: HTMLElement) {
  expect(container.isConnected).toBe(true);
  return {
    getByRole<T extends HTMLElement = HTMLElement>(...args: Parameters<typeof screen.getByRole>): T {
      // The original assertion requires a unique accessible match across the
      // document, even when the control is expected inside this editor.
      const match = screen.getByRole<T>(...args);
      expect(container.contains(match)).toBe(true);
      return match;
    },
  };
}

async function mergeConflictFixture(options: {
  unknown?: boolean;
  holdLease?: boolean;
  incompatible?: boolean;
  boardShell?: boolean;
  rejectMerge?: boolean;
  newerBeforeUnknown?: boolean;
  newerBeforeRefusal?: string;
} = {}) {
  const base = "Owners\nAlice";
  const mine = options.incompatible ? "Owners\nBob" : base + "\nBob";
  const theirs = options.incompatible ? "Owners\nCarol" : base + "\nCarol";
  const peerHead = { ...textHead, revision: "3", head: "00000000-0000-4000-8000-000000000009" };
  const mergeHead = { ...peerHead, revision: "4", head: "00000000-0000-4000-8000-000000000010" };
  const nextLease = { ...lease, leaseId: mergeHead.head, token: "merge-lease-fixture" };
  let object = { ...note, text: base };
  let cursor = "0";
  const writes: Array<Record<string, unknown>> = [];
  const leases: Array<Record<string, unknown>> = [];
  let resolveLease: ((value: Response) => void) | undefined;
  let resolveWrite: ((value: Response) => void) | undefined;
  let resolveOriginal: ((value: Response) => void) | undefined;
  const snapshot = () => Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: cursor, eventCursor: cursor, objects: [object], connectors: [], deleted: [] });
  fixture([object], (path, init) => {
    if (path.endsWith("/leases")) {
      const body = JSON.parse(String(init?.body));
      leases.push(body);
      if (body.action === "release") return new Response(null, { status: 204 });
      if (leases.length === 1) return Response.json(leaseGrant);
      if (options.holdLease) return new Promise<Response>(resolve => { resolveLease = resolve; });
      return Response.json({ ...leaseGrant, proof: nextLease });
    }
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) {
        object = { ...note, text: theirs, version: "3", fields: [position, size, peerHead] };
        cursor = "1";
        if (options.newerBeforeUnknown || options.newerBeforeRefusal !== undefined)
          return new Promise<Response>(resolve => { resolveOriginal = resolve; });
        return new Response(null, { status: options.unknown ? 503 : 409 });
      }
      if (options.rejectMerge) {
        object = { ...object, text: "Intervening text", version: "4", fields: [position, size, mergeHead] };
        cursor = "2";
        return new Response(null, { status: 409 });
      }
      return new Promise<Response>(resolve => { resolveWrite = resolve; });
    }
    if (path.includes("/receipts/")) return new Response(null, { status: 503 });
    if (path.endsWith("/snapshot")) return snapshot();
  }, [], options.boardShell);
  await openPanel();
  const { board, button } = conflictBoardNote(base);
  if (options.boardShell) fireEvent.doubleClick(button);
  else {
    fireEvent.click(button);
    fireEvent.click(conflictEditTextButton(board));
  }
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: mine } });
  if (options.boardShell) fireEvent.keyDown(input, { key: "Escape" });
  else fireEvent.click(conflictSaveTextButton());
  await waitFor(() => expect(writes).toHaveLength(1));
  if (options.newerBeforeUnknown) {
    await waitFor(() => expect(resolveOriginal).toBeDefined());
    fireEvent.change(input, { target: { value: mine + "\nNewer private" } });
    await act(async () => resolveOriginal!(new Response(null, { status: 503 })));
  }
  if (options.newerBeforeRefusal !== undefined) {
    await waitFor(() => expect(resolveOriginal).toBeDefined());
    fireEvent.change(input, { target: { value: options.newerBeforeRefusal } });
    await act(async () => resolveOriginal!(new Response(null, { status: 409 })));
  }
  if (options.unknown) await screen.findByRole("button", { name: "Retry edit" });
  else await screen.findByRole("button", { name: "Select sticky " + theirs });
  const peerChange = () => {
    object = { ...object, text: "Intervening text", version: "4", fields: [position, size, mergeHead] };
    cursor = "2";
    act(() => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: cursor, upserts: [object], deletions: [],
      operationId: "00000000-0000-4000-8000-000000000011",
    } }));
  };
  const peerDelete = () => {
    act(() => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "2", upserts: [],
      deletions: [{ id: objectId, boardId, kind: "sticky", revision: "4" }],
      operationId: "00000000-0000-4000-8000-000000000012",
    } }));
  };
  const confirmLease = async (connectionId = nextLease.connectionId) => {
    await waitFor(() => expect(resolveLease).toBeDefined());
    await act(async () => resolveLease!(Response.json({ ...leaseGrant, proof: { ...nextLease, connectionId } })));
  };
  const denyLease = async () => {
    await waitFor(() => expect(resolveLease).toBeDefined());
    await act(async () => resolveLease!(Response.json({ code: "lease_conflict", ownerDisplayName: "Peer" }, { status: 409 })));
  };
  const unrelatedChange = () => {
    cursor = "2";
    act(() => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: cursor, upserts: [other], deletions: [],
      operationId: "00000000-0000-4000-8000-000000000083",
    } }));
  };
  const commitMerge = async (text: string) => {
    await waitFor(() => expect(resolveWrite).toBeDefined());
    object = { ...object, text, version: "4", fields: [position, size, mergeHead] };
    cursor = "2";
    await act(async () => resolveWrite!(Response.json({ status: "committed",
      operationId: writes[1]!.operationId, eventCursor: cursor, affectedIds: [objectId],
      historyActionId: mergeHead.head })));
  };
  return { writes, leases, mine, theirs, peerHead, nextLease, peerChange, peerDelete, confirmLease, denyLease, unrelatedChange, commitMerge };
}

it("U3 r648 does not offer replacement during the unknown original outcome (MR03)", async () => {
  const { writes, leases, mine } = await mergeConflictFixture({ unknown: true });
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" }).value).toBe(mine);
  expect(screen.queryByRole("button", { name: "Merge versions" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply mine" })).toBeNull();
  expect(writes).toHaveLength(1);
  expect(leases).toHaveLength(1);
  const original = structuredClone(writes[0]);
  act(() => sockets[0]!.onclose?.({ code: 1013, reason: "database_unavailable" }));
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({
    ...ready, connectionId: "merge-reconnected", commandProof: "merge-reconnected-proof", eventCursor: "1",
  }); });
  await screen.findByRole("button", { name: "Select sticky Owners\nAlice\nCarol" });
  expect(screen.getByRole("button", { name: "Merge versions" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Apply mine" })).toHaveProperty("disabled", true);
  expect(writes).toEqual([original]);
  expect(leases).toHaveLength(1);
});

it("U3 r648 Keep theirs dismisses a newer private draft without settling the unknown original (MR03)", async () => {
  const { writes, leases, mine } = await mergeConflictFixture({
    unknown: true, boardShell: true, newerBeforeUnknown: true,
  });
  const original = structuredClone(writes[0]);
  act(() => sockets[0]!.onclose?.({ code: 1013, reason: "database_unavailable" }));
  fireEvent.click(screen.getByRole("button", { name: "Reconnect board" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({
    ...ready, connectionId: "merge-reconnected", commandProof: "merge-reconnected-proof", eventCursor: "1",
  }); });
  await screen.findByRole("button", { name: "Select sticky Owners\nAlice\nCarol" });
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" }).value)
    .toBe(mine + "\nNewer private");
  const keep = screen.getByRole("button", { name: "Keep theirs" });
  expect(keep).toHaveProperty("disabled", false);
  fireEvent.click(keep);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" }).value).toBe(mine);
  expect(screen.getByRole("button", { name: "Merge versions" })).toHaveProperty("disabled", true);
  expect(writes).toEqual([original]);
  expect(leases).toHaveLength(1);
});

it("U3 r648 confirms one new command using the reviewed head and fresh lease (MR04)", async () => {
  const { writes, leases, peerHead, nextLease, commitMerge } = await mergeConflictFixture();
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  const text = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  const merged = text.value + "\nDana";
  fireEvent.change(text, { target: { value: merged } });
  expect(writes).toHaveLength(1);
  expect(leases).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save merge" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(leases.map(row => row.action)).toEqual(["acquire", "release", "acquire"]);
  expect(writes[1]!.operationId).not.toBe(writes[0]!.operationId);
  expect(writes[1]).toMatchObject({ action: { kind: "replace-text", id: objectId, text: merged },
    preconditions: [peerHead], expectedBoardRevision: "4", leases: [nextLease] });
  expect(screen.queryByText("Edit committed")).toBeNull();
  await commitMerge(merged);
  await screen.findByText("Edit committed");
  await waitFor(() => expect(leases.at(-1)).toMatchObject({ action: "release", proof: nextLease }));
  expect(writes).toHaveLength(2);
});

it("U3 r648 requires a new review when a peer changes the head during lease acquisition (MR05)", async () => {
  const { writes, leases, peerChange, confirmLease } = await mergeConflictFixture({ holdLease: true });
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  const proposal = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  const retained = proposal.value + "\nLocal extra";
  fireEvent.change(proposal, { target: { value: retained } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save merge" }));
  await waitFor(() => expect(leases.map(row => row.action)).toEqual(["acquire", "release", "acquire"]));
  peerChange();
  await confirmLease();
  await waitFor(() => expect(leases.at(-1)).toMatchObject({ action: "release" }));
  expect(writes).toHaveLength(1);
  expect(proposal.value).toBe(retained);
  expect(within(dialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Review latest version" }));
  expect(proposal.value).toBe(retained);
  expect(within(dialog).getByRole("region", { name: "Current board text" }).textContent).toContain("Intervening text");
});

it("U3 r648 purges a comparison and held lease response on confirmed access loss (MR06)", async () => {
  const { writes, leases, confirmLease } = await mergeConflictFixture({ holdLease: true });
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Proposed merge" }), { target: { value: "Private proposed text" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Save merge" }));
  await waitFor(() => expect(leases.map(row => row.action)).toEqual(["acquire", "release", "acquire"]));
  act(() => sockets[0]!.frame({ type: "authority.invalidated", reason: "session" }));
  await confirmLease();
  expect(screen.queryByRole("dialog", { name: "Merge versions" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull();
  expect(screen.queryByText("Private proposed text")).toBeNull();
  expect(writes).toHaveLength(1);
});

it("U3 r648 requires explicit resolution of incompatible proposal and restores keyboard focus (MR02/MR07)", async () => {
  const { writes, leases } = await mergeConflictFixture({ incompatible: true });
  const merge = screen.getByRole("button", { name: "Merge versions" });
  merge.focus();
  fireEvent.click(merge);
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  const proposal = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  expect(document.activeElement).toBe(proposal);
  const save = within(dialog).getByRole("button", { name: "Save merge" });
  expect(save).toHaveProperty("disabled", true);
  fireEvent.change(proposal, { target: { value: "Owners\nBob\nCarol" } });
  expect(save).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "I resolved the conflicting edits" }));
  expect(save).toHaveProperty("disabled", false);
  fireEvent.keyDown(proposal, { key: "Enter", isComposing: true });
  fireEvent.blur(proposal);
  expect(writes).toHaveLength(1);
  expect(leases).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to compare" }));
  expect(document.activeElement).toBe(merge);
});

it.each(["Keep theirs", "Apply mine"] as const)("U3 r648 preserves the explicit %s choice", async choice => {
  const { writes, leases, mine, theirs, peerHead, commitMerge } = await mergeConflictFixture();
  fireEvent.click(screen.getByRole("button", { name: choice }));
  if (choice === "Keep theirs") {
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Text draft" })).toBeNull());
    expect(writes).toHaveLength(1);
    expect(leases.at(-1)).toMatchObject({ action: "release", proof: lease });
    expect(screen.getByRole("button", { name: "Select sticky " + theirs })).toBeTruthy();
  } else {
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.operationId).not.toBe(writes[0]!.operationId);
    expect(writes[1]).toMatchObject({ action: { kind: "replace-text", id: objectId, text: mine }, preconditions: [peerHead] });
    await commitMerge(mine);
    await screen.findByText("Edit committed");
    expect(writes).toHaveLength(2);
  }
});

it("U3 r648 preserves the proposal after a genuine command refusal and requires re-review (MR05)", async () => {
  const { writes, leases, mine } = await mergeConflictFixture({ rejectMerge: true });
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const proposal = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  const chosen = proposal.value + "\nKeep this";
  fireEvent.change(proposal, { target: { value: chosen } });
  fireEvent.click(screen.getByRole("button", { name: "Save merge" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  await screen.findByRole("button", { name: "Select sticky Intervening text" });
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" }).value).toBe(chosen);
  expect(within(dialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
  await waitFor(() => expect(leases.at(-1)).toMatchObject({ action: "release" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Review latest version" }));
  expect(within(dialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to compare" }));
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" }).value).toBe(mine);
  expect(writes).toHaveLength(2);
});

it("U3 r648 preserves the private merge proposal if the target is removed (MR05)", async () => {
  const { writes, theirs, peerDelete } = await mergeConflictFixture();
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const proposal = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  const chosen = proposal.value + "\nPrivate addition";
  fireEvent.change(proposal, { target: { value: chosen } });
  peerDelete();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Select sticky " + theirs })).toBeNull());
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" }).value).toBe(chosen);
  expect(within(dialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
  expect(writes).toHaveLength(1);
});

it("U3 r648 comparison remains keyboard reachable in the narrow sticky editor (MR07)", async () => {
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 844);
  const { writes, leases } = await mergeConflictFixture({ boardShell: true });
  const mobile = screen.getByRole("dialog", { name: "Mobile sticky editor" });
  const merge = within(mobile).getByRole("button", { name: "Merge versions" });
  fireEvent.click(merge);
  const dialog = within(mobile).getByRole("dialog", { name: "Merge versions" });
  const proposal = within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" });
  expect(document.activeElement).toBe(proposal);
  fireEvent.compositionStart(proposal);
  fireEvent.keyDown(proposal, { key: "Escape", isComposing: true });
  expect(within(mobile).getByRole("dialog", { name: "Merge versions" })).toBeTruthy();
  fireEvent.compositionEnd(proposal);
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to compare" }));
  expect(document.activeElement).toBe(merge);
  expect(writes).toHaveLength(1);
  expect(leases).toHaveLength(1);
});

async function reviewCreationCut(remote: boolean, composing: boolean) {
  const writes: Array<{ operationId: string; action: { id: string; text: string; kind: string }; preconditions: unknown[] }> = [];
  const peerHead = "00000000-0000-4000-8000-000000000080";
  let acknowledge!: (response: Response) => void;
  let cut = "0";
  const created = () => ({ ...note, id: writes[0]!.action.id,
    text: remote ? "Peer creation edit" : "First sticky", version: remote ? "2" : "1",
    fields: note.fields.map(field => ({ ...field, id: writes[0]!.action.id,
      revision: remote && field.field === "text" ? "2" : "1",
      head: remote && field.field === "text" ? peerHead : head })) });
  fixture([], (path, init) => {
    if (path.endsWith("/snapshot") && cut !== "0") return Response.json({
      contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: cut, eventCursor: cut, objects: [created()], connectors: [], deleted: [],
    });
    if (path.endsWith("/leases")) return Response.json({ ...leaseGrant, objectId: writes[0]!.action.id });
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      if (writes.length === 1) return new Promise<Response>(resolve => { acknowledge = resolve; });
      return new Promise<Response>(() => {});
    }
  }, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 240, clientY: 190 });
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sticky text" });
  fireEvent.change(input, { target: { value: "First sticky" } });
  fireEvent.keyDown(input, { key: "Escape" });
  expect(writes).toHaveLength(1);
  expect(writes[0]!.action.kind).toBe("create-sticky");
  if (composing) fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Newer private typing" } });
  cut = remote ? "2" : "1";
  await act(async () => acknowledge(Response.json({ status: "committed",
    operationId: writes[0]!.operationId, eventCursor: "1", historyActionId: head, affectedIds: [writes[0]!.action.id] })));
  const editor = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(editor.value).toBe("Newer private typing");
  return { writes, editor, created };
}

it("U3 review F1 preserves the creation baseline across an intervening peer text head", async () => {
  const { writes, editor } = await reviewCreationCut(true, false);
  expect(editor.readOnly).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Retry editing" }));
  await act(async () => Promise.resolve());
  expect(writes).toHaveLength(1);
  const comparison = screen.getByRole("region", { name: "Current board text" });
  expect(comparison.textContent).toContain("Peer creation edit");
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  expect(screen.getByRole("textbox", { name: "Proposed merge" })).toBeTruthy();
  expect(writes).toHaveLength(1);
});

it("U3 review F3 treats a composing creation transferred to a new editor as interrupted", async () => {
  const { writes, editor, created } = await reviewCreationCut(false, true);
  expect(editor.readOnly).toBe(false);
  expect(writes).toHaveLength(1);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(1);
  fireEvent.change(editor, { target: { value: "Deliberate resumed text" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(2);
  expect(writes[1]!.preconditions).toEqual(created().fields.filter(field => field.field === "text"));
  expect(writes[1]!.action.text).toBe("Deliberate resumed text");
});

it.each(["rejected", "committed-then-superseded"] as const)(
  "U3 review F2 preserves a newer return to the previous text after %s", async resolution => {
    const writes: Array<{ operationId: string; action: { text: string } }> = [];
    let settle!: (response: Response) => void;
    let peer = false;
    fixture([note], (path, init) => {
      if (path.endsWith("/leases")) return Response.json(leaseGrant);
      if (path.endsWith("/commands")) {
        writes.push(JSON.parse(String(init?.body)));
        return new Promise<Response>(resolve => { settle = resolve; });
      }
      if (peer && path.endsWith("/snapshot")) return Response.json({
        contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
        snapshotRevision: "2", eventCursor: "2", objects: [{ ...note, text: "Peer text", version: "4",
          fields: [position, size, { ...textHead, revision: "4", head: "00000000-0000-4000-8000-000000000081" }] }],
        connectors: [], deleted: [],
      });
    }, [], true);
    await openPanel();
    fireEvent.doubleClick(selectNote());
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    await waitFor(() => expect(editor.readOnly).toBe(false));
    fireEvent.change(editor, { target: { value: "Submitted text" } });
    fireEvent.keyDown(editor, { key: "Escape" });
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.change(editor, { target: { value: note.text } });
    peer = true;
    await act(async () => settle(resolution === "rejected" ? new Response(null, { status: 409 })
      : Response.json({ status: "committed", operationId: writes[0]!.operationId, eventCursor: "1",
        affectedIds: [objectId], historyActionId: "00000000-0000-4000-8000-000000000082" })));
    await screen.findByRole("button", { name: "Select sticky Peer text" });
    const retained = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    expect(retained.value).toBe(note.text);
    expect(retained.readOnly).toBe(true);
    expect(screen.getByRole("region", { name: "Current board text" }).textContent).toContain("Peer text");
    expect(screen.getByRole("button", { name: "Merge versions" })).toBeTruthy();
    expect(writes).toHaveLength(1);
  },
);

it.each(["stale", "hung", "persistent-stale"] as const)("U3 review F4 bounds receipt confirmation with a %s snapshot", async mode => {
  let writes = 0, reads = 0;
  let hungSignal: AbortSignal | null | undefined;
  let resolveHung: ((response: Response) => void) | undefined;
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      writes++;
      return Response.json({ status: "committed", operationId: JSON.parse(String(init?.body)).operationId,
        eventCursor: "1", affectedIds: [objectId], historyActionId: head });
    }
    if (path.endsWith("/snapshot") && writes) {
      reads++;
      if (mode === "hung" && sockets.length === 1) {
        hungSignal = init?.signal;
        return new Promise<Response>(resolve => { resolveHung = resolve; });
      }
      if ((mode === "stale" && reads > 1) || sockets.length > 1) return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
        snapshotRevision: "1", eventCursor: "1", objects: [{ ...note, x: 10 }], connectors: [], deleted: [] });
    }
  });
  await openPanel();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const selected = selectNote();
  await act(async () => { fireEvent.keyDown(selected, { key: "ArrowRight" }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(writes).toBe(1);
  expect(reads).toBe(1);
  expect(screen.getByText("Move pending")).toBeTruthy();
  if (mode === "stale") {
    await act(async () => { await vi.advanceTimersByTimeAsync(501); });
    expect(reads).toBe(2);
    expect(screen.getByText("Move committed")).toBeTruthy();
  } else {
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(screen.getByRole("button", { name: "Retry Teams view" })).toBeTruthy();
    expect(screen.getByText("Move outcome unknown")).toBeTruthy();
    expect(reads).toBe(mode === "hung" ? 1 : 3);
    if (mode === "hung") expect(hungSignal?.aborted).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" })));
    await act(async () => { sockets[1]!.onopen?.(); sockets[1]!.frame({
      ...ready, connectionId: "receipt-reconnected", commandProof: "receipt-reconnected-proof", eventCursor: "1",
    }); });
    expect(screen.getByText("Move committed")).toBeTruthy();
    if (resolveHung) {
      await act(async () => resolveHung!(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
        snapshotRevision: "0", eventCursor: "0", objects: [note], connectors: [], deleted: [] })));
      expect(screen.getByText("Move committed")).toBeTruthy();
    }
  }
  expect(writes).toBe(1);
});

it("U3 review F5 reconnect and Retry editing do not submit an unsent private draft", async () => {
  const writes: Array<{ action: { text: string } }> = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(sockets.length === 1 ? leaseGrant :
      { ...leaseGrant, proof: { ...lease, connectionId: "replacement-editor" } });
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 422 });
    }
  }, [], true);
  await openPanel();
  fireEvent.doubleClick(selectNote());
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.change(input, { target: { value: "Unsent private draft" } });
  await act(async () => sockets[0]!.onclose?.({ code: 1013 }));
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(0);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reconnect board" })));
  await act(async () => { sockets[1]!.onopen?.(); sockets[1]!.frame({
    ...ready, connectionId: "replacement-editor", commandProof: "replacement-proof",
  }); });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry editing" })));
  const resumed = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(resumed.value).toBe("Unsent private draft");
  expect(resumed.readOnly).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(0);
  fireEvent.change(resumed, { target: { value: "Deliberate new input" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(1);
  expect(writes[0]!.action.text).toBe("Deliberate new input");
});

it("U3 review F16 does not submit intermediate composition from explicit Save text", async () => {
  const writes: Array<{ action: { text: string } }> = [];
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 422 });
    }
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Intermediate IME text" } });
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  expect(writes).toHaveLength(0);
  fireEvent.change(input, { target: { value: "Completed IME text" } });
  fireEvent.compositionEnd(input);
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  expect(writes).toHaveLength(1);
  expect(writes[0]!.action.text).toBe("Completed IME text");
});

it("U3 review F16 mobile cancellation cannot submit a recovered interrupted composition", async () => {
  const writes: Array<{ action: { text: string } }> = [];
  vi.stubGlobal("innerWidth", 390);
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) {
      const { action } = JSON.parse(String(init?.body));
      return action === "acquire" ? Response.json(leaseGrant) : new Response(null, { status: 409 });
    }
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 422 });
    }
  }, [], true);
  await openPanel();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const selected = selectNote();
  await act(async () => fireEvent.doubleClick(selected));
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(input.readOnly).toBe(false);
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Interrupted composition" } });
  for (const elapsed of [2_000, 4_000, 4_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(elapsed);
      sockets[0]!.frame({ type: "session.pong" });
    });
  }
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" }).readOnly).toBe(true);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry editing" })));
  const resumed = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  expect(resumed.readOnly).toBe(false);
  const dialog = screen.getByRole("dialog", { name: "Mobile sticky editor" });
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(0);
  expect(resumed.value).toBe("Interrupted composition");
  fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(1);
  expect(writes[0]!.action.text).toBe("Interrupted composition");
});

it("U3 review F7 keeps an exact text review eligible across unrelated object events", async () => {
  const { writes, unrelatedChange } = await mergeConflictFixture();
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  const save = within(dialog).getByRole("button", { name: "Save merge" });
  expect(save).toHaveProperty("disabled", false);
  unrelatedChange();
  await screen.findByRole("button", { name: "Select sticky Other note" });
  expect(save).toHaveProperty("disabled", false);
  expect(within(dialog).queryByRole("button", { name: "Review latest version" })).toBeNull();
  // An actual target change remains a separate invalidation. Use the next
  // ordered cursor (the shared fixture normally emits cursor 2).
  act(() => sockets[0]!.frame({ type: "board.committed", event: {
    contract: "teams-v1", boardId, eventCursor: "3", upserts: [{ ...note, text: "New peer text", version: "4",
      fields: [position, size, { ...textHead, revision: "4", head: "00000000-0000-4000-8000-000000000084" }] }], deletions: [],
    operationId: "00000000-0000-4000-8000-000000000085",
  } }));
  await screen.findByRole("button", { name: "Select sticky New peer text" });
  expect(save).toHaveProperty("disabled", true);
  expect(writes).toHaveLength(1);
});

it("U3 review F14 preserves an edited merge proposal when Apply mine is refused a lease", async () => {
  const { writes, denyLease } = await mergeConflictFixture({ holdLease: true });
  const merge = screen.getByRole("button", { name: "Merge versions" });
  fireEvent.click(merge);
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Proposed merge" }),
    { target: { value: "Separate custom proposal" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to compare" }));
  fireEvent.click(screen.getByRole("button", { name: "Apply mine" }));
  await denyLease();
  expect(writes).toHaveLength(1);
  fireEvent.click(merge);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" }).value)
    .toBe("Separate custom proposal");
});

it("U3 review F14 preserves the separate proposal through a racing Apply mine command refusal", async () => {
  const { writes } = await mergeConflictFixture({ rejectMerge: true });
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  let dialog = screen.getByRole("dialog", { name: "Merge versions" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Proposed merge" }),
    { target: { value: "Separate custom proposal" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Back to compare" }));
  fireEvent.click(screen.getByRole("button", { name: "Apply mine" }));
  await screen.findByRole("button", { name: "Select sticky Intervening text" });
  dialog = screen.getByRole("dialog", { name: "Merge versions" });
  expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" }).value)
    .toBe("Separate custom proposal");
  expect(within(dialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
  expect(writes).toHaveLength(2);
});

it.each([
  ["Owners\nAlice\nCarol", "Your draft already matches the current board text."],
  [" ", "Your draft is invalid. Edit a merge proposal or keep theirs."],
] as const)("U3 review F15 explains unavailable Apply mine for %j", async (text, notice) => {
  const { writes } = await mergeConflictFixture({ boardShell: true, newerBeforeRefusal: text });
  expect(screen.getByRole("button", { name: "Apply mine" })).toHaveProperty("disabled", true);
  expect(screen.getByText(notice)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Keep theirs" })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "Merge versions" })).toHaveProperty("disabled", false);
  expect(writes).toHaveLength(1);
});

it("U3 review F17 returns focus to the proposal after reviewing a newer head", async () => {
  const { peerChange } = await mergeConflictFixture();
  fireEvent.click(screen.getByRole("button", { name: "Merge versions" }));
  const dialog = screen.getByRole("dialog", { name: "Merge versions" });
  peerChange();
  await screen.findByRole("button", { name: "Select sticky Intervening text" });
  const review = within(dialog).getByRole("button", { name: "Review latest version" });
  review.focus();
  fireEvent.click(review);
  expect(within(dialog).queryByRole("button", { name: "Review latest version" })).toBeNull();
  expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Proposed merge" }));
});

it.each(["move", "resize"] as const)("U3 review F6 explicitly cancels a staged %s across resnapshot", async kind => {
  let hold = false, writes = 0;
  let supply!: (response: Response) => void;
  fixture([note], path => {
    if (path.endsWith("/snapshot") && hold) return new Promise<Response>(resolve => { supply = resolve; });
    if (path.endsWith("/commands")) { writes++; return new Response(null, { status: 409 }); }
  }, [], true);
  await openPanel();
  const selected = selectNote();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.keyDown(selected, kind === "move" ? { key: "ArrowRight" } : { key: "ArrowUp", altKey: true });
  expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Saving…");
  hold = true;
  await act(async () => sockets[0]!.frame({ type: "resync.required", reason: "gap", eventCursor: "5" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  await act(async () => supply(Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
    board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
    snapshotRevision: "5", eventCursor: "5", objects: [note], connectors: [], deleted: [] })));
  expect(writes).toBe(0);
  expect(screen.getByText("The staged change was cancelled while the board refreshed. Apply it again.")).toBeTruthy();
});

it("U3 review F18 announces an unknown save outcome separately from pending", async () => {
  fixture([note], path => {
    if (path.endsWith("/commands") || path.includes("/receipts/")) return new Response(null, { status: 503 });
  }, [], true);
  await openPanel();
  const selected = selectNote();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.keyDown(selected, { key: "ArrowRight" });
  expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Saving…");
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(screen.getByRole("button", { name: "Retry move" })).toBeTruthy();
  expect(document.querySelector(".teams-save-controls output")?.textContent).toBe("Save outcome unknown");
});

it("U3 review F8 an obsolete layout rejection cannot retire a newer valid cut", async () => {
  fixture([note]);
  await openPanel();
  const layouts = await import("../../../src/web/text-layout-v1-entry.js");
  const shape = await layouts.loadTextLayoutV1();
  let rejectOld!: (error: Error) => void;
  const oldProjection = new Promise<Awaited<ReturnType<typeof layouts.loadTextLayoutV1>>>((_, reject) => { rejectOld = reject; });
  const load = vi.spyOn(layouts, "loadTextLayoutV1")
    .mockImplementationOnce(() => oldProjection)
    .mockResolvedValueOnce(shape);
  const socket = sockets[0]!;
  const text = { id: tabId, boardId, kind: "text", text: "AAAA", x: 0, y: 0,
    width: 100, height: 24, version: "1", fields: [], canonicalLines: [[0, 4]] };
  try {
    act(() => socket.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "1", upserts: [text], deletions: [],
      operationId: "00000000-0000-4000-8000-000000000086",
    } }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    act(() => socket.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "2", upserts: [{ ...text, text: "BBBB", version: "2" }], deletions: [],
      operationId: "00000000-0000-4000-8000-000000000087",
    } }));
    const target = await screen.findByRole("button", { name: "Select text object" });
    expect(within(target).getByText("BBBB")).toBeTruthy();
    await act(async () => rejectOld(new Error("old layout unavailable")));
    expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
    expect(within(target).getByText("BBBB")).toBeTruthy();
    expect(socket.close).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
  }
});

it.each(["lease-released", "receipt-arrived"] as const)(
  "U3 review F21 retains the original receipt binding until a peer-held retry can settle (%s)", async resolution => {
    const writes: Array<Record<string, unknown>> = [];
    const leases: Array<Record<string, unknown>> = [];
    let finishOriginal!: (response: Response) => void;
    let resolved = false, committed = false;
    const replacementLease = { ...lease, connectionId: "review-replacement", token: "review-new-lease" };
    const commandHead = "00000000-0000-4000-8000-000000000088";
    const outcome = () => ({ status: "committed", operationId: writes[0]!.operationId,
      affectedIds: [objectId], eventCursor: "1", historyActionId: commandHead });
    fixture([note], (path, init) => {
      if (path.endsWith("/snapshot") && committed) return Response.json({
        contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
        snapshotRevision: "1", eventCursor: "1", objects: [{ ...note, text: "Original pending edit", version: "3",
          fields: [position, size, { ...textHead, revision: "3", head: commandHead }] }], connectors: [], deleted: [],
      });
      if (path.endsWith("/leases")) {
        const body = JSON.parse(String(init?.body));
        leases.push(body);
        if (body.action === "release") return new Response(null, { status: 204 });
        if (body.tabProof === "command-fixture") return Response.json(leaseGrant);
        if (!resolved) return Response.json({ code: "lease_conflict", ownerDisplayName: "Peer" }, { status: 409 });
        return Response.json({ ...leaseGrant, proof: replacementLease });
      }
      if (path.endsWith("/commands")) {
        writes.push(JSON.parse(String(init?.body)));
        if (writes.length === 1) return new Promise<Response>(resolve => { finishOriginal = resolve; });
        committed = true;
        return Response.json(outcome());
      }
      if (path.includes("/receipts/")) {
        if (resolved && resolution === "receipt-arrived") {
          committed = true;
          return Response.json({ state: "committed", receiptKind: "object-command",
            operationId: writes[0]!.operationId, outcome: outcome() });
        }
        return Response.json({ state: "not-recorded", operationId: writes[0]!.operationId });
      }
    });
    await openPanel();
    selectNote();
    fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
    await waitFor(() => expect(input.readOnly).toBe(false));
    fireEvent.change(input, { target: { value: "Original pending edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save text" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    const original = structuredClone(writes[0]);
    act(() => sockets[0]!.onclose?.({ code: 1013 }));
    await act(async () => finishOriginal(new Response(null, { status: 503 })));
    fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
    await waitFor(() => expect(sockets).toHaveLength(2));
    act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({
      ...ready, connectionId: "review-replacement", commandProof: "review-replacement-proof",
    }); });
    await screen.findByRole("heading", { name: "Canonical board" });
    fireEvent.click(screen.getByRole("button", { name: "Retry edit" }));
    await screen.findByText("Peer is editing this object.");
    expect(writes).toEqual([original]);
    expect(leases).toHaveLength(2);
    resolved = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry edit" }));
    await screen.findByText("Edit committed");
    await screen.findByRole("button", { name: "Select sticky Original pending edit" });
    if (resolution === "lease-released") {
      expect(writes).toEqual([original, { ...original, tabProof: "review-replacement-proof", leases: [replacementLease] }]);
      expect(leases.filter(row => row.action === "acquire")).toHaveLength(3);
    } else {
      expect(writes).toEqual([original]);
      expect(leases).toHaveLength(2);
    }
  },
);

async function interruptedAlternative(rejectMerge = false) {
  const control = await mergeConflictFixture({ holdLease: true, rejectMerge });
  const editor = conflictEditor();
  fireEvent.click(connectedQueries(editor).getByRole("button", { name: "Merge versions" }));
  const dialog = connectedQueries(editor).getByRole("dialog", { name: "Merge versions" });
  fireEvent.change(connectedQueries(dialog).getByRole("textbox", { name: "Proposed merge" }), { target: { value: "Custom proposal" } });
  fireEvent.click(connectedQueries(dialog).getByRole("button", { name: "Back to compare" }));
  fireEvent.click(connectedQueries(editor).getByRole("button", { name: "Apply mine" }));
  await waitFor(() => expect(control.leases.filter(l => l.action === "acquire")).toHaveLength(2));
  act(() => sockets[0]!.onclose?.({ code: 1013 }));
  await control.denyLease();
  fireEvent.click(screen.getByRole("button", { name: "Retry Teams view" }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => { sockets[1]!.onopen?.(); sockets[1]!.frame({ ...ready,
    connectionId: "review-r1-replacement", commandProof: "review-r1-proof", eventCursor: "1",
  }); });
  await screen.findByRole("button", { name: "Select sticky " + control.theirs });
  const resumedEditor = conflictEditor();
  fireEvent.click(connectedQueries(resumedEditor).getByRole("button", { name: "Merge versions" }));
  const resumedDialog = connectedQueries(resumedEditor).getByRole("dialog", { name: "Merge versions" });
  return { ...control, dialog: resumedDialog };
}

it("U3 follow-up R1 retains a separate proposal across interrupted alternative acquisition", async () => {
  const control = await interruptedAlternative();
  expect(connectedQueries(control.dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" }).value).toBe("Custom proposal");
  expect(connectedQueries(control.dialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
  expect(control.writes).toHaveLength(1);
});

it("U3 follow-up R2 retains the latest explicitly submitted proposal on a second refusal", async () => {
  const control = await interruptedAlternative(true);
  fireEvent.change(connectedQueries(control.dialog).getByRole("textbox", { name: "Proposed merge" }), { target: { value: "New custom proposal" } });
  fireEvent.click(connectedQueries(control.dialog).getByRole("button", { name: "Review latest version" }));
  fireEvent.click(connectedQueries(control.dialog).getByRole("button", { name: "Save merge" }));
  await control.confirmLease("review-r1-replacement");
  await screen.findByRole("button", { name: "Select sticky Intervening text" });
  expect(control.writes).toHaveLength(2);
  expect(control.writes[1]!.action).toMatchObject({ kind: "replace-text", text: "New custom proposal" });
  const refusedDialog = screen.getByRole("dialog", { name: "Merge versions" });
  expect(connectedQueries(refusedDialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Proposed merge" }).value).toBe("New custom proposal");
  expect(connectedQueries(refusedDialog).getByRole("button", { name: "Save merge" })).toHaveProperty("disabled", true);
});

it.each(["obsolete", "current"] as const)("U3 follow-up R3 fences %s snapshot body failures", async mode => {
  let writes = 0;
  let rejectBody!: (error: Error) => void;
  let operationId = "";
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      writes++;
      operationId = JSON.parse(String(init?.body)).operationId;
      return Response.json({ status: "committed", operationId, eventCursor: "1",
        affectedIds: [objectId], historyActionId: head });
    }
    if (path.endsWith("/snapshot") && writes) {
      const response = new Response(null, { status: 200 });
      vi.spyOn(response, "json").mockImplementation(() => new Promise((_, reject) => { rejectBody = reject; }));
      return response;
    }
  });
  await openPanel();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const selected = selectNote();
  await act(async () => fireEvent.keyDown(selected, { key: "ArrowRight" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(writes).toBe(1);
  expect(rejectBody).toBeTypeOf("function");
  if (mode === "obsolete") {
    await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "1", upserts: [{ ...note, x: 10, version: "3",
        fields: [{ ...position, revision: "3" }, size, textHead] }], deletions: [], operationId,
    } }));
    expect(screen.getByText("Move committed")).toBeTruthy();
  }
  await act(async () => rejectBody(new DOMException("body aborted", "TimeoutError")));
  if (mode === "obsolete") {
    expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
    expect(sockets[0]!.close).not.toHaveBeenCalled();
  } else {
    expect(screen.getByRole("button", { name: "Retry Teams view" })).toBeTruthy();
    expect(sockets[0]!.close).toHaveBeenCalled();
  }
  expect(writes).toBe(1);
});

it.each(["interrupted", "invalid"] as const)("U3 follow-up R4 explains a blocked %s non-shell save", async mode => {
  let writes = 0;
  fixture([note], (path) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/commands")) { writes++; return new Response(null, { status: 422 }); }
  });
  await openPanel();
  selectNote();
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  if (mode === "interrupted") {
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "Intermediate text" } });
    await act(async () => sockets[0]!.frame({ type: "resync.required", reason: "gap", eventCursor: "0" }));
    await screen.findByRole("heading", { name: "Canonical board" });
  } else fireEvent.change(input, { target: { value: " " } });
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  expect(writes).toBe(0);
  expect(screen.getByText(mode === "interrupted" ? "Composition was interrupted. Edit the draft before saving." : "Text is invalid. Edit or discard this draft.")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Text draft" }), { target: { value: "Deliberate valid text" } });
  fireEvent.click(screen.getByRole("button", { name: "Save text" }));
  expect(writes).toBe(1);
});

it("U3 follow-up R5 preserves an unsent creation without replay on reconnect", async () => {
  const writes: Array<{ action: { text: string } }> = [];
  fixture([], (path, init) => {
    if (path.endsWith("/commands")) {
      writes.push(JSON.parse(String(init?.body))); return new Response(null, { status: 422 });
    }
  }, [], true);
  await openPanel();
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(screen.getByTestId("canvas"), { clientX: 299, clientY: 199 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  fireEvent.change(screen.getByRole("textbox", { name: "Sticky text" }), { target: { value: "Private creation" } });
  await act(async () => sockets[0]!.onclose?.({ code: 1013 }));
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(0);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reconnect board" })));
  await act(async () => { sockets[1]!.onopen?.(); sockets[1]!.frame({ ...ready, connectionId: "new-creation-connection", commandProof: "new-proof" }); });
  const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Sticky text" });
  expect(draft.value).toBe("Private creation");
  await act(async () => { await vi.advanceTimersByTimeAsync(501); });
  expect(writes).toHaveLength(0);
  fireEvent.keyDown(draft, { key: "Escape" });
  await act(async () => {});
  expect(writes).toHaveLength(1);
  expect(writes[0]!.action.text).toBe("Private creation");
});

it("U3 follow-up R3 fences a superseded snapshot layout rejection", async () => {
  let writes = 0, operationId = "";
  const moved = { ...note, x: 10, version: "3", fields: [{ ...position, revision: "3" }, size, textHead] };
  const newText = { id: tabId, boardId, kind: "text", text: "AAAA", x: 0, y: 0,
    width: 100, height: 24, version: "1", fields: [], canonicalLines: [[0, 4]] };
  fixture([note], (path, init) => {
    if (path.endsWith("/commands")) {
      writes++;
      operationId = JSON.parse(String(init?.body)).operationId;
      return Response.json({ status: "committed", operationId, eventCursor: "1",
        affectedIds: [objectId], historyActionId: head });
    }
    if (path.endsWith("/snapshot") && writes) return Response.json({
      contract: "teams-v1", textLayoutVersion: "TextLayoutV1", board: { boardId, teamId, title: "Canonical board",
        lifecycle: "live", lifecycleRevision: "4" }, snapshotRevision: "1", eventCursor: "1",
      objects: [moved, newText], connectors: [], deleted: [],
    });
  });
  await openPanel();
  const layouts = await import("../../../src/web/text-layout-v1-entry.js");
  let rejectLayout!: (error: Error) => void;
  const load = vi.spyOn(layouts, "loadTextLayoutV1").mockImplementationOnce(() =>
    new Promise((_, reject) => { rejectLayout = reject; }));
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const selected = selectNote();
    await act(async () => fireEvent.keyDown(selected, { key: "ArrowRight" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toBe(1);
    // The fake debounce clock does not settle the real dynamic module import.
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(rejectLayout).toBeTypeOf("function");
    await act(async () => sockets[0]!.frame({ type: "board.committed", event: {
      contract: "teams-v1", boardId, eventCursor: "1", upserts: [moved], deletions: [], operationId,
    } }));
    expect(screen.getByText("Move committed")).toBeTruthy();
    await act(async () => rejectLayout(new Error("obsolete snapshot layout")));
    expect(screen.getByRole("heading", { name: "Canonical board" })).toBeTruthy();
    expect(sockets[0]!.close).not.toHaveBeenCalled();
    expect(writes).toBe(1);
  } finally { load.mockRestore(); }
});

it("connected role queries enforce document-wide uniqueness", () => {
  const local = document.createElement("section");
  local.innerHTML = '<button>Commit draft</button><div role="alert">Draft retained</div>';
  document.body.append(local);
  const queries = connectedQueries(local);
  expect(queries.getByRole("button", { name: "Commit draft" })).toBe(local.firstElementChild);
  expect(queries.getByRole("alert")).toBe(local.lastElementChild);
  const outside = document.createElement("section");
  outside.innerHTML = local.innerHTML;
  document.body.append(outside);
  expect(() => queries.getByRole("button", { name: "Commit draft" })).toThrow(/multiple elements/i);
  expect(() => queries.getByRole("alert")).toThrow(/multiple elements/i);
  outside.remove();
  local.remove();

  const board = document.createElement("section");
  board.innerHTML = '<div role="toolbar" aria-label="Board editing"><button>Edit text</button></div>';
  const editor = document.createElement("section");
  editor.innerHTML = '<div role="region" aria-label="Teams text editor"><button>Save text</button></div>';
  document.body.append(board, editor);
  const edit = board.querySelector("button")!;
  const save = editor.querySelector("button")!;
  expect(conflictEditTextButton(board)).toBe(edit);
  expect(conflictSaveTextButton()).toBe(save);
  const duplicates = document.createElement("section");
  duplicates.innerHTML = '<button>Edit text</button><button>Save text</button>';
  document.body.append(duplicates);
  // Both shared owning actions must reject the same accessible name anywhere
  // in the document. Soft assertions still fail the test and exercise both.
  expect.soft(() => conflictEditTextButton(board)).toThrow(/multiple elements/i);
  expect.soft(() => conflictSaveTextButton()).toThrow(/multiple elements/i);
  edit.remove();
  save.remove();
  expect(() => conflictEditTextButton(board)).toThrow();
  expect(() => conflictSaveTextButton()).toThrow();
  duplicates.remove();
  board.remove();
  editor.remove();
});
