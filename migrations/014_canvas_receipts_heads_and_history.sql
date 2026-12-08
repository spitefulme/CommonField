BEGIN;

ALTER TABLE public.boards
  ADD CONSTRAINT boards_id_team_unique UNIQUE (id, team_id);

CREATE TABLE public.canvas_operation_receipts (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES public.users(id),
  team_id uuid NOT NULL,
  board_id uuid NOT NULL,
  operation_kind text NOT NULL CHECK (operation_kind <> ''),
  digest_version integer NOT NULL CHECK (digest_version > 0),
  keyed_digest bytea NOT NULL CHECK (octet_length(keyed_digest) = 32),
  board_revision bigint NOT NULL CHECK (board_revision >= 0),
  event_cursor bigint NOT NULL CHECK (event_cursor >= 0),
  affected_ids uuid[] NOT NULL DEFAULT '{}',
  committed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (operation_id, actor_id, board_id),
  FOREIGN KEY (board_id, team_id) REFERENCES public.boards(id, team_id)
);

-- The receipt is a committed outcome with original binding, not an editable
-- request or inverse payload. History expiry is independent of this row.
CREATE FUNCTION public.reject_canvas_receipt_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'committed canvas receipt is immutable';
END;
$function$;

CREATE TRIGGER canvas_receipts_append_only
  BEFORE UPDATE OR DELETE ON public.canvas_operation_receipts
  FOR EACH ROW EXECUTE FUNCTION public.reject_canvas_receipt_mutation();

ALTER TABLE public.canvas_connectors
  ADD CONSTRAINT canvas_connectors_board_object_unique UNIQUE (board_id, id);

ALTER TABLE public.canvas_text_objects
  ADD CONSTRAINT canvas_text_objects_board_object_unique UNIQUE (board_id, id);

CREATE TABLE public.canvas_field_heads (
  board_id uuid NOT NULL,
  target_kind text NOT NULL CHECK (target_kind IN ('sticky', 'text', 'connector')),
  target_id uuid NOT NULL,
  field_group text NOT NULL CHECK (field_group <> ''),
  revision bigint NOT NULL CHECK (revision > 0),
  logical_head uuid NOT NULL,
  sticky_id uuid GENERATED ALWAYS AS (CASE WHEN target_kind = 'sticky' THEN target_id END) STORED,
  text_id uuid GENERATED ALWAYS AS (CASE WHEN target_kind = 'text' THEN target_id END) STORED,
  connector_id uuid GENERATED ALWAYS AS (CASE WHEN target_kind = 'connector' THEN target_id END) STORED,
  PRIMARY KEY (board_id, target_kind, target_id, field_group),
  FOREIGN KEY (board_id, sticky_id) REFERENCES public.stickies(board_id, id) ON DELETE CASCADE,
  FOREIGN KEY (board_id, text_id) REFERENCES public.canvas_text_objects(board_id, id) ON DELETE CASCADE,
  FOREIGN KEY (board_id, connector_id) REFERENCES public.canvas_connectors(board_id, id) ON DELETE CASCADE
);

CREATE INDEX canvas_field_heads_sticky_idx ON public.canvas_field_heads (board_id, sticky_id);
CREATE INDEX canvas_field_heads_text_idx ON public.canvas_field_heads (board_id, text_id);
CREATE INDEX canvas_field_heads_connector_idx ON public.canvas_field_heads (board_id, connector_id);

CREATE FUNCTION public.enforce_canvas_field_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF ROW(NEW.board_id, NEW.target_kind, NEW.target_id, NEW.field_group)
    IS DISTINCT FROM ROW(OLD.board_id, OLD.target_kind, OLD.target_id, OLD.field_group)
    OR NEW.revision <= OLD.revision
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'canvas field key is fixed and revision must advance';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER canvas_field_heads_advance_revision
  BEFORE UPDATE ON public.canvas_field_heads
  FOR EACH ROW EXECUTE FUNCTION public.enforce_canvas_field_revision();

CREATE TABLE public.canvas_history_actions (
  id uuid PRIMARY KEY,
  operation_id uuid NOT NULL UNIQUE,
  actor_id uuid NOT NULL,
  tab_id uuid NOT NULL,
  board_id uuid NOT NULL,
  affected_fields jsonb NOT NULL CHECK (jsonb_typeof(affected_fields) = 'array' AND affected_fields <> '[]'::jsonb),
  predecessor_heads jsonb NOT NULL CHECK (jsonb_typeof(predecessor_heads) = 'object'),
  action_heads jsonb NOT NULL CHECK (jsonb_typeof(action_heads) = 'object'),
  dependency_heads jsonb NOT NULL CHECK (jsonb_typeof(dependency_heads) = 'object'),
  inverse_state jsonb NOT NULL CHECK (jsonb_typeof(inverse_state) = 'object'),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (operation_id, actor_id, board_id)
    REFERENCES public.canvas_operation_receipts(operation_id, actor_id, board_id)
);

CREATE INDEX canvas_history_expiry_idx ON public.canvas_history_actions (expires_at);
CREATE INDEX canvas_history_tab_idx ON public.canvas_history_actions (board_id, actor_id, tab_id);

COMMIT;
