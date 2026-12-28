BEGIN;
ALTER TABLE public.boards
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN restore_until timestamptz,
  ADD COLUMN purged_at timestamptz,
  ADD CONSTRAINT boards_lifecycle_timestamps CHECK (
    (deleted_at IS NULL AND restore_until IS NULL AND purged_at IS NULL)
    OR (deleted_at IS NOT NULL AND restore_until IS NOT NULL AND restore_until >= deleted_at
        AND (purged_at IS NULL OR purged_at >= deleted_at))
  );

CREATE TABLE public.board_lifecycle_receipts (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES public.users,
  team_id uuid NOT NULL REFERENCES public.teams,
  board_id uuid NOT NULL REFERENCES public.boards,
  action text NOT NULL CHECK (action IN ('create','rename','delete','restore')),
  request_digest bytea NOT NULL CHECK (octet_length(request_digest)=32),
  committed_revision bigint NOT NULL CHECK (committed_revision > 0),
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
COMMIT;
