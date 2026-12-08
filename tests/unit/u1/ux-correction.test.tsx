// @vitest-environment jsdom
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
import { readFileSync } from "node:fs";

const app = appEntryFixture();

class Socket {
  static latest: Socket;
  protocol = "teams-v1-dual-proof";
  onopen?: () => void;
  send = vi.fn();
  onmessage?: (event: MessageEvent) => void;
  onclose?: (event: CloseEvent) => void;
  constructor() {
    Socket.latest = this;
  }
  close() {}
}
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
  }
}
afterEach(async () => {
  app.unmount();
  cleanup();
  await new Promise<void>((r) => setImmediate(r));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
async function mountBoard(width = 1280, height = width === 844 ? 390 : 900, recipients = 0, leasedLegacy = false, patch?: (request: RequestInit) => Response | Promise<Response>, workspace?: () => Response | Promise<Response> | undefined, leaseRequest?: (url: string) => Response | Promise<Response> | undefined,
  joinInitial = false, create?: (request: RequestInit) => Response | Promise<Response>) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  vi.stubGlobal("WebSocket", Socket);
  document.body.innerHTML = '<div id="root"></div>';
  const mutations: Record<string, unknown>[] = [];
  let invitationsAdded = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/session")
        return Response.json({
          boardId: "board",
          teamId: "team",
          csrf: "csrf",
          role: "administrator",
          invitations: Array.from({ length: recipients }, (_, index) => ({
            invitationId: `invitation-${index}`,
            email: `reserved-${index}@example.invalid`,
            role: "member",
            lifecycle: "pending",
            invitationUrl: `http://localhost/invitations/accept#token=${index}`,
          })),
        });
      const leaseResponse = leaseRequest?.(url);
      if (leaseResponse) return leaseResponse;
      if (create && init?.method === "POST" && url === "/api/boards/board/stickies") {
        mutations.push(JSON.parse(String(init.body)));
        return create(init);
      }
      if (init?.method === "PATCH") {
        const value = JSON.parse(String(init.body));
        mutations.push(value);
        if (patch) return patch(init);
        return Response.json({ ...value, id: "one", version: 2 });
      }
      if (url === "/api/teams/team/invitations" && init?.method === "POST") {
        invitationsAdded += 1;
        const value = JSON.parse(String(init.body));
        return Response.json({
          invitationId: `invitation-${invitationsAdded}`,
          email: value.email,
          role: value.role,
          lifecycle: "pending",
          invitationUrl: `http://localhost/invitations/accept#token=${invitationsAdded}`,
        });
      }
      const recovered = url === "/api/boards/board" ? workspace?.() : undefined;
      if (recovered) return recovered;
      return Response.json({
        legacyTextLease: leasedLegacy,
        stickies: [
          {
            id: "one",
            text: "First note",
            x: 40,
            y: 50,
            color: "yellow",
            version: 1,
          },
          {
            id: "two",
            text: "Other note",
            x: 300,
            y: 50,
            color: "pink",
            version: 1,
          },
        ],
      });
    }),
  );
  const oldSocket = Socket.latest;
  await app.mount();
  if (joinInitial) {
    await waitFor(() => expect(Socket.latest).not.toBe(oldSocket));
    act(() => Socket.latest.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "subscription.ready", eventCursor: "0",
    }) })));
  }
  return mutations;
}
async function board(...args: Parameters<typeof mountBoard>) {
  const mutations = await mountBoard(...args);
  await screen.findByLabelText("Sticky note First note");
  return mutations;
}
describe("initial desktop board", () => {
  beforeEach(async () => { await mountBoard(); });

  test("desktop invitation drawer is nonmodal and does not contain keyboard focus", async () => {
    await screen.findByLabelText("Sticky note First note");
    fireEvent.click(screen.getByRole("button", { name: "Invite a member" }));
    const panel = screen.getByRole("dialog", { name: "Invite to Team board" });
    expect(panel.getAttribute("aria-modal")).toBe("false");
    expect(
      document
        .querySelector(".board-shell")
        ?.classList.contains("has-invitation-drawer"),
    ).toBe(true);
    const close = within(panel).getByRole("button", { name: "Back to board" });
    close.focus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Invite a member" }),
      ),
    );
  });
});

