import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { WriterLoss } from "../../src/writer-authority/postgres-writer-authority.js";
import type { DisposeEvent } from "./unit2-teardown.js";

type Phase = "acquire-begin" | "acquire-end" | "listen-begin" | "listen-end" |
  "ready-begin" | "context-close" | "browser-disconnected";
type Body = {
  body: "not-observed" | "over-limit" | "unsupported" | "invalid" | "projected" | "deadline";
  ready?: boolean;
  code?: "writer_ownership_lost" | "other";
};

export function stickyReadinessObservation(file: string, withinWork: () => boolean) {
  const start = performance.now();
  let count = 0;
  let created = false;
  let buffering = false;
  const deferred: string[] = [];
  let body: Body = { body: "not-observed" };
  function persist(line: string) {
    try {
      const flags = created ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL;
      const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW | flags, 0o600);
      try {
        writeFileSync(fd, line);
        created = true;
      } finally { closeSync(fd); }
    } catch { /* Diagnostics must never replace the HTTP or cleanup verdict. */ }
  }

  function record(event: object) {
    if (count++ >= 64) return;
    const line = JSON.stringify({ ms: Math.round(performance.now() - start), ...event }) + "\n";
    if (Buffer.byteLength(line) > 256) return;
    if (buffering) deferred.push(line);
    else persist(line);
  }

  return {
    beginCleanup() { buffering = true; },
    finishCleanup() {
      buffering = false;
      for (const line of deferred.splice(0)) persist(line);
    },
    phase(event: Phase) { record({ event }); },
    loss(reason: WriterLoss) { record({ event: "writer-loss", reason }); },
    dispose(step: string, state: DisposeEvent) {
      const label = /^[a-z-]{1,48}$/.test(step) &&
        ["primary-playwright-context", "port-reservation", "app", "writer", "pool"].includes(step)
        ? step : "other";
      record({ event: "dispose", step: label, state });
    },
    capture(payload: unknown) {
      // Observe Fastify's serialized reply without reading the Playwright body.
      // No extra fetch/body stream or timer competes with the readiness check.
      try {
        if (!withinWork()) body = { body: "deadline" };
        else if (typeof payload !== "string") body = { body: "unsupported" };
        else if (payload.length > 256 || Buffer.byteLength(payload) > 256) body = { body: "over-limit" };
        else {
          const value: unknown = JSON.parse(payload);
          if (!value || typeof value !== "object") body = { body: "invalid" };
          else body = {
            body: "projected",
            ...("ready" in value && typeof value.ready === "boolean" ? { ready: value.ready } : {}),
            ...("code" in value && typeof value.code === "string"
              ? { code: value.code === "writer_ownership_lost" ? value.code : "other" } : {}),
          };
        }
      } catch { body = { body: "invalid" }; }
    },
    async request<T extends { status(): number }>(read: () => Promise<T>,
      presence: () => { generation: boolean; nonce: boolean }) {
      body = { body: "not-observed" };
      record({ event: "ready-begin" });
      let response: T;
      try { response = await read(); }
      catch (error) {
        record({ event: "ready-request-failed" });
        throw error;
      }
      try { record({ event: "ready-response", status: response.status(), ...body, ...presence() }); }
      catch { record({ event: "ready-observation-failed" }); }
      return response;
    },
  };
}
