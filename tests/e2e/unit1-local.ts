import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { chromium } from "@playwright/test";
import { Pool } from "pg";
import argon2 from "argon2";
import { createApp } from "../../src/server/app.js";

export async function prepareLocalUnit1(socket: string) {
  if (!/^\/home\/ubuntu\/\.hermes\/cache\/scratch\/commonfield-u4-pg\.[A-Za-z0-9]+$/.test(socket) ||
      await realpath(socket) !== socket || !(await stat(join(socket, ".s.PGSQL.5432"))).isSocket() ||
      Object.keys(process.env).some(key => /^(PG[A-Z_]|DATABASE_URL$)/.test(key))) throw new Error("u1_local_fixture_boundary");
  const base = { database: "commonfield_u4_fixture", host: socket, port: 5432, connectionTimeoutMillis: 2000 };
  const admin = new Pool({ ...base, user: "postgres" });
  const db = new Pool({ ...base, user: "commonfield_app" });
  let app: ReturnType<typeof createApp> | undefined;
  const close = async () => { await app?.close(); await db.end(); await admin.end(); };
  try {
    const { rows: [proof] } = await admin.query("SELECT current_database() AS db, inet_server_addr() IS NULL AS local, current_setting('listen_addresses') AS listeners, to_regclass('public.boards') AS existing");
    if (proof?.db !== base.database || !proof.local || proof.listeners !== "" || proof.existing !== null) throw new Error("u1_local_fixture_not_empty");
    await admin.query(`CREATE ROLE commonfield_app LOGIN NOINHERIT; CREATE ROLE commonfield_writer LOGIN NOINHERIT;
      CREATE ROLE commonfield_migration LOGIN NOINHERIT;
      CREATE TABLE public.schema_migrations(name text PRIMARY KEY, sha256 text NOT NULL);`);
    for (const name of (await readdir("migrations")).filter(name => /^\d+_.*\.sql$/.test(name)).sort()) {
      const sql = await readFile(join("migrations", name), "utf8");
      await admin.query(sql);
      await admin.query("INSERT INTO public.schema_migrations VALUES($1,$2)", [name,createHash("sha256").update(sql).digest("hex")]);
    }
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO commonfield_app;
      REVOKE INSERT,UPDATE,DELETE ON public.writer_epoch FROM commonfield_app;
      REVOKE ALL ON public.schema_migrations FROM commonfield_app;
      GRANT SELECT (name, sha256) ON public.schema_migrations TO commonfield_app;`);
    const nonce = randomUUID();
    await admin.query("UPDATE writer_epoch SET generation=7,owner_nonce=$1", [nonce]);
    const normalizedEmail = "unit1-operator@example.test";
    const operatorPassword = randomBytes(24).toString("hex"), memberPassword = randomBytes(24).toString("hex");
    const invitationEnvelopeKey = randomBytes(32), loginAttemptKey = randomBytes(32);
    const bootstrapOperatorRecord = { normalizedEmail, displayName: "Synthetic operator", passwordHash: await argon2.hash(operatorPassword, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1, hashLength: 32 }) };
    const probe = createServer();
    await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    const origin = `http://127.0.0.1:${port}`;
    const directory = await realpath("../build-evidence/release-final");
    const profiles: string[] = [];
    const start = async () => {
      await app?.close();
      // Exercise the legacy spatial UI contract that the Unit 1 scenario owns.
      // Unit 4's separate PostgreSQL/Chromium suite tests the keyed Teams surface.
      app = createApp(db, { publicOrigin: origin, webRoot: join(process.cwd(), "dist/web"),
        bootstrapOperatorRecord, writerGeneration: () => 7n, writerNonce: () => nonce,
        invitationEnvelopeKey, loginAttemptKey, requireInstalledSchema: true });
      await app.listen({ host: "127.0.0.1", port });
    };
    const context = async () => {
      const profile = await mkdtemp(join(directory, "u1-browser-"));
      profiles.push(profile);
      const browser = await chromium.launchPersistentContext(profile, {
        executablePath: "/snap/bin/chromium", chromiumSandbox: true, headless: true, viewport: { width: 1440, height: 900 },
        args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"], serviceWorkers: "block",
      });
      await browser.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await browser.routeWebSocket("**/*", route => new URL(route.url()).origin === origin.replace("http:", "ws:") ? void route.connectToServer() : route.close());
      return browser;
    };
    return { origin, directory, normalizedEmail, operatorPassword, memberPassword, start, context, remaining: () => 120_000,
      close: async () => { try { await close(); } finally { await Promise.all(profiles.map(path => rm(path, { recursive: true, force: true }))); } } };
  } catch (error) { await close(); throw error; }
}
