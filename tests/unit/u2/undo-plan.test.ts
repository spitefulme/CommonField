/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

const modules = import.meta.glob("../../../src/collaboration/undo-plan.ts", { eager: true });
const plan = (modules["../../../src/collaboration/undo-plan.ts"] as typeof import("../../../src/collaboration/undo-plan.js") | undefined)?.planUndo;
const scope = { actorId: "actor", tabId: "tab", boardId: "board" };
const field = { key: "sticky:one:position", beforeHead: "a", afterHead: "b", before: 1, after: 2 };
const action = { ...scope, expiresAt: 50, fields: [field], dependencies: [{ key: "endpoint", head: "stable" }], lifecycle: [] };
const heads = new Map([[field.key, { head: "b", revision: 3n }], ["endpoint", { head: "stable", revision: 10n }]]);
const state = { ...scope, now: 10, heads, objects: new Map() };

describe("atomic undo planning", () => {
  it("restores a logical predecessor and increments numeric revision", () => {
    expect(plan?.(action, state, "undo")).toEqual({ status: "ready", fields: [
      { key: field.key, expectedHead: "b", expectedRevision: 3n, head: "a", revision: 4n, value: 1 },
    ], dependencies: [{ key: "endpoint", expectedHead: "stable", expectedRevision: 10n }], lifecycle: [] });
  });
  it("redoes from the restored predecessor without rewinding revision", () => {
    const changed = new Map(heads).set(field.key, { head: "a", revision: 5n });
    expect(plan?.(action, { ...state, heads: changed }, "redo")).toMatchObject({
      status: "ready", fields: [{ head: "b", revision: 6n, value: 2 }],
    });
  });
  it("blocks newer same-value writes with different heads", () => {
    expect(plan?.(action, { ...state, heads: new Map(heads).set(field.key, { head: "new", revision: 4n }) }, "undo"))
      .toEqual({ status: "conflict" });
  });
  it("rejects wrong actor, tab or board and expires at the exact cutoff", () => {
    for (const key of ["actorId", "tabId", "boardId"] as const)
      expect(plan?.(action, { ...state, [key]: "wrong" }, "undo")).toEqual({ status: "denied" });
    expect(plan?.(action, { ...state, now: 50 }, "undo")).toEqual({ status: "expired" });
  });
  it("ignores unrelated heads but rejects a changed dependency atomically", () => {
    expect(plan?.(action, { ...state, heads: new Map(heads).set("other", { head: "new", revision: 20n }) }, "undo")).toMatchObject({ status: "ready" });
    expect(plan?.(action, { ...state, heads: new Map(heads).set("endpoint", { head: "new", revision: 20n }) }, "undo")).toEqual({ status: "conflict" });
  });
  it("carries dependency revision and head into the transaction preconditions", () => {
    expect(plan?.(action, state, "undo")).toMatchObject({
      status: "ready", dependencies: [{ key: "endpoint", expectedHead: "stable", expectedRevision: 10n }],
    });
  });
  it("rejects duplicate field keys and missing members without partial plans", () => {
    expect(plan?.({ ...action, fields: [field, field] }, state, "undo")).toEqual({ status: "invalid" });
    expect(plan?.({ ...action, fields: [field, { ...field, key: "absent" }] }, state, "undo")).toEqual({ status: "conflict" });
  });
  it("restores a compound deletion only with retained incarnations and final live endpoints", () => {
    const node = { id: "one", incarnation: "i1", before: "live", after: "deleted", endpoints: [] } as const;
    const link = { id: "link", incarnation: "i2", before: "live", after: "deleted", endpoints: ["one", "two"] } as const;
    const objects = new Map([
      ["one", { incarnation: "i1", status: "deleted", dependents: [] }],
      ["link", { incarnation: "i2", status: "deleted", dependents: [] }],
      ["two", { incarnation: "i3", status: "live", dependents: [] }],
    ] as const);
    expect(plan?.({ ...action, lifecycle: [link, node] }, { ...state, objects }, "undo")).toMatchObject({ status: "ready", lifecycle: [{ id: "one" }, { id: "link" }] });
    const missing = new Map(objects);
    missing.delete("two");
    expect(plan?.({ ...action, lifecycle: [link, node] }, { ...state, objects: missing }, "undo")).toEqual({ status: "conflict" });
  });
  it("will not remove a creation with an unplanned incident link", () => {
    const node = { id: "one", incarnation: "i1", before: "deleted", after: "live", endpoints: [] } as const;
    const objects = new Map([["one", { incarnation: "i1", status: "live", dependents: ["later"] }]] as const);
    expect(plan?.({ ...action, lifecycle: [node] }, { ...state, objects }, "undo")).toEqual({ status: "conflict" });
  });
});
