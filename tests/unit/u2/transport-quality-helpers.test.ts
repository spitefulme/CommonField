import { expect, it } from "vitest";
import {
  compareTransportUtf16,
  transportCommandFields,
  transportOperationLabel,
  transportFindById,
  transportIncludesId,
  transportFirstHeadMatches,
  transportAnyHeadMatches,
  transportLocalHeads,
  transportMissingEndpointHeads,
} from "../../../src/web/transport-quality-helpers.js";
import type { MoveCommand } from "../../../src/web/teams-transport.js";

const transportHead = {
  id: "target",
  field: "position",
  revision: "2",
  head: "observed",
};

it("transport comparator preserves default UTF-16 order including punctuation, case and surrogate code units", () => {
  const values = [
    "z",
    "Z",
    "a",
    "A",
    "é",
    "e",
    "\ud83d\ude00",
    "\uffff",
    "\ud800",
    "10",
    "2",
    "",
    "_",
    "a",
  ];
  const expected = [...values].sort();
  expect([...values].sort(compareTransportUtf16)).toEqual(expected);
  expect(compareTransportUtf16("same", "same")).toBe(0);
});

it("transport head helpers preserve first-target versus any-target semantics and input order", () => {
  const wrong = { ...transportHead, head: "different" };
  const targets = [
    { id: "target", fields: [wrong] },
    { id: "target", fields: [transportHead] },
  ];
  expect(transportFindById(targets, "target")).toBe(targets[0]);
  expect(transportFindById(targets, "absent")).toBeUndefined();
  expect(transportIncludesId(targets, "target")).toBe(true);
  expect(transportIncludesId(targets, "absent")).toBe(false);
  expect(transportFirstHeadMatches(targets, transportHead)).toBe(false);
  expect(transportAnyHeadMatches(targets, transportHead)).toBe(true);
  expect(transportFirstHeadMatches([], transportHead)).toBeUndefined();
  expect(transportAnyHeadMatches([{ id: "target" }], transportHead)).toBe(
    false,
  );
  const foreign = { ...transportHead, id: "foreign" };
  const size = { ...transportHead, field: "size" };
  const target = { id: "target", fields: [size, foreign, transportHead] };
  expect(transportLocalHeads(target.id, target.fields, false, ["position"])).toEqual([
    transportHead,
  ]);
  expect(transportLocalHeads(target.id, target.fields, true, [])).toEqual([size, transportHead]);
  expect(transportLocalHeads("target", undefined, true, [])).toEqual([]);
  expect(
    transportMissingEndpointHeads(
      target,
      "target",
      ["position", "size"],
      [transportHead],
    ),
  ).toEqual([size]);
});

const transportActions: MoveCommand["action"][] = [
  { kind: "delete", ids: [] },
  { kind: "duplicate", ids: [], newIds: [] },
  {
    kind: "create-object",
    kindOfObject: "text",
    id: "target",
    text: "text",
    position: { x: 0, y: 0 },
    width: 240,
  },
  {
    kind: "create-sticky",
    id: "target",
    text: "note",
    position: { x: 0, y: 0 },
    colour: "yellow",
  },
  { kind: "set-sticky-colour", id: "target", colour: "blue" },
  { kind: "reorder-connector", id: "target", zOrderKey: "1" },
  {
    kind: "edit-connector",
    id: "target",
    change: { field: "appearance", width: 3 },
  },
  {
    kind: "edit-connector",
    id: "target",
    change: { field: "route", route: "elbow", bends: [] },
  },
  {
    kind: "edit-connector",
    id: "target",
    change: {
      field: "endpoints",
      start: { kind: "free", point: { x: 0, y: 0 } },
      end: { kind: "free", point: { x: 1, y: 1 } },
    },
  },
  { kind: "replace-text", id: "target", text: "edited" },
];

it("transport field and label dispatch retain action priority and history array identity", () => {
  const expectedLabels = [
    "Delete",
    "Duplicate",
    "Create text",
    "Create sticky",
    "Change colour",
    "Connector",
    "Connector",
    "Connector",
    "Connector",
    "Move",
  ];
  expect(
    transportActions.map((action) =>
      transportOperationLabel(action, false, undefined, false),
    ),
  ).toEqual(expectedLabels);
  const expectedFields = [
    ["position"],
    ["position"],
    [],
    [],
    ["colour"],
    ["zOrderKey"],
    ["width"],
    ["route", "bends"],
    ["endpoints"],
    ["position"],
  ];
  expect(
    transportActions.map((action) =>
      transportCommandFields(
        action,
        false,
        undefined,
        false,
        action.kind === "create-object" || action.kind === "create-sticky",
      ),
    ),
  ).toEqual(expectedFields);
  const action = transportActions[0]!;
  const history = ["text", "size"];
  expect(transportCommandFields(action, false, history, true, false)).toBe(
    history,
  );
  expect(transportCommandFields(action, true, history, true, false)).toEqual([
    "text",
  ]);
  expect(transportCommandFields(action, false, undefined, true, false)).toEqual(
    ["position", "size"],
  );
  expect(transportOperationLabel(action, true, "Undo", true)).toBe("Edit");
  expect(transportOperationLabel(action, false, "Redo", true)).toBe("Redo");
  expect(
    transportOperationLabel(transportActions.at(-1)!, false, undefined, true),
  ).toBe("Resize");
});
