import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { executeTeamsBoardCommand, type CommandOrigin } from "../../../src/server/teams-board-command.js";

const id = "00000000-0000-4000-8000-000000000001";
const target = "00000000-0000-4000-8000-000000000002";
const proof = "a".repeat(43);
const digest = (value: string) => createHash("sha256").update(value).digest();
const source: CommandOrigin = {
  actorId: id, teamId: id, boardId: id, tabId: id, connectionId: id,
  writerGeneration: "1", writerNonce: "nonce", sessionDigest: digest("session"),
  digestKey: Buffer.alloc(32, 1), isOriginCurrent: () => true,
};
const command = {
  contract: "teams-v1", operationId: id, boardId: id, tabProof: proof,
  expectedBoardRevision: "1", preconditions: [],
  action: { kind: "create-sticky", id: target, text: "Private draft", position: { x: 24, y: 48 }, colour: "yellow" },
};
const answer = (rows: object[] = []) => ({ rows, rowCount: rows.length });
function authorityReply(sql: string, values: unknown[], refusal: string) {
  if (sql.startsWith("SELECT generation,owner_nonce")) return answer([{ generation: "1", owner_nonce: refusal === "epoch" ? "wrong" : "nonce" }]);
  if (sql.includes("FROM public.sessions")) {
    expect(Buffer.isBuffer(values[0]) && values[0].equals(digest("session"))).toBe(true);
    return answer(refusal === "session" ? [] : [{}]);
  }
  if (sql.includes("FROM public.memberships")) return answer(refusal === "membership" ? [] : [{ lifecycle_revision: "1" }]);
  if (sql.startsWith("SELECT lifecycle_revision")) return answer([{ lifecycle_revision: "1" }]);
  if (sql.includes("FROM public.canvas_tabs")) return answer([{
    continuity_digest: digest("continuity"), command_digest: digest(refusal === "tab" ? "wrong" : proof),
    connection_id: id, writer_epoch: "1",
  }]);
  return undefined;
}
function database(refusal: string = "none") {
  let inserted = false;
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const admitted = authorityReply(sql, values, refusal);
    if (admitted !== undefined) return admitted;
    if (sql.startsWith("INSERT INTO public.stickies")) inserted = true;
    if (sql.includes("RETURNING canvas_event_cursor")) return answer([{ canvas_event_cursor: "7" }]);
    if (sql.includes("FROM public.stickies s JOIN public.canvas_sticky_geometry")) return answer(inserted ? [{ object: {
      id: target, boardId: id, kind: "sticky", text: "Private draft", x: 24, y: 48, width: 200, height: 200,
      colour: "yellow", version: "1", fields: [],
    } }] : []);
    if (sql.startsWith("UPDATE public.sessions")) return answer(refusal === "renewal" ? [] : [{}]);
    return answer();
  });
  return { query };
}

it.each(["epoch", "session", "membership", "tab"])("real command admission refuses %s with rollback before any content insertion", async (refusal) => {
  const db = database(refusal);
  expect(await executeTeamsBoardCommand(db as never, source, command)).toEqual({ status: "denied" });
  expect(db.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false);
});

it("real command authorities admit creation and journal it before committing and notifying", async () => {
  const db = database();
  const notified = vi.fn();
  const actual = await executeTeamsBoardCommand(db as never, source, command, notified);
  expect(actual).toMatchObject({ status: "committed", affectedIds: [target], eventCursor: "7" });
  expect(db.query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
  expect(notified).toHaveBeenCalledOnce();
  const receipt = db.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO public.canvas_operation_receipts"));
  expect(receipt?.[1]?.[10]).toMatchObject({ affectedIds: [target], eventCursor: "7" });
});

it("real final session renewal refusal rolls back a journaled command and never notifies", async () => {
  const db = database("renewal");
  const notified = vi.fn();
  expect(await executeTeamsBoardCommand(db as never, source, command, notified)).toEqual({ status: "denied" });
  expect(db.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO public.canvas_operation_receipts"))).toBe(true);
  expect(db.query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  expect(notified).not.toHaveBeenCalled();
});