test("a stale close restoration cannot steal focus from a reopened menu", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  await board();
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.contextMenu(text, { clientX: 50, clientY: 60 });
  fireEvent.click(
    screen.getByRole("menuitemradio", { name: "Blue sticky color" }),
  );
  const invoker = screen.getByRole("textbox", {
    name: "Sticky note First note",
  });
  fireEvent.keyDown(invoker, { key: "F10", shiftKey: true });
  const edit = screen.getByRole("menuitem", { name: "Edit note" });
  const move = screen.getByRole("menuitem", { name: "Move note" });
  expect(document.activeElement).toBe(edit);
  act(() => {
    for (const callback of frames.splice(0)) callback(0);
  });
  expect(document.activeElement).toBe(edit);
  fireEvent.keyDown(edit, { key: "ArrowDown" });
  expect(document.activeElement).toBe(move);
});
test.each([390, 844])(
  "phone invitation screen contains focus and makes the board inert (%i)",
  async (width) => {
    await board(width);
    fireEvent.click(screen.getByRole("button", { name: "Invite a member" }));
    const panel = screen.getByRole("dialog", { name: "Invite to Team board" });
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(screen.getByTestId("canvas").hasAttribute("inert")).toBe(true);
    const close = within(panel).getByRole("button", { name: "Back to board" });
    close.focus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(
      within(panel).getByRole("button", {
        name: "Manage members and invitations",
      }),
    );
  },
);
test("short phone composer scrolls its populated body while header and footer stay pinned", async () => {
  vi.stubGlobal("visualViewport", {
    height: 315,
    width: 320,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  await board(320, 900);
  fireEvent.click(screen.getByRole("button", { name: "Invite a member" }));
  const panel = screen.getByRole("dialog", { name: "Invite to Team board" });
  const form = within(panel).getByRole("form", {
    name: "Add invitation recipient",
  });
  const body = form.querySelector<HTMLElement>(".composer-scroll")!;
  const header = form.querySelector<HTMLElement>(".composer-header")!;
  const footer = form.querySelector<HTMLElement>(".composer-footer")!;
  expect(panel.classList.contains("is-short-viewport")).toBe(true);
  for (let index = 0; index < 8; index += 1) {
    fireEvent.change(screen.getByTestId("invite-email"), {
      target: { value: `reserved-${index}@example.invalid` },
    });
    await act(async () => { fireEvent.submit(form); });
    await within(body).findAllByText(`reserved-${index}@example.invalid`);
  }
  expect(body.previousElementSibling).toBe(header);
  expect(body.nextElementSibling).toBe(footer);
  expect(body.querySelectorAll(".composer-recipient")).toHaveLength(8);
  expect(within(body).getAllByRole("button", { name: "Copy" })).toHaveLength(8);
  const css = readFileSync("src/web/style.css", "utf8");
  expect(css).toMatch(/\.composer-recipients\s*\{[^}]*flex:\s*1 1 auto;[^}]*overflow:\s*auto;/s);
  expect(css).toMatch(/\.is-short-viewport \.composer-scroll\s*\{[^}]*overflow-y:\s*auto;/s);
  expect(css).toMatch(/\.is-short-viewport \.composer-recipients\s*\{[^}]*flex:\s*none;[^}]*overflow:\s*visible;/s);
  expect(css).toMatch(
    /\.invitation-composer-form\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\) auto;/s,
  );
  expect(css).toMatch(
    /\.is-short-viewport \.composer-footer \.composer-transport-hint,[\s\S]*?\.is-short-viewport \.composer-footer \.composer-enter-hint,[\s\S]*?\.is-short-viewport \.composer-footer \.composer-management-access\s*\{[^}]*display:\s*none;/s,
  );
});
test("normal phone height keeps the recipient list as the isolated scroller", async () => {
  let resize: (() => void) | undefined;
  const viewport = {
    height: 900,
    width: 320,
    offsetTop: 0,
    offsetLeft: 0,
    addEventListener: vi.fn((type: string, callback: () => void) => {
      if (type === "resize") resize = callback;
    }),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("visualViewport", viewport);
  await board(320, 900);
  fireEvent.click(screen.getByRole("button", { name: "Invite a member" }));
  const panel = screen.getByRole("dialog", { name: "Invite to Team board" });
  expect(panel.classList.contains("is-short-viewport")).toBe(false);
  viewport.height = 315;
  act(() => resize?.());
  expect(panel.classList.contains("is-short-viewport")).toBe(true);
  viewport.height = 900;
  act(() => resize?.());
  expect(panel.classList.contains("is-short-viewport")).toBe(false);
});
function touchNoteTap(note: HTMLElement) {
  for (const type of ["pointerdown", "pointerup"]) {
    fireEvent(note, Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: 60, clientY: 70 }),
      { pointerType: "touch", pointerId: 4, isPrimary: true }));
  }
}

function openLegacyMobileEditor(note: HTMLElement) {
  fireEvent.keyDown(note, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit note" }));
}

test("phone native focus waits for tap resolution and a drag never opens the editor", async () => {
  await board(320, 900);
  const text = screen.getByLabelText("Sticky note First note");
  const canvas = screen.getByTestId("canvas");
  fireEvent.pointerDown(text, { button: 0, pointerId: 4, clientX: 60, clientY: 70 });
  text.focus();
  expect(screen.queryByRole("dialog", { name: "Mobile sticky editor" })).toBeNull();
  fireEvent.pointerMove(canvas, { pointerId: 4, clientX: 90, clientY: 100 });
  fireEvent.pointerUp(canvas, { pointerId: 4 });
  fireEvent.click(text);
  expect(screen.queryByRole("dialog", { name: "Mobile sticky editor" })).toBeNull();
  touchNoteTap(text);
  expect(screen.queryByRole("dialog", { name: "Mobile sticky editor" })).toBeNull();
  touchNoteTap(text);
  expect(
    screen.getByRole("dialog", { name: "Mobile sticky editor" }),
  ).toBeTruthy();
});
test("press move on note text waits for threshold, commits on release and suppresses editing", async () => {
  const mutations = await board();
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.pointerDown(text, { button: 0, clientX: 60, clientY: 70 });
  text.focus();
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 62,
    clientY: 71,
  });
  expect(text.closest("article")?.style.transform).toBe(
    "translate(40px, 50px)",
  );
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 90,
    clientY: 100,
  });
  expect(text.closest("article")?.style.transform).toBe(
    "translate(70px, 80px)",
  );
  expect(mutations).toHaveLength(0);
  fireEvent.pointerUp(screen.getByTestId("canvas"));
  fireEvent.click(text);
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({
    x: 70,
    y: 80,
    operationKind: "position",
  });
  expect(document.activeElement).not.toBe(text);
  fireEvent.pointerDown(text, { button: 0, clientX: 90, clientY: 100 });
  text.focus();
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 100,
    clientY: 100,
  });
  fireEvent.pointerUp(screen.getByTestId("canvas"));
  await waitFor(() => expect(mutations).toHaveLength(2));
  expect(mutations[1]).toMatchObject({
    x: 80,
    y: 80,
    operationKind: "position",
  });
});
test("four CSS pixels starts a drag", async () => {
  const mutations = await board();
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.pointerDown(text, {
    button: 0,
    pointerId: 7,
    clientX: 60,
    clientY: 70,
  });
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    pointerId: 7,
    clientX: 64,
    clientY: 70,
  });
  fireEvent.pointerUp(screen.getByTestId("canvas"), { pointerId: 7 });
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({ x: 44, y: 50 });
});

