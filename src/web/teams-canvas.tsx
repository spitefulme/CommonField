import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type PointerEvent,
} from "react";
import {
  automaticElbowPath,
  compareConnectorOrder,
  connectorTerminalClearance,
  moveElbowSegment,
  planConnectorAttachment,
  projectConnectorEndDrag,
  projectConnectorRoute,
  projectSelectionMove,
  straightConnectorPath,
  type ConnectorGeometry,
  type ConnectorObject,
} from "../board-content/connector-geometry.js";
import { deriveConnectorJumps } from "../board-content/connector-crossings.js";
import { connectorHead } from "../board-content/connector-head.js";
import type { ConnectorAppearance } from "../board-content/connector-appearance.js";
import { planCanvasSelectionKey } from "./canvas-selection-keyboard.js";
import {
  classifyWheelGesture,
  clearBoardCamera,
  continueWheelGesture,
  fitBoardCamera,
  parseBoardCamera,
  projectTouchPinch,
  restoreBoardCamera,
  sanitizeView,
  touchSpan,
  type CameraBounds,
  type GestureKind,
  type WheelSample,
} from "./navigation-policy.js";
import type { TeamsSessionView } from "./teams-session.js";
import {
  projectMixedResizeV1,
  type TextLayoutV1,
} from "../board-content/text-layout-v1.js";
import { BoardActionMenu, LineChoice } from "./teams-board-menu.js";
import { BoardAbout } from "./board-about.js";
import {
  FittedStickyText,
  stickyFitBorder,
  useStickyFit,
} from "./teams-sticky-fit.js";
import { ToolIcon } from "./board-tool-icon.js";
import { stickyRatio } from "../board-content/sticky-geometry.js";

type Point = Readonly<{ x: number; y: number }>;
type TouchCamera = ReturnType<typeof sanitizeView>;
// Presence and value domain are independent: callers may omit these properties
// or explicitly supply undefined under exactOptionalPropertyTypes. Partial
// preserves that contract without repeating an optional marker on a union.
type CanvasTouch = {
  points: Map<number, Point>;
  mode: "blank" | "object" | "direct" | "pan" | "pinch";
  origin: Point;
  moved: boolean;
  base: TouchCamera;
  camera: TouchCamera;
  span?: ReturnType<typeof touchSpan>;
} & Partial<{
  objectButton: HTMLButtonElement | undefined;
}>;
const touchSlop = 4;
// A button tap can drift without becoming a canvas drag. WebKit may omit the
// compatibility click, so accept modest drift during the native release.
const menuTapSlop = 12;
const doubleTapInterval = 300;
// Where the second tap may land relative to the first. Each tap still has to stay
// within touchSlop, but two separate finger contacts on the same note rarely land
// within 4px of each other. The tap must also hit the same note.
const doubleTapSlop = 24;
type Colour = "yellow" | "pink" | "blue" | "green" | "orange" | "purple";
type Field = Readonly<{
  id: string;
  field: string;
  revision: string;
  head: string;
}>;
type ObjectDto = Readonly<
  Omit<ConnectorObject, "status" | "kind" | "admission"> & {
    admission?: ConnectorObject["admission"];
    text: string;
    version: string;
    fields: readonly Field[];
  }
> &
  (
    | {
        kind: "sticky";
        colour: Colour;
        creationAspectRatio: Readonly<{ a: number; b: number }>;
      }
    | { kind: "text" }
  );
type ConnectorDto = ConnectorGeometry &
  ConnectorAppearance &
  Readonly<
    {
      route: "straight" | "elbow";
      bends: readonly Point[];
      zOrderKey: string;
      version: string;
      fields: readonly Field[];
    } & Partial<{
      sceneRank: string | undefined;
    }>
  >;
export type TeamsCanvasSnapshot = Readonly<{
  contract: "teams-v1";
  board: Readonly<{
    boardId: string;
    teamId: string;
    title: string;
    lifecycle: "live" | "deleted" | "purged";
    lifecycleRevision: string;
  }>;
  snapshotRevision: string;
  eventCursor: string;
  objects: readonly ObjectDto[];
  connectors: readonly ConnectorDto[];
  deleted: readonly Readonly<
    {
      id: string;
      boardId: string;
      kind: "sticky" | "text" | "connector" | "board";
      revision: string;
    } & Partial<{
      fields: readonly Field[] | undefined;
    }>
  >[];
}>;

export function CanvasObjectFrame({
  x,
  y,
  style,
  ...props
}: ComponentPropsWithRef<"article"> & Point) {
  return (
    <article
      {...props}
      style={{ ...style, transform: `translate(${x}px, ${y}px)` }}
    />
  );
}

function objectLabel(object: ObjectDto): string {
  return object.kind === "text"
    ? "text object"
    : `sticky ${object.text.slice(0, 30) || "note"}`;
}

function moveProjection<T extends Point>(
  base: ReadonlyMap<string, T>,
  move: TeamsMove | undefined,
) {
  if (!move) return base;
  const projected = new Map(base);
  for (const id of move.ids) {
    const object = projected.get(id);
    if (object)
      projected.set(id, {
        ...object,
        x: object.x + move.dx,
        y: object.y + move.dy,
      });
  }
  return projected;
}

type Jump = NonNullable<ReturnType<typeof deriveConnectorJumps>>[number];
function pathFor(points: readonly Point[], jumps: readonly Jump[]) {
  let path = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length > 0) {
      const dx = (b.x - a.x) / length,
        dy = (b.y - a.y) / length;
      let used = 0;
      for (const { point, width, height, segment } of jumps) {
        if (i - 1 !== segment) continue;
        const half = width / 2;
        const at = Math.hypot(point.x - a.x, point.y - a.y);
        if (at - half < used || at + half > length) continue;
        path +=
          ` L ${point.x - dx * half} ${point.y - dy * half}` +
          ` Q ${point.x + dy * height * 2} ${point.y - dx * height * 2} ${point.x + dx * half} ${point.y + dy * half}`;
        used = at + half;
      }
    }
    path += ` L ${b.x} ${b.y}`;
  }
  return path;
}

const tips = ["open-arrow", "filled-triangle", "circle"] as const;
const tipSymbols = {
  none: "–",
  "open-arrow": "›",
  "filled-triangle": "▸",
  circle: "●",
} as const;

export type TeamsMove = { ids: string[]; dx: number; dy: number };
export type PendingTeamsMove = Readonly<{
  snapshot: TeamsCanvasSnapshot;
  move: TeamsMove;
}>;
type ObjectDrag = Readonly<{
  snapshot: TeamsCanvasSnapshot;
  screen: Point;
  pointer: number;
  zoom: number;
  ids: string[];
  pendingMove: PendingTeamsMove | undefined;
}>;
export type TeamsResize = ({ id: string } | { ids: string[] }) & {
  anchor: Point;
  scale: number;
  keyboard?: boolean;
};
export type TeamsGroupEdit = { kind: "duplicate" | "delete"; ids: string[] };
export type TeamsHistoryControls = Partial<Record<"Undo" | "Redo", () => void>>;
type Attached = Extract<ConnectorDto["start"], { kind: "attached" }>;
type ConnectorChange =
  | ({ field: "appearance" } & Partial<ConnectorAppearance>)
  | { field: "route"; route: ConnectorDto["route"]; bends: readonly Point[] }
  | {
      field: "endpoints";
      start: ConnectorDto["start"];
      end: ConnectorDto["end"];
      bends?: readonly Point[];
    };
export type TeamsConnectorAction =
  | {
      kind: "create-connector";
      connector: ConnectorAppearance & {
        id: string;
        start: Attached;
        end: Attached;
        route: ConnectorDto["route"];
        bends: readonly Point[];
        zOrderKey: string;
      };
    }
  | { kind: "edit-connector"; id: string; change: ConnectorChange }
  | { kind: "reorder-connector"; id: string; zOrderKey: string };
type BoardTool = "select" | "hand" | "sticky" | "text" | "connection";
const boardTools = [
  ["select", "Select", "V"],
  ["hand", "Hand", "H"],
  ["sticky", "Sticky", "N"],
  ["text", "Text", "T"],
  ["connection", "Connection", "L"],
] as const;
const connectionAnchors = [
  ["left", { x: 0, y: 0.5 }],
  ["top", { x: 0.5, y: 0 }],
  ["right", { x: 1, y: 0.5 }],
  ["bottom", { x: 0.5, y: 1 }],
] as const;

type BoardDraft = Readonly<{
  position: Point;
  width: number;
  height: number;
  colour?: Colour;
  placement?: true;
  content: React.ReactNode;
}>;
function resizeProjection<T extends GeometryDraftBox>(
  base: ReadonlyMap<string, T>,
  preview: ReadonlyMap<string, GeometryDraftBox>,
): ReadonlyMap<string, T> {
  if (!preview.size) return base;
  return new Map(
    [...base].map(([id, object]) => {
      const box = preview.get(id);
      return [
        id,
        box
          ? {
              ...object,
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
            }
          : object,
      ];
    }),
  );
}

export type GeometryDraftBox = Readonly<
  Point & { id: string; width: number; height: number }
>;
export type PendingGeometry = {
  boxes:
    | readonly (GeometryDraftBox &
        Partial<{
          layout: TextLayoutV1 | undefined;
        }>)[]
    | undefined;
  connector:
    | {
        id: string;
        change: ConnectorChange;
      }
    | undefined;
};

type BoardCamera = {
  scope: string;
  pan: Point;
  zoom: number;
  fitFloor: number;
};
export type PhoneChromeActions = {
  signOut: () => void;
} & Partial<{
  invite: ((anchor: HTMLButtonElement) => void) | undefined;
}>;
type CanvasProps = {
  snapshot: TeamsCanvasSnapshot;
  saveControls?: React.ReactNode;
} & Partial<{
  onCursor: ((position: Point | null) => void) | undefined;
  remoteCursors:
    | readonly ({
        connectionId: string;
        displayName: string;
      } & Partial<{
        cursor: Point | undefined;
      }>)[]
    | undefined;
  phoneActions: PhoneChromeActions | undefined;
  cameraKey: string | undefined;
  inviteOpen: boolean | undefined;
  onOpenObjects: (() => void) | undefined;
  camera: React.RefObject<BoardCamera | null> | undefined;
  boardDraft: BoardDraft | undefined;
  onStickyColour: ((id: string, colour: Colour) => void) | undefined;
  boardShell: boolean | undefined;
  onAddSticky: ((position: Point) => void) | undefined;
  onConnector: ((action: TeamsConnectorAction) => void) | undefined;
  onAddText: ((position: Point) => void) | undefined;
  layouts: ReadonlyMap<string, TextLayoutV1> | undefined;
  onMove: ((move: TeamsMove) => void) | undefined;
  pendingMove: PendingTeamsMove | undefined;
  pendingGeometry: PendingGeometry | undefined;
  history: TeamsHistoryControls | undefined;
  onEdit: ((id: string, initialText?: string) => void) | undefined;
  onResize: ((resize: TeamsResize) => void) | undefined;
  onGroupEdit: ((edit: TeamsGroupEdit) => void) | undefined;
  fitResize:
    | ((resize: TeamsResize) => {
        scale: number;
        objects: ReturnType<typeof projectMixedResizeV1>;
      })
    | undefined;
  geometryDraftBoxes: readonly GeometryDraftBox[] | undefined;
}>;

function matchingPointerGesture<Gesture extends { pointer: number }>(
  gesture: Gesture | undefined,
  event: { pointerId: number },
): Gesture | undefined {
  // Compatibility events may omit pointerId. No gesture is never a match.
  if (!gesture) return undefined;
  return gesture.pointer === event.pointerId ? gesture : undefined;
}

function CanonicalText({ layout }: { readonly layout: TextLayoutV1 }) {
  return (
    <span className="teams-canonical-text" aria-hidden="true">
      {layout.lines.map((line) => {
        let at = 0;
        return (
          <span key={line.start}>
            {line.fallbackRanges.map((range) => {
              const before = line.text.slice(at, range.start - line.start);
              at = range.end - line.start;
              return (
                <React.Fragment key={range.start}>
                  {before}
                  <i className="teams-fallback-glyph" />
                </React.Fragment>
              );
            })}
            {line.text.slice(at)}
          </span>
        );
      })}
    </span>
  );
}

function StickyFitFrame({
  sticky,
  text,
  width,
  height,
  children,
}: {
  sticky: boolean;
  text: string;
  width: number;
  height: number;
  children: (
    fit: ReturnType<typeof useStickyFit>,
    descriptionId: string,
  ) => React.ReactElement;
}) {
  const descriptionId = useId();
  return children(useStickyFit(text, width, height, sticky), descriptionId);
}

function textHeadOf(object: ObjectDto | undefined) {
  const field = object?.fields.find(
    (entry) => entry.id === object.id && entry.field === "text",
  );
  return field && `${field.revision}:${field.head}`;
}

function anchorPoint(
  object: Pick<ConnectorObject, "x" | "y" | "width" | "height">,
  anchor: Point,
) {
  return {
    x: object.x + object.width * anchor.x,
    y: object.y + object.height * anchor.y,
  };
}

function objectPaintOrder(
  left: Pick<ConnectorObject, "id" | "kind">,
  right: Pick<ConnectorObject, "id" | "kind">,
) {
  const kindOrder =
    Number(left.kind === "text") - Number(right.kind === "text");
  if (kindOrder) return kindOrder;
  if (left.id < right.id) return -1;
  return left.id > right.id ? 1 : 0;
}

function makeAttachment(
  object: ConnectorObject,
  toward: ConnectorObject,
): Attached {
  const dx = toward.x + toward.width / 2 - object.x - object.width / 2;
  const dy = toward.y + toward.height / 2 - object.y - object.height / 2;
  return {
    kind: "attached",
    objectId: object.id,
    anchor:
      Math.abs(dx) >= Math.abs(dy)
        ? { x: dx >= 0 ? 1 : 0, y: 0.5 }
        : { x: 0.5, y: dy >= 0 ? 1 : 0 },
  };
}

function straightEditPath(
  link: (ConnectorDto & { points: Point[] }) | undefined,
) {
  if (link?.route !== "straight") return undefined;
  if (link.points.length === link.bends.length + 2) return link.points;
  return link.points.slice(
    link.start.kind === "attached" ? 1 : 0,
    link.end.kind === "attached" ? -1 : undefined,
  );
}

function pendingConnector(
  original: ConnectorDto,
  pending: PendingGeometry["connector"],
) {
  const change = pending?.id === original.id ? pending.change : undefined;
  if (change?.field === "route")
    return { ...original, route: change.route, bends: change.bends };
  if (change?.field === "endpoints")
    return {
      ...original,
      start: change.start,
      end: change.end,
      bends: change.bends ?? original.bends,
    };
  return original;
}

function keyAxisDelta(
  key: string,
  positive: string,
  negative: string,
  step: number,
) {
  if (key === positive) return step;
  return key === negative ? -step : 0;
}

function straightBendPosition(point: Point, delta: Point) {
  return {
    x: Math.round((point.x + delta.x) * 4) / 4,
    y: Math.round((point.y + delta.y) * 4) / 4,
  };
}

function menuShortcut(name: string) {
  if (name === "Edit text" || name === "Edit bends") return "Enter";
  if (name === "Increase size") return "Alt+Up";
  if (name === "Reduce size") return "Alt+Down";
  return name.startsWith("Delete") ? "Del" : undefined;
}

function historyForKey(
  history: TeamsHistoryControls | undefined,
  key: string,
  shift: boolean,
) {
  if (key === "z") return history?.[shift ? "Redo" : "Undo"];
  return key === "y" ? history?.Redo : undefined;
}

function canvasInstruction(live: boolean, editable: boolean) {
  if (!live) return "This board is unavailable.";
  return editable
    ? "Use arrow keys to move a selected object."
    : "Read-only. Board edits are unavailable.";
}

function moveNotice(held: boolean, cancelled: boolean) {
  if (held) return "Moving · not saved yet";
  return cancelled ? "Move cancelled" : "";
}

function toolDisabled(
  name: BoardTool,
  props: Pick<CanvasProps, "onAddSticky" | "onAddText" | "onConnector">,
) {
  if (name === "sticky") return !props.onAddSticky;
  if (name === "text") return !props.onAddText;
  return name === "connection" && !props.onConnector;
}

function routeDash(style: ConnectorAppearance["style"], preview: boolean) {
  if (preview || style === "dashed") return "8 5";
  return style === "dotted" ? "1 4" : undefined;
}

function patternDash(style: ConnectorAppearance["style"]) {
  if (style === "dashed") return "5 4";
  return style === "dotted" ? "1 3" : undefined;
}

function objectMenuLabel(count: number, object: ObjectDto) {
  if (count > 1) return "Selection actions";
  return object.kind === "sticky" ? "Note actions" : "Text actions";
}

function bendEditLabel(link: ConnectorDto & { points: Point[] }) {
  if (link.route === "straight") return "Edit bends";
  return link.points.length >= 4 ? "Edit elbow handles" : "Edit endpoints";
}

function canvasTouchMode(
  blank: boolean,
  hand: boolean,
  object: HTMLButtonElement | undefined,
): CanvasTouch["mode"] {
  if (blank || hand) return "blank";
  return object ? "object" : "direct";
}

function endpointTip(route: ConnectorDto & { points: Point[] }, index: number) {
  if (index === 0) return route.startTip;
  return index === route.points.length - 1 ? route.endTip : "none";
}

function attachmentEndpoint(
  target: ConnectorObject,
  peer: ConnectorObject | undefined,
  anchor: Point | undefined,
): Attached {
  if (anchor) return { kind: "attached", objectId: target.id, anchor };
  if (peer) return makeAttachment(target, peer);
  return { kind: "attached", objectId: target.id, anchor: { x: 0.5, y: 0.5 } };
}

type SelectionBounds = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};
function resizeHandles(
  bounds: SelectionBounds | null,
  sticky: boolean,
  enabled: boolean,
) {
  if (!bounds) return [];
  if (!enabled) return [];
  if (sticky)
    return [
      ["top left", bounds.left, bounds.top, bounds.right, bounds.bottom],
      ["top right", bounds.right, bounds.top, bounds.left, bounds.bottom],
      ["bottom left", bounds.left, bounds.bottom, bounds.right, bounds.top],
      ["bottom right", bounds.right, bounds.bottom, bounds.left, bounds.top],
    ] as const;
  return [
    [
      "left",
      bounds.left,
      (bounds.top + bounds.bottom) / 2,
      bounds.right,
      bounds.top,
    ],
    [
      "right",
      bounds.right,
      (bounds.top + bounds.bottom) / 2,
      bounds.left,
      bounds.top,
    ],
  ] as const;
}

function objectContent(
  object: ObjectDto,
  fit: ReturnType<typeof useStickyFit>,
  shell: boolean | undefined,
  layout: TextLayoutV1 | undefined,
) {
  if (object.kind !== "text")
    return shell ? (
      <FittedStickyText text={object.text} fit={fit} />
    ) : (
      object.text
    );
  if (layout) return <CanonicalText layout={layout} />;
  return <span aria-label="Text placement">Text</span>;
}

function connectorHeadElement(
  head: ReturnType<typeof connectorHead>,
  side: "start" | "end",
  colour: string,
  width: number,
) {
  if (!head) return null;
  if (head.kind === "circle")
    return (
      <circle
        key={side}
        cx={head.center.x}
        cy={head.center.y}
        r={head.radius}
        fill={colour}
        aria-hidden="true"
      />
    );
  return (
    <path
      key={side}
      d={
        pathFor(head.points, []) + (head.kind === "filled-triangle" ? " Z" : "")
      }
      fill={head.kind === "filled-triangle" ? colour : "none"}
      stroke={head.kind === "open-arrow" ? colour : "none"}
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    />
  );
}

function straightConnectionPreview(
  start: Point | undefined,
  end: Point | undefined,
) {
  if (start && end) return automaticElbowPath({ start, end });
  return undefined;
}

function oppositeSide(side: "start" | "end") {
  return side === "start" ? "end" : "start";
}

function scopedCamera(
  camera: React.RefObject<BoardCamera | null> | undefined,
  scope: string,
) {
  return camera?.current?.scope === scope ? camera.current : null;
}

function currentSnapshotValue<T extends { snapshot: TeamsCanvasSnapshot }>(
  value: T | undefined,
  snapshot: TeamsCanvasSnapshot,
  enabled: unknown,
) {
  if (!enabled) return undefined;
  if (value?.snapshot !== snapshot) return undefined;
  return value;
}

function currentHeldValue<
  T extends { drag: { snapshot: TeamsCanvasSnapshot } },
