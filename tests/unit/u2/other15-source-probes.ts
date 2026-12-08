import { readFileSync } from "node:fs";
import ts from "typescript";

export function source(path: string) {
  if (process.env.OTHER15_PREIMAGE_ROOT) return readFileSync(`${process.env.OTHER15_PREIMAGE_ROOT}/${path}`, "utf8");
  return readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
}

export function probe(path: string, name: string, bindings: Record<string, unknown> = {}) {
  const text = source(path);
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) expression = node.getText(ast);
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name && node.initializer) expression = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!expression) throw new Error(`Missing real source function ${name}`);
  const compiled = ts.transpile(`const selected = ${expression};`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  return new Function(...Object.keys(bindings), `${compiled}; return selected;`)(...Object.values(bindings));
}

export function socketProbe(teams: boolean, bindings: Record<string, unknown>) {
  const path = "src/server/app.ts";
  const text = source(path);
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const candidates: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "socket.on" && node.arguments[0]?.getText(ast) === '"message"') {
      candidates.push(node.arguments[1]!.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const helper = text.includes("function socketMessageText") ? probe(path, "socketMessageText") : undefined;
  const compiled = ts.transpile(`const selected = ${candidates[teams ? 0 : 1]};`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  return new Function(...Object.keys(bindings), "socketMessageText", `${compiled}; return selected;`)(...Object.values(bindings), helper);
}

export function mobileUpdater(id: unknown, version: number) {
  const text = source("src/web/main.tsx");
  const ast = ts.createSourceFile("main.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "setMobileEditor" && node.arguments[0]?.getText(ast).includes("!current.pending") && node.arguments[0]?.getText(ast).includes("This sticky changed. You can copy or discard your draft.")) expression = node.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!expression) throw new Error("Missing real mobile updater");
  const compiled = ts.transpile(`const selected = ${expression};`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  return new Function("id", "version", `${compiled}; return selected;`)(id, version);
}
