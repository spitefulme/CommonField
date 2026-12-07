type Tip = "none" | "open-arrow" | "filled-triangle" | "circle";
export type ConnectorAppearance = Readonly<{
  width: 1.5 | 3 | 6;
  style: "solid" | "dashed" | "dotted";
  startTip: Tip;
  endTip: Tip;
  lineJumps: boolean;
}>;

const fieldOrder = ["width", "style", "startTip", "endTip", "lineJumps"] as const;
type Field = typeof fieldOrder[number];
type Value = ConnectorAppearance[Field];
type FieldHead = Readonly<{ head: string; revision: bigint }>;
type AppearanceWrite = { field: Field; before: Value; after: Value; expected: FieldHead };

function validValue(field: Field, value: unknown): value is Value {
  switch (field) {
    case "width": return value === 1.5 || value === 3 || value === 6;
    case "style": return value === "solid" || value === "dashed" || value === "dotted";
    case "startTip":
    case "endTip": return value === "none" || value === "open-arrow" || value === "filled-triangle" || value === "circle";
    case "lineJumps": return typeof value === "boolean";
  }
}

// The ordered field plan is suitable for validating locked heads and
// building an operation binding without serializing omitted UI controls.
export function planConnectorAppearance(
  current: ConnectorAppearance, changes: object,
  expected: Readonly<Record<string, FieldHead>>,
): { fields: AppearanceWrite[] } | null {
  const supplied = Object.keys(changes);
  const fields = fieldOrder.filter((field) => Object.hasOwn(changes, field));
  if (fields.length === 0 || supplied.length !== fields.length ||
      Object.keys(expected).length !== fields.length) return null;
  const writes: AppearanceWrite[] = [];
  for (const field of fields) {
    const value: unknown = (changes as Record<string, unknown>)[field];
    const head = expected[field];
    if (!validValue(field, value) || !Object.hasOwn(expected, field) ||
        !head || !head.head || typeof head.revision !== "bigint" || head.revision < 1n)
      return null;
    writes.push({ field, before: current[field], after: value, expected: { ...head } });
  }
  return { fields: writes };
}
