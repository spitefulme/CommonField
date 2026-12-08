import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { provisionOperator } from "../dist/server/server/provision-operator.js";

async function run() {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    process.getuid?.() !== 1000 ||
    process.getgid?.() !== 1000
  )
    throw new Error("interactive_operator_provisioning_required");
  // The terminal remains in line-editing mode, but password input is never echoed.
  let quiet = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!quiet) process.stdout.write(chunk);
      done();
    },
  });
  const input = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  input.on("SIGINT", () => input.close());
  const ask = (prompt) =>
    new Promise((resolve, reject) => {
      const closed = () => reject(new Error("operator_setup_cancelled"));
      input.once("close", closed);
      input.question(prompt, (value) => {
        input.off("close", closed);
        resolve(value);
      });
    });
  try {
    const email = await ask("First administrator email: ");
    const name = await ask("First administrator display name: ");
    quiet = true;
    process.stdout.write("Password (12–128 characters, hidden): ");
    const password = await ask("");
    process.stdout.write("\nConfirm password (hidden): ");
    const confirmation = await ask("");
    process.stdout.write("\n");
    if (password !== confirmation)
      throw new Error("operator_password_mismatch");
    await provisionOperator(
      "/operator-target",
      { uid: 1000, gid: 1000 },
      { email, name, password },
    );
    process.stdout.write("Protected operator record created.\n");
  } finally {
    input.close();
  }
}
try {
  await run();
} catch {
  process.stderr.write(
    "Operator setup failed. Check the input and the protected directory owner/mode. Existing records are never replaced.\n",
  );
  process.exitCode = 1;
}
