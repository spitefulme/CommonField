/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import type { ConnectorObject } from "../../../src/board-content/connector-geometry.js";
const modules = import.meta.glob("../../../src/board-content/connector-geometry.ts", { eager: true });
const model = modules["../../../src/board-content/connector-geometry.ts"] as
  typeof import("../../../src/board-content/connector-geometry.js") | undefined;
const a = { id: "a", boardId: "board", kind: "sticky", status: "live", x: 0, y: 0, width: 100, height: 100 } as const;
const b = { ...a, id: "b", kind: "text", x: 200, width: 40, height: 24 } as const;
const start = { kind: "attached", objectId: "a", anchor: { x: 1, y: 0.5 } } as const;
const end = { kind: "attached", objectId: "b", anchor: { x: 0, y: 0.5 } } as const;
const free = { kind: "free", point: { x: 400.25, y: 70 } } as const;
const objects = new Map<string, ConnectorObject>([["a", a], ["b", b]]);
const edge = { id: "edge", boardId: "board", start, end };

describe("typed connector projection", () => {
  it("derives exact independent points from sticky and text geometry", () => {
    expect(model?.projectConnector(edge, objects)).toEqual({ start: { x: 100, y: 50 }, end: { x: 200, y: 12 } });
  });
  it("moves attached geometry through a shared selection delta while retaining the inherited free point", () => {
    expect(model?.projectSelectionMove(objects, [{ ...edge, end: free }], ["a"], { x: 2.25, y: -4 })).toEqual({
      objects: [{ ...a, x: 2.25, y: -4 }], connectors: [{ id: "edge", start: { x: 102.25, y: 46 }, end: free.point }],
    });
  });
  it("rejects wrong board, absent and tombstoned targets", () => {
    expect(model?.projectConnector(edge, new Map([["a", a]]))).toBeNull();
    for (const invalid of [{ ...b, boardId: "other" }, { ...b, status: "deleted" as const }])
      expect(model?.projectConnector(edge, new Map<string, ConnectorObject>([["a", a], ["b", invalid]]))).toBeNull();
  });
  it("rejects the same object, invalid anchors and off-grid inherited free points", () => {
    expect(model?.projectConnector({ ...edge, end: start }, objects)).toBeNull();
    expect(model?.projectConnector({ ...edge, end: { ...end, anchor: { x: 1.1, y: 0 } } }, objects)).toBeNull();
    expect(model?.projectConnector({ ...edge, end: { ...free, point: { x: 0.1, y: 0 } } }, objects)).toBeNull();
  });
  it("requires attachments on create and preserves an untouched free end on reattach", () => {
    const inherited = { ...edge, start: free };
    expect(model?.planConnectorAttachment(inherited, { kind: "create" }, objects)).toBeNull();
    expect(model?.planConnectorAttachment(inherited, { kind: "reattach", side: "end", endpoint: start }, objects)).toEqual({ ...inherited, end: start });
    expect(model?.planConnectorAttachment(edge, { kind: "reattach", side: "end", endpoint: free }, objects)).toBeNull();
  });
  it("rejects an invalid affected connector atomically and ignores unrelated ones", () => {
    expect(model?.projectSelectionMove(objects, [{ ...edge, end: { ...end, objectId: "gone" } }], ["a"], { x: 1, y: 0 })).toBeNull();
    expect(model?.projectSelectionMove(objects, [{ ...edge, start: free, end }], ["a"], { x: 1, y: 0 })).toEqual({ objects: [{ ...a, x: 1 }], connectors: [] });
  });
  it("admits no more than eight grid bends and orders arbitrary decimal keys exactly", () => {
    const points = Array.from({ length: 8 }, (_, i) => ({ x: i + 1, y: i + 2 }));
    expect(model?.straightConnectorPath({ start: { x: 0, y: 0 }, end: { x: 10, y: 11 } }, points)).toHaveLength(10);
    expect(model?.straightConnectorPath({ start: { x: 0, y: 0 }, end: { x: 10, y: 11 } }, [...points, { x: 9, y: 10 }])).toBeNull();
    expect(model?.compareConnectorOrder({ id: "a", zOrderKey: "99999999999999999999" }, { id: "b", zOrderKey: "100000000000000000000" })).toBe(-1);
    expect(model?.compareConnectorOrder({ id: "a", zOrderKey: "2" }, { id: "b", zOrderKey: "2" })).toBe(-1);
    expect(model?.compareConnectorOrder({ id: "a", zOrderKey: "02" }, { id: "b", zOrderKey: "2" })).toBeNull();
  });
});

