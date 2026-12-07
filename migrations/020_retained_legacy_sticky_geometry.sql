-- Give migrated over-edge stickies exact comparison lanes without changing
-- legacy positions, sizes, versions, or existing logical history.
INSERT INTO public.canvas_field_heads(board_id, target_kind, target_id, field_group, revision, logical_head)
SELECT s.board_id, 'sticky', s.id, f.name, 1, pg_catalog.gen_random_uuid()
FROM public.stickies AS s
CROSS JOIN (VALUES ('position'), ('size'), ('text'), ('colour'), ('lifecycle')) AS f(name)
WHERE s.x * 4 + s.width_q > 4000000 OR s.y * 4 + s.height_q > 4000000
ON CONFLICT (board_id, target_kind, target_id, field_group) DO NOTHING;

-- The normal app grants cover public tables only. The bounds exception must
-- be backed by actual deleted geometry, never an app-writable marker.
CREATE SCHEMA canvas_retention_private;
REVOKE ALL ON SCHEMA canvas_retention_private FROM PUBLIC;
CREATE TABLE canvas_retention_private.legacy_geometry (
  board_id uuid NOT NULL REFERENCES public.boards(id) ON DELETE CASCADE,
  sticky_id uuid NOT NULL,
  version bigint NOT NULL,
  x double precision NOT NULL,
  y double precision NOT NULL,
  width_q integer NOT NULL,
  height_q integer NOT NULL,
  PRIMARY KEY (board_id, sticky_id)
);

CREATE FUNCTION canvas_retention_private.capture_legacy_geometry()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF (OLD.x * 4 + OLD.width_q > 4000000 OR OLD.y * 4 + OLD.height_q > 4000000)
    AND EXISTS (SELECT 1 FROM public.boards WHERE id = OLD.board_id)
  THEN
    INSERT INTO canvas_retention_private.legacy_geometry(board_id, sticky_id, version, x, y, width_q, height_q)
    VALUES (OLD.board_id, OLD.id, OLD.version, OLD.x, OLD.y, OLD.width_q, OLD.height_q);
  END IF;
  RETURN OLD;
END;
$function$;
REVOKE EXECUTE ON FUNCTION canvas_retention_private.capture_legacy_geometry() FROM PUBLIC;
CREATE TRIGGER stickies_capture_deleted_legacy_geometry
AFTER DELETE ON public.stickies FOR EACH ROW
EXECUTE FUNCTION canvas_retention_private.capture_legacy_geometry();

CREATE OR REPLACE FUNCTION public.enforce_canvas_sticky_geometry()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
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

  IF NEW.x * 4 + NEW.width_q > 4000000 OR NEW.y * 4 + NEW.height_q > 4000000 THEN
    IF TG_OP = 'INSERT' THEN
      DELETE FROM canvas_retention_private.legacy_geometry AS g
      USING public.canvas_retained_group_ids AS t
      WHERE g.board_id = NEW.board_id AND g.sticky_id = NEW.id AND
        g.x = NEW.x AND g.y = NEW.y AND g.width_q = NEW.width_q AND g.height_q = NEW.height_q AND
        t.board_id = g.board_id AND t.object_id = g.sticky_id AND t.kind = 'sticky' AND
        t.revision = g.version + 1 AND NEW.version = t.revision + 1;
      IF FOUND THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'sticky exceeds canvas bounds';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.enforce_canvas_sticky_geometry() FROM PUBLIC;
