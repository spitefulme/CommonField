type Scope = Readonly<{ actorId: string; tabId: string; boardId: string }>;
type Head = Readonly<{ head: string; revision: bigint }>;
type ObjectStatus = "live" | "deleted";

type LifecycleChange = Readonly<{
  id: string;
  incarnation: string;
  before: ObjectStatus;
  after: ObjectStatus;
  endpoints: readonly string[];
}>;

export type HistoryAction = Scope & Readonly<{
  expiresAt: number;
  fields: readonly Readonly<{
    key: string; beforeHead: string; afterHead: string; before: unknown; after: unknown;
  }>[];
  dependencies: readonly Readonly<{ key: string; head: string }>[];
  lifecycle: readonly LifecycleChange[];
}>;

export type UndoSnapshot = Scope & Readonly<{
  now: number;
  heads: ReadonlyMap<string, Head>;
  objects: ReadonlyMap<string, Readonly<{
    incarnation: string; status: ObjectStatus; dependents: readonly string[];
  }>>;
}>;

type LifecycleWrite = {
  id: string;
  incarnation: string;
  expectedStatus: ObjectStatus;
  status: ObjectStatus;
  endpoints: readonly string[];
};
type FieldWrite = Head & { key: string; expectedHead: string; expectedRevision: bigint; value: unknown };
type DependencyGuard = Pick<FieldWrite, "key" | "expectedHead" | "expectedRevision">;
type UndoPlan = { status: "ready"; fields: FieldWrite[]; dependencies: DependencyGuard[]; lifecycle: LifecycleWrite[] } |
  { status: "conflict" | "denied" | "expired" | "invalid" };

const lastRevision = 9_223_372_036_854_775_807n;

function planFields(action: HistoryAction, snapshot: UndoSnapshot, backward: boolean): Map<string, FieldWrite> | { status: "invalid" | "conflict" } {
  const fields = new Map<string, FieldWrite>();
  for (const field of action.fields) {
    if (!field.key || !field.beforeHead || !field.afterHead || field.beforeHead === field.afterHead || fields.has(field.key))
      return { status: "invalid" };
    const current = snapshot.heads.get(field.key);
    const expectedHead = backward ? field.afterHead : field.beforeHead;
    if (current?.head !== expectedHead || current.revision < 1n || current.revision >= lastRevision)
      return { status: "conflict" };
    fields.set(field.key, {
      key: field.key, expectedHead, expectedRevision: current.revision,
      head: backward ? field.beforeHead : field.afterHead,
      revision: current.revision + 1n,
      value: backward ? field.before : field.after,
    });
  }
  return fields;
}

function planDependencies(action: HistoryAction, snapshot: UndoSnapshot, fields: ReadonlyMap<string, FieldWrite>): Map<string, DependencyGuard> | { status: "invalid" | "conflict" } {
  const dependencies = new Map<string, DependencyGuard>();
  for (const dependency of action.dependencies) {
    if (!dependency.key || !dependency.head || dependencies.has(dependency.key) || fields.has(dependency.key))
      return { status: "invalid" };
    const current = snapshot.heads.get(dependency.key);
    if (current?.head !== dependency.head || current.revision < 1n || current.revision > lastRevision)
      return { status: "conflict" };
    dependencies.set(dependency.key, { key: dependency.key, expectedHead: current.head, expectedRevision: current.revision });
  }
  return dependencies;
}

function planChanges(action: HistoryAction, snapshot: UndoSnapshot, backward: boolean): Map<string, LifecycleWrite> | { status: "invalid" | "conflict" } {
  const changes = new Map<string, LifecycleWrite>();
  for (const change of action.lifecycle) {
    const { id, incarnation, endpoints } = change;
    if (!id || !incarnation || changes.has(id) || change.before === change.after ||
        endpoints.length > 2 || endpoints.includes(id) || new Set(endpoints).size !== endpoints.length)
      return { status: "invalid" };
    const current = snapshot.objects.get(id);
    const expectedStatus = backward ? change.after : change.before;
    if (current?.incarnation !== incarnation || current.status !== expectedStatus)
      return { status: "conflict" };
    changes.set(id, {
      id, incarnation, expectedStatus, status: backward ? change.before : change.after,
      endpoints: [...endpoints],
    });
  }
  return changes;
}

function validateLifecycleChange(change: LifecycleWrite, changes: ReadonlyMap<string, LifecycleWrite>, snapshot: UndoSnapshot): { status: "conflict" } | null {
    if (change.status === "live") {
      for (const id of change.endpoints) {
        const planned = changes.get(id);
        if (planned?.endpoints.length || (planned?.status ?? snapshot.objects.get(id)?.status) !== "live")
          return { status: "conflict" };
      }
    } else {
      const current = snapshot.objects.get(change.id)!;
      for (const id of current.dependents)
        if (changes.get(id)?.status !== "deleted") return { status: "conflict" };
    }
  return null;
}

function validateLifecycle(changes: ReadonlyMap<string, LifecycleWrite>, snapshot: UndoSnapshot): { status: "conflict" } | null {
  for (const change of changes.values()) {
    const conflict = validateLifecycleChange(change, changes, snapshot);
    if (conflict) return conflict;
  }
  return null;
}

function phase(change: LifecycleWrite) {
  if (change.status === "live") return change.endpoints.length ? 3 : 2;
  return change.endpoints.length ? 0 : 1;
}

// Build an all-or-nothing plan from a trusted snapshot. Its executor must
// compare these preconditions in the ordered authority transaction.
export function planUndo(action: HistoryAction | null, snapshot: UndoSnapshot, direction: "undo" | "redo"): UndoPlan {
  if (!action) return { status: "expired" };
  if (action.actorId !== snapshot.actorId || action.tabId !== snapshot.tabId || action.boardId !== snapshot.boardId)
    return { status: "denied" };
  if (!Number.isFinite(snapshot.now) || !Number.isFinite(action.expiresAt))
    return { status: "invalid" };
  if (snapshot.now >= action.expiresAt) return { status: "expired" };
  if (action.fields.length === 0 && action.lifecycle.length === 0) return { status: "invalid" };

  const backward = direction === "undo";
  const fields = planFields(action, snapshot, backward);
  if (!(fields instanceof Map)) return fields;
  const dependencies = planDependencies(action, snapshot, fields);
  if (!(dependencies instanceof Map)) return dependencies;

  const changes = planChanges(action, snapshot, backward);
  if (!(changes instanceof Map)) return changes;

  const lifecycleConflict = validateLifecycle(changes, snapshot);
  if (lifecycleConflict) return lifecycleConflict;
  // On removal, links go first. On restoration, their objects go first.
  return {
    status: "ready",
    fields: [...fields.values()],
    dependencies: [...dependencies.values()],
    lifecycle: [...changes.values()].sort((a, b) => phase(a) - phase(b)),
  };
}
