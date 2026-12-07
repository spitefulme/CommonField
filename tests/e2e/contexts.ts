// Acquire and settle both contexts even when creation or the scenario fails.
export async function withContexts<C extends { close(): Promise<unknown> }, T>(
  create: () => Promise<C>,
  body: (first: C, second: C) => Promise<T>,
): Promise<T> {
  const acquired: C[] = [];
  let result!: T;
  let bodyFailed = false;
  let bodyError: unknown;
  try {
    const first = await create();
    acquired.push(first);
    const second = await create();
    acquired.push(second);
    result = await body(first, second);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  }
  const settled = await Promise.allSettled(
    acquired.map((context) => Promise.resolve().then(() => context.close())),
  );
  const failures = settled
    .filter((r) => r.status === "rejected")
    .map((r) => r.reason);
  if (failures.length)
    throw new AggregateError(
      bodyFailed ? [bodyError, ...failures] : failures,
      "u1_browser_context_close_failed",
    );
  if (bodyFailed) throw bodyError;
  return result;
}
