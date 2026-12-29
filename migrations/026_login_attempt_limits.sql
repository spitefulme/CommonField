BEGIN;
CREATE TABLE public.login_attempt_limits (
  bucket bytea PRIMARY KEY CHECK (octet_length(bucket) IN (0,32)),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0)
);
CREATE INDEX login_attempt_limits_expiry ON public.login_attempt_limits(expires_at);

-- No passwords, emails or network headers cross this admission boundary.
-- Serialize short reservations only, never hold this lock during Argon2.
CREATE FUNCTION public.reserve_login_attempt(identity_digest bytea, identity_limit integer,
    identity_seconds integer, global_limit integer, global_seconds integer)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
  seen_at timestamptz;
  global_bucket constant bytea := '\x';
BEGIN
  IF octet_length(identity_digest) <> 32 OR identity_limit NOT BETWEEN 1 AND 100
    OR identity_seconds NOT BETWEEN 1 AND 86400 OR global_limit NOT BETWEEN 1 AND 1000
    OR global_seconds NOT BETWEEN 1 AND 3600 THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(741923);
  seen_at := clock_timestamp();
  INSERT INTO public.login_attempt_limits AS counter VALUES (global_bucket,seen_at+make_interval(secs=>global_seconds),1)
    ON CONFLICT (bucket) DO UPDATE SET
      attempts=CASE WHEN counter.expires_at<=seen_at THEN 1 ELSE counter.attempts+1 END,
      expires_at=CASE WHEN counter.expires_at<=seen_at THEN excluded.expires_at ELSE counter.expires_at END
    WHERE counter.expires_at<=seen_at OR counter.attempts<global_limit;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM public.login_attempt_limits WHERE expires_at<=seen_at;
  INSERT INTO public.login_attempt_limits AS counter VALUES (identity_digest,seen_at+make_interval(secs=>identity_seconds),1)
    ON CONFLICT (bucket) DO UPDATE SET attempts=counter.attempts+1 WHERE counter.attempts<identity_limit;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_login_attempt(bytea,integer,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reserve_login_attempt(bytea,integer,integer,integer,integer) TO commonfield_app;
COMMIT;
