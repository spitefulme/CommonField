import { describe, expect, it } from "vitest";
import * as navigation from "../../../src/web/navigation-policy.js";
import { moveElbowSegment, projectConnectorRoute, type ConnectorObject } from "../../../src/board-content/connector-geometry.js";

describe("revision 589", () => {
  const auto = [{ x: 160, y: 80 }, { x: 400, y: 80 }, { x: 400, y: 240 }];

  it("materializes the first leg with the approved full perpendicular displacement", () => {
    expect(moveElbowSegment(auto, 0, { x: 0, y: 60 })).toEqual([
      { x: 280, y: 80 }, { x: 280, y: 140 }, { x: 400, y: 140 },
    ]);
  });

  it("materializes the last leg while keeping the end attached", () => {
    expect(moveElbowSegment(auto, 1, { x: -80, y: 0 })).toEqual([
      { x: 320, y: 80 }, { x: 320, y: 160 }, { x: 400, y: 160 },
    ]);
  });

  it("fits a wide board below the old pinch floor without changing its world center", () => {
    expect(navigation.fitBoardCamera({ left: -10000, top: 0, right: 10000, bottom: 500 },
      { left: 24, top: 72, right: 366, bottom: 750 }))
      .toEqual({ v: 1, cx: 0, cy: 250, zoom: 0.0171, fitFloor: 0.0171 });
  });

  it("keeps the center on the usable rectangle on a differently sized screen", () => {
    expect(navigation.restoreBoardCamera({ v: 1, cx: 150, cy: 200, zoom: 0.05, fitFloor: 0.04 },
      { left: 240, top: 72, right: 1240, bottom: 872 }))
      .toEqual({ x: 732.5, y: 462, zoom: 0.05 });
  });
});


it("routes a partial overlap outside both own endpoint interiors", () => {
  const first: ConnectorObject = { id: "a", boardId: "board", kind: "sticky", status: "live",
    x: 0, y: 0, width: 160, height: 160 };
  const last: ConnectorObject = { ...first, id: "b", x: 120, y: 100 };
  const path = projectConnectorRoute({ id: "line", boardId: "board", route: "elbow", bends: [], width: 3,
    start: { kind: "attached", objectId: first.id, anchor: { x: 0.5, y: 0.5 } },
    end: { kind: "attached", objectId: last.id, anchor: { x: 0.5, y: 0.5 } },
  }, new Map([[first.id, first], [last.id, last]]));
  expect(path).not.toBeNull();
  for (const [i, p] of path!.slice(1).entries()) {
    const prior = path![i]!;
    expect(p.x === prior.x || p.y === prior.y).toBe(true);
    for (const object of [first, last]) {
      if (p.x === prior.x && p.x > object.x && p.x < object.x + object.width)
        expect(Math.max(p.y, prior.y) <= object.y || Math.min(p.y, prior.y) >= object.y + object.height).toBe(true);
      if (p.y === prior.y && p.y > object.y && p.y < object.y + object.height)
        expect(Math.max(p.x, prior.x) <= object.x || Math.min(p.x, prior.x) >= object.x + object.width).toBe(true);
    }
  }
});
