import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createVerifiedTextLayoutV1 } from "../../../src/board-content/text-layout-v1.js";
import { readAuthorizedTeamsSnapshot, readAuthorizedTeamsReceipt, readAuthorizedBoardEvents, notifyAuthorizedBoardCut } from "../../../src/server/teams-board-state.js";
import { applyTeamsTextLease, beginInverseTextLease, issueTeamsTabGrant, deliverTeamsConnection, hasTeamsTextLease } from "../../../src/server/teams-tab-lease.js";
import { checkTeamsOrigin } from "../../../src/server/teams-position-authority.js";
import { actor, board, connectionId, database, digest, leaseId, leaseProof, objectId, operationId, origin, proof, tabId, team, token } from "../u1/pr5-route-security-fixture.js";

// Characterization of the frozen implementation. Only SQL is replaced; no security owner is mocked.
let layout: Awaited<ReturnType<typeof createVerifiedTextLayoutV1>>;
beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const { decompress } = require("wawoff2") as { decompress(value: Uint8Array): Promise<Uint8Array> };
  const fonts = [];
  for (const subset of ["cyrillic-ext", "cyrillic", "greek-ext", "greek", "vietnamese", "latin-ext", "latin"]) {
    fonts.push(Uint8Array.from(await decompress(await readFile(`node_modules/@fontsource/inter/files/inter-${subset}-400-normal.woff2`))).buffer);
  }
  layout = await createVerifiedTextLayoutV1(fonts);
});
const textRow = () => ({ id: objectId, text: "AAAA", x: 12, y: 24, width_q: 180, version: "2", is_live: true, fields: [] });
const currentLease = () => ({ lease_id: leaseId, tab_id: tabId, connection_id: connectionId, token_digest: digest(token) });
const dbConnection = (db: ReturnType<typeof database>) => db.direct as never;
function rolledBack(db: ReturnType<typeof database>) {
  expect(db.sql().at(-1)).toBe("ROLLBACK");
  expect(db.sql()).not.toContain("COMMIT");
  db.clean();
}

