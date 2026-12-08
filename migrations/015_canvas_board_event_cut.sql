BEGIN;

ALTER TABLE public.boards
  ADD COLUMN lifecycle_revision bigint NOT NULL DEFAULT 0 CHECK (lifecycle_revision >= 0),
  ADD COLUMN canvas_snapshot_revision bigint NOT NULL DEFAULT 0 CHECK (canvas_snapshot_revision >= 0),
  ADD COLUMN canvas_event_cursor bigint NOT NULL DEFAULT 0 CHECK (canvas_event_cursor >= 0);

-- Previously acknowledged operations are historical receipts, not an event
-- backfill. A reader crossing the pre-event era must take a fresh snapshot.
UPDATE public.boards b
SET canvas_event_cursor=previous.cursor
FROM (
  SELECT board_id,max(event_cursor) AS cursor
  FROM public.canvas_operation_receipts GROUP BY board_id
) previous
WHERE b.id=previous.board_id;

CREATE TABLE public.canvas_board_events (
  board_id uuid NOT NULL REFERENCES public.boards(id),
  event_cursor bigint NOT NULL CHECK (event_cursor > 0),
  operation_id uuid NOT NULL UNIQUE REFERENCES public.canvas_operation_receipts(operation_id),
  -- NULL is an intentionally unserviceable delta, requiring a snapshot.
  payload jsonb CHECK (payload IS NULL OR jsonb_typeof(payload) = 'object'),
  PRIMARY KEY (board_id,event_cursor)
);

COMMIT;
