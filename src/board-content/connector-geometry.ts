import { translateSelection, type SelectionRectangle } from "./selection-geometry.js";

type Point = Readonly<{ x: number; y: number }>;
type Attached = Readonly<{ kind: "attached"; objectId: string; anchor: Point }>;
type Endpoint = Attached | Readonly<{ kind: "free"; point: Point }>;
export type ConnectorObject = SelectionRectangle & Readonly<{
  boardId: string; kind: "sticky" | "text"; status: "live" | "deleted";
}>;
export type ConnectorGeometry = Readonly<{
  id: string; boardId: string; start: Endpoint; end: Endpoint;
}>;
type Projection = { start: Point; end: Point };
type AttachmentCommand = { kind: "create" } |
  { kind: "reattach"; side: "start" | "end"; endpoint: Endpoint };

const limit = 1_000_000;
const boundedPoint = ({ x, y }: Point) => Math.abs(x) <= limit && Math.abs(y) <= limit;
const gridPoint = (point: Point) =>
  boundedPoint(point) && Number.isInteger(point.x * 4) && Number.isInteger(point.y * 4);
const fraction = (value: number) => value >= 0 && value <= 1;

export function automaticElbowPath({ start, end }: Projection): Point[] {
  return start.x !== end.x && start.y !== end.y ? [start, { x: end.x, y: start.y }, end] : [start, end];
}

const quarter = (value: number) => Math.round(value * 4) / 4;

// Pointer placement stores an offset as a fraction of the object size. Recover
// the exact grid offset after a division/multiplication round trip while
// retaining legitimately fractional anchors and strict stored-bend validation.
function attachmentOffset(size: number, fraction: number): number {
  const offset = size * fraction;
  const gridOffset = quarter(offset);
  return Math.abs(offset - gridOffset) <= 2 * Number.EPSILON * offset ? gridOffset : offset;
}

type Axis = "x" | "y";
function segmentAxis(a: Point, b: Point): Axis | undefined {
  if (a.y === b.y) return "x";
  return a.x === b.x ? "y" : undefined;
}

function cornerDogleg(corner: Point, first: Point, last: Point, index: number, along: Axis, across: Axis, middle: number): Point[] | null {
    const peer = index === 0 ? last : first;
    const offset = quarter(corner[across] + Math.sign(peer[across] - corner[across]) *
      Math.min(32, Math.abs(peer[across] - corner[across]) / 2));
    if (offset === corner[across] || offset === peer[across]) return null;
    const detour = [{ ...corner, [along]: middle }, { ...corner, [along]: middle, [across]: offset },
      { ...corner, [across]: offset }];
    if (index !== 0) detour.reverse();
    return detour;
}

function straightDogleg(a: Point, b: Point, along: Axis, across: Axis): Point[] | null {
    const lead = quarter(a[along] + (b[along] - a[along]) / 3);
    const trail = quarter(b[along] - (b[along] - a[along]) / 3);
    if (lead === a[along] || trail === b[along] || lead === trail) return null;
    const offset = quarter(a[across] + (a[across] + 32 <= limit ? 32 : -32));
    return [{ ...a, [along]: lead }, { ...a, [along]: lead, [across]: offset },
      { ...a, [along]: trail, [across]: offset }, { ...a, [along]: trail }];
}

// Materialize an auto route into an editable dogleg. The 32-unit detour is
// local interaction policy, shortened when space or the remaining leg is small.
export function addAutoElbowDogleg(points: readonly Point[], index: number): Point[] | null {
  if ((points.length !== 2 && points.length !== 3) || index < 0 || index >= points.length - 1) return null;
  const first = points[0]!, last = points.at(-1)!;
  const a = points[index]!, b = points[index + 1]!;
  const along = segmentAxis(a, b);
  if (!along || a[along] === b[along]) return null;
  const across = along === "x" ? "y" : "x";
  const middle = quarter((a[along] + b[along]) / 2);
  if (middle === a[along] || middle === b[along]) return null;
  const corner = points.length === 3 ? points[1]! : undefined;
  const bends = corner ? cornerDogleg(corner, first, last, index, along, across, middle)
    : straightDogleg(a, b, along, across);
  if (!bends) return null;
  return bends.every(gridPoint) && [first, ...bends, last].every((point, i, all) => i === 0 ||
    (point.x === all[i - 1]!.x) !== (point.y === all[i - 1]!.y)) ? bends : null;
}

