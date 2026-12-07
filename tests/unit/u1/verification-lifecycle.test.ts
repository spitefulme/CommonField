import { expect, test, vi } from "vitest";
import type { Pool } from "pg";
import { readFileSync } from "node:fs";
import { deadlinePool } from "../../integration/u1/registration.js";
import { withContexts } from "../../e2e/contexts.js";
import { PostgresWriterAuthority } from "../../../src/writer-authority/postgres-writer-authority.js";

function database(
  query = vi.fn(async (sql: string) => {
    void sql;
    return { rows: [] as object[] };
  }),
) {
  const client = { query, release: vi.fn(), on: vi.fn() };
  const raw = {
    connect: vi.fn(async () => client),
    query,
    end: vi.fn(async () => {}),
  };
  return { client, raw, pool: raw as unknown as Pool };
}
test("the actual writer authority cannot begin its next statement after expiry", async () => {
  let active = true;
  const db = database(
    vi.fn(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        active = false;
        return { rows: [{ acquired: true }] };
      }
      if (sql.startsWith("UPDATE writer_epoch"))
        return { rows: [{ generation: "1" }] };
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
      return { rows: [] };
    }),
  );
  const authority = new PostgresWriterAuthority(
    deadlinePool(db.pool, () => {
      if (!active) throw new Error("expired");
      return 1000;
    }),
    { lockKey: 741921, probeMs: 5000 },
  );
  try {
    await expect(authority.acquire(1000)).rejects.toThrow("expired");
    expect(db.client.query.mock.calls.map(([sql]) => sql)).not.toContain(
      "BEGIN",
    );
  } finally {
    await authority.close();
  }
});
test("migration queries are refused before checkout when expired", async () => {
  const db = database();
  const guarded = deadlinePool(db.pool, () => {
    throw new Error("expired");
  });
  await expect(guarded.query("TRUNCATE TABLE users")).rejects.toThrow(
    "expired",
  );
  expect(db.raw.connect).not.toHaveBeenCalled();
  expect(db.client.query).not.toHaveBeenCalled();
  await guarded.end();
  expect(db.raw.end).toHaveBeenCalledOnce();
});
test("a checkout which outlives the allowance is destroyed", async () => {
  const db = database();
  let active = true;
  db.raw.connect.mockImplementation(async () => {
    active = false;
    return db.client;
  });
  const guarded = deadlinePool(db.pool, () => {
    if (!active) throw new Error("expired");
    return 1000;
  });
  await expect(guarded.connect()).rejects.toThrow("expired");
  expect(db.client.release).toHaveBeenCalledWith(true);
});
test("expiry still permits rollback and advisory unlock, never another commit", async () => {
  const db = database();
  let active = true;
  const guarded = deadlinePool(db.pool, () => {
    if (!active) throw new Error("expired");
    return 1000;
  });
  const client = await guarded.connect();
  active = false;
  await client.query("ROLLBACK");
  await client.query("SELECT pg_advisory_unlock($1)", [741921]);
  await expect(client.query("COMMIT")).rejects.toThrow("expired");
  client.release();
  expect(db.client.release).toHaveBeenCalledWith(true);
  expect(db.client.query.mock.calls.map(([sql]) => sql)).toEqual([
    "ROLLBACK",
    "SELECT pg_advisory_unlock($1)",
  ]);
});
test("a failed query does not return a possibly busy connection to the pool", async () => {
  const db = database(
    vi.fn(async (sql: string) => {
      void sql;
      throw new Error("query_failure");
    }),
  );
  await expect(
    deadlinePool(db.pool, () => 1000).query("SELECT 1"),
  ).rejects.toThrow("query_failure");
  expect(db.client.release).toHaveBeenCalledWith(true);
});
test("the exclusive fixture healthcheck connects to postgres, not the tested database", () => {
  expect(readFileSync("compose.u1-qa.yaml", "utf8")).toContain(
    'test: [CMD-SHELL, "pg_isready -U postgres -d postgres"]',
  );
  expect(
    readFileSync("Dockerfile", "utf8").split("RUN node scripts/release-suite.mjs")[0],
  ).toContain("compose.u1-qa.yaml");
});
test("failure creating the second browser context closes the first", async () => {
  const first = { close: vi.fn(async () => {}) };
  const create = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("second_failed"));
  await expect(withContexts(create, vi.fn())).rejects.toThrow("second_failed");
  expect(first.close).toHaveBeenCalledOnce();
});
test("browser context close failure cannot turn into a successful test", async () => {
  const first = {
    close: vi.fn(async () => {
      throw new Error("close_failed");
    }),
  };
  const second = { close: vi.fn(async () => {}) };
  const create = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  await expect(withContexts(create, async () => "success")).rejects.toThrow();
  expect(first.close).toHaveBeenCalledOnce();
  expect(second.close).toHaveBeenCalledOnce();
});
test("body and cleanup errors are preserved after every acquired context closes", async () => {
  const body = new Error("body_failed");
  const cleanup = new Error("close_failed");
  const first = {
    close: vi.fn(async () => {
      throw cleanup;
    }),
  };
  const second = { close: vi.fn(async () => {}) };
  const create = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  const error = await withContexts(create, async () => {
    throw body;
  }).catch((e) => e);
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.errors).toEqual([body, cleanup]);
  expect(second.close).toHaveBeenCalledOnce();
});
