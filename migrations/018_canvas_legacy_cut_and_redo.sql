BEGIN;

-- Legacy operations still use their historic receipt table and codec. Their
-- durable event lives in the same ordered cut without a foreign key to C07.
ALTER TABLE public.canvas_board_events ALTER COLUMN operation_id DROP NOT NULL;

CREATE TABLE public.canvas_redo_stack (
  history_action_id uuid PRIMARY KEY REFERENCES public.canvas_history_actions(id) ON DELETE CASCADE,
  board_id uuid NOT NULL REFERENCES public.boards(id),
  actor_id uuid NOT NULL REFERENCES public.users(id),
  tab_id uuid NOT NULL,
  undo_cursor bigint NOT NULL CHECK (undo_cursor > 0),
  UNIQUE (board_id, actor_id, tab_id, undo_cursor)
);

COMMIT;
