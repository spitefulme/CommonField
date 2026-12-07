import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyTeamsTextLease } from "../../../src/server/teams-tab-lease.js";

const proof = "p".repeat(43);
const digest = createHash("sha256").update(proof).digest();
const origin = { actorId: "fixture-actor", teamId: "fixture-team", boardId: "fixture-board",
  tabId: "fixture-tab", sessionDigest: Buffer.alloc(32, 1), writerGeneration: "7", writerNonce: "fixture-writer",
  isOriginCurrent: () => true };
const installed = { lease_id: "expired-owner-lease", tab_id: "previous-tab", connection_id: "previous-connection", token_digest: digest };
function database(owner: boolean) {
  const query = vi.fn(async (sql: string) => {
    const response = (rows: object[] = []) => ({ rows, rowCount: rows.length });
    if (sql.includes("FROM writer_epoch")) return response([{ generation: "7", owner_nonce: "fixture-writer" }]);
    if (sql.includes("FROM public.sessions") || sql.includes("UNION ALL SELECT 1")) return response([{}]);
    if (sql.includes("lifecycle_revision")) return response([{ lifecycle_revision: "1" }]);
    if (sql.includes("canvas_event_cursor")) return response([{ canvas_event_cursor: "1" }]);
    if (sql.includes("continuity_digest")) return response([{ connection_id: "replacement", writer_epoch: "7", command_digest: digest }]);
    if (sql.includes("SELECT lease_id")) return response([installed]);
    if (sql.includes("u.display_name")) return response(owner ? [{ display_name: "Fixture owner" }] : []);
    if (sql.includes("INSERT INTO public.canvas_text_leases")) return response([{
      server_time: new Date(0), expires_at: new Date(30000),
    }]);
    return response();
  });
  return { query };
}
describe("Teams lease acquisition under the authoritative board cut", () => {
  it("reclaims an unexpired row with no current authorized owner using a fresh lease identity", async () => {
    const db = database(false);
    const result = await applyTeamsTextLease(db as never, origin, { action: "acquire", objectId: "fixture", tabProof: proof });
    expect(result.status).toBe("granted");
    if (result.status === "granted") {
      expect(result.lease.proof.leaseId).not.toBe(installed.lease_id);
      expect(result.lease.proof.connectionId).toBe("replacement");
    }
  });
  it("keeps a live authoritative owner's lease and denies an old proof", async () => {
    const db = database(true);
    expect(await applyTeamsTextLease(db as never, origin, { action: "acquire", objectId: "fixture", tabProof: proof }))
      .toEqual({ status: "conflict", ownerDisplayName: "Fixture owner" });
    expect(await applyTeamsTextLease(db as never, origin, { action: "release", objectId: "fixture", tabProof: proof,
      proof: { leaseId: installed.lease_id, token: proof, connectionId: installed.connection_id, writerEpoch: "7" } }))
      .toEqual({ status: "denied" });
    expect(db.query.mock.calls.some(([sql]) => /^(INSERT|DELETE)/.test(sql))).toBe(false);
  });
});