it("keeps the full quarter-grid perpendicular delta beside a short adjacent leg", () => {
  const points = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 30 }, { x: 40, y: 30 }];
  expect(model!.moveElbowSegment(points, 1, { x: -2.25, y: 0 })).toEqual([{ x: 7.75, y: 0 }, { x: 7.75, y: 30 }]);
  expect(model!.moveElbowSegment(points, 1, { x: -10, y: 0 })).toEqual([{ x: 0, y: 30 }]);
  expect(model!.moveElbowSegment(points, 1, { x: 0, y: 1 })).toBeNull();
  expect(model!.moveElbowSegment(points, 1, { x: 0.2, y: 0 })).toBeNull();
  expect(points[1]).toEqual({ x: 10, y: 0 });
});

it("retains a collinear reversal when an exact moved leg aligns with the next segment", () => {
  const path = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 30 },
    { x: 20, y: 30 }, { x: 20, y: 0 }, { x: 30, y: 0 }];
  expect(model!.moveElbowSegment(path, 1, { x: 10, y: 0 }))
    .toEqual([{ x: 20, y: 0 }, { x: 20, y: 30 }, { x: 20, y: 0 }]);
});

it("derives the attached terminal of an inherited Elbow without rewriting its free endpoint", () => {
  const connector = { ...edge, route: "elbow", bends: [{ x: 150, y: 50 }],
    start: { ...start, anchor: { x: 0.5, y: 0.5 } },
    end: { ...free, point: { x: 400.25, y: 50 } } };
  expect(model!.projectConnectorRoute(connector, objects, false, true))
    .toEqual([{ x: 100, y: 50 }, { x: 150, y: 50 }, { x: 400.25, y: 50 }]);
  expect(model!.projectConnectorRoute({ ...connector, bends: [{ x: 75, y: 50 }] }, objects, false, true)).toBeNull();
  expect(model!.projectConnectorRoute({ ...connector, start: connector.end, end: connector.start },
    objects, false, true)).toEqual([{ x: 400.25, y: 50 }, { x: 150, y: 50 }, { x: 100, y: 50 }]);
});

it("derives a legal alternate terminal after a quarter-grid attachment ratio round trip", () => {
  const target = { ...a, id: "target", y: 120, width: 200 };
  const scene = new Map<string, ConnectorObject>([...objects, [target.id, target]]);
  const connector = { ...edge, route: "elbow", bends: [{ x: 150, y: 50 }, { x: 150, y: 12 }] };
  const attachment = { kind: "attached", objectId: target.id, anchor: { x: 1.75 / target.width, y: 0 } } as const;
  const repair = model!.projectConnectorEndDrag(connector, "end", attachment, scene);
  expect(repair?.bends).toBeUndefined();
  expect(repair?.points).toEqual([{ x: 100, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 12 },
    { x: 150, y: 120 }, { x: 223, y: 120 }, { x: 200, y: 120 }]);
  expect(model!.projectConnectorRoute({ ...connector, end: attachment }, scene, true, true)).toEqual(repair?.points);
  expect(model!.projectConnector({ ...connector, end: attachment }, scene)?.end.x).toBe(1.75);

  const fractional = { ...attachment, anchor: { x: 1.76 / target.width, y: 0 } };
  expect(model!.projectConnector({ ...edge, end: fractional }, scene)?.end.x).toBe(1.76);
  expect(model!.projectConnectorEndDrag(connector, "end", fractional, scene)?.points).toEqual(repair?.points);
  expect(model!.projectConnectorRoute({ ...connector, bends: [{ x: 150.01, y: 50 }] }, scene)).toBeNull();
});

it("derives both retargeted terminals while retaining the original authored bends", () => {
  const moved = { ...a, x: 10, y: 25 };
  const target = { ...b, id: "target", x: 240, y: 40 };
  const scene = new Map<string, ConnectorObject>([[moved.id, moved], [b.id, b], [target.id, target]]);
  const connector = { ...edge, route: "elbow", bends: [{ x: 150, y: 50 }, { x: 150, y: 12 }] };
  const attachment = { ...end, objectId: target.id, anchor: { x: 0, y: 0 } };
  const repair = model!.projectConnectorEndDrag(connector, "end", attachment, scene);
  expect(repair?.bends).toBeUndefined();
  expect(repair?.points).toEqual([{ x: 110, y: 75 }, { x: 150, y: 75 }, { x: 150, y: 12 },
    { x: 150, y: 40 }, { x: 240, y: 40 }]);
  expect(model!.projectConnectorRoute({ ...connector, end: attachment }, scene, true, true)).toEqual(repair?.points);
});
