import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  constructorArgs: vi.fn(),
  query: vi.fn(),
  connect: vi.fn(),
  end: vi.fn(),
  diagnostic: vi.fn(),
}));
vi.mock("pg", () => ({
  default: { Client: class {
    constructor(options: unknown) { mock.constructorArgs(options); }
    query = mock.query; connect = mock.connect; end = mock.end;
  } },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (path: string, encoding: "utf8") => {
      if (path === "/run/secrets/migration_password") return "synthetic";
      if (!/^migrations\/[0-9]{3}_[a-z0-9_]+\.sql$/.test(path)) throw new Error("unexpected read");
      return actual.readFile(path, encoding);
    },
  };
});
vi.mock("../docker/diagnostic.mjs", () => ({ diagnostic: mock.diagnostic }));

const packaged = readdirSync("migrations").filter(name => name.endsWith(".sql")).sort().map(name => ({
  name, sha256: createHash("sha256").update(readFileSync("migrations/" + name)).digest("hex"),
}));
const originalArgv = [...process.argv];
const originalExit = process.exitCode;

afterEach(() => {
  process.argv = [...originalArgv];
  process.exitCode = originalExit;
  vi.resetAllMocks();
});

async function run(
  ledger: typeof packaged | null,
  args = ["--check-installed"],
  grants?: { tables: string[]; rejectTable: string },
) {
  vi.resetModules();
  process.argv = [originalArgv[0]!, "docker/migrate.mjs", ...args];
  process.exitCode = undefined;
  mock.query.mockImplementation(async (sql: string) => {
    if (sql === "SELECT pg_advisory_lock(741920)") return { rows: [] };
    if (sql.includes("to_regclass")) return { rows: [{ ledger: ledger === null ? null : "schema_migrations" }] };
    if (sql.includes("SELECT name,sha256")) return { rows: ledger };
    if (grants && sql.startsWith("SELECT tablename FROM pg_tables"))
      return { rows: grants.tables.map(tablename => ({ tablename })) };
    if (grants && sql === `GRANT SELECT,INSERT,UPDATE,DELETE ON ${grants.rejectTable} TO commonfield_app`)
      throw new Error("synthetic grant rejection");
    // No database operation is ever executed. Unexpected writes are recorded.
    return { rows: [] };
  });
  const entry: string = "../docker/migrate.mjs";
  await import(entry);
  return { exit: process.exitCode ?? 0, queries: mock.query.mock.calls.map(call => call[0] as string) };
}