test("unrelated pointers cannot move or finish the active gesture", async () => {
  const mutations = await board();
  const canvas = screen.getByTestId("canvas");
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.pointerDown(text, {
    button: 0,
    pointerId: 11,
    clientX: 60,
    clientY: 70,
  });
  fireEvent.pointerMove(canvas, {
    pointerId: 12,
    clientX: 100,
    clientY: 110,
  });
  fireEvent.pointerUp(canvas, { pointerId: 12 });
  expect(text.closest("article")?.style.transform).toBe(
    "translate(40px, 50px)",
  );
  fireEvent.pointerMove(canvas, {
    pointerId: 11,
    clientX: 90,
    clientY: 100,
  });
  fireEvent.pointerUp(canvas, { pointerId: 11 });
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({ x: 70, y: 80 });
});
test("pointer cancellation restores position without committing", async () => {
  const mutations = await board();
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.pointerDown(text, { button: 0, clientX: 60, clientY: 70 });
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 90,
    clientY: 100,
  });
  fireEvent.pointerCancel(screen.getByTestId("canvas"));
  expect(text.closest("article")?.style.transform).toBe(
    "translate(40px, 50px)",
  );
  expect(mutations).toHaveLength(0);
});
test("right click and keyboard context share exact note menu, keyboard movement and durable colour", async () => {
  const mutations = await board();
  const text = screen.getByLabelText("Sticky note First note");
  const context = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    clientX: 50,
    clientY: 60,
  });
  act(() => {
    text.dispatchEvent(context);
  });
  expect(context.defaultPrevented).toBe(true);
  expect(screen.queryByRole("button", { name: /Sticky actions/ })).toBeNull();
  const menu = screen.getByRole("menu", { name: "Sticky actions" });
  expect(menu.closest(".canvas-world")).toBeNull();
  expect(menu.closest("main")).not.toBeNull();
  expect(
    screen.queryByRole("button", { name: "Choose sticky color" }),
  ).toBeNull();
  fireEvent.click(
    within(menu).getByRole("menuitemradio", { name: "Blue sticky color" }),
  );
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({ color: "blue", operationKind: "color" });
  const invoker = screen.getByRole("textbox", {
    name: "Sticky note First note",
  });
  fireEvent.keyDown(invoker, { key: "F10", shiftKey: true });
  const edit = screen.getByRole("menuitem", { name: "Edit note" });
  await waitFor(() => expect(document.activeElement).toBe(edit));
  fireEvent.keyDown(edit, { key: "ArrowDown" });
  const move = screen.getByRole("menuitem", { name: "Move note" });
  expect(document.activeElement).toBe(move);
  fireEvent.click(move);
  fireEvent.keyDown(invoker, { key: "ArrowRight" });
  fireEvent.keyDown(invoker, { key: "Enter" });
  await waitFor(() => expect(mutations).toHaveLength(2));
  expect(mutations[1]).toMatchObject({ x: 50, operationKind: "position" });
  fireEvent.keyDown(invoker, { key: "F10", shiftKey: true });
  expect(screen.getByRole("menu")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(invoker));
});

test.each(["Enter", " "])(
  "keyboard Move commits once only when placed with %s",
  async (placeKey) => {
    const mutations = await board();
    const invoker = screen.getByRole("textbox", {
      name: "Sticky note First note",
    });
    fireEvent.keyDown(invoker, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitem", { name: "Move note" }));
    fireEvent.keyDown(invoker, { key: "ArrowRight" });
    fireEvent.keyDown(invoker, { key: "ArrowDown", shiftKey: true });
    expect(mutations).toHaveLength(0);
    fireEvent.keyDown(invoker, { key: placeKey, code: placeKey === " " ? "Space" : "Enter" });
    await waitFor(() => expect(mutations).toHaveLength(1));
    expect(mutations[0]).toMatchObject({ x: 50, y: 51, operationKind: "position" });
    expect(screen.queryByRole("menu")).toBeNull();
  },
);
test("Move note enters provisional keyboard move without stealing typed text", async () => {
  const mutations = await board();
  const invoker = screen.getByRole("textbox", { name: "Sticky note First note" });
  invoker.focus();
  fireEvent.keyDown(invoker, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Move note" }));
  fireEvent.keyDown(invoker, { key: "ArrowRight" });
  expect(screen.getByLabelText("Sticky note First note").closest("article")?.style.transform).toBe("translate(50px, 50px)");
  expect(mutations).toHaveLength(0);
  fireEvent.keyDown(invoker, { key: "Escape" });
  const textarea = screen.getByLabelText("Sticky note First note");
  fireEvent.keyDown(textarea, { key: "m" });
  fireEvent.keyDown(textarea, { key: "ArrowRight" });
  expect(textarea.closest("article")?.style.transform).toBe("translate(40px, 50px)");
  expect(mutations).toHaveLength(0);
});

test("keyboard Move Escape restores its origin without persistence", async () => {
  const mutations = await board();
  const invoker = screen.getByRole("textbox", {
    name: "Sticky note First note",
  });
  fireEvent.keyDown(invoker, { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitem", { name: "Move note" }));
  fireEvent.keyDown(invoker, { key: "ArrowRight" });
  expect(
    screen.getByLabelText("Sticky note First note").closest("article")?.style
      .transform,
  ).toBe("translate(50px, 50px)");
  fireEvent.keyDown(invoker, { key: "Escape" });
  expect(
    screen.getByLabelText("Sticky note First note").closest("article")?.style
      .transform,
  ).toBe("translate(40px, 50px)");
  expect(mutations).toHaveLength(0);
});

test("Context Menu and Shift+F10 restore the exact textarea invoker on Escape", async () => {
  await board();
  const invoker = screen.getByRole("textbox", {
    name: "Sticky note First note",
  });
  invoker.focus();
  fireEvent.keyDown(invoker, { key: "ContextMenu" });
  expect(screen.getByRole("menu")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(invoker));

  const text = screen.getByLabelText("Sticky note First note");
  text.focus();
  fireEvent.keyDown(text, { key: "F10", shiftKey: true });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(text));
});

test("remote text during a drag cannot reset its local position intent", async () => {
  const mutations = await board();
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.pointerDown(text, { button: 0, clientX: 60, clientY: 70 });
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 90,
    clientY: 100,
  });
  act(() =>
    Socket.latest.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "sticky.committed",
          sticky: {
            id: "one",
            text: "Remote text",
            x: 40,
            y: 50,
            color: "yellow",
            version: 2,
          },
        }),
      }),
    ),
  );
  expect(text.closest("article")?.style.transform).toBe(
    "translate(70px, 80px)",
  );
  expect((text as HTMLTextAreaElement).value).toBe("Remote text");
  fireEvent.pointerUp(screen.getByTestId("canvas"));
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({
    x: 70,
    y: 80,
    text: "Remote text",
    operationKind: "position",
  });
  await waitFor(() =>
    expect(text.closest("article")?.style.transform).toBe(
      "translate(70px, 80px)",
    ),
  );
});

