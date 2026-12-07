import path from "node:path";
import { afterAll, beforeEach } from "vitest";
import { Pool, type PoolClient } from "pg";
import { PostgresWriterAuthority } from "../../../src/writer-authority/postgres-writer-authority.js";
import { validateBootstrapOperatorRecord } from "../../../src/server/runtime-config.js";
import type { ProtectedBootstrapPgFixture } from "./protected-bootstrap.pg.js";
import {
  deadlinePool,
  loadRegistration,
  privateFile,
  privateJson,
  recordPhase,
  verifyTarget,
} from "./registration.js";

if (
  Object.keys(process.env).some((key) => /^(PG[A-Z_]|DATABASE_URL$)/.test(key))
)
  throw new Error("u1_ambient_pg_config");
const run = await loadRegistration();
const { r, directory, origin } = run;
const check = () => {
  verifyTarget(run, "app", "stopped");
  verifyTarget(run, "postgres", "running");
};
check();
await recordPhase(run, "pg-started");
const loginPassword = (
  await privateFile(path.join(directory, "operator-password"))
).replace(/\r?\n$/, "");
const operatorRecord = validateBootstrapOperatorRecord(
  await privateJson(path.join(directory, "operator-record.json")),
);
if (!loginPassword) throw new Error("u1_operator_required");

const roles = ["app", "writer", "migration"] as const;
const [app, writer, migration] = (await Promise.all(
  roles.map(async (role) =>
    deadlinePool(
      new Pool({
        host: "127.0.0.1",
        port: r.pgPort,
        database: "commonfield",
        user: `commonfield_${role}`,
        password: (
          await privateFile(path.join(directory, `${role}_password`))
        ).trim(),
        application_name: `commonfield-u1-${r.appId.slice(0, 12)}-${role}`,
        ssl: false,
        max: role === "app" ? 4 : 2,
        connectionTimeoutMillis: 3000,
        statement_timeout: 10000,
        query_timeout: 12000,
      }),
      run.remaining,
    ),
  ),
)) as [Pool, Pool, Pool];
const authority = new PostgresWriterAuthority(writer, {
  lockKey: 741921,
  probeMs: 5000,
});
const tables =
  "invitation_lookup_audit, invitation_lookup_quota, operation_receipts, invitation_delivery_attempts, invitations, stickies, boards, sessions, memberships, teams, users, bootstrap_state";
const counts = `SELECT (${tables
  .split(", ")
  .map((table) => `(SELECT count(*) FROM public.${table})`)
  .join("+")})::text AS total`;