function projectEndpoint(endpoint: Endpoint, boardId: string, objects: ReadonlyMap<string, ConnectorObject>): Point | null {
  if (endpoint.kind === "free") return gridPoint(endpoint.point) ? { ...endpoint.point } : null;
  const target = objects.get(endpoint.objectId);
  if (target?.id !== endpoint.objectId || target.boardId !== boardId || target.status !== "live" ||
      (target.kind !== "sticky" && target.kind !== "text") ||
      !gridPoint(target) || !Number.isInteger(target.width * 4) || !Number.isInteger(target.height * 4) ||
      target.width <= 0 || target.height <= 0 ||
      !fraction(endpoint.anchor.x) || !fraction(endpoint.anchor.y)) return null;
  const point = {
    x: target.x + attachmentOffset(target.width, endpoint.anchor.x),
    y: target.y + attachmentOffset(target.height, endpoint.anchor.y),
  };
  return boundedPoint(point) ? point : null;
}

export function projectConnector(connector: ConnectorGeometry, objects: ReadonlyMap<string, ConnectorObject>): Projection | null {
  const { start, end, boardId } = connector;
  if (start.kind === "attached" && end.kind === "attached" && start.objectId === end.objectId)
    return null;
  const first = projectEndpoint(start, boardId, objects);
  const last = projectEndpoint(end, boardId, objects);
  return first && last ? { start: first, end: last } : null;
}

export function planConnectorAttachment(
  connector: ConnectorGeometry, command: AttachmentCommand, objects: ReadonlyMap<string, ConnectorObject>,
): ConnectorGeometry | null {
  const intended = command.kind === "create" ? [connector.start, connector.end] : [command.endpoint];
  if (intended.some((endpoint) => endpoint.kind !== "attached" ||
      objects.get(endpoint.objectId)?.admission === "legacy-projected"))
    return null;
  const next = command.kind === "create" ? connector : { ...connector, [command.side]: command.endpoint };
  return projectConnector(next, objects) ? next : null;
}

// A shared move is accepted only when every affected connector can be
// projected from the resulting geometry. Unrelated links are not touched.
export function projectSelectionMove(
  objects: ReadonlyMap<string, ConnectorObject>, connectors: readonly ConnectorGeometry[],
  selectedIds: readonly string[], delta: Point,
): { objects: ConnectorObject[]; connectors: Array<Projection & { id: string }> } | null {
  const selected: ConnectorObject[] = [];
  for (const id of selectedIds) {
    const object = objects.get(id);
    if (object?.id !== id || object.status !== "live" ||
        (selected.length > 0 && selected[0]!.boardId !== object.boardId)) return null;
    selected.push(object);
  }
  const rectangles = translateSelection(selected, delta);
  if (!rectangles) return null;
  const moved = rectangles.map((item, index) => ({ ...selected[index]!, ...item }));
  const changed = new Set(selectedIds);
  const combined = new Map(objects);
  for (const object of moved) combined.set(object.id, object);
  const projected: Array<Projection & { id: string }> = [];
  for (const connector of connectors) {
    if (![connector.start, connector.end].some((end) => end.kind === "attached" && changed.has(end.objectId)))
      continue;
    const result = projectConnector(connector, combined);
    if (!result) return null;
    projected.push({ id: connector.id, ...result });
  }
  return { objects: moved, connectors: projected };
}

export function straightConnectorPath(projection: Projection, bends: readonly Point[]): Point[] | null {
  if (bends.length > 8 || !bends.every(gridPoint) ||
      !boundedPoint(projection.start) || !boundedPoint(projection.end)) return null;
  return [projection.start, ...bends, projection.end].map((point) => ({ ...point }));
}

