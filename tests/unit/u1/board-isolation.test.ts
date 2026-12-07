import { describe, expect, it, vi } from "vitest";
import { GenerationDeliveryRegistry } from "../../../src/collaboration/generation-delivery.js";

const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
const C = "00000000-0000-4000-8000-000000000003";
// Appended arguments keep the old production implementation executable for RED.
function harness() {
  const registry = new GenerationDeliveryRegistry();
  registry.activate(17n);
  const scoped = registry as unknown as {
    subscribe(
      g: bigint,
      send: (m: string) => void,
      board?: unknown,
    ): {
      readonly active: boolean;
      readonly generation: bigint;
      readonly boardId: string | null;
    };
    deliver(
      g: bigint | null,
      m: string,
      ack: () => void,
      board?: unknown,
    ): boolean;
  };
  return { registry, scoped };
}

describe("board scope registry isolation", () => {
  it.each(["create", "text", "position", "color"])(
    "routes %s bytes only to authorized source board peers",
    (kind) => {
      const { scoped } = harness();
      const alice = vi.fn(),
        dana = vi.fn(),
        bob = vi.fn(),
        carol = vi.fn();
      scoped.subscribe(17n, alice, A); // T1/A
      scoped.subscribe(17n, dana, A); // T1/A peer
      scoped.subscribe(17n, bob, B); // T2/B
      scoped.subscribe(17n, carol, C); // T1/C
      const message = JSON.stringify({
        type: "sticky.committed",
        kind,
        text: "A_PRIVATE",
      });
      const ack = vi.fn();
      expect(scoped.deliver(17n, message, ack, A)).toBe(true);
      expect(ack).toHaveBeenCalledOnce();
      expect(alice).toHaveBeenCalledExactlyOnceWith(message);
      expect(dana).toHaveBeenCalledExactlyOnceWith(message);
      expect(
        bob,
        "cross-team foreign payload callbacks",
      ).not.toHaveBeenCalled();
      expect(
        carol,
        "same-team foreign-board payload callbacks",
      ).not.toHaveBeenCalled();
      scoped.deliver(17n, "B_PRIVATE", ack, B);
      expect(bob).toHaveBeenCalledExactlyOnceWith("B_PRIVATE");
      expect(alice).toHaveBeenCalledTimes(1);
    },
  );
  it.each([undefined, null, "", "board", " " + A, 42, {}, [A]])(
    "fails closed for invalid subscription %j",
    (board) => {
      const { scoped } = harness();
      const send = vi.fn();
      const handle = scoped.subscribe(17n, send, board);
      scoped.deliver(17n, "private", vi.fn(), A);
      expect(send).not.toHaveBeenCalled();
      expect(handle.active).toBe(false);
    },
  );
  it.each([undefined, null, "", "board", A + " ", 42, {}, [A]])(
    "rejects invalid source %j before ACK",
    (board) => {
      const { scoped } = harness();
      const send = vi.fn(),
        ack = vi.fn();
      scoped.subscribe(17n, send, A);
      expect(scoped.deliver(17n, "private", ack, board)).toBe(false);
      expect(ack).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("keeps authorized scope and handle state immutable at runtime", () => {
    const { scoped } = harness();
    const send = vi.fn();
    const handle = scoped.subscribe(17n, send, A);
    Reflect.set(handle, "boardId", B);
    Reflect.set(handle, "generation", 18n);
    Reflect.set(handle, "active", false);
    scoped.deliver(17n, "foreign", vi.fn(), B);
    expect(send).not.toHaveBeenCalled();
    scoped.deliver(17n, "own", vi.fn(), A);
    expect(send).toHaveBeenCalledExactlyOnceWith("own");
    expect(handle.boardId).toBe(A);
    expect(handle.generation).toBe(17n);
    expect(handle.active).toBe(true);
  });
  it.each(["loss", "replacement"])(
    "cancels unsent callbacks after synchronous ACK %s",
    (action) => {
      const { registry, scoped } = harness();
      const send = vi.fn();
      scoped.subscribe(17n, send, A);
      scoped.deliver(
        17n,
        "private",
        () => (action === "loss" ? registry.lose(17n) : registry.activate(18n)),
        A,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["loss", "replacement", "unsubscribe"])(
    "cancels next callback after synchronous send %s",
    (action) => {
      const { registry, scoped } = harness();
      const next = vi.fn();
      let cancel = () => {};
      scoped.subscribe(17n, () => cancel(), A);
      const handle = scoped.subscribe(17n, next, A);
      cancel = () => {
        if (action === "loss") registry.lose(17n);
        else if (action === "replacement") registry.activate(18n);
        else registry.unsubscribe(handle);
      };
      scoped.deliver(17n, "private", vi.fn(), A);
      expect(next).not.toHaveBeenCalled();
    },
  );
  it("rejects runtime null generation while unready without ACK or payload", () => {
    const { registry, scoped } = harness();
    registry.lose(17n);
    const send = vi.fn(),
      ack = vi.fn();
    scoped.subscribe(null as unknown as bigint, send, A);
    expect(scoped.deliver(null, "unready", ack, A)).toBe(false);
    expect(ack).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("replacement permanently deactivates old handles, including after loss and epoch reuse", () => {
    const { registry, scoped } = harness();
    const send = vi.fn();
    const old = scoped.subscribe(17n, send, A);
    registry.activate(18n);
    expect(old.active).toBe(false);
    registry.lose(18n);
    registry.activate(17n);
    scoped.deliver(17n, "reused", vi.fn(), A);
    expect(send).not.toHaveBeenCalled();
    expect(old.active).toBe(false);
  });
  it("preserves ACK ordering, stale/null fencing, unsubscribe and no revival", () => {
    const { registry, scoped } = harness();
    const order: string[] = [];
    const handle = scoped.subscribe(17n, () => order.push("send"), A);
    scoped.deliver(17n, "own", () => order.push("ack"), A);
    expect(order).toEqual(["ack", "send"]);
    registry.unsubscribe(handle);
    scoped.deliver(17n, "closed", () => {}, A);
    expect(handle.active).toBe(false);
    registry.lose(17n);
    registry.activate(18n);
    expect(scoped.deliver(17n, "stale", () => order.push("bad"), A)).toBe(
      false,
    );
    expect(scoped.deliver(null, "null", () => order.push("bad"), A)).toBe(
      false,
    );
    scoped.deliver(18n, "new", () => {}, A);
    expect(order).toEqual(["ack", "send"]);
    expect(scoped.subscribe(17n, vi.fn(), A).active).toBe(false);
  });
});
