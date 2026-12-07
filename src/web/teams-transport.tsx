import { flushSync } from "react-dom";
import { connectorEndpointGeometryGroups, selectionGeometryInputGroups } from "../board-content/connector-geometry.js";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { decodeTeamsFrame, dualProofProfile, revision, snapshotSchema } from "../collaboration/teams-protocol.js";
import { z } from "zod";
import { translateSelection } from "../board-content/selection-geometry.js";
import { projectLegacyStickyGeometry, resizeStickyFromCorner } from "../board-content/sticky-geometry.js";
import { validateStickyText } from "../board-content/sticky-text.js";
import { fitsTextLayoutV1, projectMixedResizeV1, textLayoutVersion, type TextLayoutV1 } from "../board-content/text-layout-v1.js";
import { TeamsCanvasSessionView, type PendingGeometry, type GeometryDraftBox, type PhoneChromeActions, type PendingTeamsMove, type TeamsConnectorAction, type TeamsGroupEdit, type TeamsMove, type TeamsResize } from "./teams-canvas.js";
import { createTeamsSession, type TeamsSessionView } from "./teams-session.js";
import { ToolIcon } from "./board-tool-icon.js";

type Scope = { boardId: string; teamId: string; csrf: string; boardShell?: boolean; cameraKey?: string | undefined;
  inviteOpen?: boolean; onOpenObjects?: () => void; phoneActions?: PhoneChromeActions };
type Layouts = ReadonlyMap<string, TextLayoutV1>;
type TextProjector = Parameters<typeof projectMixedResizeV1>[3];
type TextProjection = { layouts: Layouts; shape?: TextProjector };
type View = { state: TeamsSessionView; layouts?: Layouts; shape?: TextProjector };
type StickyColour = "yellow" | "pink" | "blue" | "green" | "orange" | "purple";
type PresenceParticipant = Extract<NonNullable<ReturnType<typeof decodeTeamsFrame>>,
  { type: "presence.changed" }>["participants"][number];
type LeasePresence = Extract<NonNullable<ReturnType<typeof decodeTeamsFrame>>, { type: "lease.changed" }>;
type MoveStatus = "idle" | "pending" | "unknown" | "committed" | "conflict" | "expired";
type HistoryDirection = "Undo" | "Redo";
type ActivityOutcome = "Saving…" | "Awaiting confirmation" | "Saved" | "Save failed";
type ActivityRow = { id: string; summary: string; outcome: ActivityOutcome; time: number };
type HistoryEntry = { id: string; ids: string[]; fields: string[]; groupEdit: boolean; creation: boolean; summary: string };
type MoveCommand = {
  contract: "teams-v1"; boardId: string; operationId: string; expectedBoardRevision: string;
  action: TeamsConnectorAction | { kind: "transform-selection"; ids: string[]; transform: { type: "translate"; dx: number; dy: number } |
    { type: "resize"; anchor: { x: number; y: number }; scale: number } } |
    { kind: "undo" | "redo"; historyActionId: string } | { kind: "replace-text"; id: string; text: string } |
    { kind: "create-sticky"; id: string; text: string; position: { x: number; y: number }; colour: StickyColour } |
    { kind: "set-sticky-colour"; id: string; colour: StickyColour } |
    { kind: "create-object"; id: string; kindOfObject: "text"; text: string; position: { x: number; y: number }; width: number } |
    { kind: "duplicate"; ids: string[]; newIds: { sourceId: string; newId: string }[] } | { kind: "delete"; ids: string[] };
  preconditions: { id: string; field: string; revision: string; head: string }[];
};
type PendingMove = { command: MoveCommand; ids: string[]; cursor?: string; sending: boolean;
  draftBoxes?: PendingGeometry["boxes"];
  fields: string[]; groupEdit: boolean; historyActionId?: string; history?: { direction: HistoryDirection; entry: HistoryEntry } };
function activitySummary({ command: { action }, ids, history }: PendingMove) {
  const targets = ids.length === 1 ? "1 object" : `${ids.length} objects`;
  switch (action.kind) {
    case "transform-selection": return `${action.transform.type === "translate" ? "Moved" : "Resized"} ${targets}`;
    case "delete": return `Deleted ${targets}`;
    case "duplicate": return `Duplicated ${targets}`;
    case "replace-text": return "Edited object text";
    case "create-object": return "Created text";
    case "create-sticky": return "Created sticky";
    case "set-sticky-colour": return "Changed sticky colour";
    case "create-connector": return "Created connector";
    case "reorder-connector": return "Brought connector to front";
    case "edit-connector": {
      const { change } = action;
      if (change.field !== "appearance") return `Changed connector ${change.field}`;
      const fields = [
        [change.width, "width"], [change.style, "style"], [change.startTip, "start tip"],
        [change.endTip, "end tip"], [change.lineJumps, "line jumps"],
      ].filter(([value]) => value !== undefined).map(([, label]) => label);
      return `Changed connector ${fields.join(", ") || "appearance"}`;
    }
    case "undo": return history ? `Undid board action · ${history.entry.summary}` : "Undid board action";
    case "redo": return history ? `Redid board action · ${history.entry.summary}` : "Redid board action";
  }
}
const leaseReply = z.object({
  objectId: z.uuid(), proof: z.object({ leaseId: z.uuid(), token: z.string().min(1).max(128),
    connectionId: z.string().min(1), writerEpoch: revision }),
  serverTime: z.iso.datetime({ offset: true }), expiresAt: z.iso.datetime({ offset: true }),
});
type Lease = z.infer<typeof leaseReply>["proof"];
type EditorPhase = "opening" | "ready" | "lost" | "releasing";
type Draft = {
  target: string; text: string; original: string; phase: EditorPhase;
  sticky: boolean; fullScreen: boolean;
  precondition: MoveCommand["preconditions"][number]; boardRevision: string;
  competingEditor?: string | undefined;
  proof?: Lease | undefined; renewal?: ReturnType<typeof setTimeout> | undefined;
  autosave?: ReturnType<typeof setTimeout> | undefined;
  editedAt?: number | undefined; composing?: boolean | undefined; finishing?: boolean | undefined;
  rejectedText?: string | undefined; discarding?: boolean | undefined; interruptedComposition?: boolean | undefined;
};
type Creation = { position: { x: number; y: number }; text: string; sticky?: boolean; fullScreen?: boolean; editedAt?: number };
const usesOwnScreenEditor = () => innerWidth <= 599 || (innerWidth <= 900 && innerHeight <= 500);
const outcome = z.object({
  operationId: z.uuid(), eventCursor: revision, status: z.enum(["committed", "already-committed"]),
  affectedIds: z.array(z.uuid()), historyActionId: z.uuid().optional(),
});

async function requestGrant(endpoint: string, csrf: string, scope: AbortSignal) {
  const request = new AbortController();
  const signal = AbortSignal.any([scope, request.signal]);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(endpoint + "/tabs", { method: "POST", credentials: "same-origin",
          headers: { "x-csrf-token": csrf }, signal });
        return { status: response.status, grant: response.ok ? await response.json() as unknown : undefined };
      })(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          request.abort();
          reject(new Error("teams_tab_grant_timeout"));
        }, 4_000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

async function projectText(snapshot: NonNullable<TeamsSessionView["snapshot"]>): Promise<TextProjection | undefined> {
  if (snapshot.textLayoutVersion !== textLayoutVersion) return undefined;
  const texts = snapshot.objects.filter((object) => object.kind === "text");
  if (!texts.length) return { layouts: new Map() };
  const { loadTextLayoutV1, fitsTextLayoutV1 } = await import("./text-layout-v1-entry.js");
  const layout = await loadTextLayoutV1();
  const result = new Map<string, TextLayoutV1>();
  for (const text of texts) {
    const shaped = layout(text.text, text.width);
    if (!shaped || shaped.height !== text.height || !fitsTextLayoutV1(text, shaped) ||
        text.canonicalLines?.length !== shaped.lines.length ||
        !shaped.lines.every(({ start, end }, index) => {
          const claimed = text.canonicalLines?.[index];
          return claimed?.[0] === start && claimed[1] === end;
        })) return undefined;
    result.set(text.id, shaped);
  }
  return { layouts: result, shape: layout };
}

function transformInputHeads(snapshot: NonNullable<TeamsSessionView["snapshot"]>, ids: readonly string[]) {
  const members = new Set(ids);
  const linked = snapshot.connectors.filter(({ start, end }) =>
    [start, end].some(endpoint => endpoint.kind === "attached" && ids.includes(endpoint.objectId)));
  for (const { start, end } of linked)
    for (const endpoint of [start, end]) if (endpoint.kind === "attached") members.add(endpoint.objectId);
  return JSON.stringify([snapshot.board.lifecycleRevision, [
    ...snapshot.objects.filter(({ id }) => members.has(id)), ...linked,
  ].map(({ id, fields }) => JSON.stringify([id, fields.map(({ field, revision, head }) =>
    JSON.stringify([field, revision, head])).sort()])).sort()]);
}

function fitResize(snapshot: NonNullable<TeamsSessionView["snapshot"]>,
  resize: TeamsResize, shape?: TextProjector) {
  const ids = "ids" in resize ? resize.ids : [resize.id];
  const members = ids.map((id) => snapshot.objects.find((object) => object.id === id));
  if (members.some((object) => !object)) return { scale: 1, objects: null };
  const objects = members.filter((object) => object !== undefined)
    .map(({ admission, ...object }) => ({ ...object, ...(admission ? { admission } : {}) }));
  const project = (scale: number) => projectMixedResizeV1(objects, resize.anchor, scale, shape ?? (() => null));
  let scale = resize.scale;
  let projected = project(scale);
  if (!projected) {
    // Find a common legal scale between the requested size and the current cut.
    let valid = 1, rejected = scale;
    for (let i = 0; i < 12; i++) {
      const middle = (rejected + valid) / 2;
      if (project(middle)) valid = middle;
      else rejected = middle;
    }
    scale = valid;
    projected = project(scale);
  }
  const changed = projected?.some((object, index) => {
    const { x, y, width, height } = objects[index]!;
    return object.x !== x || object.y !== y || object.width !== width || object.height !== height;
  });
  return changed ? { scale, objects: projected } : { scale: 1, objects: null };
}

