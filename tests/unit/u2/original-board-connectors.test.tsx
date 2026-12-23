// @vitest-environment jsdom
import React from "react";
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TeamsCanvas, TeamsCanvasSessionView, type TeamsCanvasSnapshot } from "../../../src/web/teams-canvas.js";

import { snapshotSchema } from "../../../src/collaboration/teams-protocol.js";

const boardId = "00000000-0000-4000-8000-000000000001";
function note(id: string, text: string, x: number): TeamsCanvasSnapshot["objects"][number] {
  return { id, boardId, kind: "sticky", x, y: 0, text, colour: "yellow", version: "1", width: 100, height: 100,
    creationAspectRatio: { a: 1, b: 1 }, fields: ["position", "colour", "text", "size"].map((field) => ({ id, field, revision: "1", head: "fixture" })) };
}
const snapshot: TeamsCanvasSnapshot = {
  contract: "teams-v1", board: { boardId, teamId: "00000000-0000-4000-8000-000000000002",
    lifecycle: "live", lifecycleRevision: "1", title: "Fixture" },
  snapshotRevision: "1", eventCursor: "1", connectors: [], deleted: [],
  objects: [note("00000000-0000-4000-8000-000000000003", "Alpha", 0), note("00000000-0000-4000-8000-000000000004", "Beta", 300)],
};

function mount() {
  const command = vi.fn();
  const view = render(<TeamsCanvas snapshot={snapshot} onConnector={command} boardShell />);
  return { command, ...view, canvas: screen.getByTestId("canvas") };
}

function startAtAlpha() {
  const source = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.mouseEnter(source);
  const starter = screen.getByRole("button", { name: "Start connection from sticky Alpha, right" });
  fireEvent.click(starter);
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("keeps the mounted inline draft reachable when its peer geometry leaves the camera", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  try {
    const draft = { position: { x: 0, y: 0 }, width: 120, height: 80, content: <textarea aria-label="Draft" defaultValue="Composed input" /> };
    const view = render(<TeamsCanvas snapshot={snapshot} boardShell boardDraft={draft} />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft" });
    input.focus();
    input.setSelectionRange(0, 8);
    const frame = input.closest<HTMLElement>(".teams-original-draft")!;
    const before = frame.style.transform;
    const world = frame.closest<HTMLElement>(".teams-snapshot-world")!;
    const camera = world.style.transform;
    view.rerender(<TeamsCanvas snapshot={snapshot} boardShell boardDraft={{ ...draft, position: { x: 9000, y: 9000 } }} />);
    expect(screen.getByRole("textbox", { name: "Draft" })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd).toBe(8);
    expect(world.style.transform).toBe(camera);
    const shift = parseFloat(frame.style.left);
    expect(shift).toBeLessThan(-8000);
    expect(frame.style.transform).not.toBe(before);
  } finally {
    width.mockRestore();
    height.mockRestore();
  }
});

it("leaves wheel input over an inline editor on its native scroll surface", () => {
  const draft = { position: { x: 0, y: 0 }, width: 120, height: 80, content: <textarea aria-label="Draft" /> };
  const view = render(<TeamsCanvas snapshot={snapshot} boardShell boardDraft={draft} />);
  const world = view.container.querySelector<HTMLElement>(".teams-snapshot-world")!;
  const camera = world.style.transform;
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 1, ctrlKey: true });
  fireEvent(screen.getByRole("textbox", { name: "Draft" }), wheel);
  expect(wheel.defaultPrevented).toBe(false);
  expect(world.style.transform).toBe(camera);
});

it("anchors the first end, follows the pointer, snaps on hover and submits once on confirmation", () => {
  const { command, canvas } = mount();
  startAtAlpha();
  expect(command).not.toHaveBeenCalled();
  fireEvent.mouseMove(canvas, { clientX: 191, clientY: 60 });
  expect(screen.getByTestId("connector-preview").getAttribute("d")).toBe("M 100 50 L 191 50 L 191 60");
  const target = screen.getByRole("button", { name: "Select sticky Beta" });
  fireEvent.mouseEnter(target);
  expect(screen.getByTestId("connector-preview").getAttribute("d")).toBe("M 100 50 L 300 50");
  fireEvent.click(target);
  fireEvent.click(target);
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  expect(command).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ kind: "create-connector", connector: expect.objectContaining({
    route: "elbow", bends: [],
    start: { kind: "attached", objectId: snapshot.objects[0]!.id, anchor: { x: 1, y: 0.5 } },
    end: { kind: "attached", objectId: snapshot.objects[1]!.id, anchor: { x: 0, y: 0.5 } },
  }) }));
});

it("keeps focus in the board after a mouse starts a connector so Escape cancels", () => {
  const { command } = mount();
  const source = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.mouseEnter(source);
  const starter = screen.getByRole("button", { name: "Start connection from sticky Alpha, right" });
  starter.focus();
  fireEvent.click(starter, { detail: 1 });
  expect(document.activeElement).toBe(source);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("leaves selection and pan available and cancels the preview on Escape or an empty canvas click", () => {
  const { command, canvas } = mount();
  startAtAlpha();
  fireEvent.keyDown(canvas, { key: "Escape" });
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  startAtAlpha();
  fireEvent.click(canvas);
 expect(screen.queryByTestId("connector-preview")).toBeNull();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Hand" }));
  fireEvent.mouseEnter(screen.getByRole("button", { name: "Select sticky Alpha" }));
  expect(screen.queryByRole("button", { name: /Start connection/ })).toBeNull();
});

it("uses keyboard-focus and tap selection to expose starters, with Enter or tap to confirm", () => {
  const { command } = mount();
  const source = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.focus(source);
  fireEvent.click(screen.getByRole("button", { name: "Start connection from sticky Alpha, right" }));
  const target = screen.getByRole("button", { name: "Select sticky Beta" });
  fireEvent.focus(target);
  fireEvent.keyDown(target, { key: "Enter" });
  expect(command).toHaveBeenCalledTimes(1);
  fireEvent.blur(source);
  fireEvent.click(source);
  expect(screen.getByRole("button", { name: "Start connection from sticky Alpha, right" })).toBeTruthy();
});

it("keeps text resize grips and connection starters independently reachable", () => {
  const textId = "00000000-0000-4000-8000-000000000006";
  const text = { id: textId, boardId, kind: "text" as const, x: 150, y: 150, width: 40, height: 24,
    version: "1", text: "Short", fields: ["position", "size", "text"].map((field) =>
      ({ id: textId, field, revision: "1", head: "fixture" })) };
  render(<TeamsCanvas snapshot={{ ...snapshot, objects: [...snapshot.objects, text] }} boardShell
    onConnector={vi.fn()} onResize={vi.fn()} />);
  const source = screen.getByRole("button", { name: "Select text object" });
  fireEvent.click(source);
  expect(screen.getByRole("button", { name: "Resize right" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start connection from text object, right" })).toBeNull();
  expect(screen.getByRole("button", { name: "Start connection from text object, top" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Connection" }));
  expect(screen.queryByRole("button", { name: "Resize right" })).toBeNull();
  expect(screen.getByRole("button", { name: "Start connection from text object, right" })).toBeTruthy();
});

it("marks the standalone starter for exterior placement while keeping its canonical edge anchor at zoom", () => {
  const text = { id: "00000000-0000-4000-8000-000000000006", boardId, kind: "text" as const,
    x: 150, y: 150, width: 45, height: 24, version: "1", text: "AAAA", fields: [] };
  const command = vi.fn();
  render(<TeamsCanvas snapshot={{ ...snapshot, objects: [...snapshot.objects, text] }} boardShell onConnector={command} />);
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  const source = screen.getByRole("button", { name: "Select text object" });
  fireEvent.mouseEnter(source);
  const port = screen.getByRole("button", { name: "Start connection from text object, left" });
  port.focus();
  expect(document.activeElement).toBe(port);
  expect(port.getAttribute("data-anchor-side")).toBe("left");
  expect(port.style.left).toBe("0%");
  fireEvent.click(port);
  expect(screen.getByTestId("connector-preview").getAttribute("d")).toBe("M 150 162 L 150 162");
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Alpha" }));
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ connector: expect.objectContaining({
    start: { kind: "attached", objectId: text.id, anchor: { x: 0, y: 0.5 } },
  }) }));
});

it("cancels an in-progress connection when the originating cut changes", () => {
  const { command, rerender } = mount();
  startAtAlpha();
  const changed = { ...snapshot, objects: snapshot.objects.slice(0, 1), snapshotRevision: "2" };
  rerender(<TeamsCanvas snapshot={changed} onConnector={command} boardShell />);
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("uses the board toolbar for sticky and text placement, and colours only the selected sticky", () => {
  const addSticky = vi.fn(), addText = vi.fn(), colour = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onAddSticky={addSticky} onAddText={addText} onStickyColour={colour} />);
  const canvas = screen.getByTestId("canvas");
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  fireEvent.click(canvas, { clientX: 88, clientY: 107 });
  expect(addSticky).toHaveBeenCalledWith({ x: 88, y: 107 });
  fireEvent.keyDown(canvas, { key: "t" });
  fireEvent.click(canvas, { clientX: 120, clientY: 52 });
  expect(addText).toHaveBeenCalledWith({ x: 120, y: 52 });
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Beta" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Pink" }));
  expect(colour).toHaveBeenCalledWith(snapshot.objects[1]!.id, "pink");
  expect(colour).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("list", { name: "Board objects" })).toBeNull();
});

it("converts pointer coordinates through keyboard pan and zoom, and unsnaps on hover leave", () => {
  const { command, canvas } = mount();
  fireEvent.keyDown(canvas, { key: "ArrowRight" });
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  startAtAlpha();
  fireEvent.mouseMove(canvas, { clientX: 100, clientY: 55 });
  expect(screen.getByTestId("connector-preview").getAttribute("d")).toBe("M 100 50 L 100 50");
  const target = screen.getByRole("button", { name: "Select sticky Beta" });
  fireEvent.mouseEnter(target);
  expect(screen.getByTestId("connector-preview").getAttribute("d")).toBe("M 100 50 L 300 50");
  fireEvent.mouseLeave(target);
  expect(screen.getByTestId("connector-preview").getAttribute("d")).toBe("M 100 50 L 100 50");
  expect(command).not.toHaveBeenCalled();
});

const linkId = "00000000-0000-4000-8000-000000000010";
const gamma = note("00000000-0000-4000-8000-000000000005", "Gamma", 600);
const connected: TeamsCanvasSnapshot = {
  ...snapshot,
  objects: [...snapshot.objects, gamma],
  connectors: [{ id: linkId, boardId,
    start: { kind: "attached", objectId: snapshot.objects[0]!.id, anchor: { x: 1, y: 0.5 } },
    end: { kind: "attached", objectId: snapshot.objects[1]!.id, anchor: { x: 0, y: 0.5 } },
    width: 3, style: "solid", startTip: "none", endTip: "open-arrow", lineJumps: true,
    route: "straight", bends: [], zOrderKey: "0", version: "1", fields: [] }],
};

const dragEvent = (type: string, x: number, y: number, pointerId = 7) =>
  Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }), { pointerId, pointerType: "mouse" });

