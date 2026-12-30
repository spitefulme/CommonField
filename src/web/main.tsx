import { flushSync } from "react-dom";
import { boardCameraKey, clearBoardCamera } from "./navigation-policy.js";
import { BoardLibrary, libraryTeams } from "./board-library.js";
import { ToolIcon } from "./board-tool-icon.js";
import { LegacyLeaseAuthorityLost, LegacyLeaseUnavailable, withLegacyTextLease } from "./legacy-text-lease.js";
import React, { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { createRoot } from "react-dom/client";
import { StickyMenu } from "./sticky-menu.js";
import { CanvasObjectFrame } from "./teams-canvas.js";
import { TeamsBoardTransport } from "./teams-transport.js";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import {
  buildInvitationUrl,
  parseInvitationFragment,
} from "../access-control/invitation-url.js";
import {
  TeamAccessPanel,
  invitationDeliveryLabel,
  type InvitationRow,
  type MemberRow,
} from "./team-access-panel.js";
import { invitationAddIntent } from "./invitation-composer-policy.js";
import {
  classifyWheelGesture,
  continueWheelGesture,
  sanitizeView,
  sortNotesForKeyboard,
  type GestureKind,
  type WheelSample,
} from "./navigation-policy.js";
import "./style.css";
type Sticky = {
  id: string;
  text: string;
  x: number;
  y: number;
  version: number;
  color: StickyColor;
};
type StickyColor = "yellow" | "pink" | "blue" | "green" | "orange" | "purple";
type SpatialOperationKind = "create" | "text" | "position" | "color";
const legacyCursor = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const orderedLegacySnapshot = z.object({
  id: z.string(), eventCursor: legacyCursor, legacyTextLease: z.literal(true),
  stickies: z.array(z.object({
    id: z.string(), text: z.string(), x: z.number(), y: z.number(), version: z.number().int().positive(),
    color: z.enum(["yellow", "pink", "blue", "green", "orange", "purple"]),
  })),
});
const legacyOperationStatus = z.discriminatedUnion("state", [
  z.object({ state: z.literal("committed"), operationId: z.uuid(), eventCursor: legacyCursor,
    targetId: z.uuid(), version: z.number().int().positive() }),
  z.object({ state: z.enum(["not-recorded", "retired", "conflict"]), operationId: z.uuid(), eventCursor: legacyCursor }),
]);
type StickyFieldIntents = {
  text?: string;
  position?: { x: number; y: number };
  color?: StickyColor;
};
type InvitationDto = {
  invitationId: string;
  email: string;
  role: "member" | "administrator";
  lifecycleStatus: InvitationRow["lifecycle"];
  deliveryStatus:
    | "unsent"
    | Exclude<InvitationRow["delivery"], "not_requested">;
  invitationUrl?: string;
  deliveryTransport?: "local_capture" | "smtp" | null;
  currentAttempt?: InvitationRow["currentAttempt"];
};
const invitationRow = (value: InvitationDto): InvitationRow => ({
  id: value.invitationId,
  email: value.email,
  role: value.role,
  lifecycle: value.lifecycleStatus,
  delivery:
    value.deliveryStatus === "unsent" ? "not_requested" : value.deliveryStatus,
  url: value.invitationUrl ?? "",
  transport: value.deliveryTransport ?? null,
  currentAttempt: value.currentAttempt ?? null,
});
const invitationLabel = (value: string) =>
  value === "not_requested"
    ? "Unsent"
    : value
        .split("_")
        .map((part) => part[0]!.toUpperCase() + part.slice(1))
        .join(" ");

function mergeCommittedSticky(
  current: Sticky[],
  committed: Sticky,
  fieldIntents: ReadonlyMap<string, StickyFieldIntents>,
): Sticky[] {
  if (!current.some((note) => note.id === committed.id))
    return [...current, committed];
  return current.map((note) => {
    if (note.id !== committed.id) return note;
    const intent = fieldIntents.get(note.id);
    return {
      ...committed,
      text: intent?.text !== undefined ? note.text : committed.text,
      x: intent?.position !== undefined ? note.x : committed.x,
      y: intent?.position !== undefined ? note.y : committed.y,
      color: intent?.color !== undefined ? note.color : committed.color,
    };
  });
}

function mergeSpatialAcknowledgement(
  current: Sticky[],
  submitted: Sticky,
  committed: Sticky,
  creating: boolean,
): Sticky[] {
  const preserveLocalChanges = (local: Sticky): Sticky => ({
    ...committed,
    text: local.text !== submitted.text ? local.text : committed.text,
    x: local.x !== submitted.x ? local.x : committed.x,
    y: local.y !== submitted.y ? local.y : committed.y,
    color: local.color !== submitted.color ? local.color : committed.color,
  });
  if (creating) {
    const local = current.find(
      (item) => item.id === submitted.id || item.id === committed.id,
    );
    return [
      ...current.filter(
        (item) => item.id !== submitted.id && item.id !== committed.id,
      ),
      local ? preserveLocalChanges(local) : committed,
    ];
  }
  if (!current.some((item) => item.id === committed.id))
    return [...current, committed];
  return current.map((item) =>
    item.id === committed.id ? preserveLocalChanges(item) : item,
  );
}

function acknowledgeFieldIntent(
  intents: StickyFieldIntents,
  kind: SpatialOperationKind,
  note: Sticky,
) {
  if ((kind === "text" || kind === "create") && intents.text === note.text)
    delete intents.text;
  if (
    (kind === "position" || kind === "create") &&
    intents.position?.x === note.x &&
    intents.position.y === note.y
  )
    delete intents.position;
  if ((kind === "color" || kind === "create") && intents.color === note.color)
    delete intents.color;
}

function hasFieldIntent(intents: StickyFieldIntents): boolean {
  return (
    intents.text !== undefined ||
    intents.position !== undefined ||
    intents.color !== undefined
  );
}
type Tool = "select" | "hand" | "sticky";
type ActionIconName = "arrow" | "invite" | "sign-out";
function ActionIcon({ name = "arrow" }: Readonly<{ name?: ActionIconName }>) {
  const path = {
    arrow: <path d="M3 8h9m-3-3 3 3-3 3" />,
    invite: (
      <path d="M6.25 7.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5ZM2.5 13c.25-2.2 1.5-3.4 3.75-3.4S9.75 10.8 10 13M12.5 4.5v5M10 7h5" />
    ),
    "sign-out": <path d="M7 3H3.5v10H7M8.5 8h6M12 5l3 3-3 3" />,
  };
  return (
    <svg className="action-icon" viewBox="0 0 16 16" aria-hidden="true">
      {path[name]}
    </svg>
  );
}
function isOwnScreenViewport() {
  return innerWidth <= 599 || (innerWidth <= 900 && innerHeight <= 500);
}
type SpatialScope = { boardId: string; abort: AbortController };
type SpatialResponse = Sticky & { code?: string; canonical?: Sticky };
type MobileEditor = {
  note: Sticky;
  draft: string;
  pending?: boolean;
  removed?: boolean;
  error?: string;
} | null;
type LegacySubmission = {
  boardId: string;
  note: Sticky;
  creating: boolean;
  kind: SpatialOperationKind;
  path: string;
  method: string;
  body: string;
  mobileBaseline: string | undefined;
};
type LegacyOperationStatus = z.infer<typeof legacyOperationStatus>;
type RecoveredLegacyDraft = {
  id: number;
  noteId: string;
  text: string;
  kind: "ordered" | "direct";
};
type LegacyPendingStatus = {
  key: string;
  pending: LegacySubmission;
  status: LegacyOperationStatus;
};

type LegacyRecoveryState = "current" | "disconnected" | "unconfirmed";

function startLegacyBoardConnection({
  mode,
  boardId,
  useCanonicalBoard,
  orderedLegacyBoard,
  csrf,
  setLegacyRecovery,
  observedLegacyAbsence,
  submittedSpatial,
  request,
  denyBoard,
  displayedLegacy,
  logicalIds,
  durableNotes,
  retiredDesktopBaselines,
  latestDrafts,
  autosaves,
  desktopDraftVersions,
  dirtyNotes,
  nextRecoveryDraftId,
  fieldIntents,
  setStatus,
  queueId,
  setRecoveredLegacyDrafts,
  deliveredLegacyNotes,
  setStickies,
  setSticky,
  setMobileEditor,
  refreshLegacyCut,
  legacyCut,
  retryPendingSpatial,
  tombstonedLegacyVersions,
  canonicalConflicts,
  leasedLegacyBoard,
  dirty,
  setDraft,
  intentionalSocketClose,
}: {
  mode: "login" | "bootstrap" | "invite" | "board" | "library";
  boardId: string;
  useCanonicalBoard: boolean;
  orderedLegacyBoard: React.RefObject<string | null>;
  csrf: string;
  setLegacyRecovery: (
    state: LegacyRecoveryState,
  ) => void;
  observedLegacyAbsence: React.RefObject<Set<string>>;
  submittedSpatial: React.RefObject<
    Map<
      string,
      {
        boardId: string;
        note: Sticky;
        creating: boolean;
        kind: SpatialOperationKind;
        path: string;
        method: string;
        body: string;
        mobileBaseline: string | undefined;
      }
    >
  >;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  denyBoard: () => boolean;
  displayedLegacy: React.RefObject<Sticky[]>;
  logicalIds: React.RefObject<Map<string, string>>;
  durableNotes: React.RefObject<Map<string, { id: string; version: number }>>;
  retiredDesktopBaselines: React.RefObject<Map<string, number>>;
  latestDrafts: React.RefObject<Map<string, string>>;
  autosaves: React.RefObject<Map<string, number>>;
  desktopDraftVersions: React.RefObject<Map<string, number>>;
  dirtyNotes: React.RefObject<Set<string>>;
  nextRecoveryDraftId: React.RefObject<number>;
  fieldIntents: React.RefObject<Map<string, StickyFieldIntents>>;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
  queueId: (id: string) => string;
  setRecoveredLegacyDrafts: React.Dispatch<
    React.SetStateAction<
      { id: number; noteId: string; text: string; kind: "ordered" | "direct" }[]
    >
  >;
  deliveredLegacyNotes: React.RefObject<Map<string, Sticky>>;
  setStickies: React.Dispatch<React.SetStateAction<Sticky[]>>;
  setSticky: React.Dispatch<React.SetStateAction<Sticky | null>>;
  setMobileEditor: React.Dispatch<React.SetStateAction<MobileEditor>>;
  refreshLegacyCut: React.RefObject<(() => void) | undefined>;
  legacyCut: React.RefObject<LegacyRecoveryState>;
  retryPendingSpatial: React.RefObject<() => void>;
  tombstonedLegacyVersions: React.RefObject<Map<string, number>>;
  canonicalConflicts: React.RefObject<Map<string, Sticky>>;
  leasedLegacyBoard: React.RefObject<string | null>;
  dirty: React.RefObject<boolean>;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  intentionalSocketClose: React.RefObject<boolean>;
}) {
  if (mode !== "board" || !boardId || useCanonicalBoard) return;
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  let ws: WebSocket;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const ordered = orderedLegacyBoard.current === boardId;
  let joinAbort: AbortController | undefined;
  const connect = () => {
    const socket = new WebSocket(
      `${protocol}://${location.host}/ws/boards/${boardId}${ordered ? "?recovery=ordered" : ""}`,
      csrf ? [`commonfield-csrf.${csrf}`] : [],
    );
    ws = socket;
    let closed = false;
    let required = -1n;
    let installed = -1n;
    let joining = false;
    let retryRead = false;
    const abort = (joinAbort = new AbortController());
    const current = () =>
      !disposed && !closed && ws === socket && !abort.signal.aborted;
    const settleCreatedLegacyOperation = (
      key: string,
      pending: LegacySubmission,
      status: Extract<LegacyOperationStatus, { state: "committed" }>,
      separated: RecoveredLegacyDraft[],
    ) => {
      logicalIds.current.set(status.targetId, key);
      durableNotes.current.set(key, {
        id: status.targetId,
        version: status.version,
      });
      retiredDesktopBaselines.current.set(pending.note.id, status.version);
      // A status response settles only the original create. Keep
      // later text private rather than assigning it a new baseline.
      const laterDraft = latestDrafts.current.get(pending.note.id);
      if (laterDraft !== undefined && laterDraft !== pending.note.text) {
        window.clearTimeout(autosaves.current.get(pending.note.id));
        autosaves.current.delete(pending.note.id);
        latestDrafts.current.delete(pending.note.id);
        desktopDraftVersions.current.delete(pending.note.id);
        dirtyNotes.current.delete(pending.note.id);
        separated.push({
          id: nextRecoveryDraftId.current++,
          noteId: status.targetId,
          text: laterDraft,
          kind: "ordered",
        });
      }
    };
    const settleCommittedLegacyOperation = (
      key: string,
      pending: LegacySubmission,
      status: Extract<LegacyOperationStatus, { state: "committed" }>,
      separated: RecoveredLegacyDraft[],
      settledText: Map<string, string>,
    ) => {
      if (pending.creating) {
        settleCreatedLegacyOperation(key, pending, status, separated);
      }
      if (pending.kind === "text" || pending.kind === "create")
        settledText.set(pending.note.id, pending.note.text);
      if (latestDrafts.current.get(pending.note.id) === pending.note.text) {
        latestDrafts.current.delete(pending.note.id);
        desktopDraftVersions.current.delete(pending.note.id);
        dirtyNotes.current.delete(pending.note.id);
      }
      fieldIntents.current.delete(pending.note.id);
    };
    const settleLegacyOperations = (
      statuses: LegacyPendingStatus[],
      canonical: Map<string, Sticky>,
      separated: RecoveredLegacyDraft[],
      settledText: Map<string, string>,
    ) => {
      let refused = false;
      for (const { key, pending, status } of statuses) {
        if (submittedSpatial.current.get(key) !== pending) continue;
        if (status.state === "not-recorded") {
          if (
            pending.creating ||
            canonical.get(pending.note.id)?.version === pending.note.version
          )
            observedLegacyAbsence.current.add(key);
          continue;
        }
        submittedSpatial.current.delete(key);
        if (status.state === "committed") {
          settleCommittedLegacyOperation(
            key,
            pending,
            status,
            separated,
            settledText,
          );
        } else {
          refused = true;
          const intents = fieldIntents.current.get(pending.note.id);
          if (intents && pending.kind !== "create")
            delete intents[pending.kind];
        }
      }
      return refused;
    };
    const separateChangedLegacyDrafts = (
      canonical: Map<string, Sticky>,
      separated: RecoveredLegacyDraft[],
    ) => {
      for (const [id, text] of latestDrafts.current) {
        const baseline = desktopDraftVersions.current.get(id);
        const note = canonical.get(id);
        if (baseline === undefined || note?.version === baseline)
          continue;
        window.clearTimeout(autosaves.current.get(id));
        autosaves.current.delete(id);
        retiredDesktopBaselines.current.set(id, note?.version ?? baseline + 1);
        latestDrafts.current.delete(id);
        desktopDraftVersions.current.delete(id);
        fieldIntents.current.delete(id);
        dirtyNotes.current.delete(id);
        separated.push({
          id: nextRecoveryDraftId.current++,
          noteId: id,
          text,
          kind: "ordered",
        });
      }
    };
    const readLegacyOperationStatus = async (pending: LegacySubmission) => {
      const original = JSON.parse(pending.body);
      let result: Response;
      try {
        result = await request(`/api/boards/${boardId}/operation-status`, {
          method: "POST",
          headers: { "x-csrf-token": csrf, origin: location.origin },
          body: JSON.stringify({
            ...original,
            ...(pending.creating ? {} : { stickyId: pending.note.id }),
          }),
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4_000)]),
        });
      } catch {
        return current() ? null : undefined;
      }
      if (!current()) return undefined;
      if (result.status === 401) {
        denyBoard();
        return undefined;
      }
      if (!result.ok) return null;
      const parsed = legacyOperationStatus.safeParse(
        await result.json().catch(() => null),
      );
      return parsed.success && parsed.data.operationId === original.operationId
        ? parsed.data
        : null;
    };
    const readLegacyOperationStatuses = async () => {
      const statuses: LegacyPendingStatus[] = [];
      for (const [key, pending] of submittedSpatial.current) {
        if (pending.boardId !== boardId) continue;
        const status = await readLegacyOperationStatus(pending);
        if (status === undefined) return;
        if (status === null) continue;
        statuses.push({ key, pending, status });
        required =
          BigInt(status.eventCursor) > required
            ? BigInt(status.eventCursor)
            : required;
      }
      return statuses;
    };
    const admitLegacySnapshotResponse = (response: Response) => {
      if (!current()) return false;
      if ([401, 403, 404].includes(response.status)) {
        denyBoard();
        return false;
      }
      if (!response.ok) throw new Error("legacy cut unavailable");
      return true;
    };
    const installLegacyCut = (
      snapshot: z.infer<typeof orderedLegacySnapshot>,
      statuses: LegacyPendingStatus[],
    ) => {
      const canonical = new Map(
        snapshot.stickies.map((note) => [note.id, note]),
      );
      if (canonical.size !== snapshot.stickies.length)
        throw new Error("legacy cut contains duplicate objects");
      const displayed = displayedLegacy.current;
      const settledText = new Map<string, string>();
      const separated: RecoveredLegacyDraft[] = [];
      const refused = settleLegacyOperations(
        statuses,
        canonical,
        separated,
        settledText,
      );
      if (refused)
        setStatus(
          "An original save was refused. Private drafts are preserved.",
        );
      const retained = displayed.filter(
        (note) =>
          note.version === 0 && !durableNotes.current.has(queueId(note.id)),
      );
      separateChangedLegacyDrafts(canonical, separated);
      if (separated.length)
        setRecoveredLegacyDrafts((old) => [...old, ...separated]);
      deliveredLegacyNotes.current = canonical;
      setStickies([
        ...retained,
        ...Array.from(canonical.values(), (note) =>
          mergedLegacySnapshotNote(note, displayed, fieldIntents.current),
        ),
      ]);
      setSticky((existing) =>
        existing ? (canonical.get(existing.id) ?? null) : null,
      );
      setMobileEditor((editing) => {
        if (!editing || editing.removed) return editing;
        if (settledText.get(editing.note.id) === editing.draft) return null;
        const note = canonical.get(editing.note.id);
        const stillCurrent =
          editing.note.version === 0
            ? !settledText.has(editing.note.id)
            : note?.version === editing.note.version;
        return stillCurrent
          ? editing
          : {
              ...editing,
              removed: true,
              pending: false,
              error:
                "This sticky changed or was removed. You can copy or discard the private draft.",
            };
      });
    };
    const installLegacySnapshotValue = (value: unknown, statuses: LegacyPendingStatus[]) => {
      const snapshot = orderedLegacySnapshot.safeParse(value);
      if (!current()) return undefined;
      if (!snapshot.success || snapshot.data.id !== boardId) throw new Error("legacy cut invalid");
      const cursor = BigInt(snapshot.data.eventCursor);
      if (cursor < required || cursor < installed) return false;
      installLegacyCut(snapshot.data, statuses);
      installed = cursor;
      setLegacyRecovery("current");
      return true;
    };
    const join = async () => {
      if (!current() || joining || required < 0n) return;
      joining = true;
      setLegacyRecovery("unconfirmed");
      try {
        // Check the exact legacy operation separately from board contents.
        // A matching absence enables explicit retry only after the fresh cut.
        observedLegacyAbsence.current.clear();
        const statuses = await readLegacyOperationStatuses();
        if (!statuses) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await request(`/api/boards/${boardId}`, {
            cache: "no-store",
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4_000)]),
          });
          if (!admitLegacySnapshotResponse(response)) return;
          // Parse, recheck ownership and install synchronously after the body read.
          const applied = installLegacySnapshotValue(await response.json(), statuses);
          if (applied === undefined) return;
          if (applied) return;
        }
        throw new Error("legacy cut moved ahead");
      } catch {
        if (current()) {
          retryRead = true;
          socket.close();
        }
      } finally {
        joining = false;
      }
    };
    refreshLegacyCut.current = () => {
      void join();
    };
    const preserveDirectDraft = (noteId: string, text: string) => {
      const draft = {
        id: nextRecoveryDraftId.current++,
        noteId,
        text,
        kind: "direct" as const,
      };
      setRecoveredLegacyDrafts((old) => [...old, draft]);
    };
    const receiveDirectLegacyDeletion = (event: {
      id: string;
      version: number;
    }) => {
      const id: string = event.id;
      tombstonedLegacyVersions.current.set(id, event.version);
      if (
        (deliveredLegacyNotes.current.get(id)?.version ?? 0) <= event.version
      ) {
        deliveredLegacyNotes.current.delete(id);
        const unsaved = latestDrafts.current.get(id);
        if (unsaved !== undefined) preserveDirectDraft(id, unsaved);
        window.clearTimeout(autosaves.current.get(id));
        autosaves.current.delete(id);
        dirtyNotes.current.delete(id);
        fieldIntents.current.delete(id);
        canonicalConflicts.current.delete(id);
        latestDrafts.current.delete(id);
        desktopDraftVersions.current.delete(id);
      }
      setStickies((current) =>
        withoutLegacyVersion(current, id, event.version),
      );
      setSticky((current) =>
        current?.id === id && current.version <= event.version ? null : current,
      );
      setMobileEditor((current) =>
        current?.note.id === id && current.note.version <= event.version
          ? {
              ...current,
              removed: true,
              pending: false,
              error:
                "This sticky was removed. You can copy or discard your draft.",
            }
          : current,
      );
    };
    const retainSupersededLegacyDraft = (
      id: string,
      version: number,
      operationId: unknown,
    ) => {
      const opened = desktopDraftVersions.current.get(id);
      const pending = submittedSpatial.current.get(queueId(id));
      const ownAcknowledgment =
        pending &&
        typeof operationId === "string" &&
        JSON.parse(pending.body).operationId === operationId;
      if (opened !== undefined && opened < version && !ownAcknowledgment) {
        const privateDraft = latestDrafts.current.get(id);
        if (privateDraft !== undefined) preserveDirectDraft(id, privateDraft);
        retiredDesktopBaselines.current.set(id, version);
        window.clearTimeout(autosaves.current.get(id));
        autosaves.current.delete(id);
        latestDrafts.current.delete(id);
        desktopDraftVersions.current.delete(id);
        dirtyNotes.current.delete(id);
        const intents = fieldIntents.current.get(id);
        if (intents) delete intents.text;
      }
    };
    const receiveDirectLegacyCommit = (event: {
      sticky: Sticky;
      operationId?: unknown;
    }) => {
      const { id, version } = event.sticky;
      if (
        version <= (tombstonedLegacyVersions.current.get(id) ?? 0) ||
        version < (deliveredLegacyNotes.current.get(id)?.version ?? 0)
      )
        return;
      deliveredLegacyNotes.current.set(id, event.sticky);
      if (leasedLegacyBoard.current === boardId) {
        retainSupersededLegacyDraft(id, version, event.operationId);
        setMobileEditor((current) => {
          if (!current) return current;
          return current.note.id === id &&
          current.note.version < version &&
          !current.pending &&
          !current.removed
            ? {
                ...current,
                removed: true,
                error:
                  "This sticky changed. You can copy or discard your draft.",
              }
            : current;
        });
      }
      setSticky(event.sticky);
      setStickies((current) =>
        mergeCommittedSticky(current, event.sticky, fieldIntents.current),
      );
      if (!dirty.current) setDraft(event.sticky.text);
      setStatus(`Committed version ${event.sticky.version}`);
    };
    const receiveOrderedLegacyCut = (event: {
      type?: unknown;
      eventCursor?: unknown;
    }) => {
      if (event.type !== "subscription.ready" && event.type !== "board.cut")
        return;
      const cursor = legacyCursor.safeParse(event.eventCursor);
      if (
        !cursor.success ||
        (required < 0n && event.type !== "subscription.ready")
      )
        return;
      const next = BigInt(cursor.data);
      if (next > required) required = next;
      if (required > installed) void join();
    };
    socket.onmessage = (e) => {
      if (disposed || closed || ws !== socket || typeof e.data !== "string")
        return;
      let event;
      try {
        event = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      if (ordered) {
        receiveOrderedLegacyCut(event);
        return;
      }
      if (
        event.type === "subscription.ready" &&
        Object.keys(event).length === 1
      ) {
        if (legacyCut.current !== "current") setLegacyRecovery("unconfirmed");
        else retryPendingSpatial.current();
      }
      // Legacy ready authorizes the socket, but does not identify a snapshot cut.
      if (legacyCut.current !== "current") return;
      if (
        event.type === "sticky.deleted" &&
        typeof event.id === "string" &&
        Number.isSafeInteger(event.version) &&
        event.version > (tombstonedLegacyVersions.current.get(event.id) ?? 0)
      ) {
        receiveDirectLegacyDeletion(event);
      }
      if (event.type === "sticky.committed") {
        receiveDirectLegacyCommit(event);
      }
    };
    socket.onclose = (event) => {
      if (disposed || closed || ws !== socket) return;
      closed = true;
      abort.abort();
      if (
        event?.code === 4401 ||
        event?.code === 4403 ||
        event?.code === 1008
      ) {
        denyBoard();
        return;
      }
      if (intentionalSocketClose.current) return;
      if (leasedLegacyBoard.current === boardId) {
        setLegacyRecovery("disconnected");
        for (const timer of autosaves.current.values())
          window.clearTimeout(timer);
        autosaves.current.clear();
      }
      if (retryRead || event?.code === 1006 || event?.code === 1013) {
        setStatus(
          "Connection interrupted. Reconnecting with drafts preserved.",
        );
        reconnect = setTimeout(connect, 1_000);
      } else {
        setStatus("Connection closed. Your drafts are preserved.");
      }
    };
  };
  connect();
  return () => {
    disposed = true;
    joinAbort?.abort();
    refreshLegacyCut.current = undefined;
    clearTimeout(reconnect);
    ws.close();
  };
}

