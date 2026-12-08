import { z } from "zod";
import {
  decodeTeamsFrame,
  dualProofProfile,
  revision,
  tabGrantSchema,
} from "../collaboration/teams-protocol.js";

const leaseProof = z.object({
  leaseId: z.uuid(),
  token: z.string().min(1).max(128),
  connectionId: z.string().min(1),
  writerEpoch: revision,
});
const leaseGrant = z.object({ objectId: z.uuid(), proof: leaseProof });
type Proof = z.infer<typeof leaseProof>;

export class LegacyLeaseUnavailable extends Error {}
export class LegacyLeaseAuthorityLost extends Error {
  override name = "LegacyLeaseAuthorityLost";
}

export async function withLegacyTextLease(
  boardId: string,
  csrf: string,
  objectId: string,
  scope: AbortSignal,
  send: (
    lease: { tabProof: string; proof: Proof },
    signal: AbortSignal,
  ) => Promise<Response>,
) {
  const url = "/api/teams/v1/boards/" + encodeURIComponent(boardId);
  const headers = { "content-type": "application/json", "x-csrf-token": csrf };
  const post = (part: string, body: unknown, signal: AbortSignal) =>
    fetch(url + part, {
      method: "POST",
      credentials: "same-origin",
      signal,
      ...(body === undefined
        ? { headers: { "x-csrf-token": csrf } }
        : { headers, body: JSON.stringify(body) }),
    });
  const deadline = () => AbortSignal.any([scope, AbortSignal.timeout(4_000)]);
  let socket: WebSocket | undefined;
  let acquired: Proof | undefined;
  let tabProof: string | undefined;
  let dispatched = false;
  let authorityLost = false;
  const observe = (response: Response) => {
    if (response.status === 401) authorityLost = true;
    return response;
  };
  const connection = new AbortController();
  const close = () => {
    connection.abort();
    socket?.close();
  };
  scope.addEventListener("abort", close, { once: true });
  let renewal: ReturnType<typeof setInterval> | undefined;
  let renewing: Promise<void> | undefined;
  let response: Response | undefined;
  let failure: unknown;
  try {
    const reply = observe(await post("/tabs", undefined, deadline()));
    const grant = tabGrantSchema.safeParse(
      reply.ok ? await reply.json() : null,
    );
    if (!grant.success || scope.aborted) throw new LegacyLeaseUnavailable();
    const ws = new WebSocket(
      location.origin.replace(/^http/, "ws") +
        "/ws/teams/v1/boards/" +
        encodeURIComponent(boardId),
      [dualProofProfile, "commonfield-csrf." + csrf],
    );
    socket = ws;
    const ready = await new Promise<{
      commandProof: string;
      connectionId: string;
      writerEpoch: string;
    }>((resolve, reject) => {
      const limit = setTimeout(() => {
        close();
        reject(new LegacyLeaseUnavailable());
      }, 4_000);
      const fail = () => {
        clearTimeout(limit);
        connection.abort();
        reject(new LegacyLeaseUnavailable());
      };
      ws.onclose = ({ code }) => {
        if (code === 4401 || code === 4403 || code === 4404 || code === 1008)
          authorityLost = true;
        fail();
      };
      ws.onerror = fail;
      ws.onopen = () => {
        if (ws.protocol !== dualProofProfile || scope.aborted) return fail();
        ws.send(
          JSON.stringify({ type: "subscribe", tabProof: grant.data.proof }),
        );
      };
      let accepted = false;
      ws.onmessage = ({ data }) => {
        try {
          const frame = decodeTeamsFrame(
            dualProofProfile,
            JSON.parse(String(data)),
          );
          if (frame?.type === "authority.invalidated") authorityLost = true;
          if (accepted) {
            if (
              !frame ||
              frame.type === "authority.invalidated" ||
              frame.type === "resync.required" ||
              frame.type === "subscription.ready"
            )
              fail();
            return;
          }
          if (
            frame?.type !== "subscription.ready" ||
            !("commandProof" in frame) ||
            typeof frame.commandProof !== "string" ||
            frame.commandProof === grant.data.proof
          )
            return fail();
          accepted = true;
          clearTimeout(limit);
          resolve({
            commandProof: frame.commandProof,
            connectionId: frame.connectionId,
            writerEpoch: frame.writerEpoch,
          });
        } catch {
          fail();
        }
      };
    });
    tabProof = ready.commandProof;
    const signal = AbortSignal.any([connection.signal, scope]);
    const lease = observe(
      await post(
        "/leases",
        { action: "acquire", objectId, tabProof },
        AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      ),
    );
    const result = leaseGrant.safeParse(lease.ok ? await lease.json() : null);
    if (
      !result.success ||
      result.data.objectId !== objectId ||
      result.data.proof.connectionId !== ready.connectionId ||
      result.data.proof.writerEpoch !== ready.writerEpoch ||
      signal.aborted
    )
      throw new LegacyLeaseUnavailable();
    const proof = (acquired = result.data.proof);
    renewal = setInterval(() => {
      if (renewing !== undefined || signal.aborted) return;
      renewing = post(
        "/leases",
        { action: "renew", objectId, tabProof, proof },
        AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      )
        .then((response) => {
          if (!observe(response).ok) close();
        })
        .catch(close)
        .finally(() => {
          renewing = undefined;
        });
    }, 10_000);
    dispatched = true;
    response = observe(
      await send(
        { tabProof, proof },
        AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      ),
    );
  } catch (error) {
    failure = dispatched ? error : new LegacyLeaseUnavailable();
  } finally {
    clearInterval(renewal);
    await renewing;
    if (
      acquired &&
      tabProof &&
      !authorityLost &&
      !connection.signal.aborted &&
      !scope.aborted
    )
      await post(
        "/leases",
        { action: "release", objectId, tabProof, proof: acquired },
        deadline(),
      )
        .then(observe)
        .catch(() => null);
    close();
    scope.removeEventListener("abort", close);
  }
  if (authorityLost) throw new LegacyLeaseAuthorityLost();
  if (!response) throw failure;
  return response;
}
