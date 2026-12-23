#!/usr/bin/env python3
"""Schema-24 logical restore variant for an isolated, synthetic-only target."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True
PROJECT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('commonfield_maintenance_binding', PROJECT / 'scripts/maintenance-binding.py')
assert spec is not None and spec.loader is not None
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)
EXPECTED_SCHEMA = {'kind': 'schema', 'schema': 'canvas_retention_private',
                   'owner': 'commonfield_migration',
                   'acl': ['commonfield_migration=UC/commonfield_migration']}
REQUIRED = {'commonfield.dump','dump.toc','roles.sql','ledger.before','writer.before',
            'database.before','privileges.before','installation.before','state.tar','operator.tar'}


def require(test, reason):
    if not test:
        raise ValueError(reason)


def read_private(path):
    with maintenance.private_archive_member(path) as f:
        return f.read()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def auth():
    require(os.environ.get('COMMONFIELD_STANDALONE_SYNTHETIC_RESTORE') == '1', 'synthetic-only acknowledgement required')
    pin = os.environ['COMMONFIELD_STANDALONE_MANIFEST_SHA256']
    require(re.fullmatch('[a-f0-9]{64}', pin), 'invalid trusted backup manifest pin')
    root = Path(os.environ['BACKUP'])
    attempt = Path(os.environ['MAINTENANCE_RUN'] + '.restore-preflight')
    receipt = json.loads(read_private(attempt / 'installation'))
    require(receipt['manifest'] == pin, 'backup differs from independently recorded manifest')
    members = maintenance.load_manifest(root, receipt)
    require(set(members) in (REQUIRED, REQUIRED | {'installation.env'}), 'archive member set mismatch')
    for member, digest in members.items():
        with maintenance.private_archive_member(root / member) as file:
            require(hashlib.file_digest(file, 'sha256').hexdigest() == digest, 'archive member mismatch')
    binding = maintenance.restore_target()
    require(receipt['binding'] == binding, 'restore target changed')
    pg = binding['postgres']
    require(re.fullmatch('[a-f0-9]{64}', pg), 'target is not an exact container ID')
    c = maintenance.inspect_container(pg)
    v = binding['volumeIdentity']
    token = v['Labels']['commonfield.restore-token']
    require(re.fullmatch('[a-f0-9]{32}', token) and c['Config']['Labels'].get('commonfield.restore-token') == token
            and c['Image'] == binding['postgresImage'] and c['State']['Status'] == 'running'
            and c['State']['Health']['Status'] == 'healthy' and c['RestartCount'] == 0
            and not c['HostConfig']['PortBindings'] and not c['HostConfig']['Privileged'], 'target container identity or isolation mismatch')
    project = binding['project']
    require(maintenance.docker('ps','-a','--no-trunc','--filter','label=com.docker.compose.project='+project,'-q').decode().split() == [pg]
            and maintenance.docker('ps','-a','--no-trunc','--filter','volume='+binding['volume'],'-q').decode().split() == [pg], 'unexpected target service or volume attachment')
    networks = c['NetworkSettings']['Networks']
    require(set(networks) == {project+'_default'}, 'expected a single isolated project network')
    nid = networks[project+'_default']['NetworkID']
    net, = json.loads(maintenance.docker('network','inspect',nid))
    require(net['Id'] == nid and net['Internal'] is True and net['Labels'].get('com.docker.compose.project') == project
            and set(net['Containers']) == {pg}, 'expected an exclusive internal network')
    return binding, members, (c['State']['StartedAt'],c['State']['Pid'],nid)


def text_sql(data):
    return "convert_from(decode('" + data.hex() + "','hex'),'UTF8')"


def contract_sql(name):
    sql = (PROJECT / 'docker' / name).read_text().strip()
    require(sql.endswith(';'), 'unexpected contract SQL shape')
    return sql[:-1]


def guard_statement(members, phase):
    root = Path(os.environ['BACKUP'])
    def member(name):
        raw = read_private(root / name)
        require(bool(raw) and sha(raw) == members[name], 'checked member changed')
        return raw
    privileges = member('privileges.before')
    rows = json.loads(privileges)
    schema = [x for x in rows if x.get('kind') == 'schema' and x.get('schema') == EXPECTED_SCHEMA['schema']]
    require(schema == [EXPECTED_SCHEMA], 'source does not have the exact explicit owner-only ACL')
    expected_privileges = text_sql(privileges)
    acl_condition = "nspacl IS NULL" if phase == 'pre' else "nspacl = ARRAY['commonfield_migration=UC/commonfield_migration'::aclitem]"
    identity = "entry->>'kind'='schema' AND entry->>'schema'='canvas_retention_private'"
    # For preflight, model exactly one difference in the authenticated source
    # bytes; reconstruct the shipped comparator's original ORDER BY entry::text.
    if phase == 'pre':
        expected_privileges = f"(SELECT jsonb_agg(CASE WHEN {identity} THEN jsonb_set(entry, '{{acl}}', 'null'::jsonb) ELSE entry END ORDER BY (CASE WHEN {identity} THEN jsonb_set(entry, '{{acl}}', 'null'::jsonb) ELSE entry END)::text)::text || chr(10) FROM jsonb_array_elements(({expected_privileges})::jsonb) AS j(entry))"
    return f"""
