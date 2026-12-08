// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { webcrypto } from "node:crypto";

import { TeamsBoardTransport as Panel } from "../../../src/web/teams-transport.js";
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
  expect(Panel).toBeTypeOf("function");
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
const objectId = "00000000-0000-4000-8000-000000000004";
const head = "00000000-0000-4000-8000-000000000005";
const position = { id: objectId, field: "position", revision: "2", head };
const note = { id: objectId, boardId, kind: "sticky", text: "Current note", x: 0, y: 0,
  width: 100, height: 100, colour: "blue", creationAspectRatio: { a: 1, b: 1 }, version: "2",
  fields: [position, { ...position, field: "size" }, { ...position, field: "text" }] };
const lease = { leaseId: head, token: "lease-fixture", connectionId: ready.connectionId, writerEpoch: "1" };
const leaseGrant = { objectId, proof: lease, serverTime: "2026-01-01T00:00:00Z", expiresAt: "2026-01-01T00:00:30Z" };

it.each([390, 1280])("retains the Saved row and hides the duplicate global pill only for the fullscreen editor (%i)", async (width) => {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", 900);
  let committed = false;
  const updated = { ...note, text: "Saved draft", version: "3",
    fields: note.fields.map((field) => field.field === "text" ? { ...field, revision: "3" } : field) };
  fixture([note], (path, init) => {
    if (path.endsWith("/leases")) return Response.json(leaseGrant);
    if (path.endsWith("/commands")) {
      const command = JSON.parse(String(init?.body));
      committed = true;
      return Response.json({ status: "committed", operationId: command.operationId, eventCursor: "1",
        affectedIds: [objectId], historyActionId: head });
    }
    if (path.endsWith("/snapshot") && committed) return Response.json({ contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
      board: { boardId, teamId, title: "Canonical board", lifecycle: "live", lifecycleRevision: "4" },
      snapshotRevision: "1", eventCursor: "1", objects: [updated], connectors: [], deleted: [] });
    return undefined;
  }, [], true);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0]!.onopen?.(); sockets[0]!.frame(ready); });
  await screen.findByRole("heading", { name: "Canonical board" });
  const target = screen.getByRole("button", { name: "Select sticky Current note" });
  fireEvent.click(target);
  fireEvent.doubleClick(target);
  const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Text draft" });
  await waitFor(() => expect(input.readOnly).toBe(false));
  fireEvent.change(input, { target: { value: "Saved draft" } });
  const statusSelector = width === 390 ? ".mobile-save-status" : ".teams-save-pill output";
  await waitFor(() => expect(document.querySelector(statusSelector)?.textContent).toBe("Saved"));
  if (width === 390) {
    const dialog = screen.getByRole("dialog", { name: "Mobile sticky editor" });
    expect(dialog.querySelector(".mobile-sticky-actions .mobile-save-status")?.textContent).toBe("Saved");
    expect(document.querySelector(".teams-save-controls")).toBeNull();
  } else {
    const controls = document.querySelector(".teams-save-controls");
    expect(controls).not.toBeNull();
    expect(within(controls as HTMLElement).getByText("Saved")).toBeTruthy();
    expect(document.querySelector(".mobile-sticky-actions")).toBeNull();
  }
});
