import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stickyReadinessObservation } from "../../e2e/unit2-sticky-readiness.js";
import { runInNewContext } from "node:vm";
import { Duplex } from "node:stream";
import pg from "pg";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { fixtureTeardown, observePgPool, ownPending, rollbackAndRelease, withFixtureCleanup } from "../../e2e/unit2-teardown.js";

function withShortTeardownClock<Args extends unknown[]>(test: (...args: Args) => Promise<void>) {
  return async (...args: Args) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      // The disposer compares a Node monotonic reading as well as racing a timer.
      const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
      try { await test(...args); }
      finally { clock.mockRestore(); }
    } finally { vi.useRealTimers(); }
  };
}

it("reports a terminated connection and rollback failure, then still closes all other resources", async () => {
  const teardown = fixtureTeardown();
  const order: string[] = [];
  const client = new EventEmitter();
  const terminated = new Error("Connection terminated unexpectedly");
  client.on("error", (error) => teardown.observe("postgres-client", error));
  const release = vi.fn(() => { order.push("release"); });
  const blocker = teardown.own("board-blocker", () => rollbackAndRelease({
    query: async () => { client.emit("error", terminated); throw terminated; }, release,
  }));
  const socket = teardown.own("socket", () => { order.push("socket"); });
  const app = teardown.own("app", () => { order.push("app"); throw new TypeError("private error detail"); });
  const authority = teardown.own("writer", () => { order.push("writer"); });
  const pool = teardown.own("pool", () => { order.push("pool"); });
  const report = vi.fn();
  const marked = vi.fn();
  const original = new Error("original assertion");
  await expect(teardown.finish([blocker, socket, app, authority, pool], report, marked, [original]))
    .rejects.toMatchObject({ errors: [original, expect.any(Error), expect.any(Error), expect.any(Error)] });
  expect(release).toHaveBeenCalledWith(true);
  expect(order).toEqual(["release", "socket", "app", "writer", "pool"]);
  expect(report).toHaveBeenCalledWith([
    { step: "postgres-client", state: "failed", errorClass: "ConnectionTerminated" },
    { step: "board-blocker", state: "failed", errorClass: "ConnectionTerminated" },
    { step: "socket", state: "settled" },
    { step: "app", state: "failed", errorClass: "TypeError" },
    { step: "writer", state: "settled" }, { step: "pool", state: "settled" },
  ], ["Error"]);
  expect(marked).not.toHaveBeenCalled();
});

it("retains timeout uncertainty and attempts the later step even if early cleanup never replies", withShortTeardownClock(async () => {
  const teardown = fixtureTeardown(5);
  const blocked = teardown.own("socket", () => new Promise(() => {}));
  const callback = vi.fn();
  const close = teardown.own("pool", callback);
  const report = vi.fn(), marked = vi.fn();
  await Promise.all([
    expect(teardown.finish([blocked, close], report, marked)).rejects.toBeInstanceOf(AggregateError),
    vi.advanceTimersByTimeAsync(5),
  ]);
  expect(report).toHaveBeenCalledWith([{ step: "socket", state: "timed-out" }, { step: "pool", state: "settled" }], []);
  expect(callback).toHaveBeenCalledOnce();
  expect(marked).not.toHaveBeenCalled();
}));

it("records actual clean settlement separately and still rejects an original test assertion", async () => {
  const teardown = fixtureTeardown();
  const close = vi.fn();
  const dispose = teardown.own("pool", close);
  const marker = vi.fn();
  const original = new Error("fixture assertion");
  await dispose();
  await expect(teardown.finish([dispose], vi.fn(), marker, [original]))
    .rejects.toMatchObject({ errors: [original] });
  expect(close).toHaveBeenCalledOnce();
  expect(marker).toHaveBeenCalledOnce();
});

it("withholds settlement when the diagnostic file write itself fails", async () => {
  const teardown = fixtureTeardown();
  const marker = vi.fn();
  const close = vi.fn();
  await expect(teardown.finish([teardown.own("pool", close)], async () => {
    throw new Error("private journal failure");
  }, marker)).rejects.toMatchObject({ cause: expect.objectContaining({ message: "settlement-evidence failed Error" }) });
  expect(close).toHaveBeenCalledOnce();
  expect(marker).not.toHaveBeenCalled();
});

