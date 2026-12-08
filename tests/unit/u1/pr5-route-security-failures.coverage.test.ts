import type WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeTeamsFrame, dualProofProfile } from "../../../src/collaboration/teams-protocol.js";
import { actor, appFixture, board, digest, headers, leaseId, objectId, operationId, proof, team, token } from "./pr5-route-security-fixture.js";

const fixtures: ReturnType<typeof appFixture>[] = [];
const clients: WebSocket[] = [];
function harness(options: Parameters<typeof appFixture>[0] = {}) {
  const h = appFixture(options); fixtures.push(h); return h;
}
afterEach(async () => {
  for (const socket of clients.splice(0)) socket.terminate();
  for (const { app, db } of fixtures.splice(0)) {
    await app.close();
    db.clean();
    for (const release of db.releases.slice(1)) expect(release).toHaveBeenCalledOnce();
  }
});
const url = (action: string) => `/api/teams/v1/boards/${board}/${action}`;
function noSecrets(body: string) {
  for (const secret of [proof, token, "commonfield_session", "continuity_digest", "command_digest", "token_digest", digest("session").toString("hex")]) expect(body).not.toContain(secret);
}
async function subscribe(h: ReturnType<typeof harness>) {
  await h.app.ready();
  const frames: NonNullable<ReturnType<typeof decodeTeamsFrame>>[] = [];
  const closes: { code: number; reason: string }[] = [];
  const socket = await h.app.injectWS(`/ws/teams/v1/boards/${board}`, {
    headers: { ...headers, "sec-websocket-protocol": `${dualProofProfile}, commonfield-csrf.csrf` },
  }, { onInit(ws) {
    clients.push(ws);
    ws.on("message", data => {
      const decoded = decodeTeamsFrame(dualProofProfile, data.toString());
      expect(decoded).not.toBeNull();
      if (decoded) frames.push(decoded);
    });
    ws.on("close", (code, reason) => closes.push({ code, reason: reason.toString() }));
  } });
  socket.send(JSON.stringify({ type: "subscribe", tabProof: proof }));
  await vi.waitFor(() => expect(frames[0]?.type, JSON.stringify(h.db.unexpected)).toBe("subscription.ready"));
  const ready = frames[0];
  if (ready?.type !== "subscription.ready" || !("commandProof" in ready)) throw new Error("strict ready decoder did not admit dual proof");
  return { socket, frames, closes, ready };
}

