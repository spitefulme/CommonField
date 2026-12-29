import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isAllowedPublicOrigin, isRequestOriginAllowed } from '../src/server/public-origin.js';
import { buildInvitationUrl } from '../src/access-control/invitation-url.js';
const read = (name:string) => readFileSync(name,'utf8');
describe('portable deployment contract',()=>{
  it.each(['scripts/smoke.sh','scripts/smoke-https.sh'])('limits %s to the approved miro-mvp disposable namespace',script=>{
    const bin=mkdtempSync(join(tmpdir(),'commonfield-smoke-guard-'));
    try {
      // Execute the real shell guard but never contact Docker or a service.
      writeFileSync(join(bin,'docker'),'#!/bin/sh\nprintf "docker-stub\\n"\n',{mode:0o700});
      for(const [project,status] of [['miro-mvp-install-qa',0],['miro-mvp-install-qa-0123456789abcdef',0],['miro-mvp-install-qa-x',2],['miro-mvp-install-qa-0123456789abcdeg',2],['commonfield-install-qa',2],['production',2],['',2]] as const) {
        const result=spawnSync('/bin/sh',[script],{encoding:'utf8',env:{...process.env,PATH:`${bin}:${process.env.PATH}`,COMPOSE_PROJECT_NAME:project}});
        expect(result.status,`${script}: ${project}`).toBe(status);
        expect(result.stdout.includes('docker-stub'),`${script}: ${project}`).toBe(status===0);
      }
    } finally {rmSync(bin,{recursive:true,force:true});}
  });
  it('packages the shell entrypoints before running tests in the Docker build stage',()=>{
    const dockerfile=read('Dockerfile').split('RUN node scripts/release-suite.mjs')[0]!;
    expect(dockerfile).toContain('COPY setup.sh ./');
    expect(dockerfile).toContain('COPY scripts ./scripts');
    const ignore=read('.dockerignore');
    expect(ignore).toContain('!setup.sh');
    expect(ignore).toContain('!scripts/**');
  });
  it.each(['exported','dotenv','config-error'])('setup uses Compose-resolved state without touching other directories (%s)',mode=>{
    const bin=mkdtempSync(join(tmpdir(),'commonfield-setup-guard-'));
    const state=join(bin,'new-disposable-state');
    try {
      for(const command of ['mkdir','chmod'])
        writeFileSync(join(bin,command),`#!/bin/sh\nprintf '%s\\n' '${command}' "$*"\n`,{mode:0o700});
      writeFileSync(join(bin,'docker'),`#!/bin/sh
if [ "$*" = 'compose config --environment' ]; then
  [ "$COMPOSE_TEST_MODE" != config-error ] || exit 42
  printf 'COMMONFIELD_STATE_DIR=%s\\n' "$COMPOSE_TEST_RESOLVED_STATE"
  exit 0
fi
printf '%s\\n' docker "$*"
`,{mode:0o700});
      const result=spawnSync('/bin/sh',['setup.sh'],{encoding:'utf8',env:{...process.env,PATH:`${bin}:${process.env.PATH}`,COMMONFIELD_STATE_DIR:mode==='exported'?state:'',COMPOSE_TEST_MODE:mode,COMPOSE_TEST_RESOLVED_STATE:state}});
      expect(result.status).toBe(mode==='config-error'?42:0);
      if(mode==='config-error') {
        expect(result.stdout).not.toContain('mkdir');
        expect(result.stdout).not.toContain('chmod');
      } else {
        expect(result.stdout).toContain(`mkdir\n-p ${state}\n`);
        expect(result.stdout).toContain(`chmod\n700 ${state}\n`);
      }
      expect(result.stdout).not.toContain('.commonfield');
    } finally {rmSync(bin,{recursive:true,force:true});}
  });
  it('can keep disposable credentials outside the populated installation state',()=>{
    const compose=read('compose.yaml');
    expect(compose).toContain('${COMMONFIELD_STATE_DIR:-./.commonfield}:/state');
    for(const name of ['admin_password','app_password','writer_password','migration_password','invitation_key'])
      expect(compose).toContain(`file: "\${COMMONFIELD_STATE_DIR:-./.commonfield}/${name}"`);
  });
  it('can build a disposable image without overwriting the shared local image tag',()=>{
    expect(read('compose.yaml').match(/image: \$\{COMMONFIELD_IMAGE:-commonfield:local\}/g)).toHaveLength(2);
  });
  it('accepts exact configurable HTTPS and loopback origins, not paths or wildcard matches',()=>{
    for(const origin of ['https://board.example.com','https://board.example.com:8443','http://localhost:8080','http://127.0.0.1:18846']) {
      expect(isAllowedPublicOrigin(origin)).toBe(true);
      expect(isRequestOriginAllowed(origin,origin)).toBe(true);
      expect(buildInvitationUrl(origin,'test-only')).toBe(`${origin}/invitations/accept#token=test-only`);
      expect(isRequestOriginAllowed(origin+'.evil.test',origin)).toBe(false);
    }
    for(const origin of ['http://board.example.com','https://board.example.com/','https://board.example.com/path','https://user@board.example.com','https://board.example.com?x=1','null','*']) expect(isAllowedPublicOrigin(origin)).toBe(false);
  });
  it('ships all ordered migrations and commits checksums with schema changes',()=>{
    expect(readdirSync('migrations').filter(n=>n.endsWith('.sql')).sort().map(n=>n.slice(0,3))).toEqual(['001','002','003','004','005','006','007','008','009','010','011','012','013','014','015','016','017','018','019','020','021','022','023','024','025','026']);
    const runner=read('docker/migrate.mjs');
    expect(runner).toContain('migration_checksum_mismatch');
    expect(runner).toContain('pg_advisory_lock');
    expect(runner).toContain("await db.query('ROLLBACK')");
    expect(runner).toContain("tablename NOT IN ('schema_migrations','writer_epoch')");
    expect(runner).not.toContain('GRANT ALL');
  });
  it('keeps privileged credentials away from runtime and requires migration success',()=>{
    const compose=read('compose.yaml');
    const app=compose.split('  app:')[1]!.split('  mailpit:')[0]!;
    expect(app).toContain('service_completed_successfully');
    expect(app).not.toContain('admin_password');
    expect(app).not.toContain('migration_password');
    expect(compose.split('  postgres:')[1]!.split('  migrate:')[0]!).not.toContain('ports:');
    expect(read('Dockerfile')).toContain('USER 1000:1000');
    expect(read('src/server/index.ts')).toContain('secureCookies: publicOrigin.startsWith("https://")');
    expect(read('src/server/index.ts')).toContain('PostgresWriterAuthority');
    expect(read('docker/Caddyfile')).toContain('reverse_proxy app:4173');
    expect(read('docker/setup.mjs')).toContain("flag:'wx'");
  });
  it('mounts the externally provisioned bootstrap directory only into the app',()=>{
    const compose=read('compose.yaml');
    const app=compose.split('  app:')[1]!.split('  mailpit:')[0]!;
    expect(app).toMatch(/type: bind\s+source: \$\{COMMONFIELD_BOOTSTRAP_DIR:[^}]+\}\s+target: \/run\/secrets\/bootstrap\s+read_only: true\s+bind:\s+create_host_path: false/);
    expect(compose.match(/\/run\/secrets\/bootstrap/g)).toHaveLength(1);
  });
  it('keeps bootstrap and provisioned QA login separate in the smoke script',()=>{
    const smoke=read('docker/smoke.mjs');
    expect(smoke).toContain("const bootstrap={teamName:'Install QA'}");
    expect(smoke).toContain("request('/api/bootstrap','POST',bootstrap)");
    expect(smoke).toContain("request('/api/login','POST',loginCredentials)");
    expect(smoke).not.toContain('randomBytes');
  });
});