it("previews a dragged starter and creates one default elbow only when dropped on an existing target", () => {
  const { command } = mount();
  fireEvent.mouseEnter(screen.getByRole("button", { name: "Select sticky Alpha" }));
  const start = screen.getByRole("button", { name: "Start connection from sticky Alpha, right" });
  fireEvent(start, dragEvent("pointerdown", 100, 50));
  fireEvent(start, dragEvent("pointermove", 320, 65));
  expect(screen.getByTestId("connector-preview").getAttribute("stroke-dasharray")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Select sticky Beta" }).closest("article")?.getAttribute("data-connection-target"))
    .toBe("true");
  expect(command).not.toHaveBeenCalled();
  fireEvent(start, dragEvent("pointerup", 320, 65));
  expect(command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "create-connector",
    connector: expect.objectContaining({ route: "elbow", bends: [] }) }));
});

it("materializes an automatic elbow with three stored bends through one route edit", () => {
  const command = vi.fn();
  const elbow = { ...connected, objects: [connected.objects[0]!, { ...connected.objects[1]!, y: 200 }, gamma],
    connectors: [{ ...connected.connectors[0]!, route: "elbow" as const,
      end: { ...connected.connectors[0]!.end, anchor: { x: 0.5, y: 0 } } }] };
  render(<TeamsCanvas snapshot={elbow} onConnector={command} boardShell />);
  fireEvent.click(screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" }));
  const grip = screen.getByRole("button", { name: "Elbow segment 0" });
  fireEvent(grip, dragEvent("pointerdown", 225, 50));
  fireEvent(grip, dragEvent("pointermove", 225, 82));
  expect(screen.getAllByTestId("elbow-preview-grip").map((handle) => [handle.style.left, handle.style.top]))
    .toEqual([["162.5px", "50px"], ["225px", "66px"], ["287.5px", "82px"], ["350px", "141px"]]);
  expect(command).not.toHaveBeenCalled();
  fireEvent(grip, dragEvent("pointerup", 225, 82));
  expect(command).toHaveBeenCalledExactlyOnceWith({
    kind: "edit-connector", id: linkId, change: { field: "route", route: "elbow",
      bends: [{ x: 225, y: 50 }, { x: 225, y: 82 }, { x: 350, y: 82 }] },
  });
});

it("projects a held Straight bend across visible and hit routes before one release write", () => {
  const command = vi.fn();
  const straight = { ...connected, connectors: [{ ...connected.connectors[0]!,
    route: "straight" as const, bends: [{ x: 200, y: 100 }] }] };
  const { container } = render(<TeamsCanvas snapshot={straight} onConnector={command} boardShell />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  fireEvent.keyDown(link, { key: "Enter" });
  const bend = screen.getByRole("button", { name: "Bend 1" });
  const canonical = link.getAttribute("d");
  fireEvent(bend, dragEvent("pointerdown", 200, 100));
  fireEvent(bend, dragEvent("pointermove", 220, 125));
  expect(link.getAttribute("d")).toContain("L 220 125");
  expect(bend.style.left).toBe("220px");
  expect(container.querySelector(`[data-connector-id="${linkId}"][aria-hidden="true"]`)?.getAttribute("data-route"))
    .toBe(link.getAttribute("d"));
  expect(command).not.toHaveBeenCalled();
  fireEvent(bend, dragEvent("pointercancel", 220, 125));
  fireEvent(bend, dragEvent("pointerup", 220, 125));
  expect(link.getAttribute("d")).toBe(canonical);
  expect(command).not.toHaveBeenCalled();
  fireEvent(bend, dragEvent("pointerdown", 200, 100));
  fireEvent(bend, dragEvent("pointermove", 220, 125));
  fireEvent(bend, dragEvent("pointerup", 220, 125));
  expect(command).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledWith(expect.objectContaining({
    kind: "edit-connector", change: { field: "route", route: "straight", bends: [{ x: 220, y: 125 }] },
  }));
});

it("moves an interior elbow segment in both rendered paths before writing on release", () => {
  const command = vi.fn();
  const elbow = { ...connected, objects: [connected.objects[0]!, { ...connected.objects[1]!, y: 200 }, gamma],
    connectors: [{ ...connected.connectors[0]!, route: "elbow" as const,
      bends: [{ x: 200, y: 50 }, { x: 200, y: 150 }, { x: 300, y: 150 }] }] };
  const { container } = render(<TeamsCanvas snapshot={elbow} onConnector={command} boardShell />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  fireEvent.keyDown(link, { key: "Enter" });
  const segment = screen.getByRole("button", { name: "Elbow segment 1" });
  fireEvent(segment, dragEvent("pointerdown", 200, 100));
  fireEvent(segment, dragEvent("pointermove", 220, 100));
  expect(link.getAttribute("d")).toBe("M 100 50 L 220 50 L 220 150 L 300 150 L 300 200");
  expect(container.querySelector(`[data-connector-id="${linkId}"][aria-hidden="true"]`)?.getAttribute("data-route"))
    .toBe(link.getAttribute("d"));
  expect(command).not.toHaveBeenCalled();
  fireEvent(segment, dragEvent("pointerup", 220, 100));
  expect(command).toHaveBeenCalledTimes(1);
});

it("moves the held object, selection and attached visible and hit paths before drop", () => {
  let previewFrame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { previewFrame = callback; return 1; }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const onMove = vi.fn();
  const { container } = render(<TeamsCanvas snapshot={connected} onMove={onMove} onResize={vi.fn()} boardShell />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const pointer = (type: string, clientX: number, clientY: number, pointerId = 1) =>
    Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }), { pointerId });
  fireEvent(alpha, pointer("pointerdown", 10, 10));
  fireEvent(alpha, pointer("pointermove", 13, 10));
  expect(alpha.closest("article")?.style.transform).toBe("translate(0px, 0px)");
  fireEvent(alpha, pointer("pointermove", 45.2, 35.3, 2));
  expect(onMove).not.toHaveBeenCalled();
  fireEvent(alpha, pointer("pointermove", 45.2, 35.3));
  act(() => previewFrame?.(0));
  expect(alpha.closest("article")?.style.transform).toBe("translate(35.25px, 25.25px)");
  expect(screen.getByRole("button", { name: "Resize top left" }).style.left).toBe("35.25px");
  expect(Array.from(container.querySelectorAll(`path[data-connector-id="${linkId}"]`), (path) => path.getAttribute("data-route") ?? path.getAttribute("d")))
    .toEqual(["M 135.25 75.25 L 158.25 75.25 L 277 50 L 300 50", "M 135.25 75.25 L 158.25 75.25 L 277 50 L 300 50"]);
  expect(onMove).not.toHaveBeenCalled();
  expect(connected.objects[0]).toMatchObject({ x: 0, y: 0 });
  fireEvent(alpha, pointer("pointerup", 45.2, 35.3));
  expect(onMove).toHaveBeenCalledExactlyOnceWith({ ids: [connected.objects[0]!.id], dx: 35.25, dy: 25.25 });
});

it("restores held geometry on Escape and ignores the late release", () => {
  let previewFrame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { previewFrame = callback; return 1; }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const onMove = vi.fn();
  render(<TeamsCanvas snapshot={connected} onMove={onMove} boardShell />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const pointer = (type: string, clientX: number) =>
    Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX }), { pointerId: 1 });
  fireEvent(alpha, pointer("pointerdown", 10));
  fireEvent(alpha, pointer("pointermove", 40));
  act(() => previewFrame?.(0));
  expect(alpha.closest("article")?.style.transform).toBe("translate(30px, 0px)");
  fireEvent.keyDown(alpha, { key: "Escape" });
  expect(alpha.closest("article")?.style.transform).toBe("translate(0px, 0px)");
  fireEvent(alpha, pointer("pointerup", 40));
  expect(onMove).not.toHaveBeenCalled();
});

