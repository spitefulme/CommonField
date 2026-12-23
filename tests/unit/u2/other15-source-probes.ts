import { readFileSync } from "node:fs";
import ts from "typescript";

// Cache only immutable compiler inputs/results. Each use reads the exact source,
// including cache hits; a changed or unavailable source discards its revision.
type Revision = { bytes: Buffer; trees: Map<ts.ScriptKind, ts.SourceFile>; compiled: Map<string, unknown> };
const revisions = new Map<string, Revision>();

function readSource(path: string) {
  if (process.env.OTHER15_PREIMAGE_ROOT) return readFileSync(`${process.env.OTHER15_PREIMAGE_ROOT}/${path}`);
  return readFileSync(new URL(`../../../${path}`, import.meta.url));
}

function sourceRevision(path: string, read: () => Buffer = () => readSource(path)) {
  let bytes: Buffer;
  try {
    bytes = read();
  } catch (error) {
    revisions.delete(path);
    throw error;
  }
  let revision = revisions.get(path);
  if (!revision || !revision.bytes.equals(bytes)) {
    revision = { bytes, trees: new Map(), compiled: new Map() };
    revisions.set(path, revision);
  }
  return revision;
}

function compileRevision<T>(path: string, revision: Revision, selector: string,
  kind: ts.ScriptKind, compile: (ast: ts.SourceFile) => T): T {
  const key = `${kind}:${selector}`;
  if (revision.compiled.has(key)) return revision.compiled.get(key) as T;
  let ast = revision.trees.get(kind);
  if (!ast) {
    ast = ts.createSourceFile(path, revision.bytes.toString("utf8"), ts.ScriptTarget.Latest, true, kind);
    revision.trees.set(kind, ast);
  }
  const result = compile(ast);
  revision.compiled.set(key, result);
  return result;
}

export function immutableProbe<T>(path: string, selector: string, kind: ts.ScriptKind,
  compile: (ast: ts.SourceFile) => T, read?: () => Buffer): T {
  return compileRevision(path, sourceRevision(path, read), selector, kind, compile);
}

export function source(path: string) {
  return sourceRevision(path).bytes.toString("utf8");
}

function namedExpression(ast: ts.SourceFile, name: string) {
  let expression: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) expression = node.getText(ast);
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name && node.initializer) expression = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!expression) throw new Error(`Missing real source function ${name}`);
  return expression;
}

function expressionProbe(path: string, revision: Revision, selector: string,
  kind: ts.ScriptKind, extract: (ast: ts.SourceFile) => string) {
  return compileRevision(path, revision, selector, kind, ast =>
    ts.transpile(`const selected = ${extract(ast)};`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }));
}

export function probe(path: string, name: string, bindings: Record<string, unknown> = {}) {
  const compiled = expressionProbe(path, sourceRevision(path), `named:${name}`, ts.ScriptKind.TSX,
    ast => namedExpression(ast, name));
  return new Function(...Object.keys(bindings), `${compiled}; return selected;`)(...Object.values(bindings));
}

export function socketProbe(teams: boolean, bindings: Record<string, unknown>) {
  const path = "src/server/app.ts";
  const revision = sourceRevision(path);
  const compiled = expressionProbe(path, revision, teams ? "socket:teams" : "socket:legacy", ts.ScriptKind.TS, ast => {
    const candidates: string[] = [];
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "socket.on" && node.arguments[0]?.getText(ast) === '"message"') {
        candidates.push(node.arguments[1]!.getText(ast));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    if (!candidates[teams ? 0 : 1]) throw new Error("Missing real socket owner");
    return candidates[teams ? 0 : 1]!;
  });
  // Use the same freshly read revision for both related owners.
  const helper = revision.bytes.toString("utf8").includes("function socketMessageText")
    ? new Function(`${expressionProbe(path, revision, "named:socketMessageText", ts.ScriptKind.TSX,
      ast => namedExpression(ast, "socketMessageText"))}; return selected;`)()
    : undefined;
  const presence = teams && revision.bytes.toString("utf8").includes("function receivePresenceUpdate")
    ? new Function(...Object.keys(bindings), `${expressionProbe(path, revision, "named:receivePresenceUpdate", ts.ScriptKind.TSX,
      ast => namedExpression(ast, "receivePresenceUpdate"))}; return selected;`)(...Object.values(bindings))
    : undefined;
  return new Function(...Object.keys(bindings), "socketMessageText", "receivePresenceUpdate",
    `${compiled}; return selected;`)(...Object.values(bindings), helper, presence);
}

export function prepareMobileUpdater() {
  const path = "src/web/main.tsx";
  return expressionProbe(path, sourceRevision(path), "mobile-updater", ts.ScriptKind.TSX, ast => {
    let expression: string | undefined;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(ast) === "setMobileEditor" && node.arguments[0]?.getText(ast).includes("!current.pending") && node.arguments[0]?.getText(ast).includes("This sticky changed. You can copy or discard your draft.")) expression = node.arguments[0].getText(ast);
      ts.forEachChild(node, visit);
    }
    visit(ast);
    if (!expression) throw new Error("Missing real mobile updater");
    return expression;
  });
}

export function mobileUpdater(id: unknown, version: number) {
  return new Function("id", "version", `${prepareMobileUpdater()}; return selected;`)(id, version);
}
