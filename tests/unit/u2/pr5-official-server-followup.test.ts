import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import { immutableProbe } from "./other15-source-probes.js";
import { beforeAll, expect, it } from "vitest";
import { board, fixture, link, expectCommitted } from "./pr5-command-fixture.js";

it("journals a connector route edit with omitted endpoint patch and no history dependencies", async () => {
  const f = fixture();
  const start = { kind: "free", point: { x: 24, y: 48 } };
  const end = { kind: "free", point: { x: 424, y: 248 } };
  f.seed(link, "connector", { start, end, route: "straight", bends: [], zOrderKey: "3",
    width: 1.5, style: "solid", startTip: "none", endTip: "open-arrow", lineJumps: false });
  const query = f.query.getMockImplementation()!;
  f.query.mockImplementation(async (sql, values = []) => {
    if (!sql.startsWith("UPDATE public.canvas_connectors SET appearance=appearance || $1::jsonb,route="))
      return query(sql, values);
    expect(values).toEqual([{}, "straight", "[]", "free", null, null, 24, 48,
      "free", null, null, 424, 248, board, link]);
    Object.assign(f.objects.get(link)!, { route: values[1], bends: JSON.parse(String(values[2])), version: "2" });
    return { rows: [{}], rowCount: 1 };
  });
  expectCommitted(f, await f.run(f.command({ kind: "edit-connector", id: link,
    change: { field: "route", route: "straight", bends: [] } },
    f.conditions(link, ["route", "bends", "endpoints"]))), [link]);
  expect(f.events[0]!.upserts[0]).toMatchObject({ id: link, route: "straight", bends: [], version: "2" });
});

// Exercise the actual nested predicate without replacing it with a test replica.
function prepareDeliveryPredicate() {
  const path = "src/server/app.ts";
  return immutableProbe(path, "official-server:delivery-predicate", ts.ScriptKind.TS, ast => {
    let predicate = "";
    function findPredicate(node: ts.Node) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === "deliveryAttemptChanged") {
        predicate = node.getText(ast);
      }
      ts.forEachChild(node, findPredicate);
    }
    findPredicate(ast);
    if (!predicate) throw new Error("Missing actual deliveryAttemptChanged owner");
    return new Script(ts.transpileModule(`${predicate}\ndeliveryAttemptChanged;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }, () => readFileSync(path));
}
beforeAll(() => { prepareDeliveryPredicate(); });
function changed(current: object, delivery: object, reference: object | undefined) {
  const predicate = prepareDeliveryPredicate().runInNewContext() as (current: object, delivery: object, reference: object | undefined) => boolean;
  return predicate(current, delivery, reference);
}

it.each([
  ["uncertain", "uncertain", undefined, undefined, undefined, true],
  ["uncertain", "uncertain", undefined, undefined, {}, false],
  ["uncertain", "uncertain", "attempt", 2, { id: "attempt", generation: 2 }, false],
  ["uncertain", "uncertain", "attempt", 2, { id: "old", generation: 2 }, true],
  ["uncertain", "uncertain", "attempt", 2, { id: "attempt", generation: 1 }, true],
  ["sent", "sent", undefined, undefined, undefined, false],
  ["sent", "sent", undefined, undefined, {}, true],
  ["sent", "uncertain", undefined, undefined, undefined, true],
])("preserves delivery predicate row %# including absent reference and undefined operands", (status, reviewedStatus, id, generation, reference, expected) => {
  expect(changed({ delivery_status: status, current_delivery_attempt_id: id, current_attempt_generation: generation },
    { delivery_status: reviewedStatus }, reference as object | undefined)).toBe(expected);
});

it("preserves short-circuit getter ordering and does not inspect generation after mismatched id", () => {
  const reads: string[] = [];
  const current = {
    get delivery_status() { reads.push("status"); return "uncertain"; },
    get current_delivery_attempt_id() { reads.push("current-id"); return "attempt"; },
    get current_attempt_generation() { reads.push("current-generation"); return 2; },
  };
  const reference = {
    get id() { reads.push("reference-id"); return "old"; },
    get generation() { reads.push("reference-generation"); return 1; },
  };
  expect(changed(current, { delivery_status: "uncertain" }, reference)).toBe(true);
  expect(reads).toEqual(["status", "status", "reference-id", "current-id"]);
  reads.length = 0;
  expect(changed(current, { delivery_status: "uncertain" }, undefined)).toBe(true);
  expect(reads).toEqual(["status", "status"]);
});
