// @vitest-environment jsdom
/// <reference types="vite/client" />
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TeamsCanvasSessionView, type TeamsCanvasSnapshot } from "../../../src/web/teams-canvas.js";
import { createTeamsSession } from "../../../src/web/teams-session.js";
const modules = import.meta.glob("../../../src/web/teams-canvas.tsx", { eager: true });
const Canvas = (modules["../../../src/web/teams-canvas.tsx"] as typeof import("../../../src/web/teams-canvas.js") | undefined)?.TeamsCanvas;
afterEach(cleanup);

const note = { id: "sticky", boardId: "board", kind: "sticky", text: "One", x: 0, y: 0,
  width: 200, height: 200, colour: "yellow", creationAspectRatio: { a: 1, b: 1 }, version: "1", fields: [] } as const;
const text = { id: "text", boardId: "board", kind: "text", text: "<img src=x onerror=alert(1)>\n\nLast\n",
  x: 300, y: 0, width: 100, height: 96, version: "2", fields: [] } as const;
const snapshot: TeamsCanvasSnapshot = {
  contract: "teams-v1",
  board: { boardId: "board", teamId: "team", title: "Team canvas", lifecycle: "live", lifecycleRevision: "3" },
  snapshotRevision: "4", eventCursor: "9", deleted: [], objects: [note, text], connectors: [{
    id: "edge", boardId: "board", start: { kind: "attached", objectId: "sticky", anchor: { x: 1, y: 0.5 } },
    end: { kind: "attached", objectId: "text", anchor: { x: 0, y: 0.5 } },
    route: "straight", bends: [], width: 3, style: "dashed", startTip: "none", endTip: "open-arrow",
    lineJumps: true, zOrderKey: "10", version: "1", fields: [],
  }],
};

const view = (state = snapshot) => Canvas ? <Canvas snapshot={state} /> : null;

