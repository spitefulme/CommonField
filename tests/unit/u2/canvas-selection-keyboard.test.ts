/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
const modules = import.meta.glob("../../../src/web/canvas-selection-keyboard.ts", { eager: true });
const handle = (modules["../../../src/web/canvas-selection-keyboard.ts"] as
  typeof import("../../../src/web/canvas-selection-keyboard.js") | undefined)?.planCanvasSelectionKey;
const sticky = { id: "a", kind: "sticky", status: "live", boardId: "board", x: 0, y: 0, width: 100, height: 100 } as const;
const canvas = { objects: new Map([["a", sticky]]), connectors: [], selection: ["a"], editable: true, focus: "canvas" } as const;

describe("canvas keyboard selection intent", () => {
  it("maps ordinary arrows to the actual shared geometry model", () => {
    expect(handle?.(canvas, { key: "ArrowRight" })).toMatchObject({
      kind: "move", result: { objects: [{ ...sticky, x: 10 }], connectors: [] },
    });
  });
  it("uses exact one-unit Shift movement", () => {
    expect(handle?.(canvas, { key: "ArrowUp", shiftKey: true })).toMatchObject({
      kind: "move", result: { objects: [{ y: -1 }] },
    });
  });
  it("pans with no selection without producing a mutation", () => {
    expect(handle?.({ ...canvas, selection: [] }, { key: "ArrowLeft" }))
      .toEqual({ kind: "pan", delta: { x: -10, y: 0 } });
  });
  it("gives composing input, editors, overlays and handles priority", () => {
    expect(handle?.(canvas, { key: "ArrowLeft", isComposing: true })).toEqual({ kind: "pass" });
    for (const focus of ["editor", "overlay", "handle"] as const)
      expect(handle?.({ ...canvas, focus }, { key: "ArrowLeft" })).toEqual({ kind: "pass" });
  });
  it("preserves browser modified shortcuts", () => {
    for (const modifier of ["altKey", "ctrlKey", "metaKey"] as const)
      expect(handle?.(canvas, { key: "ArrowUp", [modifier]: true })).toEqual({ kind: "pass" });
  });
  it("clears selection on Escape and has no move mode shortcut", () => {
    expect(handle?.(canvas, { key: "Escape" })).toEqual({ kind: "clear" });
    expect(handle?.(canvas, { key: "m" })).toEqual({ kind: "pass" });
  });
  it("reports blocked intent for read-only canvas and invalid projected selection", () => {
    expect(handle?.({ ...canvas, editable: false }, { key: "ArrowRight" })).toEqual({ kind: "blocked" });
    expect(handle?.({ ...canvas, selection: ["gone"] }, { key: "ArrowRight" })).toEqual({ kind: "blocked" });
  });
});