type LoadedLegacyBoard = {
  name?: string;
  teamsCanvas?: string;
  legacyTextLease?: boolean;
  legacySpatialTab?: string;
  eventCursor?: unknown;
  stickies?: Sticky[];
  sticky?: Sticky;
};
function getShellCameraKey(actorId: string, teamId: string, boardId: string) {
  return actorId && teamId && boardId
    ? boardCameraKey(actorId, teamId, boardId)
    : undefined;
}
function isCanonicalBoardReady(
  boardId: string,
  teamId: string,
  csrf: string,
  canonicalBoard: string | undefined,
) {
  return !!(boardId && teamId && csrf && canonicalBoard === boardId);
}
function shellClassName(ownScreenOpen: boolean, inviteOpen: boolean) {
  return `board-shell${ownScreenOpen ? " has-own-screen" : ""}${inviteOpen ? " has-invitation-drawer" : ""}`;
}
function withoutLegacyVersion(notes: Sticky[], id: string, version: number) {
  return notes.filter((item) => item.id !== id || item.version > version);
}
function mergedLegacySnapshotNote(
  note: Sticky,
  displayed: Sticky[],
  intents: ReadonlyMap<string, StickyFieldIntents>,
) {
  return mergeCommittedSticky(
    displayed.filter(
      (old) => old.id === note.id && old.version === note.version,
    ),
    note,
    intents,
  )[0]!;
}

function hasNewSpatialIntent(
  note: Sticky,
  pending: LegacySubmission,
  operationKind: SpatialOperationKind,
) {
  return (
    note.text !== pending.note.text ||
    note.x !== pending.note.x ||
    note.y !== pending.note.y ||
    note.color !== pending.note.color ||
    (operationKind !== pending.kind && pending.kind !== "create")
  );
}
function subsequentSpatialKind(kind: SpatialOperationKind) {
  return kind === "create" ? "text" : kind;
}
function definitiveSpatialReceipt(
  response: Response,
  body: SpatialResponse,
  replayOnly: boolean,
) {
  return (
    response.ok ||
    (response.status < 500 &&
      response.status !== 401 &&
      response.status !== 403 &&
      response.status !== 404) ||
    (!replayOnly &&
      response.status === 403 &&
      body.code === "connection_unavailable")
  );
}
function spatialReceiptProjection(
  response: Response,
  body: SpatialResponse,
  delivered: Map<string, Sticky>,
  tombstones: Map<string, number>,
) {
  const projection = response.ok ? body : body.canonical;
  const admitted = projection && delivered.get(projection.id);
  const newer =
    projection && admitted && projection.version < admitted.version
      ? admitted
      : undefined;
  const removed =
    projection && projection.version <= (tombstones.get(projection.id) ?? -1);
  return { projection, admitted, newer, removed };
}
function orderedReceiptNeedsCut(
  submission: LegacySubmission,
  delivered: Map<string, Sticky>,
  dispatchedVersions: Map<string, Sticky>,
  projection: Sticky | undefined,
  admitted: Sticky | undefined,
  newer: Sticky | undefined,
  removed: boolean | undefined,
) {
  const missing = !submission.creating && !delivered.has(submission.note.id);
  return (
    missing ||
    newer ||
    removed ||
    (projection && !admitted && delivered !== dispatchedVersions)
  );
}

function isOwnScreenOpen(narrowViewport: boolean, mobileEditor: MobileEditor, inviteOpen: boolean) {
  return narrowViewport && (mobileEditor !== null || inviteOpen);
}
function invitationTransportHint(transport: "smtp" | "local_capture") {
  return transport === "smtp"
    ? "Sends Unsent or Failed only. Sent means mail-server accepted, not inbox delivery."
    : "Local capture only — no inbox email is sent. Copy a link to share it.";
}
function invitationSendLabel(sending: boolean) {
  return sending ? "Sending…" : "Send invitation";
}

function boardShellClass(ownScreenOpen: boolean, inviteOpen: boolean, hasLibrary: boolean) {
  const shell = shellClassName(ownScreenOpen, inviteOpen);
  return hasLibrary ? `${shell} has-library` : shell;
}

function BoardShellTitle({ hasLibrary, canonical, title }: { hasLibrary: boolean; canonical: boolean; title: string }) {
  return <h2 id="board-title" className="board-title-pill" aria-hidden={hasLibrary && canonical ? true : undefined}>
    <span className="board-title-marker" aria-hidden="true" />
    {hasLibrary ? title : " Team board"}
  </h2>;
}