test("dirty text survives remote text while a simultaneous drag is cancelled", async () => {
  const mutations = await board();
  const text = screen.getByLabelText(
    "Sticky note First note",
  ) as HTMLTextAreaElement;
  text.focus();
  fireEvent.change(text, { target: { value: "Local dirty draft" } });
  fireEvent.blur(text);
  fireEvent.pointerDown(text, { button: 0, clientX: 60, clientY: 70 });
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 90,
    clientY: 100,
  });
  act(() =>
    Socket.latest.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "sticky.committed",
          sticky: {
            id: "one",
            text: "Remote competing text",
            x: 40,
            y: 50,
            color: "yellow",
            version: 2,
          },
        }),
      }),
    ),
  );
  fireEvent.pointerCancel(screen.getByTestId("canvas"));
  expect(text.value).toBe("Local dirty draft");
  expect(text.closest("article")?.style.transform).toBe(
    "translate(40px, 50px)",
  );
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({
    text: "Local dirty draft",
    operationKind: "text",
  });
});
test("a position conflict retains local position and truthful failure status", async () => {
  await board();
  const text = screen.getByLabelText("Sticky note First note");
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", originalFetch); // App intentionally captures fetch on mount.
  vi.mocked(originalFetch).mockImplementation(async () =>
    Response.json(
      {
        code: "version_conflict",
        canonical: {
          id: "one",
          text: "Remote text",
          x: 40,
          y: 50,
          version: 2,
          color: "yellow",
        },
      },
      { status: 409 },
    ),
  );
  fireEvent.pointerDown(text, { button: 0, clientX: 60, clientY: 70 });
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 90,
    clientY: 100,
  });
  fireEvent.pointerUp(screen.getByTestId("canvas"));
  await screen.findByText("Conflict: your draft is preserved.");
  expect(text.closest("article")?.style.transform).toBe(
    "translate(70px, 80px)",
  );
  expect(screen.queryByText(/Saved version/)).toBeNull();
});

test("secondary press on a phone note cannot focus it before the context menu", async () => {
  await board(390);
  const text = screen.getByLabelText("Sticky note First note");
  expect(
    fireEvent.pointerDown(text, { button: 2, clientX: 60, clientY: 70 }),
  ).toBe(false);
  expect(
    screen.queryByRole("dialog", { name: "Mobile sticky editor" }),
  ).toBeNull();
  fireEvent.contextMenu(text);
  expect(screen.getByRole("menu", { name: "Sticky actions" })).toBeTruthy();
});

test("zoomed drag quantizes its position to the durable quarter-unit protocol", async () => {
  const mutations = await board();
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  const text = screen.getByLabelText("Sticky note First note");
  fireEvent.pointerDown(text, { button: 0, clientX: 60, clientY: 70 });
  fireEvent.pointerMove(screen.getByTestId("canvas"), {
    clientX: 90,
    clientY: 100,
  });
  fireEvent.pointerUp(screen.getByTestId("canvas"));
  await waitFor(() => expect(mutations).toHaveLength(1));
  expect(mutations[0]).toMatchObject({
    x: 67.25,
    y: 77.25,
    operationKind: "position",
  });
});

test("selected notes use action blue while keyboard focus keeps focus blue", () => {
  const css = readFileSync("src/web/style.css", "utf8");
  expect(css).toMatch(
    /\.sticky-frame\[aria-current="true"\]\s*\{[^}]*outline:\s*2px solid var\(--brand-action\);/s,
  );
  expect(css).toMatch(
    /button:focus-visible,[\s\S]*?textarea:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\);/s,
  );
});

test("leased legacy mobile draft never adopts a newer incarnation after an unseen delete", async () => {
  const mutations = await board(320, 900, 0, true);
  openLegacyMobileEditor(screen.getByLabelText("Sticky note First note"));
  const draft = screen.getByRole("textbox", { name: "Edit sticky note" });
  fireEvent.change(draft, { target: { value: "Private pre-delete draft" } });
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "sticky.committed",
      sticky: { id: "one", text: "First note", x: 40, y: 50, color: "yellow", version: 3 } }),
  })));
  expect(draft).toHaveProperty("readOnly", true);
  expect(draft).toHaveProperty("value", "Private pre-delete draft");
  expect(screen.getByRole("button", { name: "Commit mobile draft" })).toHaveProperty("disabled", true);
  expect(mutations).toHaveLength(0);
});

test("leased legacy desktop retains a private draft without rebinding it to a newer authoritative version", async () => {
  const mutations = await board(1280, 900, 0, true);
  const editor = screen.getByLabelText("Sticky note First note");
  fireEvent.change(editor, { target: { value: "Private desktop draft" } });
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "sticky.committed",
      sticky: { id: "one", text: "First note", x: 40, y: 50, color: "yellow", version: 3 } }),
  })));
  const preserved = screen.getByRole("textbox", { name: "Removed sticky draft" });
  expect(preserved).toHaveProperty("readOnly", true);
  expect(preserved).toHaveProperty("value", "Private desktop draft");
  fireEvent.blur(screen.getByLabelText("Sticky note First note"));
  expect(mutations).toHaveLength(0);
  expect(screen.queryByTestId("save-sticky")).toBeNull();
});

test("policy revocation removes the protected legacy board and its open mobile draft", async () => {
  await board(320, 900, 0, true);
  openLegacyMobileEditor(screen.getByLabelText("Sticky note First note"));
  const draft = screen.getByRole("textbox", { name: "Edit sticky note" });
  fireEvent.change(draft, { target: { value: "First note with a private suffix" } });
  act(() => Socket.latest.onclose?.(new CloseEvent("close", { code: 4403 })));
  expect(screen.queryByTestId("canvas")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Edit sticky note" })).toBeNull();
  expect(screen.getByTestId("login-submit")).toBeTruthy();
});

test.each([[401, "authentication_required"], [404, "board_not_found"]] as const)(
  "legacy HTTP %s closes the current scope and cancels the other in-flight sticky",
  async (status, code) => {
    const outstanding: Array<{ signal: AbortSignal | null | undefined; finish: (response: Response) => void }> = [];
    await board(1280, 900, 0, false, (request) => new Promise((finish) => {
      outstanding.push({ signal: request.signal, finish });
    }));
    const first = screen.getByLabelText("Sticky note First note");
    const second = screen.getByLabelText("Sticky note Other note");
    fireEvent.change(first, { target: { value: "First note private suffix" } });
    fireEvent.blur(first);
    fireEvent.change(second, { target: { value: "Other note private suffix" } });
    fireEvent.blur(second);
    await waitFor(() => expect(outstanding).toHaveLength(2));
    await act(async () => {
      outstanding[0]!.finish(Response.json({ code }, { status }));
    });
    expect(screen.queryByTestId("canvas")).toBeNull();
    expect(screen.getByTestId("login-submit")).toBeTruthy();
    expect(outstanding[1]!.signal?.aborted).toBe(true);
    await act(async () => {
      outstanding[1]!.finish(Response.json({ text: "Other note late result", id: "two", version: 2 }));
    });
    expect(screen.queryByTestId("canvas")).toBeNull();
    expect(screen.queryByText(/late result/)).toBeNull();
  },
);

test("reconnect quarantines a missed legacy deletion until a fenced cut can be established", async () => {
  let disconnected = false;
  const read = vi.fn(() => disconnected ? Response.json({ legacyTextLease: true, stickies: [] }) : undefined);
  await board(320, 900, 0, true, undefined, read);
  openLegacyMobileEditor(screen.getByLabelText("Sticky note First note"));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit sticky note" }),
    { target: { value: "First note private continuation" } });
  const old = Socket.latest;
  read.mockClear();
  disconnected = true;
  act(() => old.onclose?.(new CloseEvent("close", { code: 1013 })));
  await waitFor(() => expect(Socket.latest).not.toBe(old), { timeout: 2500 });
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "subscription.ready" }) })));
  expect(read).not.toHaveBeenCalled();
  expect(screen.getByText(/Editing paused until this legacy board/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Commit mobile draft" })).toHaveProperty("disabled", true);
  expect(screen.queryByLabelText("Sticky note First note")).toBeNull();
  const draft = screen.queryByRole("textbox", { name: "Edit sticky note" }) ??
    screen.getByRole("textbox", { name: "Removed sticky draft" });
  expect(draft).toHaveProperty("value", "First note private continuation");
  expect(draft).toHaveProperty("readOnly", true);
});

