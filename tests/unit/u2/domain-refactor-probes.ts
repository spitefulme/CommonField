import * as geometry from "../../../src/board-content/connector-geometry.js";
import { deriveConnectorJumps } from "../../../src/board-content/connector-crossings.js";

type Point = { x: number; y: number };
function segmentProbes(points: readonly Point[]) {
  const results: unknown[] = [];
  for (let index = 0; index < points.length - 1; index++) {
    results.push(geometry.addAutoElbowDogleg(points, index));
    for (const delta of [{ x: .25, y: 0 }, { x: -32, y: 0 }, { x: 0, y: .25 }, { x: 0, y: -32 }])
      results.push(geometry.moveElbowSegment(points, index, delta));
  }
  return results;
}

function doglegProbes() {
  const results: unknown[] = [];
  const values = [-1000000, -32, -.25, 0, .25, 1, 16, 32, 999968, 1000000];
  for (const x of values) for (const y of values) {
    const paths = [[{ x: 0, y: 0 }, { x, y }],
      [{ x: 0, y: 0 }, { x, y: 0 }, { x, y }],
      [{ x: 0, y: 0 }, { x: 0, y }, { x, y }]];
    for (const points of paths) results.push(...segmentProbes(points));
  }
  return results;
}

function routedProbes(connector: geometry.RoutedConnector, objects: ReadonlyMap<string, geometry.ConnectorObject>) {
  const results: unknown[] = [];
  for (const follow of [false, true]) for (const outward of [false, true])
    results.push(geometry.projectConnectorRoute(connector, objects, follow, outward));
  for (const side of ["start", "end"] as const)
    results.push(geometry.projectConnectorEndDrag(connector, side, { kind: "free", point: { x: 75, y: 75 } }, objects));
  return results;
}

function routeVariants(start: geometry.ConnectorGeometry["start"], end: geometry.ConnectorGeometry["end"], objects: ReadonlyMap<string, geometry.ConnectorObject>) {
  const results: unknown[] = [];
  for (const route of ["straight", "elbow"]) for (const bends of [[], [{ x: 150, y: 50 }], [{ x: 150, y: 50 }, { x: 150, y: 150 }]])
    results.push(...routedProbes({ id: "edge", boardId: "board", start, end, route, bends }, objects));
  return results;
}

function sceneProbes() {
  const results: unknown[] = [];
  const object = { id: "a", boardId: "board", kind: "sticky", status: "live", x: 0, y: 0, width: 100, height: 100 } as const;
  for (const x of [-100, 0, 50, 100, 200]) for (const y of [-100, 0, 50, 100, 200]) {
    const objects = new Map<string, geometry.ConnectorObject>([["a", object], ["b", { ...object, id: "b", x, y }]]);
    for (const anchor of [{ x: 0, y: 0 }, { x: 1, y: .5 }, { x: .5, y: 1 }]) {
      const start = { kind: "attached", objectId: "a", anchor } as const;
      const end = { kind: "attached", objectId: "b", anchor } as const;
      results.push(...routeVariants(start, end, objects));
    }
  }
  return results;
}

export function domainGeometryProbes() {
  const results = [...doglegProbes(), ...sceneProbes()];
  for (const id of ["Z", "a", "é", "😀"]) for (const zOrderKey of ["0", "00", "2", "10", "999999999999999999999", "1\n", "١"])
    results.push(geometry.compareConnectorOrder({ id, zOrderKey }, { id: "a", zOrderKey: "2" }));
  const routes = Object.freeze([
    { id: "a", zOrderKey: "5", points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] },
    { id: "b", zOrderKey: "2", points: [{ x: 40, y: -30 }, { x: 40, y: 40 }] },
  ]);
  const reversed = [...routes];
  reversed.reverse();
  results.push(deriveConnectorJumps(routes), deriveConnectorJumps(reversed));
  return results;
}