function openCreatedBoard(href: string) {
  window.location.assign(href);
  // Back can restore the submitting form instead of loading the board list.
  window.addEventListener("pageshow", event => {
    if (event.persisted) window.location.reload();
  });
}

function App() {
  const [mode, setMode] = useState<"login" | "bootstrap" | "invite" | "board" | "library">(
    () => (location.pathname === "/bootstrap" ? "bootstrap" : "login"),
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [team, setTeam] = useState("");
  const [csrf, setCsrf] = useState("");
  const [boardId, setBoardId] = useState("");
  const [actorId, setActorId] = useState("");
  const [boardTitle, setBoardTitle] = useState("");
  const [library, setLibrary] = useState<{
    teams: z.infer<typeof libraryTeams>; displayName: string | undefined; notice: string | undefined;
  }>();

  const [teamId, setTeamId] = useState("");
  const cameraKey = getShellCameraKey(actorId, teamId, boardId);
  const [canonicalBoard, setCanonicalBoard] = useState<string>();
  const useCanonicalBoard = isCanonicalBoardReady(boardId, teamId, csrf, canonicalBoard);
  const [role, setRole] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "administrator">(
    "member",
  );
  const [deliveryAvailable, setDeliveryAvailable] = useState(false);
  const [deliveryTransport, setDeliveryTransport] = useState<
    "local_capture" | "smtp"
  >("local_capture");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [managementOpen, setManagementOpen] = useState(false);
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [invitations, setInvitations] = useState<InvitationRow[]>([]);
  const [composerInvitationIds, setComposerInvitationIds] = useState<string[]>(
    [],
  );
  const [composerSending, setComposerSending] = useState(false);
  const inviteButton = useRef<HTMLButtonElement>(null);
  const phoneInviteAnchor = useRef<HTMLButtonElement>(null);
  const [acceptToken, setAcceptToken] = useState("");
  useEffect(() => {
    const fragmentToken = parseInvitationFragment(location.hash);
    if (!fragmentToken) return;
    setAcceptToken(fragmentToken);
    setMode("invite");
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }, []);
  const [sticky, setSticky] = useState<Sticky | null>(null);
  const [stickies, setStickies] = useState<Sticky[]>([]);
  const displayedLegacy = useRef<Sticky[]>([]);
  displayedLegacy.current = stickies;
  const [tool, setTool] = useState<Tool>("select");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const view = useRef({ zoom, pan });
  view.current = { zoom, pan };
  const [draft, setDraft] = useState("");
  const [menuNoteId, setMenuNoteId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState({ top: 0, left: 0 });
  const [keyboardMoveId, setKeyboardMoveId] = useState<string | null>(null);
  const keyboardMoveOrigin = useRef<{
    id: string;
    x: number;
    y: number;
    previousPositionIntent: { x: number; y: number } | undefined;
  } | null>(null);
  const menuInvoker = useRef<HTMLElement | null>(null);
  const menuFocusRestore = useRef<number | null>(null);
  const menuInteraction = useRef(0);
  const pointerMenuAnchor = useRef(false);
  const suppressClick = useRef<string | null>(null);
  const [narrowViewport, setNarrowViewport] = useState(isOwnScreenViewport);
  const [shortViewport, setShortViewport] = useState(
    () => (window.visualViewport?.height ?? window.innerHeight) <= 360,
  );
  useEffect(() => {
    const resize = () => setNarrowViewport(isOwnScreenViewport());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const legacyHold = useRef<{ pointer: number; x: number; y: number; timer: number } | undefined>(undefined);
  const legacyHoldRelease = useRef<number | undefined>(undefined);
  const legacyTap = useRef<{ id: string; x: number; y: number; at: number } | undefined>(undefined);
  const cancelLegacyHold = () => {
    window.clearTimeout(legacyHold.current?.timer);
    legacyHold.current = undefined;
  };
  useEffect(() => {
    const reset = () => { legacyHoldRelease.current = undefined; };
    const consume = (event: MouseEvent) => {
      if (legacyHoldRelease.current === undefined || !(event.target instanceof Element) ||
          !event.target.closest(".sticky-menu")) return;
      if (!("pointerType" in event) || event.pointerType !== "touch" ||
          !("pointerId" in event) || event.pointerId !== legacyHoldRelease.current) return;
      reset();
      event.preventDefault();
      event.stopPropagation();
    };
    const interrupt = () => { cancelLegacyHold(); legacyTap.current = undefined; };
    window.addEventListener("pointerdown", reset, true);
    window.addEventListener("click", consume, true);
    window.addEventListener("blur", interrupt);
    return () => {
      interrupt();
      window.removeEventListener("pointerdown", reset, true);
      window.removeEventListener("click", consume, true);
      window.removeEventListener("blur", interrupt);
    };
  }, []);
  const [mobileEditor, setMobileEditor] = useState<{
    note: Sticky;
    draft: string;
    pending?: boolean;
    removed?: boolean;
    error?: string;
  } | null>(null);
  const [recoveredLegacyDrafts, setRecoveredLegacyDrafts] = useState<Array<{
    id: number; noteId: string; text: string; kind: "ordered" | "direct";
  }>>([]);
  const nextRecoveryDraftId = useRef(0);
  const mobileDraftInput = useRef<HTMLTextAreaElement>(null);
  const tombstonedLegacyVersions = useRef(new Map<string, number>());
  const deliveredLegacyNotes = useRef(new Map<string, Sticky>());
  const desktopDraftVersions = useRef(new Map<string, number>());
  const retiredDesktopBaselines = useRef(new Map<string, number>());
  const dirty = useRef(false);
  const intentionalSocketClose = useRef(false);
  const [status, setStatus] = useState(
    "Sign in or bootstrap a fresh workspace.",
  );
  const input = useRef<HTMLTextAreaElement>(null);
  const autosaves = useRef(new Map<string, number>());
  const dirtyNotes = useRef(new Set<string>());
  const fieldIntents = useRef(new Map<string, StickyFieldIntents>());
  const latestDrafts = useRef(new Map<string, string>());
  const canonicalConflicts = useRef(new Map<string, Sticky>());
  const saveChains = useRef(new Map<string, Promise<Sticky | undefined>>());
  const logicalIds = useRef(new Map<string, string>());
  const durableNotes = useRef(new Map<string, { id: string; version: number }>());
  const spatialScope = useRef<{ boardId: string; abort: AbortController } | null>(null);
  const leasedLegacyBoard = useRef<string | null>(null);
  const orderedLegacyBoard = useRef<string | null>(null);
  const refreshLegacyCut = useRef<(() => void) | undefined>(undefined);
  const observedLegacyAbsence = useRef(new Set<string>());
  const legacyCut = useRef<LegacyRecoveryState>("current");
  const [legacyRecovery, setLegacyRecovery] = useState(legacyCut.current);
  const updateLegacyRecovery = (state: typeof legacyCut.current) => {
    legacyCut.current = state;
    setLegacyRecovery(state);
  };
  const queueId = (id: string) => logicalIds.current.get(id) ?? id;
  const clearSpatialScope = () => {
    spatialScope.current?.abort.abort();
    spatialScope.current = null;
    tombstonedLegacyVersions.current.clear();
    deliveredLegacyNotes.current.clear();
    desktopDraftVersions.current.clear();
    retiredDesktopBaselines.current.clear();
    legacyCut.current = "current";
    logicalIds.current.clear();
    durableNotes.current.clear();
    submittedSpatial.current.clear();
    observedLegacyAbsence.current.clear();
    saveChains.current.clear();
    queuedSaves.current.clear();
    for (const timer of autosaves.current.values()) window.clearTimeout(timer);
    autosaves.current.clear();
  };
  const queuedSaves = useRef(new Map<string, string>());
  const retryPendingSpatial = useRef<() => void>(() => {});
  const submittedSpatial = useRef(new Map<string, {
    boardId: string; note: Sticky; creating: boolean; kind: SpatialOperationKind;
    path: string; method: string; body: string; mobileBaseline: string | undefined;
  }>());
  const lastSaveErrors = useRef(new Map<string, string>());
  const wheelSamples = useRef<WheelSample[]>([]);
  const wheelGesture = useRef<{ kind: GestureKind; lastAt: number } | null>(
    null,
  );
  const safariGesture = useRef({ active: false, scale: 1 });
  const canvasRef = useRef<HTMLDivElement>(null);
  const fetchRequest = useRef(globalThis.fetch.bind(globalThis));
  const mounted = useRef(true);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const timer of autosaves.current.values())
        window.clearTimeout(timer);
      autosaves.current.clear();
      if (menuFocusRestore.current !== null)
        cancelAnimationFrame(menuFocusRestore.current);
    };
  }, []);
  const drag = useRef<{
    id: string;
    clientX: number;
    clientY: number;
    x: number;
    y: number;
    moved: boolean;
    pointerId: number;
    capture: HTMLElement;
    focusTarget: HTMLTextAreaElement | null;
    position: { x: number; y: number };
    previousPositionIntent: { x: number; y: number } | undefined;
  } | null>(null);
  const hand = useRef<{
    clientX: number;
    clientY: number;
    x: number;
    y: number;
  } | null>(null);
  useEffect(() => {
    if (!inviteOpen) return;
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>("#invite-panel .composer-back")
        ?.focus(),
    );
    const closeInvite = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setInviteOpen(false);
      requestAnimationFrame(() => (phoneInviteAnchor.current ?? inviteButton.current)?.focus());
    };
    window.addEventListener("keydown", closeInvite);
    return () => window.removeEventListener("keydown", closeInvite);
  }, [inviteOpen]);
  useEffect(() => {
    if (!inviteOpen && !mobileEditor) return;
    const viewport = window.visualViewport;
    const updateViewport = () => {
      setShortViewport((viewport?.height ?? window.innerHeight) <= 360);
      document.documentElement.style.setProperty(
        "--visual-viewport-height",
        `${viewport?.height ?? window.innerHeight}px`,
      );
      document.documentElement.style.setProperty(
        "--visual-viewport-width",
        `${viewport?.width ?? window.innerWidth}px`,
      );
      document.documentElement.style.setProperty(
        "--visual-viewport-top",
        `${viewport?.offsetTop ?? 0}px`,
      );
      document.documentElement.style.setProperty(
        "--visual-viewport-left",
        `${viewport?.offsetLeft ?? 0}px`,
      );
    };
    updateViewport();
    viewport?.addEventListener("resize", updateViewport);
    viewport?.addEventListener("scroll", updateViewport);
    return () => {
      viewport?.removeEventListener("resize", updateViewport);
      viewport?.removeEventListener("scroll", updateViewport);
      document.documentElement.style.removeProperty("--visual-viewport-height");
      document.documentElement.style.removeProperty("--visual-viewport-width");
      document.documentElement.style.removeProperty("--visual-viewport-top");
      document.documentElement.style.removeProperty("--visual-viewport-left");
    };
  }, [inviteOpen, mobileEditor]);
  const spaceHeld = useRef(false);
  const entryGeneration = useRef(0);
  const entryPostPending = useRef(false);
  const restoreRead = useRef<AbortController | null>(null);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const request = async (path: string, init: RequestInit = {}) =>
    fetchRequest.current.call(globalThis, path, {
      ...init,
      credentials: "same-origin",
      headers: { "content-type": "application/json", ...init.headers },
    });
  const denyBoard = () => {
    restoreRead.current?.abort();
    setRestoreFailed(false);
    clearBoardCamera(cameraKey);
    setActorId("");
    setLibrary(undefined);
    entryGeneration.current++;
    intentionalSocketClose.current = true;
    clearSpatialScope();
    fieldIntents.current.clear();
    dirtyNotes.current.clear();
    latestDrafts.current.clear();
    canonicalConflicts.current.clear();
    dirty.current = false;
    setMobileEditor(null);
    setRecoveredLegacyDrafts([]);
    setInviteOpen(false);
    setInvitations([]);
    setMode((current) => (current === "invite" ? current : "login"));
    setBoardId("");
    setCsrf("");
    setTeamId("");
    setRole("");
    setMembers([]);
    setStickies([]);
    setSticky(null);
    setDraft("");
    setStatus("You no longer have access to this workspace.");
    return false;
  };
  const legacySpatialTab = useRef<{ boardId: string; proof: string } | undefined>(undefined);
  const installLoadedLegacyBoard = (id: string, body: LoadedLegacyBoard) => {
    legacySpatialTab.current = body.legacySpatialTab ? { boardId: id, proof: body.legacySpatialTab } : undefined;
    setBoardTitle(body.name ?? "");
    const canonical =
      body.teamsCanvas === "teams-v1" &&
      body.legacyTextLease === true &&
      legacyCursor.safeParse(body.eventCursor).success;
    setCanonicalBoard(canonical ? id : undefined);
    leasedLegacyBoard.current = body.legacyTextLease === true ? id : null;
    orderedLegacyBoard.current =
      body.legacyTextLease === true &&
      legacyCursor.safeParse(body.eventCursor).success
        ? id
        : null;
    updateLegacyRecovery(orderedLegacyBoard.current ? "unconfirmed" : "current");
    const notes: Sticky[] = (
      body.stickies ?? (body.sticky ? [{ ...body.sticky, x: 0, y: 0 }] : [])
    ).map((note: Sticky) => ({ ...note, color: note.color ?? "yellow" }));
    if (!orderedLegacyBoard.current)
      deliveredLegacyNotes.current = new Map(
        notes.map((note) => [note.id, note]),
      );
    setStickies(notes);
    setSticky(notes[0] ?? null);
    setDraft(notes[0]?.text ?? "");
    if (notes.length === 1)
      setPan({
        x: innerWidth / 2 - notes[0]!.x - 100,
        y: (innerHeight - 60) / 2 - notes[0]!.y - 100,
      });
  };
  const load = async (id: string, currentEntry: () => boolean, signal?: AbortSignal, scopeTeam?: string) => {
    if (!currentEntry()) return false;
    if (typeof id !== "string" || !id) return denyBoard();
    const teamQuery = scopeTeam ? `?team=${scopeTeam}` : "";
    const r = await request(`/api/boards/${id}${teamQuery}`, signal ? { signal } : {});
    if (!currentEntry()) return false;
    if (!r.ok) {
      if ([401, 403, 404].includes(r.status)) {
        if (scopeTeam && r.status === 404) return false;
        return denyBoard();
      }
      setStatus("Could not load this workspace. Please try again.");
      return false;
    }
    if (r.ok) {
      const body = await r.json();
      if (!currentEntry()) return false;
      installLoadedLegacyBoard(id, body);
    }
    return true;
  };
  const readLocation = () => {
    const params = new URLSearchParams(location.search);
    const selectedBoard = z.uuid().safeParse(params.get("board"));
    const selectedTeam = z.uuid().safeParse(params.get("team"));
    return selectedBoard.success && selectedTeam.success ? { boardId: selectedBoard.data, teamId: selectedTeam.data } : undefined;
  };
  type EntryBody = { actorId?: string; boardId?: string; teamId?: string; role?: string; csrf?: string;
    members?: MemberRow[]; invitations?: Parameters<typeof invitationRow>[0][];
    deliveryAvailable?: boolean; deliveryTransport?: string; teams?: unknown; displayName?: string };
  function openLibrary(teams: z.infer<typeof libraryTeams>, displayName: string | undefined, missingSelection: boolean) {
    setBoardId("");
    setLibrary({ teams, displayName, notice: missingSelection ? "This board is no longer available." : undefined });
    if (missingSelection) history.replaceState(null, "", "/");
    setMode("library");
  }
  async function enterWorkspace(body: EntryBody, currentEntry: () => boolean, success: string, signal?: AbortSignal) {
    if (!currentEntry()) return false;
    const directory = libraryTeams.safeParse(body.teams);
    const selected = directory.success ? readLocation() : undefined;
    if (!directory.success && !body.boardId) return denyBoard();
    const scope = selected && directory.success ? directory.data.find(team => team.teamId === selected.teamId) : undefined;
    const id = directory.success ? scope && selected?.boardId : body.boardId;
    setActorId(typeof body.actorId === "string" ? body.actorId : "");
    setBoardId(id || "");
    setTeamId(body.teamId ?? "");
    setRole(body.role ?? "");
    setCsrf(body.csrf ?? "");
    setMembers(body.members ?? []);
    setInvitations((body.invitations ?? []).map(invitationRow));
    setDeliveryAvailable(body.deliveryAvailable === true);
    setDeliveryTransport(body.deliveryTransport === "smtp" ? "smtp" : "local_capture");
    if (directory.success) setLibrary({ teams: directory.data, displayName: body.displayName, notice: undefined });
    if (id && await load(id, currentEntry, signal, scope?.teamId) && currentEntry()) {
      intentionalSocketClose.current = false;
      setMode("board"); setStatus(success); return true;
    }
    if (directory.success && currentEntry()) {
      openLibrary(directory.data, body.displayName, Boolean(selected));
      return true;
    }
    return false;
  }
  async function readWorkspaceSession(signal?: AbortSignal) {
    const target = readLocation();
    const init = signal ? { signal } : undefined;
    const scoped = await request(target ? `/api/session?team=${target.teamId}` : "/api/session", init);
    return target && scoped.status === 404 ? request("/api/session", init) : scoped;
  }
  useEffect(() => {
    const generation = entryGeneration.current;
    const read = new AbortController();
    restoreRead.current = read;
    const currentEntry = () => !read.signal.aborted && generation === entryGeneration.current;
    const retryableFailure = () => {
      if (!currentEntry()) return;
      setRestoreFailed(true);
      setStatus("Could not load this workspace. Please try again.");
    };
    void (async () => {
      try {
        const r = await readWorkspaceSession(read.signal);
        if (!currentEntry()) return;
        if (!r.ok) {
          if (r.status === 403 || r.status === 404) denyBoard();
          else if (r.status !== 401) retryableFailure();
          return;
        }
        const body = await r.json();
        if (!currentEntry()) return;
        if (!await enterWorkspace(body, currentEntry, "Session restored", read.signal)) retryableFailure();
      } catch {
        retryableFailure();
      }
    })();
    return () => {
      read.abort();
      if (restoreRead.current === read) restoreRead.current = null;
    };
  }, [restoreAttempt]);
  useEffect(() => startLegacyBoardConnection({ mode, boardId, useCanonicalBoard, orderedLegacyBoard, csrf, setLegacyRecovery: updateLegacyRecovery, observedLegacyAbsence, submittedSpatial, request, denyBoard, displayedLegacy, logicalIds, durableNotes, retiredDesktopBaselines, latestDrafts, autosaves, desktopDraftVersions, dirtyNotes, nextRecoveryDraftId, fieldIntents, setStatus, queueId, setRecoveredLegacyDrafts, deliveredLegacyNotes, setStickies, setSticky, setMobileEditor, refreshLegacyCut, legacyCut, retryPendingSpatial, tombstonedLegacyVersions, canonicalConflicts, leasedLegacyBoard, dirty, setDraft, intentionalSocketClose }),
    [mode, boardId, csrf, useCanonicalBoard]);
  useEffect(() => {
    if (mode !== "board" || !boardId) return;
    spatialScope.current = { boardId, abort: new AbortController() };
    return clearSpatialScope;
  }, [mode, boardId]);
  const bootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await request("/api/bootstrap", {
      method: "POST",
      body: JSON.stringify({ teamName: team }),
    });
    setStatus(r.ok ? "Workspace created. Sign in." : (await r.json()).code);
    if (r.ok) setMode("login");
  };
  const submitEntry = async (path: string, payload: object, headers?: Record<string, string>) => {
    // Do not overlap cookie-setting POSTs. A later login can still supersede
    // an earlier board read once that POST's response has arrived.
    if (entryPostPending.current) {
      setStatus("Another account request is finishing. Please try again.");
      return null;
    }
    entryPostPending.current = true;
    restoreRead.current?.abort();
    setRestoreFailed(false);
    const generation = ++entryGeneration.current;
    const currentEntry = () => generation === entryGeneration.current;
    try {
      const response = await request(path, { method: "POST", body: JSON.stringify(payload), ...(headers && { headers }) });
      return { response, currentEntry };
    } finally {
      entryPostPending.current = false;
    }
  };
  const login = async (e: React.FormEvent) => {
    e.preventDefault();
    const attempt = await submitEntry("/api/login", { email, password });
    if (!attempt?.currentEntry()) return;
    const { response: r, currentEntry } = attempt;
    if (!r.ok) {
      setStatus("Authentication denied");
      return;
    }
    const body = await r.json();
    if (!currentEntry()) return;
    intentionalSocketClose.current = false;
    const session = await readWorkspaceSession();
    const current = session.ok ? await session.json() : body;
    if (!currentEntry()) return;
    await enterWorkspace({ ...current, csrf: current.csrf ?? body.csrf, teamId: current.teamId ?? body.teamId,
      boardId: current.boardId ?? body.boardId, role: current.role ?? body.role }, currentEntry, "Signed in");
  };
  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    const response = await request(`/api/teams/${teamId}/invitations`, {
      method: "POST",
      headers: { "x-csrf-token": csrf, origin: location.origin },
      body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
    });
    const body = await response.json();
    if (!response.ok) return setStatus(body.code);
    const url =
      body.invitationUrl ?? buildInvitationUrl(location.origin, body.token);
    setInvitations((rows) => [
      ...rows.filter((row) => row.id !== body.invitationId),
      invitationRow({
        invitationId: body.invitationId,
        email: body.email ?? inviteEmail.trim().toLowerCase(),
        role: body.role ?? inviteRole,
        lifecycleStatus: body.lifecycleStatus ?? "pending",
        deliveryStatus: body.deliveryStatus ?? "unsent",
        invitationUrl: url,
      }),
    ]);
    setComposerInvitationIds((ids) =>
      ids.includes(body.invitationId) ? ids : [...ids, body.invitationId],
    );
    setInviteEmail("");
    setInviteRole("member");
    setStatus("Invitation added. The complete link is ready to copy or send.");
  };
  const sendInvitation = async (
    id: string,
    confirmAttempt?: NonNullable<InvitationRow["currentAttempt"]>,
  ) => {
    const response = await request(`/api/invitations/${id}/delivery-attempts`, {
      method: "POST",
      headers: {
        "x-csrf-token": csrf,
        origin: location.origin,
      },
      body: JSON.stringify({ confirmAttempt }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.code ?? "Delivery request failed");
    setInvitations((rows) =>
      rows.map((row) =>
        row.id === id
          ? {
              ...row,
              transport: body.deliveryTransport ?? null,
              currentAttempt: body.currentAttempt ?? null,
              delivery:
                body.deliveryStatus === "unsent"
                  ? "not_requested"
                  : body.deliveryStatus,
            }
          : row,
      ),
    );
  };
  const sendComposerInvitations = async () => {
    const queued = invitations.filter(
      (row) =>
        composerInvitationIds.includes(row.id) &&
        row.lifecycle === "pending" &&
        (row.delivery === "not_requested" || row.delivery === "failed"),
    );
    if (!queued.length || !deliveryAvailable) return;
    setComposerSending(true);
    try {
      for (const row of queued) await sendInvitation(row.id);
      setStatus("Eligible invitations sent.");
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : "Delivery request failed",
      );
    } finally {
      setComposerSending(false);
    }
  };
  const logout = async () => {
    intentionalSocketClose.current = true;
    const attempt = await submitEntry("/api/logout", {}, { "x-csrf-token": csrf, origin: location.origin });
    if (!attempt?.currentEntry()) return;
    const { response, currentEntry } = attempt;
    if (!response.ok) {
      intentionalSocketClose.current = false;
      const body = await response.json();
      if (currentEntry()) setStatus(body.code);
      return;
    }
    denyBoard();
    if (readLocation()) history.replaceState(null, "", "/");
    setStatus("Signed out");
  };
  const acceptInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    const attempt = await submitEntry("/api/invitations/accept", {
      token: acceptToken,
      email,
      displayName: name,
      password,
    });
    if (!attempt?.currentEntry()) return;
    const { response, currentEntry } = attempt;
    const body = await response.json();
    if (!currentEntry()) return;
    if (!response.ok) return setStatus(body.code);
    setAcceptToken("");
    const session = await readWorkspaceSession();
    const current = await session.json();
    if (!currentEntry()) return;
    await enterWorkspace({ ...current, csrf: current.csrf ?? body.csrf }, currentEntry, "Invitation accepted");
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (leasedLegacyBoard.current === boardId) return;
    const r = await request(`/api/boards/${boardId}/sticky`, {
      method: "PUT",
      headers: { "x-csrf-token": csrf, origin: location.origin },
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        text: draft,
        expectedVersion: sticky?.version ?? 0,
      }),
    });
    const body = await r.json();
    if (r.ok) {
      dirty.current = false;
      setSticky(body);
      setStatus(`Saved version ${body.version}`);
    } else if (body.code === "version_conflict") {
      setSticky(body.canonical);
      setStatus("Conflict: your draft is preserved.");
      input.current?.focus();
    } else setStatus(body.code);
  };
  const handleSpatialFailure = (
    note: Sticky,
    body: { code?: string; canonical?: Sticky },
    project = true,
  ): Sticky | undefined => {
    lastSaveErrors.current.set(note.id, body.code ?? "save_failed");
    if (project && body.code === "version_conflict" && body.canonical) {
      canonicalConflicts.current.set(note.id, body.canonical);
      setStickies((current) =>
        mergeCommittedSticky(current, body.canonical!, fieldIntents.current),
      );
    }
    setStatus(
      body.code === "version_conflict"
        ? "Conflict: your draft is preserved."
        : (body.code ?? "save_failed"),
    );
    return project ? body.canonical : undefined;
  };
  const reconcileSpatialSuccess = (
    note: Sticky,
    body: Sticky,
    creating: boolean,
    operationKind: SpatialOperationKind,
    mobileBaseline?: string,
    superseded = false,
  ) => {
    if (latestDrafts.current.get(note.id) === note.text) {
      dirtyNotes.current.delete(note.id);
      dirty.current = dirtyNotes.current.size > 0;
    }
    canonicalConflicts.current.delete(note.id);
    const intents = fieldIntents.current.get(note.id);
    if (intents) {
      acknowledgeFieldIntent(intents, operationKind, note);
      if (!hasFieldIntent(intents)) fieldIntents.current.delete(note.id);
    }
    setStickies((current) => {
      if (superseded && !creating) return mergeCommittedSticky(current, body, fieldIntents.current);
      if (mobileBaseline === undefined)
        return mergeSpatialAcknowledgement(current, note, body, creating);
      if (!creating && current.some((item) => item.id === body.id && item.version > body.version))
        return current;
      return creating
        ? mergeSpatialAcknowledgement(current, { ...note, text: mobileBaseline }, body, true)
        : mergeCommittedSticky(current, body, fieldIntents.current);
    });
    if (creating && body.id !== note.id) {
      const text = latestDrafts.current.get(note.id);
      if (text !== undefined) {
        latestDrafts.current.delete(note.id);
        latestDrafts.current.set(body.id, text);
      }
      if (dirtyNotes.current.delete(note.id)) dirtyNotes.current.add(body.id);
      const creatingIntents = fieldIntents.current.get(note.id);
      if (creatingIntents) {
        fieldIntents.current.delete(note.id);
        fieldIntents.current.set(body.id, creatingIntents);
      }
      setSelectedNoteId((id) => (id === note.id ? body.id : id));
    }
    if (mobileBaseline !== undefined)
      setMobileEditor((editor) => {
        if (editor?.note.id !== note.id) return editor;
        if (!superseded) return { ...editor, note: body };
        if (editor.draft === note.text) return null;
        return { ...editor, removed: true, pending: false };
      });
    setSticky(body);
    setStatus(superseded ? `Committed version ${body.version}` : `Saved version ${body.version}`);
  };
  const dispatchSpatialSubmission = async (
    submission: LegacySubmission,
    scope: SpatialScope,
    pending: LegacySubmission | undefined,
    replayOnly: boolean,
  ) => {
    let response: Response;
    let body: SpatialResponse;
    const send = (payload: string, signal?: AbortSignal) => {
      if (
        spatialScope.current !== scope ||
        legacyCut.current !== "current" ||
        submission.note.version <=
          (tombstonedLegacyVersions.current.get(submission.note.id) ?? -1)
      ) {
        throw new LegacyLeaseUnavailable();
      }
      return request(submission.path, {
        method: submission.method,
        headers: { "x-csrf-token": csrf, origin: location.origin },
        body: payload,
        signal: signal ?? scope.abort.signal,
      });
    };
    const needsLease =
      leasedLegacyBoard.current === boardId &&
      submission.kind === "text" &&
      !submission.creating;
    const sendLeased = () =>
      withLegacyTextLease(
        boardId,
        csrf,
        submission.note.id,
        scope.abort.signal,
        (legacyLease, signal) =>
          send(
            JSON.stringify({ ...JSON.parse(submission.body), legacyLease }),
            signal,
          ),
      );
    response =
      needsLease && !pending ? await sendLeased() : await send(submission.body);
    body = await response.json();
    if (
      needsLease &&
      pending &&
      !replayOnly &&
      response.status === 403 &&
      body.code === "connection_unavailable"
    ) {
      response = await sendLeased();
      body = await response.json();
    }
    return { response, body };
  };
  const handleSpatialTransportFailure = (
    error: unknown,
    scope: SpatialScope,
    pending: LegacySubmission | undefined,
    key: string,
    note: Sticky,
  ) => {
    if (error instanceof LegacyLeaseAuthorityLost) {
      if (spatialScope.current === scope) denyBoard();
      return;
    }
    if (error instanceof LegacyLeaseUnavailable) {
      if (spatialScope.current === scope) {
        if (!pending) submittedSpatial.current.delete(key);
        lastSaveErrors.current.set(note.id, "connection_unavailable");
        setStatus("Editing lease unavailable. Your draft is preserved.");
      }
      return undefined;
    }
    if (spatialScope.current !== scope) {
      return;
    }
    lastSaveErrors.current.set(note.id, "network_error");
    setStatus("Save outcome is uncertain. Your draft is preserved for retry.");
    return undefined;
  };
  const retireSupersededCreation = (
    submission: LegacySubmission,
    body: Sticky,
  ) => {
    const id = submission.note.id;
    const draft = latestDrafts.current.get(id);
    retiredDesktopBaselines.current.set(id, body.version);
    window.clearTimeout(autosaves.current.get(id));
    autosaves.current.delete(id);
    latestDrafts.current.delete(id);
    fieldIntents.current.delete(id);
    dirtyNotes.current.delete(id);
    dirty.current = dirtyNotes.current.size > 0;
    setStickies((current) => current.filter((item) => item.id !== id));
    if (draft !== undefined && draft !== submission.note.text) {
      const recovery = {
        id: nextRecoveryDraftId.current++,
        noteId: body.id,
        text: draft,
        kind: "direct" as const,
      };
      setRecoveredLegacyDrafts((old) => [...old, recovery]);
    }
    setMobileEditor((editor) => {
      if (editor?.note.id !== id) return editor;
      if (editor.draft === submission.note.text) return null;
      return { ...editor, removed: true, pending: false };
    });
  };
  const finalizeSpatialReceipt = ({
    note,
    submission,
    body,
    newer,
    removed,
    key,
    ordered,
    durable,
    delivered,
    replayOnly,
    pending,
    operationKind,
    mobileBaseline,
  }: {
    note: Sticky;
    submission: LegacySubmission;
    body: Sticky;
    newer: Sticky | undefined;
    removed: boolean | undefined;
    key: string;
    ordered: boolean;
    durable: { id: string; version: number } | undefined;
    delivered: Map<string, Sticky>;
    replayOnly: boolean;
    pending: LegacySubmission | undefined;
    operationKind: SpatialOperationKind;
    mobileBaseline: string | undefined;
  }): Sticky | Promise<Sticky | undefined> | undefined => {
    submittedSpatial.current.delete(key);
    if (removed || (newer && submission.creating)) {
      if (submission.creating) {
        retireSupersededCreation(submission, body);
      }
      return;
    }
    if (
      submission.kind === "text" &&
      body.version < (retiredDesktopBaselines.current.get(body.id) ?? 0)
    )
      return;
    if (
      submission.kind === "text" &&
      latestDrafts.current.get(body.id) === submission.note.text
    )
      desktopDraftVersions.current.delete(body.id);
    if (submission.creating || durable) {
      logicalIds.current.set(body.id, key);
      durableNotes.current.set(key, { id: body.id, version: body.version });
    }
    if (!ordered && !newer) delivered.set(body.id, body);
    reconcileSpatialSuccess(
      submission.note,
      newer ?? body,
      submission.creating,
      submission.kind,
      submission.mobileBaseline,
      Boolean(newer),
    );
    if (newer) return;
    if (
      !replayOnly &&
      pending &&
      hasNewSpatialIntent(note, pending, operationKind)
    ) {
      return commitSpatial(
        { ...note, id: body.id, version: body.version },
        false,
        subsequentSpatialKind(operationKind),
        false,
        mobileBaseline,
      );
    }
    return body;
  };
  const rejectSpatialReceipt = ({
    definitive,
    key,
    ordered,
    newer,
    removed,
    body,
    delivered,
    note,
  }: {
    definitive: boolean;
    key: string;
    ordered: boolean;
    newer: Sticky | undefined;
    removed: boolean | undefined;
    body: SpatialResponse;
    delivered: Map<string, Sticky>;
    note: Sticky;
  }) => {
    if (definitive) submittedSpatial.current.delete(key);
    if (
      !ordered &&
      !newer &&
      !removed &&
      body.code === "version_conflict" &&
      body.canonical
    )
      delivered.set(body.canonical.id, body.canonical);
    return handleSpatialFailure(note, body, !newer && !removed);
  };
  const applySpatialReceipt = ({
    scope,
    response,
    body,
    note,
    key,
    submission,
    ordered,
    replayOnly,
    dispatchedVersions,
    durable,
    pending,
    operationKind,
    mobileBaseline,
  }: {
    scope: SpatialScope;
    response: Response;
    body: SpatialResponse;
    note: Sticky;
    key: string;
    submission: LegacySubmission;
    ordered: boolean;
    replayOnly: boolean;
    dispatchedVersions: Map<string, Sticky>;
    durable: { id: string; version: number } | undefined;
    pending: LegacySubmission | undefined;
    operationKind: SpatialOperationKind;
    mobileBaseline: string | undefined;
  }): Sticky | Promise<Sticky | undefined> | undefined => {
    if (spatialScope.current !== scope) return;
    if (
      response.status === 401 ||
      (response.status === 404 && body.code === "board_not_found")
    ) {
      denyBoard();
      return;
    }
    if (
      submittedSpatial.current.get(key) !== submission ||
      legacyCut.current !== "current"
    )
      return;
    const definitive = definitiveSpatialReceipt(response, body, replayOnly);
    if (
      submission.note.version <=
      (tombstonedLegacyVersions.current.get(submission.note.id) ?? -1)
    ) {
      // A definitive direct receipt settles this exact operation, even
      // though the deleted incarnation must never receive its projection.
      if (!ordered && definitive) submittedSpatial.current.delete(key);
      return;
    }
    const delivered = deliveredLegacyNotes.current;
    const { projection, admitted, newer, removed } = spatialReceiptProjection(
      response,
      body,
      delivered,
      tombstonedLegacyVersions.current,
    );
    if (
      ordered &&
      orderedReceiptNeedsCut(
        submission,
        delivered,
        dispatchedVersions,
        projection,
        admitted,
        newer,
        removed,
      )
    ) {
      // Settle the original binding via status without projecting over the cut.
      refreshLegacyCut.current?.();
      return;
    }
    if (!response.ok) {
      return rejectSpatialReceipt({
        definitive,
        key,
        ordered,
        newer,
        removed,
        body,
        delivered,
        note,
      });
    }
    return finalizeSpatialReceipt({
      note,
      submission,
      body,
      newer,
      removed,
      key,
      ordered,
      durable,
      delivered,
      replayOnly,
      pending,
      operationKind,
      mobileBaseline,
    });
  };
  function newSpatialSubmission(note: Sticky, creating: boolean, operationKind: SpatialOperationKind, mobileBaseline: string | undefined) {
    return {
      boardId,
      note: { ...note },
      creating,
      kind: operationKind,
      mobileBaseline,
      path: creating
        ? `/api/boards/${boardId}/stickies`
        : `/api/boards/${boardId}/stickies/${note.id}`,
      method: creating ? "POST" : "PATCH",
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        operationKind,
        ...(operationKind !== "text" && legacySpatialTab.current?.boardId === boardId ? { legacySpatialTab: legacySpatialTab.current.proof } : {}),
        text: note.text,
        x: note.x,
        y: note.y,
        color: note.color,
        expectedVersion: creating ? 0 : note.version,
      }),
    };
  }
  const prepareSpatialSubmission = (
    note: Sticky,
    creating: boolean,
    operationKind: SpatialOperationKind,
    replayOnly: boolean,
    mobileBaseline: string | undefined,
    explicitRecovery: boolean,
  ) => {
    lastSaveErrors.current.delete(note.id);
    const scope = spatialScope.current;
    if (
      legacyCut.current !== "current" ||
      scope?.boardId !== boardId ||
      !scope ||
      note.version <= (tombstonedLegacyVersions.current.get(note.id) ?? -1) ||
      (note.version === 0 && retiredDesktopBaselines.current.has(note.id)) ||
      (!replayOnly &&
        operationKind === "text" &&
        mobileBaseline === undefined &&
        note.version < (retiredDesktopBaselines.current.get(note.id) ?? 0))
    )
      return;
    const key = queueId(note.id);
    const durable = durableNotes.current.get(key);
    if (durable && note.id !== durable.id) {
      note = {
        ...note,
        id: durable.id,
        version: Math.max(note.version, durable.version),
      };
      creating = false;
      if (operationKind === "create") operationKind = "text";
    }
    const pending = submittedSpatial.current.get(key);
    const ordered = orderedLegacyBoard.current === boardId;
    if (
      (replayOnly && !pending) ||
      (pending &&
        (pending.boardId !== boardId ||
          pending.note.version <=
            (tombstonedLegacyVersions.current.get(pending.note.id) ?? -1)))
    )
      return;
    if (
      pending &&
      orderedLegacyBoard.current === boardId &&
      (!explicitRecovery || !observedLegacyAbsence.current.delete(key))
    ) {
      setStatus("Check the original pending save before retrying.");
      return;
    }
    const submission = pending ?? newSpatialSubmission(note, creating, operationKind, mobileBaseline);
    submittedSpatial.current.set(key, submission);
    const dispatchedVersions = deliveredLegacyNotes.current;
    return {
      scope,
      note,
      creating,
      operationKind,
      key,
      durable,
      pending,
      ordered,
      submission,
      dispatchedVersions,
    };
  };
  const commitSpatial = async (
    note: Sticky,
    creating = false,
    operationKind: SpatialOperationKind = creating ? "create" : "text",
    replayOnly = false,
    mobileBaseline?: string,
    explicitRecovery = false,
  ): Promise<Sticky | undefined> => {
    const prepared = prepareSpatialSubmission(note, creating, operationKind, replayOnly, mobileBaseline, explicitRecovery);
    if (!prepared) return;
    const { scope, key, durable, pending, ordered, submission, dispatchedVersions } = prepared;
    note = prepared.note;
    operationKind = prepared.operationKind;
    let response: Response;
    let body: Sticky & { code?: string; canonical?: Sticky };
    try {
      ({ response, body } = await dispatchSpatialSubmission(submission, scope, pending, replayOnly));
    } catch (error) {
      return handleSpatialTransportFailure(error, scope, pending, key, note);
    }
    if (body.code === "board_tab_stale") {
      if (spatialScope.current === scope) {
        submittedSpatial.current.delete(key);
        setStatus("This board changed. Reopen it before editing again.");
      }
      return;
    }
    return applySpatialReceipt({ scope, response, body, note, key, submission, ordered, replayOnly, dispatchedVersions, durable, pending, operationKind, mobileBaseline });
  };
  const discardPrivateLegacyDraft = (id: string) => {
                    latestDrafts.current.delete(id);
                    dirtyNotes.current.delete(id);
                    fieldIntents.current.delete(id);
                    setStickies((notes) => notes.filter((note) => note.id !== id || note.version > 0));
  };
  const discardRecoveredLegacyDraft = (id: number) => {
    setRecoveredLegacyDrafts((old) => old.filter((draft) => draft.id !== id));
  };
  const enqueueSpatial = (
    note: Sticky,
    creating = false,
    operationKind: SpatialOperationKind = creating ? "create" : "text",
    replayOnly = false,
    mobileBaseline?: string,
    explicitRecovery = false,
  ): Promise<Sticky | undefined> => {
    const scope = spatialScope.current;
    if (legacyCut.current !== "current" || !scope) return Promise.resolve(undefined);
    if (scope.boardId !== boardId) return Promise.resolve(undefined);
    const key = queueId(note.id);
    if (!replayOnly && mobileBaseline === undefined) {
      const intents = fieldIntents.current.get(note.id) ?? {};
      if (operationKind === "text" || operationKind === "create")
        intents.text = note.text;
      if (operationKind === "position" || operationKind === "create")
        intents.position = { x: note.x, y: note.y };
      if (operationKind === "color" || operationKind === "create")
        intents.color = note.color;
      fieldIntents.current.set(note.id, intents);
    }
    const fingerprint = `${replayOnly ? "replay" : "edit"}\u0000${operationKind}\u0000${note.version}\u0000${note.text}\u0000${note.x}\u0000${note.y}\u0000${note.color}`;
    if (queuedSaves.current.get(key) === fingerprint) return saveChains.current.get(key) ?? Promise.resolve(undefined);
    queuedSaves.current.set(key, fingerprint);
    const previous =
      saveChains.current.get(key) ?? Promise.resolve(undefined);
    const next = previous
      .catch(() => undefined)
      .then((acknowledged) => {
        if (!mounted.current || spatialScope.current !== scope) return undefined;
        if (replayOnly) return commitSpatial(note, creating, operationKind, true);
        if (note.text === acknowledged?.text &&
            note.x === acknowledged.x && note.y === acknowledged.y && note.color === acknowledged.color)
          return acknowledged;
        const effectiveCreating = creating && !acknowledged;
        return commitSpatial(
          acknowledged
            ? {
                ...note,
                id: acknowledged.id,
                version: acknowledged.version,
              }
            : note,
          effectiveCreating,
          !effectiveCreating && operationKind === "create"
            ? "text"
            : operationKind,
          false,
          mobileBaseline,
          explicitRecovery,
        );
      })
      .finally(() => {
        if (spatialScope.current !== scope) return;
        if (queuedSaves.current.get(key) === fingerprint)
          queuedSaves.current.delete(key);
        if (saveChains.current.get(key) === next)
          saveChains.current.delete(key);
      });
    saveChains.current.set(key, next);
    return next;
  };
  useEffect(() => {
    if (mode !== "board" || !boardId) return;
    const retry = () => {
      if (orderedLegacyBoard.current === boardId) {
        refreshLegacyCut.current?.();
        return;
      }
      for (const [id, pending] of submittedSpatial.current) {
        if (pending.boardId !== boardId || saveChains.current.has(id)) continue;
        void enqueueSpatial(pending.note, pending.creating, pending.kind, true);
      }
    };
    retryPendingSpatial.current = retry;
    window.addEventListener("online", retry);
    return () => {
      retryPendingSpatial.current = () => {};
      window.removeEventListener("online", retry);
    };
  }, [mode, boardId, stickies, csrf]);

  const placeSticky = (event: React.PointerEvent<HTMLDivElement>) => {
    if (legacyCut.current !== "current" || tool !== "sticky") return;
    const rect = event.currentTarget.getBoundingClientRect();
    const pointerX = stickies.length
      ? event.clientX - rect.left
      : rect.width / 2;
    const pointerY = stickies.length
      ? event.clientY - rect.top
      : rect.height / 2;
    const note: Sticky = {
      id: crypto.randomUUID(),
      text: "",
      x: Math.round(((pointerX - pan.x) / zoom - 100) * 4) / 4,
      y: Math.round(((pointerY - pan.y) / zoom - 100) * 4) / 4,
      version: 0,
      color: "yellow",
    };
    setStickies((current) => [...current, note]);
    setSticky(note);
    setDraft(note.text);
    setTool("select");
  };
  const updateNote = (id: string, changes: Partial<Sticky>) =>
    setStickies((current) =>
      current.map((note) => (note.id === id ? { ...note, ...changes } : note)),
    );
  const focusNoteControl = (id: string) => {
    requestAnimationFrame(() =>
      document
        .getElementById(`note-${id}`)
        ?.querySelector<HTMLTextAreaElement>(".spatial-sticky")
        ?.focus(),
    );
  };
  const beginKeyboardMove = (note: Sticky) => {
    setMenuNoteId(null);
    keyboardMoveOrigin.current = {
      id: note.id,
      x: note.x,
      y: note.y,
      previousPositionIntent: fieldIntents.current.get(note.id)?.position,
    };
    setKeyboardMoveId(note.id);
    focusNoteControl(note.id);
    setStatus(
      "Move mode: arrows preview; Enter or Space places; Escape cancels.",
    );
  };
  const closeNoteMenu = (restore: boolean) => {
    setMenuNoteId(null);
    const invoker = menuInvoker.current;
    menuInvoker.current = null;
    if (menuFocusRestore.current !== null)
      cancelAnimationFrame(menuFocusRestore.current);
    menuFocusRestore.current = null;
    if (restore) {
      const interaction = menuInteraction.current;
      menuFocusRestore.current = requestAnimationFrame(() => {
        menuFocusRestore.current = null;
        if (menuInteraction.current === interaction) invoker?.focus();
      });
    }
  };
  const openNoteMenu = (
    note: Sticky,
    frame: HTMLElement,
    invoker: HTMLElement,
    pointer?: { left: number; top: number },
  ) => {
    menuInteraction.current += 1;
    if (menuFocusRestore.current !== null)
      cancelAnimationFrame(menuFocusRestore.current);
    menuFocusRestore.current = null;
    setSelectedNoteId(note.id);
    setSticky(note);
    setKeyboardMoveId(null);
    keyboardMoveOrigin.current = null;
    menuInvoker.current = invoker;
    pointerMenuAnchor.current = Boolean(pointer);
    const rect = frame.getBoundingClientRect();
    setMenuAnchor(pointer ?? { left: rect.right - 44, top: rect.top + 44 });
    setMenuNoteId(note.id);
  };
  const cancelKeyboardMove = (note: Sticky) => {
    const origin = keyboardMoveOrigin.current;
    if (origin?.id === note.id) {
      updateNote(note.id, { x: origin.x, y: origin.y });
      const intents = fieldIntents.current.get(note.id) ?? {};
      if (origin.previousPositionIntent)
        intents.position = origin.previousPositionIntent;
      else delete intents.position;
      if (hasFieldIntent(intents)) fieldIntents.current.set(note.id, intents);
      else fieldIntents.current.delete(note.id);
    }
    setKeyboardMoveId(null);
    keyboardMoveOrigin.current = null;
  };
  const handleKeyboardMoveKey = (
    note: Sticky,
    event: React.KeyboardEvent<HTMLElement>,
  ) => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelKeyboardMove(note);
      return;
    }
    if (event.key === "Enter" || event.code === "Space") {
      event.preventDefault();
      event.stopPropagation();
      setKeyboardMoveId(null);
      keyboardMoveOrigin.current = null;
      if (note.version > 0) enqueueSpatial(note, false, "position");
      return;
    }
    const step = event.shiftKey ? 1 : 10;
    const movement: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const delta = movement[event.key];
    if (!delta) return;
    event.preventDefault();
    const moved = {
      ...note,
      x: note.x + delta[0],
      y: note.y + delta[1],
    };
    updateNote(note.id, moved);
    fieldIntents.current.set(note.id, {
      ...fieldIntents.current.get(note.id),
      position: { x: moved.x, y: moved.y },
    });
  };
  useEffect(() => {
    if (!menuNoteId) return;
    const position = () => {
      if (pointerMenuAnchor.current) return;
      const rect = document
        .getElementById(`note-${menuNoteId}`)
        ?.getBoundingClientRect();
      if (rect) setMenuAnchor({ left: rect.right - 44, top: rect.top + 44 });
    };
    position();
    window.addEventListener("resize", position);
    window.visualViewport?.addEventListener("resize", position);
    window.visualViewport?.addEventListener("scroll", position);
    return () => {
      window.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
    };
  }, [menuNoteId, pan, zoom, inviteOpen]);
  const dragMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (hand.current) {
      setPan({
        x: hand.current.x + event.clientX - hand.current.clientX,
        y: hand.current.y + event.clientY - hand.current.clientY,
      });
      return;
    }
    const active = drag.current;
    if (!active) return;
    if (event.pointerId !== active.pointerId) return;
    const dx = event.clientX - active.clientX;
    const dy = event.clientY - active.clientY;
    if (!active.moved && Math.hypot(dx, dy) < 4) return;
    event.preventDefault();
    if (!active.moved && document.activeElement === active.focusTarget)
      active.focusTarget?.blur();
    active.moved = true;
    suppressClick.current = active.id;
    active.capture.setPointerCapture?.(active.pointerId);
    active.position = {
      x: Math.round((active.x + dx / zoom) * 4) / 4,
      y: Math.round((active.y + dy / zoom) * 4) / 4,
    };
    fieldIntents.current.set(active.id, {
      ...fieldIntents.current.get(active.id),
      position: active.position,
    });
    updateNote(active.id, active.position);
  };
  const dragEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    hand.current = null;
    const active = drag.current;
    if (!active) return;
    if (event.pointerId !== active.pointerId) return;
    drag.current = null;
    if (active.capture.hasPointerCapture?.(active.pointerId))
      active.capture.releasePointerCapture(active.pointerId);
    if (!active.moved) return;
    if (event.type === "pointercancel") {
      const intents = fieldIntents.current.get(active.id) ?? {};
      if (active.previousPositionIntent)
        intents.position = active.previousPositionIntent;
      else delete intents.position;
      if (hasFieldIntent(intents)) fieldIntents.current.set(active.id, intents);
      else fieldIntents.current.delete(active.id);
      updateNote(active.id, { x: active.x, y: active.y });
      return;
    }
    const note = stickies.find((item) => item.id === active.id);
    if (note?.version && note.version > 0)
      enqueueSpatial({ ...note, ...active.position }, false, "position");
  };
  useEffect(() => {
    const clearReleasedGesture = (event: PointerEvent) => {
      const active = drag.current;
      if (!active) return;
      if (event.pointerId !== active.pointerId || active.moved) return;
      drag.current = null;
    };
    window.addEventListener("pointerup", clearReleasedGesture);
    window.addEventListener("pointercancel", clearReleasedGesture);
    return () => {
      window.removeEventListener("pointerup", clearReleasedGesture);
      window.removeEventListener("pointercancel", clearReleasedGesture);
    };
  }, []);
  useEffect(() => {
    if (mode !== "board" || useCanonicalBoard) return;
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement
      )
        return;
      if (event.key.toLowerCase() === "v") setTool("select");
      if (event.key.toLowerCase() === "h") setTool("hand");
      if (event.key.toLowerCase() === "n") setTool("sticky");
      if (event.code === "Space") spaceHeld.current = true;
      if (event.key === "Enter" && tool === "sticky") {
        const rect = document
          .querySelector<HTMLElement>(".canvas")
          ?.getBoundingClientRect();
        const note: Sticky = {
          id: crypto.randomUUID(),
          text: "",
          x:
            Math.round(
              ((-pan.x + (rect?.width ?? innerWidth) / 2) / zoom - 100) * 4,
            ) / 4,
          y:
            Math.round(
              ((-pan.y + (rect?.height ?? innerHeight) / 2) / zoom - 100) * 4,
            ) / 4,
          version: 0,
          color: "yellow",
        };
        setStickies((current) => [...current, note]);
        setSticky(note);
        setTool("select");
      }
    };
    window.addEventListener("keydown", shortcut);
    const release = (event: KeyboardEvent) => {
      if (event.code === "Space") spaceHeld.current = false;
    };
    window.addEventListener("keyup", release);
    return () => {
      window.removeEventListener("keydown", shortcut);
      window.removeEventListener("keyup", release);
    };
  }, [mode, tool, pan, zoom, useCanonicalBoard]);
  const discardDraft = (event: React.MouseEvent<HTMLButtonElement>) => {
    const stickyId = event.currentTarget.dataset.stickyId;
    if (stickyId && submittedSpatial.current.has(queueId(stickyId))) {
      const local = stickies.find((note) => note.id === stickyId);
      const pending = submittedSpatial.current.get(queueId(stickyId))!;
      if (local) enqueueSpatial(local, pending.creating, pending.kind);
      return;
    }
    setStickies((current) => current.filter((item) => item.id !== stickyId));
  };
  const reconcileDraft = (event: React.MouseEvent<HTMLButtonElement>) => {
    const stickyId = event.currentTarget.dataset.stickyId!;
    const canonical = canonicalConflicts.current.get(stickyId);
    if (canonical)
      setStatus(
        `Authoritative version ${canonical.version}; local draft preserved.`,
      );
  };
  const retryDraft = (event: React.MouseEvent<HTMLButtonElement>) => {
    const stickyId = event.currentTarget.dataset.stickyId!;
    const canonical = canonicalConflicts.current.get(stickyId);
    const local = stickies.find((item) => item.id === stickyId);
    if (canonical && local) {
      const pending = fieldIntents.current.get(stickyId);
      const retry = { ...local, version: canonical.version };
      if (pending?.position) enqueueSpatial(retry, false, "position");
      if (pending?.color) enqueueSpatial(retry, false, "color");
      if (pending?.text !== undefined || !pending)
        enqueueSpatial(retry, false, "text");
    }
  };
  const discardConflictedDraft = (
    event: React.MouseEvent<HTMLButtonElement>,
  ) => {
    const stickyId = event.currentTarget.dataset.stickyId!;
    const canonical = canonicalConflicts.current.get(stickyId);
    if (!canonical) return;
    canonicalConflicts.current.delete(stickyId);
    dirtyNotes.current.delete(stickyId);
    latestDrafts.current.delete(stickyId);
    setStickies((current) =>
      current.map((item) => (item.id === stickyId ? canonical : item)),
    );
    setStatus(`Restored committed version ${canonical.version}`);
  };
  const composerInvitations = invitations.filter((row) =>
    composerInvitationIds.includes(row.id),
  );
  const ownScreenOpen = isOwnScreenOpen(narrowViewport, mobileEditor, inviteOpen);
  const trapOwnScreenFocus = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!narrowViewport || event.key !== "Tab") return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    if (!focusable.length) return;
    const first = focusable[0]!;
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || mode !== "board") return;
    const zoomAt = (clientX: number, clientY: number, scale: number) => {
      const rect = canvas.getBoundingClientRect();
      const pointerX = clientX - rect.left;
      const pointerY = clientY - rect.top;
      const { zoom: currentZoom, pan: currentPan } = view.current;
      const nextZoom = Math.min(4, Math.max(0.1, currentZoom * scale));
      const worldX = (pointerX - currentPan.x) / currentZoom;
      const worldY = (pointerY - currentPan.y) / currentZoom;
      const nextPan = {
        x: pointerX - worldX * nextZoom,
        y: pointerY - worldY * nextZoom,
      };
      view.current = { zoom: nextZoom, pan: nextPan };
      setPan(nextPan);
      setZoom(nextZoom);
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey && safariGesture.current.active) return;
      const at = event.timeStamp;
      const continuation = continueWheelGesture(wheelGesture.current, at);
      if (continuation.fresh) wheelSamples.current = [];
      wheelSamples.current.push({
        at,
        ctrlKey: event.ctrlKey,
        deltaMode: event.deltaMode,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
      });
      wheelSamples.current = wheelSamples.current.slice(-3);
      const kind = event.ctrlKey
        ? "zoom"
        : (continuation.kind ?? classifyWheelGesture(wheelSamples.current));
      if (!kind) return;
      wheelGesture.current = { kind, lastAt: at };
      if (kind === "pan")
        setPan((current) => ({
          x: current.x - event.deltaX,
          y: current.y - event.deltaY,
        }));
      else
        zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.001));
    };
    const gestureStart = (event: Event) => {
      event.preventDefault();
      safariGesture.current = { active: true, scale: 1 };
    };
    const gestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as Event & {
        scale?: number;
        clientX?: number;
        clientY?: number;
      };
      const nextScale = gesture.scale ?? 1;
      if (!Number.isFinite(nextScale) || nextScale <= 0) return;
      if (!safariGesture.current.active) return;
      const previousScale = safariGesture.current.scale;
      zoomAt(
        gesture.clientX ?? canvas.clientWidth / 2,
        gesture.clientY ?? canvas.clientHeight / 2,
        nextScale / previousScale,
      );
      safariGesture.current.scale = nextScale;
    };
    const gestureEnd = (event: Event) => {
      event.preventDefault();
      safariGesture.current = { active: false, scale: 1 };
    };
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("gesturestart", gestureStart, { passive: false });
    canvas.addEventListener("gesturechange", gestureChange, { passive: false });
    canvas.addEventListener("gestureend", gestureEnd, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("gesturestart", gestureStart);
      canvas.removeEventListener("gesturechange", gestureChange);
      canvas.removeEventListener("gestureend", gestureEnd);
    };
  }, [mode]);
  return (
    <main className={`app-shell mode-${mode}`}>
      {mode === "library" && library && <BoardLibrary request={request} teams={library.teams} csrf={csrf}
        name={library.displayName ?? ""} initialNotice={library.notice ?? ""} signOut={() => { void logout(); }}
        onAuthLost={denyBoard} onOpenBoard={openCreatedBoard} />}
      {mode !== "board" && mode !== "library" && (
        <section className="auth-shell">
          <div className="auth-card">
            <header className="auth-brand">
              <span className="auth-brand-marker" aria-hidden="true" />
              <h1 className="auth-brand-title">Team board</h1>
            </header>
            <nav className="entry-nav" aria-label="Entry choices">
              <button data-testid="show-login" onClick={() => setMode("login")}>
                <ActionIcon /> Sign in
              </button>
              <button
                data-testid="show-bootstrap"
                onClick={() => setMode("bootstrap")}
              >
                <ActionIcon /> Bootstrap
              </button>
              <button
                data-testid="show-invite"
                onClick={() => setMode("invite")}
              >
                <ActionIcon /> Accept invitation
              </button>
            </nav>
            <p className="auth-status sr-only" role="status" aria-live="polite">
              {status}
            </p>
            {restoreFailed && <button type="button" onClick={() => {
              setRestoreFailed(false);
              setRestoreAttempt((attempt) => attempt + 1);
            }}>Retry workspace load</button>}
            {mode === "bootstrap" && (
              <form className="auth-form bootstrap-form" onSubmit={bootstrap}>
                <span className="auth-badge">One-time setup</span>
                <h2>Set up the first administrator</h2>
                <p>
                  Name the team for the administrator configured by the server
                  operator.
                </p>
                <label>
                  <span>Team name</span>
                  <input
                    data-testid="team-name"
                    value={team}
                    onChange={(e) => setTeam(e.target.value)}
                    required
                  />
                </label>
                <p className="auth-notice">
                  ⓘ This page works once. After the first administrator is
                  created it is permanently disabled. Everyone else joins by
                  invitation — there is no public sign-up.
                </p>
                <button data-testid="bootstrap-submit">
                  Create administrator and team
                </button>
              </form>
            )}
            {mode === "login" && (
              <form className="auth-form login-form" onSubmit={login}>
                <p>Sign in to work on your board together.</p>
                <label className="auth-email-field">
                  <span>Email address</span>
                  <svg
                    className="auth-email-icon"
                    viewBox="0 0 18 18"
                    aria-hidden="true"
                  >
                    <rect x="2.5" y="4" width="13" height="10" rx="2" />
                    <path d="m3.5 5.5 5.5 4 5.5-4" />
                  </svg>
                  <input
                    className="auth-email-input"
                    data-testid="email"
                    type="email"
                    placeholder="name@team.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </label>
                <label>
                  <span>Password</span>
                  <input
                    data-testid="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </label>
                <button data-testid="login-submit">Sign in</button>
              </form>
            )}
            {mode === "invite" && (
              <form
                className="auth-form invitation-flow"
                onSubmit={acceptInvitation}
              >
                <h2>Accept an invitation</h2>
                <output>
                  Review the invitation and matching account before explicitly
                  accepting.
                </output>
                <ol
                  className="invitation-steps"
                  aria-label="Invitation progress"
                >
                  <li aria-current="step">Review invitation</li>
                  <li>Account</li>
                  <li>Join team</li>
                </ol>
                <label>
                  <span>Email</span>
                  <input
                    data-testid="accept-email"
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                  />
                </label>
                <label>
                  <span>Display name</span>
                  <input
                    data-testid="accept-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                  />
                </label>
                <label>
                  <span>Password</span>
                  <input
                    data-testid="accept-password"
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    minLength={12}
                    required
                  />
                </label>
                <button data-testid="accept-submit">
                  Create account and join
                </button>
              </form>
            )}
          </div>
        </section>
      )}
      {mode === "board" && (
        <section
          className={boardShellClass(ownScreenOpen, inviteOpen, Boolean(library))}
          aria-labelledby="board-title"
        >
          <output className="sr-only" aria-live="polite">
            {status}
          </output>
          {library && <a href="/" className="u4-library-return">← Your boards</a>}
          <BoardShellTitle hasLibrary={Boolean(library)} canonical={useCanonicalBoard} title={boardTitle} />
          {!useCanonicalBoard && <p className="sr-only">
            Committed version:{" "}
            <output data-testid="version">{sticky?.version ?? 0}</output>
          </p>}
          {useCanonicalBoard ? <div className="canonical-board-slot" inert={ownScreenOpen}>
            <TeamsBoardTransport boardId={boardId} teamId={teamId} csrf={csrf} cameraKey={cameraKey} boardShell
              inviteOpen={inviteOpen} onOpenObjects={() => setInviteOpen(false)}
              phoneActions={{ signOut: () => { void logout(); },
                invite: role === "administrator" ? (anchor) => {
                  phoneInviteAnchor.current = anchor;
                  setInviteOpen(true);
                } : undefined }} />
          </div> : <>
          <div
            className="board-toolbar floating-palette"
            inert={ownScreenOpen}
            role="toolbar"
            aria-label="Board tools"
          >
            <button
              type="button"
              title="Select notes (V)"
              aria-pressed={tool === "select"}
              onClick={() => setTool("select")}
            >
              <ToolIcon name="select" />
              <span className="tool-label">Select</span>
              <kbd>V</kbd>
            </button>
            <button
              type="button"
              title="Hand or Space pan (H)"
              aria-pressed={tool === "hand"}
              onClick={() => setTool("hand")}
            >
              <ToolIcon name="hand" />
              <span className="tool-label">Hand</span>
              <kbd>H</kbd>
            </button>
            <button
              type="button"
              aria-pressed={tool === "sticky"}
              onClick={() => setTool("sticky")}
            >
              <ToolIcon name="sticky" />
              <span className="tool-label">Sticky</span>
              <kbd>N</kbd>
            </button>
          </div>
          <p className="navigation-help sr-only" id="canvas-navigation-help">
            Wheel and trackpad gestures are detected automatically. Arrow keys
            pan the canvas.
          </p>
          <div
            ref={canvasRef}
            inert={ownScreenOpen}
            className={`canvas tool-${tool}`}
            data-testid="canvas"
            tabIndex={0}
            role="application"
            aria-label="Spatial board"
            aria-describedby="canvas-navigation-help"
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              const movement: Record<string, [number, number]> = {
                ArrowLeft: [40, 0],
                ArrowRight: [-40, 0],
                ArrowUp: [0, 40],
                ArrowDown: [0, -40],
              };
              const delta = movement[event.key];
              if (!delta) return;
              event.preventDefault();
              setPan((current) => {
                const next = sanitizeView(
                  { x: current.x + delta[0], y: current.y + delta[1], zoom },
                  zoom,
                );
                return { x: next.x, y: next.y };
              });
            }}
            onPointerDownCapture={(event) => {
              if (event.pointerType === "touch" && !event.isPrimary) {
                cancelLegacyHold();
                legacyTap.current = undefined;
              }
            }}
            onPointerDown={(event) => {
              const target = event.target as HTMLElement;
              if (event.button !== 0 && event.button !== undefined) {
                // Native secondary-button focus must not open an editor before
                // the contextmenu event (especially on the phone own-screen).
                if (target.closest(".sticky-frame")) event.preventDefault();
                return;
              }
              if (target.closest("button, .conflict-actions")) return;
              suppressClick.current = null;
              setMenuNoteId(null);
              if (tool === "hand" || spaceHeld.current) {
                event.preventDefault();
                hand.current = {
                  clientX: event.clientX,
                  clientY: event.clientY,
                  x: pan.x,
                  y: pan.y,
                };
                event.currentTarget.setPointerCapture?.(event.pointerId);
                return;
              }
              const frame = target.closest<HTMLElement>(".sticky-frame");
              const note = frame
                ? stickies.find((item) => item.id === frame.dataset.noteId)
                : undefined;
              if (!frame || !note) {
                placeSticky(event);
                return;
              }
              setSelectedNoteId(note.id);
              setSticky(note);
              // Once editing, preserve the textarea's native caret and drag
              // selection. An initially unfocused textarea may still become a
              // note drag after the threshold without suppressing click-caret.
              if (
                target instanceof HTMLTextAreaElement &&
                document.activeElement === target
              )
                return;
              drag.current = {
                id: note.id,
                clientX: event.clientX,
                clientY: event.clientY,
                x: note.x,
                y: note.y,
                moved: false,
                pointerId: event.pointerId,
                capture: event.currentTarget,
                focusTarget:
                  target instanceof HTMLTextAreaElement ? target : null,
                position: { x: note.x, y: note.y },
                previousPositionIntent: fieldIntents.current.get(note.id)
                  ?.position,
              };
            }}
            onClickCapture={(event) => {
              const target = event.target as HTMLElement;
              const frame = target.closest<HTMLElement>(".sticky-frame");
              if (
                suppressClick.current &&
                frame?.dataset.noteId === suppressClick.current
              ) {
                event.preventDefault();
                event.stopPropagation();
                suppressClick.current = null;
              }
            }}
            onPointerMove={(event) => {
              const hold = legacyHold.current;
              if (hold && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) >= 4) {
                cancelLegacyHold();
                legacyTap.current = undefined;
              }
              dragMove(event);
            }}
            onPointerUp={(event) => { cancelLegacyHold(); dragEnd(event); }}
            onPointerCancel={(event) => { cancelLegacyHold(); legacyTap.current = undefined; dragEnd(event); }}
          >
            <div
              className="canvas-world"
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              }}
            >
              {legacyRecovery === "current" && sortNotesForKeyboard(stickies).map((note) => (
                <CanvasObjectFrame
                  key={note.id}
                  id={`note-${note.id}`}
                  data-note-id={note.id}
                  aria-label={`Sticky ${note.text.slice(0, 30) || "draft"}`}
                  aria-current={selectedNoteId === note.id ? "true" : undefined}
                  className={`sticky-frame sticky-${note.color}`}
                  x={note.x}
                  y={note.y}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openNoteMenu(
                      note,
                      event.currentTarget,
                      event.target as HTMLElement,
                      {
                        left: event.clientX,
                        top: event.clientY,
                      },
                    );
                  }}
                >
                  <textarea
                    autoFocus={note.version === 0}
                    ref={(element) => {
                      if (element && note.version === 0)
                        window.setTimeout(() => element.focus(), 0);
                    }}
                    aria-label={`Sticky note ${note.text.slice(0, 30)}`}
                    className="spatial-sticky"
                    readOnly={narrowViewport && note.version > 0}
                    aria-describedby={keyboardMoveId === note.id ? "sticky-move-help" : undefined}
                    value={note.text}
                    onPointerDown={(event) => {
                      if (!narrowViewport || event.pointerType !== "touch" || tool !== "select") return;
                      cancelLegacyHold();
                      if (!event.isPrimary) { legacyTap.current = undefined; return; }
                      const target = event.currentTarget;
                      const frame = target.closest<HTMLElement>(".sticky-frame");
                      if (!frame) return;
                      const { clientX: x, clientY: y, pointerId: pointer } = event;
                      legacyHold.current = { pointer, x, y, timer: window.setTimeout(() => {
                        legacyHold.current = undefined;
                        legacyTap.current = undefined;
                        drag.current = null;
                        legacyHoldRelease.current = pointer;
                        suppressClick.current = note.id;
                        openNoteMenu(note, frame, target, { left: x, top: y });
                      }, 500) };
                    }}
                    onPointerUp={(event) => {
                      if (!narrowViewport || event.pointerType !== "touch" || legacyHold.current?.pointer !== event.pointerId) return;
                      cancelLegacyHold();
                      const { clientX: x, clientY: y, timeStamp: at } = event;
                      const previous = legacyTap.current;
                      setSelectedNoteId(note.id);
                      legacyTap.current = { id: note.id, x, y, at };
                      if (previous?.id !== note.id || at - previous.at > 300 || Math.hypot(x - previous.x, y - previous.y) > 4) return;
                      legacyTap.current = undefined;
                      flushSync(() => setMobileEditor({ note, draft: note.text }));
                      mobileDraftInput.current?.focus({ preventScroll: true });
                    }}
                    onClick={(event) => {
                      if (tool !== "select" || spaceHeld.current) return;
                      if (narrowViewport) return;
                      // Native pointer focus places the caret at the clicked
                      // character. Keyboard/programmatic clicks still focus.
                      if (document.activeElement !== event.currentTarget)
                        event.currentTarget.focus();
                    }}
                    onFocus={() => {
                      setSelectedNoteId(note.id);
                      setSticky(note);
                      setDraft(note.text);
                    }}
                    onChange={(event) => {
                      const text = event.target.value;
                      dirty.current = true;
                      dirtyNotes.current.add(note.id);
                      fieldIntents.current.set(note.id, {
                        ...fieldIntents.current.get(note.id),
                        text,
                      });
                      if (leasedLegacyBoard.current === boardId && note.version > 0 && !desktopDraftVersions.current.has(note.id))
                        desktopDraftVersions.current.set(note.id, note.version);
                      latestDrafts.current.set(note.id, text);
                      updateNote(note.id, { text });
                      setDraft(text);
                      window.clearTimeout(autosaves.current.get(note.id));
                      if (text.trim())
                        autosaves.current.set(
                          note.id,
                          window.setTimeout(
                            () =>
                              enqueueSpatial(
                                { ...note, text },
                                note.version === 0,
                              ),
                            500,
                          ),
                        );
                    }}
                    onBlur={(event) => {
                      if (narrowViewport) return;
                      window.clearTimeout(autosaves.current.get(note.id));
                      autosaves.current.delete(note.id);
                      const changed = {
                        ...note,
                        text: event.currentTarget.value,
                      };
                      if (
                        dirtyNotes.current.has(note.id) &&
                        changed.text.trim()
                      )
                        enqueueSpatial(changed, note.version === 0);
                    }}
                    onKeyDown={(event) => {
                      if (keyboardMoveId === note.id) { handleKeyboardMoveKey(note, event); return; }
                      if (
                        event.key === "ContextMenu" ||
                        (event.key === "F10" && event.shiftKey)
                      ) {
                        event.preventDefault();
                        openNoteMenu(
                          note,
                          event.currentTarget.closest<HTMLElement>(
                            ".sticky-frame",
                          )!,
                          event.currentTarget,
                        );
                      }
                      if (event.key === "Escape") {
                        event.currentTarget.blur();
                      }
                    }}
                  />
                  {note.version === 0 && (
                    <button
                      type="button"
                      className="discard-draft"
                      data-sticky-id={note.id}
                      onClick={discardDraft}
                    >
                      <ActionIcon /> {submittedSpatial.current.has(queueId(note.id)) ? "Resolve pending save" : "Discard draft"}
                    </button>
                  )}
                  {canonicalConflicts.current.has(note.id) && (
                    <div className="conflict-actions">
                      <button
                        type="button"
                        data-sticky-id={note.id}
                        onClick={reconcileDraft}
                      >
                        <ActionIcon /> Reconcile
                      </button>
                      <button
                        type="button"
                        data-sticky-id={note.id}
                        onClick={retryDraft}
                      >
                        <ActionIcon /> Retry local draft
                      </button>
                      <button
                        type="button"
                        data-sticky-id={note.id}
                        onClick={discardConflictedDraft}
                      >
                        <ActionIcon /> Discard draft
                      </button>
                    </div>
                  )}
                </CanvasObjectFrame>
              ))}
            </div>
          </div>
          <p className="sr-only" id="sticky-move-help">
            Move mode: arrow keys move ten units; Shift plus arrow moves one.
            Escape exits. Plain press and move anywhere on a note drags; click
            edits. Use Shift-drag or keyboard selection to select text while
            editing.
          </p>
          {legacyRecovery === "current" && menuNoteId &&
            !ownScreenOpen &&
            (() => {
              const note = stickies.find((item) => item.id === menuNoteId);
              if (!note) return null;
              return (
                <StickyMenu
                  anchor={menuAnchor}
                  right={
                    canvasRef.current?.getBoundingClientRect().right ||
                    innerWidth
                  }
                  color={note.color}
                  onClose={closeNoteMenu}
                  onEdit={() => {
                    if (narrowViewport) {
                      flushSync(() => {
                        closeNoteMenu(false);
                        setMobileEditor({ note, draft: note.text });
                      });
                      mobileDraftInput.current?.focus({ preventScroll: true });
                    } else {
                      closeNoteMenu(false);
                      document.getElementById(`note-${note.id}`)?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
                    }
                  }}
                  onMove={() => {
                    beginKeyboardMove(note);
                  }}
                  onColor={(color) => {
                    const changed = { ...note, color };
                    updateNote(note.id, changed);
                    if (note.version > 0)
                      enqueueSpatial(changed, false, "color");
                    closeNoteMenu(true);
                  }}
                />
              );
            })()}
          {(legacyRecovery !== "current" || recoveredLegacyDrafts.length > 0 ||
            (orderedLegacyBoard.current === boardId && submittedSpatial.current.size > 0)) &&
            <aside className="legacy-recovery-controls" aria-label="Legacy board recovery" inert={ownScreenOpen}>
              {orderedLegacyBoard.current === boardId && legacyRecovery === "current" && submittedSpatial.current.size > 0 &&
                <section aria-label="Pending legacy saves">
                  <p><output>Some save outcomes are unresolved.</output></p>
                  <button type="button" onClick={() => refreshLegacyCut.current?.()}>Check pending saves</button>
                  {[...submittedSpatial.current].filter(([key]) => observedLegacyAbsence.current.has(key)).map(([key, pending]) =>
                    <button type="button" key={key} onClick={() => {
                      if (!observedLegacyAbsence.current.has(key)) return;
                      void enqueueSpatial(pending.note, pending.creating, pending.kind, false, pending.mobileBaseline, true);
                    }}>Retry original {pending.kind} save</button>)}
                </section>}
              {legacyRecovery !== "current" && <p><output>Editing paused until this legacy board can be safely reopened. Unsaved drafts and pending saves are retained in this page.</output></p>}
              {legacyRecovery === "unconfirmed" && [...latestDrafts.current].filter(([id]) => id !== mobileEditor?.note.id)
                .map(([id, text]) => <section key={id}>
                  <label>Private sticky draft<textarea value={text} readOnly /></label>
                  <button type="button" disabled={submittedSpatial.current.has(queueId(id))} onClick={() => {
                    if (submittedSpatial.current.has(queueId(id))) return;
                    discardPrivateLegacyDraft(id);
                  }}>Discard private draft</button>
                </section>)}
              {recoveredLegacyDrafts.filter(({ kind }) =>
                kind === "ordered" ? legacyRecovery === "current" : legacyRecovery !== "disconnected")
                .map(({ id, noteId, text, kind }) => {
                  const ordered = kind === "ordered";
                  const pending = () => ordered && submittedSpatial.current.has(queueId(noteId));
                  return <section key={id} aria-label={ordered ? "Recovered private sticky draft" : "Removed sticky draft"}>
                    <label>{ordered ? "Private draft" : null}
                      <textarea aria-label={ordered ? "Private draft" : "Removed sticky draft"} value={text} readOnly />
                    </label>
                    <button type="button" onClick={(event) => {
                      const input = event.currentTarget.closest("section")?.querySelector("textarea");
                      input?.focus();
                      input?.select();
                      void navigator.clipboard?.writeText(text).catch(() => undefined);
                    }}>{ordered ? "Copy private draft" : "Copy removed draft"}</button>
                    <button type="button" disabled={pending()} onClick={() => {
                      if (!pending()) discardRecoveredLegacyDraft(id);
                    }}>{ordered ? "Discard private draft" : "Discard removed draft"}</button>
                  </section>;
                })}
            </aside>}
          {legacyRecovery !== "disconnected" && mobileEditor && (
            <dialog
              open
              className={`mobile-sticky-editor sticky-${mobileEditor.note.color}`}
              aria-label="Mobile sticky editor"
              aria-modal="true"
              onKeyDown={trapOwnScreenFocus}
            >
              <textarea
                autoFocus
                aria-label="Edit sticky note"
                ref={mobileDraftInput}
                value={mobileEditor.draft}
                readOnly={Boolean(legacyRecovery !== "current" || mobileEditor.pending || mobileEditor.removed)}
                onChange={(event) =>
                  setMobileEditor((current) =>
                    current && legacyCut.current === "current" && !current.pending && !current.removed
                      ? { ...current, draft: event.target.value }
                      : current,
                  )
                }
              />
              {mobileEditor.error && (
                <p className="mobile-editor-error" role="alert">
                  {mobileEditor.error}
                </p>
              )}
              <div className="mobile-sticky-actions">
                {orderedLegacyBoard.current === boardId && legacyRecovery === "current" &&
                  submittedSpatial.current.has(queueId(mobileEditor.note.id)) &&
                  <button type="button" onClick={() => refreshLegacyCut.current?.()}>Check original save</button>}
                {orderedLegacyBoard.current === boardId && legacyRecovery === "current" &&
                  observedLegacyAbsence.current.has(queueId(mobileEditor.note.id)) &&
                  <button type="button" onClick={() => {
                    const pending = submittedSpatial.current.get(queueId(mobileEditor.note.id));
                    if (pending) void enqueueSpatial(pending.note, pending.creating, pending.kind,
                      false, pending.mobileBaseline, true);
                  }}>Retry original save</button>}
                {(legacyRecovery === "unconfirmed" || mobileEditor.removed) && <button type="button" onClick={() => {
                  const element = mobileDraftInput.current;
                  element?.focus();
                  element?.select();
                  void navigator.clipboard?.writeText(mobileEditor.draft).catch(() => undefined);
                }}>Copy removed draft</button>}
                <button
                  className="mobile-discard discard-mobile-draft"
                  type="button"
                  aria-label="Discard mobile draft"
                  disabled={mobileEditor.pending || submittedSpatial.current.has(queueId(mobileEditor.note.id))}
                  onClick={() => {
                    if (mobileEditor.note.version === 0)
                      setStickies((current) =>
                        current.filter(
                          (note) => note.id !== mobileEditor.note.id,
                        ),
                      );
                    if (mobileEditor.error === "version_conflict")
                      canonicalConflicts.current.delete(mobileEditor.note.id);
                    setMobileEditor(null);
                  }}
                >
                  <span aria-hidden="true">×</span>
                </button>
                <button
                  className="mobile-commit commit-mobile-draft"
                  type="button"
                  aria-label="Commit mobile draft"
                  disabled={legacyRecovery !== "current" || mobileEditor.pending || mobileEditor.removed}
                  onClick={() => {
                    if (mobileEditor.removed) return;
                    const latest = stickies.find((note) => note.id === mobileEditor.note.id);
                    const leased = leasedLegacyBoard.current === boardId && mobileEditor.note.version > 0;
                    const pending = submittedSpatial.current.has(queueId(mobileEditor.note.id));
                    if (leased && !pending && latest?.version !== mobileEditor.note.version) {
                      setMobileEditor((current) => current ? { ...current, removed: true,
                        error: "This sticky changed. You can copy or discard your draft." } : current);
                      return;
                    }
                    const baseline = leased ? mobileEditor.note : latest ?? mobileEditor.note;
                    const changed = { ...baseline, text: mobileEditor.draft };
                    setMobileEditor((current) =>
                      current
                        ? {
                            note: current.note,
                            draft: current.draft,
                            pending: true,
                          }
                        : current,
                    );
                    const originatingScope = spatialScope.current;
                    void enqueueSpatial(
                      changed,
                      changed.version === 0,
                      changed.version === 0 ? "create" : "text",
                      false,
                      baseline.text,
                    ).then((saved) => {
                      if (spatialScope.current !== originatingScope) return;
                      const error = lastSaveErrors.current.get(changed.id);
                      if (saved && !canonicalConflicts.current.has(changed.id))
                        setMobileEditor((current) => current?.note.id === changed.id && current.pending ? null : current);
                      else
                        setMobileEditor((current) => {
                          if (current?.note.id !== changed.id || !current.pending) return current;
                          if (current.removed) return current;
                          return {
                            ...current,
                            pending: false,
                            error: error ?? (canonicalConflicts.current.has(changed.id) ? "version_conflict" : "save_failed"),
                            note: {
                              ...current.note,
                              version: leased ? current.note.version : canonicalConflicts.current.get(changed.id)?.version ?? current.note.version,
                            },
                          };
                        });
                    });
                  }}
                >
                  <span aria-hidden="true">✓</span>
                </button>
              </div>
            </dialog>
          )}
          <fieldset
            className="zoom-controls canvas-navigation"
            inert={ownScreenOpen}
            aria-label="Canvas navigation"
          >
            <output className="zoom-readout" aria-label="Zoom level">{Math.round(zoom * 100)}%</output>
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoom((value) => Math.max(0.1, value - 0.1))}
            >
              <ToolIcon name="zoom-out" />
            </button>
            <button
              type="button"
              aria-label="Fit to content"
              onClick={() => {
                if (!stickies.length) {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                  return;
                }
                const minX = Math.min(...stickies.map((note) => note.x));
                const maxX = Math.max(...stickies.map((note) => note.x + 200));
                const minY = Math.min(...stickies.map((note) => note.y));
                const maxY = Math.max(...stickies.map((note) => note.y + 200));
                const next = Math.min(
                  2,
                  Math.max(
                    0.1,
                    Math.min(
                      ((canvasRef.current?.clientWidth ?? innerWidth) - 160) /
                        (maxX - minX),
                      (innerHeight - 120) / (maxY - minY),
                    ),
                  ),
                );
                setZoom(next);
                setPan({ x: 80 - minX * next, y: 60 - minY * next });
              }}
            >
              <ToolIcon name="fit" /><span>Fit</span>
            </button>
            <button type="button" aria-label="Zoom in" onClick={() => setZoom((value) => Math.min(4, value + 0.1))}>
              <ToolIcon name="zoom-in" />
            </button>

          </fieldset>
          {leasedLegacyBoard.current !== boardId && <form
            className="legacy-sticky-form"
            inert={ownScreenOpen}
            onSubmit={save}
          >
            <label htmlFor="sticky">Sticky text</label>
            <textarea
              id="sticky"
              data-testid="sticky-text"
              ref={input}
              value={draft}
              onChange={(e) => {
                dirty.current = true;
                setDraft(e.target.value);
              }}
              maxLength={2000}
            />
            <button data-testid="save-sticky">
              <ActionIcon />
              {sticky ? "Update sticky" : "Create first sticky"}
            </button>
          </form>}
          </>}
          {role === "administrator" && (
            <>
              <button
                ref={inviteButton}
                inert={ownScreenOpen}
                type="button"
                className="invite-toggle"
                aria-label="Invite a member"
                title="Invite a member"
                aria-expanded={inviteOpen}
                aria-controls="invite-panel"
                onClick={() => { phoneInviteAnchor.current = null; setInviteOpen((open) => !open); }}
              >
                <ToolIcon name="invite" /> Invite
              </button>
              {inviteOpen && (
                <dialog
                  id="invite-panel"
                  className={shortViewport ? "is-short-viewport" : undefined}
                  open
                  aria-modal={narrowViewport}
                  aria-labelledby="invite-panel-title"
                  onKeyDown={trapOwnScreenFocus}
                >
                  <form
                    className="invitation-composer-form"
                    aria-label="Add invitation recipient"
                    onSubmit={invite}
                  >
                    <header className="composer-header">
                      <button
                        type="button"
                        className="composer-back composer-secondary"
                        aria-label="Back to board"
                        onClick={() => {
                          setInviteOpen(false);
                          requestAnimationFrame(() =>
                            (phoneInviteAnchor.current ?? inviteButton.current)?.focus(),
                          );
                        }}
                      >
                        <span aria-hidden="true">←</span>
                      </button>
                      <h3 id="invite-panel-title">Invite to Team board</h3>
                    </header>
                    <div className="composer-scroll">
                      <p>Add recipients, then send eligible invitations.</p>
                      <div className="composer-controls">
                        <label>
                          <span>Email</span>
                          <input
                            data-testid="invite-email"
                            type="email"
                            placeholder="name@example.com"
                            value={inviteEmail}
                            onChange={(event) =>
                              setInviteEmail(event.target.value)
                            }
                            onKeyDown={(event) => {
                              if (event.key !== "Enter") return;
                              if (
                                !invitationAddIntent({
                                  key: event.key,
                                  field: "email",
                                  composing: event.nativeEvent.isComposing,
                                })
                              ) {
                                event.preventDefault();
                                return;
                              }
                              event.preventDefault();
                              event.currentTarget.form?.requestSubmit();
                            }}
                            required
                          />
                        </label>
                        <label>
                          <span>Role</span>
                          <select
                            data-testid="invite-role"
                            value={inviteRole}
                            onChange={(event) =>
                              setInviteRole(
                                event.target.value as
                                  | "member"
                                  | "administrator",
                              )
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter") event.preventDefault();
                            }}
                          >
                            <option value="member">Member</option>
                            <option value="administrator">Administrator</option>
                          </select>
                        </label>
                        <button
                          className="composer-add composer-secondary"
                          data-testid="invite-submit"
                        >
                          Add
                        </button>
                      </div>
                      <p className="composer-count">
                        Recipients · {composerInvitations.length}
                      </p>
                      <div className="composer-recipients">
                        {composerInvitations.map((row) => (
                          <article className="composer-recipient" key={row.id}>
                            <span>{row.email}</span>
                            <strong>{invitationLabel(row.role)}</strong>
                            <input
                              className="composer-url"
                              readOnly
                              aria-label={`Invitation link for ${row.email}`}
                              data-sensitive="invitation-url"
                              value={row.url}
                            />
                            <button
                              type="button"
                              className="composer-secondary"
                              onClick={() =>
                                void navigator.clipboard.writeText(row.url)
                              }
                            >
                              Copy
                            </button>
                            <small>
                              {invitationDeliveryLabel(row)} ·{" "}
                              {invitationLabel(row.lifecycle)}
                            </small>
                          </article>
                        ))}
                      </div>
                    </div>
                    <footer className="composer-footer">
                      <p className="composer-transport-hint">
                        {invitationTransportHint(deliveryTransport)}
                      </p>
                      <button
                        type="button"
                        className="composer-send"
                        disabled={
                          composerSending ||
                          !deliveryAvailable ||
                          composerInvitationIds.length === 0
                        }
                        onClick={() => void sendComposerInvitations()}
                      >
                        {invitationSendLabel(composerSending)}
                      </button>
                      <p className="composer-enter-hint">
                        Enter in Email adds a recipient; it never sends.
                      </p>
                      <button
                        type="button"
                        className="composer-management-access composer-secondary"
                        onClick={() => {
                          setInviteOpen(false);
                          setManagementOpen(true);
                        }}
                      >
                        Manage members and invitations
                      </button>
                    </footer>
                  </form>
                </dialog>
              )}
              <section
                className={`team-management${managementOpen ? " is-open" : ""}`}
                aria-label="Team management"
                inert={ownScreenOpen}
              >
                <header>
                  <div>
                    <span>← Your boards</span>
                    <h2>Team members and invitations</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => setManagementOpen(false)}
                  >
                    Close
                  </button>
                </header>
                <TeamAccessPanel
                  members={members}
                  {...(library && role === "administrator" ? { removal: {
                    teamName: library.teams.find(team => team.teamId === teamId)?.name ?? "This team",
                    revoke: async id => {
                      const response = await request(`/api/teams/${teamId}/members/${id}`, {
                        method: "DELETE", headers: { "x-csrf-token": csrf }, body: "{}",
                      });
                      if (response.status === 409 && (await response.json()).code === "last_administrator") return "last_administrator";
                      if (response.status === 401) denyBoard();
                      if (!response.ok) throw new Error("membership_removal_unconfirmed");
                      return "removed";
                    },
                    refresh: async () => {
                      const generation = entryGeneration.current;
                      const response = await request(`/api/session?team=${teamId}`);
                      if (generation !== entryGeneration.current) return;
                      if (response.status === 401) { denyBoard(); return; }
                      if (response.status === 404) { location.assign("/"); return; }
                      if (!response.ok) throw new Error("roster_unavailable");
                      const fresh = await response.json();
                      if (generation !== entryGeneration.current || fresh.teamId !== teamId) return;
                      setMembers(fresh.members ?? []);
                      setRole(fresh.role ?? "");
                      setInvitations((fresh.invitations ?? []).map(invitationRow));
                    },
                  } } : {})}
                  invitations={invitations}
                  deliveryAvailable={deliveryAvailable}
                  deliveryTransport={deliveryTransport}
                  deliveryUnavailableReason="Local invitation delivery is unavailable"
                  onCopy={(url) => void navigator.clipboard.writeText(url)}
                  onSend={sendInvitation}
                  onRevoke={async (id) => {
                    const response = await request(
                      `/api/invitations/${id}/revoke`,
                      {
                        method: "POST",
                        headers: {
                          "x-csrf-token": csrf,
                          origin: location.origin,
                        },
                        body: "{}",
                      },
                    );
                    if (!response.ok) {
                      const body = await response.json();
                      throw new Error(body.code ?? "Revoke request failed");
                    }
                    setInvitations((rows) =>
                      rows.filter((row) => row.id !== id),
                    );
                  }}
                />
              </section>
            </>
          )}
          <button data-testid="logout" inert={ownScreenOpen} onClick={logout}>
            <ToolIcon name="sign-out" /> Sign out
          </button>
        </section>
      )}
    </main>
  );
}
export const appRoot = createRoot(document.getElementById("root")!);
appRoot.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
