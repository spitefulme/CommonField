BEGIN;

CREATE TABLE public.canvas_text_objects (
  id uuid PRIMARY KEY,
  board_id uuid NOT NULL REFERENCES public.boards(id) ON DELETE CASCADE,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 2000 AND strpos(text, chr(13)) = 0),
  version bigint NOT NULL CHECK (version > 0),
  x double precision NOT NULL CHECK (x BETWEEN -1000000 AND 1000000 AND x * 4 = trunc(x * 4)),
  y double precision NOT NULL CHECK (y BETWEEN -1000000 AND 1000000 AND y * 4 = trunc(y * 4)),
  width_q integer NOT NULL CHECK (width_q BETWEEN 160 AND 6400),
  deleted_at timestamptz,
  is_live boolean GENERATED ALWAYS AS (deleted_at IS NULL) STORED,
  CHECK (x * 4 + width_q <= 4000000),
  UNIQUE (board_id, id, is_live)
);

-- Existing connector rows and the 012 insert shape default to sticky targets.
-- Conditional generated keys keep both kinds under declarative foreign keys;
-- a free endpoint carries its own point and has no target key.
ALTER TABLE public.canvas_connectors
  DROP CONSTRAINT canvas_connectors_start_fk,
  DROP CONSTRAINT canvas_connectors_end_fk,
  ALTER COLUMN start_object_id DROP NOT NULL,
  ALTER COLUMN end_object_id DROP NOT NULL,
  ADD COLUMN start_kind text NOT NULL DEFAULT 'sticky',
  ADD COLUMN end_kind text NOT NULL DEFAULT 'sticky',
  ADD COLUMN start_x double precision,
  ADD COLUMN start_y double precision,
  ADD COLUMN end_x double precision,
  ADD COLUMN end_y double precision,
  ADD COLUMN start_sticky_id uuid GENERATED ALWAYS AS
    (CASE WHEN start_kind = 'sticky' THEN start_object_id END) STORED,
  ADD COLUMN end_sticky_id uuid GENERATED ALWAYS AS
    (CASE WHEN end_kind = 'sticky' THEN end_object_id END) STORED,
  ADD COLUMN start_text_id uuid GENERATED ALWAYS AS
    (CASE WHEN start_kind = 'text' THEN start_object_id END) STORED,
  ADD COLUMN end_text_id uuid GENERATED ALWAYS AS
    (CASE WHEN end_kind = 'text' THEN end_object_id END) STORED,
  ADD COLUMN text_target_live boolean GENERATED ALWAYS AS (true) STORED,
  ADD CONSTRAINT canvas_connectors_start_sticky_fk FOREIGN KEY (board_id, start_sticky_id)
    REFERENCES public.stickies(board_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT canvas_connectors_end_sticky_fk FOREIGN KEY (board_id, end_sticky_id)
    REFERENCES public.stickies(board_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT canvas_connectors_start_text_fk FOREIGN KEY (board_id, start_text_id, text_target_live)
    REFERENCES public.canvas_text_objects(board_id, id, is_live) ON DELETE CASCADE,
  ADD CONSTRAINT canvas_connectors_end_text_fk FOREIGN KEY (board_id, end_text_id, text_target_live)
    REFERENCES public.canvas_text_objects(board_id, id, is_live) ON DELETE CASCADE,
  ADD CONSTRAINT canvas_connectors_start_payload CHECK (
    (start_kind IN ('sticky', 'text') AND start_object_id IS NOT NULL
      AND start_x IS NULL AND start_y IS NULL)
    OR (start_kind = 'free' AND start_object_id IS NULL
      AND start_x IS NOT NULL AND start_y IS NOT NULL
      AND start_x BETWEEN -1000000 AND 1000000 AND start_y BETWEEN -1000000 AND 1000000
      AND start_x * 4 = trunc(start_x * 4) AND start_y * 4 = trunc(start_y * 4))
  ),
  ADD CONSTRAINT canvas_connectors_end_payload CHECK (
    (end_kind IN ('sticky', 'text') AND end_object_id IS NOT NULL
      AND end_x IS NULL AND end_y IS NULL)
    OR (end_kind = 'free' AND end_object_id IS NULL
      AND end_x IS NOT NULL AND end_y IS NOT NULL
      AND end_x BETWEEN -1000000 AND 1000000 AND end_y BETWEEN -1000000 AND 1000000
      AND end_x * 4 = trunc(end_x * 4) AND end_y * 4 = trunc(end_y * 4))
  );

CREATE INDEX canvas_connectors_start_sticky_idx ON public.canvas_connectors (board_id, start_sticky_id);
CREATE INDEX canvas_connectors_end_sticky_idx ON public.canvas_connectors (board_id, end_sticky_id);
CREATE INDEX canvas_connectors_start_text_idx ON public.canvas_connectors (board_id, start_text_id);
CREATE INDEX canvas_connectors_end_text_idx ON public.canvas_connectors (board_id, end_text_id);

CREATE FUNCTION public.canvas_retire_text_connectors()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  DELETE FROM public.canvas_connectors
  WHERE board_id = OLD.board_id AND (start_text_id = OLD.id OR end_text_id = OLD.id);
  RETURN NEW;
END;
$function$;

-- A concurrent reference that survives the DELETE still participates in the
-- live-key FK. PostgreSQL must reject a conflicting key update rather than
-- leave a connector pointing at a tombstone.
CREATE TRIGGER canvas_text_retire_connectors
  BEFORE UPDATE OF deleted_at ON public.canvas_text_objects
  FOR EACH ROW
  WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.canvas_retire_text_connectors();

COMMIT;
