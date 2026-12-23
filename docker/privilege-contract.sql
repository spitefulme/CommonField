-- Read-only application object privilege inventory, including the private
-- retention schema. Compare stable names/owners/ACLs, never object OIDs.
WITH application_schemas AS (
  SELECT oid,nspname,nspowner,nspacl FROM pg_namespace
  WHERE nspname !~ '^pg_' AND nspname<>'information_schema'
), entries AS (
  SELECT jsonb_build_object('kind','schema','schema',n.nspname,
    'owner',pg_get_userbyid(n.nspowner),
    'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(n.nspacl) a)) AS entry
    FROM application_schemas n
  UNION ALL
  SELECT jsonb_build_object('kind','relation','schema',n.nspname,'name',c.relname,
    'type',c.relkind,'owner',pg_get_userbyid(c.relowner),
    'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(c.relacl) a),
    'row_security',c.relrowsecurity,'force_row_security',c.relforcerowsecurity)
    FROM pg_class c JOIN application_schemas n ON n.oid=c.relnamespace
  UNION ALL
  SELECT jsonb_build_object('kind','column','schema',n.nspname,'relation',c.relname,'name',a.attname,
    'acl',(SELECT jsonb_agg(x::text ORDER BY x::text) FROM unnest(a.attacl) x))
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      JOIN application_schemas n ON n.oid=c.relnamespace
    WHERE a.attnum>0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
  UNION ALL
  SELECT jsonb_build_object('kind','routine','schema',n.nspname,'name',p.proname,
    'arguments',pg_get_function_identity_arguments(p.oid),'type',p.prokind,
    'owner',pg_get_userbyid(p.proowner),'security_definer',p.prosecdef,'config',p.proconfig,
    'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(p.proacl) a))
    FROM pg_proc p JOIN application_schemas n ON n.oid=p.pronamespace
  UNION ALL
  SELECT jsonb_build_object('kind','type','schema',n.nspname,'name',t.typname,
    'owner',pg_get_userbyid(t.typowner),
    'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(t.typacl) a))
    FROM pg_type t JOIN application_schemas n ON n.oid=t.typnamespace
  UNION ALL
  SELECT jsonb_build_object('kind','default','schema',n.nspname,
    'owner',pg_get_userbyid(d.defaclrole),'type',d.defaclobjtype,
    'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(d.defaclacl) a))
    FROM pg_default_acl d LEFT JOIN application_schemas n ON n.oid=d.defaclnamespace
    WHERE d.defaclnamespace=0 OR n.oid IS NOT NULL
  UNION ALL
  SELECT jsonb_build_object('kind','policy','schema',n.nspname,'relation',c.relname,'name',p.polname,
    'command',p.polcmd,'permissive',p.polpermissive,
    'roles',(SELECT jsonb_agg(CASE WHEN r=0 THEN NULL ELSE pg_get_userbyid(r) END ORDER BY CASE WHEN r=0 THEN NULL ELSE pg_get_userbyid(r) END) FROM unnest(p.polroles) r),
    'using',pg_get_expr(p.polqual,p.polrelid),'check',pg_get_expr(p.polwithcheck,p.polrelid))
    FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid
      JOIN application_schemas n ON n.oid=c.relnamespace
)
SELECT COALESCE(jsonb_agg(entry ORDER BY entry::text),'[]'::jsonb) FROM entries;
