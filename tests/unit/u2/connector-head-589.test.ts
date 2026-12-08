import { expect, it } from "vitest";

const load = () => import("../../../src/board-content/connector-head.js");

it.each([1.5, 3, 6])("derives an outward terminal and trimmed shaft for width %s", async (width) => {
  const { connectorHead } = await load();
  const length = Math.max(8, 4 * width);
  const tip = { x: 100, y: 20 }, previous = { x: 50, y: 20 };
  expect(connectorHead(tip, previous, width, "filled-triangle")).toEqual({
    kind: "filled-triangle", shaft: { x: 100 - length, y: 20 },
    points: [tip, { x: 100 - length, y: 20 - length / 2 }, { x: 100 - length, y: 20 + length / 2 }],
  });
  expect(connectorHead(tip, previous, width, "open-arrow")?.shaft.x).toBe(100 - width / 2);
  const radius = Math.max(3, 1.5 * width);
  expect(connectorHead(tip, previous, width, "circle")).toEqual({
    kind: "circle", center: { x: 100 - radius, y: 20 }, radius, shaft: { x: 100 - 2 * radius, y: 20 },
  });
});
