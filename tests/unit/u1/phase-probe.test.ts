import { expect, it } from "vitest";
import { createProbe } from "./phase-probe.mjs";

it("keeps portable mobile timing in memory and never publishes private output", () => {
  let clock = 10;
  const probe = createProbe(() => clock);
  const frame = probe.begin("retry");
  clock = 15;
  frame.mark("s1.enter");
  probe.cleanupBegin();
  probe.cleanupEnd();
  expect(probe.hasCurrent()).toBe(false);
  expect(probe.snapshot().frames[0]?.events.map(event => event.label)).toEqual([
    "entry", "s1.enter", "cleanup.enter", "cleanup.exit",
  ]);
  expect(probe.snapshot().frames[0]?.events[1]?.elapsedMs).toBe(5);
  expect(probe.flush("/not-an-output-target", "all-exit")).toBeUndefined();
  for (let i = 0; i < 100; i++) frame.mark("s2.exit");
  expect(probe.snapshot().frames[0]?.events).toHaveLength(96);
  expect(probe.snapshot().frames[0]?.overflow).toBe(true);
  expect(() => frame.mark("arbitrary payload")).toThrow("INVALID_PHASE_LABEL");
});