export function TeamsBoardTransport(scope: Scope) {
  return <ConnectedTeamsBoard key={JSON.stringify([scope.boardId, scope.teamId, scope.csrf])} {...scope} />;
}

function ConnectedTeamsBoard({ boardId, teamId, csrf, boardShell, inviteOpen, onOpenObjects, cameraKey, phoneActions }: Scope) {
  const [view, show] = useState<View>({ state: { status: "awaiting-ready", snapshot: null } });
  const [stagedMove, showStagedMove] = useState(false);
  const [moveProjection, showMoveProjection] = useState<PendingTeamsMove>();
  const [pendingGeometry, showPendingGeometry] = useState<PendingGeometry>();
  const [resizeLimitNotice, showResizeLimitNotice] = useState("");
  const [committedSize, showCommittedSize] = useState("");
  const [geometryDraft, showGeometryDraft] = useState<{
    kind: "Bend" | "Move" | "Resize"; stale: boolean; boxes?: readonly GeometryDraftBox[] | undefined;
  } | null>(null);
  const geometryRetry = useRef<HTMLButtonElement>(null);
  const geometryActions = useRef<{ retry(): void; discard(): void } | undefined>(undefined);
  useEffect(() => {
    if (geometryDraft?.kind === "Bend" && !geometryDraft.stale && view.state.status === "ready") geometryRetry.current?.focus();
  }, [geometryDraft, view.state.status]);
  const [participants, showParticipants] = useState<PresenceParticipant[]>([]);
  const [remoteLeases, showRemoteLeases] = useState<Map<string, LeasePresence>>(() => new Map());
  const publishCursor = useRef<((cursor: { x: number; y: number } | null) => void) | undefined>(undefined);
  const [moveStatus, showMove] = useState<MoveStatus>("idle");
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [activityOpen, setActivityOpen] = useState(false);
  const activityDialog = useRef<HTMLDialogElement>(null);
  const activityInvoker = useRef<HTMLElement | null>(null);
  const activityVisible = activityOpen && view.state.status === "ready" && !inviteOpen;
  useEffect(() => {
    const dialog = activityDialog.current;
    if (!activityVisible || !dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.open = true;
    return () => {
      if (typeof dialog.close === "function") dialog.close();
      const invoker = activityInvoker.current;
      if (invoker?.isConnected) invoker.focus();
    };
  }, [activityVisible]);
  const [operationLabel, labelOperation] = useState<"Move" | "Resize" | "Edit" | "Connector" | "Create text" | "Create sticky" | "Change colour" | "Duplicate" | "Delete" | HistoryDirection>("Move");
  const [availability, showHistory] = useState({ Undo: false, Redo: false });
  const [editorNotice, showEditorNotice] = useState("");
  const [draft, showDraft] = useState<{ target: string; text: string; phase: EditorPhase; competingEditor?: string | undefined;
    finishing?: boolean | undefined; dirty: boolean; sticky: boolean; fullScreen: boolean } | null>(null);
  const [creation, setCreation] = useState<Creation | null>(null);
  const currentCreation = useRef<Creation | null>(null);
  const showCreation = useCallback((next: Creation | null) => {
    currentCreation.current = next;
    setCreation(next);
  }, []);
  const creationComposing = useRef(false);
  const creationInterrupted = useRef(false);
  const creationFinishing = useRef(false);
  const creationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [creationError, showCreationError] = useState(false);
  const [rejectedCreation, setRejectedCreation] = useState<string | null>(null);
  const creationInput = useRef<HTMLTextAreaElement>(null);
  const narrowSticky = Boolean(boardShell && (creation?.fullScreen || draft?.fullScreen) && view.state.status === "ready");
  const mobileDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = mobileDialog.current;
    if (!narrowSticky || !dialog) return;
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const board = dialog.parentElement;
    const viewport = window.visualViewport;
    const measure = () => {
      dialog.style.setProperty("--visual-viewport-width", `${viewport?.width ?? innerWidth}px`);
      dialog.style.setProperty("--visual-viewport-height", `${viewport?.height ?? innerHeight}px`);
      dialog.style.setProperty("--visual-viewport-left", `${viewport?.offsetLeft ?? 0}px`);
      dialog.style.setProperty("--visual-viewport-top", `${viewport?.offsetTop ?? 0}px`);
    };
    measure();
    window.addEventListener("resize", measure);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.open = true;
    return () => {
      if (typeof dialog.close === "function" && dialog.open) dialog.close();
      else dialog.open = false;
      window.removeEventListener("resize", measure);
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      queueMicrotask(() => {
        if (document.activeElement !== document.body || dialog.open) return;
        const returnTarget = invoker?.isConnected && invoker !== document.body ? invoker : board?.querySelector<HTMLElement>(
          '[data-canvas-selection][aria-pressed="true"], [data-testid="canvas"]',
        );
        returnTarget?.focus();
      });
    };
  }, [narrowSticky]);
  const createText = useRef<((action: Extract<MoveCommand["action"], { kind: "create-object" }>,
    displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const creationGeneration = useRef(0);
  const writeSticky = useRef<((action: Extract<MoveCommand["action"], { kind: "create-sticky" | "set-sticky-colour" }>,
    displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const connectorCommand = useRef<((action: TeamsConnectorAction, displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const creating = creation !== null;
  useEffect(() => {
    if (creating && view.state.status === "ready" && !inviteOpen) creationInput.current?.focus({ preventScroll: true });
  }, [creating, inviteOpen, view.state.status]);
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const retry = useRef<(() => void) | undefined>(undefined);
  const movement = useRef<((move: TeamsMove, displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const resizeSelection = useRef<((resize: TeamsResize, displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const groupEditSelection = useRef<((edit: TeamsGroupEdit, displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const retryMove = useRef<(() => void) | undefined>(undefined);
  const replayHistory = useRef<((direction: HistoryDirection, displayed: TeamsSessionView["snapshot"]) => void) | undefined>(undefined);
  const editor = useRef<{
    open(id: string, displayed: TeamsSessionView["snapshot"], initialText?: string): void;
    composition(active: boolean): void;
    change(text: string): void; discard(): void; save(): void; finish(explicit?: boolean): void; retry(): void;
  } | undefined>(undefined);
  const draftPhase = draft?.phase;
  const finishingDraft = draft?.finishing;
  useEffect(() => {
    if (view.state.status === "ready" && draftPhase === "ready" && !finishingDraft && !inviteOpen && document.activeElement !== draftInput.current) draftInput.current?.focus({ preventScroll: true });
  }, [draftPhase, finishingDraft, inviteOpen, view.state.status]);
  useLayoutEffect(() => {
    if (!boardShell || view.state.status !== "ready") return;
    const input = creation && !creation.sticky ? creationInput.current : draft && !draft.sticky ? draftInput.current : null;
    if (!input) return;
    input.style.height = "0px";
    input.style.height = `${Math.max(24, input.scrollHeight + input.offsetHeight - input.clientHeight)}px`;
  }, [boardShell, creation, draft, view.state]);
  useEffect(() => {
    const controller = new AbortController();
    const scope = { boardId, teamId };
    const endpoint = "/api/teams/v1/boards/" + encodeURIComponent(boardId);
    let session: ReturnType<typeof createTeamsSession> | undefined;
    let socket: WebSocket | undefined;
    let latestSocket: WebSocket | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let disposeSocket: (() => void) | undefined;
    let pending = false;
    let intent: PendingMove | undefined;
    const track = (id: string, summary: string, outcome: ActivityOutcome) => {
      if (!boardShell || controller.signal.aborted) return;
      const row = { id, summary, outcome, time: Date.now() };
      setActivity((rows) => [row, ...rows.filter((entry) => entry.id !== id)].slice(0, 40));
    };
    const trackMove = (operation: PendingMove, outcome: ActivityOutcome) =>
      track(operation.command.operationId, activitySummary(operation), outcome);
    let retainedGeometry: PendingMove | undefined;
    let geometryInvoker: HTMLElement | null = null;
    let editing: Draft | undefined;
    let coalesced: ({ kind: "move"; move: TeamsMove } | { kind: "resize"; resize: TeamsResize; ids: string[] }) &
      { snapshot: NonNullable<TeamsSessionView["snapshot"]>; timer: ReturnType<typeof setTimeout> } | undefined;
    const clearCoalesced = () => {
      clearTimeout(coalesced?.timer);
      coalesced = undefined;
      showStagedMove(false);
      showMoveProjection(undefined);
    };

    const history = { Undo: [] as HistoryEntry[], Redo: [] as HistoryEntry[] };
    const renderDraft = () => showDraft(editing && !editing.discarding ? { target: editing.target, text: editing.text, phase: editing.phase,
      competingEditor: editing.competingEditor, finishing: editing.finishing,
      dirty: editing.text !== editing.original, sticky: editing.sticky, fullScreen: editing.fullScreen } : null);
    const interruptComposition = (local: Draft | undefined) => {
      if (!local?.composing) return;
      local.composing = false;
      local.interruptedComposition = true;
      clearTimeout(local.autosave);
    };
    const loseDraft = () => {
      if (!editing) return;
      interruptComposition(editing);
      clearTimeout(editing.renewal);
      clearTimeout(editing.autosave);
      editing.proof = undefined;
      editing.competingEditor = undefined;
      if (editing.discarding || (editing.text === editing.original && !intent)) editing = undefined;
      else editing.phase = "lost";
      renderDraft();
    };
    let version = 0;
    const clear = (status: TeamsSessionView["status"]) => {
      showParticipants([]);
      showRemoteLeases(new Map());
      if (status !== "resnapshot") publishCursor.current = undefined;
      interruptComposition(editing);
      if (creationComposing.current) {
        creationComposing.current = false;
        creationInterrupted.current = true;
        clearTimeout(creationTimer.current);
      }
      version++;
      showMoveProjection(undefined);
      showResizeLimitNotice("");
      showCommittedSize("");
      if (status === "invalidated") {
        setActivity([]);
        setActivityOpen(false);
      }
      show({ state: { status, snapshot: null } });
    };
    const start = async () => {
      if (pending || socket || controller.signal.aborted) return;
      pending = true;
      clear("awaiting-ready");
      try {
        if (!session) {
          const response = await requestGrant(endpoint, csrf, controller.signal);
          if (controller.signal.aborted) return;
          if (response.status !== 201) { clear(response.status >= 500 ? "reconnect" : "invalidated"); return; }
          session = createTeamsSession(scope, response.grant);
          if (session.view().status === "invalidated") { clear("invalidated"); return; }
        }
        if (controller.signal.aborted) return;
        const current = session;
        const url = new URL("/ws/teams/v1/boards/" + encodeURIComponent(boardId), location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(url, [dualProofProfile, "commonfield-csrf." + csrf]);
        socket = latestSocket = ws;
        let handle: symbol | null = null;
        let limit: ReturnType<typeof setTimeout> | undefined;
        let heartbeat: ReturnType<typeof setTimeout> | undefined;
        let waitingForPong = false;
        let refreshing = false;
        let requestedRefresh = 0;
        const connectionAbort = new AbortController();
        const active = () => !controller.signal.aborted && socket === ws;
        disposeSocket = () => {
          connectionAbort.abort();
          clearTimeout(deadline);
          clearTimeout(limit);
          clearTimeout(heartbeat);
          ws.close();
        };
        const stop = (terminal = false) => {
          // A local error may retire the socket before its policy close arrives.
          // The last generation still owns that denial until a replacement starts.
          if (!active() && (!terminal || controller.signal.aborted || latestSocket !== ws)) return;
          if (terminal) { latestSocket = undefined; session = undefined; }
          socket = undefined;
          if (handle) {
            if (terminal) current.invalidate(handle);
            else current.close(handle);
          }
          clear(terminal ? "invalidated" : "reconnect");
          if (coalesced) clearCoalesced();
          if (terminal) {
            clearTimeout(editing?.renewal);
            clearTimeout(editing?.autosave);
            clearTimeout(creationTimer.current);
            editing = undefined;
            intent = undefined;
            setActivity([]);
            setActivityOpen(false);
            retainedGeometry = undefined;
            geometryInvoker = null;
            history.Undo.length = 0;
            history.Redo.length = 0;
            creationGeneration.current++;
            showDraft(null);
            showCreation(null);
            showGeometryDraft(null);
            showMove("idle");
            showHistory({ Undo: false, Redo: false });
            showEditorNotice("");
          } else {
            if (intent) showMove("unknown");
            if (intent) trackMove(intent, "Awaiting confirmation");
            clearTimeout(creationTimer.current);
            loseDraft();
          }
          disposeSocket?.();
          disposeSocket = undefined;
        };
        const schedulePing = (delay: number) => {
          heartbeat = setTimeout(() => {
            if (!active()) return;
            waitingForPong = true;
            heartbeat = setTimeout(stop, 6_000);
            try { ws.send('{"type":"ping"}'); }
            catch { stop(); }
          }, delay);
        };
        deadline = setTimeout(stop, 4_000);
        let shape: TextProjector | undefined;
        // Overlay absolute geometry only while the current cut still carries
        // the command's input heads. An unrelated cut can safely keep it.
        const geometryFor = (operation: PendingMove | undefined, snapshot: TeamsSessionView["snapshot"]): PendingGeometry | undefined => {
          if (!boardShell || !operation || !snapshot ||
              snapshot.board.lifecycleRevision !== operation.command.expectedBoardRevision ||
              (operation.cursor !== undefined && BigInt(snapshot.eventCursor) >= BigInt(operation.cursor))) return;
          const action = operation.command.action;
          const connector = action.kind === "edit-connector" && action.change.field !== "appearance"
            ? action : undefined;
          if (!operation.draftBoxes?.length && !connector) return;
          const targets = [...snapshot.objects, ...snapshot.connectors];
          if (!operation.command.preconditions.every((head) => targets.find(({ id }) => id === head.id)?.fields
            .some(({ field, revision, head: key }) => field === head.field && revision === head.revision && key === head.head))) return;
          return { boxes: operation.draftBoxes, connector };
        };
        const publish = (state: TeamsSessionView, projection: TextProjection) => {
          shape = projection.shape;
          show({ state, ...projection });
          showPendingGeometry(geometryFor(intent, state.snapshot));
          showMoveProjection((previous) => previous?.snapshot === state.snapshot ? previous : undefined);
          if (coalesced && state.snapshot !== coalesced.snapshot) {
            const ids = coalesced.kind === "move" ? coalesced.move.ids : coalesced.ids;
            if (state.snapshot && transformInputHeads(state.snapshot, ids) === transformInputHeads(coalesced.snapshot, ids)) {
              coalesced.snapshot = state.snapshot;
              if (coalesced.kind === "move") showMoveProjection({ snapshot: state.snapshot, move: coalesced.move });
            } else {
              clearCoalesced();
              showMove("conflict");
            }
          }
          if (editing && state.snapshot && !state.snapshot.objects.some(({ id }) => id === editing?.target)) loseDraft();
          if (intent?.cursor && state.snapshot && BigInt(state.snapshot.eventCursor) >= BigInt(intent.cursor)) {
            if (intent.history) {
              const { direction, entry } = intent.history;
              history[direction].pop();
              history[direction === "Undo" ? "Redo" : "Undo"].push(entry);
            } else {
              history.Redo.length = 0;
              if (intent.historyActionId) history.Undo.push({ id: intent.historyActionId, ids: intent.ids,
                fields: intent.command.action.kind === "create-object" ? ["lifecycle", "position", "size", "text"] : intent.fields,
                groupEdit: intent.groupEdit || intent.command.action.kind === "create-connector" || intent.command.action.kind === "create-sticky",
                creation: intent.command.action.kind === "create-object", summary: activitySummary(intent) });
            }
            showHistory({ Undo: history.Undo.length > 0, Redo: history.Redo.length > 0 });
            const committed = intent;
            const action = committed.command.action;
            intent = undefined;
            let summary = activitySummary(committed);
            if (action.kind === "transform-selection" && action.transform.type === "resize") {
              const objects = state.snapshot.objects.filter(({ id }) => action.ids.includes(id));
              if (objects.length === action.ids.length) {
                const width = Math.max(...objects.map(({ x, width }) => x + width)) - Math.min(...objects.map(({ x }) => x));
                const height = Math.max(...objects.map(({ y, height }) => y + height)) - Math.min(...objects.map(({ y }) => y));
                const dimensions = `Size ${width} by ${height}`;
                showCommittedSize(dimensions);
                summary += ". " + dimensions;
              } else showCommittedSize("");
            }
            track(committed.command.operationId, summary, "Saved");
            showMove("committed");
            if (action.kind === "replace-text") {
              if (boardShell) settleEdit(state.snapshot, action.text, committed);
              else void discardDraft();
            }
            if (action.kind === "create-object" || action.kind === "create-sticky")
              settleCreation(state.snapshot, action.text, { id: action.id, head: committed.historyActionId });
          }
          if (boardShell && editing?.phase === "ready" && state.status === "ready") scheduleEdit(editing);
        };
        const snapshotDiagnostic = (category: string) => {
          if ((window as Window & { __u2SnapshotDiagnostic?: boolean }).__u2SnapshotDiagnostic)
            console.info(`u2-snapshot-client:${category}`);
        };
        const refresh = async (stamp: number) => {
          snapshotDiagnostic("fetch-call");
          const response = await fetch(endpoint + "/snapshot", { credentials: "same-origin", signal: connectionAbort.signal });
          snapshotDiagnostic(`headers-${response.status}`);
          if ([401, 403, 404].includes(response.status)) { stop(true); return; }
          if (!active() || stamp !== version || !handle) { snapshotDiagnostic("obsolete-headers"); return; }
          if (!response.ok) { stop(); return; }
          snapshotDiagnostic("decode-start");
          const decoded = snapshotSchema.safeParse(await response.json());
          snapshotDiagnostic(decoded.success ? "decode-ok" : "decode-invalid");
          if (decoded.success) snapshotDiagnostic("project-start");
          const layouts = decoded.success ? await projectText(decoded.data) : undefined;
          snapshotDiagnostic(layouts ? "project-ok" : "project-unavailable");
          if (!active() || stamp !== version) { snapshotDiagnostic("obsolete-projection"); return; }
          if (!decoded.success || !layouts || !current.installSnapshot(handle, decoded.data, true)) {
            snapshotDiagnostic("install-refused");
            stop(current.view().status === "invalidated");
            return;
          }
          snapshotDiagnostic("install-ok");
          publish(current.view(), layouts);
        };
        const rememberCommit = (operation: PendingMove, input: unknown) => {
          const result = outcome.safeParse(input);
          if (!active() || intent !== operation || !result.success ||
              result.data.operationId !== operation.command.operationId) return false;
          const ids = result.data.affectedIds;
          if (ids.length !== operation.ids.length || new Set(ids).size !== ids.length ||
              !ids.every((id) => operation.ids.includes(id))) return false;
          operation.cursor = result.data.eventCursor;
          if (result.data.historyActionId) operation.historyActionId = result.data.historyActionId;
          // A receipt acknowledges the operation. Refresh or consume the
          // canonical event before reporting the visible move as committed.
          void requestSnapshot();
          return true;
        };
        const recoverReceipt = async (operation: PendingMove) => {
          const response = await fetch(endpoint + "/receipts/" + operation.command.operationId, {
            credentials: "same-origin", signal: AbortSignal.any([connectionAbort.signal, AbortSignal.timeout(5_000)]),
          });
          // Receipt 404 also covers a different receipt scope. Only explicit
          // authentication loss is terminal on this route.
          if (response.status === 401) stop(true);
          if (!response.ok || !active() || intent !== operation) return "unknown";
          const body: unknown = await response.json();
          if (!active() || intent !== operation) return "unknown";
          const absent = z.object({ state: z.literal("not-recorded"), operationId: z.uuid() }).safeParse(body);
          if (absent.success && absent.data.operationId === operation.command.operationId) return "not-recorded";
          const receipt = z.object({ state: z.literal("committed"), receiptKind: z.literal("object-command"),
            outcome: z.unknown() }).safeParse(body);
          return receipt.success && rememberCommit(operation, receipt.data.outcome) ? "committed" : "unknown";
        };
        const postLease = async (local: Draft, action: "acquire" | "renew" | "release") => {
          if (!handle || !active()) return null;
          let pendingLease: Promise<Response> | undefined;
          let connection: { connectionId: string; writerEpoch: string } | undefined;
          current.handoff(handle, ({ tabProof, connectionId, writerEpoch }) => {
            connection = { connectionId, writerEpoch };
            pendingLease = fetch(endpoint + "/leases", {
              method: "POST", credentials: "same-origin",
              headers: { "content-type": "application/json", "x-csrf-token": csrf },
              body: JSON.stringify({ action, tabProof, objectId: local.target, ...(local.proof ? { proof: local.proof } : {}) }),
              signal: AbortSignal.any([connectionAbort.signal, AbortSignal.timeout(5_000)]),
            });
            return undefined;
          });
          if (!pendingLease || !connection) return null;
          const response = await pendingLease;
          if (response.status === 401) stop(true);
          return { response, connection };
        };
        const requestLease = async (local: Draft, action: "acquire" | "renew") => {
          const result = await postLease(local, action);
          if (!result) return null;
          const { response, connection } = result;
          if (action === "acquire" && response.status === 409 && active() && editing === local) {
            const conflict = z.object({ code: z.literal("lease_conflict"), ownerDisplayName: z.string().min(1).max(200) })
              .safeParse(await response.json().catch(() => null));
            if (conflict.success && active() && editing === local) local.competingEditor = conflict.data.ownerDisplayName;
          }
          if (!response.ok || !active() || editing !== local) return null;
          const grant = leaseReply.safeParse(await response.json());
          if (!grant.success || grant.data.objectId !== local.target || grant.data.proof.connectionId !== connection.connectionId ||
              grant.data.proof.writerEpoch !== connection.writerEpoch) return null;
          return grant.data;
        };
        const armLease = (local: Draft, grant: NonNullable<Awaited<ReturnType<typeof requestLease>>>) => {
          const ttl = Date.parse(grant.expiresAt) - Date.parse(grant.serverTime);
          if (!active() || editing !== local || ttl <= 10_000 || ttl > 30_000) return false;
          local.competingEditor = undefined;
          local.proof = grant.proof;
          local.phase = "ready";
          local.renewal = setTimeout(() => {
            void requestLease(local, "renew").then((renewed) => {
              if (editing === local && local.phase === "ready" && (!renewed || !armLease(local, renewed))) loseDraft();
            }, () => { if (editing === local && local.phase === "ready") loseDraft(); });
          }, 10_000);
          renderDraft();
          return true;
        };
        const discardDraft = async () => {
          const local = editing;
          if (!local || local.phase === "releasing") return;
          clearTimeout(local.renewal);
          clearTimeout(local.autosave);
          local.phase = "releasing";
          renderDraft();
          const status = local.proof
            ? (await postLease(local, "release").catch(() => null))?.response.status
            : 204;
          if (editing !== local || !active()) return;
          if (status !== 204) showEditorNotice(status && status >= 400 && status < 500
            ? "Editing access release was refused."
            : "Editing access release could not be confirmed.");
          editing = undefined;
          renderDraft();
        };
        const send = async (operation: PendingMove, explicitRetry = false) => {
          if (!active() || !handle || intent !== operation || operation.sending) return;
          if (operation.cursor !== undefined) { void requestSnapshot(); return; }
          const action = operation.command.action;
          if (explicitRetry && (action.kind === "create-sticky" || action.kind === "set-sticky-colour")) {
            operation.sending = true;
            try {
              if (await recoverReceipt(operation).catch(() => "unknown") !== "not-recorded" ||
                  !active() || intent !== operation) return;
            } finally { operation.sending = false; }
          }
          let lease = action.kind === "replace-text" ? editing?.proof : undefined;
          let settleRemoved = false;
          if (action.kind === "replace-text" && !lease) {
            operation.sending = true;
            try {
              const receipt = await recoverReceipt(operation).catch(() => "unknown");
              if (receipt === "committed" || !active() || intent !== operation) return;
              const local = editing;
              const { status, snapshot } = current.view();
              if (receipt === "not-recorded" && explicitRetry && local?.target === action.id &&
                  status === "ready" && snapshot) {
                const live = snapshot.objects.some(({ id }) => id === action.id);
                settleRemoved = !live &&
                  snapshot.deleted.some(({ id, kind }) => id === action.id && (kind === "text" || kind === "sticky"));
                if (live) {
                  const grant = await requestLease(local, "acquire").catch(() => null);
                  if (!active() || intent !== operation || editing !== local) return;
                  if (grant && armLease(local, grant)) lease = grant.proof;
                  else renderDraft();
                }
              }
              // Absence alone is not final. Send the same binding to the
              // ordered command route, which can replay or refuse without a lease.
              if (!lease && !settleRemoved) {
                trackMove(operation, "Awaiting confirmation");
                showMove("unknown");
                return;
              }
            } finally {
              operation.sending = false;
            }
          }
          let response: Promise<Response> | undefined;
          if (!current.handoff(handle, ({ tabProof }) => {
            response = fetch(endpoint + "/commands", {
              method: "POST", credentials: "same-origin",
              headers: { "content-type": "application/json", "x-csrf-token": csrf },
              body: JSON.stringify({ ...operation.command, tabProof, ...(lease ? { leases: [lease] } : {}) }),
              signal: AbortSignal.any([connectionAbort.signal, AbortSignal.timeout(5_000)]),
            });
            return undefined;
          }) || !response) return;
          operation.sending = true;
          showPendingGeometry(geometryFor(operation, current.view().snapshot));
          trackMove(operation, "Saving…");
          showMove("pending");
          try {
            const reply = await response;
            if (reply.status === 401) stop(true);
            if (!active() || intent !== operation) return;
            if (reply.ok && rememberCommit(operation, await reply.json())) return;
            if (reply.status === 409 || reply.status === 410 || reply.status === 422) {
              const expired = operation.history && reply.status === 410 &&
                z.object({ code: z.literal("history_expired") }).safeParse(await reply.json().catch(() => null)).success;
              if (!active() || intent !== operation) return;
              intent = undefined;
              showMoveProjection(undefined);
              trackMove(operation, "Save failed");
              const action = operation.command.action;
              const retainedKind = action.kind === "edit-connector" && action.change.field !== "appearance" && action.change.bends?.length ? "Bend" :
                boardShell && action.kind === "transform-selection" ? (action.transform.type === "resize" ? "Resize" : "Move") : undefined;
              if (retainedKind) {
                retainedGeometry = operation;
                showGeometryDraft({ kind: retainedKind, stale: false, boxes: operation.draftBoxes });
                showMove("idle");
                void requestSnapshot();
                return;
              }
              if (expired && operation.history) {
                const { direction, entry } = operation.history;
                if (history[direction].at(-1) === entry) history[direction].pop();
                showHistory({ Undo: history.Undo.length > 0, Redo: history.Redo.length > 0 });
              }
              showMove(expired ? "expired" : "conflict");
              if (action.kind === "create-object" || action.kind === "create-sticky") setRejectedCreation(action.text);
              if (action.kind === "replace-text") {
                if (boardShell && reply.status === 422 && editing?.target === action.id && editing.phase === "ready") {
                  editing.rejectedText = action.text;
                  editing.finishing = false;
                  showEditorNotice("Not saved. Edit this draft and try again.");
                  renderDraft();
                  scheduleEdit(editing);
                } else loseDraft();
              }
              void requestSnapshot();
              return;
            }
          } catch {
            // A missing reply is not a rejection or a successful save.
          } finally {
            operation.sending = false;
          }
          if (active() && intent === operation) {
            const recovered = await recoverReceipt(operation).catch(() => "unknown");
            if (recovered !== "committed" && active() && intent === operation) {
              trackMove(operation, "Awaiting confirmation");
              showMove("unknown");
            }
          }
        };
        const queue = (ids: string[], action: MoveCommand["action"], displayed: TeamsSessionView["snapshot"],
          entry?: { direction: HistoryDirection; entry: HistoryEntry }, local?: Draft, compareIds?: string[]) => {
          const { snapshot, status } = current.view();
          if (!active() || !handle || intent || retainedGeometry || coalesced || status !== "ready" || !snapshot || snapshot !== displayed || !ids.length) return;
          const resizing = action.kind === "transform-selection" && action.transform.type === "resize";
          const groupEdit = compareIds !== undefined || entry?.entry.groupEdit === true;
          const isCreation = action.kind === "create-object" || action.kind === "create-sticky" || action.kind === "create-connector";
          const connectorEdit = action.kind === "edit-connector";
          const fields = isCreation ? [] : action.kind === "set-sticky-colour" ? ["colour"] : action.kind === "reorder-connector" ? ["zOrderKey"] : connectorEdit ? (
            action.change.field === "appearance" ? Object.keys(action.change).filter((field) => field !== "field") :
              action.change.field === "route" ? ["route", "bends"] : action.change.bends === undefined ? ["endpoints"] : ["endpoints", "bends"]
          ) : local ? ["text"] : entry?.entry.fields ?? (resizing ? ["position", "size"] : ["position"]);
          const compared = compareIds ?? ids;
          const objects = [...snapshot.objects, ...snapshot.connectors];
          const targets = compared.map((id) => objects.find((object) => object.id === id));
          const live = targets.filter((target) => target !== undefined);
          const comparable = entry?.entry.creation && entry.direction === "Redo"
            ? snapshot.deleted.filter((item) => item.kind === "text" && compared.includes(item.id)) : live;
          if (groupEdit && live.length !== compared.length &&
              (!entry || live.length > 0 || !compared.every((id) => snapshot.deleted.some((deleted) => deleted.id === id)))) return;
          const localHeads = local ? [local.precondition] : comparable.flatMap((target) =>
            (target.fields ?? []).filter((head) => head.id === target.id && (groupEdit || fields.includes(head.field))));
          if ((!groupEdit && localHeads.length !== ids.length * fields.length)) return;
          const preconditions = [...localHeads];
          const geometryTargets = new Set<string>();
          const addEndpoint = (end: { kind: string; objectId?: string }) => {
            if (end.kind === "attached" && end.objectId) geometryTargets.add(end.objectId);
          };
          if (action.kind === "create-connector") {
            addEndpoint(action.connector.start);
            addEndpoint(action.connector.end);
          } else if (action.kind === "edit-connector" && action.change.field !== "appearance") {
            const link = snapshot.connectors.find(({ id }) => id === action.id);
            if (!link) return;
            const groups = action.change.field === "route" ? ["endpoints"] : ["route", "bends"].filter((field) => !fields.includes(field));
            preconditions.push(...link.fields.filter(({ field }) => groups.includes(field)));
            addEndpoint(link.start);
            addEndpoint(link.end);
            if (action.change.field === "endpoints") {
              addEndpoint(action.change.start);
              addEndpoint(action.change.end);
            }
          }
          if (action.kind === "transform-selection") {
            for (const id of action.ids) {
              const target = snapshot.objects.find((object) => object.id === id);
              if (!target) return;
              for (const field of selectionGeometryInputGroups(target.kind)) {
                if (preconditions.some((head) => head.id === id && head.field === field)) continue;
                const head = target.fields.find((head) => head.id === id && head.field === field);
                if (!head) return;
                preconditions.push(head);
              }
            }
            for (const link of snapshot.connectors) {
              if (![link.start, link.end].some((end) => end.kind === "attached" && action.ids.includes(end.objectId))) continue;
              preconditions.push(...link.fields.filter(({ field }) => ["endpoints", "route", "bends"].includes(field)));
              addEndpoint(link.start);
              addEndpoint(link.end);
            }
          }
          for (const targetId of geometryTargets) {
            const target = snapshot.objects.find(({ id }) => id === targetId);
            if (!target) return;
            preconditions.push(...target.fields.filter(({ field }) => connectorEndpointGeometryGroups(target.kind).includes(field) &&
              !preconditions.some((head) => head.id === targetId && head.field === field)));
          }
          if (new Set(preconditions.map(({ id, field }) => id + ":" + field)).size !== preconditions.length) return;
          const command: MoveCommand = {
            contract: "teams-v1", boardId, operationId: crypto.randomUUID(),
            expectedBoardRevision: local?.boardRevision ?? snapshot.board.lifecycleRevision,
            action, preconditions,
          };
          labelOperation(local ? "Edit" : entry?.direction ?? (action.kind === "duplicate" ? "Duplicate" :
            action.kind === "delete" ? "Delete" : action.kind === "create-object" ? "Create text" :
              action.kind === "create-sticky" ? "Create sticky" : action.kind === "set-sticky-colour" ? "Change colour" :
              connectorEdit || action.kind === "create-connector" || action.kind === "reorder-connector" ? "Connector" : resizing ? "Resize" : "Move"));
          let draftBoxes: PendingGeometry["boxes"];
          if (boardShell && action.kind === "transform-selection") {
            const members = snapshot.objects.filter((object) => ids.includes(object.id))
              .map(({ admission, ...object }) => ({ ...object, ...(admission ? { admission } : {}) }));
            const transform = action.transform;
            const projected = transform.type === "resize" ?
              projectMixedResizeV1(members, transform.anchor, transform.scale, shape ?? (() => null)) :
              translateSelection(members, { x: transform.dx, y: transform.dy });
            draftBoxes = projected ?? undefined;
          }
          intent = { command, ids: [...ids], fields, groupEdit, sending: false, draftBoxes,
            ...(entry ? { history: entry } : {}) };
          void send(intent).catch(() => { if (active()) showMove("unknown"); });
        };
        connectorCommand.current = (action, displayed) => {
          if (action.kind === "edit-connector" && action.change.field !== "appearance" && action.change.bends?.length)
            geometryInvoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          queue([action.kind === "create-connector" ? action.connector.id : action.id], action, displayed);
        };
        geometryActions.current = {
          retry() {
            const operation = retainedGeometry;
            const { status, snapshot } = current.view();
            if (!operation || !active() || !handle || intent || status !== "ready" || !snapshot) return;
            const command = operation.command;
            if (snapshot.board.lifecycleRevision !== command.expectedBoardRevision ||
                !command.preconditions.every((expected) => [...snapshot.connectors, ...snapshot.objects].some((connector) =>
                  connector.id === expected.id && connector.fields?.some((field) =>
                    field.field === expected.field && field.revision === expected.revision && field.head === expected.head)))) {
              showGeometryDraft((current) => current && { ...current, stale: true });
              return;
            }
            retainedGeometry = undefined;
            intent = operation;
            showGeometryDraft(null);
            void send(operation).catch(() => { if (active()) showMove("unknown"); });
          },
          discard() {
            if (!retainedGeometry) return;
            retainedGeometry = undefined;
            showGeometryDraft(null);
            const invoker = geometryInvoker;
            geometryInvoker = null;
            requestAnimationFrame(() => { if (!controller.signal.aborted && invoker?.isConnected) invoker.focus(); });
          },
        };
        createText.current = (action, displayed) => queue([action.id], action, displayed);
        movement.current = ({ ids, dx, dy }, displayed) => {
          const previous = coalesced;
          if (!active() || intent || !displayed || current.view().snapshot !== displayed ||
              ids.length === 0 || (previous && (previous.kind !== "move" || previous.snapshot !== displayed ||
                ids.length !== previous.move.ids.length || ids.some((id, index) => id !== previous.move.ids[index])))) return;
          const targets = ids.map((id) => displayed.objects.find((item) => item.id === id));
          if (targets.some((item) => !item)) return;
          const objects = targets.filter((item) => item !== undefined)
            .map(({ admission, ...object }) => ({ ...object, ...(admission ? { admission } : {}) }));
          const projected = translateSelection(objects, {
            x: (previous?.move.dx ?? 0) + dx, y: (previous?.move.dy ?? 0) + dy,
          });
          if (!projected) return;
          const move = { ids: [...ids], dx: projected[0]!.x - objects[0]!.x, dy: projected[0]!.y - objects[0]!.y };
          clearTimeout(coalesced?.timer);
          if (move.dx === 0 && move.dy === 0) { clearCoalesced(); return; }
          labelOperation("Move");
          geometryInvoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          showMove("idle");
          showStagedMove(true);
          if (boardShell) showMoveProjection({ snapshot: displayed, move });
          coalesced = { kind: "move", move, snapshot: displayed, timer: setTimeout(() => {
            const base = current.view().snapshot;
            const staged = coalesced?.snapshot;
            clearCoalesced();
            if (!base || !staged || transformInputHeads(base, move.ids) !== transformInputHeads(staged, move.ids)) {
              showMove("conflict"); return;
            }
            queue(move.ids, { kind: "transform-selection", ids: move.ids,
              transform: { type: "translate", dx: move.dx, dy: move.dy } }, base);
          }, 500) };
        };
        resizeSelection.current = (resize, displayed) => {
          const { anchor, scale } = resize;
          const ids = "ids" in resize ? resize.ids : [resize.id];
          if (!active() || !displayed || current.view().snapshot !== displayed || intent || !ids.length) return;
          if (!coalesced && !retainedGeometry) geometryInvoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          showResizeLimitNotice("");
          if (resize.keyboard) {
            const previous = coalesced;
            if (previous && (previous.kind !== "resize" || previous.snapshot !== displayed ||
                previous.resize.anchor.x !== anchor.x || previous.resize.anchor.y !== anchor.y ||
                previous.ids.length !== ids.length || previous.ids.some((id, index) => id !== ids[index]))) return;
            const total = ((previous?.resize.scale ?? 1) - 1) + scale;
            const object = "id" in resize ? displayed.objects.find((target) => target.id === resize.id) : undefined;
            const projection = object?.kind === "sticky" ? resizeStickyFromCorner(object, "bottom-right", object.width * total) : null;
            if (object?.kind === "sticky" && !projection) return;
            const bounded = projection && object ? projection.width / object.width :
              fitResize(displayed, { ...resize, scale: total }, shape).scale;
            clearTimeout(previous?.timer);
            if (bounded === 1) {
              clearCoalesced();
              if (!previous && "ids" in resize) showResizeLimitNotice(scale < 1 ? "Minimum size reached" : "Maximum size reached");
              return;
            }
            const accumulated = { ...resize, scale: bounded, keyboard: false };
            labelOperation("Resize");
            showMove("idle");
            showStagedMove(true);
            coalesced = { kind: "resize", resize: accumulated, ids: [...ids], snapshot: displayed, timer: setTimeout(() => {
              const base = current.view().snapshot;
              const staged = coalesced?.snapshot;
              clearCoalesced();
              if (!base || !staged || transformInputHeads(base, ids) !== transformInputHeads(staged, ids)) {
                showMove("conflict"); return;
              }
              resizeSelection.current?.(accumulated, base);
            }, 500) };
            return;
          }
          if (coalesced) return;
          const sendScale = (requested: number) => queue(ids, {
            kind: "transform-selection", ids, transform: { type: "resize", anchor, scale: requested },
          }, displayed);
          if ("id" in resize && displayed.objects.find(({ id }) => id === resize.id)?.kind === "sticky") {
            sendScale(scale);
            return;
          }
          const fitted = fitResize(displayed, resize, shape).scale;
          if (fitted !== 1) sendScale(fitted);
          else { labelOperation("Resize"); showMove("conflict"); }
        };
        groupEditSelection.current = ({ kind, ids }, displayed) => {
          if (!displayed || !ids.length) return;
          if (kind === "delete" && ids.length === 1 && displayed.connectors.some((link) => link.id === ids[0])) {
            queue(ids, { kind, ids }, displayed, undefined, undefined, ids);
            return;
          }
          if (!ids.every((id) => displayed.objects.some((item) => item.id === id))) return;
          const members = new Set(ids);
          const links = displayed.connectors.filter(({ start, end }) => {
            const a = start.kind === "attached" && members.has(start.objectId);
            const b = end.kind === "attached" && members.has(end.objectId);
            return kind === "duplicate" ? a && b : a || b;
          });
          const compared = [...ids, ...links.map(({ id }) => id)];
          if (kind === "delete") queue(compared, { kind, ids }, displayed, undefined, undefined, compared);
          else {
            const newIds = compared.map((sourceId) => ({ sourceId, newId: crypto.randomUUID() }));
            queue(newIds.map(({ newId }) => newId), { kind, ids, newIds }, displayed, undefined, undefined, compared);
          }
        };
        replayHistory.current = (direction, displayed) => {
          const entry = history[direction].at(-1);
          if (entry) queue(entry.ids, { kind: direction === "Undo" ? "undo" : "redo", historyActionId: entry.id },
            displayed, { direction, entry });
        };
        const acquireDraft = (local: Draft, revealNow = false) => {
          local.phase = "opening";
          local.competingEditor = undefined;
          showEditorNotice("");
          if (revealNow) {
            flushSync(renderDraft);
            draftInput.current?.focus({ preventScroll: true });
          } else renderDraft();
          const unavailable = () => {
            if (editing !== local) return;
            if (local.discarding) {
              editing = undefined;
              renderDraft();
            } else if (local.competingEditor && active()) {
              local.phase = "lost";
              renderDraft();
            } else {
              loseDraft();
              showEditorNotice("Editing is unavailable. Try again after the board updates.");
            }
          };
          void requestLease(local, "acquire").then((grant) => {
            if (editing !== local) return;
            if (!grant || !armLease(local, grant)) unavailable();
            else if (local.discarding) void discardDraft();
            else if (boardShell) scheduleEdit(local);
          }, unavailable);
        };
        function saveDraft(local: Draft) {
          const text = validateStickyText(local.text);
          if (editing !== local || !active() || !local.proof || local.phase !== "ready" ||
              local.composing || local.interruptedComposition || intent || !text.ok) return;
          if (text.value === local.rejectedText) return;
          if (text.value !== local.original) {
            showEditorNotice("");
            queue([local.target], { kind: "replace-text", id: local.target, text: text.value }, current.view().snapshot,
              undefined, local);
          } else if (local.finishing) void discardDraft();
        }
        function scheduleEdit(local: Draft) {
          clearTimeout(local.autosave);
          const text = validateStickyText(local.text);
          if (local.composing || local.interruptedComposition || intent || !text.ok || text.value === local.rejectedText) return;
          if (local.finishing) { saveDraft(local); return; }
          if (local.text !== local.original) {
            const remaining = 500 - (Date.now() - (local.editedAt ?? Date.now()));
            local.autosave = setTimeout(() => saveDraft(local), Math.max(0, remaining));
          }
        }
        function settleEdit(snapshot: NonNullable<TeamsSessionView["snapshot"]>, saved: string, operation: PendingMove) {
          const local = editing;
          if (!local) return;
          if (local.text === saved && local.finishing) { void discardDraft(); return; }
          const object = snapshot.objects.find(({ id }) => id === local.target);
          const head = object?.fields.find(({ field }) => field === "text");
          if (!head || object?.text !== saved || !operation.historyActionId || head.head !== operation.historyActionId) {
            loseDraft();
            return;
          }
          local.original = saved;
          local.precondition = head;
          local.boardRevision = snapshot.board.lifecycleRevision;
          if (local.text !== saved) showMove("idle");
          renderDraft();
          if (local.phase === "ready") scheduleEdit(local);
        }
        function settleCreation(snapshot: NonNullable<TeamsSessionView["snapshot"]>, saved: string,
          identity: { id: string; version?: string; head?: string | undefined } | undefined) {
          const local = currentCreation.current;
          if (!local) return;
          clearTimeout(creationTimer.current);
          showCreation(null);
          if (!boardShell || local.text === saved) return;
          showMove("idle");
          const object = snapshot.objects.find(({ id }) => id === identity?.id);
          const head = object?.fields.find(({ field }) => field === "text");
          const exact = object?.text === saved && head && (identity?.version !== undefined
            ? object.version === identity.version : identity?.head === head.head);
          const retained: Draft = { target: identity?.id ?? "", text: local.text, original: saved, phase: "lost",
            sticky: Boolean(local.sticky), fullScreen: Boolean(local.fullScreen), precondition: head ?? { id: identity?.id ?? "", field: "text", revision: "0", head: "" },
            boardRevision: snapshot.board.lifecycleRevision, editedAt: local.editedAt,
            finishing: creationFinishing.current };
          editing = retained;
          if (exact) acquireDraft(retained);
          else renderDraft();
        }
        editor.current = {
          open(id, displayed, initialText) {
            const { snapshot, status } = current.view();
            const object = snapshot?.objects.find((item) => item.id === id);
            const head = object?.fields.find((field) => field.id === id && field.field === "text");
            if (!active()) return;
            if (editing || intent || status !== "ready" || !snapshot || snapshot !== displayed || !object || !head) {
              showEditorNotice("Editing is unavailable. Try again after the board updates.");
              return;
            }
            const local: Draft = { target: id, text: initialText ?? object.text, original: object.text, phase: "opening",
              sticky: object.kind === "sticky", fullScreen: object.kind === "sticky" && usesOwnScreenEditor(), ...(initialText === undefined ? {} : { editedAt: Date.now() }),
              precondition: head, boardRevision: snapshot.board.lifecycleRevision };
            editing = local;
            acquireDraft(local, Boolean(boardShell && local.sticky));
          },
          retry() {
            const local = editing;
            const { snapshot, status } = current.view();
            if (local?.phase !== "lost" || intent || !active() || status !== "ready" || !snapshot ||
                snapshot.board.lifecycleRevision !== local.boardRevision) return;
            const head = snapshot.objects.find(({ id }) => id === local.target)?.fields.find(({ field }) => field === "text");
            if (head?.head !== local.precondition.head || head.revision !== local.precondition.revision) {
              showEditorNotice("The object changed. Copy or discard this draft.");
              return;
            }
            acquireDraft(local);
          },
          change(text) {
            if (!editing || (editing.phase !== "ready" && !(boardShell && editing.sticky && editing.phase === "opening")) || (!boardShell && intent)) return;
            if (editing.text === text) return;
            editing.text = text;
            editing.interruptedComposition = false;
            if (editing.rejectedText !== text) editing.rejectedText = undefined;
            showEditorNotice("");
            editing.editedAt = Date.now();
            if (boardShell) scheduleEdit(editing);
            renderDraft();
          },
          composition(composing) {
            if (!editing || (editing.phase !== "ready" && !(boardShell && editing.sticky && editing.phase === "opening"))) return;
            editing.composing = composing;
            if (boardShell) scheduleEdit(editing);
          },
          discard() {
            if (intent || !editing) return;
            if (boardShell && editing.phase === "opening") {
              editing.discarding = true;
              renderDraft();
            } else void discardDraft();
          },
          finish(explicit = true) {
            if (!editing) return;
            if (boardShell) {
              if (editing.phase !== "ready" && editing.phase !== "opening") return;
              if (editing.interruptedComposition) {
                if (!explicit) return;
                editing.interruptedComposition = false;
              }
              editing.finishing = true;
              if (editing.phase === "ready") scheduleEdit(editing);
              renderDraft();
              return;
            }
            if (!editing.proof || editing.phase !== "ready") return;
            if (intent) return;
            if (editing.text === editing.original) void discardDraft();
            else this.save();
          },
          save() {
            if (!editing?.proof || editing.phase !== "ready" || editing.text === editing.original) return;
            queue([editing.target], { kind: "replace-text", id: editing.target, text: editing.text }, current.view().snapshot,
              undefined, editing);
          },
        };
        writeSticky.current = (action, displayed) => queue([action.id], action, displayed);
        retryMove.current = () => {
          if (intent) void send(intent, true).catch(() => { if (active()) showMove("unknown"); });
        };
        const requestSnapshot = async () => {
          // Connection/cut version fences stale reads; it is not a request ID.
          // A receipt can request a newer read without changing that version.
          // Preserve that demand even while a pre-commit read is in flight.
          requestedRefresh++;
          snapshotDiagnostic(!active() ? "request-inactive" : refreshing ? "request-coalesced" : "request-start");
          if (refreshing || !active()) return;
          refreshing = true;
          try {
            let request: number;
            let stamp: number;
            do {
              request = requestedRefresh;
              stamp = version;
              await refresh(stamp);
            } while (active() && request !== requestedRefresh);
            if (active() && stamp === version) clearTimeout(limit);
          } catch {
            snapshotDiagnostic(connectionAbort.signal.aborted ? "refresh-aborted" : "refresh-failed");
            stop();
          } finally {
            refreshing = false;
          }
        };
        ws.onopen = () => {
          if (!active()) return;
          handle = current.open(ws.protocol);
          const subscribe = handle && current.subscribe(handle);
          if (!subscribe) { stop(true); return; }
          try { ws.send(JSON.stringify(subscribe)); }
          catch { stop(); }
        };
        let localConnection: string | undefined;
        let sentCursorAt = -Infinity;
        ws.onmessage = (event) => {
          if (!active() || !handle) return;
          let frame: unknown;
          try { frame = typeof event.data === "string" ? JSON.parse(event.data) : undefined; }
          catch { frame = undefined; }
          const result = current.receive(handle, frame);
          if (result === "invalidated" || result === "reconnect") { stop(result === "invalidated"); return; }
          const protectedFrame = decodeTeamsFrame(dualProofProfile, frame);
          if (result === "accepted" && protectedFrame?.type === "subscription.ready") {
            localConnection = protectedFrame.connectionId;
            publishCursor.current = (cursor) => {
              const now = performance.now();
              if (!active() || current.view().status !== "ready" || now - sentCursorAt < 100) return;
              sentCursorAt = now;
              try { ws.send(JSON.stringify({ type: "presence.update", cursor })); }
              catch { stop(); }
            };
            schedulePing(2_000);
          }
          if (localConnection && current.view().status === "ready") {
            if (protectedFrame?.type === "presence.changed")
              showParticipants(protectedFrame.participants.filter(({ connectionId }) => connectionId !== localConnection));
            if (protectedFrame?.type === "lease.changed") {
              showRemoteLeases((previous) => {
                const next = new Map(previous);
                if (!protectedFrame.ownerConnectionId || protectedFrame.ownerConnectionId === localConnection)
                  next.delete(protectedFrame.objectId);
                else next.set(protectedFrame.objectId, protectedFrame);
                return next;
              });
            }
          }
          if (waitingForPong && protectedFrame?.type === "session.pong") {
            waitingForPong = false;
            clearTimeout(heartbeat);
            schedulePing(4_000);
          }
          if (result === "ignored") return;
          clearTimeout(deadline);
          clearTimeout(limit);
          limit = setTimeout(stop, 6_000);
          const next = current.view();
          if (next.status === "resnapshot") {
            clear("resnapshot");
            void requestSnapshot();
          } else if (next.status === "ready" && next.snapshot) {
            const stamp = ++version;
            void projectText(next.snapshot).then((layouts) => {
              if (!active() || stamp !== version) return;
              clearTimeout(limit);
              if (!layouts) stop();
              else publish(next, layouts);
            }, () => stop());
          }
        };
        ws.onerror = () => stop();
        ws.onclose = (event) => stop(event.code === 1008 || event.code === 4401 || event.code === 4403 || event.code === 4404);
      } catch {
        if (!controller.signal.aborted) clear("reconnect");
      } finally {
        pending = false;
      }
    };
    retry.current = () => { void start(); };
    void start();
    return () => {
      controller.abort();
      disposeSocket?.();
      clearTimeout(editing?.renewal);
      clearTimeout(editing?.autosave);
      clearTimeout(creationTimer.current);
      clearTimeout(coalesced?.timer);
      retry.current = undefined;
      retryMove.current = undefined;
      geometryActions.current = undefined;
      creationGeneration.current++;
      connectorCommand.current = undefined;
      createText.current = undefined;
      writeSticky.current = undefined;
      movement.current = undefined;
      resizeSelection.current = undefined;
      groupEditSelection.current = undefined;
      replayHistory.current = undefined;
      editor.current = undefined;
    };
  }, [boardId, teamId, csrf, boardShell, showCreation]);

  const unsettled = moveStatus === "pending" || moveStatus === "unknown";
  const canMove = view.state.status === "ready" && !unsettled && !draft && !creation && !geometryDraft;
  const canAct = canMove && !stagedMove;
  const flushCreation = useCallback(async () => {
      const local = currentCreation.current;
      if (!local || creationComposing.current || creationInterrupted.current || unsettled || view.state.status !== "ready") return;
      const validated = validateStickyText(local.text);
      if (!validated.ok || validated.value === rejectedCreation) return;
      if (local.sticky) {
        if (projectLegacyStickyGeometry(local.position)?.admission !== "current") {
          showCreationError(true);
          return;
        }
        writeSticky.current?.({ kind: "create-sticky", id: crypto.randomUUID(), colour: "yellow", text: validated.value,
          position: local.position }, view.state.snapshot);
        return;
      }
      const width = 240;
      const generation = ++creationGeneration.current;
      const layout = await import("./text-layout-v1-entry.js").then(({ loadTextLayoutV1 }) => loadTextLayoutV1()).catch(() => null);
      if (generation !== creationGeneration.current || local !== currentCreation.current || creationComposing.current || creationInterrupted.current) return;
      const projected = layout?.(validated.value, width);
      if (!projected || !fitsTextLayoutV1(local.position, projected)) { showCreationError(true); return; }
      createText.current?.({ kind: "create-object", id: crypto.randomUUID(), kindOfObject: "text",
        text: validated.value, position: local.position, width }, view.state.snapshot);
  }, [unsettled, view.state, rejectedCreation]);
  useEffect(() => {
    if (!boardShell || creation?.editedAt === undefined || creationComposing.current || creationInterrupted.current || unsettled || creationError ||
        view.state.status !== "ready") return;
    const validated = validateStickyText(creation.text);
    if (!validated.ok || validated.value === rejectedCreation) return;
    const remaining = creationFinishing.current ? 0 : Math.max(0, 500 - (Date.now() - creation.editedAt));
    const timer = setTimeout(() => { void flushCreation(); }, remaining);
    creationTimer.current = timer;
    return () => clearTimeout(timer);
  }, [boardShell, creation, unsettled, creationError, rejectedCreation, view.state.status, flushCreation]);
  const discardCreation = () => {
    if (unsettled) return;
    creationGeneration.current++;
    clearTimeout(creationTimer.current);
    showCreation(null);
  };
  const finishCreation = (explicit = true) => {
    if (!creation || (creationInterrupted.current && !explicit)) return;
    creationFinishing.current = true;
    clearTimeout(creationTimer.current);
    if (creationComposing.current) return;
    creationInterrupted.current = false;
    if (!creation.sticky && creation.text === "" && !unsettled) discardCreation();
    else void flushCreation();
  };
  const saveStatus = stagedMove || moveStatus === "pending" || moveStatus === "unknown" ? "Saving…" :
    geometryDraft || creationError || moveStatus === "conflict" || moveStatus === "expired" ? "Save failed" :
      draft?.dirty || creation?.text || moveStatus !== "committed" ? "" : "Saved";
  const mobileSaveLabel = <span className="mobile-save-status" role="status">{saveStatus}</span>;
  const creationForm = creation && <form className={boardShell ? "board-inline-draft" : undefined}
    data-draft-kind={boardShell ? creation.sticky ? "sticky" : "text" : undefined}
    aria-label={creation.sticky ? "New sticky note" : "New standalone text"}
    onSubmit={(event) => { event.preventDefault(); if (!boardShell) void flushCreation(); }}
    onBlur={boardShell ? (event) => {
      if (event.target instanceof HTMLTextAreaElement && !event.currentTarget.contains(event.relatedTarget)) finishCreation(false);
    } : undefined}
    onKeyDown={boardShell ? (event) => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || creationComposing.current) return;
      event.preventDefault(); event.stopPropagation(); finishCreation();
    } : undefined}>
      <label><span className={boardShell ? "sr-only" : undefined}>{creation.sticky ? "Sticky text" : "New text"}</span>
        <textarea ref={creationInput} value={creation.text}
          data-draft-kind={boardShell ? creation.sticky ? "sticky" : "text" : undefined}
          readOnly={(!boardShell && unsettled) || view.state.status !== "ready"}
          placeholder={boardShell ? creation.sticky ? "Type a note" : "Type text" : undefined}
          style={boardShell && !creation.sticky ? { minHeight: "24px", padding: 0 } : undefined}
          onCompositionStart={() => {
            creationComposing.current = true; clearTimeout(creationTimer.current);
          }}
          onCompositionEnd={(event) => {
            creationComposing.current = false;
            const local = currentCreation.current;
            if (local) showCreation({ ...local, text: event.currentTarget.value, editedAt: Date.now() });
          }}
          onChange={(event) => {
            creationInterrupted.current = false;
            creationGeneration.current++;
            showCreationError(false);
            showCreation({ ...creation, text: event.target.value, editedAt: Date.now() });
          }} /></label>
      {creationError && <p role="status">{creation.sticky ? "This sticky cannot be placed here. Move it inside the board." : "Text does not fit here or the layout is unavailable."}</p>}
      {boardShell && rejectedCreation !== null && rejectedCreation === creation.text &&
        <p role="status">Not saved. Edit this draft and try again.</p>}
      {!boardShell && <button type="submit" disabled={unsettled || view.state.status !== "ready" ||
        !validateStickyText(creation.text).ok}>{creation.sticky ? "Create sticky" : "Create text"}</button>}
      {boardShell && !creationError && creation.editedAt !== undefined && !validateStickyText(creation.text).ok &&
        <p role="status">Text is invalid. Edit or discard this draft.</p>}
      {narrowSticky ? <div className="mobile-sticky-actions">
        {mobileSaveLabel}
        <button type="button" className="mobile-discard" aria-label="Discard draft" disabled={unsettled} onClick={discardCreation}>×</button>
        <button type="button" className="mobile-commit" aria-label="Done editing" onClick={() => finishCreation()}>✓</button>
      </div> : <button type="button" disabled={unsettled} onClick={discardCreation} aria-label={boardShell ? "Discard draft" : undefined}>
        {boardShell ? "Discard draft" : creation.sticky ? "Discard new sticky" : "Discard new text"}</button>}
    </form>;
  const editorForm = draft && view.state.status === "ready" && <section className={boardShell ? "board-inline-draft" : undefined}
    data-draft-kind={boardShell ? draft.sticky ? "sticky" : "text" : undefined}
    aria-label={boardShell ? "Edit board object" : "Teams text editor"}
    onBlur={boardShell ? (event) => {
      if (!draft.fullScreen && event.target === draftInput.current && !event.currentTarget.contains(event.relatedTarget)) editor.current?.finish(false);
    } : undefined}
    onKeyDown={boardShell ? (event) => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing ||
          (draft.phase !== "ready" && draft.phase !== "opening")) return;
      event.preventDefault();
      event.stopPropagation();
      editor.current?.finish();
    } : undefined}>
      <label><span className={boardShell ? "sr-only" : undefined}>Text draft</span>
        <textarea ref={draftInput} value={draft.text} readOnly={(draft.phase !== "ready" && !(boardShell && draft.sticky && draft.phase === "opening")) || (!boardShell && unsettled)}
          data-draft-kind={boardShell ? draft.sticky ? "sticky" : "text" : undefined}
          style={boardShell && !draft.sticky ? { minHeight: "24px", padding: 0 } : undefined}
          onCompositionStart={() => editor.current?.composition(true)}
          onCompositionEnd={(event) => {
            editor.current?.change(event.currentTarget.value);
            editor.current?.composition(false);
          }}
          onChange={(event) => editor.current?.change(event.target.value)} />
      </label>
      {boardShell && draft.phase === "opening" && <span role="status">Waiting for editing access. Text stays in this draft.</span>}
      {boardShell && !narrowSticky && draft.phase === "ready" &&
        <span className="board-editing-chip">{moveStatus === "pending" ? "Saving…" :
          moveStatus === "committed" && !draft.dirty ? "Saved" : "Editing · Esc to finish · shortcuts paused"}</span>}
      {boardShell && draft.phase === "ready" && !validateStickyText(draft.text).ok &&
        <p role="status">Text is invalid. Edit or discard this draft.</p>}
      {draft.phase === "lost" && <>
        <p role="status">{draft.competingEditor ? `${draft.competingEditor} is editing this object.` :
          "Editing access ended. You can copy the draft."}</p>
        {(draft.competingEditor || (boardShell && !unsettled)) &&
          <button type="button" onClick={() => editor.current?.retry()}>Retry editing</button>}
        <button type="button" onClick={async () => {
          try {
            if (navigator.clipboard) {
              await navigator.clipboard.writeText(draft.text);
              showEditorNotice("Draft copied.");
              return;
            }
          } catch {
            // Keep a keyboard-accessible selection if clipboard access is denied.
          }
          draftInput.current?.focus();
          draftInput.current?.select();
          showEditorNotice("Draft selected. Use your copy shortcut.");
        }}>Copy draft</button>
      </>}
      {!boardShell && <button type="button" disabled={draft.phase !== "ready" || unsettled} onClick={() => editor.current?.save()}>Save text</button>}
      {narrowSticky ? <div className="mobile-sticky-actions">
        {mobileSaveLabel}
        <button type="button" className="mobile-discard" aria-label="Discard draft" disabled={draft.phase === "releasing" || unsettled}
          onClick={() => editor.current?.discard()}>×</button>
        <button type="button" className="mobile-commit" aria-label="Done editing" disabled={draft.phase !== "ready"}
          onClick={() => editor.current?.finish()}>✓</button>
      </div> : <button type="button" disabled={draft.phase === "releasing" || unsettled} onClick={() => editor.current?.discard()}>Discard</button>}
    </section>;
  const editedObject = view.state.snapshot?.objects.find(({ id }) => id === draft?.target);
  const boardDraft = !narrowSticky && boardShell && creation && creationForm && view.state.status === "ready" ? {
    position: creation.position, width: creation.sticky ? 200 : 240, height: creation.sticky ? 200 : 24,
    content: creationForm, placement: true as const, ...(creation.sticky ? { colour: "yellow" as const } : {}),
  } : !narrowSticky && boardShell && editedObject && editorForm && draft?.phase !== "lost" ? {
    position: { x: editedObject.x, y: editedObject.y }, width: editedObject.width, height: editedObject.height,
    content: editorForm, ...(editedObject.kind === "sticky" ? { colour: editedObject.colour } : {}),
  } : undefined;
  const operationStatus = operationLabel + { idle: "", pending: " pending", unknown: " outcome unknown", committed: " committed",
    conflict: " rejected. Refreshing the board.", expired: " history expired." }[moveStatus];
  const retryOperation = moveStatus === "unknown" && view.state.status === "ready" &&
    <button type="button" aria-label={`Retry ${operationLabel.toLowerCase()}`}
      onClick={() => retryMove.current?.()}>{boardShell ? "Retry" : `Retry ${operationLabel.toLowerCase()}`}</button>;
  const saveControls = !inviteOpen && !narrowSticky && <div className="teams-save-controls">
    {saveStatus && <div className="teams-save-pill" data-outcome={saveStatus}>
      <span aria-hidden="true">{saveStatus === "Saved" ? "✓" : saveStatus === "Save failed" ? "!" : "○"}</span>
      <span role="status" title={moveStatus === "unknown" ? "Awaiting confirmation" : undefined}>{saveStatus}</span>
      {!narrowSticky && retryOperation}
    </div>}
    <button className="teams-board-quiet teams-history-entry" type="button" aria-label="History" title="History"
      aria-haspopup="dialog" onClick={(event) => { activityInvoker.current = event.currentTarget; setActivityOpen(true); }}>
      <ToolIcon name="history" />
    </button>
  </div>;
  return <>
    <TeamsCanvasSessionView remoteCursors={view.state.status === "ready" ? participants : undefined}
      onCursor={boardShell ? (position) => publishCursor.current?.(position) : undefined} view={view.state} cameraKey={cameraKey} layouts={view.layouts} boardShell={boardShell} boardDraft={boardDraft}
      inviteOpen={inviteOpen} onOpenObjects={onOpenObjects} saveControls={saveControls} phoneActions={phoneActions}
      onAddSticky={canAct && boardShell ? (position) => {
        showCreationError(false);
        setRejectedCreation(null);
        creationFinishing.current = false;
        creationComposing.current = false;
        creationInterrupted.current = false;
        showCreation({ position, text: "", sticky: true, fullScreen: usesOwnScreenEditor() });
      } : undefined}
      onStickyColour={canAct && boardShell ? (id, colour) => {
        const note = view.state.snapshot?.objects.find((object) => object.id === id && object.kind === "sticky");
        if (!note || note.kind !== "sticky" || note.colour === colour) return;
        writeSticky.current?.({ kind: "set-sticky-colour", id: note.id, colour }, view.state.snapshot);
      } : undefined}
      onConnector={canAct ? (action) => connectorCommand.current?.(action, view.state.snapshot) : undefined}
      onAddText={canAct ? (position) => {
        showCreationError(false);
        setRejectedCreation(null);
        creationFinishing.current = false;
        creationComposing.current = false;
        creationInterrupted.current = false;
        showCreation({ position, text: "" });
      } : undefined}
      onMove={canMove ? (move) => movement.current?.(move, view.state.snapshot) : undefined}
      pendingMove={view.state.status === "ready" && stagedMove ? moveProjection : undefined}
      pendingGeometry={view.state.status === "ready" && (moveStatus === "pending" || moveStatus === "unknown") ? pendingGeometry : undefined}
      onResize={canMove ? (resize) => resizeSelection.current?.(resize, view.state.snapshot) : undefined}
      fitResize={view.state.snapshot ? (resize) => fitResize(view.state.snapshot!, resize, view.shape) : undefined}
      geometryDraftBoxes={view.state.status === "ready" ? geometryDraft?.boxes : undefined}
      onGroupEdit={canAct ? (edit) => groupEditSelection.current?.(edit, view.state.snapshot) : undefined}
      onEdit={canAct ? (id, initialText?: string) => editor.current?.open(id, view.state.snapshot, initialText) : undefined}
      history={canAct ? {
        ...(availability.Undo ? { Undo: () => replayHistory.current?.("Undo", view.state.snapshot) } : {}),
        ...(availability.Redo ? { Redo: () => replayHistory.current?.("Redo", view.state.snapshot) } : {}),
      } : undefined} />
    {view.state.status === "ready" && remoteLeases.size > 0 && <p className="sr-only" role="status">
      {remoteLeases.size === 1 ? "One object is being edited by a collaborator." :
        `${remoteLeases.size} objects are being edited by collaborators.`}
    </p>}
    {geometryDraft && view.state.status !== "invalidated" && <div className="teams-rejected-geometry">
      <p role="alert">{geometryDraft.kind} not saved.{geometryDraft.stale ?
        geometryDraft.kind === "Bend" ? " The connector changed." : " The selection changed." : ""}</p>
      <button type="button" ref={geometryRetry} disabled={view.state.status !== "ready" || geometryDraft.stale}
        onClick={() => geometryActions.current?.retry()}>Try again</button>
      <button type="button" onClick={() => geometryActions.current?.discard()}>Discard {geometryDraft.kind.toLowerCase()}</button>
    </div>}
    {boardShell && activityVisible && <dialog ref={activityDialog}
      className="teams-activity-dialog" aria-label="History · this tab"
      onCancel={(event) => { event.preventDefault(); setActivityOpen(false); }}>
      <header><div><h2>History</h2><p>This tab · this session only</p></div>
        <button type="button" className="teams-board-quiet" aria-label="Close" onClick={() => setActivityOpen(false)}>×</button></header>
      {activity.length === 0 ? <p className="teams-activity-empty">No changes in this tab yet.</p> :
        <ol>{activity.map(({ id, summary, outcome, time }) =>
          <li key={id}><span>{summary}</span><small>{outcome}</small>
            <time dateTime={new Date(time).toISOString()}>{new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time></li>)}</ol>}
      <footer>Clears on reload, sign-out or session end.</footer>
    </dialog>}
    {!boardShell && stagedMove && <p role="status">{operationLabel} queued</p>}
    {resizeLimitNotice && view.state.status === "ready" && <p role="status">{resizeLimitNotice}</p>}
    {!boardShell && !narrowSticky && moveStatus !== "idle" && view.state.status !== "invalidated" && <p role="status">
      <span>{operationStatus}</span>
      {operationLabel === "Resize" && moveStatus === "committed" && committedSize && <>. {committedSize}</>}
    </p>}
    {!boardShell && !narrowSticky && retryOperation}
    {narrowSticky && <dialog ref={mobileDialog} className={`mobile-sticky-editor sticky-${editedObject?.kind === "sticky" ? editedObject.colour : "yellow"}`}
      aria-label="Mobile sticky editor" aria-modal="true"
      onCancel={(event) => { event.preventDefault(); if (creation) finishCreation(); else editor.current?.finish(); }}
      style={{ maxWidth: "none", maxHeight: "none", border: 0, margin: 0 }}>
      {creationForm ?? editorForm}
      {(["unknown", "conflict", "expired"].includes(moveStatus) || editorNotice) && <div className="mobile-editor-error">
        {["unknown", "conflict", "expired"].includes(moveStatus) && <p role="status">{operationStatus}</p>}
        {editorNotice && <p role="status">{editorNotice}</p>}
        {retryOperation}
      </div>}
    </dialog>}
    {!narrowSticky && !boardDraft && <div className={boardShell ? "board-draft-recovery" : undefined}>
      {(!boardShell || view.state.status === "ready") && creationForm}{editorForm}
    </div>}
    {!narrowSticky && editorNotice && <p role="status">{editorNotice}</p>}
    {draft && view.state.status !== "ready" && <p role="status">Draft retained until board access is confirmed.</p>}
    {view.state.status === "reconnect" && <button type="button" onClick={() => retry.current?.()}>{boardShell ? "Reconnect board" : "Retry Teams view"}</button>}
  </>;
}
