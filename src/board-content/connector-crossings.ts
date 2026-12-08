import { compareConnectorOrder, type ConnectorSceneOrder } from "./connector-geometry.js";

type Point = Readonly<{ x: number; y: number }>;
export type RoutedConnector = Readonly<{
  id: string; zOrderKey: string; points: readonly Point[]; lineJumps?: boolean;
} & ConnectorSceneOrder>;
type Jump = { id: string; segment: number; point: Point; width: 20; height: 10 };
type LocatedJump = Jump & { fraction: number };

const subtract = (left: Point, right: Point) => ({ x: left.x - right.x, y: left.y - right.y });
const cross = (left: Point, right: Point) => left.x * right.y - left.y * right.x;

function crossing(a: Point, b: Point, c: Point, d: Point) {
  const primary = subtract(b, a);
  const other = subtract(d, c);
  const denominator = cross(primary, other);
  if (denominator === 0) return null;
  const offset = subtract(c, a);
  const t = cross(offset, other) / denominator;
  const u = cross(offset, primary) / denominator;
  if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
  return { fraction: t, point: { x: a.x + t * primary.x, y: a.y + t * primary.y } };
}

function routeHits(route: RoutedConnector, lowerRoutes: readonly RoutedConnector[]) {
    const hits = new Map<string, LocatedJump>();
    for (const lower of lowerRoutes) {
      for (let i = 0; i < route.points.length - 1; i++) {
        for (let k = 0; k < lower.points.length - 1; k++) {
          const hit = crossing(route.points[i]!, route.points[i + 1]!, lower.points[k]!, lower.points[k + 1]!);
          if (hit) hits.set(`${i}:${hit.fraction}`, {
            id: route.id, segment: i, ...hit, width: 20, height: 10,
          });
        }
      }
    }
  return hits;
}

// This renderer-facing result is derived from immutable route vertices.
// It never emits attachment targets or storage mutations.
export function deriveConnectorJumps(routes: readonly RoutedConnector[]): Jump[] | null {
  const ids = new Set<string>();
  for (const route of routes) {
    if (!route.id || ids.has(route.id) || route.points.length < 2 ||
        compareConnectorOrder(route, route) === null ||
        !route.points.every(({ x, y }) => Math.abs(x) <= 1_000_000 && Math.abs(y) <= 1_000_000))
      return null;
    ids.add(route.id);
  }

  const ordered = [...routes].sort((a, b) => compareConnectorOrder(a, b)!);
  const jumps: Jump[] = [];
  for (const [index, route] of ordered.entries()) {
    if (route.lineJumps === false) continue;
    const hits = routeHits(route, ordered.slice(0, index));
    for (const { id, segment, point, width, height } of [...hits.values()].sort(
      (a, b) => a.segment - b.segment || a.fraction - b.fraction,
    )) jumps.push({ id, segment, point, width, height });
  }
  return jumps;
}
