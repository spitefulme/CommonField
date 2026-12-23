// @vitest-environment jsdom
import { createProbe } from "./phase-probe.mjs";
import { afterAll as mobileAfterAll } from "vitest";
const mobileProbe=createProbe();
const mobileOutput=process.env.U2_MOBILE_PHASE_OUTPUT ?? (process.env.COMMONFIELD_RELEASE_QUALIFICATION?.startsWith("formal-v83-") ? "@build-log@" : undefined);
mobileAfterAll(()=>mobileProbe.flush(mobileOutput,"all-exit"));
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appEntryFixture } from "./app-entry-fixture.js";

const app = appEntryFixture();

afterEach(async () => {
  const mobileCleanup = mobileProbe.hasCurrent();
  const teardownErrors: unknown[] = [];
  const diagnosticErrors: unknown[] = [];
  try {
    if (mobileCleanup) { mobileProbe.cleanupBegin(); mobileProbe.flush(mobileOutput, "cleanup-enter"); }
  } catch (error) { diagnosticErrors.push(error); }
  try { app.unmount(); } catch (error) { teardownErrors.push(error); }
  try { cleanup(); } catch (error) { teardownErrors.push(error); }
  try { await new Promise<void>((resolve) => setImmediate(resolve)); } catch (error) { teardownErrors.push(error); }
  try { vi.restoreAllMocks(); } catch (error) { teardownErrors.push(error); }
  try { vi.unstubAllGlobals(); } catch (error) { teardownErrors.push(error); }
  try { FakeWebSocket.instances.length = 0; } catch (error) { teardownErrors.push(error); }
  try { document.body.innerHTML = ""; } catch (error) { teardownErrors.push(error); }
  try {
    if (mobileCleanup) { mobileProbe.cleanupEnd(); mobileProbe.flush(mobileOutput, "cleanup-exit"); }
  } catch (error) { diagnosticErrors.push(error); }
  if (teardownErrors.length || diagnosticErrors.length) {
    throw new AggregateError([
      ...teardownErrors,
      ...(diagnosticErrors.length ? [new AggregateError(diagnosticErrors, "Mobile phase publication failed")] : []),
    ], "Teardown or diagnostic publication failed");
  }
});

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  protocol = "teams-v1-dual-proof";
  onopen?: () => void;
  send = vi.fn();
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event?: CloseEvent) => void) | null = null;
  constructor(readonly url?: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {}
}

describe("canonical board shell", () => {
  const boardId = "00000000-0000-4000-8000-000000000001";
  const teamId = "00000000-0000-4000-8000-000000000002";
  let deliverBoard: () => void;
  let requestedBoard: boolean;

  // Mount the fresh, mocked app as bounded fixture setup. Keep the board reply
  // held until the test verifies that authority has not opened a socket.
  beforeEach(async () => {
    requestedBoard = false;
    document.body.innerHTML = '<div id="root"></div>';
    FakeWebSocket.instances.length = 0;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const boardReply = new Promise<void>((resolve) => { deliverBoard = resolve; });
    const fetch = vi.fn(async (input: string | URL) => {
      const route = String(input);
      if (route === "/api/session") return Response.json({ boardId, teamId, csrf: "csrf" });
      if (route.endsWith("/tabs")) return Response.json({ tabId: teamId, proof: "continuity" }, { status: 201 });
      if (route.endsWith("/snapshot")) return Response.json({
        contract: "teams-v1", textLayoutVersion: "TextLayoutV1",
        board: { boardId, teamId, title: "Original board", lifecycle: "live", lifecycleRevision: "1" },
        eventCursor: "0", snapshotRevision: "0", connectors: [], deleted: [],
        objects: [{ id: teamId, boardId, kind: "sticky", text: "Canonical note", colour: "yellow",
          x: 300, y: 300, width: 200, height: 200, version: "1", fields: [],
          creationAspectRatio: { a: 1, b: 1 } }],
      });
      if (route !== "/api/boards/" + boardId) return new Response(null, { status: 404 });
      requestedBoard = true;
      await boardReply;
      return Response.json({ teamsCanvas: "teams-v1", legacyTextLease: true, eventCursor: "0",
        stickies: [{ id: "one", text: "Legacy projection", x: 0, y: 0, color: "yellow", version: 1 }] });
    });
    vi.stubGlobal("fetch", fetch);
    await act(async () => {
      await app.mount();
    });
  });

  test("joins the canonical board in the original shell without mounting a legacy editor", async () => {
    expect(requestedBoard).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(0);
    await act(async () => deliverBoard());
    await waitFor(() => expect(FakeWebSocket.instances.map(({ url }) => new URL(url!).pathname))
      .toEqual(["/ws/teams/v1/boards/" + boardId]));
    expect(screen.getByRole("heading", { name: "Team board" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Teams board view" })).toBeNull();
    expect(screen.queryByTestId("canvas")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Sticky note Legacy projection" })).toBeNull();
    const socket = FakeWebSocket.instances[0]!;
    act(() => {
      socket.onopen?.();
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "subscription.ready",
        connectionId: "current", commandProof: "command", writerEpoch: "1", eventCursor: "0" }) }));
    });
    await screen.findByRole("button", { name: "Select sticky Canonical note" });
    expect(screen.getAllByTestId("canvas")).toHaveLength(1);
    expect(screen.getAllByRole("toolbar", { name: "Board tools" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Connection" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Sticky" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});

test("legacy canvas ignores malformed and closed-connection messages", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => new Response(JSON.stringify(
    String(input) === "/api/session" ? { boardId: "board", csrf: "csrf" } :
      { stickies: [{ id: "one", text: "Current", x: 0, y: 0, color: "yellow", version: 1 }] },
  ))));
  await app.mount();
  await screen.findByRole("textbox", { name: "Sticky note Current" });
  const socket = FakeWebSocket.instances.at(-1)!;
  expect(() => socket.onmessage?.(new MessageEvent("message", { data: "{" }))).not.toThrow();
  await act(async () => {
    socket.onclose?.(new CloseEvent("close", { code: 1000 }));
    socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "sticky.committed", sticky: { id: "one", text: "Stale", x: 0, y: 0, color: "yellow", version: 2 },
    }) }));
  });
  expect(screen.getByRole("textbox", { name: "Sticky note Current" })).toBeTruthy();
});

test.each([undefined, "board"])(
  "session without permitted board never restores a canvas (%s)",
  async (boardId) => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input) === "/api/session"
          ? new Response(JSON.stringify({ csrf: "csrf", boardId }))
          : new Response(JSON.stringify({ code: "not_found" }), {
              status: 404,
            }),
      ),
    );
    await app.mount();
    await waitFor(() =>
      expect(document.body.textContent).toContain("no longer have access"),
    );
    expect(screen.queryByTestId("canvas")).toBeNull();
    expect(screen.getByTestId("login-submit")).toBeTruthy();
  },
);

test("mount-captured fetch uses the native global receiver", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  let calls = 0;
  const nativeLikeFetch = function (
    this: typeof globalThis,
    input: string | URL,
  ) {
    if (this !== globalThis) throw new TypeError("Illegal invocation");
    calls += 1;
    const path = String(input);
    const body =
      path === "/api/session"
        ? { boardId: "board", csrf: "csrf" }
        : { id: "board", name: "Team board", stickies: [] };
    return Promise.resolve(new Response(JSON.stringify(body)));
  };
  vi.stubGlobal("fetch", nativeLikeFetch);

  await app.mount();

  expect(await screen.findByTestId("canvas")).toBeTruthy();
  expect(calls).toBeGreaterThanOrEqual(2);
});

