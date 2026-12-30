// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { appEntryFixture } from "../u1/app-entry-fixture.js";
import { BoardLibrary, libraryTeams } from "../../../src/web/board-library.js";
import { TeamAccessPanel } from "../../../src/web/team-access-panel.js";

const app = appEntryFixture();
const teamId = "00000000-0000-4000-8000-000000000001";
const actor = "00000000-0000-4000-8000-000000000002";
const board = "00000000-0000-4000-8000-000000000003";
const collection = `/api/teams/v1/teams/${teamId}/boards`;
const lifecycle = `/api/teams/v1/boards/${board}/lifecycle`;
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const date = { boardId: board, teamId, title: "Synthetic research", lifecycle: "live", lifecycleRevision: "1" };

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(ready => { resolve = ready; });
  return { promise, resolve };
}

async function startRename(title: string, next: string) {
  fireEvent.click(await screen.findByRole("button", { name: `More actions for ${title}` }));
  fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Board title" }), { target: { value: next } });
  fireEvent.click(screen.getByRole("button", { name: "Save title" }));
}

afterEach(() => { app.unmount(); cleanup(); vi.unstubAllGlobals(); history.replaceState(null, "", "/"); });

async function enter(role: "member" | "administrator", loseFirstRename: boolean | "not-committed" = false) {
  let entries = [{ ...date }];
  let renameLost = false;
  const receipts = new Map<string, object>();
  const body = { actorId: actor, csrf: "toy-csrf", role, boardId: board, teamId,
    teams: [{ teamId, name: "Synthetic team", role }], displayName: "Fixture User" };
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/session") return response(body);
    if (path === collection || path === `${collection}?includeDeleted=true`) {
      if (!init?.method) return response(path.includes("?") ? entries : entries.filter(row => row.lifecycle === "live"));
    }
    if (path === `/api/boards/${board}`) return response({ id: board, name: date.title, stickies: [] });
    if (init?.method === "POST" && path === lifecycle) {
      const command = JSON.parse(String(init.body));
      const outcome = { status: "committed", operationId: command.operationId, action: command.action,
        boardId: command.boardId, committedLifecycleRevision: "2", outcomeCode: "applied" };
      if (command.action === "rename" && loseFirstRename === "not-committed" && !renameLost) { renameLost = true; return response({}, 503); }
      receipts.set(command.operationId, outcome);
      if (command.action === "rename") {
        entries = [{ ...date, title: command.title, lifecycleRevision: "2" }];
        if (loseFirstRename && !renameLost) { renameLost = true; return response({}, 503); }
      }
      if (command.action === "delete") entries = [{ ...date, lifecycle: "deleted", lifecycleRevision: "2" }];
      if (command.action === "restore") entries = [{ ...date, lifecycle: "live", lifecycleRevision: "3" }];
      return response(outcome);
    }
    if (path.includes("/receipts/")) {
      const operationId = path.split("/").at(-1)!;
      return response(receipts.has(operationId) ? { operationId, state: "committed", receiptKind: "board-lifecycle", outcome: receipts.get(operationId) } :
        { operationId, state: "not-recorded" });
    }
    return response({ code: "not_found" }, 404);
  });
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal("fetch", fetch);
  await app.mount();
  await screen.findByRole("heading", { name: "Your boards" });
  return fetch;
}

