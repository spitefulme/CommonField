import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { immutableProbe } from "./other15-source-probes.js";
import { beforeAll, expect, test } from "vitest";

// Execute the actual AST-delimited owners, not reimplementations. The same
// assertions run on 108dafe before editing and on its source-only successor.
function extractOwner(source: ts.SourceFile, name: string) {
  let found: ts.Node | undefined;
  function visit(node: ts.Node) {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name?.getText(source) === name) found = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!found) throw new Error(`Missing actual owner ${name}`);
  return ts.isVariableDeclaration(found) ? `const ${found.getText(source)};` : found.getText(source);
}
function owner(file: string, name: string) {
  const path = `src/web/${file}`;
  return immutableProbe(path, `official-web:owner:${name}`, ts.ScriptKind.TSX,
    source => extractOwner(source, name), () => readFileSync(path));
}
function prepareFixture(file: string, names: string[]) {
  const path = `src/web/${file}`;
  return immutableProbe(path, `official-web:group:${JSON.stringify(names)}`, ts.ScriptKind.TSX,
    source => new vm.Script(ts.transpileModule(names.map(name => extractOwner(source, name)).join("\n"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText), () => readFileSync(path));
}
beforeAll(() => {
  prepareFixture("teams-transport.tsx", ["geometryFor"]);
  const legacy = readFileSync("src/web/teams-canvas.tsx", "utf8").includes("const publishSegmentProjection =");
  prepareFixture("teams-canvas.tsx", legacy ? ["publishSegmentProjection"] : ["previewSegmentProjection", "commitSegmentProjection"]);
  prepareFixture("teams-canvas.tsx", ["finishTouchCamera"]);
  prepareFixture("teams-board-menu.tsx", ["verticalMenuTarget", "menuNavigationTarget"]);
});
function fixture(file: string, names: string[], bindings: Record<string, unknown>) {
  const context = vm.createContext(bindings);
  prepareFixture(file, names).runInContext(context);
  return { context, run: (expression: string) => vm.runInContext(expression, context) };
}

test("geometry absence is independent of undefined revision operands and guards preserve reads", () => {
  const reads: string[] = [];
  const operation = { command: { expectedBoardRevision: undefined, action: { kind: "move" }, preconditions: [] }, draftBoxes: [{ id: "one" }] };
  const f = fixture("teams-transport.tsx", ["geometryFor"], { boardShell: true, operation,
    transportFirstHeadMatches: () => true });
  expect(f.run("geometryFor(operation, undefined)")).toBeUndefined();
  expect(f.run("geometryFor(undefined, undefined)")).toBeUndefined();
  const snapshot = { board: { get lifecycleRevision() { reads.push("revision"); return undefined; } }, objects: [], connectors: [] };
  f.context.snapshot = snapshot;
  expect(f.run("geometryFor(operation, snapshot)")).toEqual({ boxes: operation.draftBoxes, connector: undefined });
  expect(reads).toEqual(["revision"]);
  f.context.operation = { ...operation, cursor: "4" };
  f.context.snapshot = { ...snapshot, eventCursor: "4" };
  expect(f.run("geometryFor(operation, snapshot)")).toBeUndefined();
  f.context.snapshot = { ...snapshot, eventCursor: "3" };
  expect(f.run("geometryFor(operation, snapshot)")).toEqual({ boxes: operation.draftBoxes, connector: undefined });
});

test("segment preview and commit keep exact notice, projection and update effect order", () => {
  const source = readFileSync("src/web/teams-canvas.tsx", "utf8");
  const legacy = source.includes("const publishSegmentProjection =");
  for (const commit of [false, true]) for (const points of [undefined, [{ x: 1, y: 2 }]]) for (const bends of [undefined, []]) for (const movement of [{ x: 0, y: 0 }, { x: 2, y: 0 }]) {
    const effects: unknown[] = [];
    const names = legacy ? ["publishSegmentProjection"] : ["previewSegmentProjection", "commitSegmentProjection"];
    const f = fixture("teams-canvas.tsx", names, { points, bends, movement, snapshot: "cut",
      updateConnector: (value: unknown) => effects.push(["update", value]),
      setHandleNotice: (value: unknown) => effects.push(["notice", value]),
      setConnectorPreview: (value: unknown) => effects.push(["preview", value]),
    });
    const name = legacy ? "publishSegmentProjection" : commit ? "commitSegmentProjection" : "previewSegmentProjection";
    expect(f.run(`${name}("id", points, bends, movement, ${commit})`)).toBeUndefined();
    const expected = commit
      ? points && bends ? [["update", { field: "route", route: "elbow", bends }]] : bends ? [["notice", "Move or retarget one note"]] : []
      : [["notice", !points && (movement.x || movement.y) ? "Move or retarget one note" : ""], ["preview", points ? { snapshot: "cut", id: "id", points } : undefined]];
    expect(effects).toEqual(expected);
  }
});

test("touch camera finalization preserves zero, one and multiple pointer state and effects", () => {
  for (const count of [0, 1, 2]) {
    const effects: string[] = [];
    const points = new Map(Array.from({ length: count }, (_, index) => [index, { x: index, y: index }]));
    const current = { points, mode: "pinch", camera: { x: 2, y: 3 }, origin: undefined, base: undefined, span: undefined };
    const canvasTouch = { current: current as typeof current | undefined };
    const suppressTouchClick = { current: false };
    const f = fixture("teams-canvas.tsx", ["finishTouchCamera"], { current, canvasTouch, suppressTouchClick,
      event: { stopPropagation: () => effects.push("stop") }, spanFor: () => { effects.push("span"); return 17; } });
    expect(f.run("finishTouchCamera(event, current)")).toBeUndefined();
    expect(suppressTouchClick.current).toBe(true);
    expect(canvasTouch.current).toBe(count ? current : undefined);
    expect(current.mode).toBe(count === 1 ? "pan" : "pinch");
    expect(current.base).toBe(count ? current.camera : undefined);
    expect(current.origin).toBe(count === 1 ? points.get(0) : undefined);
    expect(current.span).toBe(count > 1 ? 17 : undefined);
    expect(effects).toEqual(count > 1 ? ["stop", "span"] : ["stop"]);
  }
});

test("menu target navigation keeps boundary, row and unhandled undefined contracts", () => {
  const all = [{ textContent: "Alpha" }, { textContent: "Beta" }, { textContent: "Gamma" }];
  const source = owner("teams-board-menu.tsx", "menuNavigationTarget");
  const bundled = source.includes("{ section, sections, sheet }");
  const f = fixture("teams-board-menu.tsx", ["verticalMenuTarget", "menuNavigationTarget"], { all });
  for (const [key, index] of [["Home", 0], ["End", 2], ["ArrowLeft", 2], ["ArrowRight", 1], ["b", 1], ["?", -1]] as const) {
    f.context.event = { key, ctrlKey: false, altKey: false, metaKey: false };
    const flags = bundled ? "{ section: false, sections: true, sheet: false }" : "false, true, false";
    expect(f.run(`menuNavigationTarget(event, all, all, 0, 0, ${flags})`)).toBe(index < 0 ? undefined : all[index]);
  }
});
