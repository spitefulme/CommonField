// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { LegacyLeaseUnavailable, withLegacyTextLease } from "../../../src/web/legacy-text-lease.js";

const objectId = "00000000-0000-4000-8000-000000000001";
const proof = { leaseId: objectId, token: "fixture-lease", connectionId: "fixture-connection", writerEpoch: "1" };
const ready = { type: "subscription.ready", commandProof: "fixture-command",
  connectionId: proof.connectionId, writerEpoch: proof.writerEpoch, eventCursor: "0" };

function fixture(frame: unknown = ready, issued = proof, rejectRenewal = false, authBoundary?: "tabs" | "acquire" | "release") {
  const messages: unknown[] = [];
  const operations: string[] = [];
  const close = vi.fn();
  class Socket {
    protocol = "teams-v1-dual-proof";
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    close = close;
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(value: string) {
      messages.push(JSON.parse(value));
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(frame) }));
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/tabs")) {
      expect(init.body).toBeUndefined();
      if (authBoundary === "tabs") return new Response(null, { status: 401 });
      return Response.json({ tabId: objectId, proof: "fixture-continuity" });
    }
    const request = JSON.parse(String(init.body));
    operations.push(request.action);
    expect(request.tabProof).toBe(ready.commandProof);
    expect(request.objectId).toBe(objectId);
    if (request.action === authBoundary) return new Response(null, { status: 401 });
    if (request.action === "acquire") return Response.json({ objectId, proof: issued });
    expect(request.proof).toEqual(proof);
    return new Response(null, { status: request.action === "renew" && rejectRenewal ? 403 : 204 });
  }));
  return { messages, operations, close };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("separates continuity from command proof and releases after sending once", async () => {
  const state = fixture();
  const send = vi.fn(async () => new Response(null, { status: 200 }));
  await expect(withLegacyTextLease(objectId, "csrf", objectId, new AbortController().signal, send))
    .resolves.toMatchObject({ status: 200 });
  expect(state.messages).toEqual([{ type: "subscribe", tabProof: "fixture-continuity" }]);
  expect(send).toHaveBeenCalledWith({ tabProof: ready.commandProof, proof }, expect.any(AbortSignal));
  expect(state.operations).toEqual(["acquire", "release"]);
  expect(state.close).toHaveBeenCalled();
});

it.each([
  [{ ...ready, commandProof: "fixture-continuity" }, proof],
  [ready, { ...proof, connectionId: "different-connection" }],
])("refuses a stale or mismatched proof before dispatch", async (frame, issued) => {
  const state = fixture(frame, issued);
  const send = vi.fn();
  await expect(withLegacyTextLease(objectId, "csrf", objectId, new AbortController().signal, send))
    .rejects.toBeInstanceOf(LegacyLeaseUnavailable);
  expect(send).not.toHaveBeenCalled();
  expect(state.operations).not.toContain("release");
  expect(state.close).toHaveBeenCalled();
});

it("aborts the pending request when the stored lease renewal is denied", async () => {
  vi.useFakeTimers();
  const state = fixture(ready, proof, true);
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const write = withLegacyTextLease(objectId, "csrf", objectId, new AbortController().signal, async (_lease, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("unknown write outcome")), { once: true });
      started();
    }));
  const outcome = expect(write).rejects.toThrow("unknown write outcome");
  await entered;
  await vi.advanceTimersByTimeAsync(10_000);
  await outcome;
  expect(state.operations).toEqual(["acquire", "renew"]);
  expect(state.close).toHaveBeenCalled();
});

it.each(["tabs", "acquire", "release"] as const)(
  "preserves a confirmed authentication denial at legacy lease %s",
  async (boundary) => {
    const { close, operations } = fixture(ready, proof, false, boundary);
    const send = vi.fn(async () => new Response(null, { status: 200 }));
    await expect(withLegacyTextLease(objectId, "csrf", objectId, new AbortController().signal, send))
      .rejects.toMatchObject({ name: "LegacyLeaseAuthorityLost" });
    expect(send).toHaveBeenCalledTimes(boundary === "release" ? 1 : 0);
    expect(operations).toEqual(boundary === "tabs" ? [] : boundary === "acquire" ? ["acquire"] : ["acquire", "release"]);
    if (boundary !== "tabs") expect(close).toHaveBeenCalled();
  },
);

it("does not attempt a lease release after the content request confirms session loss", async () => {
  const { operations, close } = fixture();
  const send = vi.fn(async () => new Response(null, { status: 401 }));
  await expect(withLegacyTextLease(objectId, "csrf", objectId, new AbortController().signal, send))
    .rejects.toMatchObject({ name: "LegacyLeaseAuthorityLost" });
  expect(send).toHaveBeenCalledTimes(1);
  expect(operations).toEqual(["acquire"]);
  expect(close).toHaveBeenCalled();
});
