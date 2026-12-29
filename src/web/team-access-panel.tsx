import React, { useEffect, useRef, useState } from "react";

export type MemberRow = {
  id: string;
  email: string;
  role: "member" | "administrator";
};
export type InvitationRow = MemberRow & {
  lifecycle: "pending" | "accepted" | "revoked" | "expired";
  currentAttempt?: { id: string; generation: number } | null;
  delivery: "not_requested" | "queued" | "sent" | "failed" | "uncertain";
  transport?: "local_capture" | "smtp" | null;
  url: string;
};

type Removal = { teamName: string; revoke: (id: string) => Promise<"removed" | "last_administrator">; refresh: () => Promise<void> };
type RemovalStatus = "ready" | "last_administrator" | "unsure";

function removalCopy(status: RemovalStatus, email: string, teamName: string) {
  if (status === "ready") return { heading: `Revoke access for ${email}?`, message: `${email} will lose access to ${teamName}.` };
  if (status === "last_administrator") return { heading: "Access wasn’t changed", message: `${teamName} needs at least one administrator.` };
  return { heading: "Access change unconfirmed", message: "Refresh members before trying another action." };
}

function MemberAccessRows({ members, removal }: { members: MemberRow[]; removal: Removal | undefined }) {
  const [target, setTarget] = useState<MemberRow>();
  const [status, setStatus] = useState<RemovalStatus>("ready");
  const [pending, setPending] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const busy = useRef(false);
  useEffect(() => {
    const node = dialog.current;
    if (!target || !node) return;
    if (typeof node.showModal === "function") node.showModal(); else node.setAttribute("open", "");
    node.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { if (node.open && typeof node.close === "function") node.close(); };
  }, [target]);
  const soleAdmin = members.filter(member => member.role === "administrator").length === 1;
  function dismiss() {
    if (busy.current) return;
    setTarget(undefined);
    requestAnimationFrame(() => anchor.current?.focus());
  }
  async function perform(refresh: boolean) {
    if (!removal || busy.current || !target) return;
    busy.current = true; setPending(true);
    let done = false;
    try {
      if (refresh || await removal.revoke(target.id) === "removed") {
        await removal.refresh();
        setBlocked(false); done = true;
      } else { setBlocked(true); setStatus("last_administrator"); }
    } catch { setBlocked(true); setStatus("unsure"); }
    finally { busy.current = false; setPending(false); if (done) dismiss(); }
  }
  const copy = removal && target ? removalCopy(status, target.email, removal.teamName) : undefined;
  const actionLabel = status === "ready" ? "Revoke" : "Refresh members";
  return <div className="access-list">
    <h3>Members</h3>
    {members.map(member => <article className="access-row" key={member.id}>
      <span>{member.email}</span>
      <strong>{removal && soleAdmin && member.role === "administrator" ? "Only administrator" : member.role}</strong>
      {removal && !blocked && !(soleAdmin && member.role === "administrator") && <button type="button"
        aria-label={`Revoke access for ${member.email}`} onClick={event => {
          anchor.current = event.currentTarget; setTarget(member); setStatus("ready");
        }}>Revoke…</button>}
    </article>)}
    {removal && blocked && !target && <button type="button" onClick={async () => {
      try { await removal.refresh(); setBlocked(false); } catch { /* Refresh remains available. */ }
    }}>Refresh members</button>}
    {copy && <dialog ref={dialog} className="library-confirm" aria-modal="true" aria-labelledby="member-revoke-title"
      onCancel={event => { event.preventDefault(); dismiss(); }}>
      <h3 id="member-revoke-title">{copy.heading}</h3>
      <p role={status === "ready" ? undefined : "alert"}>{copy.message}</p>
      <div className="library-actions">
        <button type="button" disabled={pending} onClick={dismiss}>{status === "ready" ? "Cancel" : "Close"}</button>
        <button type="button" disabled={pending} onClick={() => { void perform(status !== "ready"); }}>
          {pending ? "Checking…" : actionLabel}
        </button>
      </div>
    </dialog>}
  </div>;
}

export function invitationDeliveryLabel(
  invitation: Pick<InvitationRow, "delivery" | "transport">,
): string {
  if (invitation.delivery !== "sent")
    return invitation.delivery === "not_requested"
      ? "Unsent"
      : invitation.delivery;
  if (invitation.transport === "smtp")
    return "SMTP accepted (not inbox confirmed)";
  if (invitation.transport === "local_capture")
    return "Captured locally (not emailed)";
  return "Transport accepted (historical transport unknown)";
}

