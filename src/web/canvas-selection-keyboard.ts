import {
  projectSelectionMove, type ConnectorGeometry, type ConnectorObject,
} from "../board-content/connector-geometry.js";

type Canvas = Readonly<{
  objects: ReadonlyMap<string, ConnectorObject>;
  connectors: readonly ConnectorGeometry[];
  selection: readonly string[];
  editable: boolean;
  focus: "canvas" | "editor" | "overlay" | "handle";
}>;
type KeyIntent = Readonly<{
  key: string;
  isComposing?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}>;
type Move = NonNullable<ReturnType<typeof projectSelectionMove>>;
type Result = { kind: "pass" | "clear" | "blocked" } |
  { kind: "pan"; delta: { x: number; y: number } } |
  { kind: "move"; result: Move };

// Browser controls own ARIA/focus and submission. The move result is the
// same all-or-nothing geometry projection used by the canvas domain.
export function planCanvasSelectionKey(canvas: Canvas, event: KeyIntent): Result {
  if (event.isComposing || canvas.focus !== "canvas" ||
      event.altKey || event.ctrlKey || event.metaKey) return { kind: "pass" };
  if (event.key === "Escape")
    return { kind: canvas.selection.length ? "clear" : "pass" };
  const step = event.shiftKey ? 1 : 10;
  let delta;
  switch (event.key) {
    case "ArrowLeft": delta = { x: -step, y: 0 }; break;
    case "ArrowRight": delta = { x: step, y: 0 }; break;
    case "ArrowUp": delta = { x: 0, y: -step }; break;
    case "ArrowDown": delta = { x: 0, y: step }; break;
    default: return { kind: "pass" };
  }
  if (!canvas.selection.length) return { kind: "pan", delta };
  if (!canvas.editable) return { kind: "blocked" };
  const result = projectSelectionMove(canvas.objects, canvas.connectors, canvas.selection, delta);
  return result ? { kind: "move", result } : { kind: "blocked" };
}