// Partial preserves both omission and an explicitly undefined value under
// exactOptionalPropertyTypes; these are accepted by existing DTO callers.
export type ConnectorSceneOrder = Partial<{ sceneRank: string | undefined }>;
type Order = Readonly<{ id: string; zOrderKey: string } & ConnectorSceneOrder>;
const canonicalDecimal = /^(0|[1-9]\d*)$/;
function compareOrdinal(left: string, right: string) {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

export function compareConnectorOrder(left: Order, right: Order): number | null {
  const a = left.sceneRank ?? "0", b = right.sceneRank ?? "0";
  if (![a, b, left.zOrderKey, right.zOrderKey].every((value) => canonicalDecimal.test(value))) return null;
  const compareDecimal = (x: string, y: string) => Math.sign(x.length - y.length) || compareOrdinal(x, y);
  return compareDecimal(a, b) || (a === "0" ? compareDecimal(left.zOrderKey, right.zOrderKey) : 0) ||
    compareOrdinal(left.id, right.id);
}

// The segment index names the start of an interior segment in the complete
// path, including its attached endpoints. Only its perpendicular axis moves.
export function connectorTerminalClearance(width: number) {
  return Math.max(8, 4 * width) + width + 8;
}

function moveSingleSegment(a: Point, b: Point, vertical: boolean, fixed: Axis, nextFixed: number, terminalStub: number): Point[] | null {
      const along = vertical ? "y" : "x";
      const length = Math.abs(b[along] - a[along]);
      if (length < 2 * terminalStub + .25) return null;
      const direction = Math.sign(b[along] - a[along]);
      const first = { ...a, [along]: a[along] + direction * Math.max(terminalStub, quarter(length / 4)) };
      const last = { ...b, [along]: b[along] - direction * Math.max(terminalStub, quarter(length / 4)) };
      const bends = [first, { ...first, [fixed]: nextFixed }, { ...last, [fixed]: nextFixed }, last];
      return first[along] !== a[along] && last[along] !== b[along] &&
        first[along] !== last[along] && bends.every(gridPoint) ? bends : null;
}

function moveTerminalSegment(points: readonly Point[], index: number, a: Point, b: Point, fixed: Axis, nextFixed: number, terminalStub: number): Point[] | null {
    const first = index === 0;
    const along = fixed === "x" ? "y" : "x";
    const terminalAtMin = first === (a[along] < b[along]);
    const min = Math.min(a[along], b[along]) + (terminalAtMin ? terminalStub : .25);
    const max = Math.max(a[along], b[along]) - (terminalAtMin ? .25 : terminalStub);
    if (points.length > 8 || min > max) return null;
    const split = { ...a, [along]: Math.max(min, Math.min(max, quarter((a[along] + b[along]) / 2))) };
    const shifted = { ...split, [fixed]: nextFixed };
    const bends = first
      ? [split, shifted, { ...b, [fixed]: nextFixed }, ...points.slice(2, -1)]
      : [...points.slice(1, index), { ...a, [fixed]: nextFixed }, shifted, split];
    return bends.length <= 8 && bends.every(gridPoint) ? bends : null;
}

export function moveElbowSegment(points: readonly Point[], index: number, delta: Point, terminalStub = .25): Point[] | null {
  if (!Number.isInteger(index) || index < 0 || index + 1 >= points.length ||
      !Number.isInteger(delta.x * 4) || !Number.isInteger(delta.y * 4)) return null;
  const a = points[index]!, b = points[index + 1]!;
  const vertical = a.x === b.x;
  if (vertical ? a.y === b.y || !delta.x || delta.y : a.y !== b.y || !delta.y || delta.x) return null;
  const fixed = vertical ? "x" : "y";
  const nextFixed = a[fixed] + delta[fixed];
  if (index === 0 || index === points.length - 2) {
    if (points.length === 2) return moveSingleSegment(a, b, vertical, fixed, nextFixed, terminalStub);
    return moveTerminalSegment(points, index, a, b, fixed, nextFixed, terminalStub);
  }
  const next = points.map((point, i) => i === index || i === index + 1 ? { ...point, [fixed]: nextFixed } : point);
  if (next.some((point, i) => !boundedPoint(point) || (i > 0 &&
      point.x !== next[i - 1]!.x && point.y !== next[i - 1]!.y))) return null;
  const bends = simplifyAutoPath(next).slice(1, -1);
  return bends.length <= 8 && bends.every(gridPoint) ? bends : null;
}

// Renderer and command admission must agree on the complete path. In
// particular, an authored elbow must remain orthogonal after endpoint motion.
export type RoutedConnector = ConnectorGeometry & { route: string; bends: readonly Point[] } & Partial<{ width: number | undefined }>;

function followedCorner(side: "start" | "end", endpoint: Point, bend: Point): Point | undefined {
  if (endpoint.x === bend.x || endpoint.y === bend.y) return undefined;
  return side === "start" ? { x: bend.x, y: endpoint.y } : { x: endpoint.x, y: bend.y };
}

type Port = { point: Point; stub: Point };

function endpointPorts(object: ConnectorObject, anchor: Point, peer: Point, clearance: number): Port[] {
  const x = quarter(object.x + attachmentOffset(object.width, anchor.x));
  const y = quarter(object.y + attachmentOffset(object.height, anchor.y));
  const right = object.x + object.width, bottom = object.y + object.height;
  const candidates = [
    { point: { x: right, y }, dx: 1, dy: 0, anchored: anchor.x === 1 },
    { point: { x, y: bottom }, dx: 0, dy: 1, anchored: anchor.y === 1 },
    { point: { x: object.x, y }, dx: -1, dy: 0, anchored: anchor.x === 0 },
    { point: { x, y: object.y }, dx: 0, dy: -1, anchored: anchor.y === 0 },
  ];
  const distance = ({ point }: { point: Point }) => Math.hypot(point.x - peer.x, point.y - peer.y);
  candidates.sort((a, b) => Number(b.anchored) - Number(a.anchored) || distance(a) - distance(b));
  return candidates.flatMap(({ point, dx, dy }) => {
      const stub = { x: point.x + dx * clearance, y: point.y + dy * clearance };
      return boundedPoint(stub) ? [{ point, stub }] : [];
    });
}

function crossesInterior(a: Point, b: Point, box: ConnectorObject) {
  // Intersect the segment with the open rectangle. Boundary-only contact is legal.
  const span = (from: number, to: number, lower: number, upper: number): [number, number] | undefined => {
    if (from === to) return from > lower && from < upper ? [0, 1] : undefined;
    const first = (lower - from) / (to - from), second = (upper - from) / (to - from);
    return [Math.min(first, second), Math.max(first, second)];
  };
  const x = span(a.x, b.x, box.x, box.x + box.width);
  const y = span(a.y, b.y, box.y, box.y + box.height);
  return Boolean(x && y && Math.max(0, x[0], y[0]) < Math.min(1, x[1], y[1]));
}

function simplifyAutoPath(points: readonly Point[]) {
  const result: Point[] = [];
  for (const point of points) {
    const previous = result.at(-1), before = result.at(-2);
    if (previous?.x === point.x && previous.y === point.y) continue;
    if (before && previous && (
      before.x === previous.x && previous.x === point.x && (previous.y - before.y) * (point.y - previous.y) > 0 ||
      before.y === previous.y && previous.y === point.y && (previous.x - before.x) * (point.x - previous.x) > 0
    )) result.pop();
    result.push(point);
  }
  return result;
}

function leavesThroughStub(point: Point, port: Port, next: Point, clearance: number) {
  return (port.stub.x === point.x && next.x === point.x &&
        (next.y - point.y) * Math.sign(port.stub.y - point.y) >= clearance) ||
      (port.stub.y === point.y && next.y === point.y &&
        (next.x - point.x) * Math.sign(port.stub.x - point.x) >= clearance);
}

type RouteValidator = (path: readonly Point[], a: Port, b: Port) => boolean;

function firstPortRoute(from: readonly Port[], to: readonly Port[], derive: (a: Port, b: Port) => Point[] | null): Point[] | null {
  for (const a of from) for (const b of to) {
    const path = derive(a, b);
    if (path) return path;
  }
  return null;
}

function authoredBridge(a: Port, b: Port, bends: readonly Point[], valid: RouteValidator): Point[] | null {
  const first = bends[0]!, last = bends.at(-1)!;
  const firstCorners = [{ x: first.x, y: a.stub.y }, { x: a.stub.x, y: first.y }];
  const lastCorners = [{ x: last.x, y: b.stub.y }, { x: b.stub.x, y: last.y }];
  for (const prefix of firstCorners) for (const suffix of lastCorners) {
    const path = simplifyAutoPath([a.point, a.stub, prefix, ...bends, suffix, b.stub, b.point]);
    if (valid(path, a, b)) return path;
  }
  return null;
}

function automaticBridge(a: Port, b: Port, boxes: readonly ConnectorObject[], clearance: number, valid: RouteValidator): Point[] | null {
  const p = a.stub, q = b.stub;
  const middles = [[{ x: q.x, y: p.y }], [{ x: p.x, y: q.y }]];
  // Keep outside fallback lanes after both one-corner bridges, in source order.
  for (const x of [Math.min(...boxes.map((box) => box.x)) - clearance,
    Math.max(...boxes.map((box) => box.x + box.width)) + clearance])
    middles.push([{ x, y: p.y }, { x, y: q.y }]);
  for (const y of [Math.min(...boxes.map((box) => box.y)) - clearance,
    Math.max(...boxes.map((box) => box.y + box.height)) + clearance])
    middles.push([{ x: p.x, y }, { x: q.x, y }]);
  for (const middle of middles) {
    const path = simplifyAutoPath([a.point, p, ...middle, q, b.point]);
    if (valid(path, a, b)) return path;
  }
  return null;
}

function outwardRoute(
  start: Endpoint, end: Endpoint, objects: ReadonlyMap<string, ConnectorObject>,
  projected: Projection, width: number, bends: readonly Point[], route: "straight" | "elbow",
) {
  const clearance = connectorTerminalClearance(width);
  const source = start.kind === "attached" ? objects.get(start.objectId) : undefined;
  const target = end.kind === "attached" ? objects.get(end.objectId) : undefined;
  const boxes = [source, target].filter((box): box is ConnectorObject => box !== undefined);
  const from = start.kind === "attached" && source ? endpointPorts(source, start.anchor, projected.end, clearance)
    : [{ point: projected.start, stub: projected.start }];
  const to = end.kind === "attached" && target ? endpointPorts(target, end.anchor, projected.start, clearance)
    : [{ point: projected.end, stub: projected.end }];
  const direct = automaticElbowPath(projected);
  const valid = (path: readonly Point[], a: Port, b: Port) => {
    if (path.length < 2 || !path.every((point, i) => boundedPoint(point) &&
      (route === "straight" || !i || point.x === path[i - 1]!.x || point.y === path[i - 1]!.y))) return false;
    return (!source || leavesThroughStub(a.point, a, path[1]!, clearance)) &&
      (!target || leavesThroughStub(b.point, b, path.at(-2)!, clearance)) &&
      path.slice(1).every((point, i) => boxes.every((box) => !crossesInterior(path[i]!, point, box)));
  };
  if (route === "straight") {
    return firstPortRoute(from, to, (a, b) => {
      const direct = [a.point, ...bends, b.point];
      if (valid(direct, a, b)) return direct;
      const leads = [a.point, ...(source ? [a.stub] : []), ...bends, ...(target ? [b.stub] : []), b.point];
      return valid(leads, a, b) ? leads : null;
    });
  }
  if (bends.length) {
    const authored = firstPortRoute(from, to, (a, b) => {
      const path = [a.point, ...bends, b.point];
      return valid(path, a, b) ? path : null;
    });
    if (authored) return authored;
  }
  return firstPortRoute(from, to, (a, b) => {
    if (bends.length) return authoredBridge(a, b, bends, valid);
    if (a.point.x === projected.start.x && a.point.y === projected.start.y &&
        b.point.x === projected.end.x && b.point.y === projected.end.y && valid(direct, a, b)) return direct;
    return automaticBridge(a, b, boxes, clearance, valid);
  });
}

function contains(outer: ConnectorObject, inner: ConnectorObject) {
  return outer.x <= inner.x && outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height;
}

function attachedContainment(start: Endpoint, end: Endpoint, objects: ReadonlyMap<string, ConnectorObject>) {
  if (start.kind !== "attached" || end.kind !== "attached") return false;
  const firstObject = objects.get(start.objectId), lastObject = objects.get(end.objectId);
  return Boolean(firstObject && lastObject && (contains(firstObject, lastObject) || contains(lastObject, firstObject)));
}

function followRouteCorners(points: Point[], connector: RoutedConnector, projected: Projection) {
  const first = connector.start.kind === "attached" && followedCorner("start", projected.start, connector.bends[0]!);
  const last = connector.end.kind === "attached" && followedCorner("end", projected.end, connector.bends.at(-1)!);
  if (first) points.splice(1, 0, first);
  if (last) points.splice(-1, 0, last);
}

function projectedElbowPath(connector: RoutedConnector, projected: Projection, followAttachedEndpoints: boolean): Point[] | null {
  const points = connector.bends.length ? [projected.start, ...connector.bends, projected.end] : automaticElbowPath(projected);
  if (followAttachedEndpoints && connector.bends.length) {
    followRouteCorners(points, connector, projected);
  }
  return points.every((point, i) => boundedPoint(point) &&
    (i === 0 || point.x === points[i - 1]!.x || point.y === points[i - 1]!.y)) ? points : null;
}

function preferredOutwardRoute({ start, end }: Pick<ConnectorGeometry, "start" | "end">, objects: ReadonlyMap<string, ConnectorObject>, projected: Projection, width: number, route: "straight" | "elbow", bends: readonly Point[], requireOutward: boolean) {
  const derived = outwardRoute(start, end, objects, projected, width, bends, route);
  if (derived || requireOutward || (route === "elbow" && !bends.length)) return derived;
  return undefined;
}

export function projectConnectorRoute(
  connector: RoutedConnector, objects: ReadonlyMap<string, ConnectorObject>, followAttachedEndpoints = false,
  requireOutward = false,
) {
  const { start, end } = connector;
  let legacyContainment = false;
  if (attachedContainment(start, end, objects)) {
    legacyContainment = followAttachedEndpoints && !requireOutward && connector.bends.length > 0;
    if (!legacyContainment) return null;
  }
  const projected = projectConnector(connector, objects);
  if (!projected) return null;
  const { route, bends } = connector;
  if ((route !== "elbow" && route !== "straight") || bends.length > 8 || !bends.every(gridPoint)) return null;
  if (!legacyContainment && (start.kind === "attached" || end.kind === "attached")) {
    const derived = preferredOutwardRoute({ start, end }, objects, projected, connector.width ?? 3, route, bends, requireOutward);
    if (derived !== undefined) return derived;
  }
  if (route === "straight") return straightConnectorPath(projected, bends);
  return projectedElbowPath(connector, projected, followAttachedEndpoints);
}

// Repair only the active terminal leg, preserving the authored route beyond
// it. Free endpoints are useful for a preview; admission still requires an
// eligible existing object on release.
function insertTerminalCorner(bends: Point[], side: "start" | "end", corner: Point) {
  if (side === "start") bends.unshift(corner);
  else bends.push(corner);
}

export function projectConnectorEndDrag(
  connector: RoutedConnector, side: "start" | "end", endpoint: Endpoint, objects: ReadonlyMap<string, ConnectorObject>,
) {
  const next = { ...connector, [side]: endpoint };
  const strict = endpoint.kind === "attached";
  const direct = projectConnectorRoute(next, objects, false, strict);
  if (direct) return { points: direct, bends: undefined };
  if (connector.route !== "elbow" || !connector.bends.length || connector.bends.length >= 8) return null;
  const ends = projectConnector(next, objects);
  const previous = projectConnector(connector, objects);
  if (!ends || !previous) return null;
  const inactive = side === "start" ? "end" : "start";
  const bounds = { start: connector.bends[0]!, end: connector.bends.at(-1)! };
  const bends = [...connector.bends];
  const inactiveCorner = next[inactive].kind === "attached" && followedCorner(inactive, ends[inactive], bounds[inactive]);
  if (inactiveCorner) insertTerminalCorner(bends, inactive, inactiveCorner);
  const target = ends[side], neighbor = bounds[side];
  if (target.x !== neighbor.x && target.y !== neighbor.y) {
    const prior = followedCorner(side, previous[side], neighbor) ?? previous[side];
    const corner = prior.x === neighbor.x ? { x: neighbor.x, y: target.y } : { x: target.x, y: neighbor.y };
    insertTerminalCorner(bends, side, corner);
  }
  const points = projectConnectorRoute({ ...next, bends }, objects, false, strict);
  return points ? { points, bends } : null;
}

// Translation clamps against dimensions. A text object's height comes from
// the current text and width, including when only its position changes.
export function selectionGeometryInputGroups(kind: "sticky" | "text"): readonly string[] {
  return kind === "text" ? ["position", "size", "text"] : ["position", "size"];
}

export function connectorEndpointGeometryGroups(kind: "sticky" | "text"): readonly string[] {
  return kind === "text" ? ["position", "size", "text", "lifecycle"] : ["position", "size", "lifecycle"];
}
