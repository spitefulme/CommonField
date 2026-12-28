type Delivery = (message: string) => void;

// Board identifiers are server-authorized UUID strings, never payload predicates.
function validBoardId(boardId: unknown): boardId is string {
  return (
    typeof boardId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      boardId,
    )
  );
}

export type GenerationSubscription = {
  readonly generation: bigint;
  readonly boardId: string | null;
  readonly active: boolean;
};

export class GenerationDeliveryRegistry {
  private generation: bigint | null = null;
  private readonly subscriptions = new Map<
    GenerationSubscription,
    {
      readonly generation: bigint;
      readonly boardId: string | null;
      deliver: Delivery;
      active: boolean;
    }
  >();

  activate(generation: bigint): void {
    if (this.generation === generation) return;
    if (this.generation !== null && generation <= this.generation)
      throw new Error("generation_must_advance");
    for (const subscription of this.subscriptions.values())
      subscription.active = false;
    this.generation = generation;
  }

  currentGeneration(): bigint | null {
    return this.generation;
  }

  lose(generation: bigint): void {
    if (this.generation !== generation) return;
    this.generation = null;
    for (const subscription of this.subscriptions.values()) {
      if (subscription.generation === generation) subscription.active = false;
    }
  }

  subscribe(
    generation: bigint,
    deliver: Delivery,
    boardId: string,
  ): GenerationSubscription {
    const scope = validBoardId(boardId) ? boardId.toLowerCase() : null;
    const subscription = {
      generation,
      boardId: scope,
      deliver,
      active:
        scope !== null &&
        typeof generation === "bigint" &&
        this.generation === generation,
    };
    // Callers receive an immutable view, not mutable routing/activation state.
    const handle = Object.freeze({
      generation,
      boardId: scope,
      get active() {
        return subscription.active;
      },
    });
    this.subscriptions.set(handle, subscription);
    return handle;
  }

  unsubscribe(handle: GenerationSubscription): void {
    const subscription = this.subscriptions.get(handle);
    if (!subscription) return;
    subscription.active = false;
    this.subscriptions.delete(handle);
  }

  deliver(
    generation: bigint,
    message: string,
    acknowledge: () => void,
    boardId: string,
    admitted?: ReadonlySet<GenerationSubscription>,
  ): boolean {
    if (
      typeof generation !== "bigint" ||
      !validBoardId(boardId) ||
      this.generation !== generation
    )
      return false;
    const scope = boardId.toLowerCase();
    acknowledge();
    for (const [handle, subscription] of this.subscriptions) {
      // ACK and send callbacks may synchronously lose or replace authority.
      if (this.generation !== generation) break;
      if (
        subscription.active &&
        subscription.generation === generation &&
        subscription.boardId === scope && (!admitted || admitted.has(handle))
      )
        subscription.deliver(message);
    }
    return true;
  }
}