it("uses one group delta at non-default pan and zoom without overwriting a replacement cut", () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { frame = callback; return 1; }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const onMove = vi.fn();
  const beta = connected.objects[1]!;
  const current = { ...connected, objects: [connected.objects[0]!,
    { id: beta.id, boardId, kind: "text" as const, x: beta.x, y: beta.y, width: beta.width, height: 24,
      version: beta.version, text: beta.text, fields: beta.fields }],
    connectors: connected.connectors.map((item) => ({ ...item, route: "elbow" as const })) };
  const { container, rerender } = render(<TeamsCanvas snapshot={current} onMove={onMove} boardShell />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const text = screen.getByRole("button", { name: "Select text object" });
  const views = () => Array.from(container.querySelectorAll(`path[data-connector-id="${linkId}"]`))
    .map((path) => path.getAttribute("data-route") ?? path.getAttribute("d"));
  const before = views();
  fireEvent.keyDown(screen.getByTestId("canvas"), { key: "ArrowLeft" });
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  fireEvent.click(alpha);
  fireEvent.click(text, { shiftKey: true });
  const pointer = (type: string, clientX: number, clientY: number) =>
    Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }), { pointerId: 1 });
  fireEvent(text, pointer("pointerdown", 30, 30));
  fireEvent(text, pointer("pointermove", 42.1, 40.9));
  act(() => frame?.(0));
  expect(alpha.closest("article")?.style.transform).toBe("translate(11px, 10px)");
  expect(text.closest("article")?.style.transform).toBe("translate(311px, 10px)");
  expect(screen.getByTestId("group-selection-bounds").style.left).toBe("11px");
  expect(views()).toEqual(["M 111 60 L 288 60 L 288 22 L 311 22", "M 111 60 L 288 60 L 288 22 L 311 22"]);
  expect(onMove).not.toHaveBeenCalled();
  fireEvent(text, pointer("pointermove", 55, 55));
  rerender(<TeamsCanvas snapshot={{ ...current, eventCursor: "2" }} onMove={onMove} boardShell />);
  act(() => frame?.(0));
  expect(views()).toEqual(before);
  fireEvent(text, pointer("pointerup", 55, 55));
  expect(onMove).not.toHaveBeenCalled();
});

it("keeps the Line jumps menu choice focused and guarded while a write is pending", () => {
  const command = vi.fn();
  const view = render(<TeamsCanvas snapshot={connected} onConnector={command} boardShell />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  link.focus();
  fireEvent.keyDown(link, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Route" }));
  const choice = screen.getByRole("menuitemcheckbox", { name: "Line jumps" });
  expect(choice.getAttribute("aria-checked")).toBe("true");
  choice.focus();
  fireEvent.click(choice);
  expect(command).toHaveBeenCalledExactlyOnceWith({
    kind: "edit-connector", id: linkId, change: { field: "appearance", lineJumps: false },
  });
  view.rerender(<TeamsCanvas snapshot={connected} boardShell />);
  expect(document.activeElement).toBe(choice);
  expect(choice.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(choice);
  expect(command).toHaveBeenCalledTimes(1);
});

it("exposes a selected connection's endpoint for direct drag and follows its attached notes", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const command = vi.fn();
  const { rerender } = render(<TeamsCanvas snapshot={connected} onConnector={command} boardShell />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  expect(link.getAttribute("d")).toBe("M 100 50 L 300 50");
  fireEvent.click(link);
  const handle = screen.getByRole("button", { name: "End endpoint" });
  fireEvent.pointerDown(handle, { button: 0, clientX: 300, clientY: 50 });
  fireEvent.pointerMove(handle, { clientX: 625, clientY: 75 });
  expect(link.getAttribute("d")).toBe("M 100 50 L 123 50 L 577 75 L 600 75");
  const painted = link.parentElement!.querySelector(`path[data-connector-id="${linkId}"][aria-hidden="true"]`);
  expect(painted?.getAttribute("stroke-dasharray")).toBe("8 5");
  expect(painted?.getAttribute("data-route")).toBe(link.getAttribute("d"));
  expect(handle.style.left).toBe("600px");
  expect(screen.getByRole("button", { name: "Select sticky Gamma" }).closest("article")?.getAttribute("data-connection-target"))
    .toBe("true");
  expect(command).not.toHaveBeenCalled();
  fireEvent.pointerUp(handle, { clientX: 625, clientY: 75 });
  expect(painted?.getAttribute("stroke-dasharray")).toBeNull();
  expect(command).toHaveBeenCalledExactlyOnceWith({ kind: "edit-connector", id: linkId,
    change: { field: "endpoints", start: connected.connectors[0]!.start,
      end: { kind: "attached", objectId: gamma.id, anchor: { x: 0.25, y: 0.75 } } } });
  const moved = { ...connected, objects: connected.objects.map((item, index) => index === 1 ? { ...item, x: 375 } : item) };
  rerender(<TeamsCanvas snapshot={moved} onConnector={command} boardShell />);
  expect(link.getAttribute("d")).toBe("M 100 50 L 375 50");
});

it("exposes elbow grips on selection and returns focus to the selected route", () => {
  const elbow = { ...connected, objects: [connected.objects[0]!, { ...connected.objects[1]!, y: 200 }, gamma],
    connectors: [{ ...connected.connectors[0]!, route: "elbow" as const,
      bends: [{ x: 200, y: 50 }, { x: 200, y: 150 }, { x: 300, y: 150 }] }] };
  render(<TeamsCanvas snapshot={elbow} onConnector={vi.fn()} boardShell />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  fireEvent.click(link);
  expect(screen.getByRole("button", { name: "Elbow segment 0" }).hasAttribute("disabled")).toBe(false);
  expect(screen.queryByRole("button", { name: "Connector actions" })).toBeNull();
  fireEvent.keyDown(link, { key: "Enter" });
  const segment = screen.getByRole("button", { name: "Elbow segment 2" });
  fireEvent.keyDown(segment, { key: "Escape" });
  expect(screen.queryByRole("button", { name: "Connector actions" })).toBeNull();
  expect(document.activeElement).toBe(link);
  fireEvent.keyDown(link, { key: "Enter" });
  const menuSegment = screen.getByRole("button", { name: "Elbow segment 1" });
  menuSegment.focus();
  fireEvent.keyDown(menuSegment, { key: "ContextMenu" });
  expect(screen.getByRole("menu", { name: "Line options" })).toBeTruthy();
});

it("allows touch-style Connection palette activation and explicit endpoint retargeting without exposing object IDs", () => {
  const command = vi.fn();
  render(<TeamsCanvas snapshot={connected} onConnector={command} boardShell />);
  fireEvent.click(screen.getByRole("button", { name: "Connection" }));
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Beta" }));
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Gamma" }));
  expect(command).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" }));
  fireEvent.keyDown(screen.getByRole("button", { name: "End endpoint" }), { key: "Enter" });
  fireEvent.keyDown(screen.getByRole("button", { name: "Select sticky Gamma" }), { key: "Enter" });
  expect(command).toHaveBeenCalledTimes(2);
  expect(command.mock.lastCall?.[0]).toEqual(expect.objectContaining({ kind: "edit-connector", id: linkId }));
});

it("reserves mutation shortcuts while a connection is being created", () => {
  const onConnector = vi.fn(), onGroupEdit = vi.fn(), onMove = vi.fn(), onResize = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onConnector={onConnector} onGroupEdit={onGroupEdit}
    onMove={onMove} onResize={onResize} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.click(alpha);
  startAtAlpha();
  const canvas = screen.getByTestId("canvas");
  fireEvent.keyDown(alpha, { key: "Delete" });
  fireEvent.keyDown(canvas, { key: "Backspace" });
  fireEvent.keyDown(canvas, { key: "ArrowRight" });
  fireEvent.keyDown(canvas, { key: "ArrowUp", altKey: true });
  expect(onGroupEdit).not.toHaveBeenCalled();
  expect(onMove).not.toHaveBeenCalled();
  expect(onResize).not.toHaveBeenCalled();
  expect(onConnector).not.toHaveBeenCalled();
  expect(screen.getByTestId("connector-preview")).toBeTruthy();

  fireEvent.keyDown(canvas, { key: "Escape" });
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  fireEvent.keyDown(canvas, { key: "ArrowRight" });
  fireEvent.keyDown(canvas, { key: "ArrowUp", altKey: true });
  fireEvent.keyDown(alpha, { key: "Delete" });
  expect(onMove).toHaveBeenCalledTimes(1);
  expect(onResize).toHaveBeenCalledTimes(1);
  expect(onGroupEdit).toHaveBeenCalledExactlyOnceWith({ kind: "delete", ids: [snapshot.objects[0]!.id] });
});

it("reserves Delete on the canvas and SVG connector while choosing an endpoint", () => {
  const onConnector = vi.fn(), onGroupEdit = vi.fn();
  const linkFields = [{ id: linkId, field: "endpoints", revision: "1", head: "fixture" }];
  render(<TeamsCanvas snapshot={{ ...connected, connectors: [{ ...connected.connectors[0]!, fields: linkFields }] }}
    boardShell onConnector={onConnector} onGroupEdit={onGroupEdit} />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  fireEvent.click(link);
  fireEvent.keyDown(screen.getByRole("button", { name: "End endpoint" }), { key: "Enter" });
  const canvas = screen.getByTestId("canvas");
  fireEvent.keyDown(canvas, { key: "Backspace" });
  fireEvent.keyDown(link, { key: "Delete" });
  expect(onGroupEdit).not.toHaveBeenCalled();
  const gammaButton = screen.getByRole("button", { name: "Select sticky Gamma" });
  fireEvent.keyDown(gammaButton, { key: "Enter" });
  expect(onConnector).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "edit-connector", id: linkId }));
  fireEvent.keyDown(link, { key: "Delete" });
  expect(onGroupEdit).toHaveBeenCalledExactlyOnceWith({ kind: "delete", ids: [linkId] });
});

it("discards the preview on loss of editing authority even when the cut has not changed", () => {
  const { command, rerender } = mount();
  startAtAlpha();
  rerender(<TeamsCanvas snapshot={snapshot} boardShell />);
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Beta" }));
  rerender(<TeamsCanvas snapshot={snapshot} onConnector={command} boardShell />);
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Beta" }));
  expect(screen.queryByTestId("connector-preview")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("uses the same canvas selection for drag, text edit, duplicate, delete and history", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const onMove = vi.fn(), onGroupEdit = vi.fn(), onEdit = vi.fn(), Undo = vi.fn(), Redo = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onMove={onMove} onGroupEdit={onGroupEdit}
    onEdit={onEdit} history={{ Undo, Redo }} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const beta = screen.getByRole("button", { name: "Select sticky Beta" });
  fireEvent.click(alpha);
  fireEvent.click(beta, { shiftKey: true });
  fireEvent.pointerDown(alpha, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerUp(alpha, { clientX: 45, clientY: 35 });
  const ids = snapshot.objects.map(({ id }) => id);
  expect(onMove).toHaveBeenCalledExactlyOnceWith({ ids, dx: 35, dy: 25 });
  expect(fireEvent.keyDown(alpha, { ctrlKey: true, key: "d" })).toBe(true);
  expect(fireEvent.keyDown(alpha, { ctrlKey: true, shiftKey: true, key: "d" })).toBe(true);
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Alpha" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate (2)" }));
  fireEvent.keyDown(alpha, { key: "Delete" });
  expect(onGroupEdit.mock.calls).toEqual([[{ kind: "duplicate", ids }], [{ kind: "delete", ids }]]);
  fireEvent.doubleClick(beta);
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[1]!.id);
  fireEvent.keyDown(alpha, { ctrlKey: true, key: "z" });
  fireEvent.keyDown(alpha, { ctrlKey: true, shiftKey: true, key: "z" });
  expect(Undo).toHaveBeenCalledTimes(1);
  expect(Redo).toHaveBeenCalledTimes(1);
});

it("places an accessible sticky at viewport center from the N and Enter shortcuts", () => {
  const add = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onAddSticky={add} />);
  const canvas = screen.getByTestId("canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
    left: 40, top: 20, width: 600, height: 400, right: 640, bottom: 420, x: 40, y: 20, toJSON: () => ({}),
  });
  fireEvent.keyDown(canvas, { key: "n" });
  fireEvent.keyDown(canvas, { key: "Enter" });
  expect(add).toHaveBeenCalledExactlyOnceWith({ x: 300, y: 200 });
});

