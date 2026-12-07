import { expect, it } from "vitest";

const load = () => import("../../../src/web/sticky-auto-fit-v1.js");

it("chooses the largest integer that fits both measured axes", async () => {
  const { fitStickyText } = await load();
  expect(fitStickyText(160, 160, (size) => ({ width: size * 4, height: size * 3 })))
    .toMatchObject({ size: 32, overflow: false, padding: 16 });
});

it("requires overflow when the minimum is too large or metrics are unavailable", async () => {
  const { fitStickyText } = await load();
  expect(fitStickyText(80, 80, () => ({ width: 40, height: 70 })))
    .toMatchObject({ size: 12, overflow: true, padding: 12 });
  expect(fitStickyText(160, 160, () => undefined)).toMatchObject({ size: 12, overflow: true });
});

it("fits the rendered content box when a border consumes the last two pixels", async () => {
  const { fitStickyText } = await load();
  const measure = (size: number, lineHeight: number, width: number) => ({
    width, height: lineHeight * (size === 40 && width < 183 ? 4 : size > 40 ? 5 : 3),
  });
  expect(fitStickyText(215.25, 215.25, measure).size).toBe(40);
  expect(fitStickyText(215.25, 215.25, measure, 1)).toMatchObject({ size: 39, padding: 16, overflow: false });
});