test("a missed delete and restore leave both unresolved legacy operation requests quarantined", async () => {
  const held: Array<{ signal: AbortSignal | null | undefined; finish: (response: Response) => void }> = [];
  const sent = await board(1280, 900, 0, true, (request) => new Promise((finish) => {
    held.push({ signal: request.signal, finish });
  }));
  for (const title of ["First note", "Other note"]) {
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note " + title }), { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Blue sticky color" }));
  }
  await waitFor(() => expect(held).toHaveLength(2));
  const [firstId, secondId] = sent.map(({ operationId }) => operationId);
  expect(typeof firstId).toBe("string");
  expect(typeof secondId).toBe("string");
  expect(firstId).not.toBe(secondId);

  const old = Socket.latest;
  act(() => old.onclose?.(new CloseEvent("close", { code: 1013 })));
  await waitFor(() => expect(Socket.latest).not.toBe(old), { timeout: 2500 });
  const current = Socket.latest;
  const frame = (payload: unknown) => current.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) }));
  await act(async () => {
    frame({ type: "subscription.ready" });
    frame({ type: "sticky.deleted", id: "one", version: 2 });
    frame({ type: "sticky.committed", sticky: { id: "one", version: 3, text: "Peer restoration", color: "yellow", x: 40, y: 50 } });
    held[0]!.finish(Response.json({ ...sent[0], id: "one", version: 2 }));
    fireEvent(window, new Event("online"));
  });
  expect(screen.queryByLabelText(/Sticky note/)).toBeNull();
  expect(sent.map(({ operationId }) => operationId)).toEqual([firstId, secondId]);
  expect(screen.queryByText(/Saved version/)).toBeNull();

  act(() => current.onclose?.(new CloseEvent("close", { code: 4401 })));
  await act(async () => held[1]!.finish(Response.json({ ...sent[1], id: "two", version: 2 })));
  expect(held.every(({ signal }) => signal?.aborted)).toBe(true);
  expect(screen.queryByTestId("canvas")).toBeNull();
  expect(screen.queryByText(/Saved version/)).toBeNull();
});

test("successful legacy logout clears private mobile text before the same board is opened again", async () => {
  await board(320, 900, 0, true);
  openLegacyMobileEditor(screen.getByLabelText("Sticky note First note"));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit sticky note" }),
    { target: { value: "First note private prior-session suffix" } });
  fireEvent.click(screen.getByTestId("logout"));
  const signin = await screen.findByTestId("login-submit");
  fireEvent.submit(signin.closest("form")!);
  await screen.findByLabelText("Sticky note First note");
  expect(screen.queryByRole("textbox", { name: "Edit sticky note" })).toBeNull();
  expect(screen.queryByDisplayValue("First note private prior-session suffix")).toBeNull();
});

test("a lease arriving after legacy cut loss cannot dispatch the queued text", async () => {
  const target = "00000000-0000-4000-8000-000000000001";
  // The mock baseline note uses a compact ID; substitute a real UUID only for this lease case.
  let finish: ((response: Response) => void) | undefined;
  const sent = await board(320, 900, 0, true, undefined,
    () => Response.json({ legacyTextLease: true, stickies: [
      { id: target, text: "First note", x: 40, y: 50, color: "yellow", version: 1 },
    ] }), (url) => {
      if (url.endsWith("/tabs")) return Response.json({ tabId: target, proof: "continuity" });
      if (url.endsWith("/leases")) return finish ? new Response(null, { status: 204 }) :
        new Promise<Response>((resolve) => { finish = resolve; });
    });
  const legacy = Socket.latest;
  openLegacyMobileEditor(screen.getByLabelText("Sticky note First note"));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit sticky note" }),
    { target: { value: "First note private late lease suffix" } });
  fireEvent.click(screen.getByRole("button", { name: "Commit mobile draft" }));
  await waitFor(() => expect(Socket.latest).not.toBe(legacy));
  const leaseSocket = Socket.latest;
  act(() => {
    leaseSocket.onopen?.();
    leaseSocket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({
      type: "subscription.ready", connectionId: "lease-channel", writerEpoch: "1",
      commandProof: "fresh-command", eventCursor: "0",
    }) }));
  });
  await waitFor(() => expect(finish).toBeDefined());
  act(() => legacy.onclose?.(new CloseEvent("close", { code: 1013 })));
  await act(async () => finish!(Response.json({ objectId: target, proof: {
    leaseId: target, connectionId: "lease-channel", writerEpoch: "1", token: "fixture-lease",
  } })));
  expect(sent, "U2_RED_LATE_LEGACY_LEASE_DISPATCH").toHaveLength(0);
});