it("gives the connection one wide interactive path and opens its settings by keyboard", async () => {
  render(<TeamsCanvas snapshot={connected} onConnector={vi.fn()} boardShell />);
  const [link] = screen.getAllByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  link!.focus();
  fireEvent.keyDown(link!, { key: "ContextMenu" });
  fireEvent.click(screen.getByRole("menuitem", { name: "Style" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "Width 3" })));
  expect(screen.getAllByRole("button", { name: "Connection from sticky Alpha to sticky Beta" })).toHaveLength(1);
  expect(Number(link!.getAttribute("stroke-width"))).toBeGreaterThanOrEqual(24);
});


it("keeps only the current board camera through recoverable reconnect and resets after authority loss", () => {
  const ready = { status: "ready", snapshot: snapshotSchema.parse(snapshot) } as const;
  const { container, rerender } = render(<TeamsCanvasSessionView view={ready} boardShell />);
  const world = () => (container.querySelector(".teams-snapshot-world") as HTMLElement | null)?.style.transform;
  fireEvent.keyDown(screen.getByTestId("canvas"), { key: "ArrowLeft" });
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(world()).toBe("translate(10px, 0px) scale(1.1)");
  rerender(<TeamsCanvasSessionView view={{ status: "reconnect", snapshot: null }} boardShell />);
  expect(screen.queryByRole("button", { name: "Select sticky Alpha" })).toBeNull();
  rerender(<TeamsCanvasSessionView view={ready} boardShell />);
  expect(world()).toBe("translate(10px, 0px) scale(1.1)");
  rerender(<TeamsCanvasSessionView view={{ status: "invalidated", snapshot: null }} boardShell />);
  rerender(<TeamsCanvasSessionView view={ready} boardShell />);
  expect(world()).toBe("translate(0px, 0px) scale(1)");
});

it("selects a stationary captured touch even when the browser emits no follow-up click", () => {
  const onMove = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onMove={onMove} />);
  const target = screen.getByRole("button", { name: "Select sticky Alpha" });
  const pointer = (type: string) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: 21, clientY: 30 }),
    { pointerId: 1, pointerType: "touch" },
  );
  fireEvent(target, pointer("pointerdown"));
  fireEvent(target, pointer("pointerup"));
  expect(target.getAttribute("aria-pressed")).toBe("true");
  expect(onMove).not.toHaveBeenCalled();
});

it("keeps a captured touch through unrelated pointer events without an extra move", () => {
  const onMove = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onMove={onMove} />);
  const target = screen.getByRole("button", { name: "Select sticky Alpha" });
  const pointer = (type: string, pointerId: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: 21, clientY: 30 }),
    { pointerId, pointerType: "touch" },
  );
  fireEvent(target, pointer("pointerdown", 1));
  fireEvent(target, pointer("pointerup", 2));
  fireEvent(target, pointer("pointercancel", 2));
  expect(target.getAttribute("aria-pressed")).toBe("false");
  fireEvent(target, pointer("pointerup", 1));
  expect(target.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(target);
  expect(target.getAttribute("aria-pressed")).toBe("true");
  expect(onMove).not.toHaveBeenCalled();
});

it("disarms a captured drag on a tool change or a superseding cut", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const onMove = vi.fn();
  const { rerender } = render(<TeamsCanvas snapshot={snapshot} boardShell onMove={onMove} />);
  const target = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.pointerDown(target, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.click(screen.getByRole("button", { name: "Hand" }));
  fireEvent.pointerUp(target, { clientX: 45, clientY: 35 });
  expect(onMove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Select" }));
  fireEvent.pointerDown(target, { button: 0, clientX: 10, clientY: 10 });
  rerender(<TeamsCanvas snapshot={{ ...snapshot, eventCursor: "2" }} boardShell onMove={onMove} />);
  fireEvent.pointerUp(target, { clientX: 45, clientY: 35 });
  expect(onMove).not.toHaveBeenCalled();
});

it("uses screen pixels for the touch drag threshold and world units for the move", () => {
  const onMove = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onMove={onMove} />);
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  const target = screen.getByRole("button", { name: "Select sticky Alpha" });
  const pointer = (type: string, x: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 30 }),
    { pointerId: 1, pointerType: "touch" },
  );
  fireEvent(target, pointer("pointerdown", 20));
  fireEvent(target, pointer("pointerup", 23));
  expect(onMove).not.toHaveBeenCalled();
  fireEvent(target, pointer("pointerdown", 20));
  fireEvent(target, pointer("pointerup", 31));
  expect(onMove).toHaveBeenCalledExactlyOnceWith({ ids: [snapshot.objects[0]!.id], dx: 10, dy: 0 });
});

it("promotes two eligible canvas touches to an anchored pinch and rebases the surviving finger", () => {
  const { container } = render(<TeamsCanvas snapshot={snapshot} boardShell />);
  const canvas = screen.getByTestId("canvas");
  const world = () => (container.querySelector(".teams-snapshot-world") as HTMLElement).style.transform;
  const pointer = (type: string, pointerId: number, x: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 30 }),
    { pointerId, pointerType: "touch" },
  );
  fireEvent(canvas, pointer("pointerdown", 1, 20));
  fireEvent(canvas, pointer("pointerdown", 2, 40));
  fireEvent(canvas, pointer("pointermove", 2, 60));
  expect(world()).toBe("translate(-20px, -30px) scale(2)");
  fireEvent(canvas, pointer("pointerup", 2, 60));
  expect(world()).toBe("translate(-20px, -30px) scale(2)");
  fireEvent(canvas, pointer("pointermove", 1, 55));
  expect(world()).toBe("translate(15px, -30px) scale(2)");
  fireEvent(canvas, pointer("pointerup", 1, 55));
  fireEvent(canvas, pointer("pointermove", 1, 85));
  expect(world()).toBe("translate(15px, -30px) scale(2)");
});