it("observes the installed pg client unexpected-close path with an inert stream", async () => {
  const teardown = fixtureTeardown();
  class InertSocket extends Duplex {
    connect() { return this; }
    setNoDelay() { return this; }
    override _read() {}
    override _write(_chunk: unknown, _encoding: BufferEncoding, done: () => void) { done(); }
  }
  const socket = new InertSocket();
  const client = new pg.Client({ host: "inert", user: "fixture", database: "fixture",
    password: "fixture", ssl: false, stream: () => socket });
  const opening = client.connect();
  socket.destroy();
  let failure: unknown;
  try { await opening; } catch (error) { failure = error; }
  expect(failure).toMatchObject({ message: "Connection terminated unexpectedly" });
  teardown.observe("postgres-inert-close", failure);
  const report = vi.fn(), marked = vi.fn();
  await expect(teardown.finish([], report, marked)).rejects.toBeInstanceOf(AggregateError);
  expect(report).toHaveBeenCalledWith([{ step: "postgres-inert-close", state: "failed", errorClass: "ConnectionTerminated" }], []);
  expect(marked).not.toHaveBeenCalled();
});

it("destroys the owned checkout if its rollback never completes", async () => {
  const release = vi.fn();
  await expect(rollbackAndRelease({ query: () => new Promise(() => {}), release }, 5))
    .rejects.toThrow("fixture rollback did not settle");
  expect(release).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(["rejects", "hangs"] as const)("runs later disposers after cancellation and a PG cleanup that %s", withShortTeardownClock(async (failure) => {
  const teardown = fixtureTeardown(5);
  const abort = new DOMException("cancelled at body deadline", "AbortError");
  const cancelledBody = new AbortController();
  const body = new Promise<never>((_, reject) => {
    cancelledBody.signal.addEventListener("abort", () => reject(cancelledBody.signal.reason), { once: true });
  });
  const order: string[] = [];
  const pgClose = teardown.own("pool", () => {
    order.push("pool");
    if (failure === "rejects") throw new Error("Connection terminated unexpectedly");
    return new Promise(() => {});
  });
  const later = teardown.own("app", () => { order.push("app"); });
  const report = vi.fn();
  const marker = vi.fn();
  cancelledBody.abort(abort);
  const failed = await body.catch((error: unknown) => error);
  await Promise.all([
    expect(teardown.finish([
      async () => { throw new TypeError("diagnostic dispatcher failed"); }, pgClose, later,
    ], report, marker, [failed])).rejects.toMatchObject({ cause: abort }),
    vi.advanceTimersByTimeAsync(failure === "hangs" ? 5 : 0),
  ]);
  expect(order).toEqual(["pool", "app"]);
  expect(report).toHaveBeenCalledWith([
    { step: "cleanup-dispatch", state: "failed", errorClass: "TypeError" },
    failure === "rejects" ? { step: "pool", state: "failed", errorClass: "ConnectionTerminated" }
      : { step: "pool", state: "timed-out" },
    { step: "app", state: "settled" },
  ], ["AbortError"]);
  expect(marker).not.toHaveBeenCalled();
}));

it("owns a late acquisition during teardown and never promotes a timed-out marker", withShortTeardownClock(async () => {
  const teardown = fixtureTeardown(5);
  let resolve!: (resource: { close: () => void }) => void;
  const pending = new Promise<{ close: () => void }>((done) => { resolve = done; });
  const required: Array<() => Promise<void>> = [];
  const closing = vi.fn();
  const opening = ownPending(pending, (resource) => resource.close(), (dispose) => {
    const step = teardown.own("pending-context", dispose);
    required.push(step);
    return step;
  });
  const pool = vi.fn();
  const marker = vi.fn();
  const report = vi.fn();
  await Promise.all([
    expect(teardown.finish([...required, teardown.own("pool", pool)], report, marker)).rejects.toBeInstanceOf(AggregateError),
    vi.advanceTimersByTimeAsync(5),
  ]);
  expect(pool).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith([
    { step: "pending-context", state: "timed-out" }, { step: "pool", state: "settled" },
  ], []);
  expect(marker).not.toHaveBeenCalled();
  resolve({ close: closing });
  await opening;
  await vi.waitFor(() => expect(closing).toHaveBeenCalledOnce());
  expect(marker).not.toHaveBeenCalled();
}));

function delayedPgPool(onClientEnding: () => void = () => {}) {
  class DelayedEndSocket extends Duplex {
    connect() { queueMicrotask(() => this.emit("connect")); return this; }
    setNoDelay() { return this; }
    override _read() {}
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
      // The inert startup response only establishes the local client lifecycle.
      if (chunk[0] === 0) this.push(Buffer.from("5a0000000549", "hex"));
      if (chunk[0] === 0x58) onClientEnding();
      done();
    }
  }
  const socket = new DelayedEndSocket({ autoDestroy: false });
  const pool = new pg.Pool({ host: "inert", user: "fixture", database: "fixture",
    password: "fixture", ssl: false, stream: () => socket });
  return { pool, socket };
}

it("waits for the installed pool's physical client end before marking settlement", async () => {
  let signalEnd!: () => void;
  const ending = new Promise<void>((resolve) => { signalEnd = resolve; });
  const { pool, socket } = delayedPgPool(signalEnd);
  const teardown = fixtureTeardown();
  const close = observePgPool(pool, teardown.observe);
  const client = await pool.connect();
  client.release();
  const marker = vi.fn();
  const result = teardown.finish([teardown.own("pool", close)], vi.fn(), marker);
  try {
    await ending;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(marker).not.toHaveBeenCalled();
  } finally {
    socket.destroy();
    await result;
  }
  expect(marker).toHaveBeenCalledOnce();
});

it("identifies a checked-out client’s abrupt end and keeps later settlement blocked", async () => {
  const { pool, socket } = delayedPgPool();
  const teardown = fixtureTeardown();
  const close = observePgPool(pool, teardown.observe);
  const client = await pool.connect();
  const ended = new Promise<void>((resolve) => { client.once("end", resolve); });
  socket.destroy();
  await ended;
  client.release(true);
  const later = vi.fn(), marker = vi.fn(), report = vi.fn();
  await expect(teardown.finish([
    teardown.own("pool", close), teardown.own("later", later),
  ], report, marker)).rejects.toMatchObject({
    cause: expect.objectContaining({ message: "postgres-client-1-checked-out failed ConnectionTerminated" }),
  });
  expect(later).toHaveBeenCalledOnce();
  expect(marker).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith([
    { step: "postgres-client-1-checked-out", state: "failed", errorClass: "ConnectionTerminated" },
    { step: "pool", state: "settled" }, { step: "later", state: "settled" },
  ], []);
});

it("reports sanitized cross-realm errors without marking failed cleanup settled", async () => {
  const foreignError: unknown = runInNewContext('new TypeError("private detail")');
  const abort = runInNewContext('new DOMException("private detail", "AbortError")', { DOMException }) as unknown;
  expect(foreignError).not.toBeInstanceOf(Error);
  const unsafeName = new Error();
  Object.defineProperty(unsafeName, "name", { get() { throw new Error("getter detail"); } });
  const unsafeMessage = new Error();
  Object.defineProperty(unsafeMessage, "message", { get() { throw new Error("getter detail"); } });
  const inputs: Array<[string, unknown, string]> = [
    ["foreign-error", foreignError, "TypeError"],
    ["abort", abort, "AbortError"],
    ["forgery", { name: "AbortError", message: "Connection terminated unexpectedly" }, "UnknownError"],
    ["forged-prototype", Object.create(DOMException.prototype), "UnknownError"],
    ["primitive", "AbortError", "UnknownError"],
    ["proxy", new Proxy(new Error(), { get() { throw new Error("proxy detail"); } }), "UnknownError"],
    ["name-getter", unsafeName, "UnknownError"],
    ["message-getter", unsafeMessage, "UnknownError"],
  ];
  const teardown = fixtureTeardown();
  const report = vi.fn();
  const marked = vi.fn();
  const required = inputs.map(([step, value]) => teardown.own(step, () => { throw value; }));
  await expect(teardown.finish(required, report, marked)).rejects.toBeInstanceOf(AggregateError);
  expect(report).toHaveBeenCalledExactlyOnceWith(inputs.map(([step, , errorClass]) =>
    ({ step, errorClass, state: "failed" })), []);
  expect(marked).not.toHaveBeenCalled();
});

it.each(["body", "cleanup", "both"] as const)("preserves %s failures and dispatches later cleanup", async (failed) => {
  const body = new Error("body");
  const cleanup = new Error("closed page");
  const later = vi.fn(async () => undefined);
  const result = withFixtureCleanup(async () => {
    if (failed !== "cleanup") throw body;
  }, async () => {
    if (failed !== "body") throw cleanup;
  }, later);
  if (failed === "both") await expect(result).rejects.toMatchObject({ errors: [body, cleanup] });
  else await expect(result).rejects.toBe(failed === "body" ? body : cleanup);
  expect(later).toHaveBeenCalledOnce();
});

it("releases a held route before draining it", async () => {
  let release!: () => void;
  const route = new Promise<void>((resolve) => { release = resolve; });
  const drained = vi.fn();
  const body = new Error("body");
  await expect(withFixtureCleanup(async () => { throw body; }, async () => {
    release();
    await route;
    drained();
  })).rejects.toBe(body);
  expect(drained).toHaveBeenCalledOnce();
});

it("refuses a context close observed after the fixed cutoff even if the timer has not fired", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const events: string[] = [];
  try {
    const teardown = fixtureTeardown(2000, (step, event) => {
      if (step !== "context") return;
      events.push(event);
      if (event === "begin") clock.mockReturnValue(2001);
      throw new Error("observer unavailable");
    });
    const close = teardown.own("context", () => undefined);
    const pool = vi.fn();
    const report = vi.fn();
    const marker = vi.fn();
    const original = new Error("original assertion");
    await expect(teardown.finish([close, teardown.own("pool", pool)], report, marker, [original]))
      .rejects.toMatchObject({ cause: original });
    expect(events).toEqual(["begin", "timeout", "late-end"]);
    expect(report).toHaveBeenCalledWith([
      { step: "context", state: "timed-out" }, { step: "pool", state: "settled" },
    ], ["Error"]);
    expect(pool).toHaveBeenCalledOnce();
    expect(marker).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
});

it("records allowlisted readiness and defers bounded disposal notes", async () => {
  const root = mkdtempSync(join(tmpdir(), "u2-observation-"));
  const file = join(root, "sticky-readiness.jsonl");
  try {
    const observe = stickyReadinessObservation(file, () => true);
    observe.beginCleanup();
    observe.dispose("primary-playwright-context", "timeout");
    expect(existsSync(file)).toBe(false);
    observe.finishCleanup();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    observe.dispose("primary-playwright-context", "late-end");
    const response = { status: () => 503 };
    await expect(observe.request(async () => {
      observe.capture(JSON.stringify({ ready: false, code: "private-code", cookie: "private-value" }));
      return response;
    }, () => ({ generation: false, nonce: false }))).resolves.toBe(response);
    for (let i = 0; i < 100; i++) observe.phase("context-close");
    const data = readFileSync(file, "utf8");
    const lines = data.trimEnd().split("\n");
    expect(lines).toHaveLength(64);
    expect(lines.every(line => Buffer.byteLength(line) < 256)).toBe(true);
    expect(data).not.toContain("private-");
    expect(JSON.parse(lines[3]!)).toMatchObject({
      status: 503, ready: false, code: "other", generation: false, nonce: false,
    });
    expect(lines.slice(0, 2).map(line => JSON.parse(line).state)).toEqual(["timeout", "late-end"]);
  } finally { rmSync(root, { recursive: true }); }
});
