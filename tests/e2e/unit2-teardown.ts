import { performance } from "node:perf_hooks";
import { types } from "node:util";
import type { Pool, PoolClient } from "pg";

type Outcome = { step: string; state: "settled" | "failed" | "timed-out"; errorClass?: string };

export async function withFixtureCleanup(body: () => Promise<void>, ...cleanup: Array<() => Promise<unknown>>) {
  const failures: unknown[] = [];
  try { await body(); }
  catch (error) { failures.push(error); }
  for (const dispose of cleanup) {
    try { await dispose(); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 1) throw new AggregateError(failures, "Fixture body or cleanup failed");
  if (failures.length === 1) throw failures[0];
}

export function ownPending<T>(
  pending: Promise<T>, close: (resource: T) => unknown, own: (dispose: () => Promise<void>) => () => Promise<void>,
) {
  const dispose = own(async () => { await close(await pending); });
  return pending.then((resource) => ({ resource, dispose }));
}

const domExceptionName = Object.getOwnPropertyDescriptor(DOMException.prototype, "name")?.get;

function category(error: unknown) {
  // Brand checks work across realms. These labels describe failures only.
  try {
    let name: unknown;
    if (types.isNativeError(error)) {
      if (error.message === "Connection terminated unexpectedly") return "ConnectionTerminated";
      name = error.name;
    } else if (error !== null && typeof error === "object") {
      name = domExceptionName?.call(error);
    }
    if (typeof name === "string" && ["Error", "TypeError", "RangeError", "AbortError", "AggregateError"].includes(name))
      return name;
  } catch {
    // Unbranded values and inaccessible fields get the fixed fallback label.
  }
  return "UnknownError";
}

export type DisposeEvent = "begin" | "end" | "failed" | "timeout" | "late-end" | "late-failed";

export function fixtureTeardown(timeoutMs = 2_000, trace?: (step: string, event: DisposeEvent) => void) {
  const note = (step: string, event: DisposeEvent) => {
    try { trace?.(step, event); } catch { /* Diagnostics cannot change settlement. */ }
  };
  const outcomes: Outcome[] = [];
  const seen = new WeakSet<object>();
  const observe = (step: string, error: unknown) => {
    if (typeof error === "object" && error !== null) {
      if (seen.has(error)) return;
      seen.add(error);
    }
    outcomes.push({ step, state: "failed", errorClass: category(error) });
  };
  return {
    observe,
    own(name: string, dispose: () => unknown) {
      let result: Promise<void> | undefined;
      return () => result ??= (async () => {
        const cutoff = performance.now() + timeoutMs;
        let expired = false;
        const timedOut: Outcome = { step: name, state: "timed-out" };
        const expire = () => {
          if (!expired) {
            expired = true;
            note(name, "timeout");
          }
          return timedOut;
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const overdue = new Promise<Outcome>((resolve) => {
          timer = setTimeout(() => resolve(expire()), timeoutMs);
        });
        const complete = (outcome: Outcome, state: "end" | "failed"): Outcome => {
          // Promise reactions can run before an overdue timer when the loop was
          // blocked. Only a completion observed before the fixed cut can win.
          if (expired || performance.now() >= cutoff) {
            expire();
            note(name, state === "end" ? "late-end" : "late-failed");
            return timedOut;
          }
          note(name, state);
          return outcome;
        };
        note(name, "begin");
        const attempt = Promise.resolve().then(dispose).then(
          (): Outcome => complete({ step: name, state: "settled" }, "end"),
          (error): Outcome => complete({ step: name, state: "failed", errorClass: category(error) }, "failed"),
        );
        try { outcomes.push(await Promise.race([attempt, overdue])); }
        finally { clearTimeout(timer); }
      })();
    },
    async finish(required: readonly (() => Promise<void>)[], writeReport: (outcomes: Outcome[], bodyErrorClasses: string[]) => Promise<void>,
      markSettled: () => Promise<void>, bodyFailure: readonly unknown[] = []) {
      for (const dispose of required) {
        try { await dispose(); }
        catch (error) { observe("cleanup-dispatch", error); }
      }
      const failures = [...bodyFailure];
      try {
        await writeReport(outcomes.slice(), bodyFailure.map(category));
        if (outcomes.every(({ state }) => state === "settled")) await markSettled();
      } catch (error) { observe("settlement-evidence", error); }
      failures.push(...outcomes.filter(({ state }) => state !== "settled")
        .map(({ step, state, errorClass }) => new Error([step, state, errorClass].filter(Boolean).join(" "))));
      if (failures.length) throw new AggregateError(failures, "U2 browser fixture or teardown failed", { cause: bodyFailure[0] ?? failures[0] });
    },
  };
}

export async function rollbackAndRelease(
  client: { query(sql: string): Promise<unknown>; release(destroy?: boolean): void },
  timeoutMs = 1_000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.query("ROLLBACK"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("fixture rollback did not settle")), timeoutMs);
      }),
    ]);
  } catch (rollback) {
    try { client.release(true); }
    catch (release) { throw new AggregateError([rollback, release], "fixture blocker rollback and release failed"); }
    throw rollback;
  } finally { clearTimeout(timer); }
  client.release();
}


export function observePgPool(pool: Pick<Pool, "on" | "end">, observe: (step: string, error: unknown) => void) {
  const open = new Set<Promise<void>>();
  const phase = new WeakMap<PoolClient, "checked-out" | "idle">();
  let nextClient = 0;
  let closing = false;
  pool.on("error", (error) => observe("postgres-pool", error));
  pool.on("connect", (client) => {
    const id = ++nextClient;
    // pg-pool can resolve pool.end() while removed clients are still closing.
    const ended = new Promise<void>((resolve) => { client.once("end", resolve); });
    open.add(ended);
    void ended.then(() => open.delete(ended));
    client.on("error", (error) => {
      const state = phase.get(client) ?? "connecting";
      observe(`postgres-client-${id}-${state}${closing ? "-pool-end" : ""}`, error);
    });
  });
  pool.on("acquire", (client) => { phase.set(client, "checked-out"); });
  pool.on("release", (_error, client) => { phase.set(client, "idle"); });

  return async () => {
    closing = true;
    await pool.end();
    await Promise.all(open);
  };
}