describe("Teams canvas snapshot view", () => {
  it("renders the real session view, labels gap recovery, and clears revoked content", () => {
    const boardId = "00000000-0000-4000-8000-000000000001";
    const teamId = "00000000-0000-4000-8000-000000000002";
    const session = createTeamsSession({ boardId, teamId }, {
      tabId: "00000000-0000-4000-8000-000000000003", proof: "inert-continuity",
    });
    const handle = session.open("teams-v1-dual-proof")!;
    session.subscribe(handle);
    const { rerender, container } = render(<TeamsCanvasSessionView view={session.view()} />);
    expect(screen.getByRole("status").textContent).toMatch(/waiting/i);
    session.receive(handle, {
      type: "subscription.ready", commandProof: "inert-command",
      connectionId: "live", writerEpoch: "1", eventCursor: "9",
    });
    expect(session.installSnapshot(handle, {
      ...snapshot, board: { ...snapshot.board, boardId, teamId }, connectors: [],
      objects: [{ ...note, boardId, id: "00000000-0000-4000-8000-000000000004" }],
    }, true)).toBe(true);
    rerender(<TeamsCanvasSessionView view={session.view()} />);
    expect(screen.getByRole("button", { name: "Select sticky One" })).toBeTruthy();
    expect(container.textContent).not.toContain("inert-command");
    session.receive(handle, { type: "resync.required", reason: "backpressure", eventCursor: "12" });
    rerender(<TeamsCanvasSessionView view={session.view()} />);
    expect(screen.getByText("Refreshing board. Edits remain unavailable.")).toBeTruthy();
    session.receive(handle, { type: "authority.invalidated", reason: "session" });
    rerender(<TeamsCanvasSessionView view={session.view()} />);
    expect(screen.queryByRole("button", { name: "Select sticky One" })).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/unavailable/i);
  });
  it("renders literal multiline object text without markup or unqualified reflow", () => {
    const { container } = render(view());
    const preview = screen.getByLabelText("Read selected object");
    fireEvent.click(screen.getByRole("button", { name: "Select text object" }));
    expect(preview.textContent).toBe(text.text);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByLabelText("Text placement")).toBeTruthy();
  });
  it("renders current same-board connector geometry and its accessible endpoints", () => {
    const { container } = render(view());
    expect(container.querySelector("path[data-connector-id='edge']")?.getAttribute("data-route")).toBe("M 200 100 L 223 100 L 277 48 L 300 48");
    expect(screen.getByText("Sticky One to text object")).toBeTruthy();
  });
  it("tracks local multiselection and Escape without moving focus", () => {
    render(view());
    const sticky = screen.getByRole("button", { name: "Select sticky One" });
    const label = screen.getByRole("button", { name: "Select text object" });
    fireEvent.click(sticky);
    fireEvent.click(label, { shiftKey: true });
    expect(sticky.getAttribute("aria-pressed")).toBe("true");
    expect(label.getAttribute("aria-pressed")).toBe("true");
    label.focus();
    fireEvent.keyDown(label, { key: "Escape" });
    expect(label.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(label);
  });
  it("keeps unsupported edits visibly disabled and does not claim a save", () => {
    render(view());
    fireEvent.click(screen.getByRole("button", { name: "Select sticky One" }));
    for (const name of ["Edit text", "Increase size", "Reduce size", "Duplicate", "Delete", "Undo", "Redo"])
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    const field = screen.getByRole("region", { name: "Team canvas" });
    fireEvent.keyDown(field, { key: "ArrowRight" });
    expect(screen.getByRole("status").textContent).toMatch(/read-only/i);
    expect(within(field).queryByText(/^Saved$/)).toBeNull();
  });
  it("leaves composing and focused reader key events unclaimed", () => {
    render(view());
    fireEvent.click(screen.getByRole("button", { name: "Select sticky One" }));
    const preview = screen.getByLabelText("Read selected object");
    expect(fireEvent.keyDown(preview, { key: "Escape" })).toBe(true);
    expect(fireEvent.keyDown(screen.getByRole("region", { name: "Team canvas" }), { key: "Escape", isComposing: true })).toBe(true);
    expect(screen.getByRole("button", { name: "Select sticky One" }).getAttribute("aria-pressed")).toBe("true");
  });
  it("drops nonlive and out-of-scope data including dangling links", () => {
    const { container, rerender } = render(view({
      ...snapshot, objects: [note, { ...text, boardId: "different" }],
    }));
    expect(screen.queryByRole("button", { name: "Select text object" })).toBeNull();
    expect(container.querySelector("[data-connector-id]")).toBeNull();
    rerender(view({ ...snapshot, board: { ...snapshot.board, lifecycle: "deleted" } }));
    expect(screen.queryByRole("button", { name: "Select sticky One" })).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/unavailable/i);
  });
  it("does not carry snapshot selection or viewport ownership to another board", () => {
    const { rerender } = render(view());
    fireEvent.click(screen.getByRole("button", { name: "Select sticky One" }));
    rerender(view({ ...snapshot, board: { ...snapshot.board, boardId: "other" },
      objects: [{ ...note, boardId: "other" }], connectors: [] }));
    expect(screen.getByRole("button", { name: "Select sticky One" }).getAttribute("aria-pressed")).toBe("false");
  });
  it("does not restore a selected item automatically after it vanishes from the snapshot", () => {
    const { rerender } = render(view());
    fireEvent.click(screen.getByRole("button", { name: "Select sticky One" }));
    rerender(view({ ...snapshot, objects: [text] }));
    expect(screen.queryByRole("button", { name: "Select sticky One" })).toBeNull();
    rerender(view());
    expect(screen.getByRole("button", { name: "Select sticky One" }).getAttribute("aria-pressed")).toBe("false");
  });
  it("pans with no selection and keeps the acknowledged object position", () => {
    const { container } = render(view());
    const surface = screen.getByRole("region", { name: "Team canvas" });
    fireEvent.keyDown(surface, { key: "ArrowRight" });
    expect(container.querySelector<HTMLElement>(".teams-snapshot-world")?.style.transform).toBe("translate(-10px, 0px)");
    expect(screen.getByRole("button", { name: "Select sticky One" }).closest("article")?.style.transform).toBe("translate(0px, 0px)");
  });
  it("renders a jump only on the higher crossing connector", () => {
    const base = snapshot.connectors[0]!;
    const { container } = render(view({
      ...snapshot, connectors: [{
        ...base, id: "lower", zOrderKey: "1",
        start: { kind: "free", point: { x: 50, y: 0 } },
        end: { kind: "free", point: { x: 50, y: 100 } },
      }, {
        ...base, id: "upper", zOrderKey: "2",
        start: { kind: "free", point: { x: 0, y: 50 } },
        end: { kind: "free", point: { x: 100, y: 50 } },
      }],
    }));
    expect(container.querySelector("[data-connector-id='lower']")?.getAttribute("data-route")).not.toContain(" Q ");
    expect(container.querySelector("[data-connector-id='upper']")?.getAttribute("data-route"))
      .toBe("M 0 50 L 40 50 Q 50 30 60 50 L 100 50");
  });
});
