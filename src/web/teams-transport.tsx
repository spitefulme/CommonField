import {
  transportCommandFields,
  transportOperationLabel,
  compareTransportUtf16,
  transportFindById,
  transportIncludesId,
  transportFirstHeadMatches,
  transportAnyHeadMatches,
  transportLocalHeads,
  transportMissingEndpointHeads,
} from "./transport-quality-helpers.js";
import { flushSync } from "react-dom";
import {
  connectorEndpointGeometryGroups,
  selectionGeometryInputGroups,
} from "../board-content/connector-geometry.js";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  decodeTeamsFrame,
  dualProofProfile,
  revision,
  snapshotSchema,
} from "../collaboration/teams-protocol.js";
import { presenceProjectionCap } from "../collaboration/teams-presence.js";
import { z } from "zod";
import { translateSelection } from "../board-content/selection-geometry.js";
import {
  projectLegacyStickyGeometry,
  resizeStickyFromCorner,
} from "../board-content/sticky-geometry.js";
import { validateStickyText } from "../board-content/sticky-text.js";
import { proposeTextMerge } from "./teams-text-merge.js";
import {
  fitsTextLayoutV1,
  projectMixedResizeV1,
  textLayoutVersion,
  type TextLayoutV1,
} from "../board-content/text-layout-v1.js";
import {
  TeamsCanvasSessionView,
  type PendingGeometry,
  type GeometryDraftBox,
  type PhoneChromeActions,
  type PendingTeamsMove,
  type TeamsConnectorAction,
  type TeamsGroupEdit,
  type TeamsMove,
  type TeamsResize,
} from "./teams-canvas.js";
import { createTeamsSession, type TeamsSessionView } from "./teams-session.js";
import { ToolIcon } from "./board-tool-icon.js";

type Scope = {
  boardId: string;
  teamId: string;
  csrf: string;
  boardShell?: boolean;
  inviteOpen?: boolean;
  onOpenObjects?: () => void;
  phoneActions?: PhoneChromeActions;
} & Partial<{ cameraKey: string | undefined }>;
type Layouts = ReadonlyMap<string, TextLayoutV1>;
type TextProjector = Parameters<typeof projectMixedResizeV1>[3];
type TextProjection = { layouts: Layouts; shape?: TextProjector };
type View = {
  state: TeamsSessionView;
  layouts?: Layouts;
  shape?: TextProjector;
};
type StickyColour = "yellow" | "pink" | "blue" | "green" | "orange" | "purple";
type PresenceParticipant = Extract<
  NonNullable<ReturnType<typeof decodeTeamsFrame>>,
  { type: "presence.changed" }
>["participants"][number];
type ParticipantView = PresenceParticipant & { isLocal: boolean };
const presenceEncoder = new TextEncoder();

// A nonempty, zero-width marker keeps native list semantics in WebKit
// without drawing bullets (the participant stylesheet uses list-style: none).
const participantListStyle = { listStyleType: String.raw`"\200B"` };

function participantTabLabel(tab: ParticipantView, unlabeled: readonly ParticipantView[]) {
  if (tab.isLocal) return "This tab";
  if (tab.tabLabel) return tab.tabLabel;
  return unlabeled.length > 1 ? "Other tab " + (unlabeled.indexOf(tab) + 1) : "Other tab";
}

function BoardParticipants({ participants, boardShell }: {
  participants: readonly ParticipantView[];
  boardShell: boolean | undefined;
}) {
  const actors = new Map<string, ParticipantView[]>();
  const ownActor = participants.find(entry => entry.isLocal)?.actorId;
  for (const entry of participants) {
    const actor = actors.get(entry.actorId);
    if (actor) actor.push(entry);
    else actors.set(entry.actorId, [entry]);
  }
  if (!actors.size) return null;
  const list = <ul aria-label="Board participants" className="teams-participants-list" style={participantListStyle}>
    {[...actors].map(([actorId, tabs]) => {
      const own = actorId === ownActor;
      const unlabeled = own ? tabs.filter(tab => !tab.isLocal && !tab.tabLabel)
        .sort((a, b) => compareTransportUtf16(a.connectionId, b.connectionId)) : [];
      return <li key={actorId}>
        <span>{tabs[0]?.displayName}</span>
        {own ? <ul aria-label="Your tabs" style={participantListStyle}>{tabs.map(tab => <li key={tab.connectionId}>
            {participantTabLabel(tab, unlabeled)}
            {tab.editingObjectId && " — Editing"}
          </li>)}</ul>
          : tabs.some(tab => tab.editingObjectId) && <span className="teams-participants-editing">Editing</span>}
      </li>;
    })}
  </ul>;
  return boardShell
    ? <details className="teams-participants-panel">
      <summary>Participants ({actors.size})</summary>
      {list}
    </details>
    : list;
}

type LeasePresence = Extract<
  NonNullable<ReturnType<typeof decodeTeamsFrame>>,
  { type: "lease.changed" }
>;
type MoveStatus =
  | "idle"
  | "pending"
  | "unknown"
  | "committed"
  | "conflict"
  | "expired";
type HistoryDirection = "Undo" | "Redo";
type ActivityOutcome =
  | "Saving…"
  | "Awaiting confirmation"
  | "Saved"
  | "Save failed";
type ActivityRow = {
  id: string;
  summary: string;
  outcome: ActivityOutcome;
  time: number;
};
type HistoryEntry = {
  id: string;
  ids: string[];
  fields: string[];
  groupEdit: boolean;
  creation: boolean;
  summary: string;
};
export type MoveCommand = {
  contract: "teams-v1";
  boardId: string;
  operationId: string;
  expectedBoardRevision: string;
  action:
    | TeamsConnectorAction
    | {
        kind: "transform-selection";
        ids: string[];
        transform:
          | { type: "translate"; dx: number; dy: number }
          | { type: "resize"; anchor: { x: number; y: number }; scale: number };
      }
    | { kind: "undo" | "redo"; historyActionId: string }
    | { kind: "replace-text"; id: string; text: string }
    | {
        kind: "create-sticky";
        id: string;
        text: string;
        position: { x: number; y: number };
        colour: StickyColour;
      }
    | { kind: "set-sticky-colour"; id: string; colour: StickyColour }
    | {
        kind: "create-object";
        id: string;
        kindOfObject: "text";
        text: string;
        position: { x: number; y: number };
        width: number;
      }
    | {
        kind: "duplicate";
        ids: string[];
        newIds: { sourceId: string; newId: string }[];
      }
    | { kind: "delete"; ids: string[] };
  preconditions: {
    id: string;
    field: string;
    revision: string;
    head: string;
  }[];
};
type PendingMove = {
  command: MoveCommand;
  ids: string[];
  cursor?: string;
  sending: boolean;
  draftBoxes?: PendingGeometry["boxes"];
  fields: string[];
  groupEdit: boolean;
  historyActionId?: string;
  history?: { direction: HistoryDirection; entry: HistoryEntry };
};
function activitySummary({ command: { action }, ids, history }: PendingMove) {
  const targets = ids.length === 1 ? "1 object" : `${ids.length} objects`;
  switch (action.kind) {
    case "transform-selection":
      return `${action.transform.type === "translate" ? "Moved" : "Resized"} ${targets}`;
    case "delete":
      return `Deleted ${targets}`;
    case "duplicate":
      return `Duplicated ${targets}`;
    case "replace-text":
      return "Edited object text";
    case "create-object":
      return "Created text";
    case "create-sticky":
      return "Created sticky";
    case "set-sticky-colour":
      return "Changed sticky colour";
    case "create-connector":
      return "Created connector";
    case "reorder-connector":
      return "Brought connector to front";
    case "edit-connector": {
      const { change } = action;
      if (change.field !== "appearance")
        return `Changed connector ${change.field}`;
      const fields = [
        [change.width, "width"],
        [change.style, "style"],
        [change.startTip, "start tip"],
        [change.endTip, "end tip"],
        [change.lineJumps, "line jumps"],
      ]
        .filter(([value]) => value !== undefined)
        .map(([, label]) => label);
      return `Changed connector ${fields.join(", ") || "appearance"}`;
    }
    case "undo":
      return history
        ? `Undid board action · ${history.entry.summary}`
        : "Undid board action";
    case "redo":
      return history
        ? `Redid board action · ${history.entry.summary}`
        : "Redid board action";
  }
}
const leaseReply = z.object({
  objectId: z.uuid(),
  proof: z.object({
    leaseId: z.uuid(),
    token: z.string().min(1).max(128),
    connectionId: z.string().min(1),
    writerEpoch: revision,
  }),
  serverTime: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
});
type Lease = z.infer<typeof leaseReply>["proof"];
type EditorPhase = "opening" | "ready" | "lost" | "releasing";
export type Draft = {
  target: string;
  text: string;
  original: string;
  phase: EditorPhase;
  sticky: boolean;
  fullScreen: boolean;
  precondition: MoveCommand["preconditions"][number];
  boardRevision: string;
} & Partial<{
  competingEditor: string | undefined;
  proof: Lease | undefined;
  recoveryProof: Lease | undefined;
  renewal: ReturnType<typeof setTimeout> | undefined;
  autosave: ReturnType<typeof setTimeout> | undefined;
  editedAt: number | undefined;
  composing: boolean | undefined;
  finishing: boolean | undefined;
  rejectedText: string | undefined;
  discarding: boolean | undefined;
  interruptedComposition: boolean | undefined;
  newerPrivate: boolean | undefined;
  resumeRequired: boolean | undefined;
}>;
type TextCut = {
  text: string;
  head: Draft["precondition"];
  boardRevision: string;
};
type MergeReview = {
  local: Draft;
  cut: TextCut;
  generation: number;
  proposal: string;
  unresolved: boolean;
  resolved: boolean;
  open: boolean;
  busy: boolean;
  composing: boolean;
  stale: boolean;
  submitted?: string;
  priorProposal?: MergeReview;
};
type VisibleMergeReview = {
  proposal: string;
  unresolved: boolean;
  resolved: boolean;
  open: boolean;
  busy: boolean;
  composing: boolean;
  stale: boolean;
};
type TextComparison = {
  theirs: string;
  targetAvailable: boolean;
  canKeep: boolean;
  canReplace: boolean;
  canOpen: boolean;
  review?: VisibleMergeReview;
};
type Creation = {
  position: { x: number; y: number };
  text: string;
  sticky?: boolean;
  fullScreen?: boolean;
  editedAt?: number;
};
const usesOwnScreenEditor = () =>
  innerWidth <= 599 || (innerWidth <= 900 && innerHeight <= 500);
const outcome = z.object({
  operationId: z.uuid(),
  eventCursor: revision,
  status: z.enum(["committed", "already-committed"]),
  affectedIds: z.array(z.uuid()),
  historyActionId: z.uuid().optional(),
});

async function requestGrant(
  endpoint: string,
  csrf: string,
  scope: AbortSignal,
) {
  const request = new AbortController();
  const signal = AbortSignal.any([scope, request.signal]);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(endpoint + "/tabs", {
          method: "POST",
          credentials: "same-origin",
          headers: { "x-csrf-token": csrf },
          signal,
        });
        return {
          status: response.status,
          grant: response.ok ? ((await response.json()) as unknown) : undefined,
        };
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

async function projectText(
  snapshot: NonNullable<TeamsSessionView["snapshot"]>,
): Promise<TextProjection | undefined> {
  if (snapshot.textLayoutVersion !== textLayoutVersion) return undefined;
  const texts = snapshot.objects.filter((object) => object.kind === "text");
  if (!texts.length) return { layouts: new Map() };
  const { loadTextLayoutV1, fitsTextLayoutV1 } = await import(
    "./text-layout-v1-entry.js"
  );
  const layout = await loadTextLayoutV1();
  const result = new Map<string, TextLayoutV1>();
  for (const text of texts) {
    const shaped = layout(text.text, text.width);
    if (
      shaped?.height !== text.height ||
      !fitsTextLayoutV1(text, shaped) ||
      text.canonicalLines?.length !== shaped.lines.length ||
      !shaped.lines.every(({ start, end }, index) => {
        const claimed = text.canonicalLines?.[index];
        return claimed?.[0] === start && claimed[1] === end;
      })
    )
      return undefined;
    result.set(text.id, shaped);
  }
  return { layouts: result, shape: layout };
}

function transformInputHeads(
  snapshot: NonNullable<TeamsSessionView["snapshot"]>,
  ids: readonly string[],
) {
  const members = new Set(ids);
  const linked = snapshot.connectors.filter(({ start, end }) =>
    [start, end].some(
      (endpoint) =>
        endpoint.kind === "attached" && ids.includes(endpoint.objectId),
    ),
  );
  for (const { start, end } of linked)
    for (const endpoint of [start, end])
      if (endpoint.kind === "attached") members.add(endpoint.objectId);
  return JSON.stringify([
    snapshot.board.lifecycleRevision,
    [...snapshot.objects.filter(({ id }) => members.has(id)), ...linked]
      .map(({ id, fields }) =>
        JSON.stringify([
          id,
          fields
            .map(({ field, revision, head }) =>
              JSON.stringify([field, revision, head]),
            )
            .sort(compareTransportUtf16),
        ]),
      )
      .sort(compareTransportUtf16),
  ]);
}

function fitResize(
  snapshot: NonNullable<TeamsSessionView["snapshot"]>,
  resize: TeamsResize,
  shape?: TextProjector,
) {
  const ids = "ids" in resize ? resize.ids : [resize.id];
  const members = ids.map((id) => transportFindById(snapshot.objects, id));
  if (members.some((object) => !object)) return { scale: 1, objects: null };
  const objects = members
    .filter((object) => object !== undefined)
    .map(({ admission, ...object }) => ({
      ...object,
      ...(admission ? { admission } : {}),
    }));
  const project = (scale: number) =>
    projectMixedResizeV1(objects, resize.anchor, scale, shape ?? (() => null));
  let scale = resize.scale;
  let projected = project(scale);
  if (!projected) {
    // Find a common legal scale between the requested size and the current cut.
    let valid = 1,
      rejected = scale;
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
    return (
      object.x !== x ||
      object.y !== y ||
      object.width !== width ||
      object.height !== height
    );
  });
  return changed ? { scale, objects: projected } : { scale: 1, objects: null };
}

export function TeamsBoardTransport(scope: Scope) {
  return (
    <ConnectedTeamsBoard
      key={JSON.stringify([scope.boardId, scope.teamId, scope.csrf])}
      {...scope}
    />
  );
}

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;
type Ref<T> = React.RefObject<T>;
export type GeometryDraft = {
  kind: "Bend" | "Move" | "Resize";
  stale: boolean;
} & Partial<{ boxes: readonly GeometryDraftBox[] | undefined }>;
export type VisibleDraft = {
  target: string;
  text: string;
  phase: EditorPhase;
  dirty: boolean;
  sticky: boolean;
  fullScreen: boolean;
} & Partial<{
  competingEditor: string | undefined;
  finishing: boolean | undefined;
  comparison: TextComparison;
}>;
export type OperationLabel =
  | "Move"
  | "Resize"
  | "Edit"
  | "Connector"
  | "Create text"
  | "Create sticky"
  | "Change colour"
  | "Duplicate"
  | "Delete"
  | HistoryDirection;
