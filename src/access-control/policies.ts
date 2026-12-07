export function normalizeEmail(input: string): string {
  return input.trim().toLowerCase();
}
function unicodeScalarLength(input: string): number | null {
  return /\p{Surrogate}/u.test(input) ? null : [...input].length;
}
export function validatePassword(input: string): { ok: boolean } {
  const length = unicodeScalarLength(input);
  return { ok: length !== null && length >= 12 && length <= 128 };
}
export class SessionPolicy {
  readonly absoluteLifetimeMs = 12 * 60 * 60 * 1000;
  readonly idleLifetimeMs = 30 * 60 * 1000;
}

export type LookupQuotaInput = {
  readonly eligible: boolean;
  readonly trustedNowMs: number;
  readonly globalWatermarkMs: number;
  readonly lastTrustedTimeMs: number;
  readonly chargedAtMs: readonly number[];
};

export type LookupQuotaProposal = {
  readonly globalWatermarkMs: number;
  readonly lastTrustedTimeMs: number;
  readonly chargedAtMs: readonly number[];
};

export type LookupQuotaDecision =
  | { readonly kind: "allowed"; readonly proposal: LookupQuotaProposal }
  | {
      readonly kind: "throttled";
      readonly retryAfterSeconds: number;
      readonly proposal: LookupQuotaProposal;
    }
  | { readonly kind: "unauthorized" | "clock_regression" | "invalid_state" };

// Pure calculation only: a future durable caller must authorize, lock and read
// the global/key state, commit quota/time/audit, then reauthorize disclosure.
// Neither quota outcome is durable merely because this function returned it.
export function decideLookupQuota(
  input: LookupQuotaInput,
): LookupQuotaDecision {
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.eligible !== "boolean"
  )
    return { kind: "invalid_state" };
  if (!input.eligible) return { kind: "unauthorized" };

  const { trustedNowMs, globalWatermarkMs, lastTrustedTimeMs, chargedAtMs } =
    input;
  if (
    !Number.isSafeInteger(trustedNowMs) ||
    !Number.isSafeInteger(globalWatermarkMs) ||
    !Number.isSafeInteger(lastTrustedTimeMs) ||
    lastTrustedTimeMs > globalWatermarkMs ||
    !Array.isArray(chargedAtMs) ||
    chargedAtMs.length > 30
  )
    return { kind: "invalid_state" };

  const copied: number[] = [];
  for (let i = 0; i < chargedAtMs.length; i++) {
    // Array iteration helpers skip holes; missing/inherited slots must deny.
    if (
      !Object.hasOwn(chargedAtMs, i) ||
      !Number.isSafeInteger(chargedAtMs[i]) ||
      chargedAtMs[i]! > lastTrustedTimeMs
    )
      return { kind: "invalid_state" };
    copied.push(chargedAtMs[i]!);
  }
  if (trustedNowMs < globalWatermarkMs || trustedNowMs < lastTrustedTimeMs)
    return { kind: "clock_regression" };

  const lowerBound = trustedNowMs - 60_000;
  if (!Number.isSafeInteger(lowerBound)) return { kind: "invalid_state" };
  const active = copied
    .filter((time) => time > lowerBound)
    .sort((a, b) => a - b);
  const proposal: LookupQuotaProposal = {
    globalWatermarkMs: trustedNowMs,
    lastTrustedTimeMs: trustedNowMs,
    chargedAtMs: active,
  };
  if (active.length === 30) {
    const earliestExpiry = active[0]! + 60_000;
    if (!Number.isSafeInteger(earliestExpiry)) return { kind: "invalid_state" };
    return {
      kind: "throttled",
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((earliestExpiry - trustedNowMs) / 1000),
      ),
      proposal,
    };
  }
  active.push(trustedNowMs);
  return { kind: "allowed", proposal };
}
