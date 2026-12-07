BEGIN;

CREATE TABLE public.canvas_tabs (
  tab_id uuid PRIMARY KEY,
  board_id uuid NOT NULL REFERENCES public.boards(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  session_digest bytea NOT NULL REFERENCES public.sessions(id_digest) ON DELETE CASCADE,
  continuity_digest bytea NOT NULL CHECK (octet_length(continuity_digest)=32),
  connection_id uuid,
  connection_generation bigint NOT NULL DEFAULT 0 CHECK (connection_generation>=0),
  writer_epoch bigint,
  command_digest bytea CHECK (octet_length(command_digest)=32),
  CHECK ((connection_id IS NULL AND writer_epoch IS NULL AND command_digest IS NULL AND connection_generation=0)
    OR (connection_id IS NOT NULL AND writer_epoch>0 AND command_digest IS NOT NULL AND connection_generation>0)),
  UNIQUE (board_id, tab_id, connection_id)
);

CREATE TABLE public.canvas_text_leases (
  board_id uuid NOT NULL,
  object_id uuid NOT NULL,
  tab_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  lease_id uuid NOT NULL UNIQUE,
  token_digest bytea NOT NULL CHECK (octet_length(token_digest)=32),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (board_id, object_id),
  FOREIGN KEY (board_id, tab_id, connection_id)
    REFERENCES public.canvas_tabs(board_id, tab_id, connection_id) ON DELETE CASCADE
);

COMMIT;