type TransportEditor = {
  open(
    id: string,
    displayed: TeamsSessionView["snapshot"],
    initialText?: string,
  ): void;
  composition(active: boolean): void;
  change(text: string): void;
  discard(): void;
  save(): void;
  finish(explicit?: boolean): void;
  retry(): void;
  openMerge(): void;
  changeMerge(text: string): void;
  composeMerge(active: boolean): void;
  resolveMerge(resolved: boolean): void;
  backToCompare(): void;
  reviewLatest(): void;
  saveMerge(): void;
  applyMine(): void;
  keepTheirs(): void;
};
type TransportConnectionBindings = {
  boardId: string;
  teamId: string;
  csrf: string;
  boardShell: boolean | undefined;
  setActivity: Setter<ActivityRow[]>;
  showStagedMove: Setter<boolean>;
  showMoveProjection: Setter<PendingTeamsMove | undefined>;
  showDraft: Setter<VisibleDraft | null>;
  showParticipants: (participants: ParticipantView[]) => void;
  showRemoteLeases: (leases: Map<string, LeasePresence>) => void;
  publishCursor: Ref<
    ((cursor: { x: number; y: number } | null) => void) | undefined
  >;
  creationComposing: Ref<boolean>;
  creationInterrupted: Ref<boolean>;
  creationTimer: Ref<ReturnType<typeof setTimeout> | undefined>;
  showResizeLimitNotice: Setter<string>;
  showCommittedSize: Setter<string>;
  setActivityOpen: Setter<boolean>;
  show: Setter<View>;
  creationGeneration: Ref<number>;
  showCreation: (next: Creation | null) => void;
  showGeometryDraft: Setter<GeometryDraft | null>;
  showMove: Setter<MoveStatus>;
  showHistory: Setter<{ Undo: boolean; Redo: boolean }>;
  showEditorNotice: Setter<string>;
  showPendingGeometry: Setter<PendingGeometry | undefined>;
  setRejectedCreation: Setter<string | null>;
  labelOperation: Setter<OperationLabel>;
  connectorCommand: Ref<
    | ((
        action: TeamsConnectorAction,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  geometryActions: Ref<{ retry(): void; discard(): void } | undefined>;
  createText: Ref<
    | ((
        action: Extract<MoveCommand["action"], { kind: "create-object" }>,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  movement: Ref<
    | ((move: TeamsMove, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >;
  resizeSelection: Ref<
    | ((resize: TeamsResize, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >;
  groupEditSelection: Ref<
    | ((edit: TeamsGroupEdit, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >;
  replayHistory: Ref<
    | ((
        direction: HistoryDirection,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  draftInput: Ref<HTMLTextAreaElement | null>;
  currentCreation: Ref<Creation | null>;
  creationFinishing: Ref<boolean>;
  editor: Ref<TransportEditor | undefined>;
  writeSticky: Ref<
    | ((
        action: Extract<
          MoveCommand["action"],
          { kind: "create-sticky" | "set-sticky-colour" }
        >,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  retryMove: Ref<(() => void) | undefined>;
  retry: Ref<(() => void) | undefined>;
};

// Each effect owns its connection state; setters and refs retain their original identities.
function connectTeamsTransport({
  boardId,
  teamId,
  csrf,
  boardShell,
  setActivity,
  showStagedMove,
  showMoveProjection,
  showDraft,
  showParticipants,
  showRemoteLeases,
  publishCursor,
  creationComposing,
  creationInterrupted,
  creationTimer,
  showResizeLimitNotice,
  showCommittedSize,
  setActivityOpen,
  show,
  creationGeneration,
  showCreation,
  showGeometryDraft,
  showMove,
  showHistory,
  showEditorNotice,
  showPendingGeometry,
  setRejectedCreation,
  labelOperation,
  connectorCommand,
  geometryActions,
  createText,
  movement,
  resizeSelection,
  groupEditSelection,
  replayHistory,
  draftInput,
  currentCreation,
  creationFinishing,
  editor,
  writeSticky,
  retryMove,
  retry,
}: TransportConnectionBindings) {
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
    setActivity((rows) =>
      [row, ...rows.filter((entry) => entry.id !== id)].slice(0, 40),
    );
  };
  const trackMove = (operation: PendingMove, outcome: ActivityOutcome) =>
    track(operation.command.operationId, activitySummary(operation), outcome);
  let retainedGeometry: PendingMove | undefined;
  let geometryInvoker: HTMLElement | null = null;
  let editing: Draft | undefined;
  let mergeReview: MergeReview | undefined;
  let coalesced:
    | ((
        | { kind: "move"; move: TeamsMove }
        | { kind: "resize"; resize: TeamsResize; ids: string[] }
      ) & {
        snapshot: NonNullable<TeamsSessionView["snapshot"]>;
        timer: ReturnType<typeof setTimeout>;
      })
    | undefined;
  const clearCoalesced = () => {
    clearTimeout(coalesced?.timer);
    coalesced = undefined;
    showStagedMove(false);
    showMoveProjection(undefined);
  };

  const history = { Undo: [] as HistoryEntry[], Redo: [] as HistoryEntry[] };
  const currentTextCut = (local: Draft): TextCut | undefined => {
    const state = session?.view();
    if (state?.status !== "ready" || !state.snapshot) return;
    const object = state.snapshot.objects.find(({ id }) => id === local.target);
    const head = object?.fields.find(({ id, field }) => id === local.target && field === "text");
    if (!object || !head) return;
    return { text: object.text, head, boardRevision: state.snapshot.board.lifecycleRevision };
  };
  const sameTextCut = (first: TextCut, second: TextCut | undefined) => {
    if (second === undefined) return false;
    return first.text === second.text &&
      first.head.head === second.head.head && first.head.revision === second.head.revision &&
      first.boardRevision === second.boardRevision;
  };
  const reviewCurrent = (review: MergeReview, cut = currentTextCut(review.local)) =>
    !review.stale && review.generation === reviewGeneration && sameTextCut(review.cut, cut);
  const submittedTextFor = (local: Draft) => {
    const action = intent?.command.action;
    return action?.kind === "replace-text" && action.id === local.target
      ? action.text : undefined;
  };
  const comparisonFor = (local: Draft): TextComparison | undefined => {
    if (local.phase !== "lost" || session?.view().status !== "ready") return;
    const cut = currentTextCut(local);
    const review = mergeReview?.local === local ? mergeReview : undefined;
    if (!cut && !review) return;
    if (!review && ((!local.newerPrivate && local.text === local.original) ||
        (cut?.head.head === local.precondition.head &&
          cut.head.revision === local.precondition.revision &&
          cut.boardRevision === local.boardRevision))) return;
    const canReplace = Boolean(cut && !intent && !coalesced && !retainedGeometry);
    const submitted = submittedTextFor(local);
    return {
      theirs: cut?.text ?? "",
      targetAvailable: Boolean(cut),
      canKeep: !intent || (submitted !== undefined && local.text !== submitted),
      canReplace,
      canOpen: canReplace || Boolean(review && !intent),
      ...(review ? { review: {
        proposal: review.proposal, unresolved: review.unresolved, resolved: review.resolved,
        open: review.open, busy: review.busy, composing: review.composing,
        stale: !reviewCurrent(review, cut),
      } } : {}),
    };
  };
  const renderDraft = () => {
    const comparison = editing && comparisonFor(editing);
    showDraft(
      editing && !editing.discarding
        ? {
            target: editing.target,
            text: editing.text,
            phase: editing.phase,
            competingEditor: editing.competingEditor,
            finishing: editing.finishing,
            dirty: editing.text !== editing.original || Boolean(editing.newerPrivate),
            sticky: editing.sticky,
            fullScreen: editing.fullScreen,
            ...(comparison ? { comparison } : {}),
          }
        : null,
    );
  };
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
    editing.recoveryProof = undefined;
    editing.competingEditor = undefined;
    if (editing.discarding || (editing.text === editing.original && !editing.newerPrivate && !intent))
      editing = undefined;
    else editing.phase = "lost";
    if (!editing) mergeReview = undefined;
    renderDraft();
  };
  let version = 0;
  let reviewGeneration = 0;
  const clear = (status: TeamsSessionView["status"]) => {
    showParticipants([]);
    showRemoteLeases(new Map());
    if (status !== "resnapshot") publishCursor.current = undefined;
    interruptComposition(editing);
    const localCreation = currentCreation.current;
    const submittedCreation = intent?.command.action;
    const unsentCreation = localCreation && (!submittedCreation ||
      (submittedCreation.kind !== "create-object" && submittedCreation.kind !== "create-sticky") ||
      submittedCreation.text !== localCreation.text);
    if (creationComposing.current || unsentCreation) {
      creationComposing.current = false;
      creationInterrupted.current = true;
      creationFinishing.current = false;
      creationGeneration.current++;
      clearTimeout(creationTimer.current);
    }
    version++;
    reviewGeneration++;
    showMoveProjection(undefined);
    showResizeLimitNotice("");
    showCommittedSize("");
    if (status === "invalidated") {
      clearTimeout(editing?.renewal);
      clearTimeout(editing?.autosave);
      editing = undefined;
      intent = undefined;
      mergeReview = undefined;
      showDraft(null);
      setActivity([]);
      setActivityOpen(false);
    }
    show({ state: { status, snapshot: null } });
  };
  const connectSocket = (
    current: ReturnType<typeof createTeamsSession>,
    ws: WebSocket,
  ) => {
    socket = latestSocket = ws;
    let handle: symbol | null = null;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let waitingForPong = false;
    let refreshing = false;
    let requestedRefresh = 0;
    let recoveryFailures = 0;
    let localConnection: string | undefined;
    let presenceRefreshNeeded = false;
    let pendingRoster: PresenceParticipant[] | undefined;
    const projectedLeases = new Map<string, LeasePresence>();
    let pendingLeaseProjection = false;
    const flushPresence = () => {
      if (!localConnection || current.view().status !== "ready") return;
      if (pendingRoster !== undefined) {
        showParticipants(pendingRoster.map(entry => ({
          ...entry, isLocal: entry.connectionId === localConnection,
        })));
        pendingRoster = undefined;
      }
      if (pendingLeaseProjection) {
        showRemoteLeases(new Map(projectedLeases));
        pendingLeaseProjection = false;
      }
    };
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let confirmationDeadline: ReturnType<typeof setTimeout> | undefined;
    let confirmationRetry: ReturnType<typeof setTimeout> | undefined;
    let confirmationRetries = 0;
    let cursorClearTimer: ReturnType<typeof setTimeout> | undefined;
    let flushCursorClear: (() => void) | undefined;
    const clearConfirmation = () => {
      clearTimeout(confirmationDeadline);
      clearTimeout(confirmationRetry);
      confirmationDeadline = confirmationRetry = undefined;
      confirmationRetries = 0;
    };
    const connectionAbort = new AbortController();
    const active = () => !controller.signal.aborted && socket === ws;
    disposeSocket = () => {
      connectionAbort.abort();
      clearTimeout(deadline);
      clearTimeout(limit);
      clearTimeout(heartbeat);
      clearTimeout(recoveryTimer);
      clearTimeout(cursorClearTimer);
      clearConfirmation();
      recoveryTimer = undefined;
      pendingRoster = undefined;
      projectedLeases.clear();
      pendingLeaseProjection = false;
      ws.close();
    };
    const purgeRetiredTransport = () => {
      clearTimeout(editing?.renewal);
      clearTimeout(editing?.autosave);
      clearTimeout(creationTimer.current);
      editing = undefined;
      intent = undefined;
      mergeReview = undefined;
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
    };
    const retainInterruptedTransport = () => {
      if (mergeReview) {
        // Apply mine has a separate, unsubmitted acquisition attempt. On
        // retirement return to the preserved editable proposal. A submitted
        // alternative must keep its association until its receipt settles.
        if (!mergeReview.submitted && mergeReview.priorProposal)
          mergeReview = mergeReview.priorProposal;
        mergeReview.stale = true;
        mergeReview.busy = false;
        mergeReview.composing = false;
      }
      if (intent) showMove("unknown");
      if (intent) trackMove(intent, "Awaiting confirmation");
      clearTimeout(creationTimer.current);
      loseDraft();
    };
    const stop = (terminal = false) => {
      // A local error may retire the socket before its policy close arrives.
      // The last generation still owns that denial until a replacement starts.
      if (
        !active() &&
        (!terminal || controller.signal.aborted || latestSocket !== ws)
      )
        return;
      if (terminal) {
        latestSocket = undefined;
        session = undefined;
      }
      socket = undefined;
      if (handle) {
        if (terminal) current.invalidate(handle);
        else current.close(handle);
      }
      clear(terminal ? "invalidated" : "reconnect");
      if (coalesced) clearCoalesced();
      if (terminal) purgeRetiredTransport();
      else retainInterruptedTransport();
      disposeSocket?.();
      disposeSocket = undefined;
    };
    // A receipt establishes the command outcome, not the visible canonical
    // cut. Bound confirmation on this connection independently of heartbeats
    // and ordinary snapshot demand. A stalled cut retires only this attempt;
    // reconnect retains the exact receipt/operation rather than resending it.
    const boundConfirmation = () => {
      const operation = intent;
      if (!operation?.cursor || confirmationDeadline !== undefined) return;
      confirmationDeadline = setTimeout(() => {
        if (active() && intent === operation) stop();
      }, 6_000);
    };
    const schedulePing = (delay: number) => {
      heartbeat = setTimeout(() => {
        if (!active()) return;
        waitingForPong = true;
        heartbeat = setTimeout(stop, 6_000);
        try {
          ws.send('{"type":"ping"}');
        } catch {
          stop();
        }
      }, delay);
    };
    deadline = setTimeout(stop, 4_000);
    let shape: TextProjector | undefined;
    // Overlay absolute geometry only while the current cut still carries
    // the command's input heads. An unrelated cut can safely keep it.
    const geometryFor = (
      operation: PendingMove | undefined,
      snapshot: TeamsSessionView["snapshot"],
    ): PendingGeometry | undefined => {
      if (!boardShell || !operation || !snapshot) return;
      if (
        snapshot.board.lifecycleRevision !==
          operation.command.expectedBoardRevision ||
        (operation.cursor !== undefined &&
          BigInt(snapshot.eventCursor) >= BigInt(operation.cursor))
      )
        return;
      const action = operation.command.action;
      const connector =
        action.kind === "edit-connector" && action.change.field !== "appearance"
          ? action
          : undefined;
      if (!operation.draftBoxes?.length && !connector) return;
      const targets = [...snapshot.objects, ...snapshot.connectors];
      if (
        !operation.command.preconditions.every((head) =>
          transportFirstHeadMatches(targets, head),
        )
      )
        return;
      return { boxes: operation.draftBoxes, connector };
    };
    const publishTransportCoalesced = (state: TeamsSessionView) => {
      if (coalesced && state.snapshot !== coalesced.snapshot) {
        const ids =
          coalesced.kind === "move" ? coalesced.move.ids : coalesced.ids;
        if (
          state.snapshot &&
          transformInputHeads(state.snapshot, ids) ===
            transformInputHeads(coalesced.snapshot, ids)
        ) {
          coalesced.snapshot = state.snapshot;
          if (coalesced.kind === "move")
            showMoveProjection({
              snapshot: state.snapshot,
              move: coalesced.move,
            });
        } else {
          clearCoalesced();
          showMove("conflict");
        }
      }
    };
    const recordTransportHistory = (operation: PendingMove) => {
      if (operation.history) {
        const { direction, entry } = operation.history;
        history[direction].pop();
        history[direction === "Undo" ? "Redo" : "Undo"].push(entry);
      } else {
        history.Redo.length = 0;
        if (operation.historyActionId)
          history.Undo.push({
            id: operation.historyActionId,
            ids: operation.ids,
            fields:
              operation.command.action.kind === "create-object"
                ? ["lifecycle", "position", "size", "text"]
                : operation.fields,
            groupEdit:
              operation.groupEdit ||
              operation.command.action.kind === "create-connector" ||
              operation.command.action.kind === "create-sticky",
            creation: operation.command.action.kind === "create-object",
            summary: activitySummary(operation),
          });
      }
      showHistory({
        Undo: history.Undo.length > 0,
        Redo: history.Redo.length > 0,
      });
    };
    const transportResizeSummary = (
      snapshot: NonNullable<TeamsSessionView["snapshot"]>,
      action: MoveCommand["action"],
      summary: string,
    ) => {
      if (
        action.kind === "transform-selection" &&
        action.transform.type === "resize"
      ) {
        const objects = snapshot.objects.filter(({ id }) =>
          action.ids.includes(id),
        );
        if (objects.length === action.ids.length) {
          const width =
            Math.max(...objects.map(({ x, width }) => x + width)) -
            Math.min(...objects.map(({ x }) => x));
          const height =
            Math.max(...objects.map(({ y, height }) => y + height)) -
            Math.min(...objects.map(({ y }) => y));
          const dimensions = `Size ${width} by ${height}`;
          showCommittedSize(dimensions);
          summary += ". " + dimensions;
        } else showCommittedSize("");
      }
      return summary;
    };
    const publishTransportCommit = (state: TeamsSessionView) => {
      if (
        intent?.cursor &&
        state.snapshot &&
        BigInt(state.snapshot.eventCursor) >= BigInt(intent.cursor)
      ) {
        recordTransportHistory(intent);
        const committed = intent;
        const action = committed.command.action;
        intent = undefined;
        clearConfirmation();
        if (mergeReview?.submitted === committed.command.operationId)
          mergeReview = undefined;
        let summary = activitySummary(committed);
        summary = transportResizeSummary(state.snapshot, action, summary);
        track(committed.command.operationId, summary, "Saved");
        showMove("committed");
        if (action.kind === "replace-text") {
          if (boardShell) settleEdit(state.snapshot, action.text, committed);
          else void discardDraft();
        }
        if (action.kind === "create-object" || action.kind === "create-sticky")
          settleCreation(state.snapshot, action.text, {
            id: action.id,
            head: committed.historyActionId,
          }, committed.command.expectedBoardRevision);
      }
    };
    const publish = (state: TeamsSessionView, projection: TextProjection) => {
      shape = projection.shape;
      show({ state, ...projection });
      flushPresence();
      showPendingGeometry(geometryFor(intent, state.snapshot));
      showMoveProjection((previous) =>
        previous?.snapshot === state.snapshot ? previous : undefined,
      );
      publishTransportCoalesced(state);
      if (
        editing &&
        state.snapshot &&
        !state.snapshot.objects.some(({ id }) => id === editing?.target)
      )
        loseDraft();
      publishTransportCommit(state);
      if (state.status === "ready" && intent?.cursor && state.snapshot &&
          BigInt(state.snapshot.eventCursor) < BigInt(intent.cursor)) {
        boundConfirmation();
        if (confirmationRetries < 2) {
          confirmationRetry ??= setTimeout(() => {
            confirmationRetry = undefined;
            confirmationRetries++;
            if (active() && intent?.cursor) void requestSnapshot();
          }, 500 * 2 ** confirmationRetries);
        }
      }
      if (editing?.phase === "lost") renderDraft();
      if (boardShell && editing?.phase === "ready" && state.status === "ready")
        scheduleEdit(editing);
      if (state.status === "ready") flushCursorClear?.();
    };
    const snapshotDiagnostic = (category: string) => {
      if (
        (window as Window & { __u2SnapshotDiagnostic?: boolean })
          .__u2SnapshotDiagnostic
      )
        console.info(`u2-snapshot-client:${category}`);
    };
    const retryRecovery = () => {
      if (!active() || current.view().status !== "resnapshot" ||
          ++recoveryFailures >= 3) return false;
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        void requestSnapshot();
      }, Math.min(2_000, 500 * 2 ** (recoveryFailures - 1)));
      return true;
    };
    const handleSnapshotFetchFailure = (stamp: number) => {
      if (!active() || stamp !== version) return;
      snapshotDiagnostic("refresh-failed");
      if (!retryRecovery()) stop();
    };
    const acceptSnapshotHeaders = (response: Response, stamp: number) => {
      snapshotDiagnostic(`headers-${response.status}`);
      if ([401, 403, 404].includes(response.status)) {
        stop(true);
        return false;
      }
      if (!active() || stamp !== version || !handle) {
        snapshotDiagnostic("obsolete-headers");
        return false;
      }
      if (!response.ok) {
        if (response.status < 500 || !retryRecovery()) stop();
        return false;
      }
      return true;
    };
    const refuseSnapshotStage = (reason: string, demand: number) => {
      snapshotDiagnostic("install-refused");
      // A newer resync demand may have superseded this already-issued
      // read. A stale response to the latest demand still fails closed.
      const supersededCut = reason === "stale" && demand !== requestedRefresh;
      if ((reason !== "retry" && !supersededCut) || !retryRecovery()) {
        stop(current.view().status === "invalidated");
      }
    };
    const settleSnapshotProjection = (
      staged: Exclude<ReturnType<typeof current.stageSnapshot>, string>,
      layouts: Awaited<ReturnType<typeof projectText>>,
      stamp: number,
      demand: number,
      presenceRefresh: string | undefined,
    ) => {
      if (!active() || stamp !== version) {
        snapshotDiagnostic("obsolete-projection");
        return true;
      }
      if (!staged.isCurrent()) return false;
      if (!layouts || !staged.commit()) {
        snapshotDiagnostic("install-refused");
        stop(current.view().status === "invalidated");
        return true;
      }
      recoveryFailures = 0;
      if (presenceRefresh && demand === requestedRefresh) presenceRefreshNeeded = false;
      snapshotDiagnostic("install-ok");
      publish(current.view(), layouts);
      return true;
    };
    const refresh = async (stamp: number, demand: number) => {
      snapshotDiagnostic("fetch-call");
      let response: Response;
      const presenceRefresh = presenceRefreshNeeded ? localConnection : undefined;
      try {
        response = await fetch(endpoint + "/snapshot", {
          ...(presenceRefresh && { headers: { "x-commonfield-presence-refresh": presenceRefresh } }),
          credentials: "same-origin",
          signal: AbortSignal.any([connectionAbort.signal, AbortSignal.timeout(6_000)]),
        });
      } catch {
        handleSnapshotFetchFailure(stamp);
        return;
      }
      if (!acceptSnapshotHeaders(response, stamp)) return;
      snapshotDiagnostic("decode-start");
      const decoded = snapshotSchema.safeParse(await response.json());
      snapshotDiagnostic(decoded.success ? "decode-ok" : "decode-invalid");
      if (!active() || stamp !== version || !handle) return;
      if (!decoded.success) {
        snapshotDiagnostic("install-refused");
        stop();
        return;
      }
      // Early events can arrive while asynchronous text qualification runs.
      // Re-stage the same fetched cut, and publish only a current full cut.
      while (active() && stamp === version) {
        const staged = current.stageSnapshot(handle, decoded.data);
        if (typeof staged === "string") {
          refuseSnapshotStage(staged, demand);
          return;
        }
        snapshotDiagnostic("project-start");
        const layouts = await projectText(staged.snapshot);
        snapshotDiagnostic(layouts ? "project-ok" : "project-unavailable");
        if (settleSnapshotProjection(staged, layouts, stamp, demand, presenceRefresh)) return;
      }
    };
    const rememberCommit = (operation: PendingMove, input: unknown) => {
      const result = outcome.safeParse(input);
      if (
        !active() ||
        intent !== operation ||
        !result.success ||
        result.data.operationId !== operation.command.operationId
      )
        return false;
      const ids = result.data.affectedIds;
      if (
        ids.length !== operation.ids.length ||
        new Set(ids).size !== ids.length ||
        !ids.every((id) => operation.ids.includes(id))
      )
        return false;
      operation.cursor = result.data.eventCursor;
      if (result.data.historyActionId)
        operation.historyActionId = result.data.historyActionId;
      boundConfirmation();
      // A receipt acknowledges the operation. Refresh or consume the
      // canonical event before reporting the visible move as committed.
      void requestSnapshot();
      return true;
    };
    const recoverReceipt = async (operation: PendingMove) => {
      const response = await fetch(
        endpoint + "/receipts/" + operation.command.operationId,
        {
          credentials: "same-origin",
          signal: AbortSignal.any([
            connectionAbort.signal,
            AbortSignal.timeout(5_000),
          ]),
        },
      );
      // Receipt 404 also covers a different receipt scope. Only explicit
      // authentication loss is terminal on this route.
      if (response.status === 401) stop(true);
      if (!response.ok || !active() || intent !== operation) return "unknown";
      const body: unknown = await response.json();
      if (!active() || intent !== operation) return "unknown";
      const absent = z
        .object({ state: z.literal("not-recorded"), operationId: z.uuid() })
        .safeParse(body);
      if (
        absent.success &&
        absent.data.operationId === operation.command.operationId
      )
        return "not-recorded";
      const receipt = z
        .object({
          state: z.literal("committed"),
          receiptKind: z.literal("object-command"),
          outcome: z.unknown(),
        })
        .safeParse(body);
      return receipt.success && rememberCommit(operation, receipt.data.outcome)
        ? "committed"
        : "unknown";
    };
    const postLease = async (
      local: Draft,
      action: "acquire" | "renew" | "release",
    ) => {
      if (!handle || !active()) return null;
      let pendingLease: Promise<Response> | undefined;
      let connection: { connectionId: string; writerEpoch: string } | undefined;
      current.handoff(handle, ({ tabProof, connectionId, writerEpoch }) => {
        connection = { connectionId, writerEpoch };
        pendingLease = fetch(endpoint + "/leases", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-csrf-token": csrf },
          body: JSON.stringify({
            action,
            tabProof,
            objectId: local.target,
            ...(local.proof ? { proof: local.proof } : {}),
          }),
          signal: AbortSignal.any([
            connectionAbort.signal,
            AbortSignal.timeout(5_000),
          ]),
        });
        return undefined;
      });
      if (pendingLease === undefined || !connection) return null;
      const response = await pendingLease;
      if (response.status === 401) stop(true);
      return { response, connection };
    };
    const requestLease = async (local: Draft, action: "acquire" | "renew") => {
      const result = await postLease(local, action);
      if (!result) return null;
      const { response, connection } = result;
      if (
        action === "acquire" &&
        response.status === 409 &&
        active() &&
        editing === local
      ) {
        const conflict = z
          .object({
            code: z.literal("lease_conflict"),
            ownerDisplayName: z.string().min(1).max(200),
          })
          .safeParse(await response.json().catch(() => null));
        if (conflict.success && active() && editing === local)
          local.competingEditor = conflict.data.ownerDisplayName;
      }
      if (!response.ok || !active() || editing !== local) return null;
      const grant = leaseReply.safeParse(await response.json());
      if (
        !grant.success ||
        grant.data.objectId !== local.target ||
        grant.data.proof.connectionId !== connection.connectionId ||
        grant.data.proof.writerEpoch !== connection.writerEpoch
      )
        return null;
      return grant.data;
    };
    const renewTransportDraft = (local: Draft) => {
      void requestLease(local, "renew").then(
        (renewed) => {
          if (
            editing === local &&
            local.phase === "ready" &&
            (!renewed || !armLease(local, renewed))
          )
            loseDraft();
        },
        () => {
          if (editing === local && local.phase === "ready") loseDraft();
        },
      );
    };
    const armLease = (
      local: Draft,
      grant: NonNullable<Awaited<ReturnType<typeof requestLease>>>,
    ) => {
      const ttl = Date.parse(grant.expiresAt) - Date.parse(grant.serverTime);
      if (!active() || editing !== local || ttl <= 10_000 || ttl > 30_000)
        return false;
      local.competingEditor = undefined;
      local.proof = grant.proof;
      local.phase = "ready";
      local.renewal = setTimeout(renewTransportDraft, 10_000, local);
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
      const proof = local.proof ?? local.recoveryProof;
      const status = proof
        ? (await postLease({ ...local, proof }, "release").catch(() => null))?.response.status
        : 204;
      if (editing !== local || !active()) return;
      if (status !== 204)
        showEditorNotice(
          status && status >= 400 && status < 500
            ? "Editing access release was refused."
            : "Editing access release could not be confirmed.",
        );
      editing = undefined;
      mergeReview = undefined;
      renderDraft();
    };
    const recoverTransportStickyRetry = async (operation: PendingMove) => {
      operation.sending = true;
      try {
        if (
          (await recoverReceipt(operation).catch(() => "unknown")) !==
            "not-recorded" ||
          !active() ||
          intent !== operation
        )
          return false;
      } finally {
        operation.sending = false;
      }
      return true;
    };
    const reacquireTransportLease = async (
      operation: PendingMove,
      local: Draft,
    ): Promise<Lease | null | undefined> => {
      const grant = await requestLease(local, "acquire").catch(() => null);
      if (!active() || intent !== operation || editing !== local) return null;
      if (grant && armLease(local, grant)) return grant.proof;
      else renderDraft();
      return undefined;
    };
    const prepareTransportTextRetry = async (
      operation: PendingMove,
      action: Extract<MoveCommand["action"], { kind: "replace-text" }>,
      explicitRetry: boolean,
    ) => {
      let lease: Lease | undefined;
      let settleRemoved = false;
      operation.sending = true;
      try {
        const receipt = await recoverReceipt(operation).catch(() => "unknown");
        if (receipt === "committed" || !active() || intent !== operation)
          return;
        const local = editing;
        const { status, snapshot } = current.view();
        if (
          receipt === "not-recorded" &&
          explicitRetry &&
          local?.target === action.id &&
          status === "ready" &&
          snapshot
        ) {
          const live = snapshot.objects.some(({ id }) => id === action.id);
          settleRemoved =
            !live &&
            snapshot.deleted.some(
              ({ id, kind }) =>
                id === action.id && (kind === "text" || kind === "sticky"),
            );
          if (live) {
            const renewed = await reacquireTransportLease(operation, local);
            if (renewed === null) return;
            lease = renewed;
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
      return { lease };
    };
    const retainTransportRejectedGeometry = (operation: PendingMove) => {
      const action = operation.command.action;
      let retainedKind: GeometryDraft["kind"] | undefined;
      if (
        action.kind === "edit-connector" &&
        action.change.field !== "appearance" &&
        action.change.bends?.length
      )
        retainedKind = "Bend";
      else if (boardShell && action.kind === "transform-selection")
        retainedKind = action.transform.type === "resize" ? "Resize" : "Move";
      if (retainedKind) {
        retainedGeometry = operation;
        showGeometryDraft({
          kind: retainedKind,
          stale: false,
          boxes: operation.draftBoxes,
        });
        showMove("idle");
        void requestSnapshot();
        return true;
      }

      return false;
    };
    const refuseTransportTextDraft = (
      action: MoveCommand["action"],
      status: number,
    ) => {
      if (action.kind === "replace-text") {
        if (
          boardShell &&
          status === 422 &&
          editing?.target === action.id &&
          editing.phase === "ready"
        ) {
          editing.rejectedText = action.text;
          editing.finishing = false;
          showEditorNotice("Not saved. Edit this draft and try again.");
          renderDraft();
          scheduleEdit(editing);
        } else {
          const local = editing;
          const previousProof = status === 409 && local?.target === action.id
            ? local.proof : undefined;
          loseDraft();
          // A definite conflict can leave a lease on this very connection.
          // Retain its conditional proof only for explicit reconciliation or
          // discard. Disconnect/denial clears it through loseDraft/clear.
          if (local && editing === local && previousProof) {
            local.recoveryProof = previousProof;
            renderDraft();
          }
        }
      }
    };
    const forgetExpiredHistory = (expired: PendingMove["history"]) => {
      if (!expired) return;
      const { direction, entry } = expired;
      if (history[direction].at(-1) === entry) history[direction].pop();
      showHistory({
        Undo: history.Undo.length > 0,
        Redo: history.Redo.length > 0,
      });
    };
    const restoreRejectedMerge = (attempted: MergeReview, submittedText: string) => {
      const review = attempted.priorProposal ?? attempted;
      const rejected = editing;
      clearTimeout(rejected?.renewal);
      clearTimeout(rejected?.autosave);
      if (rejected && rejected.text !== submittedText) {
        if (attempted.priorProposal) {
          // Keep the independently edited proposal and the still-newer
          // private draft distinct when the alternative write is refused.
          review.local.text = rejected.text;
          review.local.newerPrivate = true;
        } else review.proposal = rejected.text;
      }
      mergeReview = review;
      editing = review.local;
      delete review.submitted;
      review.stale = true;
      review.open = true;
      review.composing = false;
      review.busy = Boolean(rejected?.proof);
      loseDraft();
      return { review, rejected };
    };
    const refuseTransportOperation = async (
      operation: PendingMove,
      reply: Response,
    ) => {
      const expired =
        operation.history &&
        reply.status === 410 &&
        z
          .object({ code: z.literal("history_expired") })
          .safeParse(await reply.json().catch(() => null)).success;
      if (!active() || intent !== operation) return;
      intent = undefined;
      showMoveProjection(undefined);
      trackMove(operation, "Save failed");
      const action = operation.command.action;
      if (retainTransportRejectedGeometry(operation)) return;
      if (expired) forgetExpiredHistory(operation.history);
      showMove(expired ? "expired" : "conflict");
      if (action.kind === "create-object" || action.kind === "create-sticky")
        setRejectedCreation(action.text);
      if (action.kind !== "replace-text" || mergeReview?.submitted !== operation.command.operationId) {
        refuseTransportTextDraft(action, reply.status);
        void requestSnapshot();
        return;
      }
      const { review, rejected } = restoreRejectedMerge(mergeReview, action.text);
      void requestSnapshot();
      if (rejected?.proof) {
        await releaseReviewLease(review, rejected);
        if (active() && mergeReview === review) {
          review.busy = false;
          renderDraft();
        }
      }
    };
    const dispatchTransportCommand = (
      handle: symbol,
      operation: PendingMove,
      lease: Lease | undefined,
    ) => {
      let response: Promise<Response> | undefined;
      if (
        !current.handoff(handle, ({ tabProof }) => {
          response = fetch(endpoint + "/commands", {
            method: "POST",
            credentials: "same-origin",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": csrf,
            },
            body: JSON.stringify({
              ...operation.command,
              tabProof,
              ...(lease ? { leases: [lease] } : {}),
            }),
            signal: AbortSignal.any([
              connectionAbort.signal,
              AbortSignal.timeout(5_000),
            ]),
          });
          return undefined;
        }) ||
        response === undefined
      )
        return;
      return response;
    };
    const consumeTransportResponse = async (
      operation: PendingMove,
      response: Promise<Response>,
    ) => {
      const reply = await response;
      if (reply.status === 401) stop(true);
      if (!active() || intent !== operation) return true;
      if (reply.ok && rememberCommit(operation, await reply.json()))
        return true;
      if (
        reply.status === 409 ||
        reply.status === 410 ||
        reply.status === 422
      ) {
        await refuseTransportOperation(operation, reply);
        return true;
      }
      return false;
    };
    const settleTransportUnknown = async (operation: PendingMove) => {
      if (active() && intent === operation) {
        const recovered = await recoverReceipt(operation).catch(
          () => "unknown",
        );
        if (recovered !== "committed" && active() && intent === operation) {
          trackMove(operation, "Awaiting confirmation");
          showMove("unknown");
        }
      }
    };
    const send = async (operation: PendingMove, explicitRetry = false) => {
      if (!active() || !handle || intent !== operation || operation.sending)
        return;
      if (operation.cursor !== undefined) {
        boundConfirmation();
        void requestSnapshot();
        return;
      }
      const action = operation.command.action;
      if (
        explicitRetry &&
        (action.kind === "create-sticky" || action.kind === "set-sticky-colour")
      ) {
        if (!(await recoverTransportStickyRetry(operation))) return;
      }
      let lease = action.kind === "replace-text" ? editing?.proof : undefined;
      if (action.kind === "replace-text" && !lease) {
        const recovered = await prepareTransportTextRetry(
          operation,
          action,
          explicitRetry,
        );
        if (!recovered) return;
        lease = recovered.lease;
      }
      const response = dispatchTransportCommand(handle, operation, lease);
      if (response === undefined) return;
      operation.sending = true;
      showPendingGeometry(geometryFor(operation, current.view().snapshot));
      trackMove(operation, "Saving…");
      showMove("pending");
      try {
        if (await consumeTransportResponse(operation, response)) return;
      } catch {
        // A missing reply is not a rejection or a successful save.
      } finally {
        operation.sending = false;
      }
      await settleTransportUnknown(operation);
    };
    const queue = (
      ids: string[],
      action: MoveCommand["action"],
      displayed: TeamsSessionView["snapshot"],
      entry?: { direction: HistoryDirection; entry: HistoryEntry },
      local?: Draft,
      compareIds?: string[],
    ) => {
      const { snapshot, status } = current.view();
      if (
        !active() ||
        !handle ||
        intent ||
        retainedGeometry ||
        coalesced ||
        status !== "ready" ||
        !snapshot ||
        snapshot !== displayed ||
        !ids.length
      )
        return;
      const resizing =
        action.kind === "transform-selection" &&
        action.transform.type === "resize";
      const groupEdit =
        compareIds !== undefined || entry?.entry.groupEdit === true;
      const isCreation =
        action.kind === "create-object" ||
        action.kind === "create-sticky" ||
        action.kind === "create-connector";
      const fields = transportCommandFields(
        action,
        Boolean(local),
        entry?.entry.fields,
        resizing,
        isCreation,
      );
      const compared = compareIds ?? ids;
      const localHeads = transportCommandLocalHeads(
        snapshot,
        compared,
        ids,
        fields,
        groupEdit,
        entry,
        local,
      );
      if (!localHeads) return;
      const preconditions = [...localHeads];
      if (
        !appendTransportGeometryHeads(snapshot, action, fields, preconditions)
      )
        return;
      if (
        new Set(preconditions.map(({ id, field }) => id + ":" + field)).size !==
        preconditions.length
      )
        return;
      const command: MoveCommand = {
        contract: "teams-v1",
        boardId,
        operationId: crypto.randomUUID(),
        expectedBoardRevision:
          local?.boardRevision ?? snapshot.board.lifecycleRevision,
        action,
        preconditions,
      };
      labelOperation(
        transportOperationLabel(
          action,
          Boolean(local),
          entry?.direction,
          resizing,
        ),
      );
      let draftBoxes: PendingGeometry["boxes"];
      if (boardShell && action.kind === "transform-selection") {
        const members = snapshot.objects
          .filter((object) => ids.includes(object.id))
          .map(({ admission, ...object }) => ({
            ...object,
            ...(admission ? { admission } : {}),
          }));
        const transform = action.transform;
        const projected =
          transform.type === "resize"
            ? projectMixedResizeV1(
                members,
                transform.anchor,
                transform.scale,
                shape ?? (() => null),
              )
            : translateSelection(members, { x: transform.dx, y: transform.dy });
        draftBoxes = projected ?? undefined;
      }
      intent = {
        command,
        ids: [...ids],
        fields,
        groupEdit,
        sending: false,
        draftBoxes,
        ...(entry ? { history: entry } : {}),
      };
      void send(intent).catch(() => {
        if (active()) showMove("unknown");
      });
      return intent;
    };
    connectorCommand.current = (action, displayed) => {
      if (
        action.kind === "edit-connector" &&
        action.change.field !== "appearance" &&
        action.change.bends?.length
      )
        geometryInvoker =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      queue(
        [action.kind === "create-connector" ? action.connector.id : action.id],
        action,
        displayed,
      );
    };
    geometryActions.current = {
      retry() {
        const operation = retainedGeometry;
        const { status, snapshot } = current.view();
        if (
          !operation ||
          !active() ||
          !handle ||
          intent ||
          status !== "ready" ||
          !snapshot
        )
          return;
        const command = operation.command;
        if (
          snapshot.board.lifecycleRevision !== command.expectedBoardRevision ||
          !command.preconditions.every((expected) =>
            transportAnyHeadMatches(
              [...snapshot.connectors, ...snapshot.objects],
              expected,
            ),
          )
        ) {
          showGeometryDraft(
            (current) => current && { ...current, stale: true },
          );
          return;
        }
        retainedGeometry = undefined;
        intent = operation;
        showGeometryDraft(null);
        void send(operation).catch(() => {
          if (active()) showMove("unknown");
        });
      },
      discard() {
        if (!retainedGeometry) return;
        retainedGeometry = undefined;
        showGeometryDraft(null);
        const invoker = geometryInvoker;
        geometryInvoker = null;
        requestAnimationFrame(() => {
          if (!controller.signal.aborted && invoker?.isConnected)
            invoker.focus();
        });
      },
    };
    createText.current = (action, displayed) =>
      queue([action.id], action, displayed);
    movement.current = ({ ids, dx, dy }, displayed) => {
      const previous = coalesced;
      if (
        !active() ||
        intent ||
        !displayed ||
        current.view().snapshot !== displayed ||
        ids.length === 0 ||
        (previous &&
          (previous.kind !== "move" ||
            previous.snapshot !== displayed ||
            ids.length !== previous.move.ids.length ||
            ids.some((id, index) => id !== previous.move.ids[index])))
      )
        return;
      const targets = ids.map((id) => transportFindById(displayed.objects, id));
      if (targets.some((item) => !item)) return;
      const objects = targets
        .filter((item) => item !== undefined)
        .map(({ admission, ...object }) => ({
          ...object,
          ...(admission ? { admission } : {}),
        }));
      const projected = translateSelection(objects, {
        x: (previous?.move.dx ?? 0) + dx,
        y: (previous?.move.dy ?? 0) + dy,
      });
      if (!projected) return;
      const move = {
        ids: [...ids],
        dx: projected[0]!.x - objects[0]!.x,
        dy: projected[0]!.y - objects[0]!.y,
      };
      clearTimeout(coalesced?.timer);
      if (move.dx === 0 && move.dy === 0) {
        clearCoalesced();
        return;
      }
      labelOperation("Move");
      geometryInvoker =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      showEditorNotice("");
      showMove("idle");
      showStagedMove(true);
      if (boardShell) showMoveProjection({ snapshot: displayed, move });
      coalesced = {
        kind: "move",
        move,
        snapshot: displayed,
        timer: setTimeout(() => {
          const base = current.view().snapshot;
          const staged = coalesced?.snapshot;
          clearCoalesced();
          if (
            !base ||
            !staged ||
            transformInputHeads(base, move.ids) !==
              transformInputHeads(staged, move.ids)
          ) {
            showMove("conflict");
            return;
          }
          queue(
            move.ids,
            {
              kind: "transform-selection",
              ids: move.ids,
              transform: { type: "translate", dx: move.dx, dy: move.dy },
            },
            base,
          );
        }, 500),
      };
    };
    const stageTransportKeyboardResize = (
      resize: TeamsResize,
      displayed: NonNullable<TeamsSessionView["snapshot"]>,
      ids: string[],
    ) => {
      const { anchor, scale } = resize;

      const previous = coalesced;
      if (
        previous &&
        (previous.kind !== "resize" ||
          previous.snapshot !== displayed ||
          previous.resize.anchor.x !== anchor.x ||
          previous.resize.anchor.y !== anchor.y ||
          previous.ids.length !== ids.length ||
          previous.ids.some((id, index) => id !== ids[index]))
      )
        return;
      const total = (previous?.resize.scale ?? 1) - 1 + scale;
      const object =
        "id" in resize
          ? displayed.objects.find((target) => target.id === resize.id)
          : undefined;
      const projection =
        object?.kind === "sticky"
          ? resizeStickyFromCorner(object, "bottom-right", object.width * total)
          : null;
      if (object?.kind === "sticky" && !projection) return;
      const bounded =
        projection && object
          ? projection.width / object.width
          : fitResize(displayed, { ...resize, scale: total }, shape).scale;
      clearTimeout(previous?.timer);
      if (bounded === 1) {
        clearCoalesced();
        if (!previous && "ids" in resize)
          showResizeLimitNotice(
            scale < 1 ? "Minimum size reached" : "Maximum size reached",
          );
        return;
      }
      const accumulated = { ...resize, scale: bounded, keyboard: false };
      labelOperation("Resize");
      showMove("idle");
      showEditorNotice("");
      showStagedMove(true);
      coalesced = {
        kind: "resize",
        resize: accumulated,
        ids: [...ids],
        snapshot: displayed,
        timer: setTimeout(() => {
          const base = current.view().snapshot;
          const staged = coalesced?.snapshot;
          clearCoalesced();
          if (
            !base ||
            !staged ||
            transformInputHeads(base, ids) !== transformInputHeads(staged, ids)
          ) {
            showMove("conflict");
            return;
          }
          resizeSelection.current?.(accumulated, base);
        }, 500),
      };
    };
    resizeSelection.current = (resize, displayed) => {
      const { anchor, scale } = resize;
      const ids = "ids" in resize ? resize.ids : [resize.id];
      if (
        !active() ||
        !displayed ||
        current.view().snapshot !== displayed ||
        intent ||
        !ids.length
      )
        return;
      if (!coalesced && !retainedGeometry)
        geometryInvoker =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      showResizeLimitNotice("");
      if (resize.keyboard) {
        stageTransportKeyboardResize(resize, displayed, ids);
        return;
      }
      if (coalesced) return;
      const sendScale = (requested: number) =>
        queue(
          ids,
          {
            kind: "transform-selection",
            ids,
            transform: { type: "resize", anchor, scale: requested },
          },
          displayed,
        );
      if (
        "id" in resize &&
        displayed.objects.find(({ id }) => id === resize.id)?.kind === "sticky"
      ) {
        sendScale(scale);
        return;
      }
      const fitted = fitResize(displayed, resize, shape).scale;
      if (fitted !== 1) sendScale(fitted);
      else {
        labelOperation("Resize");
        showMove("conflict");
      }
    };
    groupEditSelection.current = ({ kind, ids }, displayed) => {
      if (!displayed || !ids.length) return;
      if (
        kind === "delete" &&
        ids.length === 1 &&
        displayed.connectors.some((link) => link.id === ids[0])
      ) {
        queue(ids, { kind, ids }, displayed, undefined, undefined, ids);
        return;
      }
      if (!ids.every((id) => transportIncludesId(displayed.objects, id)))
        return;
      const members = new Set(ids);
      const links = displayed.connectors.filter(({ start, end }) => {
        const a = start.kind === "attached" && members.has(start.objectId);
        const b = end.kind === "attached" && members.has(end.objectId);
        return kind === "duplicate" ? a && b : a || b;
      });
      const compared = [...ids, ...links.map(({ id }) => id)];
      if (kind === "delete")
        queue(
          compared,
          { kind, ids },
          displayed,
          undefined,
          undefined,
          compared,
        );
      else {
        const newIds = compared.map((sourceId) => ({
          sourceId,
          newId: crypto.randomUUID(),
        }));
        queue(
          newIds.map(({ newId }) => newId),
          { kind, ids, newIds },
          displayed,
          undefined,
          undefined,
          compared,
        );
      }
    };
    replayHistory.current = (direction, displayed) => {
      const entry = history[direction].at(-1);
      if (entry)
        queue(
          entry.ids,
          {
            kind: direction === "Undo" ? "undo" : "redo",
            historyActionId: entry.id,
          },
          displayed,
          { direction, entry },
        );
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
          showEditorNotice(
            "Editing is unavailable. Try again after the board updates.",
          );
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
      if (
        editing !== local ||
        !active() ||
        !local.proof ||
        local.phase !== "ready" ||
        local.composing ||
        local.interruptedComposition ||
        local.resumeRequired ||
        intent ||
        !text.ok
      )
        return;
      if (text.value === local.rejectedText) return;
      if (text.value !== local.original) {
        showEditorNotice("");
        queue(
          [local.target],
          { kind: "replace-text", id: local.target, text: text.value },
          current.view().snapshot,
          undefined,
          local,
        );
      } else if (local.finishing) void discardDraft();
    }
    function scheduleEdit(local: Draft) {
      clearTimeout(local.autosave);
      const text = validateStickyText(local.text);
      if (
        local.composing ||
        local.interruptedComposition ||
        local.resumeRequired ||
        intent ||
        !text.ok ||
        text.value === local.rejectedText
      )
        return;
      if (local.finishing) {
        saveDraft(local);
        return;
      }
      if (local.text !== local.original) {
        const remaining = 500 - (Date.now() - (local.editedAt ?? Date.now()));
        local.autosave = setTimeout(
          () => saveDraft(local),
          Math.max(0, remaining),
        );
      }
    }
    function settleEdit(
      snapshot: NonNullable<TeamsSessionView["snapshot"]>,
      saved: string,
      operation: PendingMove,
    ) {
      const local = editing;
      if (!local) return;
      if (local.text === saved && local.finishing) {
        void discardDraft();
        return;
      }
      const object = snapshot.objects.find(({ id }) => id === local.target);
      const head = object?.fields.find(({ field }) => field === "text");
      if (
        !head ||
        object?.text !== saved ||
        !operation.historyActionId ||
        head.head !== operation.historyActionId
      ) {
        loseDraft();
        return;
      }
      local.original = saved;
      local.precondition = head;
      local.boardRevision = snapshot.board.lifecycleRevision;
      local.newerPrivate = false;
      if (local.text !== saved) showMove("idle");
      renderDraft();
      if (local.phase === "ready") scheduleEdit(local);
    }
    function settleCreation(
      snapshot: NonNullable<TeamsSessionView["snapshot"]>,
      saved: string,
      identity:
        | ({ id: string; version?: string } & Partial<{
            head: string | undefined;
          }>)
        | undefined,
      originalBoardRevision: string,
    ) {
      const local = currentCreation.current;
      if (!local) return;
      const interrupted = creationComposing.current || creationInterrupted.current;
      clearTimeout(creationTimer.current);
      showCreation(null);
      if (!boardShell || (local.text === saved && !interrupted)) return;
      showMove("idle");
      const object = snapshot.objects.find(({ id }) => id === identity?.id);
      const head = object?.fields.find(({ field }) => field === "text");
      const exact =
        object?.text === saved &&
        head &&
        snapshot.board.lifecycleRevision === originalBoardRevision &&
        (identity?.version !== undefined
          ? object.version === identity.version
          : identity?.head === head.head);
      const retained: Draft = {
        target: identity?.id ?? "",
        text: local.text,
        original: saved,
        phase: "lost",
        sticky: Boolean(local.sticky),
        fullScreen: Boolean(local.fullScreen),
        // A later canonical head belongs to the collaborator's edit, never
        // to the submitted creation. A missing original revision deliberately
        // prevents ordinary retry and requires a fresh comparison.
        precondition: exact ? head : {
          id: identity?.id ?? "",
          field: "text",
          revision: "0",
          head: identity?.head ?? "",
        },
        boardRevision: originalBoardRevision,
        editedAt: local.editedAt,
        finishing: creationFinishing.current && !interrupted,
        interruptedComposition: interrupted,
      };
      editing = retained;
      if (exact) acquireDraft(retained);
      else renderDraft();
    }
    const finishTransportShellDraft = (local: Draft, explicit: boolean) => {
      if (local.phase !== "ready" && local.phase !== "opening") return;
      if (local.composing) return;
      if (local.interruptedComposition || local.resumeRequired) {
        if (!explicit) return;
        local.interruptedComposition = false;
        local.resumeRequired = false;
      }
      local.finishing = true;
      if (local.phase === "ready") scheduleEdit(local);
      renderDraft();
    };
    const makeReview = (mineOnly = false) => {
      const local = editing;
      if (!local || !active()) return;
      const comparison = comparisonFor(local);
      if (!comparison?.canOpen) return;
      const existing = mergeReview?.local === local ? mergeReview : undefined;
      if (existing && !mineOnly) {
        existing.open = true;
        existing.composing = false;
        renderDraft();
        return existing;
      }
      const cut = currentTextCut(local);
      if (!cut || !comparison.canReplace) return;
      let proposed: ReturnType<typeof proposeTextMerge>;
      if (mineOnly) {
        proposed = { text: local.text, unresolved: false };
      } else {
        const original = local.precondition.head ? local.original : undefined;
        proposed = proposeTextMerge(original, local.text, cut.text);
      }
      const review: MergeReview = {
        local, cut, generation: reviewGeneration, proposal: proposed.text,
        unresolved: proposed.unresolved, resolved: false, open: !mineOnly,
        busy: false, composing: false, stale: false,
        ...(mineOnly && existing ? { priorProposal: existing } : {}),
      };
      mergeReview = review;
      renderDraft();
      return review;
    };
    async function releaseReviewLease(review: MergeReview, holder: Draft) {
      const released = await postLease(holder, "release").catch(() => null);
      const status = released?.response.status;
      if (active() && mergeReview === review && status !== 204)
        showEditorNotice(status && status >= 400 && status < 500
          ? "Editing access release was refused."
          : "Editing access release could not be confirmed.");
      return status === 204;
    }
    const canSubmitReview = (review: MergeReview) =>
      active() && mergeReview === review && editing === review.local &&
      !intent && !coalesced && !retainedGeometry && reviewCurrent(review) &&
      !review.composing && (!review.unresolved || review.resolved);
    const restoreUnsubmittedReview = (review: MergeReview) => {
      review.busy = false;
      const previous = review.priorProposal;
      if (previous) {
        previous.stale ||= review.stale || !reviewCurrent(previous);
        mergeReview = previous;
      }
      renderDraft();
    };
    const queueReviewedText = (
      review: MergeReview,
      next: Draft,
      grant: NonNullable<Awaited<ReturnType<typeof requestLease>>>,
      text: string,
    ) => {
      // No new intent or changed cut can cross the held lease reply.
      if (!canSubmitReview(review)) return;
      const snapshot = current.view().snapshot;
      editing = next;
      const armed = armLease(next, grant);
      const operation = armed && queue([next.target],
        { kind: "replace-text", id: next.target, text }, snapshot, undefined, next);
      if (!operation) {
        clearTimeout(next.renewal);
        editing = review.local;
      }
      return operation;
    };
    const submitReview = async (review: MergeReview) => {
      if (review.busy || !canSubmitReview(review)) return;
      const text = validateStickyText(review.proposal);
      if (!text.ok || text.value === review.cut.text) return;
      review.busy = true;
      showEditorNotice("");
      renderDraft();
      const local = review.local;
      if (local.recoveryProof) {
        const released = await releaseReviewLease(review, { ...local, proof: local.recoveryProof });
        if (!active() || mergeReview !== review || editing !== local) return;
        if (released) local.recoveryProof = undefined;
        if (!canSubmitReview(review)) {
          review.stale = true;
          restoreUnsubmittedReview(review);
          return;
        }
      }
      const grant = await requestLease(local, "acquire").catch(() => null);
      if (!active() || mergeReview !== review || editing !== local) return;
      if (!grant) {
        showEditorNotice("Editing access is unavailable. Your merge is preserved.");
        restoreUnsubmittedReview(review);
        return;
      }
      local.recoveryProof = undefined;
      const next: Draft = {
        target: local.target, text: text.value, original: review.cut.text,
        phase: "lost", sticky: local.sticky, fullScreen: local.fullScreen,
        precondition: review.cut.head, boardRevision: review.cut.boardRevision,
        finishing: true,
      };
      const operation = queueReviewedText(review, next, grant, text.value);
      if (!operation) {
        // Release only the proof just issued on this connection.
        review.stale = true;
        await releaseReviewLease(review, { ...next, proof: grant.proof });
        if (active() && mergeReview === review) {
          restoreUnsubmittedReview(review);
        }
        return;
      }
      review.submitted = operation.command.operationId;
      review.busy = false;
      review.open = false;
      renderDraft();
    };
    editor.current = {
      open(id, displayed, initialText) {
        const { snapshot, status } = current.view();
        const object = snapshot?.objects.find((item) => item.id === id);
        const head = object?.fields.find(
          (field) => field.id === id && field.field === "text",
        );
        if (!active()) return;
        if (
          editing ||
          intent ||
          status !== "ready" ||
          !snapshot ||
          snapshot !== displayed ||
          !object ||
          !head
        ) {
          showEditorNotice(
            "Editing is unavailable. Try again after the board updates.",
          );
          return;
        }
        const local: Draft = {
          target: id,
          text: initialText ?? object.text,
          original: object.text,
          phase: "opening",
          sticky: object.kind === "sticky",
          fullScreen: object.kind === "sticky" && usesOwnScreenEditor(),
          ...(initialText === undefined ? {} : { editedAt: Date.now() }),
          precondition: head,
          boardRevision: snapshot.board.lifecycleRevision,
        };
        editing = local;
        acquireDraft(local, Boolean(boardShell && local.sticky));
      },
      retry() {
        const local = editing;
        const { snapshot, status } = current.view();
        if (
          local?.phase !== "lost" ||
          intent ||
          !active() ||
          status !== "ready" ||
          snapshot?.board.lifecycleRevision !== local.boardRevision
        )
          return;
        const head = snapshot.objects
          .find(({ id }) => id === local.target)
          ?.fields.find(({ field }) => field === "text");
        if (
          head?.head !== local.precondition.head ||
          head.revision !== local.precondition.revision
        ) {
          showEditorNotice("The object changed. Copy or discard this draft.");
          return;
        }
        // Acquiring access is not a submission of text that was never sent.
        // Keep normal autosave for subsequent deliberate input or finish.
        local.resumeRequired = local.text !== local.original || Boolean(local.newerPrivate);
        acquireDraft(local);
      },
      openMerge() {
        if (!mergeReview?.busy) makeReview();
      },
      changeMerge(text) {
        const review = mergeReview;
        if (!active() || !review?.open || review.busy || editing !== review.local) return;
        if (review.proposal !== text) review.resolved = false;
        review.proposal = text;
        renderDraft();
      },
      composeMerge(composing) {
        const review = mergeReview;
        if (!active() || !review?.open || review.busy || editing !== review.local) return;
        review.composing = composing;
        renderDraft();
      },
      resolveMerge(resolved) {
        const review = mergeReview;
        if (!active() || !review?.open || review.busy || editing !== review.local) return;
        review.resolved = resolved;
        renderDraft();
      },
      backToCompare() {
        if (!mergeReview || mergeReview.busy || !active()) return;
        mergeReview.open = false;
        mergeReview.composing = false;
        renderDraft();
      },
      reviewLatest() {
        const review = mergeReview;
        if (!review || review.busy || !active() || editing !== review.local || intent) return;
        const cut = currentTextCut(review.local);
        if (!cut) return;
        if (review.cut.text !== cut.text) {
          review.unresolved = true;
          review.resolved = false;
        }
        review.cut = cut;
        review.generation = reviewGeneration;
        review.stale = false;
        renderDraft();
      },
      saveMerge() {
        if (mergeReview?.open) void submitReview(mergeReview);
      },
      applyMine() {
        if (mergeReview?.busy) return;
        const local = editing;
        const cut = local && currentTextCut(local);
        if (!local || !cut) return;
        const text = validateStickyText(local.text);
        if (!text.ok || text.value === cut.text) return;
        const review = makeReview(true);
        if (review) void submitReview(review);
      },
      keepTheirs() {
        const local = editing;
        if (!active() || !local || !comparisonFor(local)?.canKeep || mergeReview?.busy) return;
        if (intent) {
          const submitted = submittedTextFor(local);
          if (submitted === undefined || submitted === local.text) return;
          // Dismiss only the unsent newer draft. The original immutable
          // operation and its receipt/retry state remain authoritative.
          clearTimeout(local.autosave);
          local.text = submitted;
          local.newerPrivate = false;
          local.editedAt = undefined;
          local.rejectedText = undefined;
          showEditorNotice("Newer draft discarded. Original save is still awaiting confirmation.");
          renderDraft();
          return;
        }
        mergeReview = undefined;
        void discardDraft();
      },
      change(text) {
        if (
          !editing ||
          (editing.phase !== "ready" &&
            !(boardShell && editing.sticky && editing.phase === "opening")) ||
          (!boardShell && intent)
        )
          return;
        if (editing.text === text) return;
        const submitted = submittedTextFor(editing);
        if (submitted !== undefined) editing.newerPrivate = text !== submitted;
        editing.text = text;
        editing.interruptedComposition = false;
        editing.resumeRequired = false;
        if (editing.rejectedText !== text) editing.rejectedText = undefined;
        showEditorNotice("");
        editing.editedAt = Date.now();
        if (boardShell) scheduleEdit(editing);
        renderDraft();
      },
      composition(composing) {
        if (
          !editing ||
          (editing.phase !== "ready" &&
            !(boardShell && editing.sticky && editing.phase === "opening"))
        )
          return;
        editing.composing = composing;
        if (boardShell) scheduleEdit(editing);
      },
      discard() {
        if (intent || !editing || mergeReview?.busy) return;
        if (boardShell && editing.phase === "opening") {
          editing.discarding = true;
          renderDraft();
        } else void discardDraft();
      },
      finish(explicit = true) {
        if (!editing) return;
        if (boardShell) {
          finishTransportShellDraft(editing, explicit);
          return;
        }
        if (!editing.proof || editing.phase !== "ready") return;
        if (intent) return;
        if (editing.text === editing.original) void discardDraft();
        else this.save();
      },
      save() {
        if (
          !editing?.proof ||
          editing.phase !== "ready" ||
          editing.composing ||
          editing.text === editing.original
        )
          return;
        if (editing.interruptedComposition) {
          showEditorNotice("Composition was interrupted. Edit the draft before saving.");
          return;
        }
        if (!validateStickyText(editing.text).ok) {
          showEditorNotice("Text is invalid. Edit or discard this draft.");
          return;
        }
        editing.resumeRequired = false;
        saveDraft(editing);
      },
    };
    writeSticky.current = (action, displayed) =>
      queue([action.id], action, displayed);
    retryMove.current = () => {
      if (intent)
        void send(intent, true).catch(() => {
          if (active()) showMove("unknown");
        });
    };
    const requestSnapshot = async () => {
      // Connection/cut version fences stale reads; it is not a request ID.
      // A receipt can request a newer read without changing that version.
      // Preserve that demand even while a pre-commit read is in flight.
      requestedRefresh++;
      let diagnostic = "request-start";
      if (!active()) diagnostic = "request-inactive";
      else if (refreshing) diagnostic = "request-coalesced";
      snapshotDiagnostic(diagnostic);
      if (refreshing || recoveryTimer !== undefined || !active()) return;
      refreshing = true;
      try {
        let request: number;
        let stamp: number;
        do {
          request = requestedRefresh;
          stamp = version;
          try {
            await refresh(stamp, request);
          } catch {
            // Body decoding and asynchronous projection can fail after a
            // newer live cut has already been published on this connection.
            // Only the request's still-current cut can retire that connection.
            if (active() && stamp === version) {
              snapshotDiagnostic("refresh-failed");
              stop();
            } else snapshotDiagnostic("obsolete-refresh-failed");
          }
        } while (active() && recoveryTimer === undefined && request !== requestedRefresh);
        if (active() && stamp === version && recoveryTimer === undefined) {
          clearTimeout(limit);
          limit = undefined;
        }
      } finally {
        refreshing = false;
      }
    };
    ws.onopen = () => {
      if (!active()) return;
      handle = current.open(ws.protocol);
      const subscribe = handle && current.subscribe(handle);
      if (!subscribe) {
        stop(true);
        return;
      }
      try {
        ws.send(JSON.stringify(subscribe));
      } catch {
        stop();
      }
    };
    let sentCursorAt = -Infinity;
    const publishTransportPresence = (
      protectedFrame: ReturnType<typeof decodeTeamsFrame>,
    ) => {
      if (!localConnection) return;
      if (protectedFrame?.type === "presence.changed") {
        pendingRoster = protectedFrame.participants;
        flushPresence();
      }
      if (protectedFrame?.type === "lease.changed") {
        if (!protectedFrame.ownerConnectionId || protectedFrame.ownerConnectionId === localConnection)
          projectedLeases.delete(protectedFrame.objectId);
        else if (projectedLeases.has(protectedFrame.objectId) || projectedLeases.size < 128)
          projectedLeases.set(protectedFrame.objectId, protectedFrame);
        pendingLeaseProjection = true;
        flushPresence();
      }
    };
    const deliverCursorClear = () => {
      cursorClearTimer = undefined;
      flushCursorClear?.();
    };
    const installCursorPublisher = (connectionId: string) => {
      localConnection = connectionId;
      const sendCursor = (cursor: { x: number; y: number } | null) => {
        if (!active() || current.view().status !== "ready") return;
        sentCursorAt = performance.now();
        try {
          ws.send(JSON.stringify({ type: "presence", ...(cursor && {
            cursor: { x: Math.round(cursor.x * 4) / 4, y: Math.round(cursor.y * 4) / 4 },
          }) }));
        } catch {
          stop();
        }
      };
      let cursorClearPending = false;
      flushCursorClear = () => {
        if (!cursorClearPending || !active() || current.view().status !== "ready") return;
        clearTimeout(cursorClearTimer);
        cursorClearTimer = undefined;
        const delay = 100 - (performance.now() - sentCursorAt);
        if (delay > 0) {
          cursorClearTimer = setTimeout(deliverCursorClear, delay);
          return;
        }
        cursorClearPending = false;
        sendCursor(null);
      };
      publishCursor.current = (cursor) => {
        clearTimeout(cursorClearTimer);
        cursorClearTimer = undefined;
        if (!active()) return;
        cursorClearPending = !cursor;
        // A same-connection resnapshot may span the trailing deadline.
        // Keep only the pending departure, and flush it on the next
        // authorized publication. New movement cancels the old departure.
        if (!cursor) flushCursorClear?.();
        else if (current.view().status === "ready" && performance.now() - sentCursorAt >= 100)
          sendCursor(cursor);
      };
      schedulePing(2_000);
    };
    const consumeOptionalRoster = (wire: string | undefined, frame: unknown) => {
      // An already-admitted socket may drop an invalid optional roster
      // without replacing the ordered board cut. Before admission, every
      // incoming frame still passes through the ordinary session fence.
      if (localConnection && wire !== undefined && frame && typeof frame === "object" &&
          "type" in frame && frame.type === "presence.changed") {
        const projected = presenceEncoder.encode(wire).byteLength <= presenceProjectionCap
          ? decodeTeamsFrame(dualProofProfile, frame) : null;
        if (projected?.type === "presence.changed") publishTransportPresence(projected);
        else {
          pendingRoster = [];
          flushPresence();
        }
        return true;
      }
      return false;
    };
    const enterTransportResnapshot = (priorStatus: TeamsSessionView["status"]) => {
      // A stream of recovery frames must not keep extending the cut deadline.
      if (priorStatus !== "resnapshot") {
        if (priorStatus === "ready") presenceRefreshNeeded = true;
        pendingRoster = undefined;
        projectedLeases.clear();
        pendingLeaseProjection = false;
        clear("resnapshot");
        if (coalesced) {
          clearCoalesced();
          showMove("idle");
          showEditorNotice("The staged change was cancelled while the board refreshed. Apply it again.");
        }
      }
      limit ??= setTimeout(stop, 6_000);
      void requestSnapshot();
    };
    ws.onmessage = (event) => {
      if (!active() || !handle) return;
      const wire = typeof event.data === "string" ? event.data : undefined;
      let frame: unknown;
      try {
        frame = wire === undefined ? undefined : JSON.parse(wire);
      } catch {
        frame = undefined;
      }
      if (consumeOptionalRoster(wire, frame)) return;
      const priorStatus = current.view().status;
      const result = current.receive(handle, frame);
      if (result === "invalidated" || result === "reconnect") {
        stop(result === "invalidated");
        return;
      }
      const protectedFrame = decodeTeamsFrame(dualProofProfile, frame);
      if (
        result === "accepted" &&
        protectedFrame?.type === "subscription.ready"
      ) installCursorPublisher(protectedFrame.connectionId);
      publishTransportPresence(protectedFrame);
      if (waitingForPong && protectedFrame?.type === "session.pong") {
        waitingForPong = false;
        clearTimeout(heartbeat);
        schedulePing(4_000);
      }
      if (result === "ignored") return;
      clearTimeout(deadline);
      const next = current.view();
      if (next.status === "resnapshot") {
        enterTransportResnapshot(priorStatus);
      } else if (next.status === "ready" && next.snapshot) {
        clearTimeout(limit);
        limit = setTimeout(stop, 6_000);
        const stamp = ++version;
        void projectText(next.snapshot).then(
          (layouts) => {
            if (!active() || stamp !== version) return;
            clearTimeout(limit);
            limit = undefined;
            if (!layouts) stop();
            else publish(next, layouts);
          },
          () => {
            if (active() && stamp === version) stop();
          },
        );
      }
    };
    ws.onerror = () => stop();
    ws.onclose = (event) =>
      stop(
        event.code === 1008 ||
          event.code === 4401 ||
          event.code === 4403 ||
          event.code === 4404,
      );
  };
  const ensureTransportSession = async () => {
    if (!session) {
      const response = await requestGrant(endpoint, csrf, controller.signal);
      if (controller.signal.aborted) return false;
      if (response.status !== 201) {
        clear(response.status >= 500 ? "reconnect" : "invalidated");
        return false;
      }
      session = createTeamsSession(scope, response.grant);
      if (session.view().status === "invalidated") {
        clear("invalidated");
        return false;
      }
    }
    if (controller.signal.aborted) return false;
    return true;
  };
  const start = async () => {
    if (pending || socket || controller.signal.aborted) return;
    pending = true;
    clear("awaiting-ready");
    try {
      if (!(await ensureTransportSession())) return;
      if (controller.signal.aborted) return;
      const current = session;
      if (!current) return;
      const url = new URL(
        "/ws/teams/v1/boards/" + encodeURIComponent(boardId),
        location.href,
      );
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(url, [
        dualProofProfile,
        "commonfield-csrf." + csrf,
      ]);
      connectSocket(current, ws);
    } catch {
      if (!controller.signal.aborted) clear("reconnect");
    } finally {
      pending = false;
    }
  };
  retry.current = () => {
    void start();
  };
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
}

function ConnectedTeamsBoard({
  boardId,
  teamId,
  csrf,
  boardShell,
  inviteOpen,
  onOpenObjects,
  cameraKey,
  phoneActions,
}: Scope) {
  const [view, setView] = useState<View>({
    state: { status: "awaiting-ready", snapshot: null },
  });
  const [stagedMove, setStagedMove] = useState(false);
  const [moveProjection, setMoveProjection] = useState<PendingTeamsMove>();
  const [pendingGeometry, setPendingGeometry] = useState<PendingGeometry>();
  const [resizeLimitNotice, setResizeLimitNotice] = useState("");
  const [committedSize, setCommittedSize] = useState("");
  const [geometryDraft, setGeometryDraft] = useState<GeometryDraft | null>(
    null,
  );
  const geometryRetry = useRef<HTMLButtonElement>(null);
  const geometryActions = useRef<
    { retry(): void; discard(): void } | undefined
  >(undefined);
  useEffect(() => {
    if (
      geometryDraft?.kind === "Bend" &&
      !geometryDraft.stale &&
      view.state.status === "ready"
    )
      geometryRetry.current?.focus();
  }, [geometryDraft, view.state.status]);
  const presenceScope = useMemo(() => Symbol(), [boardId, teamId, csrf]);
  const [presenceProjection, setPresenceProjection] = useState<{
    scope: symbol; participants: ParticipantView[];
  }>();
  const [leaseProjection, setLeaseProjection] = useState<{
    scope: symbol; leases: Map<string, LeasePresence>;
  }>();
  const participants = presenceProjection?.scope === presenceScope ? presenceProjection.participants : [];
  const remoteLeases = leaseProjection?.scope === presenceScope ? leaseProjection.leases : new Map<string, LeasePresence>();
  const publishCursor = useRef<
    ((cursor: { x: number; y: number } | null) => void) | undefined
  >(undefined);
  const [moveStatus, setMoveStatus] = useState<MoveStatus>("idle");
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [activityOpen, setActivityOpen] = useState(false);
  const activityDialog = useRef<HTMLDialogElement>(null);
  const activityInvoker = useRef<HTMLElement | null>(null);
  const activityVisible =
    activityOpen && view.state.status === "ready" && !inviteOpen;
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
  const [operationLabel, setOperationLabel] = useState<OperationLabel>("Move");
  const [availability, setAvailability] = useState({ Undo: false, Redo: false });
  const [editorNotice, setEditorNotice] = useState("");
  const [draft, setDraft] = useState<VisibleDraft | null>(null);
  const [creation, setCreation] = useState<Creation | null>(null);
  const currentCreation = useRef<Creation | null>(null);
  const showCreation = useCallback((next: Creation | null) => {
    currentCreation.current = next;
    setCreation(next);
  }, []);
  const creationComposing = useRef(false);
  const creationInterrupted = useRef(false);
  const creationFinishing = useRef(false);
  const creationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [creationError, setCreationError] = useState(false);
  const [rejectedCreation, setRejectedCreation] = useState<string | null>(null);
  const creationInput = useRef<HTMLTextAreaElement>(null);
  const narrowSticky = Boolean(
    boardShell &&
      (creation?.fullScreen || draft?.fullScreen) &&
      view.state.status === "ready",
  );
  const mobileDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = mobileDialog.current;
    if (!narrowSticky || !dialog) return;
    const invoker =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;
    const board = dialog.parentElement;
    const viewport = window.visualViewport;
    const measure = () => {
      dialog.style.setProperty(
        "--visual-viewport-width",
        `${viewport?.width ?? innerWidth}px`,
      );
      dialog.style.setProperty(
        "--visual-viewport-height",
        `${viewport?.height ?? innerHeight}px`,
      );
      dialog.style.setProperty(
        "--visual-viewport-left",
        `${viewport?.offsetLeft ?? 0}px`,
      );
      dialog.style.setProperty(
        "--visual-viewport-top",
        `${viewport?.offsetTop ?? 0}px`,
      );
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
        const returnTarget =
          invoker?.isConnected && invoker !== document.body
            ? invoker
            : board?.querySelector<HTMLElement>(
                '[data-canvas-selection][aria-pressed="true"], [data-testid="canvas"]',
              );
        returnTarget?.focus();
      });
    };
  }, [narrowSticky]);
  const createText = useRef<
    | ((
        action: Extract<MoveCommand["action"], { kind: "create-object" }>,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >(undefined);
  const creationGeneration = useRef(0);
  const writeSticky = useRef<
    | ((
        action: Extract<
          MoveCommand["action"],
          { kind: "create-sticky" | "set-sticky-colour" }
        >,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >(undefined);
  const connectorCommand = useRef<
    | ((
        action: TeamsConnectorAction,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >(undefined);
  const creating = creation !== null;
  useEffect(() => {
    if (creating && view.state.status === "ready" && !inviteOpen)
      creationInput.current?.focus({ preventScroll: true });
  }, [creating, inviteOpen, view.state.status]);
  const draftInput = useRef<HTMLTextAreaElement>(null);
  const retry = useRef<(() => void) | undefined>(undefined);
  const movement = useRef<
    | ((move: TeamsMove, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >(undefined);
  const resizeSelection = useRef<
    | ((resize: TeamsResize, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >(undefined);
  const groupEditSelection = useRef<
    | ((edit: TeamsGroupEdit, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >(undefined);
  const retryMove = useRef<(() => void) | undefined>(undefined);
  const replayHistory = useRef<
    | ((
        direction: HistoryDirection,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >(undefined);
  const editor = useRef<TransportEditor | undefined>(undefined);
  const draftPhase = draft?.phase;
  const finishingDraft = draft?.finishing;
  useEffect(() => {
    if (
      view.state.status === "ready" &&
      draftPhase === "ready" &&
      !finishingDraft &&
      !inviteOpen &&
      document.activeElement !== draftInput.current
    )
      draftInput.current?.focus({ preventScroll: true });
  }, [draftPhase, finishingDraft, inviteOpen, view.state.status]);
  useLayoutEffect(() => {
    if (!boardShell || view.state.status !== "ready") return;
    let input: HTMLTextAreaElement | null = null;
    if (creation && !creation.sticky) input = creationInput.current;
    else if (draft && !draft.sticky) input = draftInput.current;
    if (!input) return;
    input.style.height = "0px";
    input.style.height = `${Math.max(24, input.scrollHeight + input.offsetHeight - input.clientHeight)}px`;
  }, [boardShell, creation, draft, view.state]);
  useEffect(
    () =>
      connectTeamsTransport({
        boardId,
        teamId,
        csrf,
        boardShell,
        setActivity,
        showStagedMove: setStagedMove,
        showMoveProjection: setMoveProjection,
        showDraft: setDraft,
        showParticipants: entries => setPresenceProjection({ scope: presenceScope, participants: entries }),
        showRemoteLeases: leases => setLeaseProjection({ scope: presenceScope, leases }),
        publishCursor,
        creationComposing,
        creationInterrupted,
        creationTimer,
        showResizeLimitNotice: setResizeLimitNotice,
        showCommittedSize: setCommittedSize,
        setActivityOpen,
        show: setView,
        creationGeneration,
        showCreation,
        showGeometryDraft: setGeometryDraft,
        showMove: setMoveStatus,
        showHistory: setAvailability,
        showEditorNotice: setEditorNotice,
        showPendingGeometry: setPendingGeometry,
        setRejectedCreation,
        labelOperation: setOperationLabel,
        connectorCommand,
        geometryActions,
        createText,
        movement,
        resizeSelection,
        groupEditSelection,
        replayHistory,
        draftInput,
        currentCreation,
        creationFinishing,
        editor,
        writeSticky,
        retryMove,
        retry,
      }),
    [boardId, teamId, csrf, boardShell, showCreation, presenceScope],
  );

  const unsettled = moveStatus === "pending" || moveStatus === "unknown";
  const canMove =
    view.state.status === "ready" &&
    !unsettled &&
    !draft &&
    !creation &&
    !geometryDraft;
  const canAct = canMove && !stagedMove;
  const flushCreation = useCallback(async () => {
    const local = currentCreation.current;
    if (
      !local ||
      creationComposing.current ||
      creationInterrupted.current ||
      unsettled ||
      view.state.status !== "ready"
    )
      return;
    const validated = validateStickyText(local.text);
    if (!validated.ok || validated.value === rejectedCreation) return;
    if (local.sticky) {
      if (
        projectLegacyStickyGeometry(local.position)?.admission !== "current"
      ) {
        setCreationError(true);
        return;
      }
      writeSticky.current?.(
        {
          kind: "create-sticky",
          id: crypto.randomUUID(),
          colour: "yellow",
          text: validated.value,
          position: local.position,
        },
        view.state.snapshot,
      );
      return;
    }
    const width = 240;
    const generation = ++creationGeneration.current;
    const layout = await import("./text-layout-v1-entry.js")
      .then(({ loadTextLayoutV1 }) => loadTextLayoutV1())
      .catch(() => null);
    if (
      generation !== creationGeneration.current ||
      local !== currentCreation.current ||
      creationComposing.current ||
      creationInterrupted.current
    )
      return;
    const projected = layout?.(validated.value, width);
    if (!projected || !fitsTextLayoutV1(local.position, projected)) {
      setCreationError(true);
      return;
    }
    createText.current?.(
      {
        kind: "create-object",
        id: crypto.randomUUID(),
        kindOfObject: "text",
        text: validated.value,
        position: local.position,
        width,
      },
      view.state.snapshot,
    );
  }, [unsettled, view.state, rejectedCreation]);
  useEffect(() => {
    if (
      !boardShell ||
      creation?.editedAt === undefined ||
      creationComposing.current ||
      creationInterrupted.current ||
      unsettled ||
      creationError ||
      view.state.status !== "ready"
    )
      return;
    const validated = validateStickyText(creation.text);
    if (!validated.ok || validated.value === rejectedCreation) return;
    const remaining = creationFinishing.current
      ? 0
      : Math.max(0, 500 - (Date.now() - creation.editedAt));
    const timer = setTimeout(() => {
      flushCreation();
    }, remaining);
    creationTimer.current = timer;
    return () => clearTimeout(timer);
  }, [
    boardShell,
    creation,
    unsettled,
    creationError,
    rejectedCreation,
    view.state.status,
    flushCreation,
  ]);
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
    if (!creation.sticky && creation.text === "" && !unsettled)
      discardCreation();
    else flushCreation();
  };
  const saveStatus = transportSaveStatus({
    stagedMove,
    moveStatus,
    geometryDraft,
    creationError,
    draft,
    creation,
  });
  const {
    creationDraftKind,
    editorDraftKind,
    creationPlaceholder,
    creationDiscardLabel,
    editorChipLabel,
    saveStatusIcon,
    geometryStaleNotice,
  } = transportEditorLabels({
    creation,
    draft,
    boardShell,
    moveStatus,
    saveStatus,
    geometryDraft,
  });
  const mobileSaveLabel = (
    <output className="mobile-save-status">{saveStatus}</output>
  );
  const creationForm = renderTransportCreationForm({
    creation,
    boardShell,
    creationDraftKind,
    flushCreation,
    finishCreation,
    creationComposing,
    creationInput,
    unsettled,
    view,
    creationPlaceholder,
    creationTimer,
    currentCreation,
    showCreation,
    creationInterrupted,
    creationGeneration,
    showCreationError: setCreationError,
    creationError,
    rejectedCreation,
    narrowSticky,
    mobileSaveLabel,
    discardCreation,
    creationDiscardLabel,
  });
  const editorForm = renderTransportEditorForm({
    draft,
    view,
    boardShell,
    editorDraftKind,
    draftInput,
    editor,
    unsettled,
    narrowSticky,
    editorChipLabel,
    showEditorNotice: setEditorNotice,
    mobileSaveLabel,
  });
  const editedObject = view.state.snapshot?.objects.find(
    ({ id }) => id === draft?.target,
  );
  const boardDraft = projectTransportBoardDraft({
    narrowSticky,
    boardShell,
    creation,
    creationForm,
    view,
    editedObject,
    editorForm,
    draft,
  });
  const operationStatus =
    operationLabel +
    {
      idle: "",
      pending: " pending",
      unknown: " outcome unknown",
      committed: " committed",
      conflict: " rejected. Refreshing the board.",
      expired: " history expired.",
    }[moveStatus];
  const retryOperation = moveStatus === "unknown" &&
    view.state.status === "ready" && (
      <button
        type="button"
        aria-label={`Retry ${operationLabel.toLowerCase()}`}
        onClick={() => retryMove.current?.()}
      >
        {boardShell ? "Retry" : `Retry ${operationLabel.toLowerCase()}`}
      </button>
    );
  const saveControls = renderTransportSaveControls({
    inviteOpen,
    narrowSticky,
    saveStatus,
    saveStatusIcon,
    moveStatus,
    retryOperation,
    activityInvoker,
    setActivityOpen,
  });
  const boardContent = renderTransportBoardContent({
    view,
    participants,
    boardShell,
    publishCursor,
    cameraKey,
    boardDraft,
    inviteOpen,
    onOpenObjects,
    saveControls,
    phoneActions,
    canAct,
    showCreationError: setCreationError,
    setRejectedCreation,
    creationFinishing,
    creationComposing,
    creationInterrupted,
    showCreation,
    writeSticky,
    connectorCommand,
    canMove,
    movement,
    stagedMove,
    moveProjection,
    moveStatus,
    pendingGeometry,
    resizeSelection,
    geometryDraft,
    groupEditSelection,
    editor,
    availability,
    replayHistory,
    remoteLeases,
    geometryStaleNotice,
    geometryRetry,
    geometryActions,
    retry,
    activityVisible,
    activityDialog,
    setActivityOpen,
    activity,
    operationLabel,
    resizeLimitNotice,
    narrowSticky,
    operationStatus,
    committedSize,
    retryOperation,
    mobileDialog,
    editedObject,
    creation,
    finishCreation,
    creationForm,
    editorForm,
    editorNotice,
    draft,
  });
  return boardContent;
}

type renderTransportCreationFormProps = {
  creation: Creation | null;
  boardShell: boolean | undefined;
  creationDraftKind: "sticky" | "text";
  flushCreation: () => Promise<void>;
  finishCreation: (explicit?: boolean) => void;
  creationComposing: React.RefObject<boolean>;
  creationInput: React.RefObject<HTMLTextAreaElement | null>;
  unsettled: boolean;
  view: View;
  creationPlaceholder: "Type a note" | "Type text";
  creationTimer: React.RefObject<NodeJS.Timeout | undefined>;
  currentCreation: React.RefObject<Creation | null>;
  showCreation: (next: Creation | null) => void;
  creationInterrupted: React.RefObject<boolean>;
  creationGeneration: React.RefObject<number>;
  showCreationError: React.Dispatch<React.SetStateAction<boolean>>;
  creationError: boolean;
  rejectedCreation: string | null;
  narrowSticky: boolean;
  mobileSaveLabel: React.JSX.Element;
  discardCreation: () => void;
  creationDiscardLabel: string;
};
function renderTransportCreationForm({
  creation,
  boardShell,
  creationDraftKind,
  flushCreation,
  finishCreation,
  creationComposing,
  creationInput,
  unsettled,
  view,
  creationPlaceholder,
  creationTimer,
  currentCreation,
  showCreation,
  creationInterrupted,
  creationGeneration,
  showCreationError,
  creationError,
  rejectedCreation,
  narrowSticky,
  mobileSaveLabel,
  discardCreation,
  creationDiscardLabel,
}: renderTransportCreationFormProps) {
  if (!creation) return null;
  const handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined =
    boardShell
      ? (event) => {
          if (
            event.key !== "Escape" ||
            event.nativeEvent.isComposing ||
            creationComposing.current
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          finishCreation();
        }
      : undefined;

  return (
    creation && (
      <form
        className={boardShell ? "board-inline-draft" : undefined}
        data-draft-kind={boardShell ? creationDraftKind : undefined}
        aria-label={creation.sticky ? "New sticky note" : "New standalone text"}
        onSubmit={(event) => {
          event.preventDefault();
          if (!boardShell) flushCreation();
        }}
        onBlur={
          boardShell
            ? (event) => {
                if (
                  event.target instanceof HTMLTextAreaElement &&
                  !event.currentTarget.contains(event.relatedTarget)
                )
                  finishCreation(false);
              }
            : undefined
        }
      >
        {renderTransportCreationFormPart1({
          handleEscape,
          boardShell,
          creation,
          creationInput,
          creationDraftKind,
          unsettled,
          view,
          creationPlaceholder,
          creationComposing,
          creationTimer,
          currentCreation,
          showCreation,
          creationInterrupted,
          creationGeneration,
          showCreationError,
        })}
        {renderTransportCreationFormPart2({ creationError, creation })}
        {renderTransportCreationFormPart3({
          boardShell,
          rejectedCreation,
          creation,
        })}
        {renderTransportCreationFormPart4({
          boardShell,
          handleEscape,
          unsettled,
          view,
          creation,
        })}
        {renderTransportCreationFormPart5({
          boardShell,
          creationError,
          creation,
        })}
        {renderTransportCreationFormPart6({
          narrowSticky,
          mobileSaveLabel,
          handleEscape,
          unsettled,
          discardCreation,
          finishCreation,
          boardShell,
          creationDiscardLabel,
        })}
      </form>
    )
  );
}

type renderTransportEditorFormProps = {
  draft: VisibleDraft | null;
  view: View;
  boardShell: boolean | undefined;
  editorDraftKind: "text" | "sticky";
  draftInput: React.RefObject<HTMLTextAreaElement | null>;
  editor: React.RefObject<TransportEditor | undefined>;
  unsettled: boolean;
  narrowSticky: boolean;
  editorChipLabel: string;
  showEditorNotice: React.Dispatch<React.SetStateAction<string>>;
  mobileSaveLabel: React.JSX.Element;
};
function mergeReviewStatus(
  comparison: TextComparison,
  review: VisibleMergeReview,
  validation: ReturnType<typeof validateStickyText> | null,
): string {
  if (!comparison.targetAvailable) return "The object is no longer available. Your private proposal is preserved.";
  if (review.stale) return "The board changed. Review the latest version before saving.";
  if (review.busy) return "Checking editing access…";
  if (review.unresolved && !review.resolved) return "Resolve incompatible edits before saving.";
  if (validation && !validation.ok) return "Enter valid text, up to 2,000 characters.";
  return "";
}

function useMergeReviewKeyboard(
  review: VisibleMergeReview | undefined,
  editor: React.RefObject<TransportEditor | undefined>,
) {
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = review?.busy;
  const composing = review?.composing;
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    // Keep key events inside the review, including from its scrollable readers.
    const handleKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key !== "Escape" || event.isComposing || composing || busy) return;
      event.preventDefault();
      editor.current?.backToCompare();
    };
    panel.addEventListener("keydown", handleKeyDown);
    return () => panel.removeEventListener("keydown", handleKeyDown);
  }, [review?.open, composing, busy, editor]);
  return dialog;
}

function TextConflictComparison({ comparison, mine, editor }: Readonly<{
  comparison: TextComparison;
  mine: string;
  editor: React.RefObject<TransportEditor | undefined>;
}>) {
  const review = comparison.review;
  const open = Boolean(review?.open);
  const mergeButton = useRef<HTMLButtonElement>(null);
  const proposedInput = useRef<HTMLTextAreaElement>(null);
  const mergeDialog = useMergeReviewKeyboard(review, editor);
  const wasOpen = useRef(false);
  const wasBusy = useRef(false);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) proposedInput.current?.focus({ preventScroll: true });
    else if (open && wasBusy.current && !review?.busy) proposedInput.current?.focus({ preventScroll: true });
    else if (!open && wasOpen.current) mergeButton.current?.focus({ preventScroll: true });
    wasOpen.current = open;
    wasBusy.current = Boolean(review?.busy);
  }, [open, review?.busy]);
  const disabled = !comparison.canReplace || Boolean(review?.busy);
  const mineValidation = validateStickyText(mine);
  const mineMatches = mineValidation.ok && mineValidation.value === comparison.theirs;
  const validation = review ? validateStickyText(review.proposal) : null;
  const canSave = review && !disabled && !review.stale && !review.composing &&
    (!review.unresolved || review.resolved) && validation?.ok &&
    validation.value !== comparison.theirs;
  return (
    <div className="teams-text-comparison">
      <div hidden={open}>
        <section aria-label="Current board text">
          <h3>Current board text</h3>
          {comparison.targetAvailable ? <pre>{comparison.theirs}</pre> : <p>The object is no longer available.</p>}
        </section>
        <div className="teams-merge-actions">
          <button type="button" disabled={!comparison.canKeep || review?.busy}
            onClick={() => editor.current?.keepTheirs()}>Keep theirs</button>
          <button type="button" disabled={disabled || !mineValidation.ok || mineMatches}
            onClick={() => editor.current?.applyMine()}>Apply mine</button>
          <button ref={mergeButton} type="button" disabled={!comparison.canOpen || review?.busy}
            onClick={() => editor.current?.openMerge()}>Merge versions</button>
        </div>
        {comparison.targetAvailable && (!mineValidation.ok || mineMatches) && (
          <p><output>{mineMatches
            ? "Your draft already matches the current board text."
            : "Your draft is invalid. Edit a merge proposal or keep theirs."}</output></p>
        )}
      </div>
      {review?.open && (
        <dialog
          open
          ref={mergeDialog}
          aria-label="Merge versions"
          className="teams-merge-panel"
          style={{
            position: "static", inset: "auto", width: "auto", height: "auto",
            margin: 0, padding: 0, border: 0, backgroundColor: "transparent",
            color: "inherit", unicodeBidi: "isolate",
          }}
        >
          <h2>Merge versions</h2>
          <div className="teams-merge-versions">
            <section aria-label="Current board text">
              <h3>Current board text</h3>
              {comparison.targetAvailable ? <pre>{comparison.theirs}</pre> : <p>The object is no longer available.</p>}
            </section>
            <section aria-label="Your draft">
              <h3>Your draft</h3>
              <pre>{mine}</pre>
            </section>
          </div>
          <label className="teams-merge-proposal">
            {"Proposed merge"}
            <textarea ref={proposedInput} rows={5} value={review.proposal} readOnly={review.busy}
              onChange={event => editor.current?.changeMerge(event.currentTarget.value)}
              onCompositionStart={() => editor.current?.composeMerge(true)}
              onCompositionEnd={event => {
                editor.current?.changeMerge(event.currentTarget.value);
                editor.current?.composeMerge(false);
              }} />
          </label>
          {review.unresolved && (
            <label className="teams-merge-resolution">
              <input type="checkbox" checked={review.resolved} disabled={review.busy || review.stale}
                onChange={event => editor.current?.resolveMerge(event.currentTarget.checked)} />
              {"I resolved the conflicting edits"}
            </label>
          )}
          <div>
            <output>{mergeReviewStatus(comparison, review, validation)}</output>
          </div>
          <div className="teams-merge-actions">
            <button type="button" disabled={review.busy}
              onClick={() => editor.current?.backToCompare()}>Back to compare</button>
            {review.stale && <button type="button" disabled={disabled}
              onClick={() => {
                editor.current?.reviewLatest();
                proposedInput.current?.focus();
              }}>Review latest version</button>}
            <button type="button" className="teams-merge-save" disabled={!canSave}
              onClick={() => editor.current?.saveMerge()}>Save merge</button>
          </div>
        </dialog>
      )}
    </div>
  );
}
function renderTransportEditorForm({
  draft,
  view,
  boardShell,
  editorDraftKind,
  draftInput,
  editor,
  unsettled,
  narrowSticky,
  editorChipLabel,
  showEditorNotice,
  mobileSaveLabel,
}: renderTransportEditorFormProps) {
  if (!draft) return null;
  const handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined =
    boardShell
      ? (event) => {
          if (
            event.key !== "Escape" ||
            event.nativeEvent.isComposing ||
            (draft.phase !== "ready" && draft.phase !== "opening")
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          editor.current?.finish();
        }
      : undefined;

  return (
    draft &&
    view.state.status === "ready" && (
      <section
        className={boardShell ? "board-inline-draft" : undefined}
        data-merge-comparison={draft.comparison ? "true" : undefined}
        data-draft-kind={boardShell ? editorDraftKind : undefined}
        aria-label={boardShell ? "Edit board object" : "Teams text editor"}
        onBlur={
          boardShell
            ? (event) => {
                if (
                  !draft.fullScreen &&
                  event.target === draftInput.current &&
                  !event.currentTarget.contains(event.relatedTarget)
                )
                  editor.current?.finish(false);
              }
            : undefined
        }
      >
        {draft.comparison &&
          <TextConflictComparison comparison={draft.comparison} mine={draft.text} editor={editor} />}
        {!draft.comparison?.review?.open && <>
        {renderTransportEditorFormPart1({
          handleEscape,
          boardShell,
          draftInput,
          draft,
          unsettled,
          editorDraftKind,
          editor,
        })}
        {renderTransportEditorFormPart2({ boardShell, draft })}
        {renderTransportEditorFormPart3({
          boardShell,
          narrowSticky,
          draft,
          editorChipLabel,
        })}
        {renderTransportEditorFormPart4({ boardShell, draft })}
        {renderTransportEditorFormPart5({
          draft,
          boardShell,
          unsettled,
          handleEscape,
          editor,
          showEditorNotice,
          draftInput,
        })}
        {renderTransportEditorFormPart6({
          boardShell,
          handleEscape,
          draft,
          unsettled,
          editor,
        })}
        {renderTransportEditorFormPart7({
          narrowSticky,
          mobileSaveLabel,
          handleEscape,
          draft,
          unsettled,
          editor,
        })}
        </>}
      </section>
    )
  );
}

function renderTransportSaveControls({
  inviteOpen,
  narrowSticky,
  saveStatus,
  saveStatusIcon,
  moveStatus,
  retryOperation,
  activityInvoker,
  setActivityOpen,
}: {
  inviteOpen: boolean | undefined;
  narrowSticky: boolean;
  saveStatus: string;
  saveStatusIcon: string;
  moveStatus: MoveStatus;
  retryOperation: false | React.JSX.Element;
  activityInvoker: React.RefObject<HTMLElement | null>;
  setActivityOpen: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  return (
    !inviteOpen &&
    !narrowSticky && (
      <div className="teams-save-controls">
        {saveStatus && (
          <div className="teams-save-pill" data-outcome={saveStatus}>
            <span aria-hidden="true">{saveStatusIcon}</span>
            <output
              title={
                moveStatus === "unknown" ? "Awaiting confirmation" : undefined
              }
            >
              {saveStatus}
            </output>
            {!narrowSticky && retryOperation}
          </div>
        )}
        <button
          className="teams-board-quiet teams-history-entry"
          type="button"
          aria-label="History"
          title="History"
          aria-haspopup="dialog"
          onClick={(event) => {
            activityInvoker.current = event.currentTarget;
            setActivityOpen(true);
          }}
        >
          <ToolIcon name="history" />
        </button>
      </div>
    )
  );
}

type renderTransportBoardContentProps = {
  view: View;
  participants: ParticipantView[];
  boardShell: boolean | undefined;
  publishCursor: React.RefObject<
    ((cursor: { x: number; y: number } | null) => void) | undefined
  >;
  cameraKey: string | undefined;
  boardDraft:
    | {
        colour?: "yellow";
        position: { x: number; y: number };
        width: number;
        height: number;
        content: React.JSX.Element;
        placement: true;
      }
    | {
        colour?: "yellow" | "pink" | "blue" | "green" | "orange" | "purple";
        position: { x: number; y: number };
        width: number;
        height: number;
        content: React.JSX.Element;
      }
    | undefined;
  inviteOpen: boolean | undefined;
  onOpenObjects: (() => void) | undefined;
  saveControls: false | React.JSX.Element;
  phoneActions: PhoneChromeActions | undefined;
  canAct: boolean;
  showCreationError: React.Dispatch<React.SetStateAction<boolean>>;
  setRejectedCreation: React.Dispatch<React.SetStateAction<string | null>>;
  creationFinishing: React.RefObject<boolean>;
  creationComposing: React.RefObject<boolean>;
  creationInterrupted: React.RefObject<boolean>;
  showCreation: (next: Creation | null) => void;
  writeSticky: React.RefObject<
    | ((
        action: Extract<
          MoveCommand["action"],
          { kind: "create-sticky" | "set-sticky-colour" }
        >,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  connectorCommand: React.RefObject<
    | ((
        action: TeamsConnectorAction,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  canMove: boolean;
  movement: React.RefObject<
    | ((move: TeamsMove, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >;
  stagedMove: boolean;
  moveProjection: PendingTeamsMove | undefined;
  moveStatus: MoveStatus;
  pendingGeometry: PendingGeometry | undefined;
  resizeSelection: React.RefObject<
    | ((resize: TeamsResize, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >;
  geometryDraft: GeometryDraft | null;
  groupEditSelection: React.RefObject<
    | ((edit: TeamsGroupEdit, displayed: TeamsSessionView["snapshot"]) => void)
    | undefined
  >;
  editor: React.RefObject<TransportEditor | undefined>;
  availability: { Undo: boolean; Redo: boolean };
  replayHistory: React.RefObject<
    | ((
        direction: HistoryDirection,
        displayed: TeamsSessionView["snapshot"],
      ) => void)
    | undefined
  >;
  remoteLeases: Map<string, LeasePresence>;
  geometryStaleNotice: string;
  geometryRetry: React.RefObject<HTMLButtonElement | null>;
  geometryActions: React.RefObject<
    { retry(): void; discard(): void } | undefined
  >;
  retry: React.RefObject<(() => void) | undefined>;
  activityVisible: boolean;
  activityDialog: React.RefObject<HTMLDialogElement | null>;
  setActivityOpen: React.Dispatch<React.SetStateAction<boolean>>;
  activity: ActivityRow[];
  operationLabel: OperationLabel;
  resizeLimitNotice: string;
  narrowSticky: boolean;
  operationStatus: string;
  committedSize: string;
  retryOperation: false | React.JSX.Element;
  mobileDialog: React.RefObject<HTMLDialogElement | null>;
  editedObject:
    | NonNullable<TeamsSessionView["snapshot"]>["objects"][number]
    | undefined;
  creation: Creation | null;
  finishCreation: (explicit?: boolean) => void;
  creationForm: React.JSX.Element | null;
  editorForm: false | React.JSX.Element | null;
  editorNotice: string;
  draft: VisibleDraft | null;
};
function renderTransportBoardContent({
  view,
  participants,
  boardShell,
  publishCursor,
  cameraKey,
  boardDraft,
  inviteOpen,
  onOpenObjects,
  saveControls,
  phoneActions,
  canAct,
  showCreationError,
  setRejectedCreation,
  creationFinishing,
  creationComposing,
  creationInterrupted,
  showCreation,
  writeSticky,
  connectorCommand,
  canMove,
  movement,
  stagedMove,
  moveProjection,
  moveStatus,
  pendingGeometry,
  resizeSelection,
  geometryDraft,
  groupEditSelection,
  editor,
  availability,
  replayHistory,
  remoteLeases,
  geometryStaleNotice,
  geometryRetry,
  geometryActions,
  retry,
  activityVisible,
  activityDialog,
  setActivityOpen,
  activity,
  operationLabel,
  resizeLimitNotice,
  narrowSticky,
  operationStatus,
  committedSize,
  retryOperation,
  mobileDialog,
  editedObject,
  creation,
  finishCreation,
  creationForm,
  editorForm,
  editorNotice,
  draft,
}: renderTransportBoardContentProps) {
  return (
    <>
      {renderTransportBoardContentPart1({
        view,
        participants,
        boardShell,
        publishCursor,
        cameraKey,
        boardDraft,
        inviteOpen,
        onOpenObjects,
        saveControls,
        phoneActions,
        canAct,
        showCreationError,
        setRejectedCreation,
        creationFinishing,
        creationComposing,
        creationInterrupted,
        showCreation,
        writeSticky,
        connectorCommand,
        canMove,
        movement,
        stagedMove,
        moveProjection,
        pendingGeometry,
        moveStatus,
        resizeSelection,
        geometryDraft,
        groupEditSelection,
        editor,
        availability,
        replayHistory,
      })}
      {view.state.status === "ready" && !inviteOpen &&
        <BoardParticipants participants={participants} boardShell={boardShell} />}
      {renderTransportBoardContentPart2({ view, remoteLeases, participants })}
      {renderTransportBoardContentPart3({
        geometryDraft,
        view,
        geometryStaleNotice,
        geometryRetry,
        geometryActions,
      })}
      {renderTransportBoardContentPart4({
        boardShell,
        activityVisible,
        activityDialog,
        setActivityOpen,
        activity,
      })}
      {renderTransportBoardContentPart5({
        boardShell,
        stagedMove,
        operationLabel,
      })}
      {renderTransportBoardContentPart6({ resizeLimitNotice, view })}
      {renderTransportBoardContentPart7({
        boardShell,
        narrowSticky,
        moveStatus,
        view,
        operationStatus,
        operationLabel,
        committedSize,
      })}
      {renderTransportBoardContentPart8({
        boardShell,
        narrowSticky,
        retryOperation,
      })}
      {renderTransportBoardContentPart9({
        narrowSticky,
        mobileDialog,
        editedObject,
        creation,
        finishCreation,
        editor,
        creationForm,
        editorForm,
        moveStatus,
        editorNotice,
        operationStatus,
        retryOperation,
      })}
      {renderTransportBoardContentPart10({
        narrowSticky,
        boardDraft,
        boardShell,
        view,
        creationForm,
        editorForm,
      })}
      {renderTransportBoardContentPart11({ narrowSticky, editorNotice })}
      {renderTransportBoardContentPart12({ draft, view })}
      {renderTransportBoardContentPart13({ view, retry, boardShell })}
    </>
  );
}

function appendTransportGeometryHeads(
  snapshot: NonNullable<TeamsSessionView["snapshot"]>,
  action: MoveCommand["action"],
  fields: string[],
  preconditions: MoveCommand["preconditions"],
) {
  const geometryTargets = new Set<string>();
  const addEndpoint = (end: { kind: string; objectId?: string }) => {
    if (end.kind === "attached" && end.objectId)
      geometryTargets.add(end.objectId);
  };
  if (action.kind === "create-connector") {
    addEndpoint(action.connector.start);
    addEndpoint(action.connector.end);
  } else if (
    action.kind === "edit-connector" &&
    action.change.field !== "appearance"
  ) {
    const link = snapshot.connectors.find(({ id }) => id === action.id);
    if (!link) return false;
    const groups =
      action.change.field === "route"
        ? ["endpoints"]
        : ["route", "bends"].filter((field) => !fields.includes(field));
    preconditions.push(
      ...link.fields.filter(({ field }) => groups.includes(field)),
    );
    addEndpoint(link.start);
    addEndpoint(link.end);
    if (action.change.field === "endpoints") {
      addEndpoint(action.change.start);
      addEndpoint(action.change.end);
    }
  }
  if (
    action.kind === "transform-selection" &&
    !appendTransportSelectionHeads(snapshot, action, preconditions, addEndpoint)
  )
    return false;
  for (const targetId of geometryTargets) {
    const target = snapshot.objects.find(({ id }) => id === targetId);
    if (!target) return false;
    preconditions.push(
      ...transportMissingEndpointHeads(
        target,
        targetId,
        connectorEndpointGeometryGroups(target.kind),
        preconditions,
      ),
    );
  }
  return true;
}

function appendTransportSelectionHeads(
  snapshot: NonNullable<TeamsSessionView["snapshot"]>,
  action: Extract<MoveCommand["action"], { kind: "transform-selection" }>,
  preconditions: MoveCommand["preconditions"],
  addEndpoint: (end: { kind: string; objectId?: string }) => void,
) {
  for (const id of action.ids) {
    const target = transportFindById(snapshot.objects, id);
    if (!target) return false;
    for (const field of selectionGeometryInputGroups(target.kind)) {
      if (preconditions.some((head) => head.id === id && head.field === field))
        continue;
      const head = target.fields.find(
        (head) => head.id === id && head.field === field,
      );
      if (!head) return false;
      preconditions.push(head);
    }
  }
  for (const link of snapshot.connectors) {
    if (
      ![link.start, link.end].some(
        (end) => end.kind === "attached" && action.ids.includes(end.objectId),
      )
    )
      continue;
    preconditions.push(
      ...link.fields.filter(({ field }) =>
        ["endpoints", "route", "bends"].includes(field),
      ),
    );
    addEndpoint(link.start);
    addEndpoint(link.end);
  }

  return true;
}

function renderTransportCreationFormPart1({
  handleEscape,
  boardShell,
  creation,
  creationInput,
  creationDraftKind,
  unsettled,
  view,
  creationPlaceholder,
  creationComposing,
  creationTimer,
  currentCreation,
  showCreation,
  creationInterrupted,
  creationGeneration,
  showCreationError,
}: Pick<
  renderTransportCreationFormProps,
  | "boardShell"
  | "creation"
  | "creationInput"
  | "creationDraftKind"
  | "unsettled"
  | "view"
  | "creationPlaceholder"
  | "creationComposing"
  | "creationTimer"
  | "currentCreation"
  | "showCreation"
  | "creationInterrupted"
  | "creationGeneration"
  | "showCreationError"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  if (!creation) return null;
  return (
    <label>
      <span className={boardShell ? "sr-only" : undefined}>
        {creation.sticky ? "Sticky text" : "New text"}
      </span>
      <textarea
        onKeyDown={handleEscape}
        ref={creationInput}
        value={creation.text}
        data-draft-kind={boardShell ? creationDraftKind : undefined}
        readOnly={(!boardShell && unsettled) || view.state.status !== "ready"}
        placeholder={boardShell ? creationPlaceholder : undefined}
        style={
          boardShell && !creation.sticky
            ? { minHeight: "24px", padding: 0 }
            : undefined
        }
        onCompositionStart={() => {
          creationComposing.current = true;
          clearTimeout(creationTimer.current);
        }}
        onCompositionEnd={(event) => {
          creationComposing.current = false;
          const local = currentCreation.current;
          if (local)
            showCreation({
              ...local,
              text: event.currentTarget.value,
              editedAt: Date.now(),
            });
        }}
        onChange={(event) => {
          creationInterrupted.current = false;
          creationGeneration.current++;
          showCreationError(false);
          showCreation({
            ...creation,
            text: event.target.value,
            editedAt: Date.now(),
          });
        }}
      />
    </label>
  );
}

function renderTransportCreationFormPart2({
  creationError,
  creation,
}: Pick<renderTransportCreationFormProps, "creationError" | "creation">) {
  if (!creation) return null;
  return (
    creationError && (
      <p>
        <output>
          {creation.sticky
            ? "This sticky cannot be placed here. Move it inside the board."
            : "Text does not fit here or the layout is unavailable."}
        </output>
      </p>
    )
  );
}

function renderTransportCreationFormPart3({
  boardShell,
  rejectedCreation,
  creation,
}: Pick<
  renderTransportCreationFormProps,
  "boardShell" | "rejectedCreation" | "creation"
>) {
  if (!creation) return null;
  return (
    boardShell &&
    rejectedCreation !== null &&
    rejectedCreation === creation.text && (
      <p>
        <output>Not saved. Edit this draft and try again.</output>
      </p>
    )
  );
}

function renderTransportCreationFormPart4({
  boardShell,
  handleEscape,
  unsettled,
  view,
  creation,
}: Pick<
  renderTransportCreationFormProps,
  "boardShell" | "unsettled" | "view" | "creation"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  if (!creation) return null;
  return (
    !boardShell && (
      <button
        onKeyDown={handleEscape}
        type="submit"
        disabled={
          unsettled ||
          view.state.status !== "ready" ||
          !validateStickyText(creation.text).ok
        }
      >
        {creation.sticky ? "Create sticky" : "Create text"}
      </button>
    )
  );
}

function renderTransportCreationFormPart5({
  boardShell,
  creationError,
  creation,
}: Pick<
  renderTransportCreationFormProps,
  "boardShell" | "creationError" | "creation"
>) {
  if (!creation) return null;
  return (
    boardShell &&
    !creationError &&
    creation.editedAt !== undefined &&
    !validateStickyText(creation.text).ok && (
      <p>
        <output>Text is invalid. Edit or discard this draft.</output>
      </p>
    )
  );
}

function renderTransportCreationFormPart6({
  narrowSticky,
  mobileSaveLabel,
  handleEscape,
  unsettled,
  discardCreation,
  finishCreation,
  boardShell,
  creationDiscardLabel,
}: Pick<
  renderTransportCreationFormProps,
  | "narrowSticky"
  | "mobileSaveLabel"
  | "unsettled"
  | "discardCreation"
  | "finishCreation"
  | "boardShell"
  | "creationDiscardLabel"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  return narrowSticky ? (
    <div className="mobile-sticky-actions">
      {mobileSaveLabel}
      <button
        onKeyDown={handleEscape}
        type="button"
        className="mobile-discard"
        aria-label="Discard draft"
        disabled={unsettled}
        onClick={discardCreation}
      >
        ×
      </button>
      <button
        onKeyDown={handleEscape}
        type="button"
        className="mobile-commit"
        aria-label="Done editing"
        onClick={() => finishCreation()}
      >
        ✓
      </button>
    </div>
  ) : (
    <button
      onKeyDown={handleEscape}
      type="button"
      disabled={unsettled}
      onClick={discardCreation}
      aria-label={boardShell ? "Discard draft" : undefined}
    >
      {creationDiscardLabel}
    </button>
  );
}

function renderTransportEditorFormPart1({
  handleEscape,
  boardShell,
  draftInput,
  draft,
  unsettled,
  editorDraftKind,
  editor,
}: Pick<
  renderTransportEditorFormProps,
  | "boardShell"
  | "draftInput"
  | "draft"
  | "unsettled"
  | "editorDraftKind"
  | "editor"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  if (!draft) return null;
  return (
    <label>
      <span className={boardShell ? "sr-only" : undefined}>Text draft</span>
      <textarea
        onKeyDown={handleEscape}
        ref={draftInput}
        value={draft.text}
        readOnly={
          (draft.phase !== "ready" &&
            !(boardShell && draft.sticky && draft.phase === "opening")) ||
          (!boardShell && unsettled)
        }
        data-draft-kind={boardShell ? editorDraftKind : undefined}
        style={
          boardShell && !draft.sticky
            ? { minHeight: "24px", padding: 0 }
            : undefined
        }
        onCompositionStart={() => editor.current?.composition(true)}
        onCompositionEnd={(event) => {
          editor.current?.change(event.currentTarget.value);
          editor.current?.composition(false);
        }}
        onChange={(event) => editor.current?.change(event.target.value)}
      />
    </label>
  );
}

function renderTransportEditorFormPart2({
  boardShell,
  draft,
}: Pick<renderTransportEditorFormProps, "boardShell" | "draft">) {
  if (!draft) return null;
  return (
    boardShell &&
    draft.phase === "opening" && (
      <output>Waiting for editing access. Text stays in this draft.</output>
    )
  );
}

function renderTransportEditorFormPart3({
  boardShell,
  narrowSticky,
  draft,
  editorChipLabel,
}: Pick<
  renderTransportEditorFormProps,
  "boardShell" | "narrowSticky" | "draft" | "editorChipLabel"
>) {
  if (!draft) return null;
  return (
    boardShell &&
    !narrowSticky &&
    draft.phase === "ready" && (
      <span className="board-editing-chip">{editorChipLabel}</span>
    )
  );
}

function renderTransportEditorFormPart4({
  boardShell,
  draft,
}: Pick<renderTransportEditorFormProps, "boardShell" | "draft">) {
  if (!draft) return null;
  return (
    boardShell &&
    draft.phase === "ready" &&
    !validateStickyText(draft.text).ok && (
      <p>
        <output>Text is invalid. Edit or discard this draft.</output>
      </p>
    )
  );
}

function renderTransportEditorFormPart5({
  draft,
  boardShell,
  unsettled,
  handleEscape,
  editor,
  showEditorNotice,
  draftInput,
}: Pick<
  renderTransportEditorFormProps,
  | "draft"
  | "boardShell"
  | "unsettled"
  | "editor"
  | "showEditorNotice"
  | "draftInput"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  if (!draft) return null;
  return (
    draft.phase === "lost" && (
      <>
        <p>
          <output>
            {draft.competingEditor
              ? `${draft.competingEditor} is editing this object.`
              : "Editing access ended. You can copy the draft."}
          </output>
        </p>
        {(draft.competingEditor || (boardShell && !unsettled)) && (
          <button
            onKeyDown={handleEscape}
            type="button"
            onClick={() => editor.current?.retry()}
          >
            Retry editing
          </button>
        )}
        <button
          onKeyDown={handleEscape}
          type="button"
          onClick={async () => {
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
          }}
        >
          Copy draft
        </button>
      </>
    )
  );
}

function renderTransportEditorFormPart6({
  boardShell,
  handleEscape,
  draft,
  unsettled,
  editor,
}: Pick<
  renderTransportEditorFormProps,
  "boardShell" | "draft" | "unsettled" | "editor"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  if (!draft) return null;
  return (
    !boardShell && (
      <button
        onKeyDown={handleEscape}
        type="button"
        disabled={draft.phase !== "ready" || unsettled}
        onClick={() => editor.current?.save()}
      >
        Save text
      </button>
    )
  );
}

function renderTransportEditorFormPart7({
  narrowSticky,
  mobileSaveLabel,
  handleEscape,
  draft,
  unsettled,
  editor,
}: Pick<
  renderTransportEditorFormProps,
  "narrowSticky" | "mobileSaveLabel" | "draft" | "unsettled" | "editor"
> & { handleEscape: React.KeyboardEventHandler<HTMLElement> | undefined }) {
  if (!draft) return null;
  return narrowSticky ? (
    <div className="mobile-sticky-actions">
      {mobileSaveLabel}
      <button
        onKeyDown={handleEscape}
        type="button"
        className="mobile-discard"
        aria-label="Discard draft"
        disabled={draft.phase === "releasing" || unsettled}
        onClick={() => editor.current?.discard()}
      >
        ×
      </button>
      <button
        onKeyDown={handleEscape}
        type="button"
        className="mobile-commit"
        aria-label="Done editing"
        disabled={draft.phase !== "ready"}
        onClick={() => editor.current?.finish()}
      >
        ✓
      </button>
    </div>
  ) : (
    <button
      onKeyDown={handleEscape}
      type="button"
      disabled={draft.phase === "releasing" || unsettled}
      onClick={() => editor.current?.discard()}
    >
      Discard
    </button>
  );
}

function renderTransportBoardContentPart1({
  view,
  participants,
  boardShell,
  publishCursor,
  cameraKey,
  boardDraft,
  inviteOpen,
  onOpenObjects,
  saveControls,
  phoneActions,
  canAct,
  showCreationError,
  setRejectedCreation,
  creationFinishing,
  creationComposing,
  creationInterrupted,
  showCreation,
  writeSticky,
  connectorCommand,
  canMove,
  movement,
  stagedMove,
  moveProjection,
  pendingGeometry,
  moveStatus,
  resizeSelection,
  geometryDraft,
  groupEditSelection,
  editor,
  availability,
  replayHistory,
}: Pick<
  renderTransportBoardContentProps,
  | "view"
  | "participants"
  | "boardShell"
  | "publishCursor"
  | "cameraKey"
  | "boardDraft"
  | "inviteOpen"
  | "onOpenObjects"
  | "saveControls"
  | "phoneActions"
  | "canAct"
  | "showCreationError"
  | "setRejectedCreation"
  | "creationFinishing"
  | "creationComposing"
  | "creationInterrupted"
  | "showCreation"
  | "writeSticky"
  | "connectorCommand"
  | "canMove"
  | "movement"
  | "stagedMove"
  | "moveProjection"
  | "pendingGeometry"
  | "moveStatus"
  | "resizeSelection"
  | "geometryDraft"
  | "groupEditSelection"
  | "editor"
  | "availability"
  | "replayHistory"
>) {
  return (
    <TeamsCanvasSessionView
      {...transportCanvasProps1({
        view,
        participants,
        boardShell,
        publishCursor,
        cameraKey,
      })}
      {...transportCanvasProps2({ view, boardShell, boardDraft, inviteOpen })}
      {...transportCanvasProps3({
        onOpenObjects,
        saveControls,
        phoneActions,
        canAct,
        boardShell,
        showCreationError,
        setRejectedCreation,
        creationFinishing,
        creationComposing,
        creationInterrupted,
        showCreation,
      })}
      {...transportCanvasProps4({
        canAct,
        boardShell,
        view,
        writeSticky,
        connectorCommand,
        showCreationError,
        setRejectedCreation,
        creationFinishing,
        creationComposing,
        creationInterrupted,
        showCreation,
        canMove,
        movement,
      })}
      {...transportCanvasProps5({
        view,
        stagedMove,
        moveProjection,
        pendingGeometry,
        moveStatus,
        canMove,
        resizeSelection,
      })}
      {...transportCanvasProps6({
        view,
        geometryDraft,
        canAct,
        groupEditSelection,
        editor,
        availability,
        replayHistory,
      })}
    />
  );
}

function remoteLeaseAnnouncement(count: number, ownTabs: boolean, collaborators: boolean, known: boolean): string {
  if (collaborators) return count === 1
    ? "One object is being edited by a collaborator."
    : `${count} objects are being edited by collaborators.`;
  if (ownTabs) return count === 1
    ? "One object is being edited in another tab."
    : `${count} objects are being edited in other tabs.`;
  if (count === 1) return "One object is being edited in another connection.";
  if (known) return `${count} objects are being edited in other tabs and by collaborators.`;
  return `${count} objects are being edited in other connections.`;
}

function renderTransportBoardContentPart2({
  view,
  remoteLeases,
  participants,
}: Pick<renderTransportBoardContentProps, "view" | "remoteLeases" | "participants">) {
  const ownActor = participants.find(entry => entry.isLocal)?.actorId;
  const owners = [...remoteLeases.values()].map(lease =>
    participants.find(entry => entry.connectionId === lease.ownerConnectionId)?.actorId);
  const known = ownActor !== undefined && owners.every(owner => owner !== undefined);
  const ownTabs = known && owners.every(owner => owner === ownActor);
  const collaborators = known && owners.every(owner => owner !== ownActor);
  return (
    view.state.status === "ready" &&
    remoteLeases.size > 0 && (
      <p className="sr-only">
        <output>
          {remoteLeaseAnnouncement(remoteLeases.size, ownTabs, collaborators, known)}
        </output>
      </p>
    )
  );
}

function renderTransportBoardContentPart3({
  geometryDraft,
  view,
  geometryStaleNotice,
  geometryRetry,
  geometryActions,
}: Pick<
  renderTransportBoardContentProps,
  | "geometryDraft"
  | "view"
  | "geometryStaleNotice"
  | "geometryRetry"
  | "geometryActions"
>) {
  return (
    geometryDraft &&
    view.state.status !== "invalidated" && (
      <div className="teams-rejected-geometry">
        <p role="alert">
          {geometryDraft.kind} not saved.{geometryStaleNotice}
        </p>
        <button
          type="button"
          ref={geometryRetry}
          disabled={view.state.status !== "ready" || geometryDraft.stale}
          onClick={() => geometryActions.current?.retry()}
        >
          Try again
        </button>
        <button
          type="button"
          onClick={() => geometryActions.current?.discard()}
        >
          Discard {geometryDraft.kind.toLowerCase()}
        </button>
      </div>
    )
  );
}

function renderTransportBoardContentPart4({
  boardShell,
  activityVisible,
  activityDialog,
  setActivityOpen,
  activity,
}: Pick<
  renderTransportBoardContentProps,
  | "boardShell"
  | "activityVisible"
  | "activityDialog"
  | "setActivityOpen"
  | "activity"
>) {
  return (
    boardShell &&
    activityVisible && (
      <dialog
        ref={activityDialog}
        className="teams-activity-dialog"
        aria-label="History · this tab"
        onCancel={(event) => {
          event.preventDefault();
          setActivityOpen(false);
        }}
      >
        <header>
          <div>
            <h2>History</h2>
            <p>This tab · this session only</p>
          </div>
          <button
            type="button"
            className="teams-board-quiet"
            aria-label="Close"
            onClick={() => setActivityOpen(false)}
          >
            ×
          </button>
        </header>
        {activity.length === 0 ? (
          <p className="teams-activity-empty">No changes in this tab yet.</p>
        ) : (
          <ol>
            {activity.map(({ id, summary, outcome, time }) => (
              <li key={id}>
                <span>{summary}</span>
                <small>{outcome}</small>
                <time dateTime={new Date(time).toISOString()}>
                  {new Date(time).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </li>
            ))}
          </ol>
        )}
        <footer>Clears on reload, sign-out or session end.</footer>
      </dialog>
    )
  );
}

function renderTransportBoardContentPart5({
  boardShell,
  stagedMove,
  operationLabel,
}: Pick<
  renderTransportBoardContentProps,
  "boardShell" | "stagedMove" | "operationLabel"
>) {
  return (
    !boardShell &&
    stagedMove && (
      <p>
        <output>{operationLabel} queued</output>
      </p>
    )
  );
}

function renderTransportBoardContentPart6({
  resizeLimitNotice,
  view,
}: Pick<renderTransportBoardContentProps, "resizeLimitNotice" | "view">) {
  return (
    resizeLimitNotice &&
    view.state.status === "ready" && (
      <p>
        <output>{resizeLimitNotice}</output>
      </p>
    )
  );
}

function renderTransportBoardContentPart7({
  boardShell,
  narrowSticky,
  moveStatus,
  view,
  operationStatus,
  operationLabel,
  committedSize,
}: Pick<
  renderTransportBoardContentProps,
  | "boardShell"
  | "narrowSticky"
  | "moveStatus"
  | "view"
  | "operationStatus"
  | "operationLabel"
  | "committedSize"
>) {
  return (
    !boardShell &&
    !narrowSticky &&
    moveStatus !== "idle" &&
    view.state.status !== "invalidated" && (
      <p>
        <output>
          <span>{operationStatus}</span>
          {operationLabel === "Resize" &&
            moveStatus === "committed" &&
            committedSize && <>. {committedSize}</>}
        </output>
      </p>
    )
  );
}

function renderTransportBoardContentPart8({
  boardShell,
  narrowSticky,
  retryOperation,
}: Pick<
  renderTransportBoardContentProps,
  "boardShell" | "narrowSticky" | "retryOperation"
>) {
  return !boardShell && !narrowSticky && retryOperation;
}

function renderTransportBoardContentPart9({
  narrowSticky,
  mobileDialog,
  editedObject,
  creation,
  finishCreation,
  editor,
  creationForm,
  editorForm,
  moveStatus,
  editorNotice,
  operationStatus,
  retryOperation,
}: Pick<
  renderTransportBoardContentProps,
  | "narrowSticky"
  | "mobileDialog"
  | "editedObject"
  | "creation"
  | "finishCreation"
  | "editor"
  | "creationForm"
  | "editorForm"
  | "moveStatus"
  | "editorNotice"
  | "operationStatus"
  | "retryOperation"
>) {
  return (
    narrowSticky && (
      <dialog
        ref={mobileDialog}
        className={`mobile-sticky-editor sticky-${editedObject?.kind === "sticky" ? editedObject.colour : "yellow"}`}
        aria-label="Mobile sticky editor"
        aria-modal="true"
        onCancel={(event) => {
          event.preventDefault();
          if (creation) finishCreation(false);
          else editor.current?.finish(false);
        }}
        style={{ maxWidth: "none", maxHeight: "none", border: 0, margin: 0 }}
      >
        {creationForm ?? editorForm}
        {(["unknown", "conflict", "expired"].includes(moveStatus) ||
          editorNotice) && (
          <div className="mobile-editor-error">
            {["unknown", "conflict", "expired"].includes(moveStatus) && (
              <p>
                <output>{operationStatus}</output>
              </p>
            )}
            {editorNotice && (
              <p>
                <output>{editorNotice}</output>
              </p>
            )}
            {retryOperation}
          </div>
        )}
      </dialog>
    )
  );
}

function renderTransportBoardContentPart10({
  narrowSticky,
  boardDraft,
  boardShell,
  view,
  creationForm,
  editorForm,
}: Pick<
  renderTransportBoardContentProps,
  | "narrowSticky"
  | "boardDraft"
  | "boardShell"
  | "view"
  | "creationForm"
  | "editorForm"
>) {
  return (
    !narrowSticky &&
    !boardDraft && (
      <div className={boardShell ? "board-draft-recovery" : undefined}>
        {(!boardShell || view.state.status === "ready") && creationForm}
        {editorForm}
      </div>
    )
  );
}

function renderTransportBoardContentPart11({
  narrowSticky,
  editorNotice,
}: Pick<renderTransportBoardContentProps, "narrowSticky" | "editorNotice">) {
  return (
    !narrowSticky &&
    editorNotice && (
      <p>
        <output>{editorNotice}</output>
      </p>
    )
  );
}

function renderTransportBoardContentPart12({
  draft,
  view,
}: Pick<renderTransportBoardContentProps, "draft" | "view">) {
  return (
    draft &&
    view.state.status !== "ready" && (
      <p>
        <output>Draft retained until board access is confirmed.</output>
      </p>
    )
  );
}

function renderTransportBoardContentPart13({
  view,
  retry,
  boardShell,
}: Pick<renderTransportBoardContentProps, "view" | "retry" | "boardShell">) {
  return (
    view.state.status === "reconnect" && (
      <button type="button" onClick={() => retry.current?.()}>
        {boardShell ? "Reconnect board" : "Retry Teams view"}
      </button>
    )
  );
}

function transportCanvasProps1({
  view,
  participants,
  boardShell,
  publishCursor,
  cameraKey,
}: Pick<
  renderTransportBoardContentProps,
  "view" | "participants" | "boardShell" | "publishCursor" | "cameraKey"
>): Pick<
  React.ComponentProps<typeof TeamsCanvasSessionView>,
  "remoteCursors" | "onCursor" | "view" | "cameraKey"
> {
  return {
    remoteCursors: view.state.status === "ready" ? participants.filter(entry => !entry.isLocal) : undefined,
    onCursor: boardShell
      ? (position) => publishCursor.current?.(position)
      : undefined,
    view: view.state,
    cameraKey: cameraKey,
  };
}

function transportCanvasProps2({
  view,
  boardShell,
  boardDraft,
  inviteOpen,
}: Pick<
  renderTransportBoardContentProps,
  "view" | "boardShell" | "boardDraft" | "inviteOpen"
>): Pick<
  React.ComponentProps<typeof TeamsCanvasSessionView>,
  "layouts" | "boardShell" | "boardDraft" | "inviteOpen"
> {
  return {
    layouts: view.layouts,
    boardShell: boardShell,
    boardDraft: boardDraft,
    inviteOpen: inviteOpen,
  };
}

function transportCanvasProps3({
  onOpenObjects,
  saveControls,
  phoneActions,
  canAct,
  boardShell,
  showCreationError,
  setRejectedCreation,
  creationFinishing,
  creationComposing,
  creationInterrupted,
  showCreation,
}: Pick<
  renderTransportBoardContentProps,
  | "onOpenObjects"
  | "saveControls"
  | "phoneActions"
  | "canAct"
  | "boardShell"
  | "showCreationError"
  | "setRejectedCreation"
  | "creationFinishing"
  | "creationComposing"
  | "creationInterrupted"
  | "showCreation"
>): Pick<
  React.ComponentProps<typeof TeamsCanvasSessionView>,
  "onOpenObjects" | "saveControls" | "phoneActions" | "onAddSticky"
> {
  return {
    onOpenObjects: onOpenObjects,
    saveControls: saveControls,
    phoneActions: phoneActions,
    onAddSticky:
      canAct && boardShell
        ? (position) => {
            showCreationError(false);
            setRejectedCreation(null);
            creationFinishing.current = false;
            creationComposing.current = false;
            creationInterrupted.current = false;
            showCreation({
              position,
              text: "",
              sticky: true,
              fullScreen: usesOwnScreenEditor(),
            });
          }
        : undefined,
  };
}

function transportCanvasProps4({
  canAct,
  boardShell,
  view,
  writeSticky,
  connectorCommand,
  showCreationError,
  setRejectedCreation,
  creationFinishing,
  creationComposing,
  creationInterrupted,
  showCreation,
  canMove,
  movement,
}: Pick<
  renderTransportBoardContentProps,
  | "canAct"
  | "boardShell"
  | "view"
  | "writeSticky"
  | "connectorCommand"
  | "showCreationError"
  | "setRejectedCreation"
  | "creationFinishing"
  | "creationComposing"
  | "creationInterrupted"
  | "showCreation"
  | "canMove"
  | "movement"
>): Pick<
  React.ComponentProps<typeof TeamsCanvasSessionView>,
  "onStickyColour" | "onConnector" | "onAddText" | "onMove"
> {
  return {
    onStickyColour:
      canAct && boardShell
        ? (id, colour) => {
            const note = view.state.snapshot?.objects.find(
              (object) => object.id === id && object.kind === "sticky",
            );
            if (note?.kind !== "sticky" || note.colour === colour) return;
            writeSticky.current?.(
              { kind: "set-sticky-colour", id: note.id, colour },
              view.state.snapshot,
            );
          }
        : undefined,
    onConnector: canAct
      ? (action) => connectorCommand.current?.(action, view.state.snapshot)
      : undefined,
    onAddText: canAct
      ? (position) => {
          showCreationError(false);
          setRejectedCreation(null);
          creationFinishing.current = false;
          creationComposing.current = false;
          creationInterrupted.current = false;
          showCreation({ position, text: "" });
        }
      : undefined,
    onMove: canMove
      ? (move) => movement.current?.(move, view.state.snapshot)
      : undefined,
  };
}

function transportCanvasProps5({
  view,
  stagedMove,
  moveProjection,
  pendingGeometry,
  moveStatus,
  canMove,
  resizeSelection,
}: Pick<
  renderTransportBoardContentProps,
  | "view"
  | "stagedMove"
  | "moveProjection"
  | "pendingGeometry"
  | "moveStatus"
  | "canMove"
  | "resizeSelection"
>): Pick<
  React.ComponentProps<typeof TeamsCanvasSessionView>,
  "pendingMove" | "pendingGeometry" | "onResize" | "fitResize"
> {
  return {
    pendingMove:
      view.state.status === "ready" && stagedMove ? moveProjection : undefined,
    pendingGeometry:
      view.state.status === "ready" &&
      (moveStatus === "pending" || moveStatus === "unknown")
        ? pendingGeometry
        : undefined,
    onResize: canMove
      ? (resize) => resizeSelection.current?.(resize, view.state.snapshot)
      : undefined,
    fitResize: view.state.snapshot
      ? (resize) => fitResize(view.state.snapshot!, resize, view.shape)
      : undefined,
  };
}

function transportCanvasProps6({
  view,
  geometryDraft,
  canAct,
  groupEditSelection,
  editor,
  availability,
  replayHistory,
}: Pick<
  renderTransportBoardContentProps,
  | "view"
  | "geometryDraft"
  | "canAct"
  | "groupEditSelection"
  | "editor"
  | "availability"
  | "replayHistory"
>): Pick<
  React.ComponentProps<typeof TeamsCanvasSessionView>,
  "geometryDraftBoxes" | "onGroupEdit" | "onEdit" | "history"
> {
  return {
    geometryDraftBoxes:
      view.state.status === "ready" ? geometryDraft?.boxes : undefined,
    onGroupEdit: canAct
      ? (edit) => groupEditSelection.current?.(edit, view.state.snapshot)
      : undefined,
    onEdit: canAct
      ? (id, initialText?: string) =>
          editor.current?.open(id, view.state.snapshot, initialText)
      : undefined,
    history: canAct
      ? {
          ...(availability.Undo
            ? {
                Undo: () =>
                  replayHistory.current?.("Undo", view.state.snapshot),
              }
            : {}),
          ...(availability.Redo
            ? {
                Redo: () =>
                  replayHistory.current?.("Redo", view.state.snapshot),
              }
            : {}),
        }
      : undefined,
  };
}

function projectTransportBoardDraft({
  narrowSticky,
  boardShell,
  creation,
  creationForm,
  view,
  editedObject,
  editorForm,
  draft,
}: Pick<
  renderTransportBoardContentProps,
  | "narrowSticky"
  | "boardShell"
  | "creation"
  | "creationForm"
  | "view"
  | "editedObject"
  | "editorForm"
  | "draft"
>) {
  let boardDraft;
  if (
    !narrowSticky &&
    boardShell &&
    creation &&
    creationForm &&
    view.state.status === "ready"
  )
    boardDraft = {
      position: creation.position,
      width: creation.sticky ? 200 : 240,
      height: creation.sticky ? 200 : 24,
      content: creationForm,
      placement: true as const,
      ...(creation.sticky ? { colour: "yellow" as const } : {}),
    };
  else if (
    !narrowSticky &&
    boardShell &&
    editedObject &&
    editorForm &&
    draft?.phase !== "lost"
  )
    boardDraft = {
      position: { x: editedObject.x, y: editedObject.y },
      width: editedObject.width,
      height: editedObject.height,
      content: editorForm,
      ...(editedObject.kind === "sticky"
        ? { colour: editedObject.colour }
        : {}),
    };
  return boardDraft;
}

function transportSaveStatus({
  stagedMove,
  moveStatus,
  geometryDraft,
  creationError,
  draft,
  creation,
}: Pick<
  renderTransportBoardContentProps,
  "stagedMove" | "moveStatus" | "geometryDraft" | "draft" | "creation"
> & { creationError: boolean }) {
  let saveStatus = "";
  if (moveStatus === "unknown")
    saveStatus = "Save outcome unknown";
  else if (stagedMove || moveStatus === "pending")
    saveStatus = "Saving…";
  else if (
    geometryDraft ||
    creationError ||
    moveStatus === "conflict" ||
    moveStatus === "expired"
  )
    saveStatus = "Save failed";
  else if (!draft?.dirty && !creation?.text && moveStatus === "committed")
    saveStatus = "Saved";
  return saveStatus;
}

function transportEditorLabels({
  creation,
  draft,
  boardShell,
  moveStatus,
  saveStatus,
  geometryDraft,
}: Pick<
  renderTransportBoardContentProps,
  "creation" | "draft" | "boardShell" | "moveStatus" | "geometryDraft"
> & { saveStatus: string }): {
  creationDraftKind: "sticky" | "text";
  editorDraftKind: "sticky" | "text";
  creationPlaceholder: "Type a note" | "Type text";
  creationDiscardLabel: string;
  editorChipLabel: string;
  saveStatusIcon: string;
  geometryStaleNotice: string;
} {
  const creationDraftKind: "sticky" | "text" = creation?.sticky
    ? "sticky"
    : "text";
  const editorDraftKind: "sticky" | "text" = draft?.sticky ? "sticky" : "text";
  const creationPlaceholder: "Type a note" | "Type text" = creation?.sticky
    ? "Type a note"
    : "Type text";
  let creationDiscardLabel = "Discard draft";
  if (!boardShell)
    creationDiscardLabel = creation?.sticky
      ? "Discard new sticky"
      : "Discard new text";
  let editorChipLabel = "Editing · Esc to finish · shortcuts paused";
  if (moveStatus === "pending") editorChipLabel = "Saving…";
  else if (moveStatus === "committed" && !draft?.dirty)
    editorChipLabel = "Saved";
  let saveStatusIcon = "○";
  if (saveStatus === "Saved") saveStatusIcon = "✓";
  else if (saveStatus === "Save failed") saveStatusIcon = "!";
  let geometryStaleNotice = "";
  if (geometryDraft?.stale)
    geometryStaleNotice =
      geometryDraft.kind === "Bend"
        ? " The connector changed."
        : " The selection changed.";
  return {
    creationDraftKind,
    editorDraftKind,
    creationPlaceholder,
    creationDiscardLabel,
    editorChipLabel,
    saveStatusIcon,
    geometryStaleNotice,
  };
}

function transportCommandLocalHeads(
  snapshot: NonNullable<TeamsSessionView["snapshot"]>,
  compared: string[],
  ids: string[],
  fields: string[],
  groupEdit: boolean,
  entry: { direction: HistoryDirection; entry: HistoryEntry } | undefined,
  local: Draft | undefined,
) {
  const objects = [...snapshot.objects, ...snapshot.connectors];
  const targets = compared.map((id) => transportFindById(objects, id));
  const live = targets.filter((target) => target !== undefined);
  const comparable =
    entry?.entry.creation && entry.direction === "Redo"
      ? snapshot.deleted.filter(
          (item) => item.kind === "text" && compared.includes(item.id),
        )
      : live;
  if (
    groupEdit &&
    live.length !== compared.length &&
    (!entry ||
      live.length > 0 ||
      !compared.every((id) => transportIncludesId(snapshot.deleted, id)))
  )
    return null;
  const localHeads = local
    ? [local.precondition]
    : comparable.flatMap((target) =>
        transportLocalHeads(target.id, target.fields, groupEdit, fields),
      );
  if (!groupEdit && localHeads.length !== ids.length * fields.length)
    return null;
  return localHeads;
}