test("joins a higher admitted legacy cut before showing the restored sticky or its private draft", async () => {
  const original = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const snapshot = (cursor: string, stickies: object[]) => Response.json({
    id: "board", eventCursor: cursor, legacyTextLease: true, stickies,
  });
  let stage = "initial";
  let finish!: (value: Response) => void;
  const sent = await board(320, 900, 0, true, undefined, () => {
    if (stage === "initial") return snapshot("0", [original]);
    if (stage === "hold") {
      stage = "new";
      return new Promise<Response>((resolve) => { finish = resolve; });
    }
    return snapshot("2", [{ ...original, text: "Restored by peer", version: 3 }]);
  }, undefined, true);
  openLegacyMobileEditor(screen.getByLabelText("Sticky note First note"));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit sticky note" }), {
    target: { value: "First note private before missed deletion" },
  });
  const prior = Socket.latest;
  act(() => prior.onclose?.(new CloseEvent("close", { code: 1013 })));
  expect(screen.queryByRole("textbox", { name: "Edit sticky note" })).toBeNull();
  await waitFor(() => expect(Socket.latest).not.toBe(prior), { timeout: 2500 });
  stage = "hold";
  const frame = (type: string, cursor: string) => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type, eventCursor: cursor }),
  }));
  act(() => frame("subscription.ready", "1"));
  await waitFor(() => expect(finish).toBeDefined());
  act(() => frame("board.cut", "2"));
  expect(screen.queryByLabelText("Sticky note First note")).toBeNull();
  await act(async () => finish(snapshot("1", [])));
  const restored = await screen.findByLabelText("Sticky note Restored by peer");
  expect(restored).toHaveProperty("value", "Restored by peer");
  const draft = screen.getByRole("textbox", { name: "Edit sticky note" });
  expect(draft).toHaveProperty("readOnly", true);
  expect(draft).toHaveProperty("value", "First note private before missed deletion");
  fireEvent.click(screen.getByRole("button", { name: "Discard mobile draft" }));
  expect(screen.queryByRole("textbox", { name: "Edit sticky note" })).toBeNull();
  expect(sent).toHaveLength(0);
});

test("an unresolved ordered legacy save requires non-mutating status before an explicit exact retry", async () => {
  const note = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  let first: Record<string, unknown> | undefined;
  let checks = 0;
  const sent = await board(1280, 900, 0, true, (init) => {
    const operation = JSON.parse(String(init.body));
    if (!first) {
      first = operation;
      return new Response(null, { status: 503 });
    }
    return Response.json({ ...note, color: operation.color, version: 2 });
  }, () => Response.json({ id: "board", legacyTextLease: true, eventCursor: "0", stickies: [note] }),
  (url) => {
    if (!url.endsWith("/operation-status")) return;
    checks++;
    return Response.json({ state: "not-recorded", operationId: first?.operationId, eventCursor: "0" });
  }, true);
  const colour = async (name: string) => {
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note First note" }), { key: "F10", shiftKey: true });
    const choice = screen.getByRole("menuitemradio", { name: name + " sticky color" });
    await act(async () => { fireEvent.click(choice); });
  };
  await colour("Blue");
  await screen.findByText("Save outcome is uncertain. Your draft is preserved for retry.");
  await colour("Pink");
  expect(sent, "U2_RED_LEGACY_REPLAY_WITHOUT_STATUS").toHaveLength(1);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check pending saves" })); });
  const retry = await screen.findByRole("button", { name: "Retry original color save" });
  expect(checks).toBe(1);
  await act(async () => { fireEvent.click(retry); });
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toEqual(sent[0]);
});

test.each(["deleted", "restored"] as const)("a late legacy acknowledgement cannot replace the joined %s cut when status is unavailable", async (kind) => {
  const original = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const peer = { ...original, id: "two", text: "Independent note in current cut" };
  const restored = { ...original, text: "Restored peer text", version: 4 };
  let newer = false;
  let finish!: (response: Response) => void;
  let statusChecks = 0;
  const sent = await board(1280, 900, 0, true, () => new Promise((resolve) => { finish = resolve; }),
    () => Response.json({ id: "board", eventCursor: newer ? "4" : "0", legacyTextLease: true,
      stickies: newer ? [peer, ...(kind === "restored" ? [restored] : [])] : [original] }),
    (url) => {
      if (!url.endsWith("/operation-status")) return;
      statusChecks++;
      return Response.json({ code: "writer_ownership_lost" }, { status: 503 });
    }, true);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note First note" }), { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Blue sticky color" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  const originalOperationId = sent[0]?.operationId;
  const retiring = Socket.latest;
  act(() => retiring.onclose?.(new CloseEvent("close", { code: 1013 })));
  await waitFor(() => expect(Socket.latest).not.toBe(retiring), { timeout: 2500 });
  newer = true;
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "subscription.ready", eventCursor: "4" }),
  })));
  await screen.findByLabelText("Sticky note " + peer.text.slice(0, 30));
  expect(statusChecks).toBe(1);
  await act(async () => finish(Response.json({ ...original, version: 2, color: "blue" })));
  expect(screen.queryByLabelText("Sticky note First note"), "U2_RED_LEGACY_LATE_ACK_OVER_JOINED_CUT").toBeNull();
  if (kind === "restored") expect(screen.getByLabelText("Sticky note Restored peer text")).toHaveProperty("value", restored.text);
  expect(screen.queryByText("Saved version 2")).toBeNull();
  expect(screen.getByRole("button", { name: "Check pending saves" })).toBeTruthy();
  expect(sent.map(({ operationId }) => operationId)).toEqual([originalOperationId]);
});

