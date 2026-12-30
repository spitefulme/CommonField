import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import argon2 from "argon2";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Locator, type Page } from "@playwright/test";
import type { WebSocket } from "ws";
import { createApp } from "../../../src/server/app.js";

const layoutHold = vi.hoisted(() => ({ release: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: (async (...args: Parameters<typeof actual.readFile>) => {
    if (typeof args[0] === "string" && args[0].includes("dist/web/text-layout/")) await layoutHold.release?.();
    return actual.readFile(...args);
  }) as typeof actual.readFile };
});

const socket = process.env.COMMONFIELD_U4_TEST_SOCKET;
const origin = "http://127.0.0.1:4412";
async function backToBoardLibrary(page: Page) {
  // A back/forward-cache restore does not emit a new load event.
  await page.evaluate(() => history.back());
  await browserExpect(page).toHaveURL(`${origin}/`);
  await browserExpect(page.getByRole("heading", { name: "Your boards" })).toBeVisible();
}
const digest = (s: string) => createHash("sha256").update(s).digest();
const oldPassword = "Toy account password original";
const database = "commonfield_u4_fixture";

async function exerciseBoardAbout(page: Page, evidence: string) {
  const more = page.getByRole("button", { name: "More", exact: true });
  const menu = page.getByRole("menu", { name: "More actions" });
  const about = menu.getByRole("menuitem", { name: "About CommonField", exact: true });
  const dialog = page.getByRole("dialog", { name: "About CommonField", exact: true });
  const source = page.getByRole("link", { name: "Source code", exact: true });
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const boardUrl = page.url();

  await page.setViewportSize({ width: 1440, height: 900 });
  await browserExpect(source).toHaveCount(0);
  await more.focus();
  await page.keyboard.press("ArrowDown");
  await browserExpect(menu.getByRole("menuitem", { name: "Invite a member" })).toBeVisible();
  await browserExpect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await browserExpect(about).toBeVisible({ timeout: 3000 });
  await page.keyboard.press("End");
  await browserExpect(about).toBeFocused();
  await page.keyboard.press("Enter");
  await browserExpect(dialog).toBeVisible();
  await browserExpect(menu).toHaveCount(0);
  await browserExpect(source).toHaveAttribute("href", "https://github.com/spitefulme/CommonField");
  await browserExpect(source).toBeFocused();
  await verifyAboutNotices(dialog, page);
  await page.screenshot({ path: join(evidence, "about-1440.png") });
  await page.keyboard.press("Escape");
  await browserExpect(dialog).toHaveCount(0);
  await browserExpect(more).toBeFocused();
  await browserExpect(source).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 650 });
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    for (const target of [more, about]) {
      await browserExpect(target).toBeVisible();
      const box = await target.boundingBox();
      if (!box) throw new Error("Mobile board action is not visible");
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  } finally {
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await touch.detach();
  }
  await browserExpect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  expect(box!.y + box!.height).toBeLessThanOrEqual(650);
  await page.screenshot({ path: join(evidence, "about-320.png") });
  await close.click();
  await browserExpect(dialog).toHaveCount(0);
  await browserExpect(more).toBeFocused();
  expect(page.url()).toBe(boardUrl);
  await page.setViewportSize({ width: 320, height: 844 });
}

async function verifyAboutNotices(dialog: Locator, page: Page) {
  const notices = [
    ["AGPL license", "GNU AFFERO GENERAL PUBLIC LICENSE"],
    ["HarfBuzz and harfbuzzjs notices", "The harfbuzzjs project authors"],
    ["Inter font license", "SIL OPEN FONT LICENSE"],
    ["Lucide icon license", "Lucide"],
    ["Other browser dependency notices", "unicode-segmenter"],
  ] as const;
  for (const [name, text] of notices) {
    const link = dialog.getByRole("link", { name, exact: true });
    await page.keyboard.press("Tab");
    await browserExpect(link).toBeFocused();
    const href = await link.getAttribute("href");
    expect(href).toMatch(/^\//);
    const response = await page.request.get(`${origin}${href}`);
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).not.toContain("text/html");
    expect(await response.text()).toContain(text);
  }
  await page.keyboard.press("Tab");
  await browserExpect(dialog.getByRole("button", { name: "Close", exact: true })).toBeFocused();
}