describe("fenced Teams reads", () => {
  it.each([
    ["generation", "0", "request_protection_failed"], ["generation", "8", "writer_ownership_lost"],
    ["nonce", "other", "writer_ownership_lost"], ["session", false, "session_invalid"],
    ["membership", false, "membership_revoked"],
  ] as const)("rejects %s=%s before reading private projection", async (key, value, reason) => {
    const db = database();
    const captured = { ...origin };
    if (key === "generation" && value === "0") captured.writerGeneration = value;
    else Object.assign(db.state, { [key]: value });
    const denied = vi.fn();
    expect(await readAuthorizedTeamsSnapshot(dbConnection(db), captured, undefined, denied)).toBeNull();
    expect(denied).toHaveBeenCalledWith(reason);
    expect(db.sql().some(sql => sql.includes("c.appearance") || sql.includes("canvas_operation_receipts"))).toBe(false);
    expect(db.mutations).toEqual([]);
    rolledBack(db);
  });
  it("rejects an invalid session digest before querying authority", async () => {
    const db = database(); const denied = vi.fn();
    expect(await readAuthorizedTeamsReceipt(dbConnection(db), { ...origin, sessionDigest: Buffer.alloc(31) }, operationId, denied)).toBeNull();
    expect(denied).toHaveBeenCalledWith("request_protection_failed");
    expect(db.sql()).toEqual(["BEGIN", "SET LOCAL transaction_timeout = '2s'", "SET LOCAL lock_timeout = '1s'", "ROLLBACK"]);
    db.clean();
  });
  it("does not publish a board cut when origin changes during its last membership check", async () => {
    const db = database(); let current = true; let checks = 0;
    db.state.afterQuery = sql => { if (sql.startsWith("SELECT b.lifecycle_revision") && ++checks === 2) current = false; };
    const handoff = vi.fn(); const denied = vi.fn();
    expect(await notifyAuthorizedBoardCut(dbConnection(db), { ...origin, isOriginCurrent: () => current }, handoff, denied)).toBeNull();
    expect(handoff).not.toHaveBeenCalled();
    expect(denied).toHaveBeenCalledWith("writer_ownership_lost");
    rolledBack(db);
  });
  it("hands off the authorized cursor before rolling back the read-only cut", async () => {
    const db = database(); db.state.cursor = "4";
    const send = vi.fn(() => expect(db.sql().at(-1)).toContain("FOR SHARE OF m"));
    expect(await notifyAuthorizedBoardCut(dbConnection(db), origin, send, vi.fn())).toBe("4");
    expect(send).toHaveBeenCalledWith("4"); rolledBack(db);
  });
  it("returns no snapshot when the board disappears between membership and cut", async () => {
    const db = database(); db.state.cut = false;
    expect(await readAuthorizedTeamsSnapshot(dbConnection(db), origin)).toBeNull();
    expect(db.sql().some(sql => sql.includes("c.appearance"))).toBe(false); rolledBack(db);
  });
  it("rolls back a thrown projection read without masking its error", async () => {
    const db = database(); db.state.fail = "SELECT CASE WHEN c.appearance";
    await expect(readAuthorizedTeamsSnapshot(dbConnection(db), origin)).rejects.toThrow("synthetic database failure");
    rolledBack(db);
  });
  it("refuses unprojectable connectors before reading text", async () => {
    const db = database(); db.state.connectors = [null as never];
    expect(await readAuthorizedTeamsSnapshot(dbConnection(db), origin)).toBeNull();
    expect(db.sql().some(sql => sql.startsWith("SELECT t.id,t.text"))).toBe(false); rolledBack(db);
  });
  it("refuses any text rows without the real text layout bundle", async () => {
    const db = database(); db.state.text = [textRow()];
    expect(await readAuthorizedTeamsSnapshot(dbConnection(db), origin)).toBeNull();
    expect(db.sql().some(sql => sql.includes("canvas_retained_group_ids"))).toBe(false); rolledBack(db);
  });
  it.each([
    ["out-of-world shaped height", { y: 999_990 }], ["invalid width", { width_q: 1 }],
    ["noncanonical text", { text: "A\rB" }], ["invalid version", { version: "-1" }],
    ["invalid field authority", { fields: [{ id: objectId, field: "unknown", revision: "1", head: "h" }] }],
  ])("refuses a snapshot with %s using actual shaping and schema", async (_label, change) => {
    const db = database(); db.state.text = [{ ...textRow(), ...change }];
    expect(await readAuthorizedTeamsSnapshot(dbConnection(db), origin, layout)).toBeNull(); rolledBack(db);
  });
  it("shapes live text, assigns semantic scene ranks and preserves retained deletion precedence", async () => {
    const db = database();
    const deletedId = "00000000-0000-4000-8000-000000000009";
    db.state.text = [textRow(), { ...textRow(), id: deletedId, is_live: false, fields: ["lifecycle", "position", "size", "text"].map(field => ({ id: deletedId, field, revision: "2", head: "head" })) }];
    db.state.stickies = [{ id: operationId, boardId: board, kind: "sticky", text: "Sticky", x: 0, y: 0, width: 200, height: 200, colour: "yellow", version: "1", fields: [], creationAspectRatio: { a: 1, b: 1 } }];
    db.state.retained = [{ id: deletedId, boardId: board, kind: "text", revision: "3" }];
    db.state.markers = [{ id: deletedId, boardId: board, kind: "text", revision: "1" }, { id: tabId, boardId: board, kind: "connector", revision: "4" }];
    const snapshot = await readAuthorizedTeamsSnapshot(dbConnection(db), origin, layout);
    expect(snapshot).toMatchObject({ textLayoutVersion: expect.any(String), objects: [
      { id: operationId, sceneRank: "1" }, { id: objectId, sceneRank: "2", width: 45, height: 24, canonicalLines: [[0, 4]] },
    ], deleted: [{ id: deletedId, revision: "3" }, { id: tabId, revision: "4" }] });
    expect(db.sql().filter(sql => sql.startsWith("SELECT generation,"))).toHaveLength(2); rolledBack(db);
  });
  it.each([{ fields: [] }, { fields: [1, 2, 3] }, { fields: [1, 2, 3, 4] }])("preserves deleted text with metadata $fields", async ({ fields }) => {
    const db = database();
    const validFields = ["lifecycle", "position", "size", "text"].map(field => ({ id: objectId, field, revision: "2", head: "head" }));
    db.state.text = [{ ...textRow(), is_live: false, fields: fields.length === 4 ? validFields : fields }];
    const snapshot = await readAuthorizedTeamsSnapshot(dbConnection(db), origin, layout);
    expect(snapshot?.deleted).toEqual([{ id: objectId, boardId: board, kind: "text", revision: "2", ...(fields.length === 4 ? { fields: validFields } : {}) }]);
    rolledBack(db);
  });
  it.each(["actor", "board", "team", "outcome"])("refuses a durable receipt with mismatched %s", async mismatch => {
    const db = database();
    db.state.receipt = { actor_id: actor, board_id: board, team_id: team, outcome: { private: "never disclose" } };
    Object.assign(db.state.receipt, mismatch === "outcome" ? { outcome: null } : { [`${mismatch}_id`]: objectId });
    expect(await readAuthorizedTeamsReceipt(dbConnection(db), origin, operationId)).toBeNull(); rolledBack(db);
  });
  it.each([false, true])("reads the exact actor-scoped receipt recorded=%s", async recorded => {
    const db = database();
    if (recorded) db.state.receipt = { actor_id: actor, board_id: board, team_id: team, outcome: { operationId, eventCursor: "3", status: "pending" } };
    expect(await readAuthorizedTeamsReceipt(dbConnection(db), origin, operationId)).toEqual(recorded
      ? { operationId, state: "committed", receiptKind: "object-command", outcome: { operationId, eventCursor: "3", status: "committed" } }
      : { operationId, state: "not-recorded" });
    rolledBack(db);
  });
  it("discards a receipt when membership is revoked after its read", async () => {
    const db = database(); const denied = vi.fn();
    db.state.receipt = { actor_id: actor, board_id: board, team_id: team, outcome: { secret: "private" } };
    db.state.afterQuery = sql => { if (sql.includes("FROM public.canvas_operation_receipts")) db.state.membership = false; };
    expect(await readAuthorizedTeamsReceipt(dbConnection(db), origin, operationId, denied)).toBeNull();
    expect(denied).toHaveBeenCalledWith("membership_revoked"); rolledBack(db);
  });
  it.each(["-1", "01", "1.0", "10000000000000000000"])("rejects malformed cursor %s without touching DB", async cursor => {
    const db = database(); expect(await readAuthorizedBoardEvents(dbConnection(db), origin, cursor)).toBeNull();
    expect(db.calls).not.toHaveBeenCalled(); db.clean();
  });
  it.each([
    ["reverse", "3", "2", []], ["over-window", "0", "129", []], ["missing row", "0", "2", [{ event_cursor: "1", payload: {} }]],
    ["null payload", "0", "1", [{ event_cursor: "1", payload: null }]], ["out-of-order", "0", "1", [{ event_cursor: "2", payload: {} }]],
  ] as const)("reports %s as a gap at the locked cursor", async (_label, after, through, events) => {
    const db = database(); db.state.cursor = through; db.state.events = [...events];
    expect(await readAuthorizedBoardEvents(dbConnection(db), origin, after)).toEqual({ status: "gap", eventCursor: through }); rolledBack(db);
  });
  it("reads contiguous events with exact board and cursor bounds", async () => {
    const db = database(); db.state.cursor = "2"; db.state.events = [{ event_cursor: "2", payload: { actual: "event" } }];
    expect(await readAuthorizedBoardEvents(dbConnection(db), origin, "1")).toEqual({ status: "events", eventCursor: "2", events: [{ actual: "event" }] });
    expect(db.calls.mock.calls.find(([sql]) => sql.startsWith("SELECT event_cursor,payload"))?.[1]).toEqual([board, "1", "2"]); rolledBack(db);
  });
});