test("browser state completes bootstrap, login, save, remote update, and conflict recovery", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("crypto", {
    randomUUID: () => "00000000-0000-4000-8000-000000000099",
  });
  let mutation = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/session")
        return new Response(
          JSON.stringify({ code: "authentication_required" }),
          { status: 401 },
        );
      if (path === "/api/bootstrap")
        return new Response(JSON.stringify({ boardId: "board" }), {
          status: 201,
        });
      if (path === "/api/login")
        return new Response(
          JSON.stringify({ csrf: "csrf", boardId: "board" }),
          { status: 200 },
        );
      if (path === "/api/boards/board" && !init?.method)
        return new Response(JSON.stringify({ sticky: null }), { status: 200 });
      if (path.endsWith("/sticky")) {
        mutation += 1;
        if (mutation === 2)
          return new Response(
            JSON.stringify({
              code: "version_conflict",
              canonical: { id: "sticky", text: "remote", version: 2 },
            }),
            { status: 409 },
          );
        return new Response(
          JSON.stringify({ id: "sticky", text: "hello", version: 1 }),
          { status: 200 },
        );
      }
      return new Response("{}", {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  await app.mount();
  fireEvent.click(await screen.findByTestId("show-bootstrap"));
  expect(screen.queryByTestId("email")).toBeNull();
  expect(screen.queryByTestId("display-name")).toBeNull();
  expect(screen.queryByTestId("bootstrap-email")).toBeNull();
  expect(screen.queryByTestId("bootstrap-password")).toBeNull();
  fireEvent.change(screen.getByTestId("team-name"), {
    target: { value: "Team" },
  });
  fireEvent.submit(screen.getByTestId("bootstrap-submit").closest("form")!);
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      "Workspace created",
    ),
  );
  expect(
    vi.mocked(fetch).mock.calls.find(([path]) => path === "/api/bootstrap")?.[1]
      ?.body,
  ).toBe(JSON.stringify({ teamName: "Team" }));
  fireEvent.change(screen.getByTestId("email"), {
    target: { value: "admin@example.test" },
  });
  fireEvent.change(screen.getByTestId("password"), {
    target: { value: "correct horse battery" },
  });
  fireEvent.submit(screen.getByTestId("login-submit").closest("form")!);
  await screen.findByRole("heading", { name: "Team board" });
  fireEvent.change(screen.getByTestId("sticky-text"), {
    target: { value: "hello" },
  });
  fireEvent.submit(screen.getByTestId("save-sticky").closest("form")!);
  await waitFor(() =>
    expect(screen.getByTestId("version").textContent).toBe("1"),
  );
  await act(async () =>
    FakeWebSocket.instances.at(-1)!.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "sticky.committed",
          sticky: { id: "sticky", text: "remote", version: 2 },
        }),
      }),
    ),
  );
  expect(screen.getByTestId("version").textContent).toBe("2");
  fireEvent.change(screen.getByTestId("sticky-text"), {
    target: { value: "my draft" },
  });
  fireEvent.submit(screen.getByTestId("save-sticky").closest("form")!);
  await screen.findByText(/Conflict: your draft is preserved/);
  expect(document.activeElement).toBe(screen.getByTestId("sticky-text"));
  expect((screen.getByTestId("sticky-text") as HTMLTextAreaElement).value).toBe(
    "my draft",
  );
});

function connectedQueries(container: HTMLElement) {
  expect(container.isConnected).toBe(true);
  return {
    getByRole<T extends HTMLElement = HTMLElement>(...args: Parameters<typeof screen.getByRole>): T {
      // The original assertion requires a unique accessible match across the
      // document, even when the control is expected inside this editor.
      const match = screen.getByRole<T>(...args);
      expect(container.contains(match)).toBe(true);
      return match;
    },
  };
}

// One document-wide role/name scan for a synchronous, unchanged DOM cut.
// Keep Testing Library's own accessible-name and visibility computation, and
// enforce the same unique match for every original name.
function namedButtons<const T extends readonly (string | RegExp)[]>(names: T): { [K in keyof T]: HTMLElement } {
  const matches = names.map(() => new Set<Element>());
  const visible = screen.getAllByRole("button", {
    name: (accessibleName, element) => {
      if (!element) return false;
      let matched = false;
      names.forEach((name, index) => {
        if (typeof name === "string" ? accessibleName === name : name.test(accessibleName)) {
          matches[index]!.add(element);
          matched = true;
        }
      });
      return matched;
    },
  });
  return matches.map((candidates, index) => {
    const buttons = visible.filter((button) => candidates.has(button));
    expect(buttons, "unique accessible button for " + String(names[index])).toHaveLength(1);
    return buttons[0]!;
  }) as { [K in keyof T]: HTMLElement };
}

