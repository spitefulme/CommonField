BEGIN;

-- Physical rows for a creation inverse can go away without recycling their
-- identities. The time-limited inverse retains content separately.
CREATE TABLE public.canvas_retained_group_ids (
  board_id uuid NOT NULL REFERENCES public.boards(id),
  object_id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('sticky','text','connector')),
  revision bigint NOT NULL CHECK (revision > 0),
  creation_id uuid NOT NULL,
  field_revisions jsonb NOT NULL CHECK (jsonb_typeof(field_revisions)='object')
);

COMMIT;
