import type { Pool } from "pg";

export type SocketSessionFailure = "session_invalid" | "database_unavailable";
type Close = (reason: SocketSessionFailure) => void;

// A single read-only poll for registered sessions on the dedicated control
// pool. This is a negative signal only; it never authorizes a delivery.
export function createSocketSessionWatch(pool: Pick<Pool, "query">) {
  const sessions = new Map<string, Set<Close>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending = false;
  let stopped = false;

  function clearIdleTimer() {
    if (!sessions.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  async function poll() {
    if (pending || stopped || !sessions.size) return;
    pending = true;
    // Do not apply results from an old sample to a newly admitted socket.
    const cohort = [...sessions].map(([id, close]) => [id, [...close]] as const);
    let active: Set<string> | undefined;
    try {
      const { rows } = await pool.query<{ id_digest: Buffer }>(`SELECT id_digest FROM public.sessions
        WHERE id_digest=ANY($1::bytea[]) AND revoked_at IS NULL
          AND LEAST(absolute_expires_at,idle_expires_at)>clock_timestamp()`,
      [cohort.map(([id]) => Buffer.from(id, "hex"))]);
      active = new Set(rows.map(row => row.id_digest.toString("hex")));
    } catch {
      // Uncertainty closes the socket without asserting a revocation.
    } finally {
      pending = false;
    }
    if (stopped) return;
    for (const [id, callbacks] of cohort) {
      if (active?.has(id)) continue;
      for (const close of callbacks) if (sessions.get(id)?.has(close))
        close(active ? "session_invalid" : "database_unavailable");
    }
  }

  return {
    watch(digest: Buffer, close: Close) {
      if (stopped) { close("database_unavailable"); return () => {}; }
      const id = digest.toString("hex");
      const peers = sessions.get(id) ?? new Set<Close>();
      sessions.set(id, peers);
      peers.add(close);
      if (!timer) {
        timer = setInterval(() => { void poll(); }, 400);
        timer.unref();
      }
      return () => {
        peers.delete(close);
        if (!peers.size && sessions.get(id) === peers) sessions.delete(id);
        clearIdleTimer();
      };
    },
    close() {
      stopped = true;
      sessions.clear();
      clearIdleTimer();
    },
  };
}
