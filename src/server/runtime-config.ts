import { constants, type Stats } from "node:fs";
import { lstat, realpath, open } from "node:fs/promises";
import { z } from "zod";

export type BootstrapOperatorRecord = Readonly<{
  normalizedEmail: string;
  displayName: string;
  passwordHash: string;
}>;
const recordFailure = () =>
  new Error("configuration_invalid:bootstrap_operator_record");
const operatorSchema = z
  .object({
    normalizedEmail: z
      .email()
      .refine((value) => value === value.trim().toLowerCase()),
    displayName: z
      .string()
      .refine(
        (value) =>
          [...value].length >= 1 &&
          [...value].length <= 100 &&
          !/[\p{Cc}\p{Cs}]/u.test(value),
      ),
    passwordHash: z.string(),
  })
  .strict();
function canonicalBase64(value: string): Buffer | null {
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64").replaceAll("=", "") === value
    ? decoded
    : null;
}
// Metadata validation cannot prove the originating password length. Trusted
// operator provisioning must enforce the 12–128 Unicode-scalar input policy.
export function validateBootstrapOperatorRecord(
  value: unknown,
): BootstrapOperatorRecord {
  const parsed = operatorSchema.safeParse(value);
  if (!parsed.success) throw recordFailure();
  const match =
    /^\$argon2id\$v=19\$m=([1-9]\d*),t=([1-9]\d*),p=1\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/u.exec(
      parsed.data.passwordHash,
    );
  if (!match) throw recordFailure();
  const memory = Number(match[1]),
    iterations = Number(match[2]);
  const salt = canonicalBase64(match[3]!),
    output = canonicalBase64(match[4]!);
  if (
    !Number.isSafeInteger(memory) ||
    memory < 65536 ||
    !Number.isSafeInteger(iterations) ||
    iterations < 3 ||
    !salt ||
    salt.length < 16 ||
    output?.length !== 32
  )
    throw recordFailure();
  return Object.freeze({ ...parsed.data });
}
function trimBootstrapWhitespace(value: string): string {
  // White_Space is not String.trim's set: retain FEFF, trim NEL.
  let start = 0;
  let end = value.length;
  const whitespace = /\p{White_Space}/u;
  while (start < end && whitespace.test(value[start]!)) start++;
  while (end > start && whitespace.test(value[end - 1]!)) end--;
  return value.slice(start, end);
}
export function normalizeBootstrapTeamName(value: string): string | null {
  const normalized = trimBootstrapWhitespace(value.replace(/\r\n?/gu, "\n").normalize("NFC"));
  return [...normalized].length >= 1 &&
    [...normalized].length <= 100 &&
    !/[\p{Cc}\p{Cs}]/u.test(normalized)
    ? normalized
    : null;
}
const protectedDirectory = "/run/secrets/bootstrap";
const protectedRecord = `${protectedDirectory}/first-admin.json`;
const maxRecordBytes = 16384;
function validFile(stat: Stats): boolean {
  return (
    stat.isFile() &&
    !stat.isSymbolicLink() &&
    stat.uid === 1000 &&
    stat.gid === 1000 &&
    [0o400, 0o600].includes(stat.mode & 0o7777) &&
    Number.isSafeInteger(stat.size) &&
    stat.size > 0 &&
    stat.size <= maxRecordBytes
  );
}
function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.mode === b.mode &&
    a.size === b.size
  );
}
export async function loadBootstrapOperatorRecord(): Promise<BootstrapOperatorRecord> {
  try {
    if (process.getuid?.() !== 1000 || process.getgid?.() !== 1000)
      throw recordFailure();
    const directory = await lstat(protectedDirectory);
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      directory.uid !== 1000 ||
      directory.gid !== 1000 ||
      (directory.mode & 0o7777) !== 0o700 ||
      (await realpath(protectedDirectory)) !== protectedDirectory
    )
      throw recordFailure();
    const entry = await lstat(protectedRecord);
    if (
      !validFile(entry) ||
      (await realpath(protectedRecord)) !== protectedRecord
    )
      throw recordFailure();
    // The deployment boundary also requires immutable, read-only ancestry;
    // O_NOFOLLOW protects only the final component. Pin one descriptor/record.
    const handle = await open(
      protectedRecord,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const before = await handle.stat();
      if (!validFile(before) || !sameFile(entry, before)) throw recordFailure();
      const bytes = await handle.readFile({ encoding: "utf8" });
      const after = await handle.stat();
      if (
        !validFile(after) ||
        !sameFile(before, after) ||
        Buffer.byteLength(bytes, "utf8") !== after.size ||
        Buffer.byteLength(bytes, "utf8") > maxRecordBytes
      )
        throw recordFailure();
      return validateBootstrapOperatorRecord(JSON.parse(bytes));
    } finally {
      await handle.close();
    }
  } catch {
    // Neither filesystem errors, record contents nor parser details may escape.
    throw recordFailure();
  }
}

export function readinessResponse(state: {
  configurationValid: boolean;
  databaseAvailable: boolean;
  ownership: "unavailable" | "lost" | "ready";
  generation?: bigint;
}) {
  if (!state.configurationValid)
    return { ready: false as const, code: "configuration_invalid" as const };
  if (!state.databaseAvailable)
    return { ready: false as const, code: "database_unavailable" as const };
  if (state.ownership === "unavailable")
    return {
      ready: false as const,
      code: "writer_ownership_unavailable" as const,
    };
  if (state.ownership === "lost")
    return { ready: false as const, code: "writer_ownership_lost" as const };
  return { ready: true as const, generation: state.generation?.toString() };
}
