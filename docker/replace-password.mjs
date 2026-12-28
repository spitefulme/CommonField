import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import pg from "pg";
import { replaceOperatorPassword } from "../dist/server/server/provision-operator.js";

let phase = "authorization";
let pool;
let terminal;
try {
  if (process.argv.length !== 2 || !process.stdin.isTTY || !process.stdout.isTTY ||
      process.getuid?.() !== 1000 || process.getgid?.() !== 1000) throw new Error("operator_boundary");
  const credential = (await readFile("/run/secrets/migration_password", "utf8")).trim();
  if (!credential) throw new Error("operator_boundary");
  phase = "input";
  let silent = false;
  const output = new Writable({ write(chunk, _encoding, done) { if (!silent) process.stdout.write(chunk); done(); } });
  terminal = createInterface({ input: process.stdin, output, terminal: true });
  terminal.on("SIGINT", () => terminal.close());
  const ask = (prompt) => new Promise((resolve, reject) => {
    const closed = () => reject(new Error("operator_cancelled"));
    terminal.once("close", closed);
    terminal.question(prompt, value => { terminal.off("close", closed); resolve(value); });
  });
  const email = await ask("Account email: ");
  silent = true;
  process.stdout.write("Replacement password (hidden): ");
  const password = await ask("");
  process.stdout.write("\nConfirm replacement (hidden): ");
  const confirmation = await ask("");
  process.stdout.write("\n");
  if (password !== confirmation) {
    process.stderr.write('{"operation":"replace_password","phase":"input","code":"replacement_mismatch","effect":"not_started"}\n');
    process.exitCode = 1;
  } else {
    phase = "replacement";
    pool = new pg.Pool({ host: "postgres", database: "commonfield", user: "commonfield_migration",
      password: credential, max: 1, connectionTimeoutMillis: 3000, query_timeout: 4000 });
    const { code } = await replaceOperatorPassword(pool, email, password);
    const success = code === "password_replaced";
    (success ? process.stdout : process.stderr).write(JSON.stringify({ operation: "replace_password", phase, code,
      effect: success ? "committed" : "not_started" }) + "\n");
    if (!success) process.exitCode = 1;
  }
} catch {
  // Do not emit SQL exception details, command arguments, or entered values.
  process.stderr.write(JSON.stringify({ operation: "replace_password", phase, code: "replacement_failed",
    effect: phase === "replacement" ? "unconfirmed" : "not_started" }) + "\n");
  process.exitCode = 1;
} finally {
  terminal?.close();
  await pool?.end();
}
