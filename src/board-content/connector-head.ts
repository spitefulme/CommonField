import type { ConnectorAppearance } from "./connector-appearance.js";

type Point = Readonly<{ x: number; y: number }>;
type Head =
  | { kind: "circle"; center: Point; radius: number; shaft: Point }
  | { kind: "open-arrow" | "filled-triangle"; points: readonly Point[]; shaft: Point };

export function connectorHead(
  tip: Point, previous: Point, width: number, kind: ConnectorAppearance["endTip"],
): Head | undefined {
  const dx = tip.x - previous.x, dy = tip.y - previous.y;
  const length = Math.hypot(dx, dy);
  if (!length || kind === "none") return undefined;
  const x = dx / length, y = dy / length;
  const point = (back: number, side = 0) => ({ x: tip.x - x * back + y * side, y: tip.y - y * back - x * side });
  const shaft = (back: number) => point(Math.min(back, length));
  if (kind === "circle") {
    const radius = Math.max(3, 1.5 * width);
    return { kind, center: point(radius), radius, shaft: shaft(2 * radius) };
  }
  const size = Math.max(8, 4 * width);
  if (kind === "filled-triangle")
    return { kind, points: [tip, point(size, size / 2), point(size, -size / 2)], shaft: shaft(size) };
  const vertex = width / 2;
  const along = Math.sqrt(size ** 2 - (size / 2) ** 2);
  return { kind, points: [point(vertex + along, size / 2), point(vertex), point(vertex + along, -size / 2)],
    shaft: shaft(vertex) };
}
