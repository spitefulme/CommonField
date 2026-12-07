// Portable, memory-only timing observer. No filesystem, native grants or runtime IO.
import { performance } from "node:perf_hooks";
const labels = new Set(["entry", "complete", "return", "cleanup.enter", "cleanup.exit"]);
function createProbe(now = performance.now.bind(performance)) {
  const frames = [];
  let current;
  function mark(frame, label) {
    if (!labels.has(label) && !/^s[0-9]{1,3}\.(enter|exit)$/.test(label)) throw new Error("INVALID_PHASE_LABEL");
    if (frame.events.length >= 96) { frame.overflow = true; return; }
    frame.events.push({ label, elapsedMs: Math.max(0, now() - frame.start), afterCleanup: frame.cleanup });
  }
  return {
    begin(scenario) {
      if (!["retry", "reconnect", "discard", "discard-conflict"].includes(scenario) || frames.length >= 4) throw new Error("INVALID_COHORT");
      const frame = { scenario, start: now(), cleanup: false, overflow: false, events: [] };
      frames.push(frame); current = frame; mark(frame, "entry");
      return { mark(label) { mark(frame, label); } };
    },
    hasCurrent() { return current !== undefined; },
    cleanupBegin() { if (current) { current.cleanup = true; mark(current, "cleanup.enter"); } },
    cleanupEnd() { if (current) { mark(current, "cleanup.exit"); current = undefined; } },
    snapshot() {
      return { kind: "passive-prospective-not-runtime-proof", clock: "node-perf-hooks-monotonic", originalTimeoutMs: 5000,
        frames: frames.map(({ scenario, overflow, events }) => ({ scenario, overflow, events: events.map(event => ({ ...event })) })) };
    },
    // Publication intentionally excludes private diagnostic output and native authority.
    flush() {},
  };
}
export { createProbe };