const symbol = Symbol.for("commonfield.protected-bootstrap.pg.fixture.v1");
let verified = false;
let failed = false;
let started = 0;
beforeEach(({ onTestFailed }) => {
  started++;
  onTestFailed(() => {
    failed = true;
  });
});
let fault: Parameters<ProtectedBootstrapPgFixture["armFailure"]>[0] | undefined;
// Only the fixture's acquired clients are decorated. All SQL and transactions use pg.
async function connect(): Promise<PoolClient> {
  run.remaining();
  const client = await app.connect();
  try {
    run.remaining();
  } catch (e) {
    client.release(true);
    throw e;
  }
  return new Proxy(client, {
    get(raw, member) {
      if (member === "query")
        return async (sql: string, values?: unknown[]) => {
          const rollback = /^ROLLBACK\s*$/i.test(sql);
          if (!rollback) run.remaining();
          if (fault === "before_commit" && /^COMMIT\s*$/i.test(sql)) {
            fault = undefined;
            throw new Error("u1_injected_before_commit");
          }
          const result = await raw.query(sql, values);
          if (
            fault &&
            new RegExp(`^INSERT INTO (?:public\\.)?${fault}\\s*\\(`, "i").test(
              sql,
            )
          ) {
            fault = undefined;
            throw new Error("u1_injected_after_write");
          }
          return result;
        };
      const value: unknown = Reflect.get(raw, member);
      return typeof value === "function" ? value.bind(raw) : value;
    },
  });
}
const guarded = new Proxy(app, {
  get(target, key) {
    if (key === "connect") return connect;
    if (key === "query")
      return async (sql: string, values?: unknown[]) => {
        const client = await connect();
        try {
          return await client.query(sql, values);
        } finally {
          client.release();
        }
      };
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
async function attest() {
  check();
  for (const [pool, role] of [
    [app, "app"],
    [writer, "writer"],
    [migration, "migration"],
  ] as const) {
    const {
      rows: [row],
    } = await pool.query(`SELECT current_database() AS db, current_user AS role,
      session_user AS login, pg_catalog.host(inet_server_addr()) AS address,
      (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,
      current_setting('server_version_num') AS version,
      has_table_privilege(current_user,'public.writer_epoch','UPDATE') AS epoch_write,
      has_table_privilege(current_user,'public.users','INSERT') AS user_write,
      (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit OR rolbypassrls OR rolreplication
       FROM pg_roles WHERE rolname=current_user) AS elevated`);
    if (
      row?.db !== "commonfield" ||
      row.oid !== r.databaseOid ||
      row.address !== r.serverAddress ||
      row.role !== `commonfield_${role}` ||
      row.login !== row.role ||
      row.version !== "170006" ||
      row.elevated !== false ||
      row.epoch_write !== (role !== "app") ||
      row.user_write !== (role !== "writer")
    )
      throw new Error("u1_database_binding");
  }
  const {
    rows: [row],
  } = await migration.query(
    `SELECT count(*)::int AS foreign_count FROM pg_stat_activity
     WHERE datname=current_database()
       AND NOT COALESCE(((usename='commonfield_app' AND application_name=$1)
         OR (usename='commonfield_writer' AND application_name=$2)
         OR (usename='commonfield_migration' AND application_name=$3)),false)`,
    roles.map((role) => `commonfield-u1-${r.appId.slice(0, 12)}-${role}`),
  );
  if (row?.foreign_count !== 0) throw new Error("u1_database_not_exclusive");
  run.remaining();
}
async function reset() {
  await authority.close();
  await attest();
  fault = undefined;
  await migration.query(`TRUNCATE TABLE ${tables}`);
}
afterAll(
  async () => {
    Reflect.deleteProperty(globalThis, symbol);
    // Keep a failed fixture for diagnosis. Reset once for browser bootstrap only
    // on an admitted healthy suite path (the browser command also requires Vitest exit 0).
    const succeeded = verified && !failed && started === 22;
    try {
      if (succeeded) {
        await reset();
        await migration.query(`WITH foreign_team AS (
        INSERT INTO teams (id,name) VALUES ('16000000-0000-4000-8000-000000000001','Isolated QA team')
        RETURNING id)
        INSERT INTO boards (id,team_id,name)
        SELECT '16000000-0000-4000-8000-000000000002',id,'Isolated QA board' FROM foreign_team`);
      }
    } finally {
      try {
        await authority.close();
      } finally {
        await Promise.all([app.end(), writer.end(), migration.end()]);
      }
    }
    if (succeeded) await recordPhase(run, "pg-finished");
  },
  Math.min(30_000, run.remaining()),
);
await attest();
if ((await migration.query(counts)).rows[0]?.total !== "0")
  throw new Error("u1_database_not_empty");
verified = true;
const fixture: ProtectedBootstrapPgFixture = {
  protocol: "commonfield-protected-bootstrap-pg/v1",
  uid: 1000,
  gid: 1000,
  origin,
  appPool: guarded,
  loginPassword,
  operatorRecord,
  permit: () => ({
    generation: authority.generation(),
    nonce: authority.nonce(),
  }),
  attest,
  reset,
  async restoreAuthority() {
    await attest();
    if (!(await authority.acquire(Math.min(2000, run.remaining()))))
      throw new Error("u1_writer_acquire");
    run.remaining();
  },
  loseAuthority: () => authority.close(),
  armFailure(boundary) {
    fault = boundary;
  },
};
Object.defineProperty(globalThis, symbol, {
  value: Object.freeze(fixture),
  configurable: true,
});