describe("actual Teams read handlers", () => {
  it.each(["snapshot", "tabs", `receipts/${operationId}`])("rejects wrong incoming session digest for %s before obtaining a connection", async action => {
    const h = harness();
    const response = await h.app.inject({ method: action === "tabs" ? "POST" : "GET", url: url(action), headers: { ...headers, cookie: "commonfield_session=not-the-session" } });
    expect(response.statusCode).toBe(401); expect(response.json()).toEqual({ code: "authentication_required" });
    expect(h.db.connect).not.toHaveBeenCalled(); expect(h.db.mutations).toEqual([]); noSecrets(response.body);
  });
  it.each(["snapshot", "tabs", `receipts/${operationId}`])("requires captured writer ownership for %s", async action => {
    const h = harness({ writerGeneration: () => null });
    const response = await h.app.inject({ method: action === "tabs" ? "POST" : "GET", url: url(action), headers });
    expect(response.statusCode).toBe(503); expect(response.json()).toEqual({ code: "writer_ownership_lost" });
    expect(h.db.calls).not.toHaveBeenCalled(); noSecrets(response.body);
  });
  it.each([
    ["wrong origin", { origin: "https://attacker.example.test" }],
    ["wrong csrf", { "x-csrf-token": "wrong" }], ["missing csrf", { "x-csrf-token": "" }],
  ])("refuses tab grant with %s before any transaction", async (_label, override) => {
    const h = harness();
    const response = await h.app.inject({ method: "POST", url: url("tabs"), headers: { ...headers, ...override } });
    expect(response.statusCode).toBe(403); expect(response.json()).toEqual({ code: "request_protection_failed" });
    expect(h.db.connect).not.toHaveBeenCalled(); noSecrets(response.body);
  });
  it.each(["snapshot", "tabs", `receipts/${operationId}`])("conceals inaccessible board on %s and releases connection", async action => {
    const h = harness(); h.db.state.membership = false;
    const response = await h.app.inject({ method: action === "tabs" ? "POST" : "GET", url: url(action), headers });
    expect(response.statusCode).toBe(404); expect(response.json()).toEqual({ code: "board_not_found" });
    expect(h.db.sql()).not.toContain("BEGIN"); expect(h.db.mutations).toEqual([]); noSecrets(response.body);
  });
  it.each(["snapshot", "tabs", `receipts/${operationId}`])("rejects malformed board identity for %s before acquiring DB", async action => {
    const h = harness(); const response = await h.app.inject({ method: action === "tabs" ? "POST" : "GET", url: url(action).replace(board, "not-a-uuid"), headers });
    expect(response.statusCode).toBe(404); expect(response.json()).toEqual({ code: "board_not_found" }); expect(h.db.connect).not.toHaveBeenCalled();
  });
  it("rejects malformed operation identity without entering a board transaction", async () => {
    const h = harness(); const response = await h.app.inject({ method: "GET", url: url("receipts/not-a-uuid"), headers });
    expect(response.statusCode).toBe(404); expect(response.json()).toEqual({ code: "board_not_found" }); expect(h.db.sql()).not.toContain("BEGIN");
  });
  it("returns a grant only after digest-only persistence, renewal and final authority check", async () => {
    const h = harness(); const response = await h.app.inject({ method: "POST", url: url("tabs"), headers });
    expect(response.statusCode).toBe(201); expect(response.headers["cache-control"]).toBe("no-store");
    const grant = response.json(); expect(grant).toEqual({ tabId: expect.any(String), proof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(h.db.mutations[0]?.values).toEqual([grant.tabId, board, actor, digest("session"), digest(grant.proof)]);
    const queries = h.db.sql();
    expect(queries.at(-1)).toBe("COMMIT");
    expect(queries.findIndex(q => q.startsWith("INSERT INTO public.canvas_tabs"))).toBeLessThan(queries.findIndex(q => q.startsWith("UPDATE public.sessions")));
    expect(queries.filter(q => q.startsWith("SELECT generation,"))).toHaveLength(2);
    expect(response.body).not.toContain("digest");
  });
  it("redacts a tab proof when writer ownership changes after COMMIT but before response serialization", async () => {
    let generation = 7n;
    const h = harness({ writerGeneration: () => generation });
    h.db.state.afterQuery = sql => { if (sql === "COMMIT") generation = 8n; };
    const response = await h.app.inject({ method: "POST", url: url("tabs"), headers });
    expect(response.statusCode).toBe(503); expect(response.json()).toEqual({ code: "writer_ownership_lost" });
    expect(h.db.sql().at(-1)).toBe("COMMIT"); expect(response.json()).not.toHaveProperty("proof"); noSecrets(response.body);
  });
  it("discards a private snapshot when membership vanishes during projection", async () => {
    const h = harness({ webRoot: "/nonexistent-pr5-route-security-assets" });
    h.db.state.afterQuery = sql => { if (sql.includes("FROM public.stickies s JOIN")) h.db.state.membership = false; };
    const response = await h.app.inject({ method: "GET", url: url("snapshot"), headers });
    expect(response.statusCode).toBe(404); expect(response.json()).toEqual({ code: "board_not_found" });
    expect(response.body).not.toContain("Private board"); expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
  });
  it("does not return a proof for an inserted tab when renewal is denied", async () => {
    const h = harness(); h.db.state.renewal = false;
    const response = await h.app.inject({ method: "POST", url: url("tabs"), headers });
    expect(response.statusCode).toBe(404); expect(response.json()).toEqual({ code: "board_not_found" });
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); expect(h.db.sql()).not.toContain("COMMIT"); noSecrets(response.body);
  });
  it.each(["epoch", "nonce"])("returns ownership loss for a fenced receipt with wrong %s", async reason => {
    const h = harness(); if (reason === "epoch") h.db.state.generation = "8"; else h.db.state.nonce = "other";
    const response = await h.app.inject({ method: "GET", url: url(`receipts/${operationId}`), headers });
    expect(response.statusCode).toBe(503); expect(response.json()).toEqual({ code: "writer_ownership_lost" });
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
  });
  it("discards a private receipt if session is revoked at the second admission barrier", async () => {
    const h = harness(); h.db.state.receipt = { actor_id: actor, board_id: board, team_id: team, outcome: { private: "do-not-disclose" } };
    h.db.state.afterQuery = sql => { if (sql.startsWith("SELECT actor_id,board_id,team_id,outcome")) h.db.state.session = false; };
    const response = await h.app.inject({ method: "GET", url: url(`receipts/${operationId}`), headers });
    expect(response.statusCode).toBe(401); expect(response.json()).toEqual({ code: "authentication_required" });
    expect(response.body).not.toContain("do-not-disclose"); expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
  });
  it.each([false, true])("returns an authorized receipt recorded=%s without caching", async recorded => {
    const h = harness(); if (recorded) h.db.state.receipt = { actor_id: actor, board_id: board, team_id: team, outcome: { eventCursor: "4" } };
    const response = await h.app.inject({ method: "GET", url: url(`receipts/${operationId}`), headers });
    expect(response.statusCode).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual(recorded ? { operationId, state: "committed", receiptKind: "object-command", outcome: { eventCursor: "4", status: "committed" } } : { operationId, state: "not-recorded" });
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
  });
  it("conceals another actor's recorded receipt", async () => {
    const h = harness(); h.db.state.receipt = { actor_id: objectId, board_id: board, team_id: team, outcome: { private: "do-not-disclose" } };
    const response = await h.app.inject({ method: "GET", url: url(`receipts/${operationId}`), headers });
    expect(response.statusCode).toBe(404); expect(response.json()).toEqual({ code: "board_not_found" }); noSecrets(response.body);
  });
  it("serves an empty coherent snapshot without text assets", async () => {
    const h = harness({ webRoot: "/nonexistent-pr5-route-security-assets" });
    const response = await h.app.inject({ method: "GET", url: url("snapshot"), headers });
    expect(response.statusCode).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({ contract: "teams-v1", board: { boardId: board, teamId: team, lifecycle: "live" }, objects: [], deleted: [], connectors: [] });
    expect(response.json()).not.toHaveProperty("textLayoutVersion"); noSecrets(response.body);
  });
  it("fails closed when text exists but verified layout assets are missing", async () => {
    const h = harness({ webRoot: "/nonexistent-pr5-route-security-assets" }); h.db.state.text = [{ id: objectId, text: "private", is_live: true }];
    const response = await h.app.inject({ method: "GET", url: url("snapshot"), headers });
    expect(response.statusCode).toBe(503); expect(response.json()).toEqual({ code: "database_unavailable" });
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
  });
  it("rolls back and releases a failed tab insert without returning a grant", async () => {
    const h = harness(); h.db.state.fail = "INSERT INTO public.canvas_tabs";
    const response = await h.app.inject({ method: "POST", url: url("tabs"), headers });
    expect(response.statusCode).toBe(500); expect(response.json()).not.toHaveProperty("proof");
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); expect(h.db.sql()).not.toContain("COMMIT"); noSecrets(response.body);
  });
});