// Synthetic contacts carry their own clock: DOM assertions and React renders
// must not spend any of the real double-tap interval in these unit tests.
function withTapStamp<T extends Event>(event: T, stamp?: number): T {
  if (stamp !== undefined) Object.defineProperty(event, "timeStamp", { value: stamp });
  return event;
}

function touch(target: Element, type: string, x: number, id = 1, isPrimary = id === 1, stamp?: number) {
  const event = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: 30 }),
    { pointerId: id, pointerType: "touch", isPrimary });
  fireEvent(target, withTapStamp(event, stamp));
}

function tapContact(target: Element, type: "touchStart" | "touchEnd",
    contact: { identifier: number; target: Element; clientX: number; clientY: number }, stamp: number) {
  const event = createEvent[type](target, { touches: type === "touchStart" ? [contact] : [], changedTouches: [contact] });
  fireEvent(target, withTapStamp(event, stamp));
}

it.each(["Select", "Sticky", "Text"])("pans a blank touch under %s and places only on a tap", (tool) => {
  const onAddSticky = vi.fn(), onAddText = vi.fn();
  const { container } = render(<TeamsCanvas snapshot={snapshot} boardShell onAddSticky={onAddSticky} onAddText={onAddText} />);
  const canvas = screen.getByTestId("canvas");
  fireEvent.click(screen.getByRole("button", { name: tool }));
  touch(canvas, "pointerdown", 30);
  touch(canvas, "pointermove", 50);
  expect((container.querySelector(".teams-snapshot-world") as HTMLElement).style.transform).toBe("translate(20px, 0px) scale(1)");
  touch(canvas, "pointerup", 50);
  expect(onAddSticky).not.toHaveBeenCalled();
  expect(onAddText).not.toHaveBeenCalled();
  touch(canvas, "pointerdown", 50);
  touch(canvas, "pointerup", 50);
  expect(onAddSticky).toHaveBeenCalledTimes(tool === "Sticky" ? 1 : 0);
  expect(onAddText).toHaveBeenCalledTimes(tool === "Text" ? 1 : 0);
});

it("opens the existing editor exactly once on the second confirmed tap", () => {
  const onEdit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={onEdit} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  touch(alpha, "pointerdown", 20); touch(alpha, "pointerup", 20);
  expect(alpha.getAttribute("aria-pressed")).toBe("true");
  expect(onEdit).not.toHaveBeenCalled();
  touch(alpha, "pointerdown", 22); touch(alpha, "pointerup", 22);
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
  fireEvent.click(alpha, { detail: 1 });
  fireEvent.doubleClick(alpha, { detail: 2 });
  expect(onEdit).toHaveBeenCalledTimes(1);
  fireEvent.pointerDown(alpha, { button: 0 });
  fireEvent.doubleClick(alpha, { detail: 2 });
  expect(onEdit).toHaveBeenCalledTimes(2);
});

it.each([false, true])("withdraws touch previews and long press when a second contact arrives (moved=%s)", (moved) => {
  vi.stubGlobal("innerWidth", 390);
  vi.useFakeTimers();
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { frame = callback; return 1; }));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const onMove = vi.fn(), onEdit = vi.fn();
  render(<TeamsCanvas snapshot={connected} boardShell onMove={onMove} onEdit={onEdit} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const canvas = screen.getByTestId("canvas");
  const transform = () => alpha.closest("article")?.style.transform;
  touch(alpha, "pointerdown", 20);
  if (moved) {
    touch(alpha, "pointermove", 35);
    act(() => frame?.(0));
    expect(transform()).toBe("translate(15px, 0px)");
  }
  touch(canvas, "pointerdown", 100, 2);
  act(() => { frame?.(1); vi.advanceTimersByTime(550); });
  expect(transform()).toBe("translate(0px, 0px)");
  expect(screen.queryByRole("dialog", { name: "Note actions" })).toBeNull();
  touch(canvas, "pointermove", 125, 2);
  touch(alpha, "pointerup", 35);
  touch(canvas, "pointerup", 125, 2);
  fireEvent.click(alpha, { detail: 1 });
  expect(onMove).not.toHaveBeenCalled();
  expect(onEdit).not.toHaveBeenCalled();
  expect(alpha.getAttribute("aria-pressed")).toBe("false");
});

it.each(["Escape", "new cut"])("consumes another finger after %s until the cancelled contact releases", (reason) => {
  const onAddSticky = vi.fn();
  const { rerender } = render(<TeamsCanvas snapshot={snapshot} boardShell onAddSticky={onAddSticky} />);
  const canvas = screen.getByTestId("canvas");
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  touch(canvas, "pointerdown", 20);
  if (reason === "Escape") fireEvent.keyDown(canvas, { key: "Escape" });
  else rerender(<TeamsCanvas snapshot={{ ...snapshot, eventCursor: "2" }} boardShell onAddSticky={onAddSticky} />);
  touch(canvas, "pointerdown", 70, 2);
  touch(canvas, "pointerup", 70, 2);
  fireEvent.click(canvas, { detail: 1, clientX: 70, clientY: 30 });
  expect(onAddSticky).not.toHaveBeenCalled();
  touch(document.body, "pointerup", 20);
  touch(canvas, "pointerdown", 70, 3, true);
  touch(canvas, "pointerup", 70, 3, true);
  expect(onAddSticky).toHaveBeenCalledTimes(1);
});

it("recovers a new primary touch after blur even if the old release was never delivered", () => {
  const onAddSticky = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onAddSticky={onAddSticky} />);
  const canvas = screen.getByTestId("canvas");
  fireEvent.click(screen.getByRole("button", { name: "Sticky" }));
  touch(canvas, "pointerdown", 20);
  fireEvent(window, new Event("blur"));
  touch(canvas, "pointerdown", 70, 3, true);
  touch(canvas, "pointerup", 70, 3, true);
  expect(onAddSticky).toHaveBeenCalledTimes(1);
});

it("uses the existing contextual menu for a long press on a wide touchscreen", () => {
  vi.stubGlobal("innerWidth", 1024);
  vi.useFakeTimers();
  const onMove = vi.fn(), onEdit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onMove={onMove} onEdit={onEdit} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  touch(alpha, "pointerdown", 20);
  act(() => vi.advanceTimersByTime(500));
  expect(screen.getByRole("menu", { name: "Note actions" })).toBeTruthy();
  touch(alpha, "pointerup", 20);
  fireEvent.click(alpha, { detail: 1 });
  expect(onMove).not.toHaveBeenCalled();
  expect(onEdit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" }));
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
});

it("opens note-bound Edit text and colour actions from the selected note context menu", () => {
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={vi.fn()} onStickyColour={vi.fn()} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.click(note);
  const invoker = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.contextMenu(invoker);
  const menu = screen.getByRole("menu", { name: "Note actions" });
  expect(menu.contains(screen.getByRole("menuitem", { name: "Edit text" }))).toBe(true);
  const swatches = screen.getAllByRole("menuitemradio");
  expect(swatches.map((swatch) => swatch.getAttribute("aria-label"))).toEqual(["Yellow", "Pink", "Blue", "Green", "Orange", "Purple"]);
  expect(swatches.map((swatch) => swatch.textContent)).toEqual(["✓", "", "", "", "", ""]);
  expect(screen.getByRole("menuitemradio", { name: "Yellow" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("toolbar", { name: "Selection tools" })).toBeNull();
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(document.activeElement).toBe(invoker);
});

it("selects contained notes by marquee, supports Select All, and leaves bookmark shortcuts alone", () => {
  const { canvas } = mount();
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const beta = screen.getByRole("button", { name: "Select sticky Beta" });
  function pointer(type: string, x: number, y: number) {
    fireEvent(canvas, Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y }), { pointerId: 1, pointerType: "mouse" }));
  }
  pointer("pointerdown", -5, -5);
  pointer("pointermove", 110, 110);
  expect(screen.getByTestId("selection-marquee")).toBeTruthy();
  pointer("pointerup", 110, 110);
  expect(alpha.getAttribute("aria-pressed")).toBe("true");
  expect(beta.getAttribute("aria-pressed")).toBe("false");
  fireEvent.keyDown(canvas, { key: "a", ctrlKey: true });
  expect(beta.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByTestId("group-selection-bounds")).toBeTruthy();
  expect(fireEvent.keyDown(canvas, { key: "d", ctrlKey: true })).toBe(true);
});

