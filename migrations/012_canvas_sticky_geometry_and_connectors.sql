BEGIN;

-- Store dimensions in integer quarter units. Existing stickies keep their
-- exact anchors, identifiers, text and versions. Geometry admission is derived
-- from the persisted rectangle so recovery cannot leave a stale flag behind.
ALTER TABLE public.stickies
  ADD COLUMN width_q integer NOT NULL DEFAULT 800 CHECK (width_q BETWEEN 320 AND 6400),
  ADD COLUMN height_q integer NOT NULL DEFAULT 800 CHECK (height_q BETWEEN 320 AND 6400),
  ADD CONSTRAINT stickies_board_object_unique UNIQUE (board_id, id);

CREATE VIEW public.canvas_sticky_geometry WITH (security_invoker = true) AS
SELECT
  id,
  board_id,
  x,
  y,
  width_q::numeric / 4 AS width,
  height_q::numeric / 4 AS height,
  CASE
    WHEN x * 4 + width_q <= 4000000 AND y * 4 + height_q <= 4000000
      THEN 'current'
    ELSE 'legacy-projected'
  END AS admission
FROM public.stickies;

GRANT SELECT ON public.canvas_sticky_geometry TO commonfield_app;

CREATE FUNCTION public.enforce_canvas_sticky_geometry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.x, NEW.y, NEW.width_q, NEW.height_q, NEW.board_id)
      IS NOT DISTINCT FROM ROW(OLD.x, OLD.y, OLD.width_q, OLD.height_q, OLD.board_id)
    THEN
      RETURN NEW;
    END IF;

    IF (OLD.x * 4 + OLD.width_q > 4000000 OR OLD.y * 4 + OLD.height_q > 4000000)
      AND ROW(NEW.width_q, NEW.height_q, NEW.board_id)
        IS DISTINCT FROM ROW(OLD.width_q, OLD.height_q, OLD.board_id)
    THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'legacy sticky must first move into bounds';
    END IF;

    IF NEW.width_q * OLD.height_q <> NEW.height_q * OLD.width_q THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'sticky aspect ratio must remain fixed';
    END IF;
  END IF;

  -- The pre-existing sticky position constraint enforces the lower bound
  -- and quarter grid. Positive dimensions also put the other corners above
  -- the lower bound. Only untouched migrated rectangles can exceed the cap.
  IF NEW.x * 4 + NEW.width_q > 4000000 OR NEW.y * 4 + NEW.height_q > 4000000 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'sticky exceeds canvas bounds';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER stickies_enforce_canvas_geometry
  BEFORE INSERT OR UPDATE OF x, y, width_q, height_q, board_id ON public.stickies
  FOR EACH ROW EXECUTE FUNCTION public.enforce_canvas_sticky_geometry();

-- Each attached endpoint references its board and object as one key.
-- Deleting an object removes incident connectors in that same transaction.
-- This increment models attached sticky endpoints. Text and legacy free
-- endpoint support belong to the subsequent object-model work.
CREATE TABLE public.canvas_connectors (
  id uuid PRIMARY KEY,
  board_id uuid NOT NULL REFERENCES public.boards(id) ON DELETE CASCADE,
  start_object_id uuid NOT NULL,
  end_object_id uuid NOT NULL,
  CONSTRAINT canvas_connectors_distinct_endpoints CHECK (start_object_id <> end_object_id),
  CONSTRAINT canvas_connectors_start_fk FOREIGN KEY (board_id, start_object_id)
    REFERENCES public.stickies(board_id, id) ON DELETE CASCADE,
  CONSTRAINT canvas_connectors_end_fk FOREIGN KEY (board_id, end_object_id)
    REFERENCES public.stickies(board_id, id) ON DELETE CASCADE
);

CREATE INDEX canvas_connectors_start_idx ON public.canvas_connectors (board_id, start_object_id);
CREATE INDEX canvas_connectors_end_idx ON public.canvas_connectors (board_id, end_object_id);

COMMIT;
