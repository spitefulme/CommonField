import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  normalizeEmail,
  validatePassword,
} from "../access-control/policies.js";
import { validateBootstrapOperatorRecord } from "./runtime-config.js";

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
  const passwordHash = await argon2.hash(input.password, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32,
  });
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
