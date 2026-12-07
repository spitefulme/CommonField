import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import argon2 from "argon2";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as runtime from "../../../src/server/runtime-config.js";

const io = vi.hoisted(() => ({
  lstat: vi.fn(),
  realpath: vi.fn(),
  open: vi.fn(),
  stat: vi.fn(),
  readFile: vi.fn(),
  close: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  lstat: io.lstat,
  realpath: io.realpath,
  open: io.open,
}));
const directory = "/run/secrets/bootstrap";
const file = `${directory}/first-admin.json`;
const failure = "configuration_invalid:bootstrap_operator_record";
type RecordValue = {
  normalizedEmail: string;
  displayName: string;
  passwordHash: string;
};
let record: RecordValue;
let encoded = "";
const metadata = (kind: "directory" | "file", mode: number, size = 0) => ({
  uid: 1000,
  gid: 1000,
  mode,
  size,
  dev: 7,
  ino: kind === "file" ? 2 : 1,
  isFile: () => kind === "file",
  isDirectory: () => kind === "directory",
  isSymbolicLink: () => false,
});
function baselineMetadata() {
  return {
    directory: metadata("directory", 0o40700),
    file: metadata("file", 0o100400, Buffer.byteLength(JSON.stringify(record))),
  };
}
function setMetadata(
  dir = baselineMetadata().directory,
  entry = baselineMetadata().file,
) {
  io.stat.mockResolvedValue(entry);
  io.lstat.mockImplementation(async (path: string) => {
    if (path === directory) return dir;
    if (path === file) return entry;
    throw new Error("unexpected_mock_path");
  });
}
function supplyBytes(bytes: string) {
  io.readFile.mockResolvedValue(bytes);
  setMetadata(
    baselineMetadata().directory,
    metadata("file", 0o100400, Buffer.byteLength(bytes)),
  );
}
function supply(value: unknown = record) {
  supplyBytes(JSON.stringify(value));
}
function loader() {
  const value: unknown = Reflect.get(runtime, "loadBootstrapOperatorRecord");
  expect(
    value,
    "required protected fixed-path bootstrap record loader",
  ).toBeTypeOf("function");
  return value as () => Promise<Readonly<RecordValue>>;
}
async function deny() {
  const load = loader();
  let message: unknown;
  try {
    await load();
  } catch (error) {
    message = error instanceof Error ? error.message : undefined;
  }
  // Never print a record/hash or unexpected error body on a failing assertion.
  expect(
    message === failure,
    "constant secret-free configuration failure",
  ).toBe(true);
}
beforeAll(async () => {
  encoded = await argon2.hash(randomBytes(24).toString("base64url"), {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32,
    salt: randomBytes(16),
  });
  record = {
    normalizedEmail: "operator@example.test",
    displayName: "Synthetic operator",
    passwordHash: encoded,
  };
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  vi.spyOn(process, "getgid").mockReturnValue(1000);
  io.realpath.mockImplementation(async (path: string) => path);
  io.open.mockResolvedValue({
    stat: io.stat,
    readFile: io.readFile,
    close: io.close,
  });
  io.close.mockResolvedValue(undefined);
  supply();
});
afterEach(() => vi.restoreAllMocks());

