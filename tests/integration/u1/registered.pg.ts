import { describe } from "vitest";

// A single registered Vitest file owns the existing fixture's one start/finish
// receipt. Keep each suite's setup and teardown scoped to its own cases.
describe("protected bootstrap", async () => {
  await import("./protected-bootstrap.pg.js");
});

describe("session and invitation lifecycle", async () => {
  await import("./lifecycle.pg.js");
});
