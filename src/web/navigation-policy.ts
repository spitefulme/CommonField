export type WheelSample = {
  at: number;
  ctrlKey: boolean;
  deltaMode: number;
  deltaX: number;
  deltaY: number;
};

export type GestureKind = "pan" | "zoom";

export function classifyWheelGesture(
  samples: readonly WheelSample[],
): GestureKind | null {
  const first = samples[0];
  if (!first) return null;
  if (first.ctrlKey || first.deltaMode !== 0) return "zoom";
  const bounded = samples
    .slice(0, 3)
    .filter((sample) => sample.at - first.at <= 40);
  if (bounded.some((sample) => Math.abs(sample.deltaX) >= 1)) return "pan";
  if (
    bounded.length >= 2 &&
    bounded[1]!.at - first.at <= 24 &&
    bounded.slice(0, 2).every((sample) => Math.abs(sample.deltaY) <= 50)
  )
    return "pan";
  if (bounded.length === 1 && Math.abs(first.deltaY) <= 50) return null;
  return "zoom";
}

export function continueWheelGesture(
  previous: { kind: GestureKind; lastAt: number } | null,
  at: number,
): { kind: GestureKind | null; fresh: boolean } {
  if (!previous || at - previous.lastAt >= 140)
    return { kind: null, fresh: true };
  return { kind: previous.kind, fresh: false };
}

const clamp = (value: number, minimum: number, maximum: number) =>
  Math.min(maximum, Math.max(minimum, value));
const finiteCoordinate = (value: number) =>
  Number.isFinite(value)
    ? Math.round(clamp(value, -1_000_000, 1_000_000) * 100) / 100
    : 0;

export function sanitizeView(
  view: { x: number; y: number; zoom: number },
  lastValidZoom: number,
  floor = 0.1,
) {
  const zoom =
    Number.isFinite(view.zoom) && view.zoom >= floor && view.zoom <= 4
      ? Math.max(floor, Math.round(view.zoom * 100) / 100)
      : Math.max(floor, Math.round(clamp(lastValidZoom, floor, 4) * 100) / 100);
  return { x: finiteCoordinate(view.x), y: finiteCoordinate(view.y), zoom };
}

type TouchPoint = Readonly<{ x: number; y: number }>;
type CameraView = { x: number; y: number; zoom: number };

export function touchSpan(first: TouchPoint, second: TouchPoint) {
  const distance = Math.hypot(second.x - first.x, second.y - first.y);
  if (!Number.isFinite(distance) || distance === 0) return undefined;
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2, distance };
}

type TouchSpan = NonNullable<ReturnType<typeof touchSpan>>;

export function projectTouchPinch(camera: CameraView, before: TouchSpan, after: TouchSpan, floor = 0.1): CameraView {
  const zoom = Math.max(floor, Math.round(clamp(camera.zoom * after.distance / before.distance, floor, 4) * 100) / 100);
  const x = after.x - (before.x - camera.x) / camera.zoom * zoom;
  const y = after.y - (before.y - camera.y) / camera.zoom * zoom;
  return sanitizeView({ x, y, zoom }, camera.zoom, floor);
}

export function sortNotesForKeyboard<
  T extends { id: string; x: number; y: number },
>(notes: readonly T[]): T[] {
  return [...notes].sort(
    (left, right) =>
      left.y - right.y || left.x - right.x || left.id.localeCompare(right.id),
  );
}

export type CameraBounds = Readonly<{ left: number; top: number; right: number; bottom: number }>;
export type BoardCameraPreference = Readonly<{ v: 1; cx: number; cy: number; zoom: number; fitFloor?: number }>;

export function fitBoardCamera(content: CameraBounds | undefined, viewport: CameraBounds): BoardCameraPreference | undefined {
  const width = viewport.right - viewport.left, height = viewport.bottom - viewport.top;
  if (!(width > 0 && height > 0)) return undefined;
  if (!content) return { v: 1, cx: 0, cy: 0, zoom: 1, fitFloor: 0.1 };
  const contentWidth = content.right - content.left, contentHeight = content.bottom - content.top;
  const cx = (content.left + content.right) / 2, cy = (content.top + content.bottom) / 2;
  const zoom = Math.min(4, width / (contentWidth || 1), height / (contentHeight || 1));
  if (contentWidth < 0 || contentHeight < 0 || !Number.isFinite(zoom) || zoom <= 0 ||
      !Number.isFinite(cx) || !Number.isFinite(cy)) return undefined;
  return { v: 1, cx, cy, zoom, fitFloor: Math.min(0.1, zoom) };
}

export function restoreBoardCamera(camera: BoardCameraPreference, view: CameraBounds): CameraView {
  return {
    x: (view.left + view.right) / 2 - camera.cx * camera.zoom,
    y: (view.top + view.bottom) / 2 - camera.cy * camera.zoom,
    zoom: camera.zoom,
  };
}

export function parseBoardCamera(raw: string | null): BoardCameraPreference | undefined {
  if (!raw) return undefined;
  try {
    const { v, cx, cy, zoom, fitFloor } = JSON.parse(raw);
    if (v !== 1 || !Number.isFinite(cx) || !Number.isFinite(cy) || Math.abs(cx) > 1e6 || Math.abs(cy) > 1e6 ||
        !Number.isFinite(zoom) || zoom <= 0 || zoom > 4 ||
        (fitFloor === undefined ? zoom < 0.1 : !Number.isFinite(fitFloor) || fitFloor <= 0 || fitFloor > Math.min(0.1, zoom))) return undefined;
    return { v, cx, cy, zoom, ...(fitFloor === undefined ? {} : { fitFloor }) };
  } catch { return undefined; }
}

export const boardCameraKey = (actorId: string, teamId: string, boardId: string) =>
  `commonfield.camera.v1:${actorId}:${teamId}:${boardId}`;

export function clearBoardCamera(key: string | undefined) {
  if (!key) return;
  try { localStorage.removeItem(key); } catch { /* Preference storage is optional. */ }
}
