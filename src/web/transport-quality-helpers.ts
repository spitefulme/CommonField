import type { MoveCommand, OperationLabel } from "./teams-transport.js";

type TransportHead = MoveCommand["preconditions"][number];

export function transportFindById<T extends { id: string }>(
  items: readonly T[],
  id: string,
) {
  return items.find((item) => item.id === id);
}

export function transportIncludesId(
  items: readonly { id: string }[],
  id: string,
) {
  return items.some((item) => item.id === id);
}

function transportHeadMatches(actual: TransportHead, expected: TransportHead) {
  return (
    actual.field === expected.field &&
    actual.revision === expected.revision &&
    actual.head === expected.head
  );
}

export function transportFirstHeadMatches(
  targets: readonly { id: string; fields: readonly TransportHead[] }[],
  expected: TransportHead,
) {
  return transportFindById(targets, expected.id)?.fields.some((actual) =>
    transportHeadMatches(actual, expected),
  );
}

export function transportAnyHeadMatches(
  targets: readonly { id: string; fields?: readonly TransportHead[] }[],
  expected: TransportHead,
) {
  return targets.some(
    (target) =>
      target.id === expected.id &&
      target.fields?.some((actual) => transportHeadMatches(actual, expected)),
  );
}

export function transportLocalHeads(
  targetId: string,
  targetFields: readonly TransportHead[] | undefined,
  groupEdit: boolean,
  fields: readonly string[],
) {
  return (targetFields ?? []).filter(
    (head) =>
      head.id === targetId && (groupEdit || fields.includes(head.field)),
  );
}

export function transportMissingEndpointHeads(
  target: { fields: readonly TransportHead[] },
  targetId: string,
  groups: readonly string[],
  preconditions: readonly TransportHead[],
) {
  return target.fields.filter(
    ({ field }) =>
      groups.includes(field) &&
      !preconditions.some(
        (head) => head.id === targetId && head.field === field,
      ),
  );
}

// Default Array.sort compares UTF-16 code units, not locale collation.
export function compareTransportUtf16(left: string, right: string) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function connectorFields(
  action: Extract<MoveCommand["action"], { kind: "edit-connector" }>,
) {
  const { change } = action;
  if (change.field === "appearance")
    return Object.keys(change).filter((field) => field !== "field");
  if (change.field === "route") return ["route", "bends"];
  if (change.bends === undefined) return ["endpoints"];
  return ["endpoints", "bends"];
}

export function transportCommandFields(
  action: MoveCommand["action"],
  local: boolean,
  historyFields: string[] | undefined,
  resizing: boolean,
  creation: boolean,
): string[] {
  if (creation) return [];
  if (action.kind === "set-sticky-colour") return ["colour"];
  if (action.kind === "reorder-connector") return ["zOrderKey"];
  if (action.kind === "edit-connector") return connectorFields(action);
  if (local) return ["text"];
  if (historyFields !== undefined) return historyFields;
  return resizing ? ["position", "size"] : ["position"];
}

export function transportOperationLabel(
  action: MoveCommand["action"],
  local: boolean,
  direction: "Undo" | "Redo" | undefined,
  resizing: boolean,
): OperationLabel {
  if (local) return "Edit";
  if (direction !== undefined) return direction;
  switch (action.kind) {
    case "duplicate":
      return "Duplicate";
    case "delete":
      return "Delete";
    case "create-object":
      return "Create text";
    case "create-sticky":
      return "Create sticky";
    case "set-sticky-colour":
      return "Change colour";
    case "edit-connector":
    case "create-connector":
    case "reorder-connector":
      return "Connector";
    default:
      return resizing ? "Resize" : "Move";
  }
}
