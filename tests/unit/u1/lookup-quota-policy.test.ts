import { describe, expect, it } from "vitest";
import * as policies from "../../../src/access-control/policies.js";

type Input = {
  eligible: boolean;
  trustedNowMs: number;
  globalWatermarkMs: number;
  lastTrustedTimeMs: number;
  chargedAtMs: readonly number[];
};
const snapshot = (overrides: Partial<Input> = {}): Input => ({
  eligible: true,
  trustedNowMs: 60_000,
  globalWatermarkMs: 60_000,
  lastTrustedTimeMs: 60_000,
  chargedAtMs: [],
  ...overrides,
});
// Namespace import keeps the existing module executable before the new export.
// Missing policy assertions are behavioral RED, not a module-loader failure.
function decide(input: unknown) {
  const policy: unknown = Reflect.get(policies, "decideLookupQuota");
  expect(policy, "required pure lookup-quota decision policy").toBeTypeOf(
    "function",
  );
  return (policy as (value: unknown) => unknown)(input);
}
const proposal = (chargedAtMs: number[], time = 60_000) => ({
  globalWatermarkMs: time,
  lastTrustedTimeMs: time,
  chargedAtMs,
});

describe("pure lookup-quota decisions over supplied durable snapshots", () => {
  it.each([0, 29])("charges one request with %i active slots", (count) => {
    const slots = Array<number>(count).fill(1);
    expect(decide(snapshot({ chargedAtMs: slots }))).toEqual({
      kind: "allowed",
      proposal: proposal([...slots, 60_000]),
    });
  });
  it("throttles the 31st request without appending, advancing time on both quota outcomes", () => {
    const slots = Array<number>(30).fill(59_500);
    expect(
      decide(
        snapshot({
          globalWatermarkMs: 59_500,
          lastTrustedTimeMs: 59_500,
          chargedAtMs: slots,
        }),
      ),
    ).toEqual({
      kind: "throttled",
      retryAfterSeconds: 60,
      proposal: proposal(slots),
    });
    expect(
      decide(
        snapshot({ globalWatermarkMs: 59_500, lastTrustedTimeMs: 59_500 }),
      ),
    ).toEqual({
      kind: "allowed",
      proposal: proposal([60_000]),
    });
  });
  it.each([
    [60_000, 1],
    [60_001, 0],
  ])("uses the open lower window bound at time %i", (time, retained) => {
    expect(decide(snapshot({ trustedNowMs: time, chargedAtMs: [1] }))).toEqual({
      kind: "allowed",
      proposal: proposal([...Array<number>(retained).fill(1), time], time),
    });
  });
  it("counts duplicate requests, sorts a copy, and preserves frozen caller state", () => {
    const slots = Object.freeze([59_000, 1, 1]);
    const input = Object.freeze(snapshot({ chargedAtMs: slots }));
    const result = decide(input);
    expect(result).toEqual({
      kind: "allowed",
      proposal: proposal([1, 1, 59_000, 60_000]),
    });
    expect(slots).toEqual([59_000, 1, 1]);
    expect(
      (result as { proposal: { chargedAtMs: number[] } }).proposal.chargedAtMs,
    ).not.toBe(slots);
  });
  it.each([
    [1, 1],
    [1_000, 1],
    [1_001, 2],
  ])(
    "rounds remaining %ims upward to %i seconds, with minimum one",
    (remaining, seconds) => {
      const slots = Array<number>(30).fill(remaining);
      expect(decide(snapshot({ chargedAtMs: slots }))).toEqual({
        kind: "throttled",
        retryAfterSeconds: seconds,
        proposal: proposal(slots),
      });
    },
  );
  it.each([{ slots: [] }, { slots: [1] }])(
    "denies global clock regression even for empty/expired slots %j",
    ({ slots }) => {
      expect(
        decide(
          snapshot({
            trustedNowMs: 120_000,
            globalWatermarkMs: 120_001,
            chargedAtMs: slots,
          }),
        ),
      ).toEqual({ kind: "clock_regression" });
    },
  );
  it("denies a clock behind actor time and admits exact catch-up without resetting state", () => {
    expect(decide(snapshot({ trustedNowMs: 59_999 }))).toEqual({
      kind: "clock_regression",
    });
    expect(decide(snapshot())).toEqual({
      kind: "allowed",
      proposal: proposal([60_000]),
    });
  });
  it("denies ineligible requests without charge or disclosing snapshot contents", () => {
    expect(
      decide(
        snapshot({ eligible: false, chargedAtMs: Array<number>(30).fill(1) }),
      ),
    ).toEqual({ kind: "unauthorized" });
  });
  it("is deterministic across reconstruction and independent supplied key states", () => {
    const a = snapshot({ chargedAtMs: Array<number>(30).fill(1) });
    const before = JSON.stringify(a);
    expect(decide(a)).toEqual(decide(JSON.parse(before)));
    expect(decide(snapshot())).toEqual({
      kind: "allowed",
      proposal: proposal([60_000]),
    });
    expect(JSON.stringify(a)).toBe(before);
  });
  it("accepts safe negative timestamps without inventing an epoch cutoff", () => {
    expect(
      decide(
        snapshot({
          trustedNowMs: -1,
          globalWatermarkMs: -1,
          lastTrustedTimeMs: -1,
          chargedAtMs: [-60_001, -2],
        }),
      ),
    ).toEqual({
      kind: "allowed",
      proposal: proposal([-2, -1], -1),
    });
  });
  it.each([
    null,
    undefined,
    {},
    snapshot({ eligible: 1 as unknown as boolean }),
    snapshot({ trustedNowMs: NaN }),
    snapshot({ trustedNowMs: Infinity }),
    snapshot({ trustedNowMs: 1.5 }),
    snapshot({ trustedNowMs: Number.MAX_SAFE_INTEGER + 1 }),
    snapshot({ globalWatermarkMs: NaN }),
    snapshot({ lastTrustedTimeMs: Infinity }),
    snapshot({ lastTrustedTimeMs: 60_001 }),
    snapshot({ chargedAtMs: [60_001] }),
    snapshot({ chargedAtMs: [NaN] }),
    snapshot({ chargedAtMs: [Infinity] }),
    snapshot({ chargedAtMs: [0.5] }),
    snapshot({ chargedAtMs: ["1"] as unknown as number[] }),
    snapshot({ chargedAtMs: Array<number>(31).fill(0) }),
    snapshot({ chargedAtMs: new Array<number>(2) }),
    snapshot({ chargedAtMs: { length: 1, 0: 1 } as unknown as number[] }),
    snapshot({
      trustedNowMs: Number.MIN_SAFE_INTEGER,
      globalWatermarkMs: Number.MIN_SAFE_INTEGER,
      lastTrustedTimeMs: Number.MIN_SAFE_INTEGER,
    }),
    snapshot({
      trustedNowMs: Number.MAX_SAFE_INTEGER,
      globalWatermarkMs: Number.MAX_SAFE_INTEGER,
      lastTrustedTimeMs: Number.MAX_SAFE_INTEGER,
      chargedAtMs: Array<number>(30).fill(Number.MAX_SAFE_INTEGER),
    }),
  ])("fails closed for malformed or unsafe snapshot %#", (input) => {
    expect(decide(input)).toEqual({ kind: "invalid_state" });
  });
  it("rejects partially sparse and inherited timestamp slots", () => {
    const sparse = [1, 2];
    delete sparse[0];
    expect(decide(snapshot({ chargedAtMs: sparse }))).toEqual({
      kind: "invalid_state",
    });
    const inherited = new Array<number>(1);
    Object.setPrototypeOf(inherited, { 0: 1 });
    expect(decide(snapshot({ chargedAtMs: inherited }))).toEqual({
      kind: "invalid_state",
    });
  });
  it("keeps existing normalization, Unicode password and session policies intact", () => {
    expect(policies.normalizeEmail(" A@EXAMPLE.TEST ")).toBe("a@example.test");
    expect(policies.validatePassword("😀".repeat(12))).toEqual({ ok: true });
    expect(policies.validatePassword("a".repeat(11))).toEqual({ ok: false });
    expect(policies.validatePassword("a".repeat(129))).toEqual({ ok: false });
    expect(policies.validatePassword("a".repeat(12) + "\ud800")).toEqual({
      ok: false,
    });
    expect(new policies.SessionPolicy()).toEqual({
      absoluteLifetimeMs: 43_200_000,
      idleLifetimeMs: 1_800_000,
    });
  });
});
