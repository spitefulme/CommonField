import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { diagnostic } from './diagnostic.mjs';
let db;
try {
  const args = process.argv.slice(2);
  const checkInstalled = args.length === 1 && args[0] === '--check-installed';
  if (args.length && !checkInstalled) throw new Error('invalid_migration_arguments');
  db = new pg.Client({host:'postgres',database:'commonfield',user:'commonfield_migration',password:(await readFile('/run/secrets/migration_password','utf8')).trim(),
    ...(checkInstalled ? {options:'-c default_transaction_read_only=on'} : {})});
  await db.connect();
  await db.query('SELECT pg_advisory_lock(741920)');
  // Snapshot the packaged bytes, then validate the entire installed prefix
  // before issuing any DDL, grants or migration SQL.
  const names = (await readdir('migrations')).filter(n=>/^\d+.*\.sql$/.test(n)).sort();
  if (!names.length || names.some((name,index)=>!name.startsWith(String(index+1).padStart(3,'0')+'_')))
    throw new Error('migration_inventory_not_contiguous');
  const packaged = await Promise.all(names.map(async name=>{
    const source = await readFile(`migrations/${name}`,'utf8');
    return {name,source,checksum:createHash('sha256').update(source).digest('hex')};
  }));
  const exists = (await db.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger;
  const installed = exists
    ? (await db.query('SELECT name,sha256 FROM public.schema_migrations ORDER BY name')).rows
    : [];
  if (installed.length > packaged.length || installed.some((row,index)=>row.name!==packaged[index].name))
    throw new Error('migration_ledger_not_packaged_prefix');
  if (installed.some((row,index)=>row.sha256!==packaged[index].checksum))
    throw new Error('migration_checksum_mismatch');
  if (checkInstalled) {
    if (!exists || installed.length !== packaged.length)
      throw new Error('migration_ledger_not_fully_installed');
    console.log('Commonfield installed migration ledger matches packaged inventory.');
  } else {
    if (!exists) {
      const existingData = await db.query(`SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public','canvas_retention_private') AND c.relkind IN ('r','p','S','v','m') LIMIT 1`);
      if (existingData.rows.length) throw new Error('migration_ledger_missing_on_existing_database');
      await db.query('CREATE TABLE public.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    }
    for (const {name,source,checksum} of packaged.slice(installed.length)) {
      await db.query('BEGIN');
      try {
        await db.query(source.replace(/^BEGIN;\s*|^COMMIT;\s*/gm,''));
        await db.query('INSERT INTO public.schema_migrations(name,sha256) VALUES($1,$2)',[name,checksum]);
        await db.query('COMMIT');
      } catch(e) { await db.query('ROLLBACK'); throw e; }
      console.log(`Applied ${name}`);
    }
    // Application DML only; authority fencing state writable solely by writer role.
    const tables = await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('schema_migrations','writer_epoch')");
    for (const {tablename} of tables.rows) {
      if(!/^[a-z_]+$/.test(tablename)) throw new Error('invalid_table');
      await db.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${tablename} TO commonfield_app`);
    }
    await db.query('GRANT SELECT (name, sha256) ON public.schema_migrations TO commonfield_app');
    await db.query('GRANT SELECT ON writer_epoch TO commonfield_app');
    await db.query('GRANT SELECT,UPDATE ON writer_epoch TO commonfield_writer');
    await db.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO commonfield_app');
    console.log('Commonfield migrations verified.');
  }
} catch(e) {await diagnostic('migration',e);process.exitCode=1;}
finally {await db?.end();}
