// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { withLegacyTextLease } from "../../../src/web/legacy-text-lease.js";

const transportObjectId = "00000000-0000-4000-8000-000000000001";
const transportProof = {
  leaseId: transportObjectId,
  token: "transport-renewal-fixture",
  connectionId: "transport-connection",
  writerEpoch: "1",
};
const transportReady = {
  type: "subscription.ready",
  commandProof: "transport-command",
  connectionId: transportProof.connectionId,
  writerEpoch: "1",
  eventCursor: "0",
};

class RenewalCharacterizationSocket {
  protocol = "teams-v1-dual-proof";
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  close = vi.fn();
  constructor() {
    queueMicrotask(() => this.onopen?.());
  }
  send() {
    queueMicrotask(() =>
      this.onmessage?.({ data: JSON.stringify(transportReady) }),
    );
  }
}

function transportDeferred<T>() {
  let complete!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });
  return { promise, complete };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("transport renewal presence skips overlapping ticks without delaying the content dispatch", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", RenewalCharacterizationSocket);
  const renewal = transportDeferred<Response>();
  const content = transportDeferred<Response>();
  const entered = transportDeferred<void>();
  const actions: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      if (url.endsWith("/tabs"))
        return Promise.resolve(
          Response.json({
            tabId: transportObjectId,
            proof: "transport-continuity",
          }),
        );
      const body = JSON.parse(String(init.body)) as { action: string };
      actions.push(body.action);
      if (body.action === "acquire")
        return Promise.resolve(
          Response.json({ objectId: transportObjectId, proof: transportProof }),
        );
      if (body.action === "renew") return renewal.promise;
      return Promise.resolve(new Response(null, { status: 204 }));
    }),
  );
  const send = vi.fn(() => {
    entered.complete();
    return content.promise;
  });
  const write = withLegacyTextLease(
    transportObjectId,
    "csrf",
    transportObjectId,
    new AbortController().signal,
    send,
  );
  await entered.promise;
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(actions).toEqual(["acquire", "renew"]);
  content.complete(new Response(null, { status: 200 }));
  let settled = false;
  const observed = write.then((response) => {
    settled = true;
    return response;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(actions).not.toContain("release");
  renewal.complete(new Response(null, { status: 204 }));
  await expect(observed).resolves.toMatchObject({ status: 200 });
  expect(actions).toEqual(["acquire", "renew", "release"]);
  expect(vi.getTimerCount()).toBe(0);
});
