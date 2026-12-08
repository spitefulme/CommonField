/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
const modules = import.meta.glob("../../../src/board-content/connector-appearance.ts", { eager: true });
const plan = (modules["../../../src/board-content/connector-appearance.ts"] as
  typeof import("../../../src/board-content/connector-appearance.js") | undefined)?.planConnectorAppearance;

const current = { width: 3, style: "solid", startTip: "none", endTip: "none", lineJumps: true } as const;
const precondition = { revision: 3n, head: "prior" };

describe("R01 connector appearance intent", () => {
  it("updates only the explicitly supplied control", () => {
    expect(plan?.(current, { width: 6 }, { width: precondition })).toEqual({
      fields: [{ field: "width", before: 3, after: 6, expected: precondition }],
    });
  });
  it("keeps same-valued explicit intent available to advance its head", () => {
    expect(plan?.(current, { style: "solid" }, { style: precondition })).toMatchObject({
      fields: [{ field: "style", before: "solid", after: "solid" }],
    });
  });
  it("keeps start, end and jump preconditions independent", () => {
    expect(plan?.(current, { endTip: "circle", startTip: "open-arrow", lineJumps: false },
      { endTip: precondition, startTip: precondition, lineJumps: precondition })?.fields.map(({ field }) => field))
      .toEqual(["startTip", "endTip", "lineJumps"]);
  });
  it("rejects missing or extra supplied heads", () => {
    expect(plan?.(current, { width: 1.5, style: "dotted" }, { width: precondition })).toBeNull();
    expect(plan?.(current, { width: 1.5 }, { width: precondition, style: precondition })).toBeNull();
  });
  it("rejects invalid values atomically", () => {
    expect(plan?.(current, { width: 2, style: "dashed" }, { width: precondition, style: precondition })).toBeNull();
    expect(plan?.(current, { lineJumps: 1 }, { lineJumps: precondition })).toBeNull();
    expect(plan?.(current, { startTip: "bad" }, { startTip: precondition })).toBeNull();
  });
  it("rejects empty or unknown changes and nonpositive revisions", () => {
    expect(plan?.(current, {}, {})).toBeNull();
    expect(plan?.(current, { route: "straight" }, { route: precondition })).toBeNull();
    expect(plan?.(current, { width: 6 }, { width: { revision: 0n, head: "prior" } })).toBeNull();
  });
  it("does not interpret inherited properties as intent", () => {
    const inherited: object = Object.create({ width: 6 });
    expect(plan?.(current, inherited, { width: precondition })).toBeNull();
  });
});
