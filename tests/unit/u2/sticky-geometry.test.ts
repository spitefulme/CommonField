import { describe, expect, it } from "vitest";
import * as geometry from "../../../src/board-content/sticky-geometry.js";

const sticky = { x: 0, y: 0, width: 200, height: 150 };

describe("U2 sticky geometry", () => {
  it("keeps the top-left fixed and uses exact 4:3 keyboard steps", () => {
    expect(geometry.resizeStickyByKeyboard(sticky, "increase")).toEqual({
      ...sticky,
      width: 220,
      height: 165,
    });
    expect(geometry.resizeStickyByKeyboard(sticky, "decrease")).toEqual({
      ...sticky,
      width: 180,
      height: 135,
    });
  });

  it("keeps a square square and never exceeds both dimension limits", () => {
    expect(
      geometry.resizeStickyByKeyboard({ ...sticky, height: 200 }, "increase"),
    ).toMatchObject({ width: 220, height: 220 });
    expect(
      geometry.resizeStickyByKeyboard(
        { ...sticky, width: 1_600, height: 1_200 },
        "increase",
      ),
    ).toMatchObject({ width: 1_600, height: 1_200 });
  });

  it("sets the exact reduced-ratio minimum rather than clipping one side", () => {
    expect(
      geometry.resizeStickyFromCorner(sticky, "bottom-right", 0),
    ).toMatchObject({ width: 107, height: 80.25 });
  });

  it("keeps the opposite corner fixed for a pointer resize", () => {
    expect(geometry.resizeStickyFromCorner(sticky, "top-left", 240)).toEqual({
      x: -40,
      y: -30,
      width: 240,
      height: 180,
    });
    expect(geometry.resizeStickyFromCorner(sticky, "top-right", 240)).toEqual({
      x: 0,
      y: -30,
      width: 240,
      height: 180,
    });
    expect(geometry.resizeStickyFromCorner(sticky, "bottom-left", 240)).toEqual({
      x: -40,
      y: 0,
      width: 240,
      height: 180,
    });
  });

  it("shortens both dimensions together at a quarter-grid world edge", () => {
    const nearEdge = { ...sticky, x: 999_784.75 };
    expect(
      geometry.resizeStickyByKeyboard(nearEdge, "increase"),
    ).toEqual({ ...nearEdge, width: 215, height: 161.25 });
    expect(
      geometry.resizeStickyFromCorner(
        { ...sticky, x: -999_990 },
        "bottom-left",
        240,
      ),
    ).toMatchObject({ x: -1_000_000, width: 210, height: 157.5 });
  });

  it("distinguishes the exact legacy corner boundary without shifting anchors", () => {
    expect(
      geometry.projectLegacyStickyGeometry({ x: 999_800, y: 999_800 }),
    ).toEqual({
      x: 999_800,
      y: 999_800,
      width: 200,
      height: 200,
      admission: "current",
    });
    expect(
      geometry.projectLegacyStickyGeometry({ x: 999_800.25, y: 999_800 }),
    ).toEqual({
      x: 999_800.25,
      y: 999_800,
      width: 200,
      height: 200,
      admission: "legacy-projected",
    });
  });

  it("rejects nonfinite and off-grid input and never resizes a legacy projection", () => {
    expect(geometry.projectLegacyStickyGeometry({ x: Infinity, y: 0 })).toBeNull();
    expect(
      geometry.resizeStickyByKeyboard({ ...sticky, x: 0.1 }, "increase"),
    ).toBeNull();
    expect(
      geometry.resizeStickyByKeyboard(
        { ...sticky, x: 999_800.25 },
        "increase",
      ),
    ).toBeNull();
    expect(
      geometry.resizeStickyFromCorner(sticky, "top-left", Number.NaN),
    ).toBeNull();
  });
});