describe("real Teams mutation protection and socket-bound leases", () => {
  it.each([
    ["unknown field", { action: "acquire", objectId, tabProof: proof, administrator: true }],
    ["missing renewal proof", { action: "renew", objectId, tabProof: proof }],
    ["bad object", { action: "acquire", objectId: "bad", tabProof: proof }],
    ["bad proof shape", { action: "release", objectId, tabProof: proof, proof: { leaseId } }],
  ])("rejects %s payload before binding or SQL mutation", async (_label, payload) => {
    const h = harness(); const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload });
    expect(response.statusCode).toBe(422); expect(response.json()).toEqual({ code: "invalid_lease" });
    expect(h.db.connect).not.toHaveBeenCalled(); expect(h.db.mutations).toEqual([]); noSecrets(response.body);
  });
  it("refuses a syntactically valid lease proof with no admitted socket", async () => {
    const h = harness(); const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "acquire", objectId, tabProof: proof } });
    expect(response.statusCode).toBe(403); expect(response.json()).toEqual({ code: "connection_unavailable" });
    expect(h.db.connect).not.toHaveBeenCalled(); expect(h.db.mutations).toEqual([]); noSecrets(response.body);
  });
  it("acquires, renews and releases through the actual admitted socket and HTTP routes", async () => {
    const h = harness(); const { ready } = await subscribe(h);
    const acquire = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "acquire", objectId, tabProof: ready.commandProof } });
    expect(acquire.statusCode).toBe(200); expect(acquire.headers["cache-control"]).toBe("no-store");
    const granted = acquire.json();
    expect(granted).toMatchObject({ objectId, proof: { connectionId: ready.connectionId, writerEpoch: "7", token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) } });
    expect(h.db.state.lease?.token_digest).toEqual(digest(granted.proof.token));
    const renew = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "renew", objectId, tabProof: ready.commandProof, proof: granted.proof } });
    expect(renew.statusCode).toBe(200); expect(renew.json().proof).toEqual(granted.proof);
    const release = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "release", objectId, tabProof: ready.commandProof, proof: granted.proof } });
    expect(release.statusCode).toBe(204); expect(release.body).toBe(""); expect(h.db.state.lease).toBeNull();
    const repeat = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "release", objectId, tabProof: ready.commandProof, proof: granted.proof } });
    expect(repeat.statusCode).toBe(403); expect(repeat.json()).toEqual({ code: "connection_unavailable" });
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(repeat.body);
  });
  it("returns a protected lease conflict without exposing any owner's token", async () => {
    const h = harness(); const { ready } = await subscribe(h);
    h.db.state.lease = { lease_id: leaseId, tab_id: objectId, connection_id: objectId, token_digest: digest(token) }; h.db.state.owner = true;
    const before = h.db.mutations.length;
    const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "acquire", objectId, tabProof: ready.commandProof } });
    expect(response.statusCode).toBe(409); expect(response.json()).toEqual({ code: "lease_conflict", ownerDisplayName: "Authorized editor" });
    expect(response.headers["cache-control"]).toBe("no-store"); expect(h.db.mutations).toHaveLength(before); noSecrets(response.body);
  });
  it("rejects the old HTTP command proof after same-tab socket replacement", async () => {
    const h = harness(); const old = await subscribe(h); const replacement = await subscribe(h);
    expect(replacement.ready.commandProof).not.toBe(old.ready.commandProof);
    await vi.waitFor(() => expect(old.closes).toEqual([{ code: 1013, reason: "backpressure_resync" }]));
    const before = h.db.mutations.length;
    const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "acquire", objectId, tabProof: old.ready.commandProof } });
    expect(response.statusCode).toBe(403); expect(response.json()).toEqual({ code: "connection_unavailable" });
    expect(h.db.mutations).toHaveLength(before); noSecrets(response.body);
  });
  it("denies lease renewal when the current durable connection has changed", async () => {
    const h = harness(); const { ready } = await subscribe(h);
    h.db.state.tab.connection_id = objectId;
    const before = h.db.mutations.length;
    const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "renew", objectId, tabProof: ready.commandProof, proof: { leaseId, token, connectionId: ready.connectionId, writerEpoch: "7" } } });
    expect(response.statusCode).toBe(403); expect(response.json()).toEqual({ code: "connection_unavailable" });
    expect(h.db.mutations).toHaveLength(before); expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
    // Restore for connection-specific cleanup; the request above already observed the changed durable identity.
    h.db.state.tab.connection_id = ready.connectionId;
  });
  it.each(["board", "csrf", "origin", "session"])("denies an admitted proof used with another %s without a lease transaction", async changed => {
    const h = harness(); const { ready } = await subscribe(h);
    const before = h.db.mutations.length;
    const connections = h.db.connect.mock.calls.length;
    const response = await h.app.inject({ method: "POST", url: changed === "board" ? url("leases").replace(board, objectId) : url("leases"),
      headers: { ...headers, ...(changed === "csrf" ? { "x-csrf-token": "wrong" } : {}),
        ...(changed === "origin" ? { origin: "https://attacker.example.test" } : {}),
        ...(changed === "session" ? { cookie: "commonfield_session=other-session" } : {}) },
      payload: { action: "acquire", objectId, tabProof: ready.commandProof } });
    expect(response.statusCode).toBe(changed === "session" ? 401 : 403);
    expect(response.json()).toEqual({ code: changed === "session" ? "authentication_required" : changed === "board" ? "connection_unavailable" : "request_protection_failed" });
    expect(h.db.connect).toHaveBeenCalledTimes(connections); expect(h.db.mutations).toHaveLength(before); noSecrets(response.body);
  });
  it("rejects acquisition when the target is no longer live under the board lock", async () => {
    const h = harness(); const { ready } = await subscribe(h); h.db.state.target = 0;
    const before = h.db.mutations.length;
    const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "acquire", objectId, tabProof: ready.commandProof } });
    expect(response.statusCode).toBe(403); expect(response.json()).toEqual({ code: "connection_unavailable" });
    expect(h.db.mutations).toHaveLength(before); expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body);
  });
  it("rolls back a database lease failure and releases the owned connection", async () => {
    const h = harness(); const { ready } = await subscribe(h); h.db.state.fail = "INSERT INTO public.canvas_text_leases";
    const response = await h.app.inject({ method: "POST", url: url("leases"), headers, payload: { action: "acquire", objectId, tabProof: ready.commandProof } });
    expect(response.statusCode).toBe(500); expect(response.json()).not.toHaveProperty("proof"); expect(h.db.state.lease).toBeNull();
    expect(h.db.sql().at(-1)).toBe("ROLLBACK"); noSecrets(response.body); h.db.state.fail = "";
  });
});
