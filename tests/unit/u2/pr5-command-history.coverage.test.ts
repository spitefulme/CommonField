import { createHmac } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import {
  board,
  reportAssertions,
  fixture,
  historyId,
  oldHead,
  other,
  sqls,
  target,
  uid,
} from "./pr5-command-fixture.js";
afterEach(reportAssertions);
const create = () => ({
  kind: "create-sticky",
  id: target,
  text: "note",
  position: { x: 24, y: 48 },
  colour: "yellow",
});
it("CMD-H10 undoes and redoes real text edits with transaction-local inverse lease release", async () => {
  const f = fixture();
  f.seed();
  const first = await f.run(
    f.command(
      { kind: "replace-text", id: target, text: "changed" },
      f.conditions(target, ["text"]),
      { leases: [f.lease] },
    ),
  );
  const id = historyId(first);
  f.query.mockClear();
  f.notify.mockClear();
  for (const [kind, operationId, text, cursor] of [
    ["undo", uid(101), "before", "8"],
    ["redo", uid(102), "changed", "9"],
  ] as const) {
    expect(
      await f.run(
        f.command(
          { kind, historyActionId: id },
          f.conditions(target, ["text"]),
          { operationId },
        ),
      ),
    ).toMatchObject({ status: "committed", eventCursor: cursor });
    expect(f.objects.get(target)!.text).toBe(text);
  }
  expect(
    sqls(f).filter((s) =>
      s.startsWith("INSERT INTO public.canvas_text_leases"),
    ),
  ).toHaveLength(2);
  const acquired = f.query.mock.calls.filter(([s]) =>
    s.includes("INSERT INTO public.canvas_text_leases"),
  );
  const released = f.query.mock.calls.filter(([s]) =>
    s.includes("DELETE FROM public.canvas_text_leases WHERE lease_id="),
  );
  expect(released.map(([, p]) => p?.[0])).toEqual(
    acquired.map(([, p]) => p?.[4]),
  );
  expect(f.heads.get(`${target}:text`)).toMatchObject({
    revision: "4",
    logical_head: id,
  });
  expect(f.notify).toHaveBeenCalledTimes(2);
});
it("CMD-H01 replays captured actual keyed receipt without content write, renewed activity or notification", async () => {
  const f = fixture();
  const command = f.command(create());
  const first = await f.run(command);
  expect(first.status).toBe("committed");
  const digest = f.receipts.get(uid(100))!.keyed_digest;
  expect(Buffer.isBuffer(digest)).toBe(true);
  expect(digest).toHaveLength(32);
  // Independently enumerated canonical preimage for this known command.
  const preimage = [
    2,
    uid(100),
    f.origin.actorId,
    f.origin.teamId,
    board,
    f.origin.tabId,
    "1",
    {
      colour: "yellow",
      id: target,
      kind: "create-sticky",
      position: { x: 24, y: 48 },
      text: "note",
    },
    [],
  ];
  expect(digest).toEqual(
    createHmac("sha256", Buffer.alloc(32, 7))
      .update(JSON.stringify(preimage))
      .digest(),
  );
  f.query.mockClear();
  f.state.revision = "2";
  expect(await f.run(command)).toEqual({
    ...first,
    status: "already-committed",
  });
  expect(sqls(f).at(-1)).toBe("ROLLBACK");
  expect(
    sqls(f).some(
      (s) => s.startsWith("INSERT") || s.startsWith("UPDATE") || s === "COMMIT",
    ),
  ).toBe(false);
  expect(f.notify).toHaveBeenCalledTimes(1);
});
it.each([
  "actor_id",
  "team_id",
  "board_id",
  "digest_version",
  "keyed_digest",
  "outcome",
  "changed-action",
])("CMD-H02/%s rejects receipt identity or digest mismatch", async (field) => {
  const f = fixture();
  const command = f.command(create());
  expect((await f.run(command)).status).toBe("committed");
  const receipt = f.receipts.get(uid(100))!;
  if (field === "actor_id" || field === "team_id" || field === "board_id")
    receipt[field] = other;
  if (field === "digest_version") receipt.digest_version = 1;
  if (field === "keyed_digest") receipt.keyed_digest = Buffer.alloc(32, 9);
  if (field === "outcome") receipt.outcome = null;
  if (field === "changed-action") command.action.text = "different";
  f.query.mockClear();
  expect(await f.run(command)).toEqual({
    status: ["actor_id", "team_id", "board_id"].includes(field)
      ? "denied"
      : "conflict",
  });
  expect(sqls(f).at(-1)).toBe("ROLLBACK");
  expect(sqls(f).some((s) => s.startsWith("INSERT") || s === "COMMIT")).toBe(
    false,
  );
  expect(f.notify).toHaveBeenCalledTimes(1);
});
it.each(["undo", "redo"])(
  "CMD-H03/%s distinguishes missing, pruned and expired history under scoped authority",
  async (kind) => {
    const f = fixture();
    const c = f.command({ kind, historyActionId: uid(88) });
    expect(await f.run(c)).toEqual({ status: "conflict" });
    f.state.pruned = true;
    expect(await f.run(c)).toEqual({ status: "history-expired" });
    f.histories.set(uid(88), {
      inverse_state: { fields: [] },
      dependency_heads: {},
      expires_at: new Date("2026-01-01"),
      server_time: new Date("2026-01-01"),
    });
    expect(await f.run(c)).toEqual({ status: "history-expired" });
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.receipts.size).toBe(0);
    expect(sqls(f).at(-1)).toBe("ROLLBACK");
  },
);
it("CMD-H04 undoes and redoes actual colour history, advancing revisions while restoring logical heads", async () => {
  const f = fixture();
  f.seed();
  const original = await f.run(
    f.command(
      { kind: "set-sticky-colour", id: target, colour: "blue" },
      f.conditions(target, ["colour"]),
    ),
  );
  expect(original.status).toBe("committed");
  const historyActionId = historyId(original);
  f.query.mockClear();
  f.notify.mockClear();
  const undo = await f.run(
    f.command(
      { kind: "undo", historyActionId },
      f.conditions(target, ["colour"]),
      { operationId: uid(101) },
    ),
  );
  expect(undo).toMatchObject({
    status: "committed",
    affectedIds: [target],
    eventCursor: "8",
    committedRevisions: [{ id: target, revision: "3" }],
  });
  expect(f.objects.get(target)!.colour).toBe("yellow");
  expect(f.heads.get(`${target}:colour`)).toMatchObject({
    revision: "3",
    logical_head: oldHead,
  });
  expect(f.redo).toEqual([historyActionId]);
  const redo = await f.run(
    f.command(
      { kind: "redo", historyActionId },
      f.conditions(target, ["colour"]),
      { operationId: uid(102) },
    ),
  );
  expect(redo).toMatchObject({
    status: "committed",
    eventCursor: "9",
    committedRevisions: [{ id: target, revision: "4" }],
  });
  expect(f.objects.get(target)!.colour).toBe("blue");
  expect(f.heads.get(`${target}:colour`)).toMatchObject({
    revision: "4",
    logical_head: historyActionId,
  });
  expect(f.redo).toEqual([]);
  expect(f.notify).toHaveBeenCalledTimes(2);
  expect(f.events.at(-1)).toMatchObject({
    operationId: uid(102),
    upserts: [expect.objectContaining({ id: target, colour: "blue" })],
  });
});
it("CMD-H05 undoes real translated geometry and refuses changed size dependencies", async () => {
  const f = fixture();
  f.seed();
  const result = await f.run(
    f.command(
      {
        kind: "transform-selection",
        ids: [target],
        transform: { type: "translate", dx: 8, dy: 12 },
      },
      f.conditions(target, ["position", "size"]),
    ),
  );
  expect(result.status).toBe("committed");
  const historyActionId = historyId(result);
  f.heads.get(`${target}:size`)!.logical_head = other;
  const c = () =>
    f.command(
      { kind: "undo", historyActionId },
      f.conditions(target, ["position"]),
      { operationId: uid(101) },
    );
  expect(await f.run(c())).toEqual({ status: "conflict" });
  expect(f.objects.get(target)).toMatchObject({ x: 32, y: 60 });
  f.heads.get(`${target}:size`)!.logical_head = oldHead;
  expect(await f.run(c())).toMatchObject({
    status: "committed",
    eventCursor: "8",
    affectedIds: [target],
  });
  expect(f.objects.get(target)).toMatchObject({ x: 24, y: 48, version: "3" });
  expect(f.heads.get(`${target}:position`)!.logical_head).toBe(oldHead);
  expect(f.redo).toEqual([historyActionId]);
});
it("CMD-H06 refuses non-top redo and stale undo preconditions without changing heads", async () => {
  const f = fixture();
  f.seed();
  const result = await f.run(
    f.command(
      { kind: "set-sticky-colour", id: target, colour: "blue" },
      f.conditions(target, ["colour"]),
    ),
  );
  const historyActionId = historyId(result);
  expect(
    await f.run(
      f.command(
        { kind: "redo", historyActionId },
        f.conditions(target, ["colour"]),
        { operationId: uid(101) },
      ),
    ),
  ).toEqual({ status: "conflict" });
  expect(
    await f.run(
      f.command(
        { kind: "undo", historyActionId },
        [{ id: target, field: "colour", revision: "1", head: oldHead }],
        { operationId: uid(102) },
      ),
    ),
  ).toEqual({ status: "conflict" });
  expect(f.objects.get(target)).toMatchObject({ colour: "blue", version: "2" });
  expect(f.receipts.size).toBe(1);
  expect(f.notify).toHaveBeenCalledTimes(1);
});
it.each(["fields", "dependency_heads", "legacyRoutes"])(
  "CMD-H07/%s rejects corrupt retained history without a partial inverse publication",
  async (field) => {
    const f = fixture();
    f.seed();
    const result = await f.run(
      f.command(
        { kind: "set-sticky-colour", id: target, colour: "blue" },
        f.conditions(target, ["colour"]),
      ),
    );
    const historyActionId = historyId(result);
    const h = f.histories.get(historyActionId)!;
    if (field === "fields")
      h.inverse_state.fields = [
        {
          key: `not-a-kind:${target}:colour`,
          beforeHead: oldHead,
          afterHead: historyActionId,
          before: "yellow",
          after: "blue",
        },
      ];
    if (field === "dependency_heads")
      h.dependency_heads = { [`sticky:${target}:colour`]: "not-a-uuid" };
    if (field === "legacyRoutes") h.inverse_state.legacyRoutes = ["not-a-uuid"];
    expect(
      await f.run(
        f.command(
          { kind: "undo", historyActionId },
          f.conditions(target, ["colour"]),
          { operationId: uid(101) },
        ),
      ),
    ).toEqual({ status: "conflict" });
    expect(f.objects.get(target)).toMatchObject({
      colour: "blue",
      version: "2",
    });
    expect(f.receipts.size).toBe(1);
    expect(sqls(f).at(-1)).toBe("ROLLBACK");
    expect(f.notify).toHaveBeenCalledTimes(1);
  },
);
it("CMD-H09 undo creation retains identity and redo restores monotonic versions and original creation head", async () => {
  const f = fixture();
  const result = await f.run(f.command(create()));
  const id = historyId(result);
  const fields = ["position", "size", "text", "colour", "lifecycle"];
  f.state.held = true;
  expect(
    await f.run(
      f.command(
        { kind: "undo", historyActionId: id },
        f.conditions(target, fields),
        { operationId: uid(101) },
      ),
    ),
  ).toEqual({ status: "conflict" });
  expect(f.objects.has(target)).toBe(true);
  f.state.held = false;
  expect(
    await f.run(
      f.command(
        { kind: "undo", historyActionId: id },
        f.conditions(target, fields),
        { operationId: uid(101) },
      ),
    ),
  ).toMatchObject({
    status: "committed",
    eventCursor: "8",
    committedRevisions: [{ id: target, revision: "2" }],
  });
  expect(f.objects.has(target)).toBe(false);
  expect(f.retained.get(target)).toMatchObject({
    creation_id: id,
    revision: "2",
  });
  expect(
    await f.run(
      f.command({ kind: "redo", historyActionId: id }, [], {
        operationId: uid(102),
      }),
    ),
  ).toMatchObject({
    status: "committed",
    eventCursor: "9",
    committedRevisions: [{ id: target, revision: "3" }],
  });
  expect(f.retained.size).toBe(0);
  expect(f.objects.get(target)).toMatchObject({
    text: "note",
    version: "3",
    x: 24,
    y: 48,
  });
  for (const field of fields)
    expect(f.heads.get(`${target}:${field}`)).toMatchObject({
      revision: "3",
      logical_head: id,
    });
  expect(f.redo).toEqual([]);
  expect(f.notify).toHaveBeenCalledTimes(3);
  expect(sqls(f).at(-1)).toBe("COMMIT");
});
it("CMD-H08 settles removed text intent as conflict only with real retained identity and no lease", async () => {
  const f = fixture();
  f.retained.set(target, { object_id: target, kind: "sticky", revision: "2" });
  expect(
    await f.run(
      f.command({ kind: "replace-text", id: target, text: "late" }, [
        { id: target, field: "text", revision: "1", head: oldHead },
      ]),
    ),
  ).toEqual({ status: "conflict" });
  expect(
    sqls(f).some((s) =>
      s.startsWith("SELECT 1 FROM public.canvas_retained_group_ids r"),
    ),
  ).toBe(true);
  expect(f.receipts.size).toBe(0);
  expect(f.notify).not.toHaveBeenCalled();
  expect(sqls(f).at(-1)).toBe("ROLLBACK");
  expect(board).toBe(f.origin.boardId);
});