it("focuses the first endpoint on selected connector Enter and opens visual options with Shift+F10", () => {
  render(<TeamsCanvas snapshot={connected} boardShell onConnector={vi.fn()} />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  fireEvent.click(link);
  fireEvent.keyDown(link, { key: "Enter" });
  const start = screen.getByRole("button", { name: "Start endpoint" });
  expect(document.activeElement).toBe(start);
  fireEvent.keyDown(start, { key: "F10", shiftKey: true });
  expect(screen.getByRole("menu", { name: "Line options" })).toBeTruthy();
  expect(screen.queryByTestId("line-options-entry")).toBeNull();
  const style = screen.getByRole("menuitem", { name: "Style" });
  expect(document.activeElement).toBe(style);
  expect(screen.queryByRole("menuitemradio", { name: "Width 3" })).toBeNull();
  fireEvent.keyDown(style, { key: "ArrowRight" });
  const width = screen.getByRole("menuitemradio", { name: "Width 3" });
  expect(width.getAttribute("aria-checked")).toBe("true");
  fireEvent.keyDown(width, { key: "Escape" });
  expect(document.activeElement).toBe(style);
  expect(screen.queryByRole("menuitem", { name: "Edit bends" })).toBeNull();
  fireEvent.keyDown(style, { key: "Escape" });
  expect(document.activeElement).toBe(link);
});

it("keeps Objects and zoom out of the board overflow while retaining keyboard object actions", () => {
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={vi.fn()} phoneActions={{ signOut: vi.fn() }} />);
  const more = screen.getByRole("button", { name: "More" });
  fireEvent.keyDown(more, { key: "ArrowDown" });
  expect(screen.queryByRole("menuitem", { name: "Objects" })).toBeNull();
  expect(screen.queryByLabelText("Current zoom")).toBeNull();
  expect(screen.getByRole("group", { name: "Canvas navigation" }).contains(screen.getByLabelText("Zoom level"))).toBe(true);
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Sign out" }), { key: "Escape" });
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.keyDown(note, { key: "F10", shiftKey: true });
  expect(screen.getByRole("menuitem", { name: "Edit text" })).toBeTruthy();
});

it("passes the first printable character into the selected note editor and leaves IME alone", () => {
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.click(note);
  fireEvent.keyDown(note, { key: "n", isComposing: true });
  expect(edit).not.toHaveBeenCalled();
  fireEvent.keyDown(note, { key: "n" });
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id, "n");
});

it("renders narrow Note actions as a modal sheet and gives focus back to the note", () => {
  vi.stubGlobal("innerWidth", 320);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} onStickyColour={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Select sticky Alpha" }));
  const invoker = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.contextMenu(invoker);
  const sheet = screen.getByRole("dialog", { name: "Note actions" });
  expect(sheet.getAttribute("aria-modal")).toBe("true");
  expect(sheet.contains(screen.getByRole("menu", { name: "Note actions" }))).toBe(true);
  expect(sheet.textContent).toContain("Alpha");
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Edit text" }));
  const close = screen.getByRole("button", { name: "Close" });
  close.focus();
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Edit text" }));
  fireEvent.click(close);
  expect(screen.queryByRole("dialog", { name: "Note actions" })).toBeNull();
  expect(document.activeElement).toBe(invoker);
  expect(edit).not.toHaveBeenCalled();
});