test("board exposes spatial tools, one-shot sticky placement, and zoom controls", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  let uuidSequence = 100;
  vi.stubGlobal("crypto", {
    randomUUID: vi.fn(() => {
      uuidSequence += 1;
      return `00000000-0000-4000-8000-${String(uuidSequence).padStart(12, "0")}`;
    }),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/session")
        return new Response(JSON.stringify({ boardId: "board", csrf: "csrf" }));
      if (path === "/api/boards/board")
        return new Response(
          JSON.stringify({ id: "board", name: "Team board", stickies: [] }),
        );
      if (String(init?.body).includes("preserve me")) {
        return new Response(
          JSON.stringify({
            code: "version_conflict",
            canonical: {
              id: "note-1",
              text: "remote canonical",
              x: 120,
              y: 80,
              version: 9,
            },
          }),
          { status: 409 },
        );
      }
      return new Response(
        JSON.stringify({
          id: "note-1",
          text: "New sticky",
          x: 120,
          y: 80,
          version: 1,
          color: "yellow",
        }),
      );
    }),
  );
  await app.mount();
  const palette = await screen.findByRole("toolbar", { name: "Board tools" });
  expect(palette).toBeTruthy();
  expect(screen.queryByRole("toolbar", { name: "Board editing" })).toBeNull();
  const [select, hand, sticky, zoomIn, fit] = namedButtons(
    [/Select/, /Hand/, /Sticky/, "Zoom in", "Fit to content"] as const,
  );
  expect(select).toBeTruthy();
  expect(hand).toBeTruthy();
  expect(sticky).toBeTruthy();
  expect(zoomIn).toBeTruthy();
  expect(fit).toBeTruthy();
  const boardTitle = screen.getByRole("heading", { name: "Team board" });
  expect(boardTitle.classList.contains("board-title-pill")).toBe(true);
  expect(boardTitle.querySelector(".board-title-marker")).toBeTruthy();
  expect(palette.classList.contains("floating-palette")).toBe(true);
  expect(palette.querySelectorAll("svg.tool-icon")).toHaveLength(3);
  expect(screen.getByText("Select", { exact: true }).className).toContain(
    "tool-label",
  );
  const navigation = screen.getByRole("group", { name: "Canvas navigation" });
  expect(navigation.classList.contains("canvas-navigation")).toBe(true);
  expect(within(navigation).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(
    ["Zoom out", "Fit to content", "Zoom in"],
  );
  expect(navigation.querySelectorAll("svg.tool-icon")).toHaveLength(3);
  expect(screen.queryByRole("group", { name: "Navigation input" })).toBeNull();
  expect(
    screen.getByText(/Wheel and trackpad gestures are detected automatically/),
  ).toBeTruthy();
  const labelledActions = Array.from(
    document.querySelectorAll("button"),
  ).filter((button) => button.textContent?.trim());
  expect(
    labelledActions.every(
      (button) =>
        button.querySelector("svg"),
    ),
  ).toBe(true);
  fireEvent.click(sticky);
  const canvas = screen.getByTestId("canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 1000,
    bottom: 700,
    width: 1000,
    height: 700,
    toJSON: () => ({}),
  });
  fireEvent.pointerDown(canvas, {
    clientX: 320,
    clientY: 220,
  });
  const draft = document.querySelector("textarea.spatial-sticky")!;
  await waitFor(() => expect(document.activeElement).toBe(draft));
  fireEvent.pointerDown(draft);
  expect(draft.closest("article")?.getAttribute("aria-current")).toBe("true");
  const edgeNote = draft.closest("article") as HTMLElement;
  vi.spyOn(edgeNote, "getBoundingClientRect").mockReturnValue({
    x: 400,
    y: 8,
    top: 8,
    left: 400,
    right: 600,
    bottom: 208,
    width: 200,
    height: 200,
    toJSON: () => ({}),
  });
  fireEvent.pointerDown(edgeNote, { pointerType: "mouse" });
  expect(edgeNote.querySelector(".sticky-kebab")).toBeNull();
  fireEvent.contextMenu(draft);
  expect(document.querySelector(".canvas-world .sticky-menu")).toBeNull();
  expect(document.querySelector("main > .sticky-menu")).toBeTruthy();
  expect(
    screen.getByRole("menuitemradio", { name: "Blue sticky color" }),
  ).toBeTruthy();
  expect(canvas.getAttribute("role")).toBe("application");
  expect(edgeNote.hasAttribute("tabindex")).toBe(false);
  expect(edgeNote.hasAttribute("role")).toBe(false);
  fireEvent.pointerDown(edgeNote, { pointerType: "mouse" });
  expect(edgeNote.getAttribute("aria-current")).toBe("true");
  expect(draft.closest("article")?.getAttribute("style")).toContain(
    "translate(400px, 250px)",
  );
  fireEvent.change(draft, { target: { value: "spatial unit note" } });
  fireEvent.blur(draft);
  await waitFor(() => expect(screen.getByText(/Saved version/)).toBeTruthy());
  const move = screen
    .getAllByRole("textbox", { name: /Sticky note/ })
    .at(-1)!;
  fireEvent.keyDown(move, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Move note" }));
  fireEvent.keyDown(move, { key: "ArrowRight" });
  fireEvent.keyDown(move, { key: "ArrowDown", shiftKey: true });
  const zoomControls = screen.getByRole("group", { name: "Canvas navigation" });
  fireEvent.click(connectedQueries(zoomControls).getByRole("button", { name: "Zoom in" }));
  fireEvent.click(connectedQueries(zoomControls).getByRole("button", { name: "Zoom out" }));
  fireEvent.click(connectedQueries(zoomControls).getByRole("button", { name: "Fit to content" }));
  fireEvent.wheel(screen.getByTestId("canvas"), {
    deltaX: 8,
    deltaY: 12,
    timeStamp: 1,
  });
  const world = document.querySelector<HTMLElement>(".canvas-world")!;
  const beforeAnchoredZoom = world.style.transform;
  fireEvent.wheel(screen.getByTestId("canvas"), {
    clientX: 120,
    clientY: 80,
    deltaY: -100,
  });
  expect(world.style.transform).not.toBe(beforeAnchoredZoom);
  expect(world.style.transform).not.toContain("translate(0px, 0px)");
  const nativePan = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaX: 12,
    deltaY: 8,
  });
  expect(canvas.dispatchEvent(nativePan)).toBe(false);
  expect(nativePan.defaultPrevented).toBe(true);
  const nativePinch = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    deltaY: -80,
    clientX: 120,
    clientY: 80,
  });
  expect(canvas.dispatchEvent(nativePinch)).toBe(false);
  expect(nativePinch.defaultPrevented).toBe(true);
  const outsidePinch = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    deltaY: -80,
  });
  expect(document.body.dispatchEvent(outsidePinch)).toBe(true);
  expect(outsidePinch.defaultPrevented).toBe(false);
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    const gesture = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(gesture, {
      scale: { value: 1.2 },
      clientX: { value: 120 },
      clientY: { value: 80 },
    });
    expect(canvas.dispatchEvent(gesture)).toBe(false);
    expect(gesture.defaultPrevented).toBe(true);
  }
  const canvasElement = screen.getByTestId("canvas");
  const nativeWheel = new WheelEvent("wheel", {
    deltaX: 12,
    deltaY: 8,
    bubbles: true,
    cancelable: true,
  });
  expect(canvasElement.dispatchEvent(nativeWheel)).toBe(false);
  expect(nativeWheel.defaultPrevented).toBe(true);
  const outsideWheel = new WheelEvent("wheel", {
    deltaY: -40,
    bubbles: true,
    cancelable: true,
  });
  document.body.dispatchEvent(outsideWheel);
  expect(outsideWheel.defaultPrevented).toBe(false);
  const zoomBeforeCtrlOverride =
    screen.getByLabelText("Zoom level").textContent;
  canvasElement.dispatchEvent(
    new WheelEvent("wheel", {
      deltaX: 20,
      deltaY: 10,
      bubbles: true,
      cancelable: true,
    }),
  );
  canvasElement.dispatchEvent(
    new WheelEvent("wheel", {
      ctrlKey: true,
      clientX: 100,
      clientY: 80,
      deltaY: -120,
      bubbles: true,
      cancelable: true,
    }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText("Zoom level").textContent).not.toBe(
      zoomBeforeCtrlOverride,
    ),
  );
  const safariGesture = new Event("gesturechange", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(safariGesture, "scale", { value: 1.2 });
  canvasElement.dispatchEvent(safariGesture);
  expect(safariGesture.defaultPrevented).toBe(true);

  const readCanvasScale = () =>
    Number(
      /scale\(([^)]+)\)/.exec(
        document.querySelector<HTMLElement>(".canvas-world")!.style.transform,
      )?.[1],
    );
  const safariBase = readCanvasScale();
  const safariStart = new Event("gesturestart", {
    bubbles: true,
    cancelable: true,
  });
  canvasElement.dispatchEvent(safariStart);
  const firstSafariChange = new Event("gesturechange", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(firstSafariChange, "scale", { value: 1.1 });
  canvasElement.dispatchEvent(firstSafariChange);
  await waitFor(() => expect(readCanvasScale()).toBeCloseTo(safariBase * 1.1));
  const secondSafariChange = new Event("gesturechange", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(secondSafariChange, "scale", { value: 1.2 });
  canvasElement.dispatchEvent(secondSafariChange);
  await waitFor(() => expect(readCanvasScale()).toBeCloseTo(safariBase * 1.2));
  expect(canvasElement.tabIndex).toBe(0);
  canvasElement.focus();
  fireEvent.keyDown(canvasElement, { key: "ArrowRight" });
  fireEvent.keyDown(window, { key: "n" });
  fireEvent.keyDown(window, { key: "Enter" });
  const discard = screen
    .getAllByRole("button", { name: "Discard draft" })
    .at(-1)!;
  expect(discard).toBeTruthy();
  fireEvent.click(discard);
  const committedEditor = document.querySelector<HTMLTextAreaElement>(
    "textarea.spatial-sticky",
  )!;
  fireEvent.change(committedEditor, { target: { value: "preserve me" } });
  fireEvent.blur(committedEditor);
  const reconcile = await waitFor(() => {
    const button = screen.getByRole("button", { name: "Reconcile" });
    expect(button).toBeTruthy();
    return button;
  });
  fireEvent.click(reconcile);
  fireEvent.click(screen.getByRole("button", { name: "Retry local draft" }));
});

// Testing Library can ask JSDOM for a fresh declaration for the same element
// several times during one role query. Reuse the real computed style only
// within that synchronous read: no event, React update, or await shares it.
function withRoleStyleSnapshot<T>(read: () => T): T {
  const original = window.getComputedStyle;
  const styles = new WeakMap<Element, CSSStyleDeclaration>();
  window.getComputedStyle = (element, pseudo) => {
    if (pseudo) return original.call(window, element, pseudo);
    const cached = styles.get(element);
    if (cached) return cached;
    const style = original.call(window, element);
    styles.set(element, style);
    return style;
  };
  try {
    return read();
  } finally {
    window.getComputedStyle = original;
  }
}

