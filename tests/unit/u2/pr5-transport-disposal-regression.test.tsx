// @vitest-environment jsdom
import React, { useEffect } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { immutableProbe } from "./other15-source-probes.js";

type RefSlot = { current: unknown };
type OwnerBindings = Record<string, RefSlot | string | boolean | (() => void)>;
type Deadline = { callback: () => void; milliseconds: number };
const commandRefs = ["editor", "movement", "resizeSelection", "retryMove"];

function prepareSourceOwner() {
  const path = "src/web/teams-transport.tsx";
  return immutableProbe(path, "disposal:whole-owner", ts.ScriptKind.TSX, source => {
    const owner = source.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "connectTeamsTransport");
    if (!owner || !owner.body || !owner.parameters[0] || !ts.isObjectBindingPattern(owner.parameters[0].name)) {
      throw new Error("Actual complete connectTeamsTransport owner unavailable");
    }
    const compiled = ts.transpileModule(owner.getText(source) + "\nglobalThis.actualOwner = connectTeamsTransport;", {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
    }).outputText;
    return Object.freeze({
      script: new vm.Script(compiled),
      names: Object.freeze(owner.parameters[0].name.elements.map(element => element.name.getText(source))),
    });
  }, () => readFileSync(path));
}

beforeAll(() => { prepareSourceOwner(); });

function sourceOwnerFixture() {
  const prepared = prepareSourceOwner();
  const sockets: { closed: number }[] = [];
  const deadlines = new Set<Deadline>();
  class InertSocket {
    closed = 0;
    constructor() { sockets.push(this); }
    close() { this.closed++; }
  }
  const context = vm.createContext({
    AbortController, URL, location: { href: "https://fixture.test/", protocol: "https:" },
    WebSocket: InertSocket, dualProofProfile: "fixture", console,
    createTeamsSession: () => ({ view: () => ({ status: "ready", snapshot: null }) }),
    setTimeout: (callback: () => void, milliseconds: number) => {
      const deadline = { callback, milliseconds }; deadlines.add(deadline); return deadline;
    },
    clearTimeout: (deadline: Deadline) => deadlines.delete(deadline),
    clearInterval: () => {},
  });
  // The grant and owner must use the SAME realm. A foreign Promise adds
  // assimilation microtasks and can conceal the rejected startup schedule.
  vm.runInContext("globalThis.grant = new Promise(resolve => globalThis.resolveGrant = resolve); globalThis.requestGrant = () => globalThis.grant;", context);
  prepared.script.runInContext(context);
  const bindings: OwnerBindings = Object.fromEntries(prepared.names.map((name) => {
    return [name, name.startsWith("show") || name.startsWith("set") || name === "labelOperation" ? () => {} : { current: undefined }];
  }));
  Object.assign(bindings, { boardId: "board", teamId: "team", csrf: "csrf", boardShell: true,
    creationGeneration: { current: 0 }, creationComposing: { current: false }, currentCreation: { current: null } });
  return {
    sockets, deadlines, bindings,
    start: () => (context.actualOwner as (bindings: OwnerBindings) => () => void)(bindings),
    grant: () => (context.resolveGrant as (grant: unknown) => void)({ status: 201, grant: {} }),
  };
}

async function drainOwnerContinuations() {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

function assertRetired(fixture: ReturnType<typeof sourceOwnerFixture>) {
  // The checkpoint allocates then closes; the corrected owner can refuse
  // allocation entirely. The invariant is no OPEN sockets, not closed === [1].
  expect(fixture.sockets.filter((socket) => socket.closed === 0), "disposed owner must not leave open sockets").toEqual([]);
  expect(fixture.deadlines.size, "disposed owner must leave no deadlines").toBe(0);
  expect(commandRefs.filter((name) => (fixture.bindings[name] as RefSlot).current !== undefined),
    "disposed owner must not rebind command refs").toEqual([]);
}

afterEach(cleanup);

it("PR5 actual transport owner refuses acquisition after same-realm grant then queued cleanup", async () => {
  const fixture = sourceOwnerFixture();
  const dispose = fixture.start();
  fixture.grant();
  queueMicrotask(dispose);
  await drainOwnerContinuations();
  assertRetired(fixture);
});

it("PR5 live transport owner still acquires its socket, deadline and commands then retires them", async () => {
  const fixture = sourceOwnerFixture();
  const dispose = fixture.start();
  fixture.grant();
  await drainOwnerContinuations();
  expect(fixture.sockets).toHaveLength(1);
  expect(fixture.sockets[0]?.closed).toBe(0);
  expect(fixture.deadlines.size).toBe(1);
  expect(commandRefs.every((name) => (fixture.bindings[name] as RefSlot).current !== undefined)).toBe(true);
  dispose();
  assertRetired(fixture);
});

it("PR5 React effect unmount retires the actual transport owner during the grant continuation gap", async () => {
  const fixture = sourceOwnerFixture();
  function ActualOwnerMount() {
    useEffect(() => fixture.start(), []);
    return null;
  }
  const mounted = render(<ActualOwnerMount />);
  fixture.grant();
  queueMicrotask(() => mounted.unmount());
  await drainOwnerContinuations();
  assertRetired(fixture);
});