it("lists boards with one open link and independently dismissible overflow for members", async () => {
  await enter("member");
  const link = await screen.findByRole("link", { name: "Synthetic research" });
  const overflow = screen.getByRole("button", { name: "More actions for Synthetic research" });
  expect(link.getAttribute("href")).toBe(`/?team=${teamId}&board=${board}`);
  expect(link.contains(overflow)).toBe(false);
  expect(screen.getAllByRole("link", { name: "Synthetic research" })).toHaveLength(1);
  fireEvent.click(overflow);
  expect(overflow.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("button", { name: "Rename…" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Delete board…" })).toBeNull();
  fireEvent.keyDown(overflow, { key: "Escape" });
  expect(overflow.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(overflow);
});

it("announces loading in the team region and keeps duplicate preview lines at their own offsets", async () => {
  const teams = libraryTeams.parse([{ teamId, name: "Synthetic team", role: "member" }]);
  const pending = deferredResponse();
  render(<BoardLibrary teams={teams} csrf="toy-csrf" request={() => pending.promise} signOut={vi.fn()} onAuthLost={vi.fn()} onOpenBoard={vi.fn()} />);
  const team = screen.getByRole("region", { name: "Synthetic team" });
  expect(within(team).getByRole("status").textContent).toBe("Loading boards…");
  await act(async () => pending.resolve(response([{ ...date,
    preview: [{ id: actor, x: 12, y: -3, width: 160, height: 120, color: "yellow", text: "Same\nSame\n\nTail\nLast\nHidden" }],
  }])));
  expect(within(team).queryByRole("status")).toBeNull();
  expect([...team.querySelectorAll("svg text")].map(line => [line.textContent, line.getAttribute("y")])).toEqual([
    ["Same", "12"], ["Same", "28"], ["", "44"], ["Tail", "60"], ["Last", "76"],
  ]);
});

it("does not read a receipt for a late failed write after the library scope is retired", async () => {
  const teams = libraryTeams.parse([{ teamId, name: "Synthetic team", role: "member" }]);
  const pending = deferredResponse();
  const request = vi.fn((path: string, init?: RequestInit) => {
    if (path === collection && !init?.method) return Promise.resolve(response([date]));
    if (path === lifecycle && init?.method === "POST") return pending.promise;
    throw new Error(`Unexpected request: ${path}`);
  });
  const view = render(<BoardLibrary teams={teams} csrf="toy-csrf" request={request} signOut={vi.fn()} onAuthLost={vi.fn()} onOpenBoard={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "More actions for Synthetic research" }));
  fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Board title" }), { target: { value: "Retired title" } });
  fireEvent.click(screen.getByRole("button", { name: "Save title" }));
  const send = request.mock.calls.find(([path]) => path === lifecycle)?.[1];
  expect(send?.method).toBe("POST");
  view.unmount();
  expect(send?.signal?.aborted).toBe(true);
  await act(async () => pending.resolve(response({}, 503)));
  expect(request.mock.calls.map(([path]) => path)).toEqual([collection, lifecycle]);
});

it.each(["retired", "current"])("only reports a receipt 401 for the current scope (%s)", async scope => {
  const teams = libraryTeams.parse([{ teamId, name: "Synthetic team", role: "member" }]);
  const replacement = libraryTeams.parse([{ teamId: actor, name: "Replacement team", role: "member" }]);
  const pending = deferredResponse();
  const onAuthLost = vi.fn();
  const replacementAuthLost = vi.fn();
  const receiptStarted = vi.fn();
  const request = vi.fn((path: string, init?: RequestInit) => {
    if (path === collection && !init?.method) return Promise.resolve(response([date]));
    if (path === `/api/teams/v1/teams/${actor}/boards`) return Promise.resolve(response([]));
    if (path === lifecycle && init?.method === "POST") return Promise.resolve(response({}, 503));
    if (path.startsWith(`/api/teams/v1/boards/${board}/receipts/`)) { receiptStarted(init?.signal); return pending.promise; }
    throw new Error(`Unexpected request: ${path}`);
  });
  const props = { csrf: "toy-csrf", request, signOut: vi.fn(), onOpenBoard: vi.fn() };
  const view = render(<BoardLibrary {...props} teams={teams} onAuthLost={onAuthLost} />);
  await startRename(date.title, "Updated title");
  await waitFor(() => expect(receiptStarted).toHaveBeenCalledOnce());
  const signal = receiptStarted.mock.calls[0]?.[0] as AbortSignal;
  if (scope === "retired") view.rerender(<BoardLibrary {...props} teams={replacement} onAuthLost={replacementAuthLost} />);
  expect(signal.aborted).toBe(scope === "retired");
  await act(async () => pending.resolve(response({}, 401)));
  expect(replacementAuthLost).not.toHaveBeenCalled();
  expect(onAuthLost).toHaveBeenCalledTimes(scope === "current" ? 1 : 0);
  if (scope === "retired") {
    expect(screen.getByRole("heading", { name: "Your boards" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Replacement team" })).toBeTruthy();
  } else {
    expect(screen.getByRole("button", { name: "Save title" })).toHaveProperty("disabled", false);
  }
});

it("does not let an old conflict refresh clear or unlock a replacement write", async () => {
  const teams = libraryTeams.parse([{ teamId, name: "Synthetic team", role: "member" }]);
  const replacement = libraryTeams.parse([{ teamId: actor, name: "Replacement team", role: "member" }]);
  const nextBoard = "00000000-0000-4000-8000-000000000004";
  const conflictRead = deferredResponse();
  const nextWrite = deferredResponse();
  const onAuthLost = vi.fn();
  let originalReads = 0;
  const request = vi.fn((path: string, init?: RequestInit) => {
    if (path === collection) return ++originalReads === 1 ? Promise.resolve(response([date])) : conflictRead.promise;
    if (path === lifecycle && init?.method === "POST") return Promise.resolve(response({}, 409));
    if (path === `/api/teams/v1/teams/${actor}/boards`) return Promise.resolve(response([
      { ...date, boardId: nextBoard, teamId: actor, title: "Replacement board" },
    ]));
    if (path === `/api/teams/v1/boards/${nextBoard}/lifecycle` && init?.method === "POST") return nextWrite.promise;
    throw new Error(`Unexpected request: ${path}`);
  });
  const props = { csrf: "toy-csrf", request, signOut: vi.fn(), onAuthLost, onOpenBoard: vi.fn() };
  const view = render(<BoardLibrary {...props} teams={teams} />);
  await startRename(date.title, "Old title");
  await waitFor(() => expect(originalReads).toBe(2));
  const staleSignal = request.mock.calls.at(-1)?.[1]?.signal;
  view.rerender(<BoardLibrary {...props} teams={replacement} />);
  expect(staleSignal?.aborted).toBe(true);
  await startRename("Replacement board", "New title");
  const freshPost = request.mock.calls.at(-1)?.[1];
  expect(freshPost?.method).toBe("POST");
  await act(async () => conflictRead.resolve(response({}, 401)));
  expect(onAuthLost).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "Board title" })).toHaveProperty("value", "New title");
  expect(screen.getByRole("button", { name: "Checking…" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(freshPost?.signal?.aborted).toBe(false);
  fireEvent.submit(screen.getByRole("textbox", { name: "Board title" }).closest("form")!);
  expect(request.mock.calls.filter(([path]) => path === `/api/teams/v1/boards/${nextBoard}/lifecycle`)).toHaveLength(1);
  const command = JSON.parse(String(freshPost?.body));
  await act(async () => nextWrite.resolve(response({ ...command, committedLifecycleRevision: "2", outcomeCode: "applied", status: "committed" })));
  expect(await screen.findByRole("status")).toHaveProperty("textContent", "Board renamed.");
});

async function startCreate(post: (commit: () => Response) => Response | Promise<Response>, withBoard = true) {
  const teams = libraryTeams.parse([{ teamId, name: "Synthetic team", role: "member" }]);
  const onOpenBoard = vi.fn();
  const posts: string[] = [];
  let receipt: object | undefined;
  let boardPath: string | undefined;
  let receiptPath: string | undefined;
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === collection && !init?.method) return response(withBoard ? [date] : []);
    if (path === collection && init?.method === "POST") {
      posts.push(String(init.body));
      const { action, boardId, operationId } = JSON.parse(String(init.body));
      boardPath = `/?team=${teamId}&board=${boardId}`;
      receiptPath = `/api/teams/v1/boards/${boardId}/receipts/${operationId}`;
      return post(() => {
        receipt = { action, boardId, operationId, committedLifecycleRevision: "1", outcomeCode: "applied", status: "committed" };
        return response(receipt, 201);
      });
    }
    if (receiptPath && path === receiptPath) return response(receipt ? { state: "committed", receiptKind: "board-lifecycle", outcome: receipt } : { state: "not-recorded" });
    throw new Error(`Unexpected request: ${path}`);
  });
  const props = { teams, csrf: "toy-csrf", request, signOut: vi.fn(), onAuthLost: vi.fn(), onOpenBoard };
  const view = render(<BoardLibrary {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: /New board/ }));
  return { ...view, request, onOpenBoard, posts, createdPath: () => boardPath };
}

function submitCreate() {
  // Reuse the existing board's title so title-based navigation cannot pass.
  fireEvent.change(screen.getByRole("textbox", { name: "Board title" }), { target: { value: date.title } });
  fireEvent.click(screen.getByRole("button", { name: "Create board" }));
}

it("validates the empty workspace form and opens the exact board after the create commits", async () => {
  let commitCreate!: () => void;
  const { onOpenBoard, request, posts, createdPath } = await startCreate(commit => new Promise<Response>(resolve => {
    commitCreate = () => resolve(commit());
  }), false);
  fireEvent.click(screen.getByRole("button", { name: "Create board" }));
  expect(await screen.findByText("Enter a title")).toBeTruthy();
  expect(posts).toHaveLength(0);
  submitCreate();
  expect(onOpenBoard).not.toHaveBeenCalled();
  await act(async () => commitCreate());
  expect(onOpenBoard).toHaveBeenCalledExactlyOnceWith(createdPath());
  fireEvent.submit(screen.getByRole("textbox", { name: "Board title" }).closest("form")!);
  expect(posts).toHaveLength(1);
  expect(request.mock.calls).toHaveLength(2); // Initial list and create only; no list refresh before navigation.
  expect(screen.queryByRole("heading", { name: "Your boards" })).toBeNull();
});

it("opens the created board when its exact receipt confirms a lost response", async () => {
  const { onOpenBoard, posts, createdPath } = await startCreate(commit => {
    commit();
    return response({}, 503);
  });
  submitCreate();
  await waitFor(() => expect(onOpenBoard).toHaveBeenCalledExactlyOnceWith(createdPath()));
  expect(posts).toHaveLength(1);
});

it("opens only after retry commits the same create operation", async () => {
  let first = true;
  const { onOpenBoard, posts, createdPath } = await startCreate(commit => {
    if (first) { first = false; return response({}, 503); }
    return commit();
  });
  submitCreate();
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "We couldn’t confirm the result. Check the result before trying another action.");
  expect(onOpenBoard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry same change" }));
  await waitFor(() => expect(onOpenBoard).toHaveBeenCalledExactlyOnceWith(createdPath()));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toBe(posts[0]);
});

it("keeps a denied create in the form without opening a board", async () => {
  const { onOpenBoard, posts } = await startCreate(() => response({}, 403));
  submitCreate();
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "You no longer have access to this action.");
  expect(screen.getByRole("textbox", { name: "Board title" })).toHaveProperty("value", date.title);
  expect(screen.getByRole("button", { name: "Create board" })).toHaveProperty("disabled", false);
  expect(posts).toHaveLength(1);
  expect(onOpenBoard).not.toHaveBeenCalled();
});

it("does not open a board for an unrelated create acknowledgement", async () => {
  const { onOpenBoard, posts } = await startCreate(() => response({ action: "create", boardId: board,
    operationId: actor, committedLifecycleRevision: "1", outcomeCode: "applied", status: "committed" }, 201));
  submitCreate();
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "We couldn’t confirm the result. Check the result before trying another action.");
  expect(posts).toHaveLength(1);
  expect(onOpenBoard).not.toHaveBeenCalled();
});