describe("real Teams lease owner", () => {
  it.each([false, true])("releases its transient inverse lease only while unexpired=%s", async unexpired => {
    const db = database(); db.state.inverseRelease = unexpired;
    await db.direct.query("BEGIN");
    expect(await checkTeamsOrigin(dbConnection(db), origin)).toEqual({ boardRevision: "1" });
    await db.direct.query("SELECT canvas_event_cursor FROM public.boards WHERE id=$1 AND team_id=$2 FOR UPDATE", [board, team]);
    try {
      const finish = await beginInverseTextLease(dbConnection(db), origin, connectionId, objectId);
      expect(finish).toBeTypeOf("function");
      expect(await finish?.()).toBe(unexpired);
      const insert = db.mutations[0];
      expect(insert?.values.slice(0, 4)).toEqual([board, objectId, tabId, connectionId]);
      expect(insert?.values[5]).toBeInstanceOf(Buffer);
      expect(db.mutations[1]?.values).toEqual([insert?.values[4]]);
      expect(db.sql().at(-1)).toContain("expires_at>clock_timestamp()");
    } finally { await db.direct.query("ROLLBACK"); }
    rolledBack(db);
  });
  it.each(["missing-proof", "wrong-token", "valid-then-changed"])("respects a held inverse lease: %s", async scenario => {
    const db = database(); db.state.held = true; db.state.lease = currentLease();
    const candidate = { ...leaseProof, token: scenario === "wrong-token" ? "x".repeat(43) : token };
    const finish = await beginInverseTextLease(dbConnection(db), origin, connectionId, objectId, scenario === "missing-proof" ? undefined : candidate);
    if (scenario === "valid-then-changed") {
      expect(finish).toBeTypeOf("function");
      expect(await finish?.()).toBe(true);
      db.state.lease = null;
      expect(await finish?.()).toBe(false);
    } else expect(finish).toBeNull();
    expect(db.mutations).toEqual([]); db.clean();
  });
  it.each(["no-connection", "wrong-generation", "wrong-command-proof", "malformed-command-proof", "missing-target", "duplicate-target"])("denies %s without writing a lease", async reason => {
    const db = database();
    if (reason === "no-connection") db.state.tab.connection_id = null;
    if (reason === "wrong-generation") db.state.tab.writer_epoch = "8";
    if (reason === "wrong-command-proof") db.state.tab.command_digest = digest("other");
    if (reason === "missing-target") db.state.target = 0;
    if (reason === "duplicate-target") db.state.target = 2;
    expect(await applyTeamsTextLease(dbConnection(db), origin, { action: "acquire", objectId, tabProof: reason === "malformed-command-proof" ? "!" : proof })).toEqual({ status: "denied" });
    expect(db.mutations).toEqual([]); rolledBack(db);
  });
  it.each(["no-proof", "absent-lease", "other-tab", "other-connection", "proof-connection", "proof-epoch", "proof-id", "proof-token", "malformed-token"])("rejects renewal with %s without changing persisted ownership", async reason => {
    const db = database(); const installed = currentLease(); db.state.lease = installed;
    const requestProof = { ...leaseProof };
    if (reason === "absent-lease") db.state.lease = null;
    if (reason === "other-tab") installed.tab_id = objectId;
    if (reason === "other-connection") installed.connection_id = objectId;
    if (reason === "proof-connection") requestProof.connectionId = objectId;
    if (reason === "proof-epoch") requestProof.writerEpoch = "8";
    if (reason === "proof-id") requestProof.leaseId = objectId;
    if (reason === "proof-token") requestProof.token = "x".repeat(43);
    if (reason === "malformed-token") requestProof.token = "!";
    const before = structuredClone(db.state.lease);
    expect(await applyTeamsTextLease(dbConnection(db), origin, { action: "renew", objectId, tabProof: proof, ...(reason === "no-proof" ? {} : { proof: requestProof }) })).toEqual({ status: "denied" });
    expect(structuredClone(db.state.lease)).toEqual(before); expect(db.mutations).toEqual([]); rolledBack(db);
  });
  it("renews an owned lease preserving exact identity, token digest and bounded timestamps", async () => {
    const db = database(); db.state.lease = currentLease();
    expect(await applyTeamsTextLease(dbConnection(db), origin, { action: "renew", objectId, tabProof: proof, proof: leaseProof })).toEqual({ status: "granted", lease: { objectId, proof: leaseProof, serverTime: new Date(0).toISOString(), expiresAt: new Date(30_000).toISOString() } });
    expect(db.mutations[0]?.values).toEqual([board, objectId, tabId, connectionId, leaseId, digest(token)]);
    expect(db.sql().at(-1)).toBe("COMMIT"); db.clean();
  });
  it("releases the owned lease and rejects the same proof on repeat", async () => {
    const db = database(); db.state.lease = currentLease();
    expect(await applyTeamsTextLease(dbConnection(db), origin, { action: "release", objectId, tabProof: proof, proof: leaseProof })).toEqual({ status: "released" });
    expect(db.state.lease).toBeNull();
    expect(await applyTeamsTextLease(dbConnection(db), origin, { action: "release", objectId, tabProof: proof, proof: leaseProof })).toEqual({ status: "denied" });
    expect(db.mutations).toHaveLength(1); expect(db.sql().at(-1)).toBe("ROLLBACK"); db.clean();
  });
  it("does not disclose or replace a live authorized owner's token", async () => {
    const db = database(); db.state.lease = currentLease(); db.state.owner = true;
    const outcome = await applyTeamsTextLease(dbConnection(db), origin, { action: "acquire", objectId, tabProof: proof });
    expect(outcome).toEqual({ status: "conflict", ownerDisplayName: "Authorized editor" });
    expect(JSON.stringify(outcome)).not.toContain(token); expect(db.mutations).toEqual([]); expect(db.sql().at(-1)).toBe("COMMIT"); db.clean();
  });
  it("rolls back a staged lease when membership changes at the final barrier", async () => {
    const db = database();
    db.state.afterQuery = sql => { if (sql.startsWith("INSERT INTO public.canvas_text_leases")) db.state.membership = false; };
    expect(await applyTeamsTextLease(dbConnection(db), origin, { action: "acquire", objectId, tabProof: proof })).toEqual({ status: "denied" });
    expect(db.state.lease).toBeNull(); expect(db.mutations).toHaveLength(1); rolledBack(db);
  });
  it("rolls back a failed lease insert and leaves no acquired token", async () => {
    const db = database(); db.state.fail = "INSERT INTO public.canvas_text_leases";
    await expect(applyTeamsTextLease(dbConnection(db), origin, { action: "acquire", objectId, tabProof: proof })).rejects.toThrow("synthetic database failure");
    expect(db.state.lease).toBeNull(); rolledBack(db);
  });
  it("rolls back tab grant insertion if protected activity renewal fails", async () => {
    const db = database(); db.state.renewal = false;
    expect(await issueTeamsTabGrant(dbConnection(db), origin)).toBeNull();
    expect(db.mutations).toHaveLength(1); expect(db.mutations[0]?.values[4]).toBeInstanceOf(Buffer); rolledBack(db);
  });
  it.each(["connection", "epoch", "token", "absent"])("rejects changed lease %s using the real digest matcher", async changed => {
    const db = database(); db.state.lease = currentLease(); const captured = { ...leaseProof };
    if (changed === "connection") captured.connectionId = objectId;
    if (changed === "epoch") captured.writerEpoch = "8";
    if (changed === "token") captured.token = "x".repeat(43);
    if (changed === "absent") db.state.lease = null;
    expect(await hasTeamsTextLease(dbConnection(db), origin, connectionId, objectId, captured)).toBe(false);
    expect(db.mutations).toEqual([]); db.clean();
  });
  it.each(["stale-generation", "replaced-connection", "bad-proof", "missing-board"])("never hands off a delivery with %s", async reason => {
    const db = database();
    if (reason === "stale-generation") db.state.tab.writer_epoch = "8";
    if (reason === "replaced-connection") db.state.tab.connection_id = objectId;
    if (reason === "bad-proof") db.state.tab.command_digest = digest("other");
    if (reason === "missing-board") db.state.cut = false;
    const send = vi.fn();
    expect(await deliverTeamsConnection(dbConnection(db), origin, connectionId, proof, "0", send)).toBe(
      reason === "stale-generation" ? "writer_ownership_lost" : reason === "replaced-connection" ? "backpressure_resync" : reason === "missing-board" ? "membership_revoked" : "request_protection_failed");
    expect(send).not.toHaveBeenCalled(); expect(db.mutations).toEqual([]); rolledBack(db);
  });
});