describe("existing installation migration preflight", () => {
  it("accepts the complete schema26 ledger with no DDL, grants or ledger writes", async () => {
    expect(packaged).toHaveLength(26);
    const result = await run(packaged);
    expect(result.exit).toBe(0);
    expect(result.queries).toEqual([
      "SELECT pg_advisory_lock(741920)",
      "SELECT to_regclass('public.schema_migrations') AS ledger",
      "SELECT name,sha256 FROM public.schema_migrations ORDER BY name",
    ]);
    expect(mock.constructorArgs).toHaveBeenCalledWith(expect.objectContaining({
      user: "commonfield_migration", options: "-c default_transaction_read_only=on",
    }));
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it.each(["missing", "older", "gap", "checksum", "newer"] as const)("refuses %s ledger before mutation", async (mode) => {
    const ledger = mode === "missing" ? null
      : mode === "older" ? packaged.slice(0, -1)
      : mode === "gap" ? packaged.filter((_, i) => i !== 2)
      : mode === "checksum" ? packaged.map((row, i) => i === 0 ? { ...row, sha256: "0".repeat(64) } : row)
      : [...packaged, { name: "027_future.sql", sha256: "a".repeat(64) }];
    const result = await run(ledger);
    expect(result.exit).toBe(1);
    expect(result.queries.every(sql => sql.startsWith("SELECT"))).toBe(true);
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it("rejects unknown arguments before connecting", async () => {
    const result = await run(packaged, ["--unknown"]);
    expect(result.exit).toBe(1);
    expect(mock.connect).not.toHaveBeenCalled();
    expect(result.queries).toEqual([]);
  });

  it("preserves the ordinary migrator's ordered transactional missing migration and grants", async () => {
    const result = await run(packaged.slice(0, -1), []);
    expect(result.exit).toBe(0);
    const begin = result.queries.indexOf("BEGIN");
    const insert = result.queries.indexOf("INSERT INTO public.schema_migrations(name,sha256) VALUES($1,$2)");
    const commit = result.queries.indexOf("COMMIT");
    expect(begin).toBeGreaterThan(0);
    expect(insert).toBe(begin + 2);
    expect(commit).toBe(insert + 1);
    expect(result.queries.slice(commit + 1)).toContain("GRANT SELECT ON writer_epoch TO commonfield_app");
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it("initializes a fresh empty database with every packaged migration exactly once", async () => {
    const result = await run(null, []);
    expect(result.exit).toBe(0);
    expect(result.queries.filter(sql => sql === "BEGIN")).toHaveLength(26);
    expect(result.queries.filter(sql => sql === "COMMIT")).toHaveLength(26);
    expect(mock.query.mock.calls.filter(call => call[0] === "INSERT INTO public.schema_migrations(name,sha256) VALUES($1,$2)")
      .map(call => call[1])).toEqual(packaged.map(row => [row.name, row.sha256]));
    expect(result.queries.find(sql => sql.startsWith("CREATE TABLE public.schema_migrations"))).toBeDefined();
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it("upgrades the matching schema24 prefix with only the two Unit 4 migrations", async () => {
    const result = await run(packaged.slice(0, 24), []);
    expect(result.exit).toBe(0);
    expect(result.queries.filter(sql => sql === "BEGIN")).toHaveLength(2);
    expect(result.queries.filter(sql => sql === "COMMIT")).toHaveLength(2);
    expect(mock.query.mock.calls.filter(call => call[0] === "INSERT INTO public.schema_migrations(name,sha256) VALUES($1,$2)").map(call => call[1])).toEqual([
      ["025_board_lifecycle.sql", packaged[24]!.sha256], ["026_login_attempt_limits.sql", packaged[25]!.sha256],
    ]);
  });

  it("ordinary schema26 migration replay refreshes existing grants without SQL or ledger inserts", async () => {
    const result = await run(packaged, []);
    expect(result.exit).toBe(0);
    expect(result.queries).not.toContain("BEGIN");
    expect(result.queries.some(sql => /CREATE TABLE|INSERT INTO public.schema_migrations/.test(sql))).toBe(false);
    expect(result.queries).toContain("GRANT SELECT ON writer_epoch TO commonfield_app");
    expect(mock.constructorArgs.mock.calls[0]?.[0]).not.toHaveProperty("options");
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it("the legacy grant refresh can partially apply before failure; check-only never enters it", async () => {
    const grants = { tables: ["users", "memberships"], rejectTable: "memberships" };
    const old = await run(packaged, [], grants);
    expect(old.exit).toBe(1);
    const first = "GRANT SELECT,INSERT,UPDATE,DELETE ON users TO commonfield_app";
    const second = "GRANT SELECT,INSERT,UPDATE,DELETE ON memberships TO commonfield_app";
    expect(old.queries.indexOf(first)).toBeGreaterThan(0);
    expect(old.queries.indexOf(second)).toBe(old.queries.indexOf(first) + 1);
    expect(old.queries).not.toContain("BEGIN");
    expect(old.queries).not.toContain("ROLLBACK");
    expect(mock.end).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    const check = await run(packaged, ["--check-installed"], grants);
    expect(check.exit).toBe(0);
    expect(check.queries).toEqual([
      "SELECT pg_advisory_lock(741920)",
      "SELECT to_regclass('public.schema_migrations') AS ledger",
      "SELECT name,sha256 FROM public.schema_migrations ORDER BY name",
    ]);
    expect(mock.end).toHaveBeenCalledOnce();
  });
});
