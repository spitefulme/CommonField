import type { StickyGeometry } from "./sticky-geometry.js";

type Delta = Readonly<{ x: number; y: number }>;
export type SelectionRectangle = StickyGeometry & Readonly<{
  id: string;
  admission?: "current" | "legacy-projected";
}>;
const limit = 1_000_000;
const worldSpan = 2 * limit;
const quarter = (value: number) => Number.isSafeInteger(value * 4);

export function translateSelection(
  selection: readonly SelectionRectangle[],
  requested: Delta,
): SelectionRectangle[] | null {
  if (!quarter(requested.x) || !quarter(requested.y)) return null;
  const ids = new Set<string>();
  let minX = -Infinity, maxX = Infinity;
  let minY = -Infinity, maxY = Infinity;
  let recovering = false;
  for (const item of selection) {
    const { id, x, y, width, height } = item;
    if (!id || ids.has(id) || ![x, y, width, height].every(quarter) ||
        width <= 0 || height <= 0 || width > worldSpan || height > worldSpan ||
        Math.abs(x) > limit || Math.abs(y) > limit) return null;
    ids.add(id);
    const outside = x + width > limit || y + height > limit;
    if (outside && item.admission !== "legacy-projected") return null;
    recovering ||= outside;
    minX = Math.max(minX, -limit - x);
    maxX = Math.min(maxX, limit - x - width);
    minY = Math.max(minY, -limit - y);
    maxY = Math.min(maxY, limit - y - height);
  }
  if (minX > maxX || minY > maxY) return null;
  // A legacy recovery requires an explicitly legal requested movement.
  if (recovering && (requested.x < minX || requested.x > maxX || requested.y < minY || requested.y > maxY))
    return null;
  const x = Math.max(minX, Math.min(maxX, requested.x));
  const y = Math.max(minY, Math.min(maxY, requested.y));
  return selection.map((item) => ({
    ...item, x: item.x + x, y: item.y + y,
    ...(item.admission === "legacy-projected" ? { admission: "current" as const } : {}),
  }));
}
