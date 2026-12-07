import path from "node:path";
import { expect, test, type BrowserContext } from "@playwright/test";
import { withContexts } from "./contexts.js";
import { validateBootstrapOperatorRecord } from "../../src/server/runtime-config.js";
import {
  loadRegistration,
  privateFile,
  privateJson,
  recordPhase,
  requirePgFinished,
  startRegisteredApp,
  type BoundRun,
} from "../integration/u1/registration.js";

let registered: BoundRun;
test.beforeAll(async () => {
  registered = await loadRegistration();
  await requirePgFinished(registered);
  await recordPhase(registered, "browser-started");
});

test("registered Unit 1: private bootstrap, two users, persistence and revocation", async ({
  browser,
}) => {
  const run = registered;
  test.setTimeout(Math.min(120_000, run.remaining()));
  const { origin, directory } = run;
  const { normalizedEmail } = validateBootstrapOperatorRecord(
    await privateJson(path.join(directory, "operator-record.json")),
  );
  const [operatorPassword, memberPassword] = await Promise.all(
    ["operator-password", "member-password"].map(async (file) =>
      (await privateFile(path.join(directory, file))).replace(/\r?\n$/, ""),
    ),
  );
  if (!operatorPassword || !memberPassword || [...memberPassword].length < 12)
    throw new Error("u1_disposable_login_required");
  startRegisteredApp(run, "start");
  const ready = () =>
    expect
      .poll(
        async () => {
          run.remaining();
          try {
            const response = await fetch(origin + "/api/ready", {
              signal: AbortSignal.timeout(Math.min(2000, run.remaining())),
            });
            await response.body?.cancel();
            return response.status;
          } catch {
            return 0;
          }
        },
        { timeout: Math.min(25_000, run.remaining()) },
      )
      .toBe(200);
  await ready();
  const session = async (context: BrowserContext) => {
    const result = await context.request.get(origin + "/api/session");
    expect(result.status()).toBe(200);
    return (await result.json()) as {
      csrf: string;
      teamId: string;
      boardId: string;
      role: string;
      members: { id: string; email: string }[];
    };
  };
  const memberEmail = "u1-member@example.test";
  await withContexts(
    () => browser.newContext(),
    async (admin, member) => {
      const first = await admin.newPage();
      const second = await member.newPage();
      await first.goto(origin + "/bootstrap");
      await first.getByTestId("team-name").fill("Unit 1 acceptance");
      await first.getByTestId("bootstrap-submit").click();
      await expect(first.getByRole("status")).toContainText(
        "Workspace created",
      );
      expect((await admin.request.get(origin + "/api/session")).status()).toBe(
        401,
      );
      await first.getByTestId("email").fill(normalizedEmail);
      try {
        await first.getByTestId("password").fill(operatorPassword);
      } catch {
        throw new Error("u1_operator_password_entry_failed");
      }
      await first.getByTestId("login-submit").click();
      await expect(first.getByTestId("canvas")).toBeVisible();
      const initial = await session(admin);
      expect(initial.role).toBe("administrator");
      const board = `${origin}/api/boards/${initial.boardId}`;
      expect((await member.request.get(board)).status()).toBe(401);
      // Reload after issuing a fresh CSRF token via the API so the rendered client uses its new session state.
      const invitation = await admin.request.post(
        `${origin}/api/teams/${initial.teamId}/invitations`,
        {
          headers: { origin, "x-csrf-token": initial.csrf },
          data: { email: memberEmail, role: "member" },
        },
      );
      expect(invitation.status()).toBe(201);
      try {
        const link = new URL((await invitation.json()).invitationUrl);
        if (link.origin !== origin || link.pathname !== "/invitations/accept")
          throw new Error("u1_invitation_target");
        await second.goto(link.href);
      } catch {
        throw new Error("u1_invitation_navigation_failed");
      }
      await second.getByTestId("accept-email").fill(memberEmail);
      await second.getByTestId("accept-name").fill("Unit 1 member");
      try {
        await second.getByTestId("accept-password").fill(memberPassword);
      } catch {
        throw new Error("u1_member_password_entry_failed");
      }
      await second.getByTestId("accept-submit").click();
      await expect(second.getByTestId("canvas")).toBeVisible();
      expect((await session(member)).role).toBe("member");
      await Promise.all([first.reload(), second.reload()]);
      await expect(second.getByTestId("canvas")).toBeVisible();
      const foreignBoard =
        origin + "/api/boards/16000000-0000-4000-8000-000000000002";
      expect((await admin.request.get(foreignBoard)).status()).toBe(404);
      expect((await member.request.get(foreignBoard)).status()).toBe(404);
      const foreignCsrf = (await session(admin)).csrf;
      const denial = await first.evaluate(({ csrf, target }) => new Promise<{ code: number; frames: number }>((resolve, reject) => {
        const ws = new WebSocket(target, [`commonfield-csrf.${csrf}`]);
        let frames = 0;
        const timer = window.setTimeout(() => {
          ws.close();
          reject(new Error("foreign_board_socket_not_denied"));
        }, 5000);
        ws.onmessage = () => { frames++; };
        ws.onclose = (event) => {
          window.clearTimeout(timer);
          resolve({ code: event.code, frames });
        };
      }), {
        csrf: foreignCsrf,
        target: origin.replace(/^http/, "ws") + "/ws/boards/16000000-0000-4000-8000-000000000002",
      });
      expect(denial).toEqual({ code: 1008, frames: 0 });
      await first.reload();
      await expect(first.getByTestId("canvas")).toBeVisible();
      const create = first.waitForResponse((response) =>
        response.request().method() === "POST" && response.url() === board + "/stickies",
      );
      await first.getByRole("button", { name: /^Sticky/ }).click();
      await first.getByTestId("canvas").click({ position: { x: 340, y: 220 } });
      const note = (page: typeof first) =>
        page.locator("textarea.spatial-sticky").first();
      await note(first).fill("Unit 1 shared note");
      const firstCommit = await create;
      expect(firstCommit.status()).toBe(201);
      const originalPayload = firstCommit.request().postDataJSON();
      expect(originalPayload.operationId).toBeTruthy();
      const originalReceipt = await firstCommit.json();
      await expect(note(second)).toHaveValue("Unit 1 shared note");
      await note(second).fill("Unit 1 member update");
      await expect(note(first)).toHaveValue("Unit 1 member update");
      await second.reload();
      await expect(note(second)).toHaveValue("Unit 1 member update");
      startRegisteredApp(run, "restart");
      await ready();
      const connected = second.waitForEvent("websocket", (socket) =>
        socket.url().includes("/ws/boards/"),
      );
      await Promise.all([first.reload(), second.reload()]);
      const socket = await connected;
      for (const page of [first, second])
        await expect(note(page)).toHaveValue("Unit 1 member update");
      const current = await session(admin);
      const beforeReplay = await admin.request.get(board);
      expect(beforeReplay.status()).toBe(200);
      const persisted = await beforeReplay.json();
      const replay = await admin.request.post(board + "/stickies", {
        headers: { origin, "x-csrf-token": current.csrf },
        data: originalPayload,
      });
      expect(replay.status()).toBe(200);
      expect(await replay.json()).toEqual(originalReceipt);
      expect(await (await admin.request.get(board)).json()).toEqual(persisted);
      const invited = current.members.find(
        ({ email }) => email === memberEmail,
      );
      if (!invited) throw new Error("u1_member_missing");
      const closed = socket.waitForEvent("close");
      const removal = await admin.request.delete(
        `${origin}/api/teams/${current.teamId}/members/${invited.id}`,
        {
          headers: { origin, "x-csrf-token": current.csrf },
        },
      );
      expect(removal.status()).toBe(204);
      await closed;
      expect((await member.request.get(board)).status()).toBe(404);
      await second.reload();
      await expect(second.getByTestId("canvas")).not.toBeVisible();
      expect((await admin.request.get(board)).status()).toBe(200);
      run.remaining();
    },
  );
});
