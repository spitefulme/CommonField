import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import path from "node:path";
import { z } from "zod";
import type { Pool } from "pg";

// Promise-based pg calls used by this fixture share one admission boundary.
// Settlement on an already acquired client remains possible after expiry.
export function deadlinePool(pool: Pool, remaining: () => number): Pool {
  const connect = async () => {
    remaining();
    const raw = await pool.connect();
    try {
      remaining();
    } catch (error) {
      raw.release(true);
      throw error;
    }
    let failed = false;
    return new Proxy(raw, {
      get(target, key) {
        if (key === "query")
          return async (...args: unknown[]) => {
            try {
              const text = typeof args[0] === "string" ? args[0] : undefined;
              if (
                !text ||
                !/^\s*(?:ROLLBACK|SELECT pg_advisory_unlock\(\$1\))\s*;?\s*$/i.test(
                  text,
                )
              )
                remaining();
              return await Reflect.apply(target.query, target, args);
            } catch (error) {
              failed = true;
              throw error;
            }
          };
        if (key === "release")
          return (destroy?: boolean | Error) => {
            if (destroy || failed) target.release(true);
            else target.release();
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect") return connect;
      if (key === "query")
        return async (...args: unknown[]) => {
          const client = await connect();
          try {
            return await Reflect.apply(client.query, client, args);
          } finally {
            client.release();
          }
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const highPort = z
  .number()
  .int()
  .min(1024)
  .max(65535)
  .refine((n) => ![4173, 5432, 8080, 8025].includes(n));
const spec = z.strictObject({
  schema: z.literal(1),
  project: z.string().regex(/^miro-mvp-install-qa(?:-[a-f0-9]{16})?$/),
  appId: z.string().regex(/^[a-f0-9]{64}$/),
  postgresId: z.string().regex(/^[a-f0-9]{64}$/),
  pgPort: highPort,
  appPort: highPort,
  databaseOid: z.string().regex(/^[1-9][0-9]*$/),
  serverAddress: z
    .string()
    .refine((ip) => isIPv4(ip) && !ip.startsWith("127.")),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type Registration = z.infer<typeof spec>;
export function registration(value: unknown, now = Date.now()): Registration {
  const parsed = spec.safeParse(value);
  if (!parsed.success) throw new Error("u1_registration_invalid");
  const r = parsed.data;
  if (
    r.appId === r.postgresId ||
    r.pgPort === r.appPort ||
    r.issuedAt > now ||
    r.expiresAt <= now ||
    r.expiresAt - r.issuedAt > 900_000
  )
    throw new Error("u1_registration_invalid");
  return r;
}

export async function privateFile(
  file: string,
  owner = process.getuid?.(),
): Promise<string> {
  if ((await realpath(file)) !== file) throw new Error("u1_input_path");
  const fd = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = await fd.stat();
    if (
      !s.isFile() ||
      s.uid !== owner ||
      s.nlink !== 1 ||
      (s.mode & 0o077) !== 0 ||
      s.size < 1 ||
      s.size > 8192
    )
      throw new Error("u1_input_metadata");
    const b = Buffer.alloc(s.size + 1);
    const { bytesRead } = await fd.read(b);
    const after = await fd.stat();
    if (bytesRead !== s.size || after.ctimeMs !== s.ctimeMs)
      throw new Error("u1_input_drift");
    return b.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fd.close();
  }
}
export async function privateJson(file: string): Promise<unknown> {
  const bytes = await privateFile(file);
  try {
    return JSON.parse(bytes) as unknown;
  } catch {
    throw new Error("u1_input_json_invalid");
  }
}

export async function loadRegistration() {
  const directory = process.env.COMMONFIELD_U1_REGISTRATION_DIR;
  if (
    !directory ||
    !path.isAbsolute(directory) ||
    (await realpath(directory)) !== directory
  )
    throw new Error("u1_registration_required");
  const s = await lstat(directory);
  if (
    !s.isDirectory() ||
    s.uid !== process.getuid?.() ||
    (s.mode & 0o777) !== 0o700
  )
    throw new Error("u1_registration_directory");
  const r = registration(
    await privateJson(path.join(directory, "registration.json")),
  );
  const cutoff = performance.now() + (r.expiresAt - Date.now());
  const remaining = () => {
    const now = Date.now();
    const ms = Math.floor(
      Math.min(r.expiresAt - now, cutoff - performance.now()),
    );
    if (now < r.issuedAt || ms <= 0) throw new Error("u1_registration_expired");
    return ms;
  };
  return { r, directory, remaining, origin: `http://127.0.0.1:${r.appPort}` };
}
export type BoundRun = Awaited<ReturnType<typeof loadRegistration>>;

export function verifyTarget(
  run: BoundRun,
  service: "app" | "postgres",
  state: "running" | "stopped",
) {
  const { r } = run;
  const id = service === "app" ? r.appId : r.postgresId;
  const port = service === "app" ? r.appPort : r.pgPort;
  const internal = service === "app" ? "4173/tcp" : "5432/tcp";
  const format =
    "{{json .Id}}\n{{json .Config.Labels}}\n{{json .State.Status}}\n{{json .HostConfig.PortBindings}}\n{{json .NetworkSettings.Networks}}\n{{json .NetworkSettings.Ports}}";
  const [identity, labels, status, ports, networks, effectivePorts] =
    execFileSync(
      "/usr/bin/docker",
      [
        "--host",
        "unix:///var/run/docker.sock",
        "container",
        "inspect",
        "--format",
        format,
        id,
      ],
      {
        encoding: "utf8",
        timeout: Math.min(5000, run.remaining()),
        maxBuffer: 64 * 1024,
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" },
      },
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const bindings = ports?.[internal];
  const activeBindings = effectivePorts?.[internal];
  if (
    identity !== id ||
    labels?.["com.docker.compose.project"] !== r.project ||
    labels?.["com.docker.compose.service"] !== service ||
    !ports ||
    Object.keys(ports).length !== 1 ||
    !Array.isArray(bindings) ||
    bindings.length !== 1 ||
    bindings[0].HostIp !== "127.0.0.1" ||
    bindings[0].HostPort !== String(port) ||
    (state === "running" &&
      (!effectivePorts ||
        Object.keys(effectivePorts).length !== 1 ||
        !Array.isArray(activeBindings) ||
        activeBindings.length !== 1 ||
        activeBindings[0].HostIp !== "127.0.0.1" ||
        activeBindings[0].HostPort !== String(port))) ||
    (state === "running"
      ? status !== "running"
      : !["created", "exited"].includes(status)) ||
    Object.keys(networks ?? {}).length !== 1 ||
    !(r.project + "_default" in networks) ||
    (service === "postgres" &&
      networks[r.project + "_default"].IPAddress !== r.serverAddress)
  )
    throw new Error("u1_container_binding");
  run.remaining();
}

export function startRegisteredApp(run: BoundRun, action: "start" | "restart") {
  verifyTarget(run, "postgres", "running");
  verifyTarget(run, "app", action === "start" ? "stopped" : "running");
  execFileSync(
    "/usr/bin/docker",
    ["--host", "unix:///var/run/docker.sock", "container", action, run.r.appId],
    {
      timeout: Math.min(20_000, run.remaining()),
      stdio: "ignore",
      env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" },
    },
  );
  verifyTarget(run, "app", "running");
}

export async function recordPhase(
  run: BoundRun,
  phase: "pg-started" | "pg-finished" | "browser-started",
) {
  run.remaining();
  await writeFile(path.join(run.directory, phase), JSON.stringify(run.r), {
    flag: "wx",
    mode: 0o600,
  });
}
export async function requirePgFinished(run: BoundRun) {
  run.remaining();
  if (
    (await privateFile(path.join(run.directory, "pg-finished"))) !==
    JSON.stringify(run.r)
  )
    throw new Error("u1_pg_evidence_binding");
}
