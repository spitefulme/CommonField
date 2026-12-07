CREATE TABLE canvas_retention_private.pruned_history (
  id uuid PRIMARY KEY,
  actor_id uuid NOT NULL,
  tab_id uuid NOT NULL,
  board_id uuid NOT NULL REFERENCES public.boards(id) ON DELETE CASCADE
);

CREATE FUNCTION canvas_retention_private.record_pruned_history()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $function$
BEGIN
  IF EXISTS (SELECT 1 FROM public.boards WHERE id = OLD.board_id) THEN
    INSERT INTO canvas_retention_private.pruned_history(id, actor_id, tab_id, board_id)
    VALUES (OLD.id, OLD.actor_id, OLD.tab_id, OLD.board_id);
  END IF;
  RETURN OLD;
END;
$function$;
REVOKE EXECUTE ON FUNCTION canvas_retention_private.record_pruned_history() FROM PUBLIC;
CREATE TRIGGER canvas_history_record_prune AFTER DELETE ON public.canvas_history_actions
FOR EACH ROW EXECUTE FUNCTION canvas_retention_private.record_pruned_history();

CREATE FUNCTION public.canvas_history_was_pruned(history_id uuid, actor uuid, tab uuid, board uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM canvas_retention_private.pruned_history AS h
    WHERE h.id = history_id AND h.actor_id = actor AND h.tab_id = tab AND h.board_id = board
  )
$function$;
REVOKE EXECUTE ON FUNCTION public.canvas_history_was_pruned(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.canvas_history_was_pruned(uuid, uuid, uuid, uuid) TO commonfield_app;
