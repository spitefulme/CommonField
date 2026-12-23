import { beforeAll, expect, it, vi } from "vitest";
import { mobileUpdater, prepareMobileUpdater, probe, socketProbe, source } from "./other15-source-probes.js";

const main = "src/web/main.tsx";
const app = "src/server/app.ts";
const command = "src/server/teams-board-command.ts";
const ref = <T>(current: T) => ({ current });

beforeAll(() => { prepareMobileUpdater(); });

it("retains absent mobile editors even for undefined compatibility IDs and only retires eligible drafts", () => {
  expect(mobileUpdater(undefined, 3)(null)).toBeNull();
  expect(mobileUpdater(undefined, 3)(undefined)).toBeUndefined();
  const note = { note: { id: "note", version: 2 }, pending: false, removed: false };
  expect(mobileUpdater("note", 3)(note)).toEqual({ ...note, removed: true, error: "This sticky changed. You can copy or discard your draft." });
  for (const current of [{ ...note, pending: true }, { ...note, removed: true }, { ...note, note: { id: "other", version: 2 } }, { ...note, note: { id: "note", version: 3 } }]) expect(mobileUpdater("note", 3)(current)).toBe(current);
});

it("commitSpatial retains request preparation and receipt arguments without using the returned creating flag", async () => {
  const note = { id: "original" };
  const prepared = { scope: {}, key: "key", durable: {}, pending: {}, ordered: true, submission: {}, dispatchedVersions: {}, note: { id: "canonical" }, creating: true, operationKind: "text" };
  const prepare = vi.fn(() => prepared);
  const response = {};
  const body = {};
  const dispatch = vi.fn(async () => ({ response, body }));
  const receipt = vi.fn((input: unknown) => { expect(input).toBeDefined(); return prepared.note; });
  const callback = probe(main, "commitSpatial", { prepareSpatialSubmission: prepare, dispatchSpatialSubmission: dispatch, applySpatialReceipt: receipt });
  expect(await callback(note, false, "create", true, "baseline", true)).toBe(prepared.note);
  expect(prepare).toHaveBeenCalledWith(note, false, "create", true, "baseline", true);
  expect(dispatch).toHaveBeenCalledWith(prepared.submission, prepared.scope, prepared.pending, true);
  expect(receipt.mock.calls[0]?.[0]).toMatchObject({ note: prepared.note, operationKind: "text", response, body, mobileBaseline: "baseline" });
});

it.each(["dragMove", "dragEnd"])("%s fails closed without reading a pointer getter when no gesture exists", name => {
  const pointer = vi.fn(() => undefined);
  const hand = ref(null);
  const drag = ref(null);
  const callback = probe(main, name, { hand, drag });
  expect(() => callback({ get pointerId() { return pointer(); } })).not.toThrow();
  expect(pointer).not.toHaveBeenCalled();
  expect(drag.current).toBeNull();
});

it.each(["dragMove", "dragEnd"])("%s preserves pointer comparison order and count on mismatched and undefined IDs", name => {
  for (const pointerId of [undefined, 8]) {
    const order: string[] = [];
    const active = { get pointerId() { order.push("active"); return 7; } };
    const drag = ref(active);
    const callback = probe(main, name, { hand: ref(null), drag });
    callback({ get pointerId() { order.push("event"); return pointerId; } });
    expect(order).toEqual(["event", "active"]);
    expect(drag.current).toBe(active);
  }
});

it("dragEnd preserves the accepted unmoved path and capture release", () => {
  const releasePointerCapture = vi.fn();
  const active = { pointerId: 7, moved: false, capture: { hasPointerCapture: () => true, releasePointerCapture } };
  const drag = ref<typeof active | null>(active);
  const hand = ref<object | null>({});
  probe(main, "dragEnd", { hand, drag })({ pointerId: 7 });
  expect(releasePointerCapture).toHaveBeenCalledWith(7);
  expect(drag.current).toBeNull();
  expect(hand.current).toBeNull();
});

it.each(["prepareSpatialSubmission", "enqueueSpatial"])("%s rejects absent scope even for an undefined compatibility board ID", async name => {
  const getId = vi.fn();
  const callback = probe(main, name, {
    lastSaveErrors: ref(new Map()), spatialScope: ref(null), legacyCut: ref("current"), boardId: undefined,
  });
  expect(await callback({ get id() { getId(); return "note"; } })).toBeUndefined();
  expect(getId).toHaveBeenCalledTimes(name === "prepareSpatialSubmission" ? 1 : 0);
});

it.each(["prepareSpatialSubmission", "enqueueSpatial"])("%s preserves legacy-cut short circuit before scope board getter", async name => {
  const getter = vi.fn();
  const callback = probe(main, name, {
    lastSaveErrors: ref(new Map()), spatialScope: ref({ get boardId() { getter(); return "board"; } }), legacyCut: ref("retired"), boardId: "board",
  });
  expect(await callback({ id: "note" })).toBeUndefined();
  expect(getter).not.toHaveBeenCalled();
});

