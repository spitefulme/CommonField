import argon2 from "argon2";
import type { Pool } from "pg";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  normalizeEmail,
  validatePassword,
} from "../access-control/policies.js";
import { validateBootstrapOperatorRecord } from "./runtime-config.js";

const passwordOptions = { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1, hashLength: 32 };

// Only the protected migration credential is accepted. Product identities,
// including team administrators, have no route to this operator operation.
export async function replaceOperatorPassword(pool: Pool, email: string, password: string) {
  const identity = z.string().max(320).trim().pipe(z.email()).safeParse(email);
  if (!identity.success || !validatePassword(password).ok) return { code: "replacement_invalid" } as const;
  const client = await pool.connect();
  try {
    const { rows: [role] } = await client.query<{ allowed: boolean }>(`SELECT current_user='commonfield_migration'
      AND current_user=session_user AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls) AS allowed
      FROM pg_catalog.pg_roles WHERE rolname=current_user`);
    if (!role?.allowed) return { code: "operator_required" } as const;
    const { rows: [original] } = await client.query<{ id: string; password_hash: string }>(
      "SELECT id,password_hash FROM public.users WHERE email=$1", [normalizeEmail(identity.data)]);
    if (!original) return { code: "account_unavailable" } as const;
    if (await argon2.verify(original.password_hash, password).catch(() => false))
      return { code: "replacement_invalid" } as const;
    const hash = await argon2.hash(password, passwordOptions);
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL transaction_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      await client.query("SELECT pg_advisory_xact_lock_shared($1)", [741922]);
      const { rows: [user] } = await client.query<{ id: string; password_hash: string }>(
        "SELECT id,password_hash FROM public.users WHERE id=$1 FOR NO KEY UPDATE", [original.id]);
      if (!user) {
        await client.query("ROLLBACK");
        return { code: "account_unavailable" } as const;
      }
      if (user.password_hash !== original.password_hash) {
        await client.query("ROLLBACK");
        return { code: "replacement_conflict" } as const;
      }
      await client.query("SELECT id_digest FROM public.sessions WHERE user_id=$1 ORDER BY id_digest FOR UPDATE", [user.id]);
      await client.query("UPDATE public.users SET password_hash=$2 WHERE id=$1", [user.id, hash]);
      await client.query(`UPDATE public.sessions SET revoked_at=clock_timestamp(),deadline_version=deadline_version+1
        WHERE user_id=$1 AND revoked_at IS NULL`, [user.id]);
      await client.query("DELETE FROM public.canvas_tabs WHERE actor_id=$1", [user.id]);
      await client.query("COMMIT");
      return { code: "password_replaced" } as const;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally { client.release(); }
}

export async function provisionOperator(
  directory: string,
  owner: { uid: number; gid: number },
  input: { email: string; name: string; password: string },
) {
  if (!isAbsolute(directory) || (await realpath(directory)) !== directory)
    throw new Error("protected_directory_required");
  const dir = await lstat(directory);
  if (
    !dir.isDirectory() ||
    dir.uid !== owner.uid ||
    dir.gid !== owner.gid ||
    (dir.mode & 0o7777) !== 0o700
  )
    throw new Error("protected_directory_required");
  if (!validatePassword(input.password).ok)
    throw new Error("operator_password_invalid");
  const target = join(directory, "first-admin.json");
  const passwordHash = await argon2.hash(input.password, passwordOptions);
  const record = validateBootstrapOperatorRecord({
    normalizedEmail: normalizeEmail(input.email),
    displayName: input.name.trim().normalize("NFC"),
    passwordHash,
  });
  const staging = join(directory, `.first-admin-${randomUUID()}`);
  const tmp = await open(staging, "wx", 0o600);
  try {
    await tmp.writeFile(JSON.stringify(record) + "\n");
    const file = await tmp.stat();
    if (
      file.uid !== owner.uid ||
      file.gid !== owner.gid ||
      (file.mode & 0o7777) !== 0o600
    )
      throw new Error("protected_file_required");
    await tmp.sync();
    // link publishes atomically without replacing an existing record or symlink.
    await link(staging, target);
  } finally {
    try {
      await tmp.close();
    } finally {
      await unlink(staging);
    }
  }
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