it("does not open a board when a create acknowledgement arrives after leaving the library", async () => {
  let commitCreate!: () => void;
  const { onOpenBoard, unmount } = await startCreate(commit => new Promise<Response>(resolve => {
    commitCreate = () => resolve(commit());
  }));
  submitCreate();
  unmount();
  await act(async () => commitCreate());
  expect(onOpenBoard).not.toHaveBeenCalled();
});

it("cancels named deletion without writes, then deletes and restores the same board", async () => {
  const fetch = await enter("administrator");
  const ask = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "More actions for Synthetic research" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete board…" }));
    return screen.getByRole("dialog", { name: "Delete “Synthetic research”?" });
  };
  const first = await ask();
  fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
  expect(fetch.mock.calls.some(([path, init]) => path === lifecycle && init?.method === "POST")).toBe(false);
  fireEvent.click(within(await ask()).getByRole("button", { name: "Delete board" }));
  await waitFor(() => expect(screen.queryByRole("link", { name: "Synthetic research" })).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Deleted boards (1)" }));
  fireEvent.click(screen.getByRole("button", { name: /Restore Synthetic research/ }));
  const restore = screen.getByRole("dialog", { name: "Restore “Synthetic research”?" });
  fireEvent.click(within(restore).getByRole("button", { name: "Restore board" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByRole("link", { name: "Synthetic research" })).toBeTruthy();
  expect(fetch.mock.calls.filter(([path, req]) => path === lifecycle && req?.method === "POST").map(([, req]) => JSON.parse(String(req?.body)).confirmedBoardId)).toEqual([board, board]);
});

it("reconciles a lost rename through its exact receipt and fetches current metadata separately", async () => {
  const fetch = await enter("member", true);
  fireEvent.click(await screen.findByRole("button", { name: "More actions for Synthetic research" }));
  fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Board title" }), { target: { value: "Renamed research" } });
  fireEvent.click(screen.getByRole("button", { name: "Save title" }));
  expect(await screen.findByRole("link", { name: "Renamed research" })).toBeTruthy();
  const writes = fetch.mock.calls.filter(([path, init]) => path === lifecycle && init?.method === "POST");
  expect(writes).toHaveLength(1);
  const operation = JSON.parse(String(writes[0]?.[1]?.body)).operationId;
  const calls = fetch.mock.calls.map(([path]) => path);
  expect(calls.indexOf(`/api/teams/v1/boards/${board}/receipts/${operation}`)).toBeLessThan(calls.lastIndexOf(collection));
});

it("can retry the identical operation after an unsettled rename without assigning another operation ID", async () => {
  const fetch = await enter("member", "not-committed");
  fireEvent.click(await screen.findByRole("button", { name: "More actions for Synthetic research" }));
  fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Board title" }), { target: { value: "Retry current title" } });
  fireEvent.click(screen.getByRole("button", { name: "Save title" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "We couldn’t confirm the result. Check the result before trying another action.");
  fireEvent.click(screen.getByRole("button", { name: "Retry same change" }));
  expect(await screen.findByRole("link", { name: "Retry current title" })).toBeTruthy();
  const writes = fetch.mock.calls.filter(([path, init]) => path === lifecycle && init?.method === "POST");
  expect(writes).toHaveLength(2);
  expect(writes[0]?.[1]?.body).toBe(writes[1]?.[1]?.body);
});

it("protects the sole administrator and waits for a fresh roster on stale removal conflict", async () => {
  const remove = vi.fn(async () => "last_administrator" as const);
  const refresh = vi.fn(async () => {});
  const sole = { id: actor, email: "owner@example.test", role: "administrator" as const };
  const another = { id: board, email: "other@example.test", role: "administrator" as const };
  const props = { invitations: [], onCopy: vi.fn(), onSend: vi.fn(), onRevoke: vi.fn(),
    removal: { teamName: "Synthetic team", revoke: remove, refresh } };
  const view = render(<TeamAccessPanel {...props} members={[sole]} />);
  expect(screen.getByText("Only administrator")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Revoke access/ })).toBeNull();
  view.rerender(<TeamAccessPanel {...props} members={[sole, another]} />);
  fireEvent.click(screen.getByRole("button", { name: "Revoke access for owner@example.test" }));
  const dialog = screen.getByRole("dialog", { name: "Revoke access for owner@example.test?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Revoke access for owner@example.test" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke" }));
  expect(await screen.findByText("Synthetic team needs at least one administrator.")).toBeTruthy();
  expect(remove).toHaveBeenCalledExactlyOnceWith(actor);
  fireEvent.click(screen.getByRole("button", { name: "Refresh members" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});