test.each(["retry", "reconnect", "discard", "discard-conflict"] as const)("mobile sticky editing preserves the submitted edit on reconnect (%s)", async (scenario) => {
  const phase = mobileProbe.begin(scenario);
  const getByRole = (...args: Parameters<typeof screen.getByRole>) =>
    withRoleStyleSnapshot(() => screen.getByRole(...args));
  const queryByRole = (...args: Parameters<typeof screen.queryByRole>) =>
    withRoleStyleSnapshot(() => screen.queryByRole(...args));
  const inDialog = (dialog: HTMLElement) => ({
    getByRole<T extends HTMLElement = HTMLElement>(...args: Parameters<typeof screen.getByRole>): T {
      return withRoleStyleSnapshot(() => connectedQueries(dialog).getByRole<T>(...args));
    },
  });

  const reconnect = scenario === "reconnect";
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("innerWidth", 390);
  const viewportListeners = new Map<string, EventListener>();
  vi.stubGlobal("visualViewport", {
    height: 350,
    width: 390,
    offsetTop: 80,
    offsetLeft: 0,
    addEventListener: (type: string, listener: EventListener) =>
      viewportListeners.set(type, listener),
    removeEventListener: (type: string) => viewportListeners.delete(type),
  });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("crypto", { randomUUID: () => "mobile-op" });
  const requests: Array<{ path: string; init: RequestInit | undefined }> = [];
  let mobileCommit = 0;
  let finishReplay!: () => void;
  const replayBlocked = new Promise<void>((resolve) => { finishReplay = resolve; });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      requests.push({ path, init });
      if (path === "/api/session")
        return new Response(
          JSON.stringify({
            boardId: "board",
            csrf: "csrf",
            role: "administrator",
          }),
        );
      if (path === "/api/boards/board")
        return new Response(
          JSON.stringify({
            stickies: [
              {
                id: "note",
                text: "committed",
                x: 10,
                y: 20,
                version: 3,
                color: "yellow",
              },
            ],
          }),
        );
      if (path === "/api/boards/board/stickies/note") {
        mobileCommit += 1;
        if (mobileCommit === 1 && scenario === "discard-conflict")
          return new Response(JSON.stringify({ code: "version_conflict", canonical: {
            id: "note", text: "server text", x: 10, y: 20, version: 4, color: "yellow",
          }}), { status: 409 });
        if (mobileCommit === 2 && scenario.startsWith("discard")) {
          const body = JSON.parse(String(init?.body));
          return new Response(JSON.stringify({ ...body, id: "note", version: 5 }));
        }
        if (mobileCommit === 1)
          return new Response(JSON.stringify({ code: "invalid_text" }), {
            status: 422,
          });
        if (mobileCommit === 2)
          return new Response(JSON.stringify({ code: "writer_unavailable" }), {
            status: 503,
          });
        if (mobileCommit === 3) throw new TypeError("network down");
        if (mobileCommit === 4 && reconnect) await replayBlocked;
        if (mobileCommit === 4 && !reconnect)
          return new Response(
            JSON.stringify({
              code: "version_conflict",
              canonical: {
                id: "note",
                text: "remote",
                x: 10,
                y: 20,
                version: 4,
                color: "yellow",
              },
            }),
            { status: 409 },
          );
        return new Response(
          JSON.stringify({
            id: "note",
            text: "mobile draft",
            x: 10,
            y: 20,
            version: 5,
            color: "yellow",
          }),
        );
      }
      return new Response("{}", { status: 404 });
    }),
  );
  phase.mark("s0.enter");
await act(async () => {
    await app.mount();
  });
phase.mark("s0.exit");
  const note = getByRole("textbox", { name: /Sticky note committed/ });
  phase.mark("s1.enter");
fireEvent.keyDown(note, { key: "F10", shiftKey: true });
phase.mark("s1.exit");
  phase.mark("s2.enter");
fireEvent.click(getByRole("menuitem", { name: "Edit note" }));
phase.mark("s2.exit");
  phase.mark("s3.enter");
const editor = getByRole("textbox", {
    name: "Edit sticky note",
  });
phase.mark("s3.exit");
  const firstDialog = getByRole("dialog", { name: "Mobile sticky editor" });
  expect(firstDialog.contains(editor)).toBe(true);
  expect(
    document.documentElement.style.getPropertyValue("--visual-viewport-top"),
  ).toBe("80px");
  expect(
    document.documentElement.style.getPropertyValue("--visual-viewport-width"),
  ).toBe("390px");
  expect(
    getByRole("toolbar", { name: "Board tools", hidden: true })
      .hasAttribute("inert"),
  ).toBe(true);
  const commitButton = inDialog(firstDialog).getByRole("button", {
    name: "Commit mobile draft",
  });
  commitButton.focus();
  phase.mark("s4.enter");
fireEvent.keyDown(commitButton, { key: "Tab" });
phase.mark("s4.exit");
  expect(document.activeElement).toBe(editor);
  phase.mark("s5.enter");
fireEvent.change(editor, { target: { value: "do not send" } });
phase.mark("s5.exit");
  phase.mark("s6.enter");
fireEvent.click(inDialog(firstDialog).getByRole("button", { name: "Discard mobile draft" }));
phase.mark("s6.exit");
  expect(
    requests
      .filter(({ init }) => init?.method === "PATCH")
      .map(({ path }) => path),
  ).toEqual([]);
  const restoredNote = getByRole("textbox", { name: /Sticky note committed/ });
  expect(restoredNote).toBeTruthy();

  phase.mark("s7.enter");
fireEvent.keyDown(restoredNote, { key: "F10", shiftKey: true });
phase.mark("s7.exit");
  phase.mark("s8.enter");
fireEvent.click(getByRole("menuitem", { name: "Edit note" }));
phase.mark("s8.exit");
  phase.mark("s9.enter");
const reopenedEditor = getByRole("textbox", { name: "Edit sticky note" });
  const reopenedDialog = getByRole("dialog", { name: "Mobile sticky editor" });
  expect(reopenedDialog.contains(reopenedEditor)).toBe(true);
  fireEvent.change(reopenedEditor, {
    target: { value: scenario.startsWith("discard") ? "rejected text" : "" },
  });
phase.mark("s9.exit");
  const commit = inDialog(reopenedDialog).getByRole("button", { name: "Commit mobile draft" });
  if (scenario.startsWith("discard")) {
    // The rejection mock resolves immediately. Flush the action before reading its UI.
    phase.mark("s10.enter");
await act(async () => { fireEvent.click(commit); });
phase.mark("s10.exit");
    const canonical = scenario === "discard-conflict" ? "server text" : "committed";
    inDialog(reopenedDialog).getByRole("alert");
    expect((inDialog(reopenedDialog).getByRole("textbox", {name: "Edit sticky note"}) as HTMLTextAreaElement).value).toBe("rejected text");
    phase.mark("s11.enter");
fireEvent.click(inDialog(reopenedDialog).getByRole("button", {name: "Discard mobile draft"}));
phase.mark("s11.exit");
    const boardNote = document.querySelector<HTMLTextAreaElement>("textarea.spatial-sticky")!;
    expect(boardNote.value).toBe(canonical);
    const move = getByRole("textbox", { name: /^Sticky note/ });
    phase.mark("s12.enter");
fireEvent.keyDown(move, { key: "F10", shiftKey: true });
phase.mark("s12.exit");
    phase.mark("s13.enter");
fireEvent.click(getByRole("menuitem", { name: "Move note" }));
phase.mark("s13.exit");
    phase.mark("s14.enter");
fireEvent.keyDown(move, { key: "ArrowRight" });
phase.mark("s14.exit");
    phase.mark("s15.enter");
await act(async () => { fireEvent.keyDown(move, { key: "Enter" }); });
phase.mark("s15.exit");
    const payloads = requests.filter(({init}) => init?.method === "PATCH");
    expect(payloads).toHaveLength(2);
    expect(JSON.parse(String(payloads[1]?.init?.body))).toMatchObject({text: canonical, operationKind: "position"});
    phase.mark("return");
return;
  }
  // The mocked replies settle inside act; do not poll before React commits them.
  phase.mark("s16.enter");
