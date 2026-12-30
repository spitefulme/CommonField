import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { projectConnectorRoute, type ConnectorObject } from "../board-content/connector-geometry.js";
import "./board-library.css";

const role = z.enum(["administrator", "member"]);
export const libraryTeams = z.array(z.object({ teamId: z.uuid(), name: z.string(), role }));
type Team = z.infer<typeof libraryTeams>[number];
const miniature = z.object({ id: z.uuid(), x: z.number(), y: z.number(), width: z.number().positive(),
  height: z.number().positive(), color: z.enum(["yellow", "pink", "blue", "green", "orange", "purple"]).nullable(), text: z.string() });
const anchorFraction = z.number().min(0).max(1);
const endpoint = z.object({ kind: z.literal("attached"), objectId: z.uuid(), anchor: z.object({ x: anchorFraction, y: anchorFraction }) });
const miniatureConnector = z.object({ id: z.uuid(), start: endpoint, end: endpoint,
  route: z.enum(["straight", "elbow"]), bends: z.array(z.object({ x: z.number(), y: z.number() })).max(8),
  width: z.union([z.literal(1.5), z.literal(3), z.literal(6)]).nullish() });
const lists = z.array(z.object({ boardId: z.uuid(), teamId: z.uuid(), title: z.string(),
  lifecycle: z.enum(["live", "deleted"]), lifecycleRevision: z.string().regex(/^\d+$/), preview: z.array(miniature).max(24).optional(),
  previewConnectors: z.array(z.unknown()).max(24).optional() }));
type Board = z.infer<typeof lists>[number];
const outcome = z.object({ action: z.enum(["create", "rename", "delete", "restore"]), boardId: z.uuid(),
  operationId: z.uuid(), committedLifecycleRevision: z.string(), outcomeCode: z.literal("applied"), status: z.enum(["committed", "already-committed"]) });
type Action = z.infer<typeof outcome>["action"];
type Request = (path: string, init?: RequestInit) => Promise<Response>;
type Intent = { action: "create"; team: Team } | { action: Exclude<Action, "create">; team: Team; board: Board };
type Command = { action: Action; boardId: string; operationId: string; title?: string; expectedRevision?: string; confirmedBoardId?: string };
const colors = { yellow: "#ffe275", pink: "#f6abd5", blue: "#add5fb", green: "#b0eccf", orange: "#ffc58a", purple: "#d4c0f6" };
const collection = (team: Team) => `/api/teams/v1/teams/${team.teamId}/boards${team.role === "administrator" ? "?includeDeleted=true" : ""}`;
const boardApi = (boardId: string) => `/api/teams/v1/boards/${boardId}`;
const boardHref = (teamId: string, boardId: string) => `/?team=${teamId}&board=${boardId}`;

function previewTextLines(text: string) {
  const occurrences = new Map<string, number>();
  let y = 12;
  return text.split("\n").slice(0, 5).map(line => {
    const occurrence = (occurrences.get(line) ?? 0) + 1;
    occurrences.set(line, occurrence);
    const label = { key: `${occurrence}:${line}`, y, line };
    y += 16;
    return label;
  });
}

