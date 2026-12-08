import type { Client } from "pg";
import { expect, it } from "vitest";
import { commitPositionGroup, type PositionMutationAuthority } from "../../../src/collaboration/canvas-mutation-repository.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const command = { operationId: id(1), expectedBoardRevision: "3", writes: [
  { stickyId: id(9), x: 1.25, y: 2, expectedRevision: "4", expectedHead: id(4) },
] };

function fixture(error: Error, rollbackError?: Error) {
  const calls: string[] = [];
  const db = { query: async (sql: string) => {
    calls.push(sql);
    if (sql === "BEGIN") return { rows: [] };
    if (sql === "ROLLBACK") {
      if (rollbackError) throw rollbackError;
      return { rows: [] };
    }
    if (sql === "SET LOCAL transaction_timeout = '2s'") throw error;
    throw new Error(`Unexpected query: ${sql}`);
  } } as unknown as Client;
  const authority: PositionMutationAuthority<Client> = {
    actorId: id(2), teamId: id(3), boardId: id(5), tabId: id(6), digestKey: Buffer.alloc(32, 7),
    checkAuthority: async () => { throw new Error("Authority reached after query failure"); },
  };
  return { db, authority, calls };
}

it("settles a pre-commit constraint failure as conflict only after rollback", async () => {
  const error = Object.assign(new Error("constraint"), { code: "23514" });
  const f = fixture(error);
  expect(await commitPositionGroup(f.db, f.authority, command)).toEqual({ status: "conflict" });
  expect(f.calls).toEqual(["BEGIN", "SET LOCAL transaction_timeout = '2s'", "ROLLBACK"]);
});

it("rethrows the original nonconstraint error identity after successful rollback", async () => {
  const error = new Error("database unavailable");
  const f = fixture(error);
  await expect(commitPositionGroup(f.db, f.authority, command)).rejects.toBe(error);
  expect(f.calls.at(-1)).toBe("ROLLBACK");
});

it("preserves ordered original and rollback errors when settlement cannot be proved", async () => {
  const error = Object.assign(new Error("constraint"), { code: "23514" });
  const rollbackError = new Error("rollback unavailable");
  const f = fixture(error, rollbackError);
  const result = await commitPositionGroup(f.db, f.authority, command).catch((caught: unknown) => caught);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).message).toBe("canvas_transaction_settlement_unproved");
  expect((result as AggregateError).errors).toEqual([error, rollbackError]);
  expect(f.calls.at(-1)).toBe("ROLLBACK");
});