describe("protected operator record fixed-path loader contract", () => {
  it("pins a valid readonly canonical-UID record with no caller-selected path", async () => {
    const load = loader();
    const result = await load().catch(() => {
      throw new Error("unexpected_loader_failure");
    });
    expect(result.normalizedEmail === record.normalizedEmail).toBe(true);
    expect(result.displayName === record.displayName).toBe(true);
    expect(result.passwordHash === encoded).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);
    expect(io.open).toHaveBeenCalledTimes(1);
    expect(io.open.mock.calls[0]?.[0]).toBe(file);
    const flags = io.open.mock.calls[0]?.[1] as number;
    expect((flags & constants.O_NOFOLLOW) === constants.O_NOFOLLOW).toBe(true);
    expect(io.close).toHaveBeenCalledTimes(1);
    supply({ ...record, normalizedEmail: "changed@example.test" });
    expect(result.normalizedEmail === record.normalizedEmail).toBe(true);
  });
  it.each([0o100400, 0o100600])(
    "accepts protected file mode %i",
    async (mode) => {
      const load = loader();
      const valid = baselineMetadata();
      setMetadata(valid.directory, { ...valid.file, mode });
      const value = await load().catch(() => {
        throw new Error("unexpected_loader_failure");
      });
      expect(value.passwordHash === encoded).toBe(true);
    },
  );
  it("fails closed on absent protected input without real file access", async () => {
    io.lstat.mockRejectedValue(new Error("synthetic_absent"));
    await deny();
  });
  it.each([
    ["file", "uid", 0],
    ["file", "uid", 1001],
    ["file", "gid", 0],
    ["file", "gid", 1001],
    ["directory", "uid", 0],
    ["directory", "uid", 1001],
    ["directory", "gid", 0],
    ["directory", "gid", 1001],
  ] as const)(
    "rejects only the foreign %s %s=%i field",
    async (target, field, value) => {
      const valid = baselineMetadata();
      setMetadata(
        target === "directory"
          ? { ...valid.directory, [field]: value }
          : valid.directory,
        target === "file" ? { ...valid.file, [field]: value } : valid.file,
      );
      await deny();
    },
  );
  it.each(["uid", "gid"] as const)(
    "rejects a service %s outside canonical1000 binding",
    async (kind) => {
      vi.spyOn(process, kind === "uid" ? "getuid" : "getgid").mockReturnValue(
        1001,
      );
      await deny();
    },
  );
  it.each([0o100444, 0o100640, 0o100666])(
    "rejects exposed file mode %i",
    async (mode) => {
      const valid = baselineMetadata();
      setMetadata(valid.directory, { ...valid.file, mode });
      await deny();
    },
  );
  it("rejects only exposed directory permissions with a valid file", async () => {
    const valid = baselineMetadata();
    setMetadata({ ...valid.directory, mode: 0o40755 }, valid.file);
    await deny();
  });
  it.each(["directory", "file"] as const)(
    "rejects the %s symlink flag independently",
    async (target) => {
      const valid = baselineMetadata();
      setMetadata(
        target === "directory"
          ? { ...valid.directory, isSymbolicLink: () => true }
          : valid.directory,
        target === "file"
          ? { ...valid.file, isSymbolicLink: () => true }
          : valid.file,
      );
      await deny();
    },
  );
  it.each(["directory", "file"] as const)(
    "rejects only the wrong %s object type",
    async (target) => {
      const valid = baselineMetadata();
      setMetadata(
        target === "directory"
          ? { ...valid.directory, isDirectory: () => false }
          : valid.directory,
        target === "file" ? { ...valid.file, isFile: () => false } : valid.file,
      );
      await deny();
    },
  );
  it.each([directory, file])(
    "rejects only aliased realpath for %s",
    async (target) => {
      io.realpath.mockImplementation(async (path: string) =>
        path === target ? "/untrusted/alias" : path,
      );
      await deny();
    },
  );
  it("rejects an oversized but otherwise valid JSON record", async () => {
    supplyBytes(JSON.stringify(record).padEnd(16385, " "));
    await deny();
  });
  it("rejects invalid JSON with matching byte-size metadata", async () => {
    supplyBytes("{");
    await deny();
  });
  it.each(["identity", "growth"] as const)(
    "rejects only descriptor %s change and closes it",
    async (change) => {
      const valid = baselineMetadata().file;
      io.stat
        .mockResolvedValueOnce(valid)
        .mockResolvedValue(
          change === "identity"
            ? { ...valid, ino: 3 }
            : { ...valid, size: valid.size + 1 },
        );
      await deny();
      expect(io.close).toHaveBeenCalled();
    },
  );
  it.each(["missing", "extra", "unnormalized", "empty-name"])(
    "rejects malformed record %s",
    async (kind) => {
      const value: { [key: string]: unknown } = { ...record };
      if (kind === "missing") delete value.passwordHash;
      if (kind === "extra") value.extra = true;
      if (kind === "unnormalized")
        value.normalizedEmail = " Operator@Example.Test ";
      if (kind === "empty-name") value.displayName = "";
      supply(value);
      await deny();
    },
  );
  it.each([
    "algorithm",
    "version",
    "memory",
    "iterations",
    "parallelism",
    "salt",
    "output",
  ])("rejects nonconforming Argon2id %s metadata", async (kind) => {
    const parts = encoded.split("$");
    if (kind === "algorithm") parts[1] = "argon2i";
    if (kind === "version") parts[2] = "v=16";
    if (kind === "memory") parts[3] = "m=8192,t=3,p=1";
    if (kind === "iterations") parts[3] = "m=65536,t=2,p=1";
    if (kind === "parallelism") parts[3] = "m=65536,t=3,p=2";
    if (kind === "salt")
      parts[4] = Buffer.alloc(8).toString("base64").replaceAll("=", "");
    if (kind === "output")
      parts[5] = Buffer.alloc(16).toString("base64").replaceAll("=", "");
    supply({ ...record, passwordHash: parts.join("$") });
    await deny();
  });
});