export function TeamAccessPanel(
  props: Readonly<{
    members: MemberRow[];
    invitations: InvitationRow[];
    deliveryAvailable?: boolean;
    deliveryTransport?: "local_capture" | "smtp";
    deliveryUnavailableReason?: string;
    onCopy(url: string): void;
    onSend(id: string, confirmAttempt?: NonNullable<InvitationRow["currentAttempt"]>): void | Promise<void>;
    onRevoke(id: string): void | Promise<void>;
    removal?: Removal;
  }>,
) {
  const [pending, setPending] = useState<Record<string, "send" | "revoke">>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const run = async (
    id: string,
    action: "send" | "revoke",
    operation: () => void | Promise<void>,
  ) => {
    if (pending[id]) return;
    setPending((current) => ({ ...current, [id]: action }));
    setErrors((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    try {
      await operation();
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [id]: error instanceof Error ? error.message : "Request failed",
      }));
    } finally {
      setPending((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };
  return (
    <section className="team-access-panel" aria-label="Members and invitations">
      <MemberAccessRows members={props.members} removal={props.removal} />
      <div className="access-list">
        <h3>Invitations</h3>
        <p>
          {props.deliveryTransport === "smtp"
            ? "SMTP delivery enabled; acceptance does not confirm inbox delivery."
            : "Local capture only; invitations are not emailed."}
        </p>
        {props.invitations.map((invitation) => {
          const pendingAction = pending[invitation.id];
          let sendLabel: "Send" | "Retry" | "Resend" | null = null;
          if (invitation.url && invitation.delivery === "not_requested")
            sendLabel = "Send";
          else if (invitation.url && invitation.delivery === "failed")
            sendLabel = "Retry";
          else if (invitation.url && invitation.delivery === "uncertain")
            sendLabel = "Resend";
          return (
            <article className="access-row invitation-row" key={invitation.id}>
              <span>{invitation.email}</span>
              <strong>{invitation.role}</strong>
              <span aria-label={`Delivery ${invitation.delivery}`}>
                {invitationDeliveryLabel(invitation)}
              </span>
              {invitation.url ? (
                <input
                  aria-label={`Invitation link for ${invitation.email}`}
                  readOnly
                  value={invitation.url}
                />
              ) : (
                <span>Link unavailable for this earlier invitation</span>
              )}
              <div className="row-actions">
                {invitation.url && (
                  <button
                    type="button"
                    onClick={() => props.onCopy(invitation.url)}
                    aria-label={`Copy link for ${invitation.email}`}
                  >
                    Copy link
                  </button>
                )}
                {sendLabel && (
                  <button
                    type="button"
                    disabled={
                      Boolean(pendingAction) ||
                      props.deliveryAvailable === false ||
                      (invitation.delivery === "uncertain" && !invitation.currentAttempt)
                    }
                    aria-label={`${pendingAction === "send" ? "Sending" : sendLabel} ${invitation.email}`}
                    onClick={() => {
                      if (
                        invitation.delivery !== "uncertain" ||
                        window.confirm(
                          "The prior delivery outcome is uncertain. Send again?",
                        )
                      )
                        void run(invitation.id, "send", () =>
                          props.onSend(
                            invitation.id,
                            invitation.delivery === "uncertain" ? invitation.currentAttempt ?? undefined : undefined,
                          ),
                        );
                    }}
                  >
                    {pendingAction === "send" ? "Sending…" : sendLabel}
                  </button>
                )}
                {sendLabel &&
                  props.deliveryAvailable === false &&
                  props.deliveryUnavailableReason && (
                    <span className="delivery-unavailable">
                      {props.deliveryUnavailableReason}
                    </span>
                  )}
                {invitation.lifecycle === "pending" && (
                  <button
                    type="button"
                    disabled={Boolean(pendingAction)}
                    onClick={() =>
                      void run(invitation.id, "revoke", () =>
                        props.onRevoke(invitation.id),
                      )
                    }
                    aria-label={`${pendingAction === "revoke" ? "Revoking" : "Revoke"} ${invitation.email}`}
                  >
                    {pendingAction === "revoke" ? "Revoking…" : "Revoke"}
                  </button>
                )}
              </div>
              {errors[invitation.id] && (
                <p role="alert">{errors[invitation.id]}</p>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