it("uses Connect to target picking from the Objects drawer with one authorized connector intent", () => {
  const { command } = mount();
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.keyDown(alpha, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Connect to…" }));
  expect(screen.getByRole("complementary", { name: "Objects on this board" }).textContent).toContain("Choose a connection target");
  expect(screen.getByRole("button", { name: "Alpha" })).toHaveProperty("disabled", true);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Objects on this board" }));
  fireEvent.click(screen.getByRole("button", { name: "Beta" }));
  expect(command).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledWith(expect.objectContaining({
    kind: "create-connector",
    connector: expect.objectContaining({
      start: expect.objectContaining({ objectId: snapshot.objects[0]!.id }),
      end: expect.objectContaining({ objectId: snapshot.objects[1]!.id }),
    }),
  }));
  expect(screen.queryByRole("complementary", { name: "Objects on this board" })).toBeNull();
});

it("navigates checked visual connector options by arrow keys and keeps committed selection separate from focus", () => {
  const command = vi.fn();
  render(<TeamsCanvas snapshot={connected} boardShell onConnector={command} />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  link.focus();
  fireEvent.keyDown(link, { key: "F10", shiftKey: true });
  const style = screen.getByRole("menuitem", { name: "Style" });
  fireEvent.click(style);
  const firstWidth = screen.getByRole("menuitemradio", { name: "Width 1.5" });
  const selectedWidth = screen.getByRole("menuitemradio", { name: "Width 3" });
  expect(document.activeElement).toBe(selectedWidth);
  fireEvent.keyDown(selectedWidth, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(firstWidth);
  expect(firstWidth.getAttribute("aria-checked")).toBe("false");
  expect(selectedWidth.getAttribute("aria-checked")).toBe("true");
  fireEvent.keyDown(firstWidth, { key: "ArrowRight" });
  expect(document.activeElement).toBe(selectedWidth);
  fireEvent.keyDown(selectedWidth, { key: "ArrowDown" });
  const solid = screen.getByRole("menuitemradio", { name: "solid" });
  expect(document.activeElement).toBe(solid);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "dashed" }));
  expect(command).toHaveBeenCalledExactlyOnceWith({ kind: "edit-connector", id: linkId, change: { field: "appearance", style: "dashed" } });
  expect(screen.getByRole("menuitemradio", { name: "dashed" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.keyDown(solid, { key: "Escape" });
  expect(document.activeElement).toBe(style);
  fireEvent.keyDown(style, { key: "Escape" });
  expect(document.activeElement).toBe(link);
});

it("opens the narrow action sheet on a stationary long press and never treats release as a drag", async () => {
  vi.stubGlobal("innerWidth", 320);
  const moved = vi.fn();
  const edit = vi.fn();
  const { container } = render(<TeamsCanvas snapshot={snapshot} boardShell onMove={moved} onEdit={edit} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const event = (name: string, x: number) => Object.assign(new MouseEvent(name, { bubbles: true, button: 0, clientX: x }),
    { pointerType: "touch", pointerId: 1 });
  fireEvent(alpha, event("pointerdown", 10));
  await screen.findByRole("dialog", { name: "Note actions" }, { timeout: 800 });
  expect(container.inert).toBe(true);
  fireEvent(alpha, event("pointerup", 20));
  fireEvent.click(alpha, { detail: 1 });
  expect(screen.getByRole("dialog", { name: "Note actions" })).toBeTruthy();
  expect(moved).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(container.inert).toBe(false);
  expect(document.activeElement).toBe(alpha);
});

it.each(["scrim", "first row"])("consumes the long-press release click retargeted to the sheet %s", async (destination) => {
  vi.stubGlobal("innerWidth", 320);
  const edit = vi.fn();
  const { container } = render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  touch(alpha, "pointerdown", 10);
  const sheet = await screen.findByRole("dialog", { name: "Note actions" }, { timeout: 800 });
  const target = destination === "scrim" ? document.querySelector(".teams-menu-scrim")! :
    screen.getByRole("menuitem", { name: "Edit text" });
  expect(container.inert).toBe(true);
  touch(target, "pointerup", 10);
  if (destination === "scrim") {
    fireEvent(target, Object.assign(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }),
      { pointerType: "touch", pointerId: 1 }));
  } else fireEvent.click(target, { detail: 1 });
  expect(screen.getByRole("dialog", { name: "Note actions" })).toBe(sheet);
  expect(edit).not.toHaveBeenCalled();
  touch(target, "pointerdown", 10);
  touch(target, "pointerup", 10);
  fireEvent.click(target, { detail: 1 });
  expect(screen.queryByRole("dialog", { name: "Note actions" })).toBeNull();
  expect(edit).toHaveBeenCalledTimes(destination === "scrim" ? 0 : 1);
});


it("dismisses line options with Escape when a canonical update removes menu focus", () => {
  render(<TeamsCanvas snapshot={connected} boardShell onConnector={vi.fn()} />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  link.focus();
  fireEvent.keyDown(link, { key: "F10", shiftKey: true });
  const firstOption = screen.getByRole("menuitem", { name: "Style" });
  expect(document.activeElement).toBe(firstOption);
  firstOption.blur();
  expect(document.activeElement).toBe(document.body);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("menu", { name: "Line options" })).toBeNull();
  expect(document.activeElement).toBe(link);
});

it("shows a neutral icon for each history command while preserving availability and activation", () => {
  const undo = vi.fn();
  render(<TeamsCanvas snapshot={connected} history={{ Undo: undo }} boardShell />);
  const undoButton = screen.getByRole("button", { name: "Undo" });
  const redoButton = screen.getByRole("button", { name: "Redo" });
  expect(undoButton.classList.contains("teams-board-quiet")).toBe(true);
  expect(redoButton.classList.contains("teams-board-quiet")).toBe(true);
  expect(undoButton.querySelector("svg[aria-hidden='true']")).toBeTruthy();
  expect(redoButton).toHaveProperty("disabled", true);
  fireEvent.click(undoButton);
  expect(undo).toHaveBeenCalledTimes(1);
});

it("opens the same contextual connector menu from the focused connector with Back and focus return", () => {
  vi.stubGlobal("innerWidth", 320);
  const command = vi.fn();
  const { container } = render(<TeamsCanvas snapshot={connected} boardShell onConnector={command} />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  fireEvent.click(link);
  const invoker = link;
  expect(screen.queryByTestId("line-options-entry")).toBeNull();
  fireEvent.keyDown(invoker, { key: "ContextMenu" });
  const sheet = screen.getByRole("dialog", { name: "Line options" });
  expect(container.inert).toBe(true);
  const labels = ["Style", "Tips", "Route", "Bring to front", "Endpoints", "Delete connector"];
  expect(screen.getAllByRole("menuitem")).toEqual(labels.map((name) => screen.getByRole("menuitem", { name })));
  const tips = screen.getByRole("menuitem", { name: "Tips" });
  fireEvent.click(tips);
  const endCircle = screen.getByRole("menuitemradio", { name: "End tip circle" });
  expect(endCircle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(endCircle);
  expect(command).toHaveBeenCalledExactlyOnceWith({ kind: "edit-connector", id: linkId, change: { field: "appearance", endTip: "circle" } });
  fireEvent.click(screen.getByRole("menuitem", { name: "Back" }));
  expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Tips" }));
  fireEvent.keyDown(sheet, { key: "Escape" });
  expect(container.inert).toBe(false);
  expect(document.activeElement).toBe(invoker);
});

it("edit-context UAT: consumes the typed click from the initiating hold", async () => {
  vi.stubGlobal("innerWidth", 320);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  touch(note, "pointerdown", 10);
  const sheet = await screen.findByRole("dialog", { name: "Note actions" }, { timeout: 800 });
  const row = screen.getByRole("menuitem", { name: "Edit text" });
  touch(row, "pointerup", 10);
  fireEvent(row, Object.assign(new MouseEvent("click", { bubbles: true, detail: 0 }),
    { pointerType: "touch", pointerId: 1 }));
  expect(edit).not.toHaveBeenCalled();
  expect(sheet.isConnected).toBe(true);
  touch(row, "pointerdown", 10);
  touch(row, "pointerup", 10);
  fireEvent.click(row, { detail: 1 });
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
});

it.each([
  ["horizontal drift", 10, 0, "none", true],
  ["vertical drift", 0, 10, "none", true],
  ["drag", 18, 0, "none", false],
  ["outside", 6, 0, "outside", false],
  ["scroll", 6, 0, "scroll", false],
  ["cancel", 6, 0, "cancel", false],
  ["second contact", 6, 0, "multi", false],
] as const)("admits only a deliberate Edit text touch release: %s", (_label, x, y, interruption, opens) => {
  vi.stubGlobal("innerWidth", 320);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.contextMenu(note);
  const row = screen.getByRole("menuitem", { name: "Edit text" });
  const hit = vi.fn().mockReturnValue(row);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  const start = { identifier: 22, target: row, clientX: 100, clientY: 100 };
  const end = { ...start, clientX: 100 + x, clientY: 100 + y };
  try {
    fireEvent.touchStart(row, { touches: [start], changedTouches: [start] });
    fireEvent.touchMove(row, { touches: [end], changedTouches: [end] });
    if (interruption === "outside") hit.mockReturnValue(note);
    if (interruption === "scroll") fireEvent.scroll(row.closest(".teams-object-menu")!);
    if (interruption === "cancel") fireEvent.touchCancel(row, { touches: [], changedTouches: [end] });
    if (interruption === "multi") {
      const second = { ...end, identifier: 23 };
      fireEvent.touchStart(document.body, { touches: [end, second], changedTouches: [second] });
      fireEvent.touchEnd(document.body, { touches: [end], changedTouches: [second] });
    }
    fireEvent.touchEnd(row, { touches: [], changedTouches: [end] });
    fireEvent.touchEnd(row, { touches: [], changedTouches: [end] });
    if (opens) expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
    else {
      expect(edit).not.toHaveBeenCalled();
      expect(row.isConnected).toBe(true);
    }
  } finally {
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

it("edit-context UAT: selected objects expose context actions without a visible kebab", () => {
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  fireEvent.click(note);
  expect(screen.queryByTestId("object-actions-button")).toBeNull();
  fireEvent.contextMenu(note);
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit text" }));
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
});

it("uses the native touchend activation for a qualified sticky double tap", () => {
  vi.stubGlobal("innerWidth", 320);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  const contact = { identifier: 4, target: note, clientX: 10, clientY: 10 };
  const release = (at: number) => {
    touch(note, "pointerdown", 10, 1, true, at);
    tapContact(note, "touchStart", contact, at);
    touch(note, "pointerup", 10, 1, true, at + 15);
  };
  release(1000);
  tapContact(note, "touchEnd", contact, 1015);
  release(1100);
  expect(edit).not.toHaveBeenCalled();
  tapContact(note, "touchEnd", contact, 1115);
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
});

it("opens a sticky double tap when native touchend arrives before pointerup", () => {
  vi.stubGlobal("innerWidth", 320);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  const contact = { identifier: 4, target: note, clientX: 10, clientY: 30 };
  const release = (at: number) => {
    touch(note, "pointerdown", 10, 1, true, at);
    tapContact(note, "touchStart", contact, at);
    tapContact(note, "touchEnd", contact, at + 15);
  };
  release(1000);
  touch(note, "pointerup", 10, 1, true, 1015);
  release(1100);
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
  touch(note, "pointerup", 10, 1, true, 1115);
  expect(edit).toHaveBeenCalledTimes(1);
});

// Measured with trusted touch at a 20% fit camera (Chromium 141 and GTK WebKit 26):
// the first tap's selection renders starters/resize grips over the whole note
// before the release finishes, so the compat click and the second contact hit them.
// jsdom keeps zoom 1, so a 40px note models that size: every grip of the note
// lies within the second-tap neighbourhood of a tap at (20, 30).
const tinyAlpha: TeamsCanvasSnapshot = { ...snapshot,
  objects: [{ ...snapshot.objects[0]!, width: 40, height: 40 }, snapshot.objects[1]!] };
it.each([
  ["Chromium order with a retargeted compat click", "pointer-first", true],
  ["WebKit order without a compat click", "pointer-first", false],
  ["touchend before pointerup", "touch-first", false],
] as const)("opens a low-zoom sticky double tap when selection grips appear under the finger: %s", (_label, order, click) => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn(), connect = vi.fn(), resize = vi.fn();
  render(<TeamsCanvas snapshot={tinyAlpha} boardShell onEdit={edit} onConnector={connect} onResize={resize} onMove={vi.fn()} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  const grips = () => [...document.querySelectorAll<HTMLElement>(".teams-connector-starter, .teams-resize-handle")];
  // Hit testing at the tap point: any hit-testable grip of the note covers it at this zoom.
  const hit = () => grips().find((grip) => grip.style.pointerEvents !== "none") ?? note;
  const tap = (identifier: number, at: number) => {
    const start = hit();
    const contact = { identifier, target: start, clientX: 20, clientY: 30 };
    touch(start, "pointerdown", 20, identifier, true, at);
    tapContact(start, "touchStart", contact, at);
    if (order === "touch-first") tapContact(start, "touchEnd", contact, at + 15);
    touch(start, "pointerup", 20, identifier, true, at + 15);
    if (order === "pointer-first") tapContact(start, "touchEnd", contact, at + 15);
    if (click) fireEvent(hit(), withTapStamp(Object.assign(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }),
      { pointerType: "touch", pointerId: identifier }), at + 16));
  };
  tap(1, 1000);
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(grips().length).toBeGreaterThan(0);
  expect(hit()).toBe(note);
  expect(edit).not.toHaveBeenCalled();
  tap(2, 1100);
  expect(screen.queryByText("Choose another note to connect. Escape cancels.")).toBeNull();
  expect(connect).not.toHaveBeenCalled();
  expect(resize).not.toHaveBeenCalled();
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
});

it("restores selected-note grips after the double-tap interval and leaves mouse selection untouched", () => {
  vi.stubGlobal("innerWidth", 390);
  vi.useFakeTimers();
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={tinyAlpha} boardShell onEdit={edit} onConnector={vi.fn()} onResize={vi.fn()} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  const beta = screen.getByRole("button", { name: "Select sticky Beta" });
  const grips = () => [...document.querySelectorAll<HTMLElement>(".teams-connector-starter, .teams-resize-handle")];
  touch(alpha, "pointerdown", 20); touch(alpha, "pointerup", 20);
  expect(grips().length).toBeGreaterThan(0);
  expect(grips().every((grip) => grip.style.pointerEvents === "none")).toBe(true);
  act(() => vi.advanceTimersByTime(300));
  expect(grips().every((grip) => grip.style.pointerEvents === "")).toBe(true);
  expect(edit).not.toHaveBeenCalled();
  const mouse = (type: string) => fireEvent(beta, Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: 320, clientY: 30 }),
    { pointerId: 9, pointerType: "mouse" }));
  mouse("pointerdown"); mouse("pointerup");
  fireEvent.click(beta, { detail: 1 });
  expect(beta.getAttribute("aria-pressed")).toBe("true");
  expect(grips().length).toBeGreaterThan(0);
  expect(grips().every((grip) => grip.style.pointerEvents === "")).toBe(true);
});

// Two real finger contacts rarely land on the same pixel. Earlier unit, harness and
// e2e double taps reused one exact point, which hid the old 4px inter-tap requirement.
const doubleTapOnNote = (note: HTMLElement, order: "pointer-first" | "touch-first" | "pointer-only") =>
  (identifier: number, x: number, at: number) => {
    const contact = { identifier, target: note, clientX: x, clientY: 30 };
    touch(note, "pointerdown", x, identifier, true, at);
    if (order !== "pointer-only") tapContact(note, "touchStart", contact, at);
    if (order === "touch-first") tapContact(note, "touchEnd", contact, at + 15);
    touch(note, "pointerup", x, identifier, true, at + 15);
    if (order === "pointer-first") tapContact(note, "touchEnd", contact, at + 15);
  };

it.each([
  ["pointerup before touchend", "pointer-first", 8],
  ["touchend before pointerup", "touch-first", 8],
  ["pointer-only input", "pointer-only", 8],
  ["second contact at the 24px edge", "pointer-first", 24],
] as const)("opens a sticky double tap whose second contact lands a few pixels away: %s", (_label, order, offset) => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  const tap = doubleTapOnNote(note, order);
  tap(1, 20, 1000);
  expect(note.getAttribute("aria-pressed")).toBe("true");
  expect(edit).not.toHaveBeenCalled();
  tap(2, 20 + offset, 1100);
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
});

it("keeps two distant taps on one sticky as selection taps", () => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const note = screen.getByRole("button", { name: "Select sticky Alpha" });
  const tap = doubleTapOnNote(note, "pointer-first");
  tap(1, 20, 1000);
  tap(2, 20 + 25, 1100);
  expect(edit).not.toHaveBeenCalled();
  expect(note.getAttribute("aria-pressed")).toBe("true");
});

