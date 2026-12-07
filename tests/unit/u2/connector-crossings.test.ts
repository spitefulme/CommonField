/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
const modules = import.meta.glob("../../../src/board-content/connector-crossings.ts", { eager: true });
const jumps = (modules["../../../src/board-content/connector-crossings.ts"] as
  typeof import("../../../src/board-content/connector-crossings.js") | undefined)?.deriveConnectorJumps;
const horizontal = { id: "a", zOrderKey: "5", points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] };
const vertical = { id: "b", zOrderKey: "2", points: [{ x: 40, y: -30 }, { x: 40, y: 40 }] };
describe("derived connector crossings", () => {
  it("derives a 20-by-10 jump on the higher route only", () => {
    expect(jumps?.([horizontal, vertical])).toEqual([{ id: "a", segment: 0, point: { x: 40, y: 0 }, width: 20, height: 10 }]);
  });
  it("uses canonical ID as a tie break independently of input order", () => {
    expect(jumps?.([{ ...vertical, zOrderKey: "5" }, horizontal])).toMatchObject([{ id: "b" }]);
  });
  it("does not transfer a disabled higher route's jump to the lower route", () => {
    expect(jumps?.([{ ...horizontal, lineJumps: false }, vertical])).toEqual([]);
    expect(jumps?.([horizontal, { ...vertical, lineJumps: false }])).toMatchObject([{ id: "a" }]);
  });
  it("does not create crossings from endpoint touch, parallel or overlapping segments", () => {
    expect(jumps?.([horizontal, { ...vertical, points: [{ x: 40, y: 0 }, { x: 40, y: 40 }] }])).toEqual([]);
    expect(jumps?.([horizontal, { ...vertical, points: [{ x: 40, y: 0 }, { x: 60, y: 0 }] }])).toEqual([]);
    expect(jumps?.([horizontal, { ...vertical, points: [{ x: 40, y: 1 }, { x: 60, y: 1 }] }])).toEqual([]);
  });
  it("orders multiple crossings on an elbow route without altering vertices", () => {
    const elbow = { ...horizontal, points: [{ x: 0, y: 20 }, { x: 0, y: 0 }, { x: 100, y: 0 }] };
    const second = { ...vertical, id: "c", points: [{ x: 75, y: 10 }, { x: 75, y: -10 }] };
    expect(jumps?.([second, elbow, vertical])).toMatchObject([
      { id: "a", segment: 1, point: { x: 40, y: 0 } }, { id: "a", segment: 1, point: { x: 75, y: 0 } },
    ]);
    expect(elbow.points).toHaveLength(3);
  });
  it("deduplicates coincident crossings and recomputes after movement", () => {
    expect(jumps?.([horizontal, vertical, { ...vertical, id: "c" }])).toHaveLength(1);
    expect(jumps?.([horizontal, { ...vertical, points: [{ x: 50, y: -30 }, { x: 50, y: 40 }] }]))
      .toMatchObject([{ point: { x: 50, y: 0 } }]);
  });
  it("rejects malformed coordinates, identities and order keys atomically", () => {
    expect(jumps?.([horizontal, horizontal])).toBeNull();
    expect(jumps?.([{ ...horizontal, zOrderKey: "05" }, vertical])).toBeNull();
    expect(jumps?.([{ ...horizontal, points: [{ x: Infinity, y: 0 }, horizontal.points[1]!] }, vertical])).toBeNull();
  });
});

it("gives a promoted connector the jump even when its legacy order is lower", () => {
  const promoted = { ...vertical, sceneRank: "3" };
  expect(jumps?.([horizontal, promoted])?.map(({ id }) => id)).toEqual(["b"]);
});
