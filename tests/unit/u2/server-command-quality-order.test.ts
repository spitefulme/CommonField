import type { Client } from "pg";
import { beforeEach, expect, it, vi } from "vitest";
import { executeTeamsBoardCommand, type CommandOrigin } from "../../../src/server/teams-board-command.js";
import { readCanvasStickies } from "../../../src/collaboration/canvas-sticky-state.js";

vi.mock("../../../src/server/teams-position-authority.js", () => ({
  admitTeamsOrigin: vi.fn(async () => true),
  renewTeamsOriginActivity: vi.fn(async () => true),
}));
vi.mock("../../../src/server/teams-tab-lease.js", () => ({
  hasTeamsConnection: vi.fn(async () => true),
}));
vi.mock("../../../src/server/teams-board-state.js", () => ({
  readCanvasText: vi.fn(async () => ({ objects: [] })),
  readCanvasConnectors: vi.fn(async () => []),
}));
vi.mock("../../../src/collaboration/canvas-sticky-state.js", () => ({ readCanvasStickies: vi.fn() }));

const boardId = "00000000-0000-4000-8000-000000000001";
const origin: CommandOrigin = {
  boardId, teamId: boardId, actorId: boardId, tabId: boardId, connectionId: boardId,
  sessionDigest: Buffer.alloc(32), digestKey: Buffer.alloc(32), writerGeneration: "1",
  writerNonce: boardId, isOriginCurrent: () => true,
};

beforeEach(() => vi.clearAllMocks());

it.each([
  ["00000000-0000-4000-8000-000000000009", "00000000-0000-4000-8000-000000000010"],
  ["FFFFFFFF-FFFF-4FFF-BFFF-FFFFFFFFFFFF", "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa"],
  ["00000000-0000-4000-8000-00000000000A", "00000000-0000-4000-8000-00000000000a"],
])("locks and writes %s before %s in UTF-16 order and replays the stored receipt", async (first, second) => {
  const ids = [second, first];
  const stickies = ids.map((id, index) => ({
    id, boardId, kind: "sticky" as const, x: 100 + index * 200, y: 100, width: 200, height: 200,
    colour: "yellow", text: "note", version: "2",
  }));
  vi.mocked(readCanvasStickies).mockResolvedValue(stickies);
  let receipt: unknown[] | undefined;
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.includes("SELECT lifecycle_revision")) return { rows: [{ lifecycle_revision: "1" }] };
    if (sql.includes("FROM public.canvas_operation_receipts")) return { rows: receipt ? [{
      actor_id: origin.actorId, team_id: origin.teamId, board_id: boardId, digest_version: receipt[5],
      keyed_digest: receipt[6], outcome: receipt[10],
    }] : [] };
    if (sql.includes("SELECT field_group")) return { rows: ["position", "size"].map((field_group) => ({
      field_group, revision: "1", logical_head: boardId,
    })) };
    if (sql.includes("RETURNING canvas_event_cursor")) return { rows: [{ canvas_event_cursor: "9" }] };
    if (sql.includes("INSERT INTO public.canvas_operation_receipts")) receipt = args;
    return { rows: [], rowCount: 1 };
  });
  const db = { query } as unknown as Client;
  const command = {
    contract: "teams-v1", boardId, operationId: boardId, tabProof: "proof", expectedBoardRevision: "1",
    preconditions: ids.flatMap((id) => ["size", "position"].map((field) => ({ id, field, revision: "1", head: boardId }))),
    action: { kind: "transform-selection", ids, transform: { type: "translate", dx: 8, dy: 0 } },
  };
  const capture = vi.fn();
  const result = await executeTeamsBoardCommand(db, origin, command, capture);
  expect(result).toMatchObject({ status: "committed", affectedIds: [first, second], eventCursor: "9" });
  expect(query.mock.calls.filter(([sql]) => sql.includes("SELECT field_group")).map(([, args]) => args?.[2]))
    .toEqual([first, second]);
  expect(query.mock.calls.filter(([sql]) => sql.includes("UPDATE public.stickies")).map(([, args]) => args?.[4]))
    .toEqual([first, second]);
  expect(query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
  expect(capture).toHaveBeenCalledOnce();

  query.mockClear();
  expect(await executeTeamsBoardCommand(db, origin, {
    ...command, preconditions: [...command.preconditions].reverse(),
  }, capture)).toEqual({ ...result, status: "already-committed" });
  expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
  expect(query.mock.calls.some(([sql]) => sql.includes("INSERT") || sql === "COMMIT")).toBe(false);
  expect(capture).toHaveBeenCalledOnce();
});