await act(async () => { fireEvent.click(commit); });
phase.mark("s16.exit");
  phase.mark("s17.enter");
expect(getByRole("alert").textContent).toContain(
    "invalid_text",
  );
phase.mark("s17.exit");
  const rejectedEditor = inDialog(reopenedDialog).getByRole<HTMLTextAreaElement>("textbox", {
    name: "Edit sticky note",
  });
  expect(rejectedEditor.value).toBe("");
  phase.mark("s18.enter");
fireEvent.change(rejectedEditor, {
    target: { value: "mobile draft" },
  });
phase.mark("s18.exit");
  for (const expectedError of [
    "writer_unavailable",
    "network_error",
    ...(reconnect ? [] : ["version_conflict"]),
  ]) {
    phase.mark("s19.enter");
await act(async () => {
      fireEvent.click(
        inDialog(reopenedDialog).getByRole("button", { name: "Commit mobile draft" }),
      );
    });
phase.mark("s19.exit");
    phase.mark("s20.enter");
expect(inDialog(reopenedDialog).getByRole("alert").textContent).toContain(expectedError);
phase.mark("s20.exit");
    expect(
      (
        inDialog(reopenedDialog).getByRole("textbox", {
          name: "Edit sticky note",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("mobile draft");
  }
  if (reconnect) {
    expect((inDialog(reopenedDialog).getByRole("button", { name: "Discard mobile draft" }) as HTMLButtonElement).disabled).toBe(true);
    phase.mark("s21.enter");
await act(async () => window.dispatchEvent(new Event("online")));
phase.mark("s21.exit");
    const saves = () => requests.filter(({ init }) => init?.method === "PATCH");
    phase.mark("s22.enter");
expect(saves()).toHaveLength(4);
phase.mark("s22.exit");
    phase.mark("s23.enter");
const reconnectedDialog = getByRole("dialog", { name: "Mobile sticky editor" });
    const replayCommit = inDialog(reconnectedDialog).getByRole("button", { name: "Commit mobile draft" });
phase.mark("s23.exit");
    phase.mark("s24.enter");
await act(async () => { fireEvent.click(replayCommit); });
phase.mark("s24.exit");
    expect(saves()).toHaveLength(4);
    phase.mark("s25.enter");
await act(async () => finishReplay());
phase.mark("s25.exit");
    phase.mark("s26.enter");
expect(queryByRole("textbox", {name: "Edit sticky note"})).toBeNull();
phase.mark("s26.exit");
    expect(saves()).toHaveLength(4);
    expect(saves()[2]!.init?.body).toBe(saves()[3]!.init?.body);
    expect((getByRole("textbox", { name: /Sticky note mobile draft/, hidden: true }) as HTMLTextAreaElement).value).toBe("mobile draft");
    phase.mark("return");
return;
  }
  phase.mark("s27.enter");
await act(async () => {
  fireEvent.click(inDialog(reopenedDialog).getByRole("button", { name: "Commit mobile draft" }));
});
phase.mark("s27.exit");
  phase.mark("s28.enter");
expect(queryByRole("textbox", { name: "Edit sticky note" })).toBeNull();
phase.mark("s28.exit");
  phase.mark("s29.enter");
expect(
    requests.filter(
      ({ init }) =>
        init?.method === "PATCH" &&
        JSON.parse(String(init.body)).text === "mobile draft",
    ),
  ).toHaveLength(4);
phase.mark("s29.exit");

phase.mark("complete");
});

test.each([false, true])(
  "a create acknowledgement releases matching fields for remote commits while preserving a newer dirty draft (%s)",
  async (newerDirtyDraft) => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("crypto", { randomUUID: () => "local-create-id" });
    let resolveCreate!: (response: Response) => void;
    const createResponse = new Promise<Response>((resolve) => {
      resolveCreate = resolve;
    });
    const mutations: Array<{ method: string; body: Record<string, unknown> }> =
      [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/session")
          return new Response(
            JSON.stringify({ boardId: "board", csrf: "csrf" }),
          );
        if (path === "/api/boards/board")
          return new Response(JSON.stringify({ stickies: [] }));
        if (init?.method === "POST" || init?.method === "PATCH") {
          mutations.push({
            method: init.method,
            body: JSON.parse(String(init.body)),
          });
          return init.method === "POST"
            ? createResponse
            : new Promise<Response>(() => {});
        }
        return new Response("{}", { status: 404 });
      }),
    );
    await app.mount();
    fireEvent.click(await screen.findByRole("button", { name: /Sticky/ }));
    fireEvent.pointerDown(screen.getByTestId("canvas"));
    const editor = document.querySelector<HTMLTextAreaElement>(
      "textarea.spatial-sticky",
    )!;
    fireEvent.change(editor, { target: { value: "Creator text" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(mutations).toHaveLength(1));
    expect(mutations[0]!.method).toBe("POST");
    expect(mutations[0]!.body.operationKind).toBe("create");
    if (newerDirtyDraft) {
      fireEvent.change(editor, { target: { value: "Newer dirty draft" } });
      fireEvent.blur(editor);
    }
    await act(async () => {
      resolveCreate(
        new Response(
          JSON.stringify({
            ...mutations[0]!.body,
            id: "server-create-id",
            version: 1,
          }),
          { status: 201 },
        ),
      );
    });
    await screen.findByText("Saved version 1");
    await act(async () =>
      FakeWebSocket.instances.at(-1)!.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "sticky.committed",
            sticky: {
              id: "server-create-id",
              text: "Collaborator text",
              x: 320,
              y: 180,
              color: "blue",
              version: 2,
            },
          }),
        }),
      ),
    );
    const creatorEditor = document.querySelector<HTMLTextAreaElement>(
      "textarea.spatial-sticky",
    )!;
    expect(document.querySelectorAll("textarea.spatial-sticky")).toHaveLength(
      1,
    );
    expect(creatorEditor.value).toBe(
      newerDirtyDraft ? "Newer dirty draft" : "Collaborator text",
    );
    expect(creatorEditor.closest("article")?.className).toContain(
      "sticky-blue",
    );
    expect(creatorEditor.closest("article")?.style.transform).toBe(
      "translate(320px, 180px)",
    );
    expect(screen.getByTestId("version").textContent).toBe("2");
  },
);