SELECT pg_stat_clear_snapshot();
SELECT COALESCE(
    current_database()='commonfield' AND session_user='postgres' AND current_user='postgres'
    AND current_setting('server_version_num')::integer BETWEEN 170000 AND 179999
    AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid())
    AND NOT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=0 AND objid IN (741920,741921,741922) AND objsubid=1)
    AND EXISTS (SELECT FROM pg_namespace WHERE nspname='canvas_retention_private' AND pg_get_userbyid(nspowner)='commonfield_migration' AND {acl_condition})
    AND (SELECT q.value::text || chr(10) FROM ({contract_sql('privilege-contract.sql')}) AS q(value)) = {expected_privileges}
    AND (SELECT q.value::text || chr(10) FROM ({contract_sql('database-contract.sql')}) AS q(value)) = {text_sql(member('database.before'))}
    AND (SELECT string_agg(name||'|'||sha256||'|'||(applied_at AT TIME ZONE 'UTC')::text, chr(10) ORDER BY name) || chr(10) FROM public.schema_migrations) = {text_sql(member('ledger.before'))}
    AND (SELECT generation::text||'|'||owner_nonce::text||chr(10) FROM public.writer_epoch WHERE singleton) = {text_sql(member('writer.before'))}
    ,false) AS acl_guard
\\gset
\\if :acl_guard
\\else
DO $guard$ BEGIN RAISE EXCEPTION 'standalone ACL v1 {phase} invariant refused'; END $guard$;
\\endif
"""


def repair():
    binding, members, process = auth()
    pre = guard_statement(members, 'pre')
    post = guard_statement(members, 'post')
    script = """
BEGIN ISOLATION LEVEL SERIALIZABLE;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='12s';
SET LOCAL idle_in_transaction_session_timeout='12s';
SET LOCAL timezone='UTC';
SET LOCAL datestyle='ISO';
SET LOCAL search_path=pg_catalog;
LOCK TABLE pg_catalog.pg_namespace IN SHARE ROW EXCLUSIVE MODE;
""" + pre + """
SET LOCAL ROLE commonfield_migration;
REVOKE ALL ON SCHEMA canvas_retention_private FROM PUBLIC;
RESET ROLE;
""" + post + "\nCOMMIT;\n"
    require(auth() == (binding, members, process), 'identity changed at ACL dispatch')
    attempt = Path(os.environ['MAINTENANCE_RUN'] + '.restore-preflight')
    payload = {'version':'standalone-acl-v1','postgres':binding['postgres'],
               'image':binding['postgresImage'],'volume':binding['volume'],'project':binding['project'],
               'manifest':os.environ['COMMONFIELD_STANDALONE_MANIFEST_SHA256'],
               'privilegesSHA256':members['privileges.before'],'sqlSHA256':sha(script.encode())}
    maintenance.write_binding(attempt / 'acl-v1-intent', payload)
    process_result = subprocess.run(['docker','exec','-i',binding['postgres'],'psql','-X','-qAt',
                                     '-v','ON_ERROR_STOP=1','-U','postgres','-d','commonfield','-f','-'],
                                    input=script.encode(), capture_output=True, timeout=35)
    if process_result.returncode:
        # Fixed messages only; untrusted server/SQL diagnostics remain private.
        error = process_result.stderr
        for stage in ('pre', 'post'):
            if f'standalone ACL v1 {stage} invariant refused'.encode() in error:
                raise ValueError(f'ACL v1 {stage} invariant refused; transaction aborted')
        raise ValueError('ACL v1 transaction failed; do not retry')
    require(auth() == (binding, members, process), 'post-commit identity changed; do not retry')
    maintenance.write_binding(attempt / 'acl-v1-complete', payload)
    print('RESTORE-ACL-V1: PostgreSQL 17 REVOKE reproduced the exact owner-only ACL; full pre/post contracts verified.')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        require(len(sys.argv) == 1 and Path.cwd().resolve() == PROJECT, 'wrong arguments or project directory')
        auth()
        maintenance.restore_load(after_load=repair)
    except Exception as e:
        print(f'Maintenance refused: {e}' if type(e) is ValueError else 'Maintenance refused: standalone restore failed or uncertain; retain the attempt.', file=sys.stderr)
        sys.exit(1)