function Preview({ board }: { board: Board }) {
  const shapes = board.preview;
  if (!shapes?.length) return <div className="library-preview" aria-hidden="true">No preview available</div>;
  const objects = new Map<string, ConnectorObject>(shapes.map(s => [s.id, { ...s, boardId: board.boardId,
    kind: s.color ? "sticky" : "text", status: "live" }]));
  const routes = (board.previewConnectors ?? []).flatMap(value => {
    const link = miniatureConnector.safeParse(value);
    if (!link.success) return [];
    const points = projectConnectorRoute({ ...link.data, boardId: board.boardId, width: link.data.width ?? undefined }, objects, true);
    return points ? [{ id: link.data.id, points }] : [];
  });
  const bounds = [...routes.flatMap(route => route.points), ...shapes.flatMap(s => [s, { x: s.x + s.width, y: s.y + s.height }])];
  const left = Math.min(...bounds.map(s => s.x)), top = Math.min(...bounds.map(s => s.y));
  const width = Math.max(...bounds.map(s => s.x)) - left;
  const height = Math.max(...bounds.map(s => s.y)) - top;
  const margin = Math.max(16, Math.max(width, height) * 0.1);
  return <div className="library-preview" aria-hidden="true"><svg viewBox={`${left - margin} ${top - margin} ${width + margin * 2} ${height + margin * 2}`}>
    {routes.map(({ id, points }) => <polyline key={id} points={points.map(p => `${p.x},${p.y}`).join(" ")}
      fill="none" stroke="#697386" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
    {shapes.map(s => <g key={s.id} transform={`translate(${s.x} ${s.y})`}>
      {s.color && <rect width={s.width} height={s.height} rx="2" fill={colors[s.color]} />}
      <svg x={s.color ? 8 : 0} y={s.color ? 8 : 0} width={Math.max(1, s.width - (s.color ? 16 : 0))} height={Math.max(1, s.height - (s.color ? 16 : 0))}>
        {previewTextLines(s.text).map(({ key, y, line }) => <text key={key} x="0" y={y} fontSize="13" fill="#161b26">{line}</text>)}
      </svg>
    </g>)}
  </svg></div>;
}

function BoardCard({ board, team, onAction }: { board: Board; team: Team; onAction: (intent: Intent) => void }) {
  const [open, setOpen] = useState(false);
  const card = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!card.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); setOpen(false); trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  const choose = (action: "rename" | "delete") => { setOpen(false); trigger.current?.focus(); onAction({ action, board, team }); };
  return <article ref={card} className={`library-card${open ? " library-card-open" : ""}`}>
    <Preview board={board} />
    <a className="library-card-link" href={boardHref(team.teamId, board.boardId)}>
      <span>{board.title}</span><svg fill="none" stroke="currentColor" strokeWidth="1.7" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
    </a>
    <button ref={trigger} type="button" className="library-kebab" aria-label={`More actions for ${board.title}`}
      aria-expanded={open} aria-controls={`actions-${board.boardId}`} onClick={() => setOpen(value => !value)}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="1.5" r="1.4"/><circle cx="8" cy="8" r="1.4"/><circle cx="8" cy="14.5" r="1.4"/></svg>
    </button>
    <div className="library-card-menu" id={`actions-${board.boardId}`} hidden={!open}>
      <button type="button" onClick={() => choose("rename")}>Rename…</button>
      {team.role === "administrator" && <button type="button" className="library-danger-text" onClick={() => choose("delete")}>Delete board…</button>}
    </div>
  </article>;
}

function Confirmation({ title, message, action, pending, issue, onCancel, onConfirm, onRetry }: {
  title: string; message: string; action: "delete" | "restore"; pending: boolean; issue: string;
  onCancel: () => void; onConfirm: () => void; onRetry: (() => void) | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (typeof node.showModal === "function") node.showModal(); else node.setAttribute("open", "");
    cancel.current?.focus();
    return () => { if (node.open && typeof node.close === "function") node.close(); };
  }, []);
  const actionLabel = action === "delete" ? "Delete board" : "Restore board";
  return <dialog ref={dialog} className="library-confirm" aria-modal="true" aria-labelledby="library-confirm-title"
    onCancel={event => { event.preventDefault(); if (!pending) onCancel(); }}>
    <h2 id="library-confirm-title">{title}</h2><p>{message}</p>
    {issue && <p className="library-error" role="alert">{issue}</p>}
    <div className="library-actions">
      <button ref={cancel} type="button" disabled={pending || Boolean(onRetry)} onClick={onCancel}>Cancel</button>
      <button type="button" disabled={pending} className={action === "delete" ? "library-danger" : "library-primary"} onClick={onConfirm}>
        {writeLabel(pending, Boolean(onRetry), actionLabel)}
      </button>
      {onRetry && <button type="button" disabled={pending} onClick={onRetry}>Retry same change</button>}
    </div>
  </dialog>;
}

function validTitle(input: string) {
  const title = input.trim().normalize("NFC");
  return title && !/[\p{Cc}\p{Cs}]/u.test(title) && [...title].length <= 100 ? title : null;
}

function putCommand(intent: Intent, title: string): Command {
  if (intent.action === "create") return { action: "create", boardId: crypto.randomUUID(), operationId: crypto.randomUUID(), title };
  const { boardId, lifecycleRevision: expectedRevision } = intent.board;
  return { action: intent.action, boardId, operationId: crypto.randomUUID(), expectedRevision,
    ...(intent.action === "rename" ? { title } : { confirmedBoardId: boardId }) };
}