test.each([
  [0, undefined], [1, undefined], [2, undefined], [3, undefined],
  [2, "revoked"], [2, "logout"],
] as const)("a first-create acknowledgement remaps queued work with %s losses, cancellation %s", async (losses, cancelled) => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  let nextId = 0;
  vi.stubGlobal("crypto", { randomUUID: () => `local-id-${++nextId}` });
  let rejectCreate!: (reason: Error) => void;
  let resolveCreate!: (response: Response) => void;
  const createResponse = new Promise<Response>((resolve, reject) => {
    rejectCreate = reject;
    resolveCreate = resolve;
  });
  let otherWrites = 0;
  const mutations: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/session")
        return new Response(JSON.stringify({ boardId: "board", csrf: "csrf" }));
      if (path === "/api/boards/board")
        return new Response(JSON.stringify({ stickies: [{ id: "other-note", text: "Other note", x: 100, y: 150, color: "pink", version: 4 }] }));
      if (path === "/api/logout") return new Response(null, { status: 204 });
      if (init?.method === "POST") {
        mutations.push({ path, body: JSON.parse(String(init.body)) });
        return mutations.length === 1 ? createResponse : originalReceipt();
      }
      if (init?.method === "PATCH" && path.endsWith("/other-note")) {
        otherWrites++;
        const body = JSON.parse(String(init.body));
        expect(body.text).toBe("Independent edit");
        expect(body.expectedVersion).toBe(4);
        return new Response(JSON.stringify({ id: "other-note", text: body.text, x: 100, y: 150, color: "pink", version: 5 }));
      }
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        mutations.push({ path, body });
        const patch = mutations.filter((entry) => entry.path.endsWith("server-note-id")).length;
        if (patch < losses) throw new Error("PATCH response lost after commit");
        return new Response(
          JSON.stringify({
            id: "server-note-id",
            text: body.text,
            x: 400,
            y: 250,
            version: body.expectedVersion + 1,
            color: "yellow",
          }),
        );
      }
      return new Response("{}", { status: 404 });
    }),
  );
  await app.mount();
  fireEvent.click(await screen.findByText("Sticky", { selector: ".tool-label" }));
  const canvas = screen.getByTestId("canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 1000,
    bottom: 700,
    width: 1000,
    height: 700,
    toJSON: () => ({}),
  });
  fireEvent.pointerDown(canvas, { clientX: 500, clientY: 350 });
  const editors = document.querySelectorAll<HTMLTextAreaElement>("textarea.spatial-sticky");
  const other = [...editors].find((note) => note.value === "Other note")!;
  const editor = [...editors].find((note) => note !== other)!;
  fireEvent.change(editor, { target: { value: "First draft" } });
  fireEvent.blur(editor);
  await waitFor(() => expect(mutations).toHaveLength(1));
  fireEvent.change(editor, { target: { value: "Newer draft" } });
  fireEvent.blur(editor);
  function originalReceipt() {
    return new Response(JSON.stringify({ id: "server-note-id", text: "First draft", x: 400, y: 250, version: 1, color: "yellow" }));
  }
  for (const text of ["Third draft", "Fourth draft"].slice(0, Math.max(0, losses - 1))) {
    fireEvent.change(editor, { target: { value: text } });
    fireEvent.blur(editor);
  }
  fireEvent.change(other, { target: { value: "Independent edit" } });
  fireEvent.blur(other);
  await waitFor(() => expect(otherWrites).toBe(1));
  expect(mutations).toHaveLength(1);
  if (cancelled) {
    if (cancelled === "revoked") {
      await act(async () => FakeWebSocket.instances.at(-1)?.onclose?.(new CloseEvent("close", { code: 4403 })));
    } else {
      fireEvent.click(screen.getByTestId("logout"));
      await screen.findByTestId("login-submit");
    }
    await act(async () => rejectCreate(new Error("response lost after access ended")));
    expect(mutations).toHaveLength(1);
    return;
  }
  if (losses) rejectCreate(new Error("response lost after commit"));
  else resolveCreate(originalReceipt());
  const lastText = ["Newer draft", "Newer draft", "Third draft", "Fourth draft"][losses];
  await waitFor(() => expect(mutations.at(-1)?.body.text).toBe(lastText));
  const creates = mutations.filter((entry) => entry.path.endsWith("/stickies"));
  expect(creates).toEqual(losses ? [mutations[0], mutations[0]] : [mutations[0]]);
  const patches = mutations.filter((entry) => entry.path.endsWith("/server-note-id"));
  expect(patches).toHaveLength([1, 1, 3, 4][losses]!);
  for (const retry of patches.slice(1, Math.max(1, losses))) expect(retry).toEqual(patches[0]);
  expect(patches.at(-1)?.path).toBe("/api/boards/board/stickies/server-note-id");
  expect(document.querySelectorAll("textarea.spatial-sticky")).toHaveLength(2);
  expect(
    [...document.querySelectorAll<HTMLTextAreaElement>("textarea.spatial-sticky")].map((note) => note.value),
  ).toEqual(expect.arrayContaining([lastText, "Independent edit"]));
});

test("remote text commits merge with local colour and position intents while their acknowledgements are in flight", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("crypto", { randomUUID: () => "field-intent-op" });
  const pending: Array<(response: Response) => void> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/session")
        return new Response(JSON.stringify({ boardId: "board", csrf: "csrf" }));
      if (path === "/api/boards/board")
        return new Response(
          JSON.stringify({
            stickies: [
              {
                id: "note",
                text: "Initial",
                x: 10,
                y: 20,
                version: 1,
                color: "yellow",
              },
            ],
          }),
        );
      if (
        path === "/api/boards/board/stickies/note" &&
        init?.method === "PATCH"
      )
        return new Promise<Response>((resolve) => pending.push(resolve));
      return new Response("{}", { status: 404 });
    }),
  );
  await app.mount();
  const editor = await screen.findByRole("textbox", {
    name: /Sticky note Initial/,
  });
  fireEvent.pointerDown(editor, { pointerType: "touch" });
  fireEvent.contextMenu(editor);
  fireEvent.click(
    screen.getByRole("menuitemradio", { name: "Blue sticky color" }),
  );
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () =>
    FakeWebSocket.instances.at(-1)!.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "sticky.committed",
          sticky: {
            id: "note",
            text: "Remote text",
            x: 10,
            y: 20,
            version: 2,
            color: "yellow",
          },
        }),
      }),
    ),
  );
  expect((editor as HTMLTextAreaElement).value).toBe("Remote text");
  expect(editor.closest("article")?.className).toContain("sticky-blue");
  pending.shift()!(
    new Response(
      JSON.stringify({
        id: "note",
        text: "Initial",
        x: 10,
        y: 20,
        version: 3,
        color: "blue",
      }),
    ),
  );
  await waitFor(() =>
    expect(editor.closest("article")?.className).toContain("sticky-blue"),
  );
  expect((editor as HTMLTextAreaElement).value).toBe("Remote text");

  const move = screen.getByRole("textbox", {
    name: /Sticky note Remote text/,
  });
  fireEvent.keyDown(move, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Move note" }));
  fireEvent.keyDown(move, { key: "ArrowRight" });
  expect(pending).toHaveLength(0);
  fireEvent.keyDown(move, { key: "Enter" });
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () =>
    FakeWebSocket.instances.at(-1)!.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "sticky.committed",
          sticky: {
            id: "note",
            text: "New remote text",
            x: 10,
            y: 20,
            version: 4,
            color: "blue",
          },
        }),
      }),
    ),
  );
  expect(editor.closest("article")?.getAttribute("style")).toContain(
    "translate(20px, 20px)",
  );
  pending.shift()!(
    new Response(
      JSON.stringify({
        id: "note",
        text: "Remote text",
        x: 20,
        y: 20,
        version: 5,
        color: "blue",
      }),
    ),
  );
  await waitFor(() =>
    expect((editor as HTMLTextAreaElement).value).toBe("New remote text"),
  );
  expect(editor.closest("article")?.getAttribute("style")).toContain(
    "translate(20px, 20px)",
  );
});

test("a late save acknowledgement cannot overwrite a newer local draft", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("crypto", { randomUUID: () => "late-ack-op" });
  let resolveSave!: (response: Response) => void;
  const saveResponse = new Promise<Response>((resolve) => {
    resolveSave = resolve;
  });
  let saves = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/session")
        return new Response(JSON.stringify({ boardId: "board", csrf: "csrf" }));
      if (path === "/api/boards/board")
        return new Response(
          JSON.stringify({
            stickies: [
              {
                id: "note",
                text: "Initial",
                x: 10,
                y: 20,
                version: 1,
                color: "yellow",
              },
            ],
          }),
        );
      if (
        path === "/api/boards/board/stickies/note" &&
        init?.method === "PATCH"
      ) {
        saves += 1;
        if (saves === 1) return saveResponse;
        return new Response(
          JSON.stringify({
            id: "note",
            text: "Newer unsaved draft",
            x: 10,
            y: 20,
            version: 3,
            color: "yellow",
          }),
        );
      }
      return new Response("{}", { status: 404 });
    }),
  );
  await app.mount();
  const editor = await screen.findByRole("textbox", {
    name: /Sticky note Initial/,
  });
  fireEvent.change(editor, { target: { value: "First save" } });
  fireEvent.blur(editor);
  fireEvent.change(editor, { target: { value: "Newer unsaved draft" } });
  resolveSave(
    new Response(
      JSON.stringify({
        id: "note",
        text: "First save",
        x: 10,
        y: 20,
        version: 2,
        color: "yellow",
      }),
    ),
  );
  await waitFor(() =>
    expect((editor as HTMLTextAreaElement).value).toBe("Newer unsaved draft"),
  );
  await waitFor(() => expect(saves).toBe(2));
  await screen.findByText("Saved version 3");
});