function touchAt(target: Element, type: string, id: number, x: number, y: number, stamp?: number) {
  const event = Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }),
    { pointerId: id, pointerType: "touch", isPrimary: true });
  if (stamp !== undefined) Object.defineProperty(event, "timeStamp", { value: stamp });
  fireEvent(target, event);
}

// Native v110/v111 mobile-edit: a tap selected a 342px note and the next contact on
// its bottom-right grip left the width unchanged. All of the note's grips were out of
// hit testing for the whole second-tap interval.
it("keeps distant grips live after a tap so an immediate touch resize changes the note", () => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn(), resize = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} onConnector={vi.fn()} onResize={resize} onMove={vi.fn()} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  touchAt(alpha, "pointerdown", 1, 50, 50);
  touchAt(alpha, "pointerup", 1, 50, 50);
  expect(alpha.getAttribute("aria-pressed")).toBe("true");
  const grips = [...document.querySelectorAll<HTMLElement>(".teams-connector-starter, .teams-resize-handle")];
  expect(grips.length).toBeGreaterThan(0);
  expect(grips.filter((grip) => grip.style.pointerEvents === "none")).toEqual([]);
  const handle = screen.getByRole("button", { name: "Resize bottom right" });
  touchAt(handle, "pointerdown", 2, 100, 100);
  touchAt(handle, "pointermove", 2, 120, 120);
  touchAt(handle, "pointerup", 2, 120, 120);
  expect(resize).toHaveBeenCalledOnce();
  expect(resize.mock.lastCall?.[0]).toEqual(expect.objectContaining({ ids: [snapshot.objects[0]!.id] }));
  expect(resize.mock.lastCall?.[0].scale).toBeCloseTo(1.2);
  expect(edit).not.toHaveBeenCalled();
});

it("withholds only the grips around a near-corner tap and still opens the double tap", () => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn(), resize = vi.fn(), connect = vi.fn();
  render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} onConnector={connect} onResize={resize} onMove={vi.fn()} />);
  const alpha = screen.getByRole("button", { name: "Select sticky Alpha" });
  touchAt(alpha, "pointerdown", 1, 90, 90, 1000);
  touchAt(alpha, "pointerup", 1, 90, 90, 1000);
  const pointerEvents = (name: string) => screen.getByRole("button", { name }).style.pointerEvents;
  expect(pointerEvents("Resize bottom right")).toBe("none");
  expect(pointerEvents("Start connection from sticky Alpha, right")).toBe("none");
  expect(pointerEvents("Start connection from sticky Alpha, bottom")).toBe("none");
  expect(pointerEvents("Resize top left")).toBe("");
  expect(pointerEvents("Resize top right")).toBe("");
  expect(pointerEvents("Start connection from sticky Alpha, left")).toBe("");
  // DOM assertions above do not spend any of the emulated contact interval.
  touchAt(alpha, "pointerdown", 2, 94, 86, 1100);
  touchAt(alpha, "pointerup", 2, 94, 86, 1100);
  expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
  expect(resize).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

// An unrelated live cut must not erase a valid text-edit gesture. Field heads, the
// tool and edit authority decide validity; a cut that touches the target cancels it.
const withAlphaHead = (head: string): TeamsCanvasSnapshot => ({ ...snapshot, eventCursor: "2", objects: [
  { ...snapshot.objects[0]!, fields: snapshot.objects[0]!.fields.map((field) =>
    field.field === "text" ? { ...field, revision: "2", head } : field) }, snapshot.objects[1]!] });
const unrelatedCut: TeamsCanvasSnapshot = { ...snapshot, eventCursor: "2",
  objects: [snapshot.objects[0]!, { ...snapshot.objects[1]!, text: "Unrelated change",
    fields: snapshot.objects[1]!.fields.map((field) => field.field === "text" ? { ...field, revision: "2", head: "other" } : field) }] };

it.each([
  ["no cut", "stable", true],
  ["an unrelated cut", "unrelated", true],
  ["a cut changing the target text head", "target-head", false],
  ["lost edit authority", "authority", false],
  ["the target removed", "removed", false],
  ["a touchcancel", "cancel", false],
  ["a second contact", "multi", false],
  ["a captured scroll", "scroll", false],
] as const)("activates a fresh Edit text press on its native release after %s only when still valid", (_label, change, opens) => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn();
  const view = render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  fireEvent.contextMenu(screen.getByRole("button", { name: "Select sticky Alpha" }));
  const row = screen.getByRole("menuitem", { name: "Edit text" });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: vi.fn().mockReturnValue(row) });
  const contact = { identifier: 2, clientX: 50, clientY: 50, target: row };
  try {
    fireEvent.touchStart(row, { touches: [contact], changedTouches: [contact] });
    if (change === "unrelated") view.rerender(<TeamsCanvas snapshot={unrelatedCut} boardShell onEdit={edit} />);
    if (change === "target-head") view.rerender(<TeamsCanvas snapshot={withAlphaHead("changed")} boardShell onEdit={edit} />);
    if (change === "authority") view.rerender(<TeamsCanvas snapshot={unrelatedCut} boardShell />);
    if (change === "removed") view.rerender(<TeamsCanvas snapshot={{ ...unrelatedCut, objects: [unrelatedCut.objects[1]!] }}
      boardShell onEdit={edit} />);
    if (change === "cancel") fireEvent.touchCancel(row, { touches: [], changedTouches: [contact] });
    if (change === "multi") {
      const other = { identifier: 3, clientX: 200, clientY: 50, target: row };
      fireEvent.touchStart(row, { touches: [contact, other], changedTouches: [other] });
    }
    if (change === "scroll") fireEvent.scroll(window);
    if (change !== "removed") expect(screen.getByRole("menuitem", { name: "Edit text" })).toBe(row);
    fireEvent.touchEnd(row, { touches: [], changedTouches: [contact] });
    if (opens) {
      expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
      expect(screen.queryByRole("dialog", { name: "Note actions" })).toBeNull();
    } else {
      expect(edit).not.toHaveBeenCalled();
      if (change !== "removed") expect(screen.getByRole("dialog", { name: "Note actions" })).toBeTruthy();
    }
  } finally { Reflect.deleteProperty(document, "elementFromPoint"); }
});

it.each([
  ["an unrelated cut", "unrelated", true],
  ["a cut changing the target text head", "target-head", false],
  ["an edit-authority round trip", "authority", false],
] as const)("keeps a first sticky tap across %s only when the target is unchanged", (_label, change, opens) => {
  vi.stubGlobal("innerWidth", 390);
  const edit = vi.fn();
  const view = render(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  const tap = doubleTapOnNote(screen.getByRole("button", { name: "Select sticky Alpha" }), "pointer-first");
  tap(1, 20, 1000);
  if (change === "unrelated") view.rerender(<TeamsCanvas snapshot={unrelatedCut} boardShell onEdit={edit} />);
  if (change === "target-head") view.rerender(<TeamsCanvas snapshot={withAlphaHead("changed")} boardShell onEdit={edit} />);
  if (change === "authority") {
    view.rerender(<TeamsCanvas snapshot={snapshot} boardShell />);
    view.rerender(<TeamsCanvas snapshot={snapshot} boardShell onEdit={edit} />);
  }
  tap(2, 28, 1100);
  if (opens) expect(edit).toHaveBeenCalledExactlyOnceWith(snapshot.objects[0]!.id);
  else expect(edit).not.toHaveBeenCalled();
});

it("uses an early platform context-menu event for an armed connector hold", () => {
  vi.stubGlobal("innerWidth", 320);
  render(<TeamsCanvas snapshot={connected} boardShell onConnector={vi.fn()} />);
  const link = screen.getByRole("button", { name: "Connection from sticky Alpha to sticky Beta" });
  touch(link, "pointerdown", 10);
  const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10 });
  fireEvent(link, menu);
  expect(menu.defaultPrevented).toBe(true);
  expect(screen.getByRole("dialog", { name: "Line options" })).toBeTruthy();
});