>(
  value: T | undefined,
  drag: T["drag"] | undefined,
  snapshot: TeamsCanvasSnapshot,
) {
  if (value?.drag !== drag || value?.drag.snapshot !== snapshot)
    return undefined;
  return value;
}

function currentResizePreview<
  T extends { drag: { snapshot: TeamsCanvasSnapshot }; objects: unknown },
>(
  value: T | undefined,
  drag: T["drag"] | undefined,
  valid: (drag: T["drag"]) => boolean,
): T["objects"] | undefined {
  if (!value) return undefined;
  if (value.drag !== drag || !valid(value.drag)) return undefined;
  return value.objects;
}

function currentConnectorPreview<
  T extends { snapshot: TeamsCanvasSnapshot; id: string },
>(
  value: T | undefined,
  snapshot: TeamsCanvasSnapshot,
  id: string | undefined,
  enabled: boolean,
) {
  if (!enabled) return undefined;
  if (value?.snapshot !== snapshot || value.id !== id) return undefined;
  return value;
}

function currentRetarget<
  T extends { snapshot: TeamsCanvasSnapshot; connectorId: string },
>(
  value: T | undefined,
  snapshot: TeamsCanvasSnapshot,
  id: string | undefined,
  enabled: unknown,
) {
  if (!enabled) return undefined;
  if (value?.snapshot !== snapshot || value.connectorId !== id)
    return undefined;
  return value;
}

function pointsForElbow<T extends { points: Point[] }>(
  preview: T | undefined,
  route: ConnectorDto["route"] | undefined,
) {
  return route === "elbow" ? preview?.points : undefined;
}

type ConnectionDraft = {
  snapshot: TeamsCanvasSnapshot;
  start: Attached;
  pointer: Point;
};
function connectionStart(
  source: ConnectorObject | undefined,
  connection: ConnectionDraft | undefined,
) {
  if (source && connection) return anchorPoint(source, connection.start.anchor);
  return undefined;
}

function connectionEnd(
  target: ConnectorObject | undefined,
  attachment: Attached | undefined,
  fallback: Point | undefined,
) {
  if (target && attachment) return anchorPoint(target, attachment.anchor);
  return fallback;
}

function connectionPreviewPath(
  connection: ConnectionDraft | undefined,
  attachment: Attached | undefined,
  start: Point | undefined,
  end: Point | undefined,
  boardId: string,
  geometry: ReadonlyMap<string, ConnectorObject>,
) {
  if (connection && attachment)
    return projectConnectorRoute(
      {
        id: "preview",
        boardId,
        start: connection.start,
        end: attachment,
        route: "elbow",
        bends: [],
        width: 3,
      },
      geometry,
    );
  return straightConnectionPreview(start, end);
}

function previewSegments(points: Point[] | undefined) {
  const occurrences = new Map<string, number>();
  return points?.slice(1).map((end, index) => {
    const start = points[index]!;
    const signature = JSON.stringify([start.x, start.y, end.x, end.y]);
    const occurrence = occurrences.get(signature) ?? 0;
    occurrences.set(signature, occurrence + 1);
    return { start, end, identity: `${signature}:${occurrence}` };
  });
}