test("a late colour acknowledgement cannot overwrite a newer local colour", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("innerWidth", 1024);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("crypto", { randomUUID: () => "late-colour-op" });
  let resolveBlue!: (response: Response) => void;
  const blueResponse = new Promise<Response>((resolve) => {
    resolveBlue = resolve;
  });
  let mutations = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/session")
        return new Response(JSON.stringify({ boardId: "board", csrf: "csrf" }));
      if (path === "/api/boards/board")
        return new Response(
          JSON.stringify({
            stickies: [
              {
                id: "note",
                text: "Initial",
                x: 10,
                y: 20,
                version: 1,
                color: "yellow",
              },
            ],
          }),
        );
      if (
        path === "/api/boards/board/stickies/note" &&
        init?.method === "PATCH"
      ) {
        mutations += 1;
        if (mutations === 1) return blueResponse;
        return new Response(
          JSON.stringify({
            id: "note",
            text: "Initial",
            x: 10,
            y: 20,
            version: 3,
            color: "green",
          }),
        );
      }
      return new Response("{}", { status: 404 });
    }),
  );
  await app.mount();
  const editor = await screen.findByRole("textbox", {
    name: /Sticky note Initial/,
  });
  fireEvent.pointerDown(editor);
  fireEvent.contextMenu(editor);
  fireEvent.click(
    screen.getByRole("menuitemradio", { name: "Blue sticky color" }),
  );
  fireEvent.contextMenu(editor);
  fireEvent.click(
    screen.getByRole("menuitemradio", { name: "Green sticky color" }),
  );
  resolveBlue(
    new Response(
      JSON.stringify({
        id: "note",
        text: "Initial",
        x: 10,
        y: 20,
        version: 2,
        color: "blue",
      }),
    ),
  );
  await waitFor(() =>
    expect(editor.closest("article")?.className).toContain("sticky-green"),
  );
});

test("restores invitation inventory and CSRF, then uses canonical IDs for add, send, and revoke", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const requests: Array<{ path: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = String(input);
      requests.push({ path, init });
      if (path === "/api/session")
        return new Response(
          JSON.stringify({
            csrf: "restored-csrf",
            boardId: "board",
            teamId: "team",
            role: "administrator",
            deliveryAvailable: true,
            members: [
              {
                id: "admin",
                email: "admin@example.test",
                role: "administrator",
              },
            ],
            invitations: [
              {
                invitationId: "existing-invitation",
                email: "existing@example.test",
                role: "member",
                lifecycleStatus: "pending",
                deliveryStatus: "unsent",
                invitationUrl:
                  "http://127.0.0.1:4412/invitations/accept#token=existing",
              },
            ],
          }),
        );
      if (path === "/api/boards/board")
        return new Response(
          JSON.stringify({ id: "board", name: "Team board", stickies: [] }),
        );
      if (path === "/api/teams/team/invitations")
        return new Response(
          JSON.stringify({
            invitationId: "new-invitation",
            email: "new@example.test",
            role: "member",
            lifecycleStatus: "pending",
            deliveryStatus: "unsent",
            invitationUrl: "http://127.0.0.1:4412/invitations/accept#token=new",
          }),
          { status: 201 },
        );
      if (path === "/api/invitations/new-invitation/delivery-attempts")
        return new Response(JSON.stringify({ deliveryStatus: "sent" }));
      if (path === "/api/invitations/new-invitation/revoke")
        return new Response(null, { status: 204 });
      return new Response("{}", {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  await app.mount();
  await screen.findByText("existing@example.test");
  fireEvent.click(screen.getByRole("button", { name: "Invite a member" }));
  const composer = screen.getByRole("dialog", { name: "Invite to Team board" });
  expect(composer.tagName).toBe("DIALOG");
  expect(composer).toHaveProperty("open", true);
  const recipientForm = screen.getByRole("form", {
    name: "Add invitation recipient",
  });
  expect(recipientForm).toBe(composer.querySelector("form"));
  fireEvent.change(screen.getByTestId("invite-email"), {
    target: { value: "new@example.test" },
  });
  fireEvent.submit(screen.getByTestId("invite-submit").closest("form")!);
  expect(await screen.findAllByText("new@example.test")).toHaveLength(2);
  expect(requests.some(({ path }) => path.endsWith("delivery-attempts"))).toBe(
    false,
  );
  fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));
  await waitFor(() =>
    expect(
      requests.some(
        ({ path }) =>
          path === "/api/invitations/new-invitation/delivery-attempts",
      ),
    ).toBe(true),
  );
  const send = requests.find(({ path }) => path.endsWith("delivery-attempts"));
  expect(send?.init?.headers).toMatchObject({
    "x-csrf-token": "restored-csrf",
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Revoke new@example.test" }),
  );
  await waitFor(() =>
    expect(
      requests.some(
        ({ path }) => path === "/api/invitations/new-invitation/revoke",
      ),
    ).toBe(true),
  );
});

test("invitation acceptance waits for the board capability before opening a socket", async () => {
  const priorUrl = location.pathname + location.search + location.hash;
  history.replaceState(null, "", "/invitations/accept#token=synthetic-invitation");
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const boardId = "00000000-0000-4000-8000-000000000001";
  let accepted = false;
  let boardRequested = false;
  let releaseBoard!: () => void;
  const boardReply = new Promise<void>((resolve) => { releaseBoard = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => {
    switch (String(request)) {
      case "/api/invitations/accept":
        accepted = true;
        return Response.json({ csrf: "csrf" });
      case "/api/session":
        return accepted ? Response.json({ csrf: "csrf", boardId, teamId: "team", role: "member" })
          : new Response(null, { status: 401 });
      case "/api/boards/" + boardId:
        boardRequested = true;
        await boardReply;
        return Response.json({ id: boardId, legacyTextLease: true, eventCursor: "0",
          stickies: [{ id: "current", text: "Joined board", x: 0, y: 0, color: "yellow", version: 1 }] });
      default:
        return new Response(null, { status: 404 });
    }
  }));
  try {
    await act(async () => {
      await app.mount();
    });
    const before = FakeWebSocket.instances.length;
    await act(async () => fireEvent.submit(screen.getByTestId("accept-submit").closest("form")!));
    expect(boardRequested).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(before);
    expect(screen.queryByTestId("canvas")).toBeNull();
    await act(async () => releaseBoard());
    expect(FakeWebSocket.instances).toHaveLength(before + 1);
    const socket = FakeWebSocket.instances.at(-1)!;
    expect(socket.url).toMatch(/\?recovery=ordered$/);
    await act(async () => socket.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ type: "subscription.ready", eventCursor: "0" }),
    })));
    expect(screen.getByLabelText("Sticky note Joined board")).toHaveProperty("value", "Joined board");
  } finally {
    releaseBoard();
    history.replaceState(null, "", priorUrl);
  }
});