const knownIssues: Record<number, string> = {
  401: "Sign in again to continue.", 403: "You no longer have access to this action.", 404: "This board is no longer available.",
  409: "This board changed. Review the latest boards before trying again.", 410: "This board can no longer be restored.", 422: "Check the board title and try again.",
};
const uncertainText = "We couldn’t confirm the result. Check the result before trying another action.";

function writeLabel(pending: boolean, checking: boolean, actionLabel: string) {
  if (pending) return "Checking…";
  return checking ? "Check result" : actionLabel;
}

function boundOutcome(value: unknown, command: Command) {
  const parsed = outcome.safeParse(value);
  return parsed.success && parsed.data.action === command.action && parsed.data.boardId === command.boardId && parsed.data.operationId === command.operationId;
}

function BoardForm({ form, draft, issue, pending, checking, onDraft, onWrite, onCancel }: {
  form: Intent; draft: string; issue: string; pending: boolean; checking: boolean;
  onDraft: (value: string) => void; onWrite: (checkOnly: boolean) => void; onCancel: () => void;
}) {
  const actionLabel = form.action === "create" ? "Create board" : "Save title";
  return <form className="library-form" onSubmit={event => { event.preventDefault(); onWrite(checking); }}>
    <p>{form.team.name}</p>
    <label htmlFor="library-title">Board title</label>
    <input id="library-title" value={draft} onChange={event => onDraft(event.target.value)} autoFocus
      aria-invalid={Boolean(issue && !checking)} aria-describedby={issue ? "library-issue" : undefined} disabled={pending || checking} />
    {issue && <p id="library-issue" className="library-error" role="alert">{issue}</p>}
    <button type="submit" className="library-primary" disabled={pending}>{writeLabel(pending, checking, actionLabel)}</button>
    {checking && <button type="button" disabled={pending} onClick={() => onWrite(false)}>Retry same change</button>}
    <button type="button" disabled={pending || checking} onClick={onCancel}>Cancel</button>
  </form>;
}

function TeamBoards({ team, boards, failed, onAction, onRetry, onDeleted }: {
  team: Team; boards: Board[] | undefined; failed: boolean | undefined;
  onAction: (intent: Intent) => void; onRetry: () => void; onDeleted: () => void;
}) {
  const live = boards?.filter(board => board.lifecycle === "live") ?? [];
  const count = boards?.filter(board => board.lifecycle === "deleted").length ?? 0;
  const create = () => onAction({ action: "create", team });
  let content;
  if (failed) content = <><p role="alert">Couldn’t load this team’s boards.</p><button type="button" onClick={onRetry}>Try again</button></>;
  else if (!boards) content = <p><output>Loading boards…</output></p>;
  else if (live.length) content = <div className="library-cards">{live.map(board => <BoardCard key={board.boardId} board={board} team={team} onAction={onAction} />)}</div>;
  else content = <div className="library-empty"><p>No boards in this team yet.</p><button type="button" className="library-primary" onClick={create}>+ New board</button></div>;
  return <section className="library-team" aria-label={team.name}>
    <div className="library-team-heading"><h2>{team.name}</h2>
      {!!live.length && <button type="button" onClick={create}>+ New board</button>}
    </div>
    {content}
    {boards && team.role === "administrator" && count > 0 && <button type="button" className="library-deleted-link" onClick={onDeleted}>Deleted boards ({count})</button>}
  </section>;
}

function libraryTitle(form: Intent | undefined, deletedTeam: Team | undefined) {
  if (form) return form.action === "create" ? "New board" : "Rename board";
  return deletedTeam ? "Deleted boards" : "Your boards";
}

function focusAfterRender(signal: AbortSignal | undefined, target: () => HTMLElement | null) {
  if (!signal) return;
  requestAnimationFrame(() => { if (!signal.aborted) target()?.focus(); });
}

