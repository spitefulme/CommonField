-- Canonical PostgreSQL 17 database/role state not supplied by a precreated-DB
-- pg_restore. This query is read-only and omits passwords and physical OIDs.
SELECT jsonb_build_object(
  'database', to_jsonb(d) - ARRAY['oid','datdba','dattablespace','datacl','datfrozenxid','datminmxid'],
  'owner', pg_get_userbyid(d.datdba),
  'tablespace', t.spcname,
  'acl', (SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(d.datacl) a),
  'comment', shobj_description(d.oid, 'pg_database'),
  'security_labels', (SELECT jsonb_agg(jsonb_build_object('provider',s.provider,'label',s.label) ORDER BY s.provider)
    FROM pg_shseclabel s WHERE s.classoid='pg_database'::regclass AND s.objoid=d.oid),
  'settings', (SELECT jsonb_agg(jsonb_build_object(
      'scope', CASE WHEN s.setdatabase=0 THEN 'global' ELSE 'database' END,
      'role', CASE WHEN s.setrole=0 THEN NULL ELSE pg_get_userbyid(s.setrole) END,
      'config', s.setconfig) ORDER BY s.setdatabase=0, pg_get_userbyid(s.setrole))
    FROM pg_db_role_setting s WHERE s.setdatabase IN (0,d.oid)),
  'roles', (SELECT jsonb_agg(to_jsonb(r)-ARRAY['oid','rolpassword'] ORDER BY r.rolname) FROM pg_roles r),
  'memberships', (SELECT jsonb_agg(jsonb_build_object(
      'role',pg_get_userbyid(m.roleid),'member',pg_get_userbyid(m.member),
      'grantor',pg_get_userbyid(m.grantor),'admin',m.admin_option,
      'inherit',m.inherit_option,'set',m.set_option)
      ORDER BY pg_get_userbyid(m.roleid),pg_get_userbyid(m.member),pg_get_userbyid(m.grantor))
    FROM pg_auth_members m)
)
FROM pg_database d JOIN pg_tablespace t ON t.oid=d.dattablespace
WHERE d.datname=current_database();
