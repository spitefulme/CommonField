import { spawnSync } from "node:child_process";
import console from "node:console";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const forkStartupError = "[vitest-pool]: Timeout starting forks runner.";

export default class ReleaseSuiteReporter {
  record(phase, module) {
    console.log("[release-suite]", phase, relative(process.cwd(), module.moduleId));
  }

  onTestModuleQueued(module) { this.record("queued", module); }
  onTestModuleCollected(module) {
    this.record("collected", module);
    this.expected = Array.from(module.children.allTests(), test => test.id);
  }
  onTestModuleEnd(module) {
    this.record("end", module);
    const passed = Array.from(module.children.allTests(), test => {
      if (test.result().state !== "passed") throw new Error("Release suite contains a non-passing case");
      return test.id;
    });
    if (!passed.length || new Set(passed).size !== passed.length ||
        JSON.stringify(passed) !== JSON.stringify(this.expected)) throw new Error("Release case identities changed");
    console.log("[release-suite-cases]", JSON.stringify([relative(process.cwd(), module.moduleId), passed]));
  }

  onTestRunEnd(_modules, errors, reason) {
    if (reason === "failed" && errors.length === 1 && errors[0]?.message === forkStartupError) {
      console.log("[release-suite-fork-startup-timeout]");
    }
  }
}

function groupAbsent(pid) {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function settledSuccessfulGroup(pid) {
  if (groupAbsent(pid)) return true;
  if (!pid) return false;
  // The legacy Docker build shell may leave a dead child for PID 1 to reap.
  // Only a successful file may proceed when every remaining member is a zombie.
  for (const entry of readdirSync("/proc").filter(entry => /^\d+$/.test(entry))) {
    let stat;
    try {
      stat = readFileSync("/proc/" + entry + "/stat", "utf8");
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ESRCH") continue;
      throw error;
    }
    const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(group) === pid && state !== "Z") return false;
  }
  return true;
}

function startupFailure(child, output, report) {
  if (child.error || child.status !== 1 || !groupAbsent(child.pid)) return false;
  const counts = ["numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests",
    "numTotalTestSuites", "numPassedTestSuites", "numFailedTestSuites", "numPendingTestSuites"];
  return report?.success === false && report.testResults?.length === 0 &&
    counts.every(key => report[key] === 0) &&
    output.split("[release-suite-fork-startup-timeout]").length === 2 &&
    output.split(forkStartupError).length === 2 &&
    output.includes("(transform 0ms, setup 0ms, collect 0ms, tests 0ms, environment 0ms,") &&
    !/\[release-suite\] (collected|end) /.test(output) && !output.includes("[release-suite-cases]");
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const directory = mkdtempSync(join(tmpdir(), "commonfield-release-"));
  const env = { ...process.env, NODE_COMPILE_CACHE: join(directory, "compile-cache") };
  const vitest = ["node_modules/vitest/vitest.mjs"];
  function launch(seconds, args, stdio = "inherit") {
    return spawnSync("timeout", ["--signal=INT", "--kill-after=15s", seconds + "s",
      process.execPath, ...args], { env, stdio });
  }
  function requireSuccess(child) {
    if (child.error || child.status !== 0) throw new Error("Release test command failed: " + (child.error ?? child.status ?? child.signal));
  }
  let startupRecoveries = 0;
  function runFile(file, index) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const outputPath = join(directory, index + "-" + attempt + ".log");
      const reportPath = join(directory, index + "-" + attempt + ".json");
      const fd = openSync(outputPath, "wx", 0o600);
      console.log("[release-suite-launch]", file, attempt);
      let child;
      try {
        child = launch(300, [...vitest, "run", "--pool=forks", "--maxWorkers=1", "--reporter=default",
          "--reporter=hanging-process", "--reporter=" + process.argv[1],
          "--reporter=json", "--outputFile.json=" + reportPath, file], ["ignore", fd, fd]);
      } finally {
        closeSync(fd);
      }
      const output = readFileSync(outputPath, "utf8");
      process.stdout.write(output);
      if (!child.error && child.status === 0) {
        if (!settledSuccessfulGroup(child.pid)) throw new Error("Release test process group did not settle");
        return;
      }
      const report = (() => {
        try { return JSON.parse(readFileSync(reportPath, "utf8")); }
        catch { return undefined; }
      })();
      if (attempt === 3 || startupRecoveries === 5 || !startupFailure(child, output, report)) requireSuccess(child);
      startupRecoveries++;
      console.log("[release-suite-startup-recovery]", file, attempt);
    }
  }
  try {
    requireSuccess(launch(40, ["--input-type=module", "-e",
      "import {flushCompileCache} from 'node:module'; await import('vitest/node'); await import('jsdom'); flushCompileCache();"]));
    const listing = join(directory, "files.json");
    requireSuccess(launch(45, [...vitest, "list", "--filesOnly", "--json=" + listing]));
    const files = JSON.parse(readFileSync(listing, "utf8")).map(({ file }) => relative(process.cwd(), file));
    if (!files.length || new Set(files).size !== files.length ||
        files.some(file => !file || file.startsWith("..") || file.startsWith("-"))) throw new Error("Unexpected release suite collection");
    console.log("[release-suite-files]", JSON.stringify(files));
    files.forEach(runFile);
    console.log("[release-suite-end]", files.length);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
