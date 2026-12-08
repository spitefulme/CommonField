/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
const modules = import.meta.glob("../../../src/board-content/selection-geometry.ts", { eager: true });
const geometry = modules["../../../src/board-content/selection-geometry.ts"] as typeof import("../../../src/board-content/selection-geometry.js") | undefined;
const a = { id: "a", x: 0, y: 0, width: 200, height: 200 };
const b = { id: "b", x: 300, y: 400, width: 100, height: 100 };
describe("canvas selection geometry", () => {
  it("moves all rectangles by the same exact quarter-grid delta", () => {
    expect(geometry?.translateSelection([a, b], { x: 1.25, y: -2.5 })).toEqual([
      { ...a, x: 1.25, y: -2.5 }, { ...b, x: 301.25, y: 397.5 },
    ]);
  });
  it("clamps the shared delta at positive right/bottom extent", () => {
    const edge = { ...b, x: 999899.75, y: 999897 };
    expect(geometry?.translateSelection([a, edge], { x: 10, y: 10 })).toEqual([
      { ...a, x: 0.25, y: 3 }, { ...edge, x: 999900, y: 999900 },
    ]);
  });
  it("clamps the shared delta at negative origin", () => {
    const edge = { ...a, x: -999999.75, y: -999998 };
    expect(geometry?.translateSelection([edge, b], { x: -10, y: -10 })?.[1]).toEqual({ ...b, x: 299.75, y: 398 });
  });
  it("permits explicit legacy recovery without silently relocating on no-op", () => {
    const edge = { ...a, x: 999800.25, admission: "legacy-projected" } as const;
    expect(geometry?.translateSelection([edge], { x: 0, y: 0 })).toBeNull();
    expect(geometry?.translateSelection([edge], { x: -0.25, y: 0 })).toEqual([{ ...edge, x: 999800, admission: "current" }]);
  });
  it("rejects impossible shared span without partial output", () => {
    const edge = { ...b, x: 999999, admission: "legacy-projected" } as const;
    expect(geometry?.translateSelection([{ ...a, x: -1000000 }, edge], { x: -1, y: 0 })).toBeNull();
  });
  it("rejects off-grid, nonfinite, negative dimensions and duplicate selections", () => {
    for (const invalid of [{ ...a, x: 0.1 }, { ...a, width: -4 }, { ...a, y: Infinity }])
      expect(geometry?.translateSelection([invalid], { x: 1, y: 0 })).toBeNull();
    expect(geometry?.translateSelection([a, a], { x: 1, y: 0 })).toBeNull();
    expect(geometry?.translateSelection([a], { x: 0.1, y: 0 })).toBeNull();
  });
  it("treats an empty selection as a no-op and leaves source objects unchanged", () => {
    expect(geometry?.translateSelection([], { x: 10, y: 10 })).toEqual([]);
    expect(geometry?.translateSelection([Object.freeze(a)], { x: 10, y: 0 })).toEqual([{ ...a, x: 10 }]);
    expect(a.x).toBe(0);
  });
});
