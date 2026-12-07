const worldLimit = 1_000_000;
const minimumSize = 80;
const maximumSize = 1_600;
const legacySize = 200;

type Point = Readonly<{ x: number; y: number }>;
export type StickyGeometry = Point &
  Readonly<{ width: number; height: number }>;

type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

type LegacyProjection = StickyGeometry &
  Readonly<{ admission: "current" | "legacy-projected" }>;

function isWorldCoordinate(value: number): boolean {
  return Math.abs(value) <= worldLimit && Number.isInteger(value * 4);
}

function isStickyDimension(value: number): boolean {
  return (
    value >= minimumSize &&
    value <= maximumSize &&
    Number.isInteger(value * 4)
  );
}

function fitsWorld({ x, y, width, height }: StickyGeometry): boolean {
  return (
    isWorldCoordinate(x) &&
    isWorldCoordinate(y) &&
    x + width <= worldLimit &&
    y + height <= worldLimit
  );
}

export function projectLegacyStickyGeometry(anchor: Point): LegacyProjection | null {
  if (!isWorldCoordinate(anchor.x) || !isWorldCoordinate(anchor.y))
    return null;

  const geometry = {
    x: anchor.x,
    y: anchor.y,
    width: legacySize,
    height: legacySize,
  };
  return {
    ...geometry,
    admission: fitsWorld(geometry) ? "current" : "legacy-projected",
  };
}

function greatestCommonDivisor(left: number, right: number): number {
  while (right !== 0) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left;
}

export function stickyRatio({ width, height }: StickyGeometry) {
  const units = greatestCommonDivisor(width * 4, height * 4);
  return { stepWidth: width / units, stepHeight: height / units, units };
}

function validSticky(geometry: StickyGeometry): boolean {
  return (
    isStickyDimension(geometry.width) &&
    isStickyDimension(geometry.height) &&
    fitsWorld(geometry)
  );
}

export function resizeStickyFromCorner(
  geometry: StickyGeometry,
  corner: Corner,
  projectedWidth: number,
): StickyGeometry | null {
  if (!validSticky(geometry) || !Number.isFinite(projectedWidth)) return null;

  const { stepWidth, stepHeight } = stickyRatio(geometry);
  const extendsLeft = corner === "top-left" || corner === "bottom-left";
  const extendsUp = corner === "top-left" || corner === "top-right";
  const anchorX = extendsLeft ? geometry.x + geometry.width : geometry.x;
  const anchorY = extendsUp ? geometry.y + geometry.height : geometry.y;
  const availableWidth = extendsLeft ? anchorX + worldLimit : worldLimit - anchorX;
  const availableHeight = extendsUp ? anchorY + worldLimit : worldLimit - anchorY;
  const minimumUnits = Math.ceil(
    Math.max(minimumSize / stepWidth, minimumSize / stepHeight),
  );
  const maximumUnits = Math.floor(
    Math.min(
      maximumSize / stepWidth,
      maximumSize / stepHeight,
      availableWidth / stepWidth,
      availableHeight / stepHeight,
    ),
  );
  if (minimumUnits > maximumUnits) return null;

  const units = Math.min(
    maximumUnits,
    Math.max(minimumUnits, Math.round(projectedWidth / stepWidth)),
  );
  const width = units * stepWidth;
  const height = units * stepHeight;
  return {
    x: extendsLeft ? anchorX - width : anchorX,
    y: extendsUp ? anchorY - height : anchorY,
    width,
    height,
  };
}

export function resizeStickyByKeyboard(
  geometry: StickyGeometry,
  direction: "increase" | "decrease",
): StickyGeometry | null {
  if (!validSticky(geometry)) return null;

  const { stepWidth, units } = stickyRatio(geometry);
  const step = Math.max(1, Math.round(20 / stepWidth));
  const projectedUnits = direction === "increase" ? units + step : units - step;
  return resizeStickyFromCorner(
    geometry,
    "bottom-right",
    projectedUnits * stepWidth,
  );
}
