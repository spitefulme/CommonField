import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";

const names = ["025_board_lifecycle.sql", "026_login_attempt_limits.sql"];
let packaged: Promise<string[]> | undefined;

// The migration principal owns the ledger. The app only reads name and digest,
// and proves it can resolve the feature's writable relations and executable ABI.
export async function assertInstalledUnit4Schema(pool: Pick<Pool, "query">) {
  try {
    packaged ??= Promise.all(names.map(async name =>
      createHash("sha256").update(await readFile(`migrations/${name}`)).digest("hex")));
    const expected = await packaged;
    const installed = await pool.query<{ name: string; sha256: string }>(
      "SELECT name,sha256 FROM public.schema_migrations WHERE name=ANY($1::text[]) ORDER BY name", [names]);
    if (installed.rows.length !== names.length || installed.rows.some((row, i) => row.name !== names[i] || row.sha256 !== expected[i]))
      throw new Error("invalid_migration_evidence");
    const { rows: [proof] } = await pool.query<{ app: boolean; limiter: boolean; lifecycle: boolean; rejected: boolean }>(`
      SELECT current_user='commonfield_app' AND session_user=current_user AS app,
        has_table_privilege(current_user,'public.login_attempt_limits','SELECT') AND
        has_table_privilege(current_user,'public.login_attempt_limits','INSERT') AND
        has_table_privilege(current_user,'public.login_attempt_limits','UPDATE') AND
        has_table_privilege(current_user,'public.login_attempt_limits','DELETE') AS limiter,
        has_table_privilege(current_user,'public.boards','UPDATE') AND
        has_table_privilege(current_user,'public.board_lifecycle_receipts','SELECT') AND
        has_table_privilege(current_user,'public.board_lifecycle_receipts','INSERT') AS lifecycle,
        NOT public.reserve_login_attempt(''::bytea,1,1,1,1) AS rejected
      WHERE NOT EXISTS (SELECT lifecycle_revision,deleted_at,restore_until,purged_at FROM public.boards LIMIT 0)
        AND NOT EXISTS (SELECT operation_id,committed_revision FROM public.board_lifecycle_receipts LIMIT 0)
        AND NOT EXISTS (SELECT bucket,expires_at,attempts FROM public.login_attempt_limits LIMIT 0)`);
    if (!proof?.app || !proof.limiter || !proof.lifecycle || !proof.rejected) throw new Error("invalid_schema_access");
  } catch {
    throw new Error("required_schema_unavailable");
  }
}
