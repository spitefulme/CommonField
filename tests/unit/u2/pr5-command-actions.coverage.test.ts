import { afterEach, beforeAll, expect, it } from "vitest";
import {
  reportAssertions,
  actualLayout,
  board,
  expectCommitted,
  fixture,
  hash,
  link,
  oldHead,
  other,
  proof,
  sqls,
  target,
  uid,
} from "./pr5-command-fixture.js";
afterEach(reportAssertions);
let layout: Awaited<ReturnType<typeof actualLayout>>;
beforeAll(async () => {
  layout = await actualLayout();
});
const sticky = () => ({
  kind: "create-sticky",
  id: target,
  text: "new note",
  position: { x: 24, y: 48 },
  colour: "pink",
});
const connector = () => ({
  id: link,
  start: { kind: "attached", objectId: target, anchor: { x: 1, y: 0.5 } },
  end: { kind: "attached", objectId: other, anchor: { x: 0, y: 0.5 } },
  route: "straight",
  bends: [],
  zOrderKey: "3",
  width: 1.5,
  style: "solid",
  startTip: "none",
  endTip: "open-arrow",
  lineJumps: false,
});

it("CMD-A01 creates a sticky with exact geometry, copied heads, durable payload and notification", async () => {
  const f = fixture();
  const result = await f.run(f.command(sticky()));
  expectCommitted(f, result, [target]);
  expect(f.objects.get(target)).toMatchObject({
    text: "new note",
    x: 24,
    y: 48,
    width: 200,
    height: 200,
    colour: "pink",
    version: "1",
  });
  expect(
    f.query.mock.calls.find(([s]) =>
      s.startsWith("INSERT INTO public.stickies"),
    )?.[1],
  ).toEqual([target, board, "new note", "1", 24, 48, 800, 800, "pink"]);
  expect([...f.heads.values()]).toHaveLength(5);
  const h = f.histories.values().next().value!;
  expect(h.inverse_state.copies!.members).toEqual([
    expect.objectContaining({ id: target, kind: "sticky", text: "new note" }),
  ]);
  expect(f.events[0]!.upserts[0]).toMatchObject({
    id: target,
    text: "new note",
    colour: "pink",
  });
});
it("CMD-A02 creates real font-shaped text and journals creation lineage", async () => {
  const f = fixture();
  f.origin.textLayout = layout;
  const action = {
    kind: "create-object",
    id: target,
    kindOfObject: "text",
    text: "Text",
    position: { x: 24, y: 48 },
    width: 200,
  };
  const result = await f.run(f.command(action));
  expectCommitted(f, result, [target]);
  expect(f.events[0]!.upserts[0]).toMatchObject({
    id: target,
    kind: "text",
    text: "Text",
    width: 200,
    height: 24,
  });
  expect(
    f.histories.values().next().value!.inverse_state.creation,
  ).toMatchObject({
    target,
    head: expect.any(String),
    predecessor: expect.any(String),
  });
});
it("CMD-A03 creates an attached connector with guarded endpoint heads and allocated order", async () => {
  const f = fixture();
  f.seed();
  f.seed(other);
  const p = [
    ...f.conditions(target, ["position", "size", "lifecycle"]),
    ...f.conditions(other, ["position", "size", "lifecycle"]),
  ];
  const result = await f.run(
    f.command({ kind: "create-connector", connector: connector() }, p),
  );
  expectCommitted(f, result, [link]);
  expect(f.events[0]!.upserts[0]).toMatchObject({
    ...connector(),
    zOrderKey: "8",
    version: "1",
  });
  expect(f.histories.values().next().value!.dependency_heads).toEqual({
    [`sticky:${target}:position`]: oldHead,
    [`sticky:${target}:size`]: oldHead,
    [`sticky:${other}:position`]: oldHead,
    [`sticky:${other}:size`]: oldHead,
    [`sticky:${target}:lifecycle`]: oldHead,
    [`sticky:${other}:lifecycle`]: oldHead,
  });
});
it("CMD-A04 promotes a connector and records exact previous and new scene ordering", async () => {
  const f = fixture();
  f.seed(link, "connector", { ...connector(), sceneRank: "0" });
  expectCommitted(
    f,
    await f.run(
      f.command(
        { kind: "reorder-connector", id: link, zOrderKey: "6" },
        f.conditions(link, ["zOrderKey"]),
      ),
    ),
    [link],
  );
  expect(f.objects.get(link)).toMatchObject({ zOrderKey: "6", sceneRank: "9" });
  expect(
    f.histories.values().next().value!.inverse_state.fields![0],
  ).toMatchObject({
    before: { key: "3", rank: "0" },
    after: { key: "6", rank: "9" },
  });
});
it("CMD-A05 edits connector appearance without replacing executor or guards", async () => {
  const f = fixture();
  f.seed(link, "connector", connector());
  expectCommitted(
    f,
    await f.run(
      f.command(
        {
          kind: "edit-connector",
          id: link,
          change: { field: "appearance", style: "dashed" },
        },
        f.conditions(link, ["style"]),
      ),
    ),
    [link],
  );
  expect(f.events[0]!.upserts[0]).toMatchObject({ style: "dashed" });
  expect(
    f.histories.values().next().value!.inverse_state.fields![0],
  ).toMatchObject({
    key: `connector:${link}:style`,
    before: "solid",
    after: "dashed",
  });
});
it("CMD-A06 changes sticky colour with exact field head and inverse state", async () => {
  const f = fixture();
  f.seed();
  expectCommitted(
    f,
    await f.run(
      f.command(
        { kind: "set-sticky-colour", id: target, colour: "blue" },
        f.conditions(target, ["colour"]),
      ),
    ),
    [target],
  );
  expect(f.objects.get(target)).toMatchObject({ colour: "blue", version: "2" });
  expect(
    f.histories.values().next().value!.inverse_state.fields![0],
  ).toMatchObject({ before: "yellow", after: "blue", beforeHead: oldHead });
});
it.each(["translate", "resize"])(
  "CMD-A07/%s transforms with real geometry and guards",
  async (type) => {
    const f = fixture();
    f.seed();
    f.origin.textLayout = layout;
    const transform =
      type === "translate"
        ? { type, dx: 8, dy: 12 }
        : { type, anchor: { x: 24, y: 48 }, scale: 2 };
    expectCommitted(
      f,
      await f.run(
        f.command(
          { kind: "transform-selection", ids: [target], transform },
          f.conditions(target, ["position", "size"]),
        ),
      ),
      [target],
    );
    expect(f.objects.get(target)).toMatchObject(
      type === "translate"
        ? { x: 32, y: 60, width: 200, height: 200 }
        : { x: 24, y: 48, width: 400, height: 400 },
    );
    const fields = f.histories.values().next().value!.inverse_state.fields!;
    expect(fields).toHaveLength(type === "translate" ? 1 : 2);
    expect(fields[0]).toMatchObject({
      key: `sticky:${target}:position`,
      before: { x: 24, y: 48 },
    });
  },
);
it("CMD-A08 replaces sticky text only with submitted current lease proof", async () => {
  const f = fixture();
  f.seed();
  expectCommitted(
    f,
    await f.run(
      f.command(
        { kind: "replace-text", id: target, text: "changed" },
        f.conditions(target, ["text"]),
        { leases: [f.lease] },
      ),
    ),
    [target],
  );
  expect(f.events[0]!.upserts[0]).toMatchObject({
    text: "changed",
    version: "2",
  });
  expect(
    sqls(f).filter((s) => s.startsWith("SELECT token_digest")),
  ).toHaveLength(2);
  expect(
    f.histories.values().next().value!.inverse_state.fields![0],
  ).toMatchObject({ before: "before", after: "changed" });
});
it("CMD-A09 duplicates selected sticky preserving text and offset and creation heads", async () => {
  const f = fixture();
  f.seed();
  expectCommitted(
    f,
    await f.run(
      f.command(
        {
          kind: "duplicate",
          ids: [target],
          newIds: [{ sourceId: target, newId: other }],
        },
        f.conditions(target, [
          "position",
          "size",
          "text",
          "colour",
          "lifecycle",
        ]),
      ),
    ),
    [other],
  );
  expect(f.objects.get(other)).toMatchObject({
    text: "before",
    x: 48,
    y: 72,
    colour: "yellow",
    version: "1",
  });
  expect(
    f.histories.values().next().value!.inverse_state.copies!.members[0],
  ).toMatchObject({ id: other, x: 48, y: 72 });
});
it("CMD-A10 deletes selected sticky retaining revision, exact original heads and tombstone event", async () => {
  const f = fixture();
  f.seed();
  expectCommitted(
    f,
    await f.run(
      f.command(
        { kind: "delete", ids: [target] },
        f.conditions(target, [
          "position",
          "size",
          "text",
          "colour",
          "lifecycle",
        ]),
      ),
    ),
    [target],
  );
  expect(f.objects.has(target)).toBe(false);
  expect(f.events[0]!.upserts).toEqual([]);
  expect(f.events[0]!.deletions).toEqual([
    { id: target, boardId: board, kind: "sticky", revision: "2" },
  ]);
  expect(f.retained.get(target)).toMatchObject({
    revision: "2",
    field_revisions: {
      position: "2",
      size: "2",
      text: "2",
      colour: "2",
      lifecycle: "2",
    },
  });
  expect(
    f.histories.values().next().value!.inverse_state.copies!.originalHeads![
      target
    ]!.colour,
  ).toBe(oldHead);
});
it.each([
  "nonce",
  "session",
  "membership",
  "connection",
  "tabProof",
  "revision",
  "renewal",
])(
  "CMD-A11/%s refuses real authority or lifecycle fence without notification",
  async (fault) => {
    const f = fixture();
    const c = f.command(sticky());
    if (fault === "nonce") f.state.nonce = "wrong";
    if (fault === "session") f.state.session = false;
    if (fault === "membership") f.state.membership = false;
    if (fault === "connection") f.state.connection = uid(99);
    if (fault === "tabProof") c.tabProof = "wrong";
    if (fault === "revision") f.state.revision = "2";
    if (fault === "renewal") f.state.renewal = false;
    expect(await f.run(c)).toEqual({
      status: fault === "revision" ? "conflict" : "denied",
    });
    expect(sqls(f).at(-1)).toBe("ROLLBACK");
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.objects.size).toBe(0);
    expect(f.receipts.size).toBe(0);
  },
);
it.each([
  "collision",
  "extra-precondition",
  "invalid-text",
  "layout-unavailable",
  "missing-colour-head",
  "stale-head",
  "duplicate-selection",
  "unknown-target",
  "missing-lease",
  "bad-lease-token",
])(
  "CMD-A12/%s rejects handler preconditions without durable publication",
  async (fault) => {
    const f = fixture();
    let c = f.command(sticky());
    let status = "conflict";
    if (fault === "collision") f.state.collision = true;
    if (fault === "extra-precondition")
      c.preconditions = [
        { id: target, field: "colour", revision: "1", head: oldHead },
      ];
    if (fault === "invalid-text") c.action.text = "\u0000";
    if (fault === "layout-unavailable")
      c = f.command({
        kind: "create-object",
        id: target,
        kindOfObject: "text",
        text: "Text",
        position: { x: 24, y: 48 },
        width: 200,
      });
    if (["missing-colour-head", "stale-head"].includes(fault)) {
      f.seed();
      c = f.command(
        { kind: "set-sticky-colour", id: target, colour: "blue" },
        f.conditions(target, ["colour"]),
      );
      if (fault === "missing-colour-head") f.heads.delete(`${target}:colour`);
      else c.preconditions[0]!.revision = "2";
    }
    if (["duplicate-selection", "unknown-target"].includes(fault)) {
      f.seed();
      c = f.command({
        kind: "transform-selection",
        ids: fault === "duplicate-selection" ? [target, target] : [other],
        transform: { type: "translate", dx: 8, dy: 0 },
      });
    }
    if (["missing-lease", "bad-lease-token"].includes(fault)) {
      f.seed();
      c = f.command(
        { kind: "replace-text", id: target, text: "changed" },
        f.conditions(target, ["text"]),
        fault === "bad-lease-token"
          ? { leases: [{ ...f.lease, token: proof }] }
          : {},
      );
      status = "denied";
    }
    expect(await f.run(c)).toEqual({ status });
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
    expect(f.receipts.size).toBe(0);
    expect(sqls(f).at(-1)).toBe("ROLLBACK");
  },
);
it.each(["23503", "23505", "23514", "XX000"])(
  "CMD-A13/%s distinguishes constraint conflict from generic failure",
  async (code) => {
    const f = fixture();
    const error = Object.assign(new Error("boundary failure"), { code });
    f.state.queryError = { match: "INSERT INTO public.stickies", error };
    if (code === "XX000")
      await expect(f.run(f.command(sticky()))).rejects.toBe(error);
    else
      expect(await f.run(f.command(sticky()))).toEqual({ status: "conflict" });
    expect(sqls(f).at(-1)).toBe("ROLLBACK");
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.objects.size).toBe(0);
  },
);
it("CMD-A14 propagates uncertain COMMIT and never issues misleading rollback or callback", async () => {
  const f = fixture();
  const error = Object.assign(new Error("commit acknowledgement lost"), {
    code: "23505",
  });
  f.state.commitError = error;
  await expect(f.run(f.command(sticky()))).rejects.toBe(error);
  expect(sqls(f).at(-1)).toBe("COMMIT");
  expect(sqls(f)).not.toContain("ROLLBACK");
  expect(f.notify).not.toHaveBeenCalled();
  expect(f.receipts.size).toBe(1);
});
it("CMD-A15 suppresses notification when local origin is lost just after successful COMMIT", async () => {
  const f = fixture();
  f.state.onQuery = (s) => {
    if (s === "COMMIT") f.state.current = false;
  };
  expect(await f.run(f.command(sticky()))).toEqual({ status: "denied" });
  expect(sqls(f).at(-1)).toBe("COMMIT");
  expect(f.receipts.size).toBe(1);
  expect(f.notify).not.toHaveBeenCalled();
});
it("CMD-A16 denies final connection replacement and rolls back journal and event", async () => {
  const f = fixture();
  f.state.onQuery = (s) => {
    if (s.startsWith("INSERT INTO public.canvas_board_events"))
      f.state.connection = uid(99);
  };
  expect(await f.run(f.command(sticky()))).toEqual({ status: "denied" });
  expect(f.events).toEqual([]);
  expect(f.receipts.size).toBe(0);
  expect(sqls(f).at(-1)).toBe("ROLLBACK");
  expect(f.notify).not.toHaveBeenCalled();
});
it("CMD-A17 malformed commands and mismatched board fail before BEGIN", async () => {
  const f = fixture();
  expect(await f.run({})).toEqual({ status: "conflict" });
  expect(await f.run({ ...f.command(sticky()), boardId: other })).toEqual({
    status: "denied",
  });
  expect(f.query).not.toHaveBeenCalled();
});
it.each(["duplicate", "delete"])(
  "CMD-A19/%s processes sticky, actual-shaped text and internal connector as a group",
  async (kind) => {
    const f = fixture();
    f.origin.textLayout = layout;
    f.seed();
    f.seed(other, "text", { height: 24 });
    f.seed(link, "connector", connector());
    const p = [
      ...f.conditions(target, [
        "position",
        "size",
        "text",
        "colour",
        "lifecycle",
      ]),
      ...f.conditions(other, ["position", "size", "text", "lifecycle"]),
      ...f.conditions(link, [
        "endpoints",
        "route",
        "bends",
        "width",
        "style",
        "startTip",
        "endTip",
        "lineJumps",
        "zOrderKey",
        "lifecycle",
      ]),
    ];
    const ids = [uid(20), uid(21), uid(22)];
    const action =
      kind === "delete"
        ? { kind, ids: [target, other] }
        : {
            kind,
            ids: [target, other],
            newIds: [target, other, link].map((sourceId, i) => ({
              sourceId,
              newId: ids[i],
            })),
          };
    const result = await f.run(f.command(action, p));
    expect(result).toMatchObject({
      status: "committed",
      affectedIds: kind === "delete" ? [target, other, link] : ids,
      eventCursor: "7",
    });
    const h = f.histories.values().next().value!.inverse_state.copies!;
    expect(h.members.map((m) => m.kind)).toEqual([
      "sticky",
      "text",
      "connector",
    ]);
    if (kind === "duplicate") {
      expect(f.objects.get(ids[0]!)).toMatchObject({
        x: 48,
        y: 72,
        text: "before",
      });
      expect(f.objects.get(ids[1]!)).toMatchObject({
        x: 424,
        y: 72,
        text: "before",
        width: 200,
      });
      expect(f.objects.get(ids[2]!)).toMatchObject({
        start: { objectId: ids[0] },
        end: { objectId: ids[1] },
        zOrderKey: "4",
      });
      expect(f.events[0]!.upserts).toHaveLength(3);
    } else {
      expect(f.objects.size).toBe(0);
      expect(f.retained.size).toBe(3);
      expect(f.events[0]!.deletions.map((d) => d.id)).toEqual([
        link,
        other,
        target,
      ]);
      expect(h.originalHeads![link]!.endpoints).toBe(oldHead);
    }
    expect(f.notify).toHaveBeenCalledOnce();
    expect(sqls(f).at(-1)).toBe("COMMIT");
  },
);
it("CMD-A18 strict boundary adapter rejects unknown SQL and session impostors", async () => {
  const f = fixture();
  await expect(f.query("SELECT unknown_private_source")).rejects.toThrow(
    "PR5 unexpected SQL",
  );
  f.origin.sessionDigest.set(hash("impostor"));
  await expect(f.run(f.command(sticky()))).rejects.toThrow();
  expect(sqls(f).at(-1)).toBe("ROLLBACK");
  expect(f.notify).not.toHaveBeenCalled();
});