it("separates changed legacy drafts but retains equal versions and undefined baselines", () => {
  const drafts = new Map([["equal", "a"], ["missing", "b"], ["changed", "c"], ["unversioned", "d"]]);
  const retired = new Map();
  const separated: unknown[] = [];
  const clearTimeout = vi.fn();
  const bindings = {
    latestDrafts: ref(drafts), desktopDraftVersions: ref(new Map([["equal", 2], ["missing", 3], ["changed", 4]])),
    window: { clearTimeout }, autosaves: ref(new Map()), retiredDesktopBaselines: ref(retired),
    fieldIntents: ref(new Map()), dirtyNotes: ref(new Set()), nextRecoveryDraftId: ref(1),
  };
  probe(main, "separateChangedLegacyDrafts", bindings)(new Map([["equal", { version: 2 }], ["changed", { version: 5 }]]), separated);
  expect([...drafts.keys()]).toEqual(["equal", "unversioned"]);
  expect([...retired]).toEqual([["missing", 4], ["changed", 5]]);
  expect(separated).toEqual([{ id: 1, noteId: "missing", text: "b", kind: "ordered" }, { id: 2, noteId: "changed", text: "c", kind: "ordered" }]);
});

it.each([["session_invalid", 4401], ["board_not_found", 1008], ["request_protection_failed", 4403], ["membership_revoked", 4403], ["unknown", 1013]])("retains close-code mapping for %s", (reason, code) => {
  expect(probe(app, "teamsSocketCloseCode")(reason)).toBe(code);
});

it("retains Teams UTF-8, binary and malformed RawData protocol guards", async () => {
  const close = vi.fn();
  const subscribe = vi.fn(async () => undefined);
  const callback = socketProbe(true, { Buffer, close, ready: null, busy: false, subscribe, unavailable: vi.fn() });
  callback(Buffer.from('{"type":"subscribe","tabProof":"é"}'), false);
  await Promise.resolve();
  expect(subscribe).toHaveBeenCalledWith('{"type":"subscribe","tabProof":"é"}');
  const binaryClose = vi.fn();
  socketProbe(true, { Buffer, close: binaryClose })(Buffer.from("ping"), true);
  expect(binaryClose).toHaveBeenCalledOnce();
  for (const frame of [new ArrayBuffer(4), [Buffer.from("{"), Buffer.from("}")]]) {
    const parse = vi.spyOn(JSON, "parse");
    try {
      socketProbe(true, { Buffer, close, ready: {}, JSON, cursorFrame: { safeParse: vi.fn() } })(frame, false);
      expect(parse).toHaveBeenCalledWith(frame.toString());
    } finally { parse.mockRestore(); }
  }
});

it("retains legacy ping acceptance and non-Buffer rejection", () => {
  const answer = vi.fn(async () => undefined);
  const socket = { close: vi.fn() };
  const callback = socketProbe(false, { socket, subscription: { invalidated: false }, request: {}, permit: {}, answerSocketMessage: answer });
  callback(Buffer.from("ping"), false);
  expect(answer).toHaveBeenCalledOnce();
  for (const frame of [new ArrayBuffer(4), [Buffer.from("pi"), Buffer.from("ng")], Buffer.from("píng")]) callback(frame, false);
  callback(Buffer.from("ping"), true);
  expect(answer).toHaveBeenCalledOnce();
});

it("rejects missing text inverse rows before incident or lease queries", async () => {
  const query = vi.fn(async () => ({ rows: [] }));
  const row = { logical_head: "head", field_group: "text" };
  const callback = probe(command, "applyInverseTextCreation", {
    fieldHeads: async () => [row], textCreationFields: ["text"], exactHeads: () => true,
  });
  expect(await callback({ query }, { boardId: "board" }, {}, { target: "text", head: "head" }, true)).toBeNull();
  expect(query).toHaveBeenCalledOnce();
});

it("rejects missing or mismatched inverse geometry before head writes or persistence", async () => {
  const advanceHead = vi.fn();
  const persistInverseGeometry = vi.fn();
  const parse = vi.fn(() => ({ success: true, data: { x: 1, y: 2 } }));
  const callback = probe(command, "applyInverseGeometry", { point: { safeParse: parse }, size: { safeParse: parse }, advanceHead, persistInverseGeometry });
  for (const geometry of [new Map(), new Map([["id", { kind: "text" }]])]) {
    expect(await callback({}, {}, geometry, ["id"], [{ key: "sticky:id:position", value: {} }], undefined)).toBeNull();
  }
  expect(parse).toHaveBeenCalledTimes(2);
  expect(advanceHead).not.toHaveBeenCalled();
  expect(persistInverseGeometry).not.toHaveBeenCalled();
});

it("preserves the spatial application's actual accessibility contract", () => {
  const text = source(main);
  expect(text).toContain('role="application"');
  expect(text).toContain('aria-label="Spatial board"');
  expect(text).toContain('aria-describedby="canvas-navigation-help"');
  expect(text).toContain("tabIndex={0}");
  expect(text).toContain("ArrowLeft: [40, 0]");
});