// Never use ambient database settings. This suite requires a fresh, Unix-only fixture.
describe("Unit 4 isolated PostgreSQL", () => {
  let admin: Pool;
  let db: Pool;
  let operator: Pool;
  let independent: Pool;
  let app: ReturnType<typeof createApp>;
  let passwordHash: string;
  let beforeEditCommit: (() => Promise<void>) | undefined;
  const peers: WebSocket[] = [];
  afterEach(() => { for (const peer of peers.splice(0)) peer.terminate(); });
  beforeAll(async () => {
    const prefix = "/home/ubuntu/.hermes/cache/scratch/commonfield-u4-pg.";
    if (!socket || !socket.startsWith(prefix) || !/^[A-Za-z0-9]+$/.test(socket.slice(prefix.length)) ||
      await realpath(socket) !== socket || !(await stat(join(socket, ".s.PGSQL.5432"))).isSocket()) {
      throw new Error("Unit 4 requires an owned synthetic fixture socket");
    }
    if (Object.keys(process.env).some((key) => /^(PG[A-Z_]|DATABASE_URL$)/.test(key))) throw new Error("ambient database configuration denied");
    const config = { database, host: socket, port: 5432, ssl: false, connectionTimeoutMillis: 2000 };
    admin = new Pool({ ...config, user: "postgres" });
    const { rows: [proof] } = await admin.query("SELECT current_database() AS db, inet_server_addr() IS NULL AS local, current_setting('listen_addresses') AS listeners, to_regclass('public.boards') AS existing");
    if (proof?.db !== database || !proof.local || proof.listeners !== "" || proof.existing !== null) throw new Error("fixture is not a fresh Unix-only synthetic database");
    await admin.query("CREATE ROLE commonfield_app LOGIN NOINHERIT; CREATE ROLE commonfield_writer LOGIN NOINHERIT; CREATE ROLE commonfield_migration LOGIN NOINHERIT");
    for (const name of (await readdir("migrations")).filter((file) => file.endsWith(".sql")).sort()) {
      await admin.query(await readFile(join("migrations", name), "utf8"));
    }
    await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO commonfield_app;
      GRANT SELECT,UPDATE ON users,sessions TO commonfield_migration;
      GRANT SELECT,DELETE ON canvas_tabs TO commonfield_migration;
      REVOKE INSERT,UPDATE,DELETE ON writer_epoch FROM commonfield_app;
      UPDATE writer_epoch SET generation=7,owner_nonce='00000000-0000-4000-8000-000000000007'`);
    db = new Pool({ ...config, user: "commonfield_app" });
    independent = new Pool({ ...config, user: "commonfield_app" });
    operator = new Pool({ ...config, user: "commonfield_migration" });
    app = createApp(db, { publicOrigin: origin, writerGeneration: () => 7n, writerNonce: () => "00000000-0000-4000-8000-000000000007", receiptDigestKey: Buffer.alloc(32, 1), loginAttemptKey: Buffer.alloc(32, 2), beforeMutationCommit: async () => beforeEditCommit?.(), webRoot: join(process.cwd(), "dist/web") });
    await app.ready();
    passwordHash = await argon2.hash(oldPassword);
  }, 20_000);
  afterAll(async () => { await app?.close(); await db?.end(); await independent?.end(); await operator?.end(); await admin?.end(); });

  async function team(roles: readonly string[] = ["administrator", "member"]) {
    const teamId = randomUUID();
    const boardId = randomUUID();
    await admin.query("INSERT INTO teams(id,name) VALUES($1,'Synthetic team')", [teamId]);
    await admin.query("INSERT INTO boards(id,team_id,name) VALUES($1,$2,'Retained board')", [boardId, teamId]);
    const users = [];
    for (const role of roles) {
      const id = randomUUID();
      const email = `${id}@example.test`;
      const secret = randomUUID(), csrf = randomUUID();
      await admin.query("INSERT INTO users(id,email,display_name,password_hash) VALUES($1,$2,'Synthetic person',$3)", [id, email, passwordHash]);
      await admin.query("INSERT INTO memberships(id,team_id,user_id,role) VALUES($1,$2,$3,$4)", [randomUUID(), teamId, id, role]);
      await admin.query("INSERT INTO sessions(id_digest,user_id,csrf_digest,absolute_expires_at,idle_expires_at) VALUES($1,$2,$3,now()+interval '1 hour',now()+interval '1 hour')", [digest(secret), id, digest(csrf)]);
      users.push({ id, email, headers: { cookie: `commonfield_session=${secret}`, "x-csrf-token": csrf, origin } });
    }
    return { teamId, boardId, users: users as [typeof users[number], typeof users[number]] };
  }

  async function connectBoard(boardId: string, headers: { cookie: string; "x-csrf-token": string; origin: string }, node = app) {
    const url = `/api/teams/v1/boards/${boardId}/tabs`;
    const grant = await node.inject({ method: "POST", url, headers, payload: {} });
    expect(grant.statusCode).toBe(201);
    const frames: { type: string; commandProof?: string }[] = [];
    const closures: { code: number; reason: string }[] = [];
    const peer = await node.injectWS(`/ws/teams/v1/boards/${boardId}`, {
      headers: { ...headers, "sec-websocket-protocol": `teams-v1-dual-proof, commonfield-csrf.${headers["x-csrf-token"]}` },
    }, { onInit(ws) {
      peers.push(ws);
      ws.on("message", data => frames.push(JSON.parse(data.toString())));
      ws.on("close", (code, reason) => closures.push({ code, reason: reason.toString() }));
    } });
    const tabProof: string = grant.json().proof;
    peer.send(JSON.stringify({ type: "subscribe", tabProof }));
    await vi.waitFor(() => expect(frames[0]?.type).toBe("subscription.ready"));
    return { peer, frames, closures, tabProof, proof: frames[0]!.commandProof! };
  }

  async function connectLegacy(boardId: string, headers: Parameters<typeof connectBoard>[1], node = app, ordered = false) {
    const frames: { type: string }[] = [], closures: { code: number; reason: string }[] = [];
    const peer = await node.injectWS(`/ws/boards/${boardId}${ordered ? "?recovery=ordered" : ""}`, {
      headers: { ...headers, "sec-websocket-protocol": `commonfield-csrf.${headers["x-csrf-token"]}` },
    }, { onInit(ws) {
      peers.push(ws);
      ws.on("message", data => frames.push(JSON.parse(data.toString())));
      ws.on("close", (code, reason) => closures.push({ code, reason: reason.toString() }));
    } });
    await vi.waitFor(() => expect(frames[0]?.type).toBe("subscription.ready"));
    return { peer, frames, closures };
  }

  it("delivers and retires canonical and uppercase legacy board subscriptions consistently", async () => {
    const { boardId, teamId, users: [owner, member] } = await team();
    const socket = await connectLegacy(boardId.toUpperCase(), member.headers);
    const teamSocket = await connectBoard(boardId.toUpperCase(), member.headers);
    const tab = (await app.inject({ url: `/api/boards/${boardId}`, headers: owner.headers })).json().legacySpatialTab;
    expect((await app.inject({ method: "POST", url: `/api/boards/${boardId}/stickies`, headers: owner.headers,
      payload: { legacySpatialTab: tab, operationId: randomUUID(), text: "Scoped delivery", x: 0, y: 0, expectedVersion: 0 } })).statusCode).toBe(201);
    await vi.waitFor(() => expect(socket.frames.map(frame => frame.type)).toEqual(["subscription.ready", "sticky.committed"]));
    expect((await app.inject({ method: "DELETE", url: `/api/teams/${teamId.toUpperCase()}/members/${member.id.toUpperCase()}`, headers: owner.headers })).statusCode).toBe(204);
    expect(socket.closures).toEqual([{ code: 4403, reason: "membership_revoked" }]);
    await vi.waitFor(() => expect(teamSocket.closures).toEqual([{ code: 4403, reason: "membership_revoked" }]), { timeout: 2000 });
    const ownerSocket = await connectLegacy(boardId.toUpperCase(), owner.headers);
    expect((await app.inject({ method: "POST", url: `/api/teams/v1/boards/${boardId.toUpperCase()}/lifecycle`, headers: owner.headers,
      payload: { action: "delete", boardId, confirmedBoardId: boardId.toUpperCase(), expectedRevision: "0", operationId: randomUUID() } })).statusCode).toBe(200);
    await vi.waitFor(() => expect(ownerSocket.closures).toEqual([{ code: 1008, reason: "board_not_found" }]), { timeout: 2000 });
  });

  it("creates and renames as member; never changes identity or exposes another team's board", async () => {
    const { teamId, users: [owner, member] } = await team();
    const foreign = await team();
    expect((await app.inject({ url: "/api/session", headers: member.headers })).json()).toMatchObject({
      teams: [{ teamId, name: "Synthetic team", role: "member" }],
    });
    const boardId = randomUUID();
    const list = `/api/teams/v1/teams/${teamId}/boards`;
    const lifecycle = `/api/teams/v1/boards/${boardId}/lifecycle`;
    const post = (url: string, headers: typeof owner.headers, payload: object) => app.inject({ method: "POST", url, headers, payload });
    const created = await post(list, member.headers, { action: "create", operationId: randomUUID(), boardId, title: "  New board  " });
    expect(created.statusCode).toBe(201);
    const revision = created.json().committedLifecycleRevision;
    const sticky = randomUUID();
    await admin.query("INSERT INTO stickies(id,board_id,text,version) VALUES($1,$2,'Retained content',1)", [sticky, boardId]);
    const rename = { action: "rename", operationId: randomUUID(), boardId, expectedRevision: revision, title: "Renamed board" };
    const crossTenant = await post(lifecycle, foreign.users[0].headers, rename);
    expect(crossTenant.statusCode).toBe(404);
    expect(crossTenant.body).not.toContain("New board");
    expect((await post(lifecycle, member.headers, { ...rename, title: "😃".repeat(101) })).statusCode).toBe(422);
    expect((await post(lifecycle, member.headers, rename)).statusCode).toBe(200);
    expect((await app.inject({ url: list, headers: owner.headers })).json()).toEqual(expect.arrayContaining([expect.objectContaining({
      boardId, title: "Renamed board", preview: expect.arrayContaining([expect.objectContaining({ text: "Retained content" })]),
    })]));
    expect((await admin.query("SELECT b.id,b.team_id,b.name,s.text FROM boards b JOIN stickies s ON s.board_id=b.id WHERE b.id=$1", [boardId])).rows).toEqual([{ id: boardId, team_id: teamId, name: "Renamed board", text: "Retained content" }]);
  });

  it("protects the last administrator even with uppercase UUIDs", async () => {
    const { teamId, users: [owner] } = await team();
    const response = await app.inject({ method: "DELETE", url: `/api/teams/${teamId.toUpperCase()}/members/${owner.id.toUpperCase()}`, headers: owner.headers });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe("last_administrator");
    expect((await admin.query("SELECT status FROM memberships WHERE team_id=$1 AND user_id=$2", [teamId, owner.id])).rows).toEqual([{ status: "active" }]);
  });

  it("fences delayed spatial create, move and colour from an earlier board tab after restore", async () => {
    const { boardId, users: [owner] } = await team();
    const legacy = `/api/boards/${boardId}`;
    const stickyId = randomUUID(), newId = randomUUID();
    await admin.query("INSERT INTO stickies(id,board_id,text,version) VALUES($1,$2,'Retained',1)", [stickyId, boardId]);
    const snapshot = async () => (await app.inject({ url: legacy, headers: owner.headers })).json();
    const before = (await snapshot()).legacySpatialTab;
    const change = (kind: string, tab: unknown, version: number, x: number, color: string) => app.inject({
      method: kind === "create" ? "POST" : "PATCH", url: `${legacy}/stickies${kind === "create" ? "" : `/${stickyId}`}`, headers: owner.headers,
      payload: { operationKind: kind, operationId: randomUUID(), stickyId: kind === "create" ? newId : stickyId,
        text: "Retained", expectedVersion: version, x, y: 0, color, legacySpatialTab: tab },
    });
    const lifecycle = (action: string, expectedRevision: string) => app.inject({ method: "POST",
      url: `/api/teams/v1/boards/${boardId.toUpperCase()}/lifecycle`, headers: owner.headers,
      payload: { action, expectedRevision, operationId: randomUUID(), boardId: boardId.toUpperCase(), confirmedBoardId: boardId },
    });
    expect((await lifecycle("delete", "0")).statusCode).toBe(200);
    expect((await lifecycle("restore", "1")).statusCode).toBe(200);
    expect((await change("create", before, 0, 20, "yellow")).statusCode).toBe(409);
    expect((await change("position", before, 1, 5, "yellow")).statusCode).toBe(409);
    expect((await change("color", before, 1, 0, "pink")).statusCode).toBe(409);
    expect(await admin.query("SELECT id FROM stickies WHERE board_id=$1", [boardId]).then(r => r.rows)).toEqual([{ id: stickyId }]);
    const fresh = (await snapshot()).legacySpatialTab;
    expect(typeof fresh).toBe("string");
    expect(fresh).not.toBe(before);
    expect((await change("create", fresh, 0, 20, "yellow")).statusCode).toBe(201);
    expect((await change("position", fresh, 1, 5, "yellow")).statusCode).toBe(200);
    expect((await change("color", fresh, 2, 5, "pink")).statusCode).toBe(200);
    expect((await admin.query("SELECT x,color,version FROM stickies WHERE id=$1", [stickyId])).rows).toEqual([{ x: 5, color: "pink", version: "3" }]);
  });

  it("deletes and restores only as administrator with content-free original receipts and no recycled tabs", async () => {
    const { teamId, boardId, users: [owner, member] } = await team(["administrator", "administrator"]);
    const ordinary = await team();
    await admin.query("INSERT INTO memberships(id,team_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), teamId, ordinary.users[1].id]);
    const url = `/api/teams/v1/boards/${boardId}/lifecycle`;
    const boardUrl = `/api/boards/${boardId}`;
    const namespace = `/api/teams/v1/boards/${boardId}`;
    const request = (headers: typeof owner.headers, payload: object) => app.inject({ method: "POST", url, headers, payload });
    const tab = await app.inject({ method: "POST", url: `${namespace}/tabs`, headers: owner.headers, payload: {} });
    expect(tab.statusCode).toBe(201);
    const remove = { operationId: randomUUID(), action: "delete", boardId, expectedRevision: "0", confirmedBoardId: boardId };
    expect((await request(ordinary.users[1].headers, remove)).statusCode).toBe(404);
    const removed = await request(owner.headers, remove);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ status: "committed", operationId: remove.operationId, boardId, action: "delete", committedLifecycleRevision: "1", outcomeCode: "applied" });
    expect((await app.inject({ url: boardUrl, headers: owner.headers })).statusCode).toBe(404);
    expect((await app.inject({ url: `${namespace}/snapshot`, headers: owner.headers })).statusCode).toBe(404);
    expect((await admin.query("SELECT tab_id FROM canvas_tabs WHERE board_id=$1", [boardId])).rowCount).toBe(0);
    const status = `${namespace}/receipts/${remove.operationId}`;
    expect((await app.inject({ url: status, headers: member.headers })).statusCode).toBe(404);
    expect((await app.inject({ url: status, headers: owner.headers })).json()).toMatchObject({ state: "committed", receiptKind: "board-lifecycle", outcome: { action: "delete" } });
    const restore = { ...remove, operationId: randomUUID(), action: "restore", expectedRevision: "1" };
    expect((await request(owner.headers, restore)).statusCode).toBe(200);
    expect((await request(owner.headers, remove)).json()).toEqual({ ...removed.json(), status: "already-committed" });
    expect((await app.inject({ url: boardUrl, headers: owner.headers })).json()).toMatchObject({ id: boardId, name: "Retained board" });
  });

  it("orders an earlier committed edit before deletion, retires two sockets, and rejects a stale lease after restoration", async () => {
    const { boardId, users: [owner, member] } = await team();
    const base = `/api/teams/v1/boards/${boardId}`;
    const sticky = randomUUID();
    await admin.query("INSERT INTO stickies(id,board_id,text,version) VALUES($1,$2,'Before cut',1)", [sticky, boardId]);
    const a = await connectBoard(boardId, owner.headers);
    const b = await connectBoard(boardId, member.headers);
    const lease = await app.inject({ method: "POST", url: `${base}/leases`, headers: member.headers,
      payload: { action: "acquire", objectId: sticky, tabProof: b.proof } });
    expect(lease.statusCode).toBe(200);
    expect(Boolean(lease.json().proof)).toBe(true);
    const write = () => app.inject({ method: "PUT", url: `/api/boards/${boardId}/sticky`, headers: member.headers,
      payload: { expectedVersion: 1, text: "Earlier ordered edit", operationId: randomUUID(),
        legacyLease: { tabProof: b.proof, proof: lease.json().proof } } });
    let markEntered!: () => void, releaseEdit!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    const release = new Promise<void>(resolve => { releaseEdit = resolve; });
    beforeEditCommit = async () => { markEntered(); await release; };
    const remove = { action: "delete", operationId: randomUUID(), boardId, expectedRevision: "0", confirmedBoardId: boardId };
    const editPending = write().then(r => r);
    let deletePending;
    try {
      expect(await Promise.race([entered.then(() => "locked"), editPending.then(r => r.statusCode)])).toBe("locked");
      deletePending = app.inject({ method: "POST", url: `${base}/lifecycle`, headers: owner.headers, payload: remove }).then(r => r);
      await vi.waitFor(async () => {
        const { rows: [pending] } = await admin.query("SELECT count(*)::int AS total FROM pg_stat_activity WHERE datname=current_database() AND usename='commonfield_app' AND query LIKE '%restore_until>clock_timestamp() AS retained%' AND cardinality(pg_blocking_pids(pid))>0");
        expect(pending.total).toBe(1);
      }, { timeout: 700 });
    } finally { beforeEditCommit = undefined; releaseEdit(); }
    expect((await editPending).statusCode).toBe(200);
    expect((await deletePending).statusCode).toBe(200);
    await vi.waitFor(() => expect([...a.closures, ...b.closures]).toEqual([
      { code: 1008, reason: "board_not_found" }, { code: 1008, reason: "board_not_found" },
    ]));
    expect((await admin.query("SELECT text,version FROM stickies WHERE id=$1", [sticky])).rows).toEqual([{ text: "Earlier ordered edit", version: "2" }]);
    expect((await admin.query("SELECT 1 FROM canvas_text_leases WHERE board_id=$1", [boardId])).rowCount).toBe(0);
    expect((await app.inject({ method: "POST", url: `${base}/lifecycle`, headers: owner.headers,
      payload: { ...remove, action: "restore", operationId: randomUUID(), expectedRevision: "1" } })).statusCode).toBe(200);
    expect((await write()).statusCode).toBe(403);
    const fresh = await connectBoard(boardId, member.headers);
    expect(fresh.tabProof).not.toBe(b.tabProof);
  });

  it("refuses restoration after the stored deadline", async () => {
    const { boardId, users: [owner, member] } = await team();
    const base = `/api/teams/v1/boards/${boardId}`;
    const remove = { action: "delete", operationId: randomUUID(), boardId, expectedRevision: "0", confirmedBoardId: boardId };
    expect((await app.inject({ method: "POST", url: `${base}/lifecycle`, headers: owner.headers, payload: remove })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `${base}/tabs`, headers: member.headers, payload: {} })).statusCode).toBe(404);
    await admin.query("UPDATE boards SET restore_until=clock_timestamp() WHERE id=$1", [boardId]);
    expect((await app.inject({ method: "POST", url: `${base}/lifecycle`, headers: owner.headers,
      payload: { ...remove, action: "restore", operationId: randomUUID(), expectedRevision: "1" } })).statusCode).toBe(410);
    // Historical tombstone fixture only; no application purge operation exists.
    await admin.query("UPDATE boards SET purged_at=clock_timestamp() WHERE id=$1", [boardId]);
    const unavailable = await app.inject({ method: "POST", url: `${base}/lifecycle`, headers: owner.headers,
      payload: { ...remove, action: "restore", operationId: randomUUID(), expectedRevision: "1" } });
    expect(unavailable.statusCode).toBe(404);
    expect(unavailable.body).not.toContain("Retained board");
    expect((await app.inject({ url: `${base}/receipts/${remove.operationId}`, headers: owner.headers })).statusCode).toBe(404);
  });

  it("does not emit a legacy protected payload to a session revoked before delivery", async () => {
    const { boardId, users: [owner, member] } = await team();
    const legacy = `/api/boards/${boardId}/stickies`;
    const frames: { type: string }[] = [];
    const closures: number[] = [];
    const socket = await app.injectWS(`/ws/boards/${boardId}`, {
      headers: { ...owner.headers, "sec-websocket-protocol": `commonfield-csrf.${owner.headers["x-csrf-token"]}` },
    }, { onInit(ws) {
      peers.push(ws);
      ws.on("message", frame => frames.push(JSON.parse(frame.toString())));
      ws.on("close", code => closures.push(code));
    } });
    await vi.waitFor(() => expect(frames.map(frame => frame.type)).toEqual(["subscription.ready"]));
    const legacySpatialTab = (await app.inject({ url: `/api/boards/${boardId}`, headers: member.headers })).json().legacySpatialTab;
    beforeEditCommit = async () => { await admin.query("UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1", [owner.id]); };
    try {
      const write = await app.inject({ method: "POST", url: legacy, headers: member.headers,
        payload: { legacySpatialTab, operationId: randomUUID(), text: "Do not deliver after revocation", expectedVersion: 0, x: 10, y: 20, color: "yellow" } });
      expect(write.statusCode).toBe(201);
      await vi.waitFor(() => expect(closures).toEqual([4401]), { timeout: 2000 });
      expect(frames.map(frame => frame.type)).toEqual(["subscription.ready"]);
    } finally { beforeEditCommit = undefined; socket.terminate(); }
  });

  it("serializes two independent content writers without upgrading conflicting shared board locks", async () => {
    const { boardId, users } = await team();
    const tabs = await Promise.all(users.map(async ({ headers }) => (await app.inject({ url: `/api/boards/${boardId}`, headers })).json().legacySpatialTab));
    const blocker = await admin.connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM boards WHERE id=$1 FOR UPDATE", [boardId]);
    const edits = Promise.all(users.map(({ headers }, i) => app.inject({ method: "POST", url: `/api/boards/${boardId}/stickies`,
      headers, payload: { legacySpatialTab: tabs[i], operationId: randomUUID(), text: `Synthetic note ${i}`, expectedVersion: 0, x: i * 10, y: 20, color: "yellow" } })));
    try {
      await vi.waitFor(async () => {
        const { rows: [pending] } = await admin.query("SELECT count(*)::int AS total FROM pg_stat_activity WHERE datname=current_database() AND usename='commonfield_app' AND query LIKE 'SELECT b.team_id,b.lifecycle_revision FROM boards%' AND cardinality(pg_blocking_pids(pid))>0");
        expect(pending.total).toBe(2);
      }, { timeout: 700 });
    } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    expect((await edits).map(edit => edit.statusCode)).toEqual([201, 201]);
  });

  it("serializes mutual administrator removals and protects the remaining administrator", async () => {
    const { teamId, users: [left, right] } = await team(["administrator", "administrator"]);
    const remove = (actor: typeof left, target: typeof right) => app.inject({ method: "DELETE", url: `/api/teams/${teamId}/members/${target.id}`, headers: actor.headers });
    expect((await Promise.all([remove(left, right), remove(right, left)])).map(x => x.statusCode).sort()).toEqual([204, 404]);
    const active = (await admin.query("SELECT user_id FROM memberships WHERE team_id=$1 AND role='administrator' AND status='active'", [teamId])).rows;
    expect(active).toHaveLength(1);
    const remaining = active[0].user_id === left.id ? left : right;
    const refused = await remove(remaining, remaining);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("last_administrator");
  });

  it("charges normalized existing and unknown login attempts atomically before further credential checks", async () => {
    const { users: [owner] } = await team();
    const unknown = `${randomUUID()}@example.test`;
    const login = (email: string, password: string) => app.inject({ method: "POST", url: "/api/login", headers: { origin }, payload: { email, password } });
    const existingResults = await Promise.all(Array.from({ length: 5 }, (_, i) => login(i % 2 === 0 ? owner.email : owner.email.toUpperCase(), "wrong")));
    const unknownResults = await Promise.all(Array.from({ length: 5 }, () => login(unknown, "wrong")));
    const blocked = await login(owner.email, oldPassword);
    for (const result of [...existingResults, ...unknownResults, blocked, await login(unknown, oldPassword)]) {
      expect(result.statusCode).toBe(401);
      expect(result.json()).toEqual({ code: "authentication_denied" });
      expect(result.headers["set-cookie"]).toBeUndefined();
    }
    expect((await admin.query("SELECT count(*)::int AS total FROM sessions WHERE user_id=$1", [owner.id])).rows[0].total).toBe(1);
    const bucket = (email: string) => createHmac("sha256", Buffer.alloc(32, 2)).update("login-identity/v1\0").update(email).digest();
    expect((await admin.query("SELECT attempts FROM login_attempt_limits WHERE bucket IN ($1,$2) ORDER BY attempts", [bucket(owner.email), bucket(unknown)])).rows)
      .toEqual([{ attempts: 5 }, { attempts: 5 }]);
    await admin.query("UPDATE login_attempt_limits SET expires_at=clock_timestamp() WHERE bucket=$1", [bucket(owner.email)]);
    expect((await login(owner.email, oldPassword)).statusCode).toBe(200);
    expect((await admin.query("SELECT attempts FROM login_attempt_limits WHERE bucket=$1", [bucket(owner.email)])).rows).toEqual([{ attempts: 1 }]);
  });

  it("shares the global sign-in budget between independent pools and identities", async () => {
    const { users } = await team();
    const config = { loginAttemptKey: Buffer.alloc(32, 2), loginLimits: { identityLimit: 5, identitySeconds: 900, globalLimit: 1, globalSeconds: 60 },
      writerGeneration: () => 7n, writerNonce: () => "00000000-0000-4000-8000-000000000007" };
    const connections = [createApp(db, config), createApp(independent, config)];
    await admin.query("UPDATE login_attempt_limits SET expires_at=clock_timestamp() WHERE octet_length(bucket)=0");
    try {
      const outcomes = await Promise.all(connections.map((node, i) => node.inject({ method: "POST", url: "/api/login",
        payload: { email: users[i]!.email, password: oldPassword } })));
      expect(outcomes.map(r => r.statusCode).sort()).toEqual([200, 401]);
      const denied = outcomes.find(r => r.statusCode === 401)!;
      expect(denied.json()).toEqual({ code: "authentication_denied" });
      expect(denied.headers["set-cookie"]).toBeUndefined();
      expect((await admin.query("SELECT attempts FROM login_attempt_limits WHERE octet_length(bucket)=0")).rows).toEqual([{ attempts: 1 }]);
      expect((await admin.query("SELECT count(*)::int AS n FROM sessions WHERE user_id=ANY($1::uuid[])", [users.map(u => u.id)])).rows).toEqual([{ n: 3 }]);
    } finally { await Promise.all(connections.map(node => node.close())); }
  });

  it("rolls back the new password and preserves sessions if revocation cannot commit", async () => {
    const { users: [owner] } = await team();
    const { replaceOperatorPassword } = await import("../../../src/server/provision-operator.js");
    await admin.query(`CREATE FUNCTION public.unit4_fixture_fail_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic revocation failure'; END; $$;
      CREATE TRIGGER unit4_fixture_fail_revoke BEFORE UPDATE OF revoked_at ON public.sessions
      FOR EACH ROW EXECUTE FUNCTION public.unit4_fixture_fail_revoke()`);
    try {
      await expect(replaceOperatorPassword(operator, owner.email, "Rollback-only synthetic passphrase")).rejects.toMatchObject({ code: "P0001" });
    } finally { await admin.query("DROP TRIGGER unit4_fixture_fail_revoke ON public.sessions; DROP FUNCTION public.unit4_fixture_fail_revoke()"); }
    const { rows } = await admin.query("SELECT password_hash,revoked_at FROM users u JOIN sessions s ON s.user_id=u.id WHERE u.id=$1", [owner.id]);
    expect(rows[0].password_hash === passwordHash).toBe(true);
    expect(rows[0].revoked_at).toBeNull();
  });

  it("retires both socket families within two seconds of operator commit while the ordinary pool stays occupied", async () => {
    const config = { host: socket, database, user: "commonfield_app", port: 5432, max: 1, connectionTimeoutMillis: 500, statement_timeout: 500, query_timeout: 600 };
    const control = new Pool({ ...config, options: "-c default_transaction_read_only=on", application_name: "commonfield-test-socket-control" });
    const ordinary = new Pool({ ...config, connectionTimeoutMillis: 0, statement_timeout: 0, query_timeout: 0 });
    const node = createApp(ordinary, { publicOrigin: origin, writerGeneration: () => 7n, writerNonce: () => "00000000-0000-4000-8000-000000000007",
      receiptDigestKey: Buffer.alloc(32, 1), socketSessionPool: control });
    const { boardId, users: [target, unaffected] } = await team();
    try {
      await node.ready();
      const sockets = await Promise.all([connectBoard(boardId, target.headers, node), connectLegacy(boardId, target.headers, node),
        connectLegacy(boardId, target.headers, node, true)]);
      const survivor = await connectLegacy(boardId, unaffected.headers, node, true);
      expect((await control.query("SHOW default_transaction_read_only")).rows[0]?.default_transaction_read_only).toBe("on");
      const held = await ordinary.connect();
      const before = sockets.map(({ frames }) => frames.length);
      try {
        // Queue a protected delivery behind an explicitly held sole checkout.
        // Leave it occupied until the close frame and no-delivery assertions finish.
        sockets[0]!.peer.send('{"type":"ping"}');
        await vi.waitFor(() => expect(ordinary.waitingCount).toBeGreaterThan(0));
        const { replaceOperatorPassword } = await import("../../../src/server/provision-operator.js");
        expect(await replaceOperatorPassword(operator, target.email, "Synthetic contention replacement password")).toEqual({ code: "password_replaced" });
        const start = performance.now();
        await vi.waitFor(() => expect(sockets.map(({ closures }) => [...closures])).toEqual(
          sockets.map(() => [{ code: 4401, reason: "session_invalid" }])), { timeout: 2000, interval: 15 });
        const elapsedMs = performance.now() - start;
        expect(elapsedMs).toBeLessThan(2000);
        expect(ordinary.waitingCount).toBeGreaterThan(0);
        expect(ordinary.idleCount).toBe(0);
        expect(sockets.map(({ frames }) => frames.length)).toEqual(before);
        expect(survivor.closures).toEqual([]);
        console.log("[u4-socket-revocation]", JSON.stringify({ elapsedMs, closed: sockets.length, queued: ordinary.waitingCount, protectedFramesAfterCommit: 0 }));
      } finally { held.release(); }
      expect((await node.inject({ url: "/api/session", headers: unaffected.headers })).statusCode).toBe(200);
      await vi.waitFor(() => expect(ordinary.waitingCount).toBe(0));
      expect(sockets.map(({ frames }) => frames.length)).toEqual(before);
    } finally {
      for (const peer of peers.splice(0)) peer.terminate();
      await node.close(); await ordinary.end(); await control.end();
    }
  });

  it("does not expose a password replacement HTTP route", async () => {
    const { boardId, users: [owner, unrelated] } = await team();
    expect((await app.inject({ method: "POST", url: "/api/reset-password", headers: owner.headers, payload: {} })).statusCode).toBe(404);
    // Resolve a namespace dynamically so an absent operator command produces a behavioral assertion failure, not a collection error.
    const operations = await import("../../../src/server/provision-operator.js");
    const replace = Reflect.get(operations, "replaceOperatorPassword");
    expect(replace).toBeTypeOf("function");
    const replacement = "Replacement synthetic passphrase";
    expect(await replace(db, owner.email, replacement)).toEqual({ code: "operator_required" });
    expect(await replace(operator, `missing-${randomUUID()}@example.test`, replacement)).toEqual({ code: "account_unavailable" });
    expect(await replace(operator, owner.email, "short")).toEqual({ code: "replacement_invalid" });
    expect(await replace(operator, owner.email, oldPassword)).toEqual({ code: "replacement_invalid" });
    const first = await connectBoard(boardId, owner.headers);
    const login = (password: string) => app.inject({ method: "POST", url: "/api/login", payload: { email: owner.email, password } });
    const loginResponse = await login(oldPassword);
    expect(loginResponse.statusCode).toBe(200);
    const cookie = String(loginResponse.headers["set-cookie"]).split(";")[0]!;
    const second = await connectBoard(boardId, { ...owner.headers, cookie, "x-csrf-token": loginResponse.json().csrf });
    const legacy = await connectLegacy(boardId.toUpperCase(), owner.headers);
    expect(await replace(operator, owner.email, replacement)).toEqual({ code: "password_replaced" });
    await vi.waitFor(() => expect([...first.closures, ...second.closures, ...legacy.closures]).toEqual([
      { code: 4401, reason: "session_invalid" }, { code: 4401, reason: "session_invalid" }, { code: 4401, reason: "session_invalid" },
    ]), { timeout: 2000 });
    expect((await app.inject({ url: "/api/session", headers: owner.headers })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/session", headers: unrelated.headers })).statusCode).toBe(200);
    expect((await login(oldPassword)).statusCode).toBe(401);
    expect((await login(replacement)).statusCode).toBe(200);
  });

  async function seedMiniature(boardId: string, notes: [string, string], colors: [string, string], offset: number) {
    const start = randomUUID(), end = randomUUID(), id = randomUUID();
    await admin.query(`INSERT INTO stickies(id,board_id,text,version,x,y,width_q,height_q,color)
      VALUES($1,$3,$4,1,0,0,480,360,$6),($2,$3,$5,1,210,$8,480,360,$7)`,
    [start, end, boardId, ...notes, ...colors, offset]);
    const bends = [{ x: 164, y: 45 }, { x: 164, y: offset + 45 }];
    const first = { x: 1, y: 0.5 }, last = { x: 0, y: 0.5 };
    await admin.query(`INSERT INTO canvas_connectors(id,board_id,start_object_id,end_object_id,start_kind,end_kind,
      start_anchor,end_anchor,appearance,route,bends,z_order_key)
      VALUES($1,$2,$3,$4,'sticky','sticky',$5,$6,$7,'elbow',$8,1024)`,
    [id, boardId, start, end, first, last, { style: "solid", width: 3, startTip: "none", endTip: "none", lineJumps: false }, JSON.stringify(bends)]);
    return { id, route: "elbow", width: 3, bends, start: { kind: "attached", objectId: start, anchor: first },
      end: { kind: "attached", objectId: end, anchor: last } };
  }

  it("rechecks the library cut after a delete commits during layout loading", async () => {
    const { boardId, teamId, users: [owner, reader] } = await team();
    await admin.query("INSERT INTO canvas_text_objects(id,board_id,text,version,x,y,width_q) VALUES($1,$2,'retained private title',1,0,0,800)", [randomUUID(), boardId]);
    const isolated = createApp(db, { publicOrigin: origin, writerGeneration: () => 7n, writerNonce: () => "00000000-0000-4000-8000-000000000007", receiptDigestKey: Buffer.alloc(32, 1), webRoot: join(process.cwd(), "dist/web") });
    let loading = false;
    let unlock!: () => void;
    const barrier = new Promise<void>(resolve => { unlock = resolve; });
    layoutHold.release = () => { loading = true; return barrier; };
    const pending = isolated.inject({ url: `/api/teams/v1/teams/${teamId}/boards`, headers: reader.headers }).then(r => r);
    try {
      await vi.waitFor(() => expect(loading).toBe(true), { timeout: 1000 });
      expect((await app.inject({ method: "POST", url: `/api/teams/v1/boards/${boardId}/lifecycle`, headers: owner.headers,
        payload: { action: "delete", operationId: randomUUID(), boardId, confirmedBoardId: boardId, expectedRevision: "0" } })).statusCode).toBe(200);
      unlock();
      const delivered = await pending;
      expect(delivered.statusCode).toBe(200);
      expect(delivered.json()).toEqual([]);
    } finally { unlock(); layoutHold.release = undefined; await pending; await isolated.close(); }
  });

  it("refuses to start a listener as the app role when schema 26 is incomplete", async () => {
    await admin.query("CREATE TABLE public.schema_migrations(name text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now()); GRANT SELECT(name,sha256) ON public.schema_migrations TO commonfield_app");
    const set = async (name: string, override?: string) => {
      const sha = override ?? createHash("sha256").update(await readFile(join("migrations", name))).digest("hex");
      return admin.query("INSERT INTO public.schema_migrations(name,sha256) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET sha256=excluded.sha256", [name, sha]);
    };
    const gate = async (expected: boolean) => {
      const guarded = createApp(db, { requireInstalledSchema: true });
      try {
        const listening = guarded.listen({ host: "127.0.0.1", port: 0 });
        if (!expected) await expect(listening).rejects.toThrow("required_schema_unavailable");
        else await expect(listening).resolves.toMatch(/^http:\/\/127\.0\.0\.1:/);
        expect(guarded.server.listening).toBe(expected);
      } finally { await guarded.close(); }
    };
    try {
      expect((await db.query("SELECT 1 AS alive")).rows[0]?.alive).toBe(1);
      await set("025_board_lifecycle.sql");
      await gate(false);
      await set("026_login_attempt_limits.sql", "0".repeat(64));
      await gate(false);
      await set("026_login_attempt_limits.sql");
      await admin.query("REVOKE EXECUTE ON FUNCTION public.reserve_login_attempt(bytea,integer,integer,integer,integer) FROM commonfield_app");
      try { await gate(false); }
      finally { await admin.query("GRANT EXECUTE ON FUNCTION public.reserve_login_attempt(bytea,integer,integer,integer,integer) TO commonfield_app"); }
      await gate(true);
      await expect(db.query("UPDATE public.schema_migrations SET sha256='fixture' WHERE false")).rejects.toMatchObject({ code: "42501" });
    } finally { await admin.query("DROP TABLE public.schema_migrations"); }
  });

  it("projects persisted connector routes only between sampled live board items", async () => {
    const { teamId, boardId, users: [owner] } = await team();
    const retained = await seedMiniature(boardId, ["One", "Two"], ["yellow", "pink"], 36);
    const textId = randomUUID(), mixedId = randomUUID();
    await admin.query(`INSERT INTO canvas_text_objects(id,board_id,text,version,x,y,width_q)
      VALUES($1,$2,$3,1,380,36,800)`, [textId, boardId, "First line\nSecond line\nThird line"]);
    const mixed = { id: mixedId, width: 3, route: "straight", bends: [], start: { ...retained.end, anchor: { x: 1, y: 0.5 } },
      end: { kind: "attached", objectId: textId, anchor: { x: 0, y: 0.5 } } };
    await admin.query(`INSERT INTO canvas_connectors(id,board_id,start_object_id,end_object_id,start_kind,end_kind,
      start_anchor,end_anchor,appearance,route,bends,z_order_key)
      VALUES($1,$2,$3,$4,'sticky','text',$5,$6,'{"width":3}','straight','[]',1536)`,
    [mixedId, boardId, mixed.start.objectId, textId, mixed.start.anchor, mixed.end.anchor]);
    const offcut = randomUUID();
    await admin.query(`INSERT INTO stickies(id,board_id,text,version,x,y)
      SELECT gen_random_uuid(),$1,'Other note',1,0,i FROM generate_series(70,93) i`, [boardId]);
    await admin.query("INSERT INTO canvas_connectors(id,board_id,start_object_id,end_object_id) VALUES($1,$2,$3,$4)",
      [offcut, boardId, retained.start.objectId, retained.end.objectId]);
    await admin.query(`INSERT INTO canvas_connectors(id,board_id,start_object_id,end_object_id,start_kind,end_kind,
      start_anchor,end_anchor,appearance,route,bends,z_order_key)
      SELECT $1,board_id,$2,id,'sticky','sticky','{"x":1,"y":0.5}','{"x":0,"y":0.5}',
        '{"style":"solid","width":3,"startTip":"none","endTip":"none","lineJumps":false}', 'straight','[]',2048
      FROM stickies WHERE board_id=$3 AND y=93`, [randomUUID(), retained.start.objectId, boardId]);
    await admin.query(`INSERT INTO canvas_connectors(id,board_id,start_object_id,start_kind,end_kind,end_x,end_y,
      start_anchor,appearance,route,bends,z_order_key) VALUES($1,$2,$3,'sticky','free',500,100,$4,'{"width":3}','straight','[]',3072)`,
    [randomUUID(), boardId, retained.start.objectId, retained.start.anchor]);
    const url = `/api/teams/v1/teams/${teamId}/boards?includeDeleted=true`;
    const listed = await app.inject({ url, headers: owner.headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()[0].preview).toHaveLength(24);
    expect(listed.json()[0].preview).toContainEqual(expect.objectContaining({ id: textId, height: 72, color: null }));
    expect(listed.json()[0].previewConnectors).toEqual([retained, mixed]);
    await admin.query("UPDATE boards SET deleted_at=now(),restore_until=now()+interval '1 day' WHERE id=$1", [boardId]);
    const deleted = (await app.inject({ url, headers: owner.headers })).json()[0];
    expect(deleted.lifecycle).toBe("deleted");
    expect(deleted).not.toHaveProperty("preview");
    expect(deleted).not.toHaveProperty("previewConnectors");
  });

  if (process.env.COMMONFIELD_U4_BROWSER === "1") it("renders and exercises r1162 desktop and compact phone board actions on the compiled app", async () => {
    const { boardId, teamId, users: [owner, peerAdmin] } = await team(["administrator", "administrator"]);
    await admin.query("UPDATE teams SET name='Studio team' WHERE id=$1", [teamId]);
    await admin.query("UPDATE boards SET name='Research guild board' WHERE id=$1", [boardId]);
    await seedMiniature(boardId, ["Interview", "Themes"], ["yellow", "pink"], 36);
    await app.listen({ port: 4412, host: "127.0.0.1" });
    const evidenceRoot = await realpath("../build-evidence");
    const evidence = join(evidenceRoot, "release-final", "unit4-browser");
    await mkdir(evidence, { recursive: true });
    if (await realpath(evidence) !== evidence) throw new Error("Unexpected browser evidence path");
    const profile = await mkdtemp(join(evidence, "chromium-u4-"));
    try {
      const browser = await chromium.launchPersistentContext(profile, { executablePath: "/snap/bin/chromium", chromiumSandbox: true,
        ignoreDefaultArgs: ["--disable-back-forward-cache"],
        viewport: { width: 1440, height: 900 }, args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
      try {
        await browser.route("**/*", route => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
        await browser.routeWebSocket("**/*", ws => { if (ws.url().startsWith("ws://127.0.0.1:4412/")) ws.connectToServer(); else ws.close(); });
        const page = browser.pages()[0]!;
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.name));
        await page.goto(origin);
        await page.getByRole("textbox", { name: "Email" }).fill(owner.email);
        await page.getByLabel("Password", { exact: true }).fill(oldPassword);
        await page.getByTestId("login-submit").click();
        await browserExpect(page.getByRole("heading", { name: "Your boards" })).toBeVisible();
        const card = page.locator(".library-card").filter({ has: page.getByRole("link", { name: "Research guild board" }) });
        await browserExpect(card).toBeVisible();
        const more = card.getByRole("button", { name: "More actions for Research guild board" });
        const link = card.getByRole("link", { name: "Research guild board" });
        await browserExpect(card.locator(".library-preview svg text")).toHaveText(["Interview", "Themes"]);
        await browserExpect(card.locator(".library-preview polyline")).toHaveAttribute("points", "120,45 164,45 164,81 210,81");
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: join(evidence, "single-1440-closed.png") });
        const measure = async () => ({ card: (await card.boundingBox())!, more: (await more.boundingBox())! });
        const desktop = await measure();
        expect([desktop.card.width, desktop.card.height, desktop.more.width, desktop.more.height,
          desktop.more.x - desktop.card.x, desktop.more.y - desktop.card.y]).toEqual([304, 224, 44, 44, 250, 10]);
        expect(await more.evaluate(node => getComputedStyle(node).backgroundColor)).toBe("rgba(255, 255, 255, 0.86)");
        await page.getByRole("heading", { name: "Your boards" }).focus();
        await page.keyboard.press("Tab"); // Section's only secondary page action.
        await browserExpect(page.getByRole("button", { name: "+ New board" })).toBeFocused();
        await page.keyboard.press("Tab");
        await browserExpect(link).toBeFocused();
        await page.keyboard.press("Tab");
        await browserExpect(more).toBeFocused();
        expect(await more.evaluate(node => node.matches(":focus-visible"))).toBe(true);
        await page.keyboard.press("Enter");
        await browserExpect(more).toHaveAttribute("aria-expanded", "true");
        const popover = await card.locator(".library-card-menu").boundingBox();
        expect(popover!.x + popover!.width).toBeCloseTo(desktop.more.x + desktop.more.width, 1);
        expect(popover!.y - desktop.more.y - desktop.more.height).toBeCloseTo(6, 1);
        await page.screenshot({ path: join(evidence, "single-1440-open.png") });
        await page.keyboard.press("Tab");
        await browserExpect(page.getByRole("button", { name: "Rename…" })).toBeFocused();
        await page.keyboard.press("Escape");
        await browserExpect(more).toBeFocused();
        await browserExpect(more).toHaveAttribute("aria-expanded", "false");
        await more.click();
        await page.getByRole("heading", { name: "Your boards" }).click();
        await browserExpect(more).toHaveAttribute("aria-expanded", "false");
        await Promise.all([page.waitForURL(`**/?team=${teamId}&board=${boardId}`),
          page.mouse.click(desktop.card.x + 55, desktop.card.y + 70)]);
        await browserExpect(page.locator("#board-title")).toHaveText("Research guild board");
        await browserExpect(page.getByRole("heading", { name: "Research guild board" })).toHaveCount(1);
        await page.getByRole("button", { name: "Invite a member" }).click();
        await page.getByRole("button", { name: "Manage members and invitations" }).click();
        await page.getByRole("button", { name: `Revoke access for ${peerAdmin.email}` }).click();
        const memberDialog = page.getByRole("dialog", { name: `Revoke access for ${peerAdmin.email}?` });
        const removal = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().endsWith(`/members/${peerAdmin.id}`));
        await memberDialog.getByRole("button", { name: "Revoke", exact: true }).click();
        expect((await removal).status()).toBe(204);
        await browserExpect(page.getByText("Only administrator")).toBeVisible();
        expect((await admin.query("SELECT role,status FROM memberships WHERE team_id=$1 AND user_id=$2", [teamId, peerAdmin.id])).rows)
          .toEqual([{ role: "administrator", status: "revoked" }]);
        await backToBoardLibrary(page);
        await browserExpect(link).toBeVisible();
        const captureCompact = async (width: number, mode: "single" | "multiple", target = card, button = more) => {
          await page.setViewportSize({ width, height: 844 });
          const preview = target.locator(".library-preview");
          await browserExpect(preview).toBeVisible();
          const box = (await preview.boundingBox())!;
          expect([box.width, box.height]).toEqual([56, 40]);
          expect(await preview.evaluate(node => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return document.elementFromPoint(x + width / 2, y + height / 2)?.closest("a")?.className;
          })).toBe("library-card-link");
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          const phone = await measure();
          expect(phone.card.height).toBeLessThan(76);
          const buttonBox = (await button.boundingBox())!;
          expect([buttonBox.width, buttonBox.height]).toEqual([44, 44]);
          expect(await button.locator("svg").evaluate(node => getComputedStyle(node).transform)).toBe("matrix(0, 1, -1, 0, 0, 0)");
          const title = target.locator(".library-card-link span");
          const titleBox = (await title.boundingBox())!;
          expect(titleBox.x).toBeGreaterThan(box.x + box.width);
          expect(titleBox.x + titleBox.width).toBeLessThan(buttonBox.x);
          if (mode === "multiple") expect(titleBox.height).toBeGreaterThan(35);
          const current = page.url();
          await page.screenshot({ path: join(evidence, `${mode}-${width}-closed.png`) });
          await target.getByRole("link").focus();
          await page.keyboard.press("Tab");
          await browserExpect(button).toBeFocused();
          await page.keyboard.press("Enter");
          await browserExpect(button).toHaveAttribute("aria-expanded", "true");
          expect(page.url()).toBe(current);
          const menu = (await target.locator(".library-card-menu").boundingBox())!;
          expect(menu.y - buttonBox.y - buttonBox.height).toBeCloseTo(4, 1);
          expect(menu.x).toBeGreaterThan(0);
          expect(menu.x + menu.width).toBeLessThan(width);
          await page.screenshot({ path: join(evidence, `${mode}-${width}-open.png`) });
          const titleLines = await title.evaluate(node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return [...range.getClientRects()].map(({ left, top, right, bottom }) => ({ left, top, right, bottom }));
          });
          const titleBottom = Math.max(...titleLines.map(line => line.bottom));
          const titleGap = menu.y - titleBottom;
          console.log("[u4-compact-clearance]", JSON.stringify({ width, mode, titleLines: titleLines.length, titleGap,
            triggerGap: menu.y - (buttonBox.y + buttonBox.height) }));
          expect(titleLines.length).toBeGreaterThan(mode === "multiple" ? 1 : 0);
          expect(titleGap, `menu must clear every rendered title line at ${width}px (${mode})`).toBeGreaterThanOrEqual(4);
          expect(await button.boundingBox()).toEqual(buttonBox);
          const actualTitleIsClickable = await title.evaluate((node, lines) => lines.every(line => {
            const center = document.elementFromPoint((line.left + line.right) / 2, (line.top + line.bottom) / 2);
            return center?.closest("a") === node.closest("a");
          }), titleLines);
          expect(actualTitleIsClickable).toBe(true);
          await page.keyboard.press("Tab");
          await browserExpect(target.getByRole("button", { name: "Rename…" })).toBeFocused();
          await page.keyboard.press("Escape");
          await browserExpect(button).toBeFocused();
        };
        for (const width of [390, 320]) await captureCompact(width, "single");
        const secondId = randomUUID(), secondTitle = "Field observations and synthesis for the spring workshop";
        await admin.query("INSERT INTO boards(id,team_id,name,created_at) VALUES($1,$2,$3,now())", [secondId, teamId, secondTitle]);
        await seedMiniature(secondId, ["Observe", "Workshop"], ["blue", "green"], -24);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.reload();
        const second = page.locator(".library-card").filter({ has: page.getByRole("link", { name: secondTitle }) });
        const otherMore = second.getByRole("button", { name: `More actions for ${secondTitle}` });
        await browserExpect(page.locator(".library-card")).toHaveCount(2);
        await browserExpect(second.locator(".library-preview svg text")).toHaveText(["Workshop", "Observe"]);
        await browserExpect(second.locator(".library-preview polyline")).toHaveAttribute("points", "120,45 164,45 164,21 210,21");
        expect((await second.boundingBox())!.x - desktop.card.x - desktop.card.width).toBe(24);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: join(evidence, "multiple-1440-closed.png") });
        await otherMore.click();
        await browserExpect(otherMore).toHaveAttribute("aria-expanded", "true");
        await browserExpect(more).toHaveAttribute("aria-expanded", "false");
        await page.screenshot({ path: join(evidence, "multiple-1440-open.png") });
        await page.keyboard.press("Escape");
        for (const width of [320, 390]) await captureCompact(width, "multiple", second, otherMore);
        await page.setViewportSize({ width: 320, height: 844 });
        await more.click();
        const firstMenu = (await card.locator(".library-card-menu").boundingBox())!;
        const nextCard = (await second.boundingBox())!;
        expect(firstMenu.y + firstMenu.height).toBeLessThan(nextCard.y);
        await page.screenshot({ path: join(evidence, "multiple-320-first-open.png") });
        await page.keyboard.press("Escape");
        await browserExpect(more).toBeFocused();
        const secondPreview = (await second.locator(".library-preview").boundingBox())!;
        await Promise.all([page.waitForURL(`**/?team=${teamId}&board=${secondId}`),
          page.mouse.click(secondPreview.x + secondPreview.width / 2, secondPreview.y + secondPreview.height / 2)]);
        await browserExpect(page.locator("#board-title")).toHaveText(secondTitle);
        await exerciseBoardAbout(page, evidence);
        await backToBoardLibrary(page);
        await browserExpect(link).toBeVisible();
        let cancellations = 0;
        page.on("request", request => { if (request.method() === "POST" && request.url().endsWith("/lifecycle")) cancellations++; });
        await more.click();
        await page.getByRole("button", { name: "Delete board…" }).click();
        await page.getByRole("button", { name: "Cancel" }).click();
        expect(cancellations).toBe(0);
        await more.click();
        await page.getByRole("button", { name: "Delete board…" }).click();
        await page.getByRole("button", { name: "Delete board", exact: true }).click();
        await browserExpect(link).toHaveCount(0);
        await page.getByRole("button", { name: "Deleted boards (1)" }).click();
        await page.getByRole("button", { name: "Restore Research guild board" }).click();
        await page.getByRole("button", { name: "Restore board" }).click();
        await browserExpect(link).toBeVisible();
        expect((await admin.query("SELECT id,name,deleted_at FROM boards WHERE id=$1", [boardId])).rows).toEqual([{ id: boardId, name: "Research guild board", deleted_at: null }]);
        const title = "Research guild board"; // Intentionally duplicate the existing board's title.
        const created = new Set([boardId]);
        for (const width of [1440, 320]) {
          await page.setViewportSize({ width, height: 844 });
          await page.getByRole("button", { name: "+ New board" }).click();
          await page.getByRole("textbox", { name: "Board title" }).fill(title);
          const [ack] = await Promise.all([
            page.waitForResponse(r => r.request().method() === "POST" && r.url() === `${origin}/api/teams/v1/teams/${teamId}/boards`),
            page.getByRole("button", { name: "Create board", exact: true }).click(),
          ]);
          expect(ack.status()).toBe(201);
          const command = ack.request().postDataJSON();
          expect(created.has(command.boardId)).toBe(false);
          created.add(command.boardId);
          const target = `${origin}/?team=${teamId}&board=${command.boardId}`;
          await browserExpect(page).toHaveURL(target, { timeout: 5000 });
          await browserExpect(page.locator("#board-title")).toHaveText(title);
          await browserExpect(page.getByRole("heading", { name: "Your boards" })).toHaveCount(0);
          expect((await admin.query("SELECT id FROM boards WHERE team_id=$1 AND name=$2 ORDER BY id", [teamId, title])).rows)
            .toEqual([...created].sort().map(id => ({ id })));
          expect((await admin.query("SELECT board_id, team_id, actor_id, action FROM board_lifecycle_receipts WHERE operation_id=$1", [command.operationId])).rows)
            .toEqual([{ board_id: command.boardId, team_id: teamId, actor_id: owner.id, action: "create" }]);
          await page.screenshot({ path: join(evidence, `created-board-${width}.png`) });
          await backToBoardLibrary(page);
          await browserExpect(page.locator(`a[href="/?team=${teamId}&board=${command.boardId}"]`)).toBeVisible();
          console.log("[u4-create-opens-board]", JSON.stringify({ width, status: ack.status(), boardId: command.boardId, url: target, persisted: true, back: true }));
        }
        expect(errors).toEqual([]);
      } finally { await browser.close(); }
    } finally { await rm(profile, { recursive: true, force: true }); }
  }, 60_000);
});
