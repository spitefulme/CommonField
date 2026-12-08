BEGIN;

-- The app role retains SELECT-only access to writer_epoch. Row-locking SELECT
-- requires UPDATE privilege; expose only this fixed read-and-lock capability.
-- The migration role owns this function and writer_epoch. No caller-supplied
-- identifier, SQL, role or epoch update is accepted.
CREATE FUNCTION public.commonfield_bootstrap_epoch_fence()
RETURNS TABLE(generation bigint, owner_nonce uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT e.generation, e.owner_nonce
  FROM public.writer_epoch AS e
  WHERE e.singleton = true
  FOR SHARE
$function$;

REVOKE ALL ON FUNCTION public.commonfield_bootstrap_epoch_fence() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commonfield_bootstrap_epoch_fence() TO commonfield_app;

COMMIT;