function SnapshotCanvas({
  onCursor,
  remoteCursors,
  snapshot,
  layouts,
  onMove,
  pendingMove,
  pendingGeometry,
  history,
  onEdit,
  onResize,
  onGroupEdit,
  onAddText,
  onConnector,
  boardShell,
  onAddSticky,
  onStickyColour,
  boardDraft,
  camera,
  inviteOpen,
  onOpenObjects,
  fitResize,
  geometryDraftBoxes,
  saveControls,
  cameraKey,
  phoneActions,
}: CanvasProps) {
  const label = useId();
  const details = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [placingText, setPlacingText] = useState(false);
  const [actionMenu, setActionMenu] = useState<{
    kind: "object" | "connector";
    anchor: SVGElement | HTMLElement;
    id: string;
  }>();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [drawerFilter, setDrawerFilter] = useState("");
  const [pickingTarget, setPickingTarget] = useState(false);
  const drawerEntry = useRef<HTMLButtonElement>(null);
  const aboutDialog = useRef<HTMLDialogElement>(null);
  const moreTouch = useRef<{ id: number; x: number; y: number } | undefined>(
    undefined,
  );
  const moreTouchHandled = useRef(false);
  const drawerTitle = useRef<HTMLHeadingElement>(null);
  const drawerInvoker = useRef<SVGElement | HTMLElement | null>(null);
  const marqueeGesture = useRef<
    | {
        pointer: number;
        from: Point;
        screen: Point;
        snapshot: TeamsCanvasSnapshot;
      }
    | undefined
  >(undefined);
  const [marquee, setMarquee] = useState<{ from: Point; to: Point }>();
  const suppressMarqueeClick = useRef(false);
  const [tool, setTool] = useState<BoardTool>("select");
  const scope = JSON.stringify([snapshot.board.teamId, snapshot.board.boardId]);
  const retainedCamera = scopedCamera(camera, scope);
  const [zoom, setZoom] = useState(retainedCamera?.zoom ?? 1);
  const [fitFloor, setFitFloor] = useState(retainedCamera?.fitFloor ?? 0.1);
  const usableView = useRef<CameraBounds | undefined>(undefined);
  const [hovered, setHovered] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const [draft, setDraft] = useState<{
    snapshot: TeamsCanvasSnapshot;
    start: Attached;
    pointer: Point;
  }>();
  const draftOrigin = useRef<HTMLButtonElement | null>(null);
  const [targetId, setTargetId] = useState<string>();
  const [retargetDraft, setRetargetDraft] = useState<{
    snapshot: TeamsCanvasSnapshot;
    connectorId: string;
    side: "start" | "end";
  }>();
  const panDrag = useRef<
    { pointer: number; screen: Point; offset: Point } | undefined
  >(undefined);
  const spacePan = useRef(false);
  const didPan = useRef(false);
  const canvasTouch = useRef<CanvasTouch | undefined>(undefined);
  const cancelledTouchPointers = useRef(new Set<number>());
  // A pending text-edit gesture remembers the note's text head so that an
  // unrelated cut can keep it while a change to that note still cancels it.

  const priorTouchTap = useRef<
    | { id: string; at: number; point: Point; head: string | undefined }
    | undefined
  >(undefined);
  // A tap's selection draws grips over a small note before the release ends.
  // Until a second tap can no longer qualify, keep out of hit testing only the
  // grips that could cover a point within doubleTapSlop of that tap. The
  // compatibility click and the second contact then still reach the note.
  // Grips farther away stay live for an immediate resize or connection.
  const [secondTap, setSecondTap] = useState<{ id: string; at: Point }>();
  const secondTapTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const awaitSecondTap = (tap: { id: string; at: Point } | undefined) => {
    clearTimeout(secondTapTimer.current);
    setSecondTap(tap);
    if (tap)
      secondTapTimer.current = setTimeout(
        () => setSecondTap(undefined),
        doubleTapInterval,
      );
  };
  useEffect(() => () => clearTimeout(secondTapTimer.current), []);
  // `centre` is the grip's world centre; `half` is its screen half-size.
  const coversSecondTap = (id: string, centre: Point, half: number) => {
    if (secondTap?.id !== id) return false;
    const dx = Math.max(Math.abs(centre.x - secondTap.at.x) * zoom - half, 0);
    const dy = Math.max(Math.abs(centre.y - secondTap.at.y) * zoom - half, 0);
    return Math.hypot(dx, dy) <= doubleTapSlop;
  };
  const suppressTouchClick = useRef(false);
  const holdReleasePointer = useRef<number | undefined>(undefined);
  const wheelSamples = useRef<WheelSample[]>([]);
  const wheelGesture = useRef<{ kind: GestureKind; lastAt: number } | null>(
    null,
  );
  const connection = currentSnapshotValue(draft, snapshot, onConnector);
  const canConnect = Boolean(onConnector);
  useEffect(() => {
    setDraft(undefined);
    setTargetId(undefined);
    setRetargetDraft(undefined);
  }, [snapshot, canConnect]);
  const placeButton = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const draftFrame = useRef<HTMLElement>(null);
  const initialCamera = useRef(Boolean(retainedCamera));
  const [handleNotice, setHandleNotice] = useState("");
  const [editingBends, setEditingBends] = useState(false);
  const connectorDrag = useRef<
    | {
        snapshot: TeamsCanvasSnapshot;
        connector: string;
        pointer: number;
        screen: Point;
        segment?: number;
      }
    | undefined
  >(undefined);
  const starterDrag = useRef<
    | {
        snapshot: TeamsCanvasSnapshot;
        start: Attached;
        pointer: number;
        screen: Point;
        moved: boolean;
      }
    | undefined
  >(undefined);
  const suppressStarterClick = useRef<number | undefined>(undefined);
  const [connectorPreview, setConnectorPreview] = useState<{
    snapshot: TeamsCanvasSnapshot;
    id: string;
    points: Point[];
    targetId?: string;
    endpoint?: true;
    straightBend?: { index: number; point: Point };
  }>();
  const firstBend = useRef<HTMLButtonElement>(null);
  const connectorButton = useRef<HTMLButtonElement>(null);
  const connectionHit = useRef<SVGPathElement>(null);
  const routeHandleGroup = useRef<HTMLFieldSetElement>(null);
  const connectorMenu = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (!editingBends) return;
    const first = routeHandleGroup.current?.querySelector<HTMLButtonElement>(
      "button:not(:disabled)",
    );
    const bend =
      firstBend.current ??
      routeHandleGroup.current?.querySelector<HTMLButtonElement>(
        ".teams-bend-handle:not(:disabled)",
      );
    (boardShell ? first : (bend ?? first))?.focus();
  }, [editingBends, boardShell]);
  const [selectedConnector, setSelectedConnector] = useState<string>();
  const focusRoute = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!selectedConnector) return;
    if (focusRoute.current !== selectedConnector) return;
    focusRoute.current = undefined;
    const group = routeHandleGroup.current;
    (
      group?.querySelector<HTMLButtonElement>(
        "[data-segment-axis]:not(:disabled)",
      ) ?? group?.querySelector<HTMLButtonElement>("button:not(:disabled)")
    )?.focus();
  }, [selectedConnector, selected]);
  const [pan, setPan] = useState<Point>(retainedCamera?.pan ?? { x: 0, y: 0 });
  useLayoutEffect(() => {
    if (camera && snapshot.board.lifecycle === "live")
      camera.current = { scope, pan, zoom, fitFloor };
  }, [camera, scope, pan, zoom, fitFloor, snapshot.board.lifecycle]);
  useEffect(() => {
    const canvas = viewport.current;
    if (!boardShell) return;
    if (!canvas) return;
    const wheel = (event: WheelEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".teams-original-draft")
      )
        return;
      if (event.ctrlKey || event.deltaX || event.deltaY) event.preventDefault();
      const continuation = continueWheelGesture(
        wheelGesture.current,
        event.timeStamp,
      );
      const sample = {
        at: event.timeStamp,
        deltaMode: event.deltaMode,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        ctrlKey: event.ctrlKey,
      };
      wheelSamples.current = [
        ...(continuation.fresh ? [] : wheelSamples.current),
        sample,
      ].slice(-3);
      const kind = event.ctrlKey
        ? "zoom"
        : (continuation.kind ?? classifyWheelGesture(wheelSamples.current));
      if (!kind) return;
      wheelGesture.current = { kind, lastAt: event.timeStamp };
      if (kind === "pan") {
        setPan((current) =>
          sanitizeView(
            { x: current.x - event.deltaX, y: current.y - event.deltaY, zoom },
            zoom,
            fitFloor,
          ),
        );
      } else {
        const next = Math.max(
          fitFloor,
          Math.round(
            Math.min(4, zoom * Math.exp(-event.deltaY * 0.001)) * 100,
          ) / 100,
        );
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left,
          y = event.clientY - rect.top;
        setPan((current) =>
          sanitizeView(
            {
              x: x - ((x - current.x) / zoom) * next,
              y: y - ((y - current.y) / zoom) * next,
              zoom: next,
            },
            next,
            fitFloor,
          ),
        );
        setZoom(next);
      }
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => canvas.removeEventListener("wheel", wheel);
  }, [boardShell, zoom, fitFloor]);
  const live = snapshot.board.lifecycle === "live";
  const boardId = snapshot.board.boardId;
  const deleted = useMemo(
    () =>
      new Set(
        snapshot.deleted
          .filter((item) => item.boardId === boardId)
          .map(({ id }) => id),
      ),
    [boardId, snapshot.deleted],
  );
  const objects = useMemo(
    () =>
      new Map(
        snapshot.objects
          .filter(
            (object) =>
              live && object.boardId === boardId && !deleted.has(object.id),
          )
          .map((object) => [object.id, object]),
      ),
    [live, boardId, deleted, snapshot.objects],
  );
  useEffect(() => {
    setSelected((previous) =>
      previous.every((id) => objects.has(id))
        ? previous
        : previous.filter((id) => objects.has(id)),
    );
  }, [objects]);
  const geometry = useMemo(
    () =>
      new Map(
        [...objects].map(([id, { admission, ...object }]) => [
          id,
          {
            ...object,
            ...(admission ? { admission } : {}),
            status: "live" as const,
          },
        ]),
      ),
    [objects],
  );
  const objectDrag = useRef<ObjectDrag | undefined>(undefined);
  const dragFrame = useRef<{ id: number; point: Point } | undefined>(undefined);
  const [heldMove, setHeldMove] = useState<{
    drag: ObjectDrag;
    move: TeamsMove;
  }>();
  const [cancelledMove, setCancelledMove] = useState(false);
  const carry = currentSnapshotValue(pendingMove, snapshot, true);
  const canMoveObjects = Boolean(onMove);
  const clearDragFrame = () => {
    if (!dragFrame.current) return;
    cancelAnimationFrame(dragFrame.current.id);
    dragFrame.current = undefined;
  };
  const cancelObjectDrag = (announce = false) => {
    if (announce && heldMove) setCancelledMove(true);
    objectDrag.current = undefined;
    clearDragFrame();
    setHeldMove(undefined);
  };
  useLayoutEffect(() => {
    cancelObjectDrag();
    return clearDragFrame;
  }, [
    snapshot,
    zoom,
    pan,
    tool,
    boardDraft,
    actionMenu,
    connection,
    retargetDraft,
    canMoveObjects,
    carry,
  ]);
  const held = currentHeldValue(heldMove, objectDrag.current, snapshot);
  const shownMove = held?.move ?? carry?.move;
  const selection = (held?.move.ids ?? selected).filter((id) =>
    objects.has(id),
  );
  const resizeDrag = useRef<
    | {
        screen: Point;
        corner: Point;
        anchor: Point;
        ids: string[];
        horizontal: boolean;
        pointer: number;
        snapshot: TeamsCanvasSnapshot;
      }
    | undefined
  >(undefined);
  const [heldResize, setHeldResize] = useState<{
    drag: NonNullable<typeof resizeDrag.current>;
    objects: NonNullable<ReturnType<typeof projectMixedResizeV1>>;
  }>();
  const cancelResize = () => {
    resizeDrag.current = undefined;
    setHeldResize(undefined);
  };
  const canCommitResize = Boolean(onResize);
  useLayoutEffect(cancelResize, [
    snapshot,
    zoom,
    pan,
    tool,
    boardDraft,
    actionMenu,
    connection,
    retargetDraft,
    canCommitResize,
  ]);
  const validResize = (drag: NonNullable<typeof resizeDrag.current>) =>
    drag.snapshot === snapshot &&
    drag.ids.length === selection.length &&
    drag.ids.every((id, index) => id === selection[index]);
  const preview = currentResizePreview(
    heldResize,
    resizeDrag.current,
    validResize,
  );
  const previewById = useMemo(
    () =>
      new Map((preview ?? pendingGeometry?.boxes)?.map((box) => [box.id, box])),
    [preview, pendingGeometry?.boxes],
  );
  const renderObjects = useMemo(
    () => resizeProjection(moveProjection(objects, shownMove), previewById),
    [objects, shownMove, previewById],
  );
  const renderGeometry = useMemo(
    () => resizeProjection(moveProjection(geometry, shownMove), previewById),
    [geometry, shownMove, previewById],
  );
  const resizeRequest = (
    event: PointerEvent,
    drag: NonNullable<typeof resizeDrag.current>,
  ): TeamsResize | undefined => {
    const dx = drag.corner.x - drag.anchor.x;
    const dy = drag.horizontal ? 0 : drag.corner.y - drag.anchor.y;
    const scale =
      1 +
      ((event.clientX - drag.screen.x) * dx +
        (event.clientY - drag.screen.y) * dy) /
        (zoom * (dx * dx + dy * dy));
    if (Number.isFinite(scale) && scale > 0 && scale !== 1)
      return { ids: drag.ids, anchor: drag.anchor, scale };
  };
  const comparisonReady =
    Boolean(onMove) &&
    selection.every((id) =>
      objects
        .get(id)
        ?.fields.some((field) => field.id === id && field.field === "position"),
    );
  const active = selection.length
    ? objects.get(selection.at(-1)!)
    : undefined;
  const canDelete =
    Boolean(onGroupEdit) &&
    selection.length > 0 &&
    selection.every((id) => Boolean(objects.get(id)?.fields.length));
  const canGroupEdit =
    canDelete &&
    selection.every((id) => objects.get(id)?.admission !== "legacy-projected");
  const canEdit =
    onEdit &&
    selection.length === 1 &&
    active?.fields.some(
      (field) => field.id === active.id && field.field === "text",
    );
  const ignoreDragClick = useRef<string | undefined>(undefined);
  const touchMenu = useRef<
    | {
        pointer: number;
        id: string;
        origin: Point;
        timer: ReturnType<typeof setTimeout>;
        opened: boolean;
        open: () => void;
      }
    | undefined
  >(undefined);
  const nativeTouchContact = useRef<number | undefined>(undefined);
  const nativeTouchEdit = useRef<
    | {
        contact: number;
        pointer: number;
        id: string;
        button: HTMLButtonElement;
      }
    | undefined
  >(undefined);
  const menuEditContact = useRef<
    | {
        id: number;
        button: HTMLButtonElement;
        point: Point;
        objectId: string | undefined;
        head: string | undefined;
      }
    | undefined
  >(undefined);
  useLayoutEffect(
    () => () => {
      clearTimeout(touchMenu.current?.timer);
      touchMenu.current = undefined;
    },
    [snapshot, tool, boardDraft],
  );
  const resizeObjects = selection.map((id) => renderObjects.get(id)!);
  const hasSticky = resizeObjects.some(({ kind }) => kind === "sticky");
  const bounds = resizeObjects.length
    ? {
        left: Math.min(...resizeObjects.map(({ x }) => x)),
        right: Math.max(...resizeObjects.map(({ x, width }) => x + width)),
        top: Math.min(...resizeObjects.map(({ y }) => y)),
        bottom: Math.max(...resizeObjects.map(({ y, height }) => y + height)),
      }
    : null;
  const canResize =
    onResize &&
    selection.length > 0 &&
    selection.length <= 100 &&
    resizeObjects.every(
      (object) =>
        object.admission !== "legacy-projected" &&
        (object.kind === "text"
          ? ["position", "size", "text"]
          : ["position", "size"]
        ).every((name) =>
          object.fields.some(
            (field) => field.id === object.id && field.field === name,
          ),
        ),
    );
  const groupSizeRequest = (direction: -1 | 1): TeamsResize | undefined => {
    if (!bounds) return undefined;
    if (selection.length < 2) return undefined;
    const width = bounds.right - bounds.left;
    // Apply the established 20-world-unit width step to the group bounds.
    return {
      ids: selection,
      anchor: { x: bounds.left, y: bounds.top },
      scale: (width + direction * 20) / width,
    };
  };
  const atGroupLimit = (direction: -1 | 1) => {
    const request = groupSizeRequest(direction);
    return Boolean(request && canResize && fitResize?.(request).scale === 1);
  };
  const resize = (direction: -1 | 1, keyboard = false) => {
    if (!canResize) return;
    if (!active || !onResize) return;
    const group = groupSizeRequest(direction);
    if (group) {
      onResize({ ...group, keyboard });
      return;
    }
    if (keyboard) {
      const unit =
        active.kind === "sticky" ? stickyRatio(active).stepWidth : undefined;
      const step =
        unit === undefined ? 20 : unit * Math.max(1, Math.round(20 / unit));
      onResize({
        id: active.id,
        anchor: { x: active.x, y: active.y },
        scale: (active.width + direction * step) / active.width,
        keyboard: true,
      });
      return;
    }
    let width: number;
    if (active.kind === "text") {
      width = Math.max(40, Math.min(1600, active.width + direction * 20));
    } else {
      const { units, stepWidth, stepHeight } = stickyRatio(active);
      const lower = Math.max(
        Math.ceil(80 / stepWidth),
        Math.ceil(80 / stepHeight),
      );
      const upper = Math.min(
        Math.floor(1600 / stepWidth),
        Math.floor(1600 / stepHeight),
        Math.floor((1_000_000 - active.x) / stepWidth),
        Math.floor((1_000_000 - active.y) / stepHeight),
      );
      if (upper < lower) return;
      const next = Math.max(
        lower,
        Math.min(
          upper,
          units + direction * Math.max(1, Math.round(20 / stepWidth)),
        ),
      );
      width = next * stepWidth;
    }
    if (width !== active.width)
      onResize({
        id: active.id,
        anchor: { x: active.x, y: active.y },
        scale: width / active.width,
      });
  };
  const projectRoutes = (
    input: ReadonlyMap<string, ConnectorObject>,
    pending?: PendingGeometry["connector"],
  ) =>
    snapshot.connectors
      .flatMap((original) => {
        const connector = pendingConnector(original, pending);
        if (!live) return [];
        if (
          connector.boardId !== boardId ||
          deleted.has(connector.id) ||
          compareConnectorOrder(connector, connector) === null
        )
          return [];
        const points = projectConnectorRoute(connector, input, true);
        return points ? [{ ...connector, points }] : [];
      })
      .sort((a, b) => compareConnectorOrder(a, b)!);
  const canonicalRoutes = useMemo(
    () => projectRoutes(geometry),
    [live, boardId, deleted, geometry, snapshot.connectors],
  );
  const routes = useMemo(
    () =>
      renderGeometry === geometry && !pendingGeometry?.connector
        ? canonicalRoutes
        : projectRoutes(renderGeometry, pendingGeometry?.connector),
    [canonicalRoutes, renderGeometry, geometry, pendingGeometry?.connector],
  );
  const projectObjectDrag = (
    drag: ObjectDrag,
    point: Point,
  ): TeamsMove | undefined => {
    const x = point.x - drag.screen.x,
      y = point.y - drag.screen.y;
    if (Math.hypot(x, y) < 4) return undefined;
    const projected = projectSelectionMove(
      geometry,
      canonicalRoutes,
      drag.ids,
      {
        // The captured screen-to-world translation cancels when subtracting the origin.
        x:
          (drag.pendingMove?.move.dx ?? 0) +
          Math.round((x / drag.zoom) * 4) / 4,
        y:
          (drag.pendingMove?.move.dy ?? 0) +
          Math.round((y / drag.zoom) * 4) / 4,
      },
    );
    const first = projected?.objects[0];
    if (!first) return undefined;
    const original = geometry.get(first.id)!;
    return {
      ids: drag.ids,
      dx: first.x - original.x,
      dy: first.y - original.y,
    };
  };
  const currentLink = routes.find((route) => route.id === selectedConnector);
  const straightEditPoints = straightEditPath(currentLink);
  const activePreview = currentConnectorPreview(
    connectorPreview,
    snapshot,
    currentLink?.id,
    canConnect,
  );
  const elbowPreviewPoints = pointsForElbow(activePreview, currentLink?.route);
  const visibleRoutes = useMemo(
    () =>
      activePreview
        ? routes.map((route) =>
            route.id === activePreview.id
              ? { ...route, points: activePreview.points }
              : route,
          )
        : routes,
    [routes, activePreview],
  );
  const retargeting = currentRetarget(
    retargetDraft,
    snapshot,
    currentLink?.id,
    onConnector,
  );
  const canPointerResize =
    onResize &&
    resizeObjects.length <= 100 &&
    resizeObjects.every(
      (object) =>
        object.admission !== "legacy-projected" &&
        ["position", "size"].every((name) =>
          object.fields.some(
            (field) => field.id === object.id && field.field === name,
          ),
        ),
    );
  const pointerResizeHandles = resizeHandles(
    bounds,
    hasSticky,
    Boolean(
      canPointerResize &&
        (!boardShell || (tool === "select" && !connection && !retargeting)),
    ),
  );
  const selectLink = (id: string) => {
    setRetargetDraft(undefined);
    setSelectedConnector(id);
    setSelected([]);
    setEditingBends(false);
  };
  const canDeleteLink = Boolean(
    onGroupEdit && currentLink?.fields.length && !selection.length,
  );
  const pair = selection.map((id) => geometry.get(id)!);
  const [first, last] = pair;

  const nextConnectorOrder = () =>
    (
      snapshot.connectors.reduce((highest, link) => {
        const order = BigInt(link.zOrderKey);
        return order > highest ? order : highest;
      }, -1n) + 1n
    ).toString();
  const createConnector = (start: Attached, end: Attached) => {
    if (!onConnector) return;
    const id = crypto.randomUUID();
    if (
      !planConnectorAttachment(
        { id, boardId, start, end },
        { kind: "create" },
        geometry,
      ) ||
      !projectConnectorRoute(
        { id, boardId, start, end, route: "elbow", bends: [], width: 3 },
        geometry,
      )
    ) {
      setHandleNotice("Move or retarget one note");
      return;
    }
    const zOrderKey = nextConnectorOrder();
    onConnector({
      kind: "create-connector",
      connector: {
        id,
        start,
        end,
        zOrderKey,
        route: "elbow",
        bends: [],
        width: 3,
        style: "solid",
        startTip: "none",
        endTip: "open-arrow",
        lineJumps: true,
      },
    });
    selectLink(id);
  };
  const connect = () => {
    if (first && last && pair.length === 2)
      createConnector(makeAttachment(first, last), makeAttachment(last, first));
  };
  const worldPoint = (clientX: number, clientY: number) => {
    const view = viewport.current;
    const rect = view?.getBoundingClientRect();
    return {
      x:
        Math.round(
          ((clientX - (rect?.left ?? 0) + (view?.scrollLeft ?? 0) - pan.x) /
            zoom) *
            4,
        ) / 4,
      y:
        Math.round(
          ((clientY - (rect?.top ?? 0) + (view?.scrollTop ?? 0) - pan.y) /
            zoom) *
            4,
        ) / 4,
    };
  };

  const targetAt = (point: Point, excluded?: string) =>
    [...geometry.values()]
      .sort(objectPaintOrder)
      .reverse()
      .find(
        (item) =>
          item.id !== excluded &&
          item.admission !== "legacy-projected" &&
          point.x >= item.x &&
          point.x <= item.x + item.width &&
          point.y >= item.y &&
          point.y <= item.y + item.height,
      );
  const source = connection && geometry.get(connection.start.objectId);
  const attachmentFor = (id: string | undefined) => {
    const target = id && geometry.get(id);
    if (!source) return undefined;
    if (
      !target ||
      source.id === target.id ||
      target.admission === "legacy-projected"
    )
      return undefined;
    return makeAttachment(target, source);
  };
  const previewStart = connectionStart(source || undefined, connection);
  const previewAttachment = attachmentFor(targetId);
  const previewTarget =
    previewAttachment && geometry.get(previewAttachment.objectId);
  const previewEnd = connectionEnd(
    previewTarget,
    previewAttachment,
    connection?.pointer,
  );
  const connectionPath = connectionPreviewPath(
    connection,
    previewAttachment,
    previewStart,
    previewEnd,
    boardId,
    geometry,
  );
  const cancelConnection = (restoreFocus = false) => {
    setDraft(undefined);
    setTargetId(undefined);
    if (restoreFocus) draftOrigin.current?.focus();
    draftOrigin.current = null;
  };
  const startConnection = (
    object: ObjectDto,
    anchor: Point,
    focusTarget: HTMLButtonElement | null,
  ) => {
    const origin = geometry.get(object.id);
    if (!onConnector) return;
    if (!origin || origin.admission === "legacy-projected") return;
    draftOrigin.current = focusTarget;
    setDraft({
      snapshot,
      start: { kind: "attached", objectId: object.id, anchor },
      pointer: anchorPoint(origin, anchor),
    });
    setTargetId(undefined);
  };
  const confirmConnection = (id: string) => {
    const end = attachmentFor(id);
    if (connection && end) {
      cancelConnection();
      setTool("select");
      createConnector(connection.start, end);
    }
  };
  const placeWithTool = (point: Point) => {
    if (tool === "sticky" && onAddSticky) {
      setTool("select");
      onAddSticky(point);
      return true;
    }
    if ((placingText || tool === "text") && onAddText) {
      setPlacingText(false);
      setTool("select");
      onAddText(point);
      return true;
    }
    return false;
  };
  const chooseTool = (next: BoardTool) => {
    cancelCanvasTouches();
    cancelObjectDrag();
    cancelConnectorDrag();
    panDrag.current = undefined;
    cancelConnection();
    setActionMenu(undefined);
    setRetargetDraft(undefined);
    setPickingTarget(false);
    marqueeGesture.current = undefined;
    setMarquee(undefined);
    setTool(next);
    if (next === "sticky" || next === "text") viewport.current?.focus();
  };
  const measureUsableView = (): CameraBounds | undefined => {
    const canvas = viewport.current;
    if (!canvas?.clientWidth || !canvas.clientHeight) return undefined;
    const shell = canvas.closest(".teams-original-board");
    const bar = shell
      ?.querySelector('[aria-label="Board tools"]')
      ?.getBoundingClientRect();
    const status = shell
      ?.querySelector(".teams-save-pill")
      ?.getBoundingClientRect();
    const navigation = shell
      ?.querySelector(".canvas-navigation")
      ?.getBoundingClientRect();
    const rect = canvas.getBoundingClientRect();
    const narrow = matchMedia("(max-width: 599px)").matches;
    return {
      left: narrow
        ? 24
        : Math.max(24, (bar?.right ?? rect.left) - rect.left + 24),
      top: 72,
      right: canvas.clientWidth - 24,
      bottom: narrow
        ? Math.min(
            canvas.clientHeight - 24,
            (bar?.top ?? rect.bottom) - rect.top - 8,
            (status?.top ?? rect.bottom) - rect.top - 8,
            (navigation?.top ?? rect.bottom) - rect.top - 8,
          )
        : canvas.clientHeight - 60,
    };
  };
  useLayoutEffect(() => {
    const frame = draftFrame.current;
    const canvas = viewport.current;
    if (!frame) return;
    if (!canvas || !boardDraft || !boardShell || boardDraft.placement) return;
    const visual = window.visualViewport;
    const keepReachable = () => {
      const rect = measureUsableView();
      if (!rect) return;
      const canvasBounds = canvas.getBoundingClientRect();
      const right = Math.min(
        rect.right,
        visual
          ? visual.offsetLeft + visual.width - canvasBounds.left - 12
          : rect.right,
      );
      const bottom = Math.min(
        rect.bottom,
        visual
          ? visual.offsetTop + visual.height - canvasBounds.top - 12
          : rect.bottom,
      );
      const top = Math.max(
        rect.top,
        visual ? visual.offsetTop - canvasBounds.top + 12 : rect.top,
      );
      const left = Math.max(
        rect.left,
        visual ? visual.offsetLeft - canvasBounds.left + 12 : rect.left,
      );
      if (right <= left || bottom <= top) return;
      const availableWidth = (right - left) / zoom;
      const availableHeight = (bottom - top) / zoom;
      frame.style.maxWidth = availableWidth + "px";
      frame.style.maxHeight = availableHeight + "px";
      frame.style.minHeight =
        Math.min(boardDraft.height, availableHeight) + "px";
      const size = frame.getBoundingClientRect();
      const x = boardDraft.position.x * zoom + pan.x;
      const y = boardDraft.position.y * zoom + pan.y;
      const clamp = (
        value: number,
        start: number,
        end: number,
        extent: number,
      ) => Math.max(start, Math.min(value, end - extent));
      frame.style.left = (clamp(x, left, right, size.width) - x) / zoom + "px";
      frame.style.top = (clamp(y, top, bottom, size.height) - y) / zoom + "px";
    };
    keepReachable();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(keepReachable);
    observer?.observe(canvas);
    observer?.observe(frame);
    visual?.addEventListener("resize", keepReachable);
    visual?.addEventListener("scroll", keepReachable);
    return () => {
      observer?.disconnect();
      visual?.removeEventListener("resize", keepReachable);
      visual?.removeEventListener("scroll", keepReachable);
      frame.style.removeProperty("left");
      frame.style.removeProperty("top");
      frame.style.removeProperty("max-width");
      frame.style.removeProperty("max-height");
      frame.style.minHeight = boardDraft.height + "px";
    };
  }, [boardDraft, boardShell, pan, zoom]);
  const contentBounds = (): CameraBounds | undefined => {
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    const add = (x: number, y: number, w: number, h: number) => {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + w);
      bottom = Math.max(bottom, y + h);
    };
    for (const object of objects.values())
      add(object.x, object.y, object.width, object.height);
    for (const route of canonicalRoutes)
      route.points.forEach(({ x, y }, index) => {
        const tip = endpointTip(route, index);
        const radius =
          tip === "none"
            ? route.width / 2
            : Math.max(8, 4 * route.width) + route.width;
        add(x - radius, y - radius, 2 * radius, 2 * radius);
      });
    return Number.isFinite(left) ? { left, top, right, bottom } : undefined;
  };
  const applyCamera = (
    value: NonNullable<ReturnType<typeof fitBoardCamera>>,
    rect: CameraBounds,
  ) => {
    usableView.current = rect;
    const { x, y, zoom: next } = restoreBoardCamera(value, rect);
    setPan({ x, y });
    setZoom(next);
    setFitFloor(value.fitFloor ?? 0.1);
  };
  const fit = () => {
    const rect = measureUsableView();
    const value = rect && fitBoardCamera(contentBounds(), rect);
    if (rect && value) {
      initialCamera.current = true;
      applyCamera(value, rect);
    }
  };
  const cameraValue = (rect: CameraBounds) => ({
    v: 1 as const,
    cx: ((rect.left + rect.right) / 2 - pan.x) / zoom,
    cy: ((rect.top + rect.bottom) / 2 - pan.y) / zoom,
    zoom,
    fitFloor,
  });
  useLayoutEffect(() => {
    if (!boardShell) return;
    if (!live) return;
    const sync = () => {
      const rect = measureUsableView();
      if (!rect) return;
      if (rect.right <= rect.left || rect.bottom <= rect.top) return;
      const prior = usableView.current;
      if (!initialCamera.current) {
        let stored;
        try {
          stored = cameraKey
            ? parseBoardCamera(localStorage.getItem(cameraKey))
            : undefined;
        } catch {
          /* Storage is optional. */
        }
        const value = stored ?? fitBoardCamera(contentBounds(), rect);
        if (value) {
          initialCamera.current = true;
          applyCamera(value, rect);
        }
      } else if (
        prior &&
        (prior.left !== rect.left ||
          prior.right !== rect.right ||
          prior.top !== rect.top ||
          prior.bottom !== rect.bottom)
      ) {
        applyCamera(cameraValue(prior), rect);
      } else usableView.current = rect;
    };
    sync();
    if (!viewport.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [boardShell, live, cameraKey, snapshot, pan, zoom, fitFloor]);
  useEffect(() => {
    const rect = usableView.current;
    if (!boardShell) return;
    if (!live || !cameraKey || !rect || !initialCamera.current) return;
    const value = cameraValue(rect);
    if (Math.abs(value.cx) > 1e6 || Math.abs(value.cy) > 1e6) return;
    const persist = () => {
      try {
        localStorage.setItem(cameraKey, JSON.stringify(value));
      } catch {
        /* Storage is optional. */
      }
    };
    const timer = window.setTimeout(persist, 300);
    window.addEventListener("pagehide", persist);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", persist);
    };
  }, [boardShell, live, cameraKey, pan, zoom, fitFloor]);
  const updateConnector = (change: ConnectorChange) => {
    if (currentLink)
      onConnector?.({ kind: "edit-connector", id: currentLink.id, change });
  };
  const retarget = (side: "start" | "end", id: string, anchor?: Point) => {
    const target = geometry.get(id);
    if (!target) return;
    if (!currentLink) return;
    const otherEnd = currentLink[side === "start" ? "end" : "start"];
    const peer =
      otherEnd.kind === "attached"
        ? geometry.get(otherEnd.objectId)
        : undefined;
    const endpoint = attachmentEndpoint(target, peer, anchor);
    const next = planConnectorAttachment(
      currentLink,
      { kind: "reattach", side, endpoint },
      geometry,
    );
    const routed =
      next && projectConnectorEndDrag(currentLink, side, endpoint, geometry);
    if (next && routed) {
      setRetargetDraft(undefined);
      updateConnector({
        field: "endpoints",
        start: next.start,
        end: next.end,
        ...(routed.bends ? { bends: routed.bends } : {}),
      });
    }
  };
  const editStraightBends = (bends: readonly Point[]) => {
    if (!currentLink) return;
    if (
      !straightConnectorPath(
        { start: currentLink.points[0]!, end: currentLink.points.at(-1)! },
        bends,
      )
    )
      return;
    updateConnector({ field: "route", route: "straight", bends });
  };
  const closeBends = () => {
    cancelConnectorDrag();
    setRetargetDraft(undefined);
    setEditingBends(false);
    setHandleNotice("");
    (boardShell ? connectionHit.current : connectorButton.current)?.focus();
  };
  const beginConnectorDrag = (
    event: PointerEvent<HTMLButtonElement | SVGPathElement>,
    segment?: number,
  ) => {
    if (!onConnector) return;
    if (
      !currentLink ||
      connectorDrag.current ||
      starterDrag.current ||
      event.button !== 0
    )
      return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    connectorDrag.current = {
      snapshot,
      connector: currentLink.id,
      pointer: event.pointerId,
      screen: { x: event.clientX, y: event.clientY },
      ...(segment === undefined ? {} : { segment }),
    };
  };
  const connectorDragDelta = (
    event: PointerEvent<HTMLButtonElement | SVGPathElement>,
  ) => {
    const drag = connectorDrag.current;
    if (
      drag?.snapshot !== snapshot ||
      drag.connector !== currentLink?.id ||
      drag.pointer !== event.pointerId
    )
      return null;
    event.stopPropagation();
    return {
      x: (event.clientX - drag.screen.x) / zoom,
      y: (event.clientY - drag.screen.y) / zoom,
    };
  };
  const cancelConnectorDrag = (
    event?: PointerEvent<HTMLButtonElement | SVGPathElement>,
  ) => {
    if (
      event &&
      connectorDrag.current?.pointer !== event.pointerId &&
      starterDrag.current?.pointer !== event.pointerId
    )
      return;
    if (starterDrag.current) {
      suppressStarterClick.current = performance.now();
      cancelConnection();
    }
    if (connectorDrag.current) setHandleNotice("");
    connectorDrag.current = undefined;
    starterDrag.current = undefined;
    setConnectorPreview(undefined);
  };
  const endConnectorDrag = (
    event: PointerEvent<HTMLButtonElement | SVGPathElement>,
  ) => {
    const delta = connectorDragDelta(event);
    if (delta) cancelConnectorDrag(event);
    return delta && (delta.x || delta.y) ? delta : null;
  };
  useLayoutEffect(
    () => cancelConnectorDrag(),
    [snapshot, canConnect, zoom, pan, actionMenu, boardDraft],
  );
  const chooseEndpointTarget = (side: "start" | "end") => {
    if (!boardShell) return;
    if (!currentLink || !onConnector) return;
    setRetargetDraft({ snapshot, connectorId: currentLink.id, side });
  };
  const endpointDragAt = (side: "start" | "end", point: Point) => {
    if (!currentLink) return;
    const other = currentLink[side === "start" ? "end" : "start"];
    const target = targetAt(
      point,
      other.kind === "attached" ? other.objectId : undefined,
    );
    const endpoint = target
      ? {
          kind: "attached" as const,
          objectId: target.id,
          anchor: {
            x: (point.x - target.x) / target.width,
            y: (point.y - target.y) / target.height,
          },
        }
      : { kind: "free" as const, point };
    const candidate =
      target &&
      planConnectorAttachment(
        currentLink,
        { kind: "reattach", side, endpoint },
        geometry,
      );
    const path = projectConnectorEndDrag(
      currentLink,
      side,
      candidate ? endpoint : { kind: "free", point },
      geometry,
    );
    return path
      ? {
          points: path.points,
          ...(candidate && target ? { target, endpoint } : {}),
        }
      : undefined;
  };
  const routeGroupKey = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!currentLink) return;
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      event.preventDefault();
      event.stopPropagation();
      setEditingBends(false);
      if (boardShell && connectionHit.current)
        openLineOptions(currentLink.id, connectionHit.current);
      else connectorMenu.current?.focus();
    }
    if (!(editingBends || boardShell) || event.key !== "Tab") return;
    const handles =
      routeHandleGroup.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      );
    if (!handles) return;
    const first = handles.item(0),
      last = handles.item(handles.length - 1);
    if (event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };
  const routeKeyHandler =
    (
      handler: React.KeyboardEventHandler<HTMLButtonElement>,
    ): React.KeyboardEventHandler<HTMLButtonElement> =>
    (event) => {
      handler(event);
      if (!event.isPropagationStopped()) routeGroupKey(event);
    };
  const endHandle = (side: "start" | "end", point: Point) => (
    <button
      type="button"
      className="teams-bend-handle teams-endpoint-handle"
      disabled={!onConnector}
      aria-label={side === "start" ? "Start endpoint" : "End endpoint"}
      aria-pressed={boardShell ? retargeting?.side === side : undefined}
      style={{
        left:
          (side === "start"
            ? activePreview?.points[0]
            : activePreview?.points.at(-1)
          )?.x ?? point.x,
        top:
          (side === "start"
            ? activePreview?.points[0]
            : activePreview?.points.at(-1)
          )?.y ?? point.y,
      }}
      onPointerDown={(event) => beginConnectorDrag(event)}
      onPointerCancel={cancelConnectorDrag}
      onLostPointerCapture={cancelConnectorDrag}
      onPointerMove={(event) => {
        const delta = connectorDragDelta(event);
        if (!delta) return;
        if (!currentLink) return;
        if (Math.hypot(delta.x, delta.y) * zoom < 4) {
          setHandleNotice("");
          setConnectorPreview(undefined);
          return;
        }
        const path = endpointDragAt(
          side,
          worldPoint(event.clientX, event.clientY),
        );
        setConnectorPreview(
          path
            ? {
                snapshot,
                id: currentLink.id,
                points: path.points,
                endpoint: true,
                ...(path.target ? { targetId: path.target.id } : {}),
              }
            : undefined,
        );
      }}
      onPointerUp={(event) => {
        if (connectorDrag.current?.pointer !== event.pointerId) return;
        const delta = endConnectorDrag(event);
        if (!delta || Math.hypot(delta.x, delta.y) * zoom < 4) {
          if (event.pointerType === "touch") chooseEndpointTarget(side);
          return;
        }
        const path = endpointDragAt(
          side,
          worldPoint(event.clientX, event.clientY),
        );
        if (path?.target && path.endpoint?.kind === "attached")
          retarget(side, path.target.id, path.endpoint.anchor);
      }}
      onKeyDown={routeKeyHandler((event) => {
        if (event.nativeEvent.isComposing) return;
        if (
          boardShell &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          (event.key === "Enter" || event.key === " ")
        ) {
          event.preventDefault();
          event.stopPropagation();
          chooseEndpointTarget(side);
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        closeBends();
      })}
    />
  );
  const replaceStraightBend = (
    index: number,
    midpoint: boolean,
    position?: Point,
  ) => {
    if (!currentLink) return;
    const bends = [...currentLink.bends];
    bends.splice(index, midpoint ? 0 : 1, ...(position ? [position] : []));
    editStraightBends(bends);
  };

  const moveStraightBend = (
    event: PointerEvent<HTMLButtonElement>,
    index: number,
    point: Point,
  ) => {
    const delta = connectorDragDelta(event);
    if (!delta) return;
    if (!currentLink) return;
    if (Math.hypot(delta.x, delta.y) * zoom < 4) {
      setConnectorPreview(undefined);
      return;
    }
    const position = straightBendPosition(point, delta);
    const bends = currentLink.bends.map((bend, i) =>
      i === index ? position : bend,
    );
    const points = straightConnectorPath(
      { start: currentLink.points[0]!, end: currentLink.points.at(-1)! },
      bends,
    );
    setConnectorPreview(
      points
        ? {
            snapshot,
            id: currentLink.id,
            points,
            straightBend: { index, point: position },
          }
        : undefined,
    );
  };
  const releaseStraightBend = (
    event: PointerEvent<HTMLButtonElement>,
    index: number,
    point: Point,
  ) => {
    const delta = endConnectorDrag(event);
    if (delta && Math.hypot(delta.x, delta.y) * zoom >= 4)
      replaceStraightBend(index, false, straightBendPosition(point, delta));
  };
  const straightBendKey = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
    midpoint: boolean,
    point: Point,
  ) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeBends();
      return;
    }
    if (midpoint || event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? 1 : 10;
    const x = keyAxisDelta(event.key, "ArrowRight", "ArrowLeft", step);
    const y = keyAxisDelta(event.key, "ArrowDown", "ArrowUp", step);
    if (!x && !y && event.key !== "Delete" && event.key !== "Backspace") return;
    event.preventDefault();
    event.stopPropagation();
    replaceStraightBend(
      index,
      midpoint,
      x || y ? { x: point.x + x, y: point.y + y } : undefined,
    );
  };
  const bendHandle = (
    point: Point,
    index: number,
    midpoint: boolean,
    first: boolean,
  ) => {
    const projected =
      !midpoint && activePreview?.straightBend?.index === index
        ? activePreview.straightBend.point
        : point;
    const events: React.DOMAttributes<HTMLButtonElement> = {};
    if (midpoint)
      events.onClick = () => replaceStraightBend(index, midpoint, point);
    else {
      events.onDoubleClick = () => replaceStraightBend(index, midpoint);
      events.onPointerDown = beginConnectorDrag;
      events.onPointerMove = (event) => moveStraightBend(event, index, point);
      events.onPointerUp = (event) => releaseStraightBend(event, index, point);
    }
    return (
      <button
        key={(midpoint ? "midpoint-" : "bend-") + index}
        ref={first ? firstBend : undefined}
        type="button"
        className="teams-bend-handle"
        data-midpoint={midpoint}
        disabled={!onConnector}
        aria-label={midpoint ? `Add bend ${index + 1}` : `Bend ${index + 1}`}
        style={{ left: projected.x, top: projected.y }}
        {...events}
        onPointerCancel={cancelConnectorDrag}
        onLostPointerCapture={cancelConnectorDrag}
        onKeyDown={routeKeyHandler((event) =>
          straightBendKey(event, index, midpoint, point),
        )}
      />
    );
  };
  const elbowHandle = (a: Point, b: Point, index: number) => {
    if (a.x === b.x && a.y === b.y) return null;
    const vertical = a.x === b.x;
    const midpoint = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const terminal =
      index === 0 || index === (currentLink?.points.length ?? 0) - 2;
    const clearance = connectorTerminalClearance(currentLink?.width ?? 3);
    const eligible =
      !terminal ||
      ((currentLink?.bends.length ?? 8) <= 6 &&
        (currentLink?.points.length ?? 9) <= 8 &&
        Math.hypot(b.x - a.x, b.y - a.y) >=
          0.25 + clearance * (currentLink?.points.length === 2 ? 2 : 1));
    const axisDelta = (delta: Point) =>
      vertical
        ? { x: Math.round(delta.x * 4) / 4, y: 0 }
        : { x: 0, y: Math.round(delta.y * 4) / 4 };
    const move = (delta: Point) => {
      if (!currentLink) return;
      const bends = moveElbowSegment(
        currentLink.points,
        index,
        delta,
        clearance,
      );
      if (
        bends &&
        projectConnectorRoute({ ...currentLink, bends }, geometry, false, true)
      ) {
        setHandleNotice("");
        updateConnector({ field: "route", route: "elbow", bends });
      } else if (bends) setHandleNotice("Move or retarget one note");
    };
    return (
      <button
        key={index}
        ref={index === 1 ? firstBend : undefined}
        type="button"
        className="teams-bend-handle"
        data-segment-axis={vertical ? "vertical" : "horizontal"}
        disabled={!onConnector || !eligible}
        aria-label={`Elbow segment ${index}`}
        style={{
          left: midpoint.x,
          top: midpoint.y,
          opacity: elbowPreviewPoints ? 0 : undefined,
        }}
        onPointerDown={(event) => beginConnectorDrag(event)}
        onPointerCancel={cancelConnectorDrag}
        onLostPointerCapture={cancelConnectorDrag}
        onPointerMove={(event) => {
          const delta = connectorDragDelta(event);
          if (!delta) return;
          if (!currentLink) return;
          if (Math.hypot(delta.x, delta.y) * zoom < 4) {
            setHandleNotice("");
            setConnectorPreview(undefined);
            return;
          }
          const movement = axisDelta(delta);
          const bends = moveElbowSegment(
            currentLink.points,
            index,
            movement,
            connectorTerminalClearance(currentLink.width),
          );
          const points =
            bends &&
            projectConnectorRoute(
              { ...currentLink, bends },
              geometry,
              false,
              true,
            );
          setHandleNotice(
            !points && (movement.x || movement.y)
              ? "Move or retarget one note"
              : "",
          );
          setConnectorPreview(
            points ? { snapshot, id: currentLink.id, points } : undefined,
          );
        }}
        onPointerUp={(event) => {
          const delta = endConnectorDrag(event);
          if (delta && Math.hypot(delta.x, delta.y) * zoom >= 4)
            move(axisDelta(delta));
        }}
        onKeyDown={routeKeyHandler((event) => {
          if (
            event.nativeEvent.isComposing ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          )
            return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeBends();
            return;
          }
          if (
            !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(
              event.key,
            )
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          const step = event.shiftKey ? 1 : 10;
          if (vertical && ["ArrowLeft", "ArrowRight"].includes(event.key))
            move({ x: event.key === "ArrowLeft" ? -step : step, y: 0 });
          else if (!vertical && ["ArrowUp", "ArrowDown"].includes(event.key))
            move({ x: 0, y: event.key === "ArrowUp" ? -step : step });
          else
            setHandleNotice(
              vertical
                ? "Use Left or Right to move this segment."
                : "Use Up or Down to move this segment.",
            );
        })}
      />
    );
  };
  const commitSegmentProjection = (
    _id: string,
    points: ReturnType<typeof projectConnectorRoute>,
    bends: ReturnType<typeof moveElbowSegment>,
  ) => {
    if (points && bends)
      updateConnector({ field: "route", route: "elbow", bends });
    else if (bends) setHandleNotice("Move or retarget one note");
  };
  const previewSegmentProjection = (
    id: string,
    points: ReturnType<typeof projectConnectorRoute>,
    _bends: ReturnType<typeof moveElbowSegment>,
    movement: Point,
  ) => {
    setHandleNotice(
      !points && (movement.x || movement.y)
        ? "Move or retarget one note"
        : "",
    );
    setConnectorPreview(points ? { snapshot, id: id, points } : undefined);
  };
  const projectSegmentDrag = (
    event: PointerEvent<SVGPathElement>,
    commit: boolean,
  ) => {
    const index = connectorDrag.current?.segment;
    if (index === undefined || !currentLink) return;
    const delta = commit ? endConnectorDrag(event) : connectorDragDelta(event);
    if (!delta || Math.hypot(delta.x, delta.y) * zoom < 4) {
      if (!commit && delta) {
        setHandleNotice("");
        setConnectorPreview(undefined);
      }
      return;
    }
    const a = currentLink.points[index]!,
      b = currentLink.points[index + 1]!;
    const movement =
      a.x === b.x
        ? { x: Math.round(delta.x * 4) / 4, y: 0 }
        : { x: 0, y: Math.round(delta.y * 4) / 4 };
    const bends = moveElbowSegment(
      currentLink.points,
      index,
      movement,
      connectorTerminalClearance(currentLink.width),
    );
    const points =
      bends &&
      projectConnectorRoute({ ...currentLink, bends }, geometry, false, true);
    (commit ? commitSegmentProjection : previewSegmentProjection)(currentLink.id, points, bends, movement);
  };
  const nearestSegment = (points: readonly Point[], position: Point) => {
    let distance = Infinity,
      result = 0;
    points.slice(1).forEach((end, index) => {
      const start = points[index]!;
      const x = Math.max(
        Math.min(start.x, end.x),
        Math.min(position.x, Math.max(start.x, end.x)),
      );
      const y = Math.max(
        Math.min(start.y, end.y),
        Math.min(position.y, Math.max(start.y, end.y)),
      );
      const length = Math.hypot(x - position.x, y - position.y);
      if (length < distance) {
        distance = length;
        result = index;
      }
    });
    return result;
  };
  const jumps = useMemo(
    () => deriveConnectorJumps(visibleRoutes) ?? [],
    [visibleRoutes],
  );
  const labelEndpoint = (end: ConnectorDto["start"]) => {
    if (end.kind === "free") return "free point";
    const object = objects.get(end.objectId);
    return object ? objectLabel(object) : "unavailable object";
  };
  const removeOnKey = (event: React.KeyboardEvent, ids: string[]) => {
    if (!onGroupEdit) return false;
    if (
      !ids.length ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.key !== "Delete" && event.key !== "Backspace")
    )
      return false;
    event.preventDefault();
    event.stopPropagation();
    onGroupEdit({ kind: "delete", ids });
    return true;
  };
  const updateSelection = (id: string, multiple: boolean) => {
    setActionMenu(undefined);
    setRetargetDraft(undefined);
    setEditingBends(false);
    setSelectedConnector(undefined);
    setSelected((prior) => {
      if (!multiple) return [id];
      return prior.includes(id)
        ? prior.filter((current) => current !== id)
        : [...prior, id];
    });
  };

  const closeMenu = (restore = true) => {
    const anchor = actionMenu?.anchor;
    setActionMenu(undefined);
    if (restore && anchor?.isConnected) anchor.focus();
  };
  const openDrawer = (pick = false) => {
    drawerInvoker.current = pick
      ? (actionMenu?.anchor ?? drawerEntry.current)
      : drawerEntry.current;
    onOpenObjects?.();
    setPickingTarget(pick);
    setDrawerOpen(true);
    if (drawerOpen) drawerTitle.current?.focus();
  };
  const closeDrawer = () => {
    setDrawerOpen(false);
    setDrawerFilter("");
    if (pickingTarget) {
      cancelConnection();
      setRetargetDraft(undefined);
      setPickingTarget(false);
    }
    const invoker = drawerInvoker.current;
    if (invoker?.isConnected) invoker.focus();
    else drawerEntry.current?.focus();
  };
  useLayoutEffect(() => {
    if (drawerOpen) drawerTitle.current?.focus();
  }, [drawerOpen]);
  useEffect(() => {
    if (inviteOpen) {
      setMoreOpen(false);
      setDrawerOpen(false);
      setPickingTarget(false);
      setDraft(undefined);
      setRetargetDraft(undefined);
      setActionMenu(undefined);
    }
  }, [inviteOpen]);
  const openObjectMenu = (id: string, anchor: HTMLElement) => {
    if (tool !== "select" || boardDraft || connection || retargeting) return;
    if (!selection.includes(id)) updateSelection(id, false);
    setActionMenu({ kind: "object", id, anchor });
  };
  const armTouchMenu = <T extends SVGElement | HTMLButtonElement>(
    event: PointerEvent<T>,
    id: string,
    open: (id: string, invoker: T) => void,
  ) => {
    if (!boardShell) return;
    if (
      event.pointerType !== "touch" ||
      event.button !== 0 ||
      tool !== "select" ||
      boardDraft ||
      actionMenu ||
      connection ||
      retargeting ||
      touchMenu.current
    )
      return;
    const invoker = event.currentTarget;
    const pointer = event.pointerId;
    const openPress = () => {
      if (touchMenu.current !== press || press.opened || !invoker.isConnected)
        return;
      clearTimeout(press.timer);
      press.opened = true;
      holdReleasePointer.current = pointer;
      cancelObjectDrag();
      open(id, invoker);
    };
    const press = {
      pointer,
      id,
      origin: { x: event.clientX, y: event.clientY },
      opened: false,
      open: openPress,
      timer: setTimeout(openPress, 500),
    };
    touchMenu.current = press;
    invoker.setPointerCapture?.(pointer);
  };
  const finishTouchMenu = ({ pointerId }: { pointerId: number }) => {
    const press = touchMenu.current;
    if (!press) return false;
    if (press.pointer !== pointerId) return false;
    clearTimeout(press.timer);
    touchMenu.current = undefined;
    if (press.opened) {
      ignoreDragClick.current = press.id;
      setTimeout(() => {
        if (ignoreDragClick.current === press.id)
          ignoreDragClick.current = undefined;
      }, 0);
    }
    return press.opened;
  };
  const cancelMovingTouchMenu = (event: PointerEvent) => {
    const press = touchMenu.current;
    if (
      press &&
      !press.opened &&
      press.pointer === event.pointerId &&
      Math.hypot(
        event.clientX - press.origin.x,
        event.clientY - press.origin.y,
      ) >= 4
    )
      finishTouchMenu(event);
  };
  const cancelTouchPreviews = () => {
    clearTimeout(touchMenu.current?.timer);
    touchMenu.current = undefined;
    priorTouchTap.current = undefined;
    nativeTouchContact.current = undefined;
    nativeTouchEdit.current = undefined;
    cancelObjectDrag();
    cancelConnectorDrag();
    cancelConnection();
    cancelResize();
    setRetargetDraft(undefined);
  };
  const cancelCanvasTouches = (endingPointer?: number) => {
    priorTouchTap.current = undefined;
    nativeTouchContact.current = undefined;
    nativeTouchEdit.current = undefined;
    menuEditContact.current = undefined;
    const gesture = canvasTouch.current;
    if (!gesture) return;
    canvasTouch.current = undefined;
    suppressTouchClick.current = true;
    cancelTouchPreviews();
    for (const pointer of gesture.points.keys()) {
      if (pointer !== endingPointer)
        cancelledTouchPointers.current.add(pointer);
      const surface = viewport.current;
      if (surface?.hasPointerCapture?.(pointer))
        surface.releasePointerCapture(pointer);
    }
  };
  const touchContext = useRef<readonly unknown[] | undefined>(undefined);
  useLayoutEffect(() => {
    // A held canvas gesture always ends on a cut. A pending text-edit press or a
    // first tap stays only when the cut is the sole change (same tool and edit
    // authority) and its note's text head is unchanged.
    const context = [
      tool,
      boardDraft,
      inviteOpen,
      canMoveObjects,
      canConnect,
      Boolean(onEdit),
    ] as const;
    const cutOnly =
      touchContext.current?.every((value, index) =>
        Object.is(value, context[index]),
      ) ?? false;
    touchContext.current = context;
    const menuPress = menuEditContact.current,
      firstTap = priorTouchTap.current;
    cancelCanvasTouches();
    if (
      cutOnly &&
      menuPress?.objectId !== undefined &&
      menuPress.head !== undefined &&
      menuPress.head === textHeadOf(objects.get(menuPress.objectId))
    )
      menuEditContact.current = menuPress;
    if (
      cutOnly &&
      firstTap?.head !== undefined &&
      firstTap.head === textHeadOf(objects.get(firstTap.id))
    )
      priorTouchTap.current = firstTap;
    const interrupt = () => {
      cancelCanvasTouches();
      cancelResize();
    };
    const forgetContact = (event: globalThis.PointerEvent) => {
      if (event.pointerType !== "touch") return;
      if (cancelledTouchPointers.current.delete(event.pointerId)) {
        suppressTouchClick.current = true;
      }
      if (
        event.target instanceof Node &&
        !viewport.current?.contains(event.target) &&
        touchMenu.current?.opened &&
        finishTouchMenu(event)
      )
        canvasTouch.current = undefined;
    };
    const freshPress = () => {
      holdReleasePointer.current = undefined;
    };
    const cancelMenuTap = () => {
      menuEditContact.current = undefined;
    };
    const cancelMultiContactMenuTap = (event: globalThis.TouchEvent) => {
      if (event.touches.length > 1) cancelMenuTap();
    };
    const consumeHoldReleaseClick = (event: MouseEvent) => {
      const pointer = holdReleasePointer.current;
      if (pointer === undefined) return;
      // Chromium can retarget the initiating touch click to the modal scrim with detail=0.
      const fromHold =
        "pointerType" in event &&
        event.pointerType === "touch" &&
        "pointerId" in event &&
        event.pointerId === pointer;
      if (
        !fromHold &&
        (event.detail === 0 || ("pointerType" in event && event.pointerType))
      )
        return;
      holdReleasePointer.current = undefined;
      event.preventDefault();
      event.stopPropagation();
    };
    const hide = () => {
      if (document.visibilityState === "hidden") cancelCanvasTouches();
    };
    const escapeTouch = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        (canvasTouch.current || resizeDrag.current)
      ) {
        event.preventDefault();
        cancelCanvasTouches();
        cancelResize();
      }
    };
    window.addEventListener("blur", interrupt);
    window.addEventListener("pagehide", interrupt);
    window.addEventListener("pointerup", forgetContact, true);
    window.addEventListener("pointercancel", forgetContact, true);
    window.addEventListener("pointerdown", freshPress, true);
    window.addEventListener("click", consumeHoldReleaseClick, true);
    window.addEventListener("touchstart", cancelMultiContactMenuTap, {
      capture: true,
      passive: true,
    });
    window.addEventListener("scroll", cancelMenuTap, true);
    window.addEventListener("keydown", escapeTouch);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("blur", interrupt);
      window.removeEventListener("pagehide", interrupt);
      window.removeEventListener("pointerup", forgetContact, true);
      window.removeEventListener("pointercancel", forgetContact, true);
      window.removeEventListener("pointerdown", freshPress, true);
      window.removeEventListener("click", consumeHoldReleaseClick, true);
      window.removeEventListener("touchstart", cancelMultiContactMenuTap, true);
      window.removeEventListener("scroll", cancelMenuTap, true);
      window.removeEventListener("keydown", escapeTouch);
      document.removeEventListener("visibilitychange", hide);
      clearTimeout(touchMenu.current?.timer);
    };
  }, [
    snapshot,
    tool,
    boardDraft,
    inviteOpen,
    canMoveObjects,
    canConnect,
    Boolean(onEdit),
  ]);
  const touchPoint = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const spanFor = ({ points }: CanvasTouch) => {
    const [first, second] = points.values();
    return first && second ? touchSpan(first, second) : undefined;
  };
  const beginCanvasTouch = (event: PointerEvent<HTMLDivElement>) => {
    if (
      event.button !== 0 ||
      boardDraft ||
      actionMenu ||
      inviteOpen ||
      panDrag.current ||
      !(event.target instanceof Element) ||
      event.target.closest(
        ".teams-original-draft, input, textarea, [contenteditable]",
      )
    )
      return;
    if (cancelledTouchPointers.current.size) {
      // A fresh primary contact can follow a blur that hid the previous release.
      if (event.isPrimary) cancelledTouchPointers.current.clear();
      else {
        cancelledTouchPointers.current.add(event.pointerId);
        suppressTouchClick.current = true;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    const point = touchPoint(event);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const current = canvasTouch.current;
    if (current) {
      if (current.points.has(event.pointerId)) return;
      event.stopPropagation();
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      cancelTouchPreviews();
      current.points.set(event.pointerId, point);
      current.mode = "pinch";
      current.base = current.camera;
      current.span = spanFor(current);
      suppressTouchClick.current = true;
      return;
    }
    suppressTouchClick.current = false;
    const objectButton =
      event.target.closest<HTMLButtonElement>("button[data-touch-object]") ??
      undefined;
    const blank =
      event.target === event.currentTarget ||
      event.target.matches(".teams-snapshot-world");
    const mode = canvasTouchMode(
      blank,
      tool === "hand" || spacePan.current,
      objectButton,
    );
    const camera = { ...pan, zoom };
    canvasTouch.current = {
      points: new Map([[event.pointerId, point]]),
      mode,
      objectButton: mode === "object" ? objectButton : undefined,
      origin: point,
      moved: false,
      base: camera,
      camera,
    };
    if (
      mode !== "object" ||
      priorTouchTap.current?.id !== objectButton?.dataset.touchObject
    )
      priorTouchTap.current = undefined;
    if (mode === "blank") {
      event.stopPropagation();
      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } else if (mode === "object") event.preventDefault();
  };
  const updateTouchCamera = (gesture: CanvasTouch, camera: TouchCamera) => {
    gesture.camera = camera;
    setPan({ x: camera.x, y: camera.y });
    setZoom(camera.zoom);
  };
  const moveCanvasTouch = (event: PointerEvent<HTMLDivElement>) => {
    const current = canvasTouch.current;
    if (event.pointerType !== "touch" || !current?.points.has(event.pointerId))
      return;
    const point = touchPoint(event);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    current.points.set(event.pointerId, point);
    const dx = point.x - current.origin.x,
      dy = point.y - current.origin.y;
    if (Math.hypot(dx, dy) >= touchSlop) {
      current.moved = true;
      priorTouchTap.current = undefined;
    }
    if (current.mode === "pinch") {
      event.stopPropagation();
      const span = spanFor(current);
      if (!span) return;
      if (current.span)
        updateTouchCamera(
          current,
          projectTouchPinch(current.base, current.span, span, fitFloor),
        );
      else current.span = span;
    } else if (
      (current.mode === "blank" && current.moved) ||
      current.mode === "pan"
    ) {
      event.stopPropagation();
      current.mode = "pan";
      updateTouchCamera(
        current,
        sanitizeView(
          {
            x: current.base.x + dx,
            y: current.base.y + dy,
            zoom: current.base.zoom,
          },
          current.base.zoom,
          fitFloor,
        ),
      );
    }
  };
  const finishTouchCamera = (
    event: PointerEvent<HTMLDivElement>,
    current: CanvasTouch,
  ) => {
    event.stopPropagation();
    suppressTouchClick.current = true;
    if (!current.points.size) canvasTouch.current = undefined;
    else if (current.points.size === 1) {
      current.mode = "pan";
      current.origin = current.points.values().next().value!;
      current.base = current.camera;
    } else {
      current.base = current.camera;
      current.span = spanFor(current);
    }
  };
  const finishCanvasTouch = (event: PointerEvent<HTMLDivElement>) => {
    const current = canvasTouch.current;
    if (
      event.pointerType !== "touch" ||
      !current?.points.delete(event.pointerId)
    )
      return;
    if (current.mode === "pinch" || current.mode === "pan") {
      finishTouchCamera(event, current);
      return;
    }
    canvasTouch.current = undefined;
    const consumed = finishTouchMenu(event);
    if (consumed) {
      priorTouchTap.current = undefined;
      suppressTouchClick.current = true;
      event.stopPropagation();
      return;
    }
    if (current.mode === "direct") return;
    suppressTouchClick.current = true;
    const point = touchPoint(event);
    if (
      current.moved ||
      Math.hypot(point.x - current.origin.x, point.y - current.origin.y) >=
        touchSlop
    )
      return;
    event.stopPropagation();
    cancelObjectDrag();
    const button = current.objectButton;
    const object =
      button?.isConnected && objects.get(button.dataset.touchObject ?? "");
    if (current.mode === "object") {
      if (button && object)
        finishObjectTap(
          object,
          button,
          point,
          event.timeStamp,
          event.pointerId,
        );
      return;
    }
    if (connection) cancelConnection();
    else if (retargeting) setRetargetDraft(undefined);
    else if (
      !placeWithTool(worldPoint(event.clientX, event.clientY)) &&
      tool === "select"
    ) {
      setSelected([]);
      setSelectedConnector(undefined);
      setEditingBends(false);
    }
  };
  const finishObjectTap = (
    object: ObjectDto,
    button: HTMLButtonElement,
    point: Point,
    at: number,
    pointer: number,
  ) => {
    if (connection) {
      confirmConnection(object.id);
      return;
    }
    if (retargeting) {
      retarget(retargeting.side, object.id);
      return;
    }
    if (tool === "connection") {
      startConnection(object, { x: 1, y: 0.5 }, button);
      return;
    }
    updateSelection(object.id, false);
    const last = priorTouchTap.current;
    if (
      onEdit &&
      object.fields.some((field) => field.field === "text") &&
      last?.id === object.id &&
      last.head === textHeadOf(object) &&
      at >= last.at &&
      at - last.at <= doubleTapInterval &&
      Math.hypot(point.x - last.point.x, point.y - last.point.y) <=
        doubleTapSlop
    ) {
      priorTouchTap.current = undefined;
      awaitSecondTap(undefined);
      const contact = nativeTouchContact.current;
      // A real TouchEvent stream can provide the activation on touchend.
      // Pointer-only input still completes the gesture at pointer-up.
      if (object.kind === "sticky" && contact !== undefined)
        nativeTouchEdit.current = { contact, pointer, id: object.id, button };
      else {
        holdReleasePointer.current = pointer;
        onEdit(object.id);
      }
    } else {
      priorTouchTap.current = {
        id: object.id,
        point,
        at,
        head: textHeadOf(object),
      };
      const view = viewport.current;
      // `point` is relative to the viewport box; grips are positioned in world units.
      awaitSecondTap({
        id: object.id,
        at: {
          x: (point.x + (view?.scrollLeft ?? 0) - pan.x) / zoom,
          y: (point.y + (view?.scrollTop ?? 0) - pan.y) / zoom,
        },
      });
    }
  };
  const beginTargetPick = (id: string) => {
    const object = objects.get(id);
    if (!object) return;
    if (!onConnector) return;
    closeMenu(false);
    startConnection(object, { x: 1, y: 0.5 }, null);
    openDrawer(true);
  };
  const menuPositionKey = `${snapshot.eventCursor}:${pan.x}:${pan.y}:${zoom}`;
  const menuObject =
    actionMenu?.kind === "object" ? objects.get(actionMenu.id) : undefined;
  const menuConnector =
    actionMenu?.kind === "connector"
      ? routes.find(({ id }) => id === actionMenu.id)
      : undefined;
  useEffect(() => {
    if (actionMenu && !menuObject && !menuConnector) setActionMenu(undefined);
  }, [actionMenu, menuObject, menuConnector]);
  const openLineOptions = (id: string, anchor: SVGElement | HTMLElement) => {
    selectLink(id);
    setActionMenu({ kind: "connector", id, anchor });
  };
  const visuallyOrdered = useMemo(
    () => [...objects.values()].sort((a, b) => a.y - b.y || a.x - b.x),
    [objects],
  );
  const filter = drawerFilter.trim().toLocaleLowerCase();
  const strokeSample = (path: string, width = 1.5, dash?: string) => (
    <svg viewBox="0 0 32 20" width="32" height="20" aria-hidden="true">
      <path
        d={path}
        fill="none"
        stroke="currentColor"
        strokeWidth={width}
        strokeDasharray={dash}
        strokeLinecap="round"
      />
    </svg>
  );
  const tipSample = (
    side: "startTip" | "endTip",
    tip: ConnectorAppearance["startTip"],
  ) => {
    const startTip = side === "startTip";
    const head = {
      none: "",
      "open-arrow": "M20 5 L27 10 L20 15",
      "filled-triangle": "M20 6 L27 10 L20 14 Z",
      circle: "M26 10 a2 2 0 1 0 4 0 a2 2 0 1 0 -4 0",
    }[tip];
    return (
      <svg viewBox="0 0 32 20" width="32" height="20" aria-hidden="true">
        <g transform={startTip ? "translate(32 0) scale(-1 1)" : undefined}>
          <path d="M4 10 H27" stroke="currentColor" strokeWidth="1.5" />
          <path
            d={head}
            fill={tip === "open-arrow" ? "none" : "currentColor"}
            stroke="currentColor"
          />
        </g>
      </svg>
    );
  };
  const menuAction = (
    name: string,
    action: () => void,
    disabled = false,
    title?: string,
    accessibleName?: string,
    touchEdit = false,
  ) => {
    const shortcut = menuShortcut(name);
    return (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        title={title}
        onClick={action}
        aria-label={accessibleName}
        className={
          name.startsWith("Delete") ? "teams-danger-action" : undefined
        }
        onTouchStart={
          touchEdit
            ? (event) => {
                const contact = event.changedTouches[0];
                menuEditContact.current =
                  !disabled && event.touches.length === 1 && contact
                    ? {
                        id: contact.identifier,
                        button: event.currentTarget,
                        point: { x: contact.clientX, y: contact.clientY },
                        objectId: active?.id,
                        head: textHeadOf(active),
                      }
                    : undefined;
              }
            : undefined
        }
        onTouchMove={
          touchEdit
            ? (event) => {
                const press = menuEditContact.current;
                const contact = event.touches[0];
                if (!press) return;
                if (!contact) {
                  menuEditContact.current = undefined;
                  return;
                }
                if (
                  contact.identifier !== press.id ||
                  event.touches.length !== 1 ||
                  !press.button.contains(
                    document.elementFromPoint(contact.clientX, contact.clientY),
                  ) ||
                  Math.hypot(
                    press.point.x - contact.clientX,
                    press.point.y - contact.clientY,
                  ) > menuTapSlop
                )
                  menuEditContact.current = undefined;
              }
            : undefined
        }
        onTouchCancel={
          touchEdit
            ? () => {
                menuEditContact.current = undefined;
              }
            : undefined
        }
        onTouchEnd={
          touchEdit
            ? (event) => {
                const press = menuEditContact.current;
                menuEditContact.current = undefined;
                if (
                  disabled ||
                  !press ||
                  event.touches.length ||
                  press.button !== event.currentTarget ||
                  press.objectId !== active?.id ||
                  press.head !== textHeadOf(active)
                )
                  return;
                const contact = Array.from(event.changedTouches).find(
                  ({ identifier }) => identifier === press.id,
                );
                if (!contact) return;
                if (
                  Math.hypot(
                    press.point.x - contact.clientX,
                    press.point.y - contact.clientY,
                  ) > menuTapSlop ||
                  !press.button.contains(
                    document.elementFromPoint(contact.clientX, contact.clientY),
                  )
                )
                  return;
                // Use the new contact's native release and suppress its compatibility click.
                if (event.cancelable) event.preventDefault();
                action();
              }
            : undefined
        }
      >
        {name}
        {shortcut && <kbd aria-hidden="true">{shortcut}</kbd>}
      </button>
    );
  };
  const selectionActions = () => {
    const finish = (command: () => void, restore = true) => {
      closeMenu(restore);
      command();
    };
    const action = menuAction;
    const maximum = atGroupLimit(1),
      minimum = atGroupLimit(-1);
    const count = selection.length > 1 ? ` (${selection.length})` : "";
    return (
      <>
        {selection.length === 1 &&
          action(
            "Edit text",
            () => finish(() => onEdit?.(active!.id), false),
            !canEdit,
            undefined,
            undefined,
            active?.kind === "sticky",
          )}
        {action(
          "Increase size",
          () => finish(() => resize(1)),
          !canResize || maximum,
          maximum ? "Maximum size reached" : undefined,
        )}
        {action(
          "Reduce size",
          () => finish(() => resize(-1)),
          !canResize || minimum,
          minimum ? "Minimum size reached" : undefined,
        )}
        {(maximum || minimum) && (
          <span className="sr-only">
            {maximum ? "Maximum size reached" : "Minimum size reached"}
          </span>
        )}
        {selection.length === 1 &&
          active?.kind === "sticky" &&
          onStickyColour && (
            <>
              <span className="teams-colour-caption" aria-hidden="true">
                Colour
              </span>
              <fieldset
                aria-label="Sticky colours"
                className="menu-colors"
                data-choice-row
              >
                {(
                  [
                    "yellow",
                    "pink",
                    "blue",
                    "green",
                    "orange",
                    "purple",
                  ] as const
                ).map((colour) => (
                  <button
                    key={colour}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active.colour === colour}
                    className={`menu-color swatch-${colour}`}
                    aria-label={colour[0]!.toUpperCase() + colour.slice(1)}
                    onClick={() => {
                      closeMenu();
                      onStickyColour(active.id, colour);
                    }}
                  >
                    <span aria-hidden="true">
                      {active.colour === colour ? "✓" : ""}
                    </span>
                  </button>
                ))}
              </fieldset>
            </>
          )}
        {action(
          `Duplicate${count}`,
          () =>
            finish(() => onGroupEdit?.({ kind: "duplicate", ids: selection })),
          !canGroupEdit,
        )}
        {active &&
          selection.length === 1 &&
          action(
            "Connect to…",
            () => beginTargetPick(active.id),
            !onConnector || active.admission === "legacy-projected",
          )}
        {action(
          `Delete${count}`,
          () => finish(() => onGroupEdit?.({ kind: "delete", ids: selection })),
          !canDelete,
        )}
      </>
    );
  };
  const pickObject = (object: ObjectDto) => {
    if (pickingTarget) {
      if (!connection && !retargeting) {
        closeDrawer();
        return;
      }
      if (connection && !attachmentFor(object.id)) return;
      if (retargeting) retarget(retargeting.side, object.id);
      else confirmConnection(object.id);
      setPickingTarget(false);
      setDrawerOpen(false);
      setDrawerFilter("");
      drawerEntry.current?.focus();
      return;
    }
    updateSelection(object.id, false);
  };

  const handleGestureEscape = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      event.key === "Escape" &&
      !event.nativeEvent.isComposing &&
      (canvasTouch.current || resizeDrag.current)
    ) {
      event.preventDefault();
      event.stopPropagation();
      cancelCanvasTouches();
      cancelResize();
      return true;
    }
    if (
      event.key === "Escape" &&
      !event.nativeEvent.isComposing &&
      (starterDrag.current || connectorDrag.current)
    ) {
      event.preventDefault();
      event.stopPropagation();
      cancelConnectorDrag();
      return true;
    }
    if (
      event.key === "Escape" &&
      !event.nativeEvent.isComposing &&
      objectDrag.current
    ) {
      event.preventDefault();
      event.stopPropagation();
      clearTimeout(touchMenu.current?.timer);
      touchMenu.current = undefined;
      cancelObjectDrag(true);
      return true;
    }

    return false;
  };
  const handleToolKey = (event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (event.key === "Enter" && target === viewport.current) {
      const rect = target.getBoundingClientRect();
      if (
        placeWithTool(
          worldPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
    }
    if (
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !target.closest("input, textarea, select, [contenteditable=true]")
    ) {
      const toolKey = boardTools.find(
        ([, , shortcut]) => shortcut.toLowerCase() === event.key.toLowerCase(),
      );
      if (toolKey) {
        event.preventDefault();
        chooseTool(toolKey[0]);
        return true;
      }
      if (event.key === " " && target.tagName !== "BUTTON") {
        event.preventDefault();
        spacePan.current = true;
        return true;
      }
    }

    return false;
  };
  const handleShellKey = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && marqueeGesture.current) {
      event.preventDefault();
      event.stopPropagation();
      marqueeGesture.current = undefined;
      setMarquee(undefined);
      return true;
    }
    if (
      event.key === "Escape" &&
      (connection || retargeting || tool !== "select")
    ) {
      event.preventDefault();
      event.stopPropagation();
      cancelConnection(true);
      panDrag.current = undefined;
      setRetargetDraft(undefined);
      setPickingTarget(false);
      setTool("select");
      return true;
    }
    const target = event.target as HTMLElement;
    if (handleToolKey(event)) return true;
    if (
      connection ||
      retargeting ||
      actionMenu ||
      boardDraft ||
      (drawerOpen && (event.target as HTMLElement).closest(".teams-drawer"))
    )
      return true;
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "a" &&
      !target.closest("input, textarea, select, [contenteditable=true]")
    ) {
      event.preventDefault();
      setSelected([...objects.keys()]);
      setSelectedConnector(undefined);
      return true;
    }

    return false;
  };
  const handleHistoryKey = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      boardShell &&
      !event.altKey &&
      !event.nativeEvent.isComposing &&
      (event.ctrlKey || event.metaKey)
    ) {
      const key = event.key.toLowerCase();
      const historyAction = historyForKey(history, key, event.shiftKey);
      if (historyAction) {
        event.preventDefault();
        event.stopPropagation();
        historyAction();
        return true;
      }
    }
    return false;
  };
  const handleMutationKey = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      placingText &&
      !event.nativeEvent.isComposing &&
      event.key === "Escape"
    ) {
      event.preventDefault();
      event.stopPropagation();
      setPlacingText(false);
      placeButton.current?.focus();
      return true;
    }
    if (
      event.target !== event.currentTarget &&
      event.target !== viewport.current &&
      !(event.target as HTMLElement).dataset.canvasSelection
    )
      return true;
    if (handleHistoryKey(event)) return true;
    let removeIds = canDelete ? selection : [];
    if (canDeleteLink) removeIds = [currentLink!.id];
    if (!placingText && removeOnKey(event, removeIds)) return true;
    if (
      !event.nativeEvent.isComposing &&
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      canResize
    ) {
      event.preventDefault();
      event.stopPropagation();
      resize(event.key === "ArrowUp" ? 1 : -1, true);
      return true;
    }

    return false;
  };
  const handleCanvasKey = (event: React.KeyboardEvent<HTMLElement>) => {
    if (handleGestureEscape(event)) return;
    if (boardShell && !event.nativeEvent.isComposing && handleShellKey(event))
      return;
    if (handleMutationKey(event)) return;
    const intent = planCanvasSelectionKey(
      {
        objects: geometry,
        connectors: routes,
        selection,
        editable: comparisonReady,
        focus: "canvas",
      },
      {
        key: event.key,
        isComposing: event.nativeEvent.isComposing,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      },
    );
    if (intent.kind === "pass") return;
    event.preventDefault();
    event.stopPropagation();
    if (intent.kind === "clear") setSelected([]);
    if (intent.kind === "move" && onMove) {
      const projected = intent.result.objects[0];
      const original = projected && geometry.get(projected.id);
      if (projected && original)
        onMove({
          ids: selection,
          dx: projected.x - original.x,
          dy: projected.y - original.y,
        });
    }
    if (intent.kind === "pan") {
      const { x, y } = intent.delta;
      setPan((current) =>
        sanitizeView({ x: current.x - x, y: current.y - y, zoom }, zoom),
      );
    }
  };
  const handleObjectBlur = (event: React.FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null))
      setFocused(undefined);
  };
  const handleObjectMouseEnter = (
    event: React.MouseEvent<HTMLElement>,
    object: ObjectDto,
  ) => {
    setHovered(object.id);
    if (connection) setTargetId(object.id);
  };
  const handleObjectMouseLeave = (
    event: React.MouseEvent<HTMLElement>,
    object: ObjectDto,
  ) => {
    setHovered((previous) => (previous === object.id ? undefined : previous));
    setTargetId((previous) => (previous === object.id ? undefined : previous));
  };
  const handleObjectFocus = (
    event: React.FocusEvent<HTMLButtonElement>,
    object: ObjectDto,
  ) => {
    setFocused(object.id);
    if (connection) setTargetId(object.id);
  };
  const handleObjectKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    object: ObjectDto,
  ) => {
    if (event.nativeEvent.isComposing) return;
    if (
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      event.preventDefault();
      event.stopPropagation();
      openObjectMenu(object.id, event.currentTarget);
      return;
    }
    if (
      tool === "select" &&
      !connection &&
      !retargeting &&
      !boardDraft &&
      !actionMenu &&
      selection.length === 1 &&
      selection.includes(object.id) &&
      onEdit &&
      object.fields.some((field) => field.field === "text") &&
      event.key.length === 1 &&
      event.key !== " " &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      onEdit(object.id, event.key);
      return;
    }
    if (event.key !== "Enter") return;
    if (connection) {
      event.preventDefault();
      event.stopPropagation();
      confirmConnection(object.id);
    } else if (retargeting) {
      event.preventDefault();
      event.stopPropagation();
      retarget(retargeting.side, object.id);
    } else if (tool === "connection" && onConnector) {
      event.preventDefault();
      event.stopPropagation();
      startConnection(object, { x: 1, y: 0.5 }, event.currentTarget);
    } else if (
      tool === "select" &&
      onEdit &&
      object.fields.some((field) => field.field === "text")
    ) {
      event.preventDefault();
      event.stopPropagation();
      onEdit(object.id);
    }
  };
  const handleObjectContextMenu = (
    event: React.MouseEvent<HTMLElement>,
    object: ObjectDto,
  ) => {
    if (connection || retargeting || tool !== "select" || boardDraft) return;
    event.preventDefault();
    openObjectMenu(object.id, event.currentTarget);
  };
  const handleObjectDoubleClick = (
    event: React.MouseEvent<HTMLElement>,
    object: ObjectDto,
  ) => {
    if (
      tool === "select" &&
      !connection &&
      object.fields.some((field) => field.field === "text")
    )
      onEdit?.(object.id);
  };

  const objectFrameEvents = (object: ObjectDto) =>
    boardShell
      ? {
          onBlur: handleObjectBlur,
          onMouseEnter: (event: React.MouseEvent<HTMLElement>) =>
            handleObjectMouseEnter(event, object),
          onMouseLeave: (event: React.MouseEvent<HTMLElement>) =>
            handleObjectMouseLeave(event, object),
        }
      : {};
  const objectButtonEvents = (object: ObjectDto) =>
    boardShell
      ? {
          onFocus: (event: React.FocusEvent<HTMLButtonElement>) =>
            handleObjectFocus(event, object),
          onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) =>
            handleObjectKeyDown(event, object),
          onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) =>
            handleObjectContextMenu(event, object),
          onDoubleClick: (event: React.MouseEvent<HTMLButtonElement>) =>
            handleObjectDoubleClick(event, object),
        }
      : {};
  const handleObjectPointerDown = (
    event: PointerEvent<HTMLButtonElement>,
    object: ObjectDto,
  ) => {
    if (onEdit || onMove || onGroupEdit || onStickyColour)
      armTouchMenu(event, object.id, openObjectMenu);
    if (!onMove) return;
    if (
      objectDrag.current ||
      (boardShell &&
        (connection ||
          retargeting ||
          boardDraft ||
          actionMenu ||
          spacePan.current ||
          tool !== "select")) ||
      event.button !== 0 ||
      (!boardShell && event.pointerType === "touch") ||
      event.shiftKey
    )
      return;
    const ids = selection.includes(object.id) ? selection : [object.id];
    if (
      ids.length > 100 ||
      !ids.every((id) =>
        objects
          .get(id)
          ?.fields.some(
            (field) => field.id === id && field.field === "position",
          ),
      )
    )
      return;
    if (
      carry &&
      (carry.move.ids.length !== ids.length ||
        carry.move.ids.some((id, index) => ids[index] !== id))
    )
      return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setCancelledMove(false);
    objectDrag.current = {
      snapshot,
      ids,
      pointer: event.pointerId,
      zoom,
      pendingMove: carry,
      screen: { x: event.clientX, y: event.clientY },
    };
  };
  const renderObjectFrame = (
    object: ObjectDto,
    stickyFit: ReturnType<typeof useStickyFit>,
    descriptionId: string,
  ) => (
    <CanvasObjectFrame
      x={object.x}
      y={object.y}
      className={
        "teams-snapshot-object " +
        (object.kind === "sticky"
          ? "sticky-" + object.colour
          : "teams-text-placement")
      }
      data-connection-target={
        (boardShell &&
          (previewAttachment?.objectId === object.id ||
            activePreview?.targetId === object.id)) ||
        undefined
      }
      {...objectFrameEvents(object)}
      style={{
        width: object.width,
        height: object.height,
        zIndex: object.kind === "sticky" ? 1 : 2,
      }}
    >
      <button
        type="button"
        data-canvas-selection="true"
        data-touch-object={object.id}
        style={
          boardShell && object.kind === "sticky"
            ? { padding: stickyFit.padding, borderWidth: stickyFitBorder }
            : undefined
        }
        {...objectButtonEvents(object)}
        aria-label={`Select ${objectLabel(object)}`}
        aria-describedby={boardShell && object.text ? descriptionId : undefined}
        aria-pressed={selection.includes(object.id)}
        onPointerDown={(event) => handleObjectPointerDown(event, object)}
        onPointerMove={(event) => {
          cancelMovingTouchMenu(event);
          const drag = objectDrag.current;
          if (!drag) return;
          if (drag.pointer !== event.pointerId) return;
          const point = { x: event.clientX, y: event.clientY };
          if (dragFrame.current) {
            dragFrame.current.point = point;
            return;
          }
          dragFrame.current = {
            point,
            id: requestAnimationFrame(() => {
              if (objectDrag.current !== drag) return;
              const frame = dragFrame.current;
              dragFrame.current = undefined;
              if (!frame) return;
              const move = projectObjectDrag(drag, frame.point);
              setHeldMove(move ? { drag, move } : undefined);
            }),
          };
        }}
        onPointerCancel={(event) => {
          finishTouchMenu(event);
          if (objectDrag.current?.pointer === event.pointerId)
            cancelObjectDrag(true);
        }}
        onLostPointerCapture={(event) => {
          finishTouchMenu(event);
          if (objectDrag.current?.pointer === event.pointerId)
            cancelObjectDrag(true);
        }}
        onPointerUp={(event) => {
          if (finishTouchMenu(event)) return;
          const drag = objectDrag.current;
          if (!drag) return;
          if (drag.pointer !== event.pointerId) return;
          cancelObjectDrag();
          if (!onMove) return;
          if (
            drag.snapshot !== snapshot ||
            (boardShell && (connection || retargeting || tool !== "select"))
          )
            return;
          const point = { x: event.clientX, y: event.clientY };
          if (
            Math.hypot(point.x - drag.screen.x, point.y - drag.screen.y) <
            touchSlop
          )
            return;
          // Ignore the click following this drag, but leave keyboard
          // selection and later real clicks intact.
          ignoreDragClick.current = object.id;
          setTimeout(() => {
            if (ignoreDragClick.current === object.id)
              ignoreDragClick.current = undefined;
          }, 0);
          const move = projectObjectDrag(drag, point);
          if (!move) return;
          setSelected(drag.ids);
          const dx = move.dx - (carry?.move.dx ?? 0),
            dy = move.dy - (carry?.move.dy ?? 0);
          if (dx !== 0 || dy !== 0) onMove({ ids: drag.ids, dx, dy });
        }}
        onClick={(event) => {
          if (boardShell && didPan.current) return;
          if (connection) {
            confirmConnection(object.id);
            return;
          }
          if (retargeting) {
            retarget(retargeting.side, object.id);
            return;
          }
          if (
            tool === "connection" &&
            onConnector &&
            object.admission !== "legacy-projected"
          ) {
            startConnection(object, { x: 1, y: 0.5 }, event.currentTarget);
            return;
          }
          if (tool === "select" && ignoreDragClick.current !== object.id)
            updateSelection(object.id, event.shiftKey);
        }}
      >
        {objectContent(
          object,
          stickyFit,
          boardShell,
          previewById.get(object.id)?.layout ?? layouts?.get(object.id),
        )}
      </button>
      {boardShell && object.text && (
        <span id={descriptionId} className="sr-only">
          {object.text}
        </span>
      )}
      {boardShell &&
        onConnector &&
        (!connection || starterDrag.current?.start.objectId === object.id) &&
        !retargeting &&
        (tool === "select" || tool === "connection") &&
        object.admission !== "legacy-projected" &&
        (hovered === object.id ||
          focused === object.id ||
          selection.includes(object.id)) &&
        connectionAnchors
          .filter(([, anchor]) => {
            const { x, y } = anchorPoint(object, anchor);
            // Keep the connection starter's click centre clear of the 24px resize grips.
            return !pointerResizeHandles.some(
              ([, left, top]) =>
                Math.abs(x - left) <= 12 / zoom &&
                Math.abs(y - top) <= 12 / zoom,
            );
          })
          .map(([side, anchor]) => (
            <button
              key={side}
              type="button"
              aria-label={`Start connection from ${objectLabel(object)}, ${side}`}
              title={`Start connection (${side})`}
              data-testid="connector-starter"
              className="teams-connector-starter"
              data-select-starter={tool === "select" || undefined}
              data-anchor-side={side}
              data-starter-selected={selection.includes(object.id) || undefined}
              style={{
                position: "absolute",
                left: `${anchor.x * 100}%`,
                top: `${anchor.y * 100}%`,
                transform: "translate(-50%, -50%)",
                // Coarse-pointer starters are 44px; text placement shifts them a further 14 world px.
                ...(coversSecondTap(
                  object.id,
                  anchorPoint(object, anchor),
                  22 + (object.kind === "text" ? 14 * zoom : 0),
                ) && { pointerEvents: "none" }),
              }}
              onPointerDown={(event) => {
                if (
                  event.button !== 0 ||
                  starterDrag.current ||
                  connectorDrag.current ||
                  connection
                )
                  return;
                event.stopPropagation();
                suppressStarterClick.current = undefined;
                starterDrag.current = {
                  snapshot,
                  pointer: event.pointerId,
                  moved: false,
                  screen: { x: event.clientX, y: event.clientY },
                  start: { kind: "attached", objectId: object.id, anchor },
                };
                event.currentTarget.setPointerCapture?.(event.pointerId);
              }}
              onPointerMove={(event) => {
                const drag = starterDrag.current;
                if (!drag) return;
                if (
                  drag.pointer !== event.pointerId ||
                  drag.snapshot !== snapshot ||
                  (!drag.moved &&
                    Math.hypot(
                      event.clientX - drag.screen.x,
                      event.clientY - drag.screen.y,
                    ) < 4)
                )
                  return;
                drag.moved = true;
                const point = worldPoint(event.clientX, event.clientY);
                setDraft({ snapshot, start: drag.start, pointer: point });
                setTargetId(targetAt(point, object.id)?.id);
              }}
              onPointerCancel={cancelConnectorDrag}
              onLostPointerCapture={cancelConnectorDrag}
              onPointerUp={(event) => {
                const drag = starterDrag.current;
                if (!drag) return;
                if (drag.pointer !== event.pointerId) return;
                starterDrag.current = undefined;
                if (
                  drag.snapshot !== snapshot ||
                  (!drag.moved &&
                    Math.hypot(
                      event.clientX - drag.screen.x,
                      event.clientY - drag.screen.y,
                    ) < 4)
                )
                  return;
                suppressStarterClick.current = performance.now();
                cancelConnection();
                const target = targetAt(
                  worldPoint(event.clientX, event.clientY),
                  object.id,
                );
                const source = geometry.get(drag.start.objectId);
                if (target && source) {
                  setTool("select");
                  createConnector(drag.start, makeAttachment(target, source));
                }
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (event.button !== 0) return;
                const source =
                  event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(
                    "button[data-canvas-selection]",
                  ) ?? null;
                source?.focus({ preventScroll: true });
                startConnection(object, anchor, source);
              }}
            />
          ))}
    </CanvasObjectFrame>
  );

  const renderViewport = () => (
    <div
      ref={viewport}
      className={
        "teams-snapshot-viewport" + (boardShell ? " canvas tool-" + tool : "")
      }
      onKeyDown={handleCanvasKey}
      data-testid={boardShell ? "canvas" : undefined}
      data-placing-text={(placingText || tool === "text") && Boolean(onAddText)}
      tabIndex={boardShell || (placingText && onAddText) ? 0 : undefined}
      onPointerDownCapture={(event) => {
        if (boardShell && event.pointerType === "touch") {
          beginCanvasTouch(event);
          return;
        }
        if (canvasTouch.current) {
          event.stopPropagation();
          return;
        }
        suppressTouchClick.current = false;
        if (panDrag.current) {
          event.stopPropagation();
          return;
        }
        didPan.current = false;
        const target = event.target as Element;
        if (
          boardShell &&
          tool === "select" &&
          !spacePan.current &&
          !boardDraft &&
          !actionMenu &&
          !connection &&
          !retargeting &&
          event.button === 0 &&
          event.pointerType !== "touch" &&
          (target === event.currentTarget ||
            target.matches(".teams-snapshot-world"))
        ) {
          marqueeGesture.current = {
            pointer: event.pointerId,
            snapshot,
            screen: { x: event.clientX, y: event.clientY },
            from: worldPoint(event.clientX, event.clientY),
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }
        if (!boardShell) return;
        if (
          event.button !== 0 ||
          (tool !== "hand" && !spacePan.current) ||
          (event.target as Element).closest(".teams-original-draft")
        )
          return;
        event.stopPropagation();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        panDrag.current = {
          pointer: event.pointerId,
          screen: { x: event.clientX, y: event.clientY },
          offset: pan,
        };
        didPan.current = true;
      }}
      onTouchStartCapture={(event) => {
        nativeTouchEdit.current = undefined;
        nativeTouchContact.current =
          event.touches.length === 1 &&
          event.target instanceof Element &&
          event.target.closest("button[data-touch-object]")
            ? event.changedTouches[0]?.identifier
            : undefined;
      }}
      onTouchEndCapture={(event) => {
        const pending = nativeTouchEdit.current;
        const identifier = nativeTouchContact.current;
        nativeTouchEdit.current = undefined;
        nativeTouchContact.current = undefined;
        if (
          event.touches.length ||
          tool !== "select" ||
          boardDraft ||
          actionMenu ||
          connection ||
          retargeting ||
          inviteOpen
        )
          return;
        const gesture = canvasTouch.current;
        const button = pending?.button ?? gesture?.objectButton;
        if (!button?.isConnected) return;
        const contact = Array.from(event.changedTouches).find(
          ({ identifier: id, target }) =>
            id === (pending?.contact ?? identifier) &&
            target instanceof Node &&
            button.contains(target),
        );
        if (!contact) return;
        if (pending) {
          if (event.cancelable) event.preventDefault();
          holdReleasePointer.current = pending.pointer;
          onEdit?.(pending.id);
          return;
        }
        if (
          gesture?.mode !== "object" ||
          gesture.moved ||
          gesture.points.size !== 1
        )
          return;
        const object = objects.get(button.dataset.touchObject ?? "");
        if (object?.kind !== "sticky") return;
        const rect = event.currentTarget.getBoundingClientRect();
        const point = {
          x: contact.clientX - rect.left,
          y: contact.clientY - rect.top,
        };
        if (
          Math.hypot(point.x - gesture.origin.x, point.y - gesture.origin.y) >=
          touchSlop
        )
          return;
        const pointerId = gesture.points.keys().next().value!;
        if (finishTouchMenu({ pointerId })) return;
        canvasTouch.current = undefined;
        suppressTouchClick.current = true;
        cancelObjectDrag();
        if (event.cancelable) event.preventDefault();
        finishObjectTap(object, button, point, event.timeStamp, pointerId);
      }}
      onTouchCancelCapture={() => {
        nativeTouchEdit.current = undefined;
        nativeTouchContact.current = undefined;
      }}
      onPointerMoveCapture={moveCanvasTouch}
      onPointerUpCapture={finishCanvasTouch}
      onPointerCancelCapture={(event) => {
        if (
          event.pointerType === "touch" &&
          canvasTouch.current?.points.has(event.pointerId)
        ) {
          event.stopPropagation();
          cancelCanvasTouches(event.pointerId);
        }
      }}
      onLostPointerCaptureCapture={(event) => {
        if (
          event.pointerType === "touch" &&
          canvasTouch.current?.points.has(event.pointerId) &&
          !event.currentTarget.hasPointerCapture?.(event.pointerId)
        )
          cancelCanvasTouches();
      }}
      onContextMenuCapture={(event) => {
        if (
          boardShell &&
          canvasTouch.current &&
          !(event.target as Element).closest(".teams-original-draft")
        ) {
          event.preventDefault();
          event.stopPropagation();
          const press = touchMenu.current;
          if (
            press &&
            !canvasTouch.current.moved &&
            (event.target as Element).closest<HTMLElement | SVGElement>(
              "[data-connector-id]",
            )?.dataset.connectorId === press.id
          )
            press.open();
        }
      }}
      onClickCapture={(event) => {
        if (
          event.detail > 0 &&
          suppressTouchClick.current &&
          !(event.target as Element).closest(".teams-original-draft")
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onDoubleClickCapture={(event) => {
        if (
          event.detail > 0 &&
          suppressTouchClick.current &&
          !(event.target as Element).closest(".teams-original-draft")
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerLeave={() => onCursor?.(null)}
      onPointerMove={(event) => {
        onCursor?.(worldPoint(event.clientX, event.clientY));
        const candidate = matchingPointerGesture(marqueeGesture.current, event);
        if (
          candidate?.snapshot === snapshot &&
          Math.hypot(
            event.clientX - candidate.screen.x,
            event.clientY - candidate.screen.y,
          ) >= 4
        )
          setMarquee({
            from: candidate.from,
            to: worldPoint(event.clientX, event.clientY),
          });
        const drag = panDrag.current;
        if (drag?.pointer !== event.pointerId) return;
        setPan(
          sanitizeView(
            {
              x: drag.offset.x + event.clientX - drag.screen.x,
              y: drag.offset.y + event.clientY - drag.screen.y,
              zoom,
            },
            zoom,
          ),
        );
      }}
      onPointerUp={(event) => {
        const candidate = matchingPointerGesture(marqueeGesture.current, event);
        if (candidate) {
          marqueeGesture.current = undefined;
          setMarquee(undefined);
          if (
            candidate.snapshot === snapshot &&
            Math.hypot(
              event.clientX - candidate.screen.x,
              event.clientY - candidate.screen.y,
            ) >= 4
          ) {
            const to = worldPoint(event.clientX, event.clientY);
            const left = Math.min(candidate.from.x, to.x),
              right = Math.max(candidate.from.x, to.x);
            const top = Math.min(candidate.from.y, to.y),
              bottom = Math.max(candidate.from.y, to.y);
            setSelected(
              [...objects.values()]
                .filter(
                  (item) =>
                    item.x >= left &&
                    item.y >= top &&
                    item.x + item.width <= right &&
                    item.y + item.height <= bottom,
                )
                .map(({ id }) => id),
            );
            setSelectedConnector(undefined);
            suppressMarqueeClick.current = true;
            setTimeout(() => {
              suppressMarqueeClick.current = false;
            }, 0);
          }
        }
        if (panDrag.current?.pointer === event.pointerId)
          panDrag.current = undefined;
      }}
      onPointerCancel={(event) => {
        if (marqueeGesture.current?.pointer === event.pointerId) {
          marqueeGesture.current = undefined;
          setMarquee(undefined);
        }
        if (panDrag.current?.pointer !== event.pointerId) return;
        panDrag.current = undefined;
        didPan.current = false;
      }}
      onLostPointerCapture={(event) => {
        if (marqueeGesture.current?.pointer === event.pointerId) {
          marqueeGesture.current = undefined;
          setMarquee(undefined);
        }
        if (panDrag.current?.pointer === event.pointerId)
          panDrag.current = undefined;
      }}
      onMouseMove={(event) => {
        if (!connection) return;
        const pointer = worldPoint(event.clientX, event.clientY);
        setDraft({ ...connection, pointer });
      }}
      onMouseLeave={() => setTargetId(undefined)}
      onClick={(event) => {
        if (suppressMarqueeClick.current) return;
        if (didPan.current) {
          didPan.current = false;
          return;
        }
        if (
          (event.target as Element).closest(
            "button, [data-connector-id], [data-sticky-context], .teams-original-draft",
          )
        )
          return;
        if (connection) {
          cancelConnection();
          return;
        }
        if (retargeting) {
          setRetargetDraft(undefined);
          return;
        }
        if (placeWithTool(worldPoint(event.clientX, event.clientY))) return;
        if (boardShell && tool === "select") {
          setActionMenu(undefined);
          setSelected([]);
          setSelectedConnector(undefined);
          setEditingBends(false);
        }
      }}
    >
      <div
        className="teams-snapshot-world"
        style={
          {
            transform:
              `translate(${pan.x}px, ${pan.y}px)` +
              (boardShell ? " scale(" + zoom + ")" : ""),
            transformOrigin: "0 0",
            ...(boardShell && { "--teams-inverse-zoom": 1 / zoom }),
          } as React.CSSProperties
        }
      >
        {remoteCursors?.map(
          ({ connectionId, displayName, cursor }) =>
            cursor && (
              <span
                key={connectionId}
                aria-hidden="true"
                className="teams-peer-cursor"
                style={{ left: cursor.x, top: cursor.y }}
              >
                {displayName}
              </span>
            ),
        )}
        {boardShell && boardDraft && (
          <CanvasObjectFrame
            ref={draftFrame}
            data-existing-draft={!boardDraft.placement || undefined}
            className={
              boardDraft.colour
                ? `teams-original-draft sticky-${boardDraft.colour}`
                : "teams-original-draft"
            }
            x={boardDraft.position.x}
            y={boardDraft.position.y}
            style={
              {
                position: "absolute",
                width: boardDraft.width,
                minHeight: boardDraft.height,
                zIndex: 3,
                "--board-draft-height": `${boardDraft.height}px`,
              } as React.CSSProperties
            }
          >
            {boardDraft.content}
          </CanvasObjectFrame>
        )}
        <svg className="teams-snapshot-links" aria-hidden={!boardShell}>
          {connectionPath && (
            <path
              data-testid="connector-preview"
              d={pathFor(connectionPath, [])}
              fill="none"
              stroke="#2865d9"
              strokeWidth={3}
              strokeDasharray="8 5"
              pointerEvents="none"
            />
          )}
        </svg>
        {visibleRoutes.map((route) => {
          const points = route.points;
          const first = connectorHead(
            points[0]!,
            points[1]!,
            route.width,
            route.startTip,
          );
          const last = connectorHead(
            points.at(-1)!,
            points.at(-2)!,
            route.width,
            route.endTip,
          );
          const shaft = [
            first?.shaft ?? points[0]!,
            ...points.slice(1, -1),
            last?.shaft ?? points.at(-1)!,
          ];
          const colour =
            activePreview?.id === route.id ? "#2865d9" : "currentColor";
          return (
            <svg
              key={route.id}
              className="teams-snapshot-links"
              aria-hidden={!boardShell}
              style={{
                zIndex:
                  route.sceneRank && BigInt(route.sceneRank) >= 3n ? 3 : 0,
              }}
            >
              {route.id === selectedConnector && (
                <path
                  d={pathFor(
                    shaft,
                    jumps.filter(({ id }) => id === route.id),
                  )}
                  fill="none"
                  stroke="#70A1FC"
                  strokeOpacity={0.3}
                  strokeWidth={route.width + 8 / zoom}
                  pointerEvents="none"
                  aria-hidden="true"
                />
              )}
              <path
                data-connector-id={route.id}
                data-route={pathFor(
                  points,
                  jumps.filter(({ id }) => id === route.id),
                )}
                d={pathFor(
                  shaft,
                  jumps.filter(({ id }) => id === route.id),
                )}
                fill="none"
                stroke={colour}
                strokeWidth={route.width}
                strokeDasharray={routeDash(
                  route.style,
                  activePreview?.id === route.id,
                )}
                aria-hidden={boardShell ? true : undefined}
              />
              {(
                [
                  ["start", first],
                  ["end", last],
                ] as const
              ).map(([side, head]) =>
                connectorHeadElement(head, side, colour, route.width),
              )}
              {boardShell && (
                <path
                  data-connector-id={route.id}
                  ref={
                    selectedConnector === route.id ? connectionHit : undefined
                  }
                  d={pathFor(
                    route.points,
                    jumps.filter(({ id }) => id === route.id),
                  )}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={24}
                  vectorEffect="non-scaling-stroke"
                  pointerEvents={connection || retargeting ? "none" : "stroke"}
                  className="teams-connector-hit"
                  role="button"
                  tabIndex={0}
                  aria-label={`Connection from ${labelEndpoint(route.start)} to ${labelEndpoint(route.end)}`}
                  onContextMenu={(event) => {
                    if (tool !== "select" || connection || retargeting) return;
                    event.preventDefault();
                    openLineOptions(route.id, event.currentTarget);
                  }}
                  onPointerDown={(event) => {
                    if (
                      tool === "select" &&
                      !connection &&
                      !retargeting &&
                      !actionMenu &&
                      route.id === selectedConnector &&
                      route.route === "elbow"
                    )
                      beginConnectorDrag(
                        event,
                        nearestSegment(
                          route.points,
                          worldPoint(event.clientX, event.clientY),
                        ),
                      );
                    if (onConnector || onGroupEdit)
                      armTouchMenu(event, route.id, openLineOptions);
                  }}
                  onPointerMove={(event) => {
                    cancelMovingTouchMenu(event);
                    projectSegmentDrag(event, false);
                  }}
                  onPointerUp={(event) => {
                    if (!finishTouchMenu(event))
                      projectSegmentDrag(event, true);
                  }}
                  onPointerCancel={(event) => {
                    finishTouchMenu(event);
                    cancelConnectorDrag(event);
                  }}
                  onLostPointerCapture={(event) => {
                    finishTouchMenu(event);
                    cancelConnectorDrag(event);
                  }}
                  onClick={() => {
                    if (
                      tool === "select" &&
                      !connection &&
                      ignoreDragClick.current !== route.id
                    )
                      selectLink(route.id);
                  }}
                  onKeyDown={(event) => {
                    if (
                      connection ||
                      retargeting ||
                      event.nativeEvent.isComposing ||
                      event.altKey
                    )
                      return;
                    if (
                      route.id === selectedConnector &&
                      canDeleteLink &&
                      removeOnKey(event, [route.id])
                    )
                      return;
                    if (
                      event.key === "ContextMenu" ||
                      (event.key === "F10" && event.shiftKey)
                    ) {
                      event.preventDefault();
                      event.stopPropagation();
                      openLineOptions(route.id, event.currentTarget);
                      return;
                    }
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Enter") focusRoute.current = route.id;
                    selectLink(route.id);
                  }}
                />
              )}
            </svg>
          );
        })}
        {geometryDraftBoxes?.map(({ id, x, y, width, height }) => (
          <div
            key={id}
            aria-hidden="true"
            data-testid="geometry-draft"
            className="teams-geometry-draft"
            style={{ left: x, top: y, width, height }}
          />
        ))}
        {boardShell && bounds && selection.length > 1 && (
          <div
            aria-hidden="true"
            className="teams-group-bounds"
            data-testid="group-selection-bounds"
            style={{
              left: bounds.left,
              top: bounds.top,
              width: bounds.right - bounds.left,
              height: bounds.bottom - bounds.top,
            }}
          />
        )}
        {marquee && (
          <div
            aria-hidden="true"
            className="teams-marquee"
            data-testid="selection-marquee"
            style={{
              left: Math.min(marquee.from.x, marquee.to.x),
              top: Math.min(marquee.from.y, marquee.to.y),
              width: Math.abs(marquee.from.x - marquee.to.x),
              height: Math.abs(marquee.from.y - marquee.to.y),
            }}
          />
        )}
        {pointerResizeHandles.map(([name, x, y, anchorX, anchorY]) => (
          <button
            key={name}
            type="button"
            className="teams-resize-handle"
            aria-label={`Resize ${name}`}
            style={
              {
                left: x,
                top: y,
                ...(boardShell && { "--teams-inverse-zoom": 1 / zoom }),
                ...(secondTap &&
                  selection.includes(secondTap.id) &&
                  coversSecondTap(secondTap.id, { x, y }, 12) && {
                    pointerEvents: "none",
                  }),
              } as React.CSSProperties
            }
            onPointerDown={(event) => {
              if (
                event.button !== 0 ||
                resizeDrag.current ||
                objectDrag.current ||
                carry
              )
                return;
              event.stopPropagation();
              event.currentTarget.setPointerCapture?.(event.pointerId);
              resizeDrag.current = {
                screen: { x: event.clientX, y: event.clientY },
                corner: { x, y },
                anchor: { x: anchorX, y: anchorY },
                ids: [...selection],
                horizontal: !hasSticky,
                pointer: event.pointerId,
                snapshot,
              };
            }}
            onPointerMove={(event) => {
              const drag = resizeDrag.current;
              if (!drag) return;
              if (drag.pointer !== event.pointerId) return;
              event.stopPropagation();
              if (!validResize(drag)) {
                cancelResize();
                return;
              }
              const request = resizeRequest(event, drag);
              const projected = request && fitResize?.(request).objects;
              setHeldResize(projected ? { drag, objects: projected } : undefined);
            }}
            onPointerCancel={(event) => {
              if (resizeDrag.current?.pointer === event.pointerId)
                cancelResize();
            }}
            onLostPointerCapture={(event) => {
              if (resizeDrag.current?.pointer === event.pointerId)
                cancelResize();
            }}
            onPointerUp={(event) => {
              const drag = resizeDrag.current;
              if (!drag) return;
              if (drag.pointer !== event.pointerId) return;
              cancelResize();
              if (!validResize(drag)) return;
              event.stopPropagation();
              const request = resizeRequest(event, drag);
              if (request) onResize?.(request);
            }}
          />
        ))}
        {(editingBends || boardShell) && currentLink && (
          <fieldset
            ref={routeHandleGroup}
            aria-label="Connector route handles"
            style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
          >
            {endHandle("start", currentLink.points[0]!)}
            {currentLink.bends.length < 8 &&
              straightEditPoints?.slice(1).map((end, index) => {
                const start = straightEditPoints[index]!;
                const midpoint = {
                  x: Math.round((start.x + end.x) * 2) / 4,
                  y: Math.round((start.y + end.y) * 2) / 4,
                };
                return bendHandle(
                  midpoint,
                  index,
                  true,
                  index === 0 && currentLink.bends.length === 0,
                );
              })}
            {currentLink.route === "straight" &&
              currentLink.bends.map((bend, index) =>
                bendHandle(bend, index, false, index === 0),
              )}
            {currentLink.route === "elbow" &&
              currentLink.points
                .slice(0, -1)
                .map((point, i) =>
                  elbowHandle(point, currentLink.points[i + 1]!, i),
                )}
            {previewSegments(elbowPreviewPoints)?.map(
              ({ start, end, identity }) => {
                if (start.x === end.x && start.y === end.y) return null;
                return (
                  <span
                    key={identity}
                    aria-hidden="true"
                    data-testid="elbow-preview-grip"
                    className="teams-bend-handle"
                    data-segment-axis={
                      start.x === end.x ? "vertical" : "horizontal"
                    }
                    style={{
                      left: (start.x + end.x) / 2,
                      top: (start.y + end.y) / 2,
                      pointerEvents: "none",
                    }}
                  />
                );
              },
            )}
            {endHandle("end", currentLink.points.at(-1)!)}
          </fieldset>
        )}
        {[...renderObjects.values()].sort(objectPaintOrder).map((object) => (
          <StickyFitFrame
            key={object.id}
            sticky={Boolean(boardShell && object.kind === "sticky")}
            text={object.text}
            width={object.width}
            height={object.height}
          >
            {(stickyFit, descriptionId) =>
              renderObjectFrame(object, stickyFit, descriptionId)
            }
          </StickyFitFrame>
        ))}
      </div>
    </div>
  );
  const focusConnectorMenu = () => connectorMenu.current?.focus();
  const handleDrawerKey = (event: React.KeyboardEvent<HTMLElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeDrawer();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const drawer = (event.target as Element).closest(".teams-drawer");
    const rows = [
      ...(drawer?.querySelectorAll<HTMLButtonElement>(
        "button[data-object-row]:not(:disabled)",
      ) ?? []),
    ];
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    rows[
      (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length
    ]?.focus();
  };
  const renderScene = () => (
    <section
      className={
        boardShell
          ? "teams-snapshot-canvas teams-original-board"
          : "teams-snapshot-canvas"
      }
      aria-labelledby={label}
      data-held-move={held || activePreview || connection ? "" : undefined}
      onPointerDownCapture={() => {
        suppressStarterClick.current = undefined;
      }}
      onClickCapture={(event) => {
        const released = suppressStarterClick.current;
        if (
          event.detail === 0 ||
          released === undefined ||
          performance.now() - released >= 700
        )
          return;
        suppressStarterClick.current = undefined;
        event.preventDefault();
        event.stopPropagation();
      }}
      aria-describedby={details}
      tabIndex={0}
      onKeyUp={(event) => {
        if (event.key === " ") spacePan.current = false;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null))
          spacePan.current = false;
      }}
      onKeyDown={(event) => {
        if ((event.target as Element).closest(".teams-drawer")) {
          handleDrawerKey(event);
          return;
        }
        if (viewport.current?.contains(event.target as Node)) return;
        handleCanvasKey(event);
      }}
    >
      <h2 className={boardShell ? "sr-only" : undefined} id={label}>
        {live ? snapshot.board.title : "Board unavailable"}
      </h2>
      <p className={boardShell ? "sr-only" : undefined} id={details}>
        <output>{canvasInstruction(live, Boolean(onMove))}</output>
      </p>
      {live && (
        <>
          {boardShell && (
            <p className={held ? "teams-held-move" : "sr-only"}>
              <output>{moveNotice(Boolean(held), cancelledMove)}</output>
            </p>
          )}
          {(boardShell || editingBends) && handleNotice && (
            <p>
              <output>{handleNotice}</output>
            </p>
          )}
          {retargeting && (
            <p className="sr-only">
              <output>
                Choose a target note for this endpoint. Escape cancels.
              </output>
            </p>
          )}
          {connection && (
            <p className="sr-only">
              <output>Choose another note to connect. Escape cancels.</output>
            </p>
          )}
          {placingText && onAddText && (
            <p>
              <output>
                Choose an empty point on the board. Escape cancels.
              </output>
            </p>
          )}
          {boardShell && (
            <div
              role="toolbar"
              aria-label="Board tools"
              className="board-toolbar floating-palette"
            >
              {boardTools.map(([name, label, shortcut]) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={tool === name}
                  disabled={toolDisabled(name, {
                    onAddSticky,
                    onAddText,
                    onConnector,
                  })}
                  aria-label={label}
                  title={`${label} (${shortcut})`}
                  onClick={() => chooseTool(name)}
                >
                  <ToolIcon name={name} />
                  <span className="tool-label">{label}</span>
                  <kbd>{shortcut}</kbd>
                </button>
              ))}
            </div>
          )}
          {renderViewport()}
          {boardShell && (
            <fieldset
              className="zoom-controls canvas-navigation"
              aria-label="Canvas navigation"
            >
              <output className="zoom-readout" aria-label="Zoom level">
                {Math.round(zoom * 100)}%
              </output>
              <button
                type="button"
                aria-label="Zoom out"
                onClick={() =>
                  setZoom((value) =>
                    Math.max(fitFloor, Math.round((value - 0.1) * 100) / 100),
                  )
                }
              >
                <ToolIcon name="zoom-out" />
              </button>
              <button type="button" aria-label="Fit to content" onClick={fit}>
                <ToolIcon name="fit" />
                <span>Fit</span>
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                onClick={() =>
                  setZoom((value) =>
                    Math.min(4, Math.round((value + 0.1) * 100) / 100),
                  )
                }
              >
                <ToolIcon name="zoom-in" />
              </button>
            </fieldset>
          )}
          {!boardShell && (
            <div
              role="toolbar"
              aria-label={boardShell ? "Selection tools" : "Board editing"}
              className={boardShell ? "teams-context-tools" : undefined}
            >
              {!boardShell && onAddText && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setPlacingText(false);
                      onAddText({
                        x: Math.round(24 - pan.x),
                        y: Math.round(24 - pan.y),
                      });
                    }}
                  >
                    Add text
                  </button>
                  <button
                    type="button"
                    ref={placeButton}
                    aria-pressed={placingText}
                    onClick={() => {
                      setPlacingText(!placingText);
                      if (!placingText)
                        requestAnimationFrame(() => viewport.current?.focus());
                    }}
                  >
                    Place text on canvas
                  </button>
                </>
              )}
              {!boardShell && onConnector && (
                <button
                  type="button"
                  disabled={
                    pair.length !== 2 ||
                    pair.some(
                      (object) => object.admission === "legacy-projected",
                    )
                  }
                  onClick={connect}
                >
                  Connect selected objects
                </button>
              )}
              <button
                type="button"
                aria-describedby={details}
                disabled={!canEdit}
                onClick={() => {
                  if (canEdit) onEdit(active!.id);
                }}
              >
                Edit text
              </button>
              <button
                type="button"
                disabled={!canResize}
                onClick={() => resize(1)}
              >
                Increase size
              </button>
              <button
                type="button"
                disabled={!canResize}
                onClick={() => resize(-1)}
              >
                Reduce size
              </button>
              <button
                type="button"
                aria-describedby={details}
                disabled={!canGroupEdit}
                onClick={() =>
                  onGroupEdit?.({ kind: "duplicate", ids: selection })
                }
              >
                Duplicate
              </button>
              <button
                type="button"
                aria-describedby={details}
                disabled={!canDelete && !canDeleteLink}
                onClick={() =>
                  onGroupEdit?.({
                    kind: "delete",
                    ids: canDeleteLink ? [currentLink!.id] : selection,
                  })
                }
              >
                Delete
              </button>
              {(["Undo", "Redo"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  disabled={!history?.[name]}
                  onClick={history?.[name]}
                  aria-describedby={details}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
          {boardShell && (
            <div className="teams-board-actions">
              {(["Undo", "Redo"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  className="teams-board-quiet teams-history-command"
                  aria-label={name}
                  title={name}
                  disabled={
                    !history?.[name] ||
                    Boolean(connection || retargeting || boardDraft)
                  }
                  onClick={history?.[name]}
                >
                  <ToolIcon name={name === "Undo" ? "undo" : "redo"} />
                </button>
              ))}
              {saveControls}
              <button
                ref={drawerEntry}
                type="button"
                className="teams-board-quiet"
                aria-label="More"
                title="More"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                disabled={inviteOpen}
                onPointerDown={(event) => {
                  moreTouchHandled.current = false;
                  moreTouch.current =
                    event.pointerType === "touch" &&
                    event.button === 0 &&
                    !canvasTouch.current
                      ? {
                          id: event.pointerId,
                          x: event.clientX,
                          y: event.clientY,
                        }
                      : undefined;
                }}
                onPointerCancel={() => {
                  moreTouch.current = undefined;
                }}
                onPointerUp={(event) => {
                  const press = moreTouch.current;
                  moreTouch.current = undefined;
                  if (!press) return;
                  if (
                    press.id !== event.pointerId ||
                    Math.hypot(
                      event.clientX - press.x,
                      event.clientY - press.y,
                    ) >= touchSlop
                  )
                    return;
                  // Some touch sequences following a captured canvas drag end
                  // without a browser compatibility click on this button.
                  moreTouchHandled.current = true;
                  setMoreOpen((open) => !open);
                }}
                onClick={(event) => {
                  const pointer = event.nativeEvent as MouseEvent & {
                    pointerType?: string;
                  };
                  const duplicate =
                    moreTouchHandled.current &&
                    (event.detail > 0 || pointer.pointerType === "touch");
                  moreTouchHandled.current = false;
                  if (!duplicate) setMoreOpen((open) => !open);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    event.stopPropagation();
                    setMoreOpen(true);
                  }
                }}
              >
                <ToolIcon name="more" />
              </button>
            </div>
          )}
          {boardShell && moreOpen && !inviteOpen && drawerEntry.current && (
            <BoardActionMenu
              anchor={drawerEntry.current}
              positionKey={menuPositionKey}
              label="More actions"
              compact
              onClose={(restore) => {
                setMoreOpen(false);
                if (restore) drawerEntry.current?.focus();
              }}
            >
              {phoneActions?.invite && (
                <button
                  type="button"
                  role="menuitem"
                  className="teams-overflow-command"
                  onClick={() => {
                    setMoreOpen(false);
                    if (drawerEntry.current)
                      phoneActions.invite?.(drawerEntry.current);
                  }}
                >
                  <ToolIcon name="invite" /> Invite a member
                </button>
              )}
              {phoneActions && (
                <button
                  type="button"
                  role="menuitem"
                  className="teams-overflow-command"
                  onClick={() => {
                    setMoreOpen(false);
                    phoneActions.signOut();
                  }}
                >
                  <ToolIcon name="sign-out" /> Sign out
                </button>
              )}
              <button type="button" role="menuitem" onClick={() => {
                setMoreOpen(false);
                aboutDialog.current?.showModal();
              }}>
                About CommonField
              </button>
            </BoardActionMenu>
          )}
          {boardShell && drawerOpen && !inviteOpen && (
            <aside className="teams-drawer" aria-label="Objects on this board">
              <header>
                <h2 ref={drawerTitle} tabIndex={-1}>
                  Objects on this board
                </h2>
                <button
                  type="button"
                  aria-label="Close Objects"
                  onClick={closeDrawer}
                >
                  <ToolIcon name="close" />
                </button>
              </header>
              <p>
                {pickingTarget
                  ? "Choose a connection target"
                  : `${objects.size} objects · ${routes.length} connectors`}
              </p>
              <input
                type="search"
                aria-label="Filter by text"
                placeholder="Filter by text"
                value={drawerFilter}
                onChange={(event) => setDrawerFilter(event.target.value)}
              />
              <ul aria-label="Board objects">
                {visuallyOrdered
                  .filter(
                    (object) =>
                      !filter ||
                      object.text.toLocaleLowerCase().includes(filter),
                  )
                  .map((object) => {
                    const linked = routes.filter(
                      (route) =>
                        (route.start.kind === "attached" &&
                          route.start.objectId === object.id) ||
                        (route.end.kind === "attached" &&
                          route.end.objectId === object.id),
                    );
                    const isSelected = selection.includes(object.id);
                    const blocked =
                      pickingTarget &&
                      (object.admission === "legacy-projected" ||
                        (connection
                          ? !attachmentFor(object.id)
                          : retargeting &&
                            currentLink?.[oppositeSide(retargeting.side)]
                              .kind === "attached" &&
                            (
                              currentLink[
                                oppositeSide(retargeting.side)
                              ] as Attached
                            ).objectId === object.id));
                    return (
                      <li
                        key={object.id}
                        data-selected={isSelected || undefined}
                      >
                        <span>
                          {object.kind === "sticky"
                            ? `Sticky · ${object.colour}`
                            : "Text"}
                        </span>
                        <button
                          type="button"
                          data-object-row
                          aria-pressed={isSelected}
                          disabled={Boolean(blocked)}
                          onContextMenu={(event) => {
                            if (pickingTarget) return;
                            event.preventDefault();
                            openObjectMenu(object.id, event.currentTarget);
                          }}
                          onKeyDown={(event) => {
                            if (
                              pickingTarget ||
                              !(
                                event.key === "ContextMenu" ||
                                (event.key === "F10" && event.shiftKey)
                              )
                            )
                              return;
                            event.preventDefault();
                            event.stopPropagation();
                            openObjectMenu(object.id, event.currentTarget);
                          }}
                          onClick={() => pickObject(object)}
                        >
                          {object.text || objectLabel(object)}
                        </button>
                        <small>
                          {linked.length
                            ? linked
                                .map((route) =>
                                  route.start.kind === "attached" &&
                                  route.start.objectId === object.id
                                    ? `→ ${labelEndpoint(route.end)}`
                                    : `← ${labelEndpoint(route.start)}`,
                                )
                                .join(", ")
                            : "No connectors"}
                        </small>
                      </li>
                    );
                  })}
              </ul>
              {!pickingTarget && (
                <ul aria-label="Board connectors">
                  {routes.map((route) => (
                    <li key={route.id}>
                      <button
                        type="button"
                        data-object-row
                        aria-pressed={selectedConnector === route.id}
                        onClick={() => selectLink(route.id)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          openLineOptions(route.id, event.currentTarget);
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key !== "ContextMenu" &&
                            !(event.key === "F10" && event.shiftKey)
                          )
                            return;
                          event.preventDefault();
                          event.stopPropagation();
                          openLineOptions(route.id, event.currentTarget);
                        }}
                      >
                        {labelEndpoint(route.start)} to{" "}
                        {labelEndpoint(route.end)}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          )}
          {boardShell && actionMenu?.kind === "object" && menuObject && (
            <BoardActionMenu
              anchor={actionMenu.anchor}
              positionKey={menuPositionKey}
              label={objectMenuLabel(selection.length, menuObject)}
              subtitle={
                selection.length > 1
                  ? `${selection.length} selected`
                  : `“${menuObject.text.slice(0, 80)}”`
              }
              onClose={closeMenu}
            >
              {selectionActions()}
            </BoardActionMenu>
          )}
          {boardShell && actionMenu?.kind === "connector" && menuConnector && (
            <BoardActionMenu
              anchor={actionMenu.anchor}
              positionKey={menuPositionKey}
              label="Line options"
              onClose={closeMenu}
              subtitle={`${labelEndpoint(menuConnector.start)} to ${labelEndpoint(menuConnector.end)}`}
              sections={[
                {
                  name: "Style",
                  value: `${menuConnector.width} · ${menuConnector.style[0]!.toUpperCase()}${menuConnector.style.slice(1)}`,
                  content: (
                    <>
                      <LineChoice
                        title="Width"
                        values={[1.5, 3, 6] as const}
                        value={menuConnector.width}
                        name={(width) => `Width ${width}`}
                        sample={(width) => strokeSample("M4 10 H28", width)}
                        disabled={!onConnector}
                        onChange={(width) =>
                          updateConnector({ field: "appearance", width })
                        }
                      />
                      <LineChoice
                        title="Pattern"
                        values={["solid", "dashed", "dotted"] as const}
                        value={menuConnector.style}
                        name={(style) => style}
                        sample={(style) =>
                          strokeSample("M4 10 H28", 1.5, patternDash(style))
                        }
                        disabled={!onConnector}
                        onChange={(style) =>
                          updateConnector({ field: "appearance", style })
                        }
                      />
                    </>
                  ),
                },
                {
                  name: "Tips",
                  value: `${tipSymbols[menuConnector.startTip]} → ${tipSymbols[menuConnector.endTip]}`,
                  content: (
                    <>
                      {(["startTip", "endTip"] as const).map((field) => (
                        <LineChoice
                          key={field}
                          title={field === "startTip" ? "Start tip" : "End tip"}
                          values={["none", ...tips] as const}
                          value={menuConnector[field]}
                          name={(tip) =>
                            `${field === "startTip" ? "Start" : "End"} tip ${tip}`
                          }
                          sample={(tip) => tipSample(field, tip)}
                          disabled={!onConnector}
                          onChange={(tip) =>
                            updateConnector({
                              field: "appearance",
                              [field]: tip,
                            })
                          }
                        />
                      ))}
                    </>
                  ),
                },
                {
                  name: "Route",
                  value:
                    menuConnector.route === "straight" ? "Straight" : "Elbow",
                  content: (
                    <>
                      <LineChoice
                        title="Route"
                        values={["straight", "elbow"] as const}
                        value={menuConnector.route}
                        name={(route) => route}
                        sample={(route) =>
                          route === "straight" ? "Straight" : "Elbow"
                        }
                        list
                        disabled={!onConnector}
                        onChange={(route) =>
                          updateConnector({ field: "route", route, bends: [] })
                        }
                      />
                      <button
                        type="button"
                        role="menuitemcheckbox"
                        className="teams-line-toggle"
                        aria-checked={menuConnector.lineJumps}
                        aria-disabled={!onConnector || undefined}
                        onClick={() => {
                          if (onConnector)
                            updateConnector({
                              field: "appearance",
                              lineJumps: !menuConnector.lineJumps,
                            });
                        }}
                      >
                        <span
                          className="teams-line-checkbox"
                          aria-hidden="true"
                        >
                          {menuConnector.lineJumps && "✓"}
                        </span>{"Line jumps"}
                      </button>
                      {menuAction(
                        "Reset bends",
                        () =>
                          updateConnector({
                            field: "route",
                            route: menuConnector.route,
                            bends: [],
                          }),
                        !menuConnector.bends.length || !onConnector,
                      )}
                    </>
                  ),
                },
                {
                  name: "Endpoints",
                  before: (
                    <>
                      <hr />
                      {menuAction(
                        "Bring to front",
                        () =>
                          onConnector?.({
                            kind: "reorder-connector",
                            id: menuConnector.id,
                            zOrderKey: nextConnectorOrder(),
                          }),
                        !onConnector ||
                          !menuConnector.fields.some(
                            ({ field }) => field === "zOrderKey",
                          ),
                      )}
                    </>
                  ),
                  content: (
                    <>
                      {(["start", "end"] as const).map((side) => (
                        <React.Fragment key={side}>
                          {menuAction(
                            side === "start"
                              ? "Change source…"
                              : "Change target…",
                            () => {
                              closeMenu(false);
                              setRetargetDraft({
                                snapshot,
                                connectorId: menuConnector.id,
                                side,
                              });
                              openDrawer(true);
                            },
                            !onConnector,
                          )}
                        </React.Fragment>
                      ))}
                    </>
                  ),
                },
              ]}
            >
              <hr />
              {menuAction(
                "Delete",
                () => {
                  closeMenu(false);
                  onGroupEdit?.({ kind: "delete", ids: [menuConnector.id] });
                },
                !onGroupEdit || !menuConnector.fields.length,
                undefined,
                "Delete connector",
              )}
            </BoardActionMenu>
          )}
          <div
            className={
              boardShell ? "teams-connector-context" : "teams-snapshot-overview"
            }
          >
            {!boardShell && (
              <>
                <ul aria-label="Board objects">
                  {[...objects.values()].map((object) => (
                    <li key={object.id}>
                      <button
                        type="button"
                        data-canvas-selection="true"
                        aria-pressed={selection.includes(object.id)}
                        onClick={(event) =>
                          updateSelection(object.id, event.shiftKey)
                        }
                      >
                        {objectLabel(object)}
                      </button>
                    </li>
                  ))}
                </ul>
                <ul aria-label="Board connectors">
                  {routes.map((route) => {
                    const start = labelEndpoint(route.start);
                    return (
                      <li key={route.id}>
                        <button
                          type="button"
                          aria-pressed={selectedConnector === route.id}
                          ref={
                            selectedConnector === route.id
                              ? connectorButton
                              : undefined
                          }
                          onKeyDown={(event) => {
                            if (
                              currentLink?.id === route.id &&
                              canDeleteLink &&
                              removeOnKey(event, [route.id])
                            )
                              return;
                            if (!onConnector) return;
                            if (
                              event.nativeEvent.isComposing ||
                              event.key !== "Enter" ||
                              event.altKey
                            )
                              return;
                            event.preventDefault();
                            event.stopPropagation();
                            setSelectedConnector(route.id);
                            setSelected([]);
                            if (event.ctrlKey || event.metaKey) {
                              setEditingBends(false);
                              if (currentLink?.id === route.id)
                                connectorMenu.current?.focus();
                              else requestAnimationFrame(focusConnectorMenu);
                            } else setEditingBends(true);
                          }}
                          onClick={() => {
                            setEditingBends(false);
                            setSelectedConnector(route.id);
                            setSelected([]);
                          }}
                        >
                          {start[0]?.toUpperCase()}
                          {start.slice(1)} to {labelEndpoint(route.end)}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {!boardShell && currentLink && (
              <fieldset
                className="teams-connector-settings"
                disabled={!onConnector}
              >
                <legend>Connector settings</legend>
                <button
                  type="button"
                  disabled={
                    !currentLink.fields.some(
                      (item) => item.field === "zOrderKey",
                    )
                  }
                  onClick={() =>
                    onConnector?.({
                      kind: "reorder-connector",
                      id: currentLink.id,
                      zOrderKey: nextConnectorOrder(),
                    })
                  }
                >
                  Bring connector to front
                </button>
                <label>
                  Connector width{" "}
                  <select
                    ref={connectorMenu}
                    value={currentLink.width}
                    onChange={(event) => {
                      const width = Number(event.target.value);
                      if (width === 1.5 || width === 3 || width === 6)
                        updateConnector({ field: "appearance", width });
                    }}
                  >
                    {[1.5, 3, 6].map((width) => (
                      <option key={width}>{width}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Connector style{" "}
                  <select
                    value={currentLink.style}
                    onChange={(event) => {
                      const style = event.target.value;
                      if (
                        style === "solid" ||
                        style === "dashed" ||
                        style === "dotted"
                      )
                        updateConnector({ field: "appearance", style });
                    }}
                  >
                    {["solid", "dashed", "dotted"].map((style) => (
                      <option key={style}>{style}</option>
                    ))}
                  </select>
                </label>
                {(["startTip", "endTip"] as const).map((field) => (
                  <label key={field}>
                    {field === "startTip" ? "Start tip" : "End tip"}{" "}
                    <select
                      value={currentLink[field]}
                      onChange={(event) => {
                        const tip = event.target.value;
                        if (
                          tip === "none" ||
                          tip === "open-arrow" ||
                          tip === "filled-triangle" ||
                          tip === "circle"
                        )
                          updateConnector({
                            field: "appearance",
                            [field]: tip,
                          });
                      }}
                    >
                      {["none", ...tips].map((tip) => (
                        <option key={tip}>{tip}</option>
                      ))}
                    </select>
                  </label>
                ))}
                <label>
                  <input
                    type="checkbox"
                    checked={currentLink.lineJumps}
                    onChange={(event) =>
                      updateConnector({
                        field: "appearance",
                        lineJumps: event.target.checked,
                      })
                    }
                  />{"Line jumps"}
                </label>
                <label>
                  Connector route{" "}
                  <select
                    value={currentLink.route}
                    onChange={(event) => {
                      const route = event.target.value;
                      if (route === "straight" || route === "elbow")
                        updateConnector({ field: "route", route, bends: [] });
                    }}
                  >
                    <option value="straight">Straight</option>
                    <option value="elbow">Elbow</option>
                  </select>
                </label>
                <button
                  type="button"
                  aria-pressed={editingBends}
                  onClick={() => {
                    if (editingBends) closeBends();
                    else setEditingBends(true);
                  }}
                >
                  {bendEditLabel(currentLink)}
                </button>
                <button
                  type="button"
                  disabled={!currentLink.bends.length}
                  onClick={() =>
                    updateConnector({
                      field: "route",
                      route: currentLink.route,
                      bends: [],
                    })
                  }
                >
                  Reset route
                </button>
                {!boardShell &&
                  (["start", "end"] as const).map((side) => {
                    const endpoint = currentLink[side];
                    const opposite =
                      currentLink[side === "start" ? "end" : "start"];
                    return (
                      <label key={side}>
                        {side === "start" ? "Start object" : "End object"}
                        <select
                          value={
                            endpoint.kind === "attached"
                              ? endpoint.objectId
                              : ""
                          }
                          onChange={(event) =>
                            retarget(side, event.target.value)
                          }
                        >
                          {endpoint.kind === "free" && (
                            <option value="" disabled>
                              Free point
                            </option>
                          )}
                          {[...objects.values()]
                            .filter(
                              (object) =>
                                object.admission !== "legacy-projected" ||
                                (endpoint.kind === "attached" &&
                                  endpoint.objectId === object.id),
                            )
                            .map((object) => (
                              <option
                                key={object.id}
                                value={object.id}
                                disabled={
                                  opposite.kind === "attached" &&
                                  opposite.objectId === object.id
                                }
                              >
                                {objectLabel(object)}
                              </option>
                            ))}
                        </select>
                      </label>
                    );
                  })}
              </fieldset>
            )}
            {!boardShell && (
              <pre tabIndex={0} aria-label="Read selected object">
                {active?.text ?? ""}
              </pre>
            )}
          </div>
        </>
      )}
    </section>
  );
  return <>
    {renderScene()}
    {boardShell && live && <BoardAbout ref={aboutDialog} onClose={() => drawerEntry.current?.focus()} />}
  </>;
}

// A new board/team gets a new view-local selection and viewport. Snapshot
// authority and subscription lifetime remain the caller's responsibility.
export function TeamsCanvas(props: CanvasProps) {
  const { board } = props.snapshot;
  return (
    <SnapshotCanvas
      key={JSON.stringify([board.teamId, board.boardId, board.lifecycle])}
      {...props}
    />
  );
}

export function TeamsCanvasSessionView({
  onCursor,
  remoteCursors,
  view,
  layouts,
  onMove,
  pendingMove,
  pendingGeometry,
  history,
  onEdit,
  onResize,
  onGroupEdit,
  onAddText,
  onConnector,
  boardShell,
  onAddSticky,
  onStickyColour,
  boardDraft,
  inviteOpen,
  onOpenObjects,
  fitResize,
  geometryDraftBoxes,
  saveControls,
  cameraKey,
  phoneActions,
}: {
  onCursor?: CanvasProps["onCursor"];
  remoteCursors?: CanvasProps["remoteCursors"];
  view: TeamsSessionView;
  layouts?: CanvasProps["layouts"];
  onMove?: CanvasProps["onMove"];
  history?: CanvasProps["history"];
  pendingMove?: CanvasProps["pendingMove"];
  pendingGeometry?: CanvasProps["pendingGeometry"];
  onEdit?: CanvasProps["onEdit"];
  onResize?: CanvasProps["onResize"];
  fitResize?: CanvasProps["fitResize"];
  geometryDraftBoxes?: CanvasProps["geometryDraftBoxes"];
  saveControls?: React.ReactNode;
  onGroupEdit?: CanvasProps["onGroupEdit"];
  onAddText?: CanvasProps["onAddText"];
  onConnector?: CanvasProps["onConnector"];
  boardShell?: CanvasProps["boardShell"];
  onAddSticky?: CanvasProps["onAddSticky"];
  onStickyColour?: CanvasProps["onStickyColour"];
  boardDraft?: CanvasProps["boardDraft"];
} & Partial<{
  cameraKey: string | undefined;
  phoneActions: PhoneChromeActions | undefined;
  inviteOpen: boolean | undefined;
  onOpenObjects: (() => void) | undefined;
}>) {
  // A recoverable transport cut clears the rendered board, while viewport
  // coordinates can survive for the same board. Terminal authority clears both.
  const camera = useRef<BoardCamera | null>(null);
  useLayoutEffect(() => {
    if (view.status === "invalidated") {
      camera.current = null;
      clearBoardCamera(cameraKey);
    }
  }, [view.status, cameraKey]);
  if (view.status === "invalidated")
    return (
      <p>
        <output>This board is unavailable.</output>
      </p>
    );
  return (
    <>
      {view.status !== "ready" && (
        <p>
          <output>
            {view.status === "resnapshot"
              ? "Refreshing board. Edits remain unavailable."
              : "Waiting for a current board connection."}
          </output>
        </p>
      )}
      {view.snapshot && (
        <TeamsCanvas
          onCursor={onCursor}
          remoteCursors={remoteCursors}
          snapshot={view.snapshot}
          cameraKey={cameraKey}
          camera={boardShell ? camera : undefined}
          layouts={layouts}
          onMove={onMove}
          pendingMove={pendingMove}
          pendingGeometry={pendingGeometry}
          history={history}
          boardShell={boardShell}
          onAddSticky={onAddSticky}
          onStickyColour={onStickyColour}
          boardDraft={boardDraft}
          inviteOpen={inviteOpen}
          onOpenObjects={onOpenObjects}
          onEdit={onEdit}
          onResize={onResize}
          fitResize={fitResize}
          geometryDraftBoxes={geometryDraftBoxes}
          onGroupEdit={onGroupEdit}
          onAddText={onAddText}
          onConnector={onConnector}
          saveControls={saveControls}
          phoneActions={phoneActions}
        />
      )}
    </>
  );
}