export function BoardLibrary({ request, teams, csrf, name, signOut, onAuthLost, onOpenBoard, initialNotice }: {
  request: Request; teams: Team[]; csrf: string; name?: string; signOut: () => void; onAuthLost: () => void; initialNotice?: string;
  onOpenBoard: (href: string) => void;
}) {
  const [rows, setRows] = useState<Record<string, Board[]>>({});
  const [loadErrors, setLoadErrors] = useState<Record<string, boolean>>({});
  const [deletedTeam, setDeletedTeam] = useState<Team>();
  const [intent, setIntent] = useState<Intent>();
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState(initialNotice ?? "");
  const [issue, setIssue] = useState("");
  const [pending, setPending] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<Command>();
  const scope = useRef<AbortController>(null);
  const scopeTeams = useRef(teams);
  const active = useRef(false);
  const focus = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const transport = useRef({ request, onAuthLost });
  useLayoutEffect(() => { transport.current = { request, onAuthLost }; }, [request, onAuthLost]);
  const readBoards = async (team: Team, signal: AbortSignal) => {
    const response = await transport.current.request(collection(team), { signal });
    if (signal.aborted) return;
    if (response.status === 401) { transport.current.onAuthLost(); return; }
    if (!response.ok) throw new Error("list_unavailable");
    const boards = lists.parse(await response.json());
    if (signal.aborted) return;
    if (boards.some(board => board.teamId !== team.teamId)) throw new Error("list_scope_mismatch");
    setRows(current => ({ ...current, [team.teamId]: boards }));
    setLoadErrors(current => ({ ...current, [team.teamId]: false }));
  };
  useLayoutEffect(() => {
    const controller = new AbortController(); scope.current = controller;
    active.current = false;
    if (scopeTeams.current !== teams) {
      scopeTeams.current = teams;
      focus.current = null;
      setRows({}); setLoadErrors({}); setDeletedTeam(undefined);
      setIntent(undefined); setDraft(""); setIssue(""); setNotice("");
      setUnconfirmed(undefined); setPending(false);
    }
    return () => controller.abort();
  }, [teams]);
  useEffect(() => {
    const controller = scope.current;
    if (!controller) return;
    for (const team of teams) void readBoards(team, controller.signal).catch(() => {
      if (!controller.signal.aborted) setLoadErrors(current => ({ ...current, [team.teamId]: true }));
    });
  }, [teams]);
  function enter(next: Intent) {
    focus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setIntent(next); setDraft(next.action === "rename" ? next.board.title : ""); setIssue(""); setNotice("");
  }
  function leave() {
    if (active.current) return;
    setIntent(undefined); setIssue("");
    focusAfterRender(scope.current?.signal, () => focus.current?.isConnected ? focus.current : heading.current);
  }
  async function submitCommand(path: string, command: Command, team: Team, signal: AbortSignal, fetchWithDeadline: Request) {
    let response: Response | undefined;
    try { response = await fetchWithDeadline(path, { method: "POST", headers: { "x-csrf-token": csrf }, body: JSON.stringify(command) }); }
    catch { /* A transport failure cannot prove rollback. */ }
    if (signal.aborted) return "stop";
    if (response?.ok) {
      try { return boundOutcome(await response.json(), command) ? "committed" : "check"; }
      catch { return "check"; }
    }
    if (response?.status === 401) { transport.current.onAuthLost(); return "stop"; }
    if (!response || response.status >= 500 || unconfirmed) return "check";
    const message = knownIssues[response.status] ?? "This action is unavailable.";
    setIssue(message);
    if (response.status === 409 || response.status === 410 || response.status === 404) {
      await readBoards(team, signal).catch(() => {});
      if (signal.aborted) return "stop";
      setIntent(undefined); setNotice(message); focusAfterRender(signal, () => heading.current);
    }
    return "stop";
  }
  async function resolveCommand(checkOnly: boolean, command: Command, next: Intent, signal: AbortSignal, fetchWithDeadline: Request) {
    if (!checkOnly) {
      const path = next.action === "create" ? `/api/teams/v1/teams/${next.team.teamId}/boards` : `${boardApi(command.boardId)}/lifecycle`;
      const posted = await submitCommand(path, command, next.team, signal, fetchWithDeadline);
      if (signal.aborted) return "stop";
      if (posted !== "check") return posted;
    }
    const receipt = await fetchWithDeadline(`${boardApi(command.boardId)}/receipts/${command.operationId}`);
    if (signal.aborted) return "stop";
    if (receipt.status === 401) { transport.current.onAuthLost(); return "stop"; }
    if (receipt.ok) {
      const value = await receipt.json();
      if (value.state === "committed" && value.receiptKind === "board-lifecycle" && boundOutcome(value.outcome, command)) return "committed";
    }
    return "check";
  }
  async function write(checkOnly = false) {
    if (!intent || active.current || !scope.current || scope.current.signal.aborted) return;
    const { signal } = scope.current;
    const needsTitle = intent.action === "create" || intent.action === "rename";
    const title = validTitle(draft);
    if (needsTitle && !title && !unconfirmed) { setIssue(draft.trim() ? "Use a title of 1 to 100 characters." : "Enter a title"); return; }
    const command = unconfirmed ?? putCommand(intent, title ?? "");
    const fetchWithDeadline = (path: string, init?: RequestInit) => transport.current.request(path, {
      ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    active.current = true; setPending(true); setIssue("");
    let openingBoard = false;
    try {
      const result = await resolveCommand(checkOnly, command, intent, signal, fetchWithDeadline);
      if (result === "stop" || signal.aborted) return;
      if (result !== "committed") { setUnconfirmed(command); setIssue(uncertainText); return; }
      if (intent.action === "create") {
        onOpenBoard(boardHref(intent.team.teamId, command.boardId));
        openingBoard = true;
        return;
      }
      await readBoards(intent.team, signal);
      if (signal.aborted) return;
      setUnconfirmed(undefined); setIntent(undefined);
      if (intent.action === "restore") setDeletedTeam(undefined);
      setNotice({ rename: "Board renamed.", delete: "Board deleted.", restore: "Board restored." }[intent.action]);
      focusAfterRender(signal, () => heading.current);
    } catch {
      if (!signal.aborted) { setUnconfirmed(command); setIssue(uncertainText); }
    } finally {
      // Keep the form locked until the board navigation replaces this page.
      if (!signal.aborted && !openingBoard) {
        active.current = false;
        setPending(false);
      }
    }
  }
  const form = intent?.action === "create" || intent?.action === "rename" ? intent : undefined;
  const confirm = intent?.action === "delete" || intent?.action === "restore" ? intent : undefined;
  let body;
  if (form) body = <BoardForm form={form} draft={draft} issue={issue} pending={pending} checking={Boolean(unconfirmed)}
    onDraft={value => { setDraft(value); setIssue(""); }} onWrite={checkOnly => { void write(checkOnly); }} onCancel={leave} />;
  else if (deletedTeam) body = <section className="library-team">
        <button type="button" onClick={() => { setDeletedTeam(undefined); focusAfterRender(scope.current?.signal, () => heading.current); }}>‹ Back to Your boards</button>
        <h2>{deletedTeam.name}</h2>
        {(rows[deletedTeam.teamId] ?? []).filter(board => board.lifecycle === "deleted").map(board => <article className="library-deleted" key={board.boardId}>
          <span>{board.title}</span><button type="button" aria-label={`Restore ${board.title}`} onClick={() => enter({ action: "restore", team: deletedTeam, board })}>Restore…</button>
        </article>)}
        {!(rows[deletedTeam.teamId] ?? []).some(board => board.lifecycle === "deleted") && <p>No deleted boards to restore.</p>}
      </section>;
  else body = <>
    {teams.length === 0 && <p>You don’t have access to a team yet.</p>}
    {teams.map(team => <TeamBoards key={team.teamId} team={team} boards={rows[team.teamId]} failed={loadErrors[team.teamId]}
      onAction={enter} onRetry={() => {
        if (scope.current) void readBoards(team, scope.current.signal).catch(() => {});
      }} onDeleted={() => { setDeletedTeam(team); focusAfterRender(scope.current?.signal, () => heading.current); }} />)}
  </>;
  return <section className="board-library">
    <header className="library-header"><div><span className="library-mark" aria-hidden="true" /><strong>Team board</strong>
      <span className="library-account">{name}</span><button type="button" onClick={signOut}>Sign out</button></div></header>
    <div className={`library-body${form ? " library-form-body" : ""}`}>
      <h1 ref={heading} tabIndex={-1}>{libraryTitle(form, deletedTeam)}</h1>
      {notice && <p><output>{notice}</output></p>}
      {body}
    </div>
    {confirm && <Confirmation title={`${confirm.action === "delete" ? "Delete" : "Restore"} “${confirm.board.title}”?`}
      message={confirm.action === "delete" ? `${confirm.team.name} loses access now. You can restore it from Deleted boards.` : "People with access can open it again."}
      action={confirm.action === "delete" ? "delete" : "restore"} issue={issue} pending={pending}
      onCancel={() => { if (!unconfirmed) leave(); }} onConfirm={() => { void write(Boolean(unconfirmed)); }}
      onRetry={unconfirmed ? () => { void write(false); } : undefined} />}
  </section>;
}