test.each(["lost", "held"] as const)("an exact original create status keeps newer text with a %s original reply", async (reply) => {
  const existing = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const durable = { id: "00000000-0000-4000-8000-000000000051", text: "Original create text", version: 1, x: 40, y: 50, color: "yellow" };
  let operationId: unknown;
  let committed = false;
  let releaseCreate: ((response: Response) => void) | undefined;
  let replacementTabRequests = 0;
  const sent = await board(1280, 900, 0, true, undefined,
    () => Response.json({ id: "board", eventCursor: committed ? "1" : "0", legacyTextLease: true,
      stickies: committed ? [existing, durable] : [existing] }),
    (url) => {
      if (url.endsWith("/tabs")) replacementTabRequests++;
      if (!url.endsWith("/operation-status")) return;
      return Response.json({ state: "committed", operationId, targetId: durable.id, version: 1, eventCursor: "1" });
    }, true, (request) => {
      operationId = JSON.parse(String(request.body)).operationId;
      if (reply === "lost") return Promise.reject(new Error("The original create completed, but its reply was lost"));
      return new Promise((resolve) => { releaseCreate = resolve; });
    });
  fireEvent.click(screen.getByText("Sticky", { selector: ".tool-label" }));
  const canvas = screen.getByTestId("canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 1000, height: 700 }));
  fireEvent.pointerDown(canvas, { clientX: 500, clientY: 350 });
  const editor = screen.getByLabelText(/^Sticky notes*$/);
  fireEvent.change(editor, { target: { value: durable.text } });
  fireEvent.blur(editor);
  await waitFor(() => expect(operationId).toBeDefined());
  if (reply === "lost") await screen.findByText("Save outcome is uncertain. Your draft is preserved for retry.");
  fireEvent.change(editor, { target: { value: durable.text + " and newer unsent text" } });
  if (reply === "held") fireEvent.blur(editor);
  committed = true;
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "board.cut", eventCursor: "1" }),
  })));
  await screen.findByLabelText("Sticky note Original create text");
  expect(screen.getByLabelText("Private draft"), "U2_RED_LEGACY_CREATE_STATUS_DROPPED_DRAFT")
    .toHaveProperty("value", durable.text + " and newer unsent text");
  expect(screen.getByLabelText("Private draft")).toHaveProperty("readOnly", true);
  if (releaseCreate) await act(async () => releaseCreate?.(Response.json(durable, { status: 201 })));
  expect(replacementTabRequests, "U2_RED_QUEUED_CREATE_EDIT_REBASE").toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Discard private draft" }));
  expect(screen.queryByLabelText("Private draft")).toBeNull();
  expect(screen.getByLabelText("Sticky note Original create text")).toHaveProperty("value", durable.text);
  expect(sent.map((body) => body.operationId)).toEqual([operationId]);
});

test("repeated ordered cuts preserve each detached draft for the same sticky", async () => {
  let note = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const sent = await board(1280, 900, 0, true, undefined,
    () => Response.json({ id: "board", eventCursor: String(note.version - 1), legacyTextLease: true,
      stickies: [note] }), undefined, true);
  for (const [draft, canonical] of [["First unsent recovery", "First peer cut"], ["Second unsent recovery", "Second peer cut"]] as const) {
    fireEvent.change(screen.getByLabelText("Sticky note " + note.text), { target: { value: draft } });
    note = { ...note, text: canonical, version: note.version + 1 };
    act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
      data: JSON.stringify({ type: "board.cut", eventCursor: String(note.version - 1) }),
    })));
    await screen.findByLabelText("Sticky note " + canonical);
  }
  const recovered = () => screen.getAllByRole("region", { name: "Recovered private sticky draft" });
  expect(recovered().map((region) => within(region).getByLabelText<HTMLTextAreaElement>("Private draft").value))
    .toEqual(["First unsent recovery", "Second unsent recovery"]);
  fireEvent.click(within(recovered()[0]!).getByRole("button", { name: "Discard private draft" }));
  expect(within(recovered()[0]!).getByLabelText("Private draft")).toHaveProperty("value", "Second unsent recovery");
  expect(screen.getByLabelText("Sticky note Second peer cut")).toHaveProperty("value", "Second peer cut");
  expect(sent).toHaveLength(0);
  act(() => Socket.latest.onclose?.(new CloseEvent("close", { code: 4401, reason: "session_invalid" })));
  expect(screen.queryByRole("region", { name: "Recovered private sticky draft" })).toBeNull();
});

test("direct legacy peer events preserve successive private drafts independently", async () => {
  const sent = await board(1280, 900, 0, true);
  fireEvent.change(screen.getByLabelText("Sticky note First note"), { target: { value: "Draft before peer edit" } });
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "sticky.committed", sticky: {
      id: "one", text: "Peer text", x: 40, y: 50, color: "yellow", version: 2,
    } }),
  })));
  fireEvent.change(await screen.findByLabelText("Sticky note Peer text"), { target: { value: "Draft before peer delete" } });
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "sticky.deleted", id: "one", version: 3 }),
  })));
  const recovered = () => screen.getAllByRole("region", { name: "Removed sticky draft" });
  expect(screen.getAllByRole<HTMLTextAreaElement>("textbox", { name: "Removed sticky draft" }).map((draft) => draft.value))
    .toEqual(["Draft before peer edit", "Draft before peer delete"]);
  fireEvent.click(within(recovered()[1]!).getByRole("button", { name: "Discard removed draft" }));
  expect(within(recovered()[0]!).getByRole("textbox")).toHaveProperty("value", "Draft before peer edit");
  expect(screen.queryByLabelText("Sticky note Peer text")).toBeNull();
  expect(sent).toHaveLength(0);
  act(() => Socket.latest.onclose?.(new CloseEvent("close", { code: 4403, reason: "membership_revoked" })));
  expect(screen.queryByRole("textbox", { name: "Removed sticky draft" })).toBeNull();
});

test.each(["color", "position", "conflict"] as const)("direct legacy %s acknowledgement cannot replace a newer admitted note", async (kind) => {
  const original = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const peer = { ...original, text: "Peer canonical text", version: 3, x: 90, y: 75, color: "pink" };
  let finish!: (response: Response) => void;
  let calls = 0;
  const sent = await board(1280, 900, 0, false, (init) => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { finish = resolve; });
    return Response.json({ ...peer, ...JSON.parse(String(init.body)), version: 4 });
  });
  const action = screen.getByRole("textbox", { name: "Sticky note First note" });
  fireEvent.keyDown(action, { key: "F10", shiftKey: true });
  if (kind === "position") {
    fireEvent.click(screen.getByRole("menuitem", { name: "Move note" }));
    fireEvent.keyDown(action, { key: "ArrowRight" });
    fireEvent.keyDown(action, { key: "Enter" });
  } else {
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Blue sticky color" }));
  }
  await waitFor(() => expect(sent).toHaveLength(1));
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "sticky.committed", sticky: peer }),
  })));
  await screen.findByLabelText("Sticky note Peer canonical text");
  const old = { ...original, version: 2, x: kind === "position" ? 56 : 40, color: kind === "position" ? "yellow" : "blue" };
  await act(async () => finish(kind === "conflict"
    ? Response.json({ code: "version_conflict", canonical: old }, { status: 409 })
    : Response.json(old)));
  expect(screen.queryByText("Saved version 2")).toBeNull();
  const peerNote = screen.getByLabelText("Sticky note Peer canonical text");
  if (kind !== "conflict") expect(peerNote.closest("article")?.className).toContain("sticky-pink");
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note Peer canonical text" }), { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Green sticky color" }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ expectedVersion: 3, text: peer.text, x: peer.x, y: peer.y });
  expect(sent[1]?.operationId).not.toBe(sent[0]?.operationId);
});