test.each([200, 403])("a late invitation board response (%s) cannot change an independently signed-in board", async (status) => {
  const priorUrl = location.pathname + location.search + location.hash;
  history.replaceState(null, "", "/invitations/accept#token=synthetic-invitation");
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const board = (id: string, text: string) => ({ id, stickies: [
    { id, text, x: 0, y: 0, version: 1, color: "yellow" },
  ] });
  let signedIn: string | undefined;
  let invitationBoardRequested = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => {
    switch (String(request)) {
      case "/api/invitations/accept":
        signedIn = "invited";
        return Response.json({ csrf: "invite-csrf" });
      case "/api/login":
        signedIn = "independent";
        return Response.json({ csrf: "other-csrf", boardId: signedIn });
      case "/api/session":
        return signedIn ? Response.json({ csrf: signedIn, boardId: signedIn, teamId: signedIn, role: "member" })
          : new Response(null, { status: 401 });
      case "/api/boards/invited":
        invitationBoardRequested = true;
        await held;
        return status === 200 ? Response.json(board("invited", "Previous protected board"))
          : new Response(null, { status });
      case "/api/boards/independent":
        return Response.json(board("independent", "Independently authorized board"));
      default:
        return new Response(null, { status: 404 });
    }
  }));
  try {
    await act(async () => {
      await app.mount();
    });
    await act(async () => fireEvent.submit(screen.getByTestId("accept-submit").closest("form")!));
    expect(invitationBoardRequested).toBe(true);
    fireEvent.click(screen.getByTestId("show-login"));
    await act(async () => fireEvent.submit(screen.getByTestId("login-submit").closest("form")!));
    const socket = FakeWebSocket.instances.at(-1)!;
    expect(socket.url).toMatch(/\/independent$/);
    expect(screen.getByLabelText(/^Sticky note Independently authorized/)).toHaveProperty("value", "Independently authorized board");
    await act(async () => release());
    expect(screen.queryByLabelText(/^Sticky note Previous protected/)).toBeNull();
    expect(screen.getByLabelText(/^Sticky note Independently authorized/)).toHaveProperty("value", "Independently authorized board");
    expect(FakeWebSocket.instances.at(-1)).toBe(socket);
  } finally {
    release();
    history.replaceState(null, "", priorUrl);
  }
});

test("an authority close during logout cannot race a second cookie-setting sign-in", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  let boardId = "before-logout";
  let loginPosts = 0;
  let logoutRequested = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => {
    switch (String(request)) {
      case "/api/logout":
        logoutRequested = true;
        await held;
        return new Response(null, { status: 204 });
      case "/api/login":
        loginPosts++;
        boardId = "after-logout";
        return Response.json({ boardId, csrf: "new-csrf" });
      case "/api/session":
        return Response.json({ boardId, csrf: boardId });
      default:
        return Response.json({ stickies: [{ id: boardId, text: boardId, x: 0, y: 0, version: 1 }] });
    }
  }));
  try {
    await act(async () => {
      await app.mount();
    });
    const logoutSocket = FakeWebSocket.instances.at(-1)!;
    await act(async () => fireEvent.click(screen.getByTestId("logout")));
    expect(logoutRequested).toBe(true);
    await act(async () => logoutSocket.onclose?.(new CloseEvent("close", { code: 4401 })));
    expect(screen.queryByTestId("canvas")).toBeNull();
    await act(async () => fireEvent.submit(screen.getByTestId("login-submit").closest("form")!));
    expect(loginPosts).toBe(0);
    await act(async () => release());
    await act(async () => fireEvent.submit(screen.getByTestId("login-submit").closest("form")!));
    expect(loginPosts).toBe(1);
    expect(screen.getByLabelText("Sticky note after-logout")).toHaveProperty("value", "after-logout");
  } finally {
    release();
  }
});

test("a rejected restored-board read offers an explicit read-only retry", async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  let reads = 0;
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET");
    if (String(input) === "/api/session") return Response.json({ boardId: "board", csrf: "csrf" });
    expect(String(input)).toBe("/api/boards/board");
    if (++reads === 1) throw new TypeError("Synthetic fetch rejection");
    return Response.json({ stickies: [{ id: "one", text: "Recovered", x: 0, y: 0, version: 1 }] });
  });
  vi.stubGlobal("fetch", fetch);
  await act(async () => { await app.mount(); });
  expect(reads).toBe(1);
  expect(FakeWebSocket.instances).toHaveLength(0);
  expect(screen.queryByTestId("canvas")).toBeNull();
  const retry = screen.getByRole("button", { name: "Retry workspace load" });
  await act(async () => { fireEvent.click(retry); });
  expect(reads).toBe(2);
  expect(screen.getByRole("textbox", { name: "Sticky note Recovered" })).toBeTruthy();
});

test.each(["current", "denied", "malformed"] as const)("ordered legacy entry fences a held cut (%s)", async (outcome) => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const held: Array<(response: Response) => void> = [];
  const fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET");
    if (String(input) === "/api/session") return Response.json({ boardId: "board", csrf: "csrf" });
    expect(String(input)).toBe("/api/boards/board");
    return new Promise<Response>((resolve) => held.push(resolve));
  });
  vi.stubGlobal("fetch", fetch);
  const cut = (eventCursor: string) => Response.json({ id: "board", legacyTextLease: true, eventCursor,
    stickies: [{ id: "one", text: "Ordered", x: 0, y: 0, color: "yellow", version: 1 }] });
  await act(async () => { await app.mount(); });
  expect(held).toHaveLength(1);
  expect(FakeWebSocket.instances).toHaveLength(0);
  expect(screen.queryByTestId("canvas")).toBeNull();
  await act(async () => held[0]!(cut("0")));
  const socket = FakeWebSocket.instances[0]!;
  const send = (type: string, eventCursor: string) => socket.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type, eventCursor }),
  }));
  const editor = () => screen.getByRole("textbox", { name: "Sticky note Ordered" });
  await act(async () => send("subscription.ready", "1"));
  expect(held).toHaveLength(2);
  expect(screen.queryByRole("textbox", { name: "Sticky note Ordered" })).toBeNull();
  await act(async () => send("board.cut", "2"));
  await act(async () => held[1]!(cut("1")));
  expect(held).toHaveLength(3);
  expect(screen.queryByRole("textbox", { name: "Sticky note Ordered" })).toBeNull();
  const close = vi.spyOn(socket, "close");
  const response = outcome === "current" ? cut("2") : outcome === "denied"
    ? new Response(null, { status: 403 }) : Response.json({ eventCursor: "2" });
  await act(async () => held[2]!(response));
  if (outcome === "current") expect(editor()).toHaveProperty("readOnly", false);
  else {
    expect(screen.queryByRole("textbox", { name: "Sticky note Ordered" })).toBeNull();
    if (outcome === "denied") expect(screen.queryByTestId("canvas")).toBeNull();
    else expect(close).toHaveBeenCalledOnce();
  }
  expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});

test("connected role queries enforce document-wide uniqueness", () => {
  const local = document.createElement("section");
  local.innerHTML = '<button>Commit draft</button><div role="alert">Draft retained</div>';
  document.body.append(local);
  const queries = connectedQueries(local);
  expect(queries.getByRole("button", { name: "Commit draft" })).toBe(local.firstElementChild);
  expect(queries.getByRole("alert")).toBe(local.lastElementChild);
  const outside = document.createElement("section");
  outside.innerHTML = local.innerHTML;
  document.body.append(outside);
  expect(() => queries.getByRole("button", { name: "Commit draft" })).toThrow(/multiple elements/i);
  expect(() => queries.getByRole("alert")).toThrow(/multiple elements/i);
  const readCommit = () => withRoleStyleSnapshot(() => queries.getByRole("button", { name: "Commit draft" }));
  const computeStyle = window.getComputedStyle;
  expect(readCommit).toThrow(/multiple elements/i);
  expect(window.getComputedStyle).toBe(computeStyle);
  outside.style.display = "none";
  expect(readCommit()).toBe(local.firstElementChild);
  outside.style.display = "";
  expect(readCommit).toThrow(/multiple elements/i);
  outside.remove();
  local.remove();
});