test.each(["restored", "deleted"] as const)("direct first-create acknowledgement settles without reverting the %s durable note", async (state) => {
  const serverId = "00000000-0000-4000-8000-000000000052";
  const old = { id: serverId, text: "Original create text", version: 1, x: 150, y: 100, color: "yellow" };
  const restored = { ...old, text: "Restored canonical text", version: 3, color: "pink" };
  let finish!: (response: Response) => void;
  const sent = await board(1280, 900, 0, false, (init) => Response.json({
    ...restored, ...JSON.parse(String(init.body)), id: serverId, version: 4,
  }), undefined, undefined, false,
    () => new Promise((resolve) => { finish = resolve; }));
  fireEvent.click(screen.getByText("Sticky", { selector: ".tool-label" }));
  const canvas = screen.getByTestId("canvas");
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 1000, height: 700 }));
  fireEvent.pointerDown(canvas, { clientX: 500, clientY: 350 });
  const editor = screen.getByLabelText(/^Sticky note\s*$/);
  fireEvent.change(editor, { target: { value: old.text } });
  fireEvent.blur(editor);
  await waitFor(() => expect(sent).toHaveLength(1));
  fireEvent.change(editor, { target: { value: "Later unsent create draft" } });
  fireEvent.blur(editor);
  const frame = (event: object) => act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify(event),
  })));
  frame({ type: "sticky.deleted", id: serverId, version: 2 });
  if (state === "restored") frame({ type: "sticky.committed", sticky: restored });
  await act(async () => finish(Response.json(old, { status: 201 })));
  expect(sent).toHaveLength(1);
  expect(screen.queryByLabelText("Sticky note Original create text")).toBeNull();
  if (state === "deleted") {
    expect(screen.queryByLabelText("Sticky note Later unsent create draft")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Removed sticky draft" })).toHaveProperty("value", "Later unsent create draft");
  } else {
    const peer = screen.getByLabelText("Sticky note Restored canonical text");
    expect(peer.closest("article")?.className).toContain("sticky-pink");
    expect(screen.getByRole("textbox", { name: "Removed sticky draft" })).toHaveProperty("value", "Later unsent create draft");
    const open = screen.getByRole("textbox", { name: "Sticky note Restored canonical text" });
    fireEvent.keyDown(open, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Green sticky color" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ expectedVersion: 3 });
  }
  expect(sent.filter((body) => body.operationKind === "create")).toHaveLength(1);
  expect(screen.queryByText("Saved version 1")).toBeNull();
});

test("a superseded direct receipt does not rebase a queued edit onto the peer's version", async () => {
  const original = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const peer = { ...original, text: "Peer after save", version: 3, x: 90, color: "pink" };
  let finish!: (response: Response) => void;
  let calls = 0;
  const sent = await board(1280, 900, 0, false, () => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { finish = resolve; });
    return Response.json({ code: "version_conflict", canonical: peer }, { status: 409 });
  });
  const choose = (name: string) => {
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note First note" }), { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitemradio", { name: name + " sticky color" }));
  };
  choose("Blue");
  await waitFor(() => expect(sent).toHaveLength(1));
  choose("Green");
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "sticky.committed", sticky: peer }) })));
  await screen.findByLabelText("Sticky note Peer after save");
  await act(async () => finish(Response.json({ ...original, color: "blue", version: 2 })));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ expectedVersion: 1, color: "green" });
  expect(sent[1]?.operationId).not.toBe(sent[0]?.operationId);
  const latest = screen.getByLabelText("Sticky note Peer after save");
  expect(latest.closest("article")?.className).toContain("sticky-green");
  expect(latest.closest("article")?.style.transform).toBe("translate(90px, 50px)");
  expect(screen.queryByText("Saved version 2")).toBeNull();
});

test.each(["snapshot", "conflict"] as const)("a direct %s row fences delayed socket projections", async (source) => {
  const first = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const admitted = { ...first, text: source === "snapshot" ? first.text : "Current conflict row", version: 3, x: 90 };
  const initial = source === "snapshot" ? admitted : first;
  await board(1280, 900, 0, false,
    () => Response.json({ code: "version_conflict", canonical: admitted }, { status: 409 }),
    () => Response.json({ id: "board", stickies: [initial] }));
  if (source === "conflict") {
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note First note" }), { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Blue sticky color" }));
    await screen.findByLabelText("Sticky note Current conflict row");
  }
  act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "sticky.committed", sticky: { ...first, text: "Delayed peer row", version: 2 } }),
  })));
  expect(screen.queryByLabelText("Sticky note Delayed peer row")).toBeNull();
  expect(screen.getByLabelText("Sticky note " + admitted.text).closest("article")?.style.transform).toBe("translate(90px, 50px)");
});

test.each(["committed", "unknown"] as const)("a %s direct receipt after deletion is handled without overwriting later restoration", async (outcome) => {
  const initial = { id: "one", text: "First note", version: 1, x: 40, y: 50, color: "yellow" };
  const restored = { ...initial, text: "Restored authorized note", version: 4, x: 105, color: "pink" };
  let finish!: (response: Response) => void;
  let calls = 0;
  const sent = await board(1280, 900, 0, false, () => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { finish = resolve; });
    return Response.json({ ...restored, version: 5, color: "green" });
  });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Sticky note First note" }), { key: "F10", shiftKey: true });
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Blue sticky color" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  const frame = (event: object) => act(() => Socket.latest.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify(event),
  })));
  frame({ type: "sticky.deleted", id: "one", version: 3 });
  await act(async () => finish(outcome === "committed"
    ? Response.json({ ...initial, version: 2, color: "blue" })
    : Response.json({ code: "delivery_unavailable" }, { status: 503 })));
  expect(screen.queryByLabelText("Sticky note First note")).toBeNull();
  frame({ type: "sticky.committed", sticky: restored });
  fireEvent.keyDown(await screen.findByRole("textbox", { name: "Sticky note Restored authorized note" }), { key: "F10", shiftKey: true });
  await act(async () => fireEvent.click(screen.getByRole("menuitemradio", { name: "Green sticky color" })));
  if (outcome === "unknown") {
    expect(sent).toHaveLength(1);
  } else {
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ expectedVersion: 4, text: restored.text, x: 105, color: "green" });
    expect(sent[1]?.operationId).not.toBe(sent[0]?.operationId);
  }
  expect(screen.getByLabelText("Sticky note Restored authorized note")).toBeTruthy();
});
