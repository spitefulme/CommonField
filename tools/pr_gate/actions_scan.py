#!/usr/bin/env python3
"""One-shot trusted workflow_run consumer; never execute candidate code here."""
import hashlib
import json
import os
import pathlib
import re
import sys
import tempfile

import gate as g


def project_for(run):
    """Only authenticated completed PR quality events can enter either project."""
    if (run.get('repository', {}).get('full_name') != g.REPO
            or run.get('path') != g.WORKFLOW or run.get('name') != 'PR quality'
            or run.get('status') != 'completed' or run.get('conclusion') not in ('success', 'failure')
            or not re.fullmatch('[a-f0-9]{40}', run.get('head_sha', ''))
            or type(run.get('id')) is not int or run['id'] <= 0
            or type(run.get('run_attempt')) is not int or run['run_attempt'] <= 0):
        raise g.Reject('untrusted_workflow_run')
    if run['event'] == 'push':
        if run['head_branch'] != 'main' or run['head_repository']['full_name'] != g.REPO:
            raise g.Reject('untrusted_push_branch')
        return 'miro-clone-mvp'
    if run['event'] == 'pull_request':
        return 'commonfield-review'
    raise g.Reject('untrusted_event')


class ActionsScan(g.Worker):
    def __init__(self, root):
        # Workflow and scanner come from default-branch trusted checkout, not PR.
        self.root = root
        self.phase = 'startup'
        self.context = {}
        self.token = os.environ.get('SONAR_TOKEN', '')
        self.cfg = {'sonar_url': 'http://127.0.0.1:19000',
                    'scanner_image': os.environ.get('SCANNER_IMAGE', '')}

    def publish_status(self, run, state, description):
        payload = {'state': state, 'context': g.CONTEXT, 'description': description,
                   'target_url': os.environ['SCAN_RUN_URL']}
        self.github('statuses/'+run['head_sha'], payload)
        for attempt in range(10):
            observed = self.github('commits/'+run['head_sha']+'/statuses?per_page=100')
            if any(all(row.get(k) == v for k, v in payload.items()) for row in observed):
                return
            if attempt < 9:
                g.time.sleep(1)
        raise g.Reject('status_readback_failed')

    def candidate(self, run, root):
        sha = run['head_sha']
        repo = root/'git'
        g.command(['git', 'init', '--bare', '-q', str(repo)])
        # Fixed public repository; no candidate checkout, hooks or git credentials.
        ref = 'refs/heads/main' if run['event'] == 'push' else 'refs/pull/'+str(self.pr_number)+'/head'
        g.command(['git', '-C', str(repo), '-c', 'core.hooksPath=/dev/null',
                   'fetch', '--no-tags', '--depth=1', 'https://github.com/'+g.REPO+'.git', ref])
        if g.command(['git', '-C', str(repo), 'rev-parse', 'FETCH_HEAD']).decode().strip() != sha:
            raise g.Reject('candidate_changed_during_fetch')
        trusted = pathlib.Path(__file__).resolve().parents[2]
        for path in (g.WORKFLOW, 'tools/pr_gate/gate.py'):
            if g.command(['git', '-C', str(repo), 'show', sha+':'+path]) != (trusted/path).read_bytes():
                raise g.Reject('candidate_ci_requires_trusted_default_branch_review')
        source = root/'candidate'
        source.mkdir()
        g.materialize(repo, sha, source)
        return source

    def bind_pr(self, run):
        # workflow_run.pull_requests can be empty for forks: use authenticated SHA lookup.
        rows = self.pages('commits/'+run['head_sha']+'/pulls')
        prs = [pr for pr in rows if pr['state'] == 'open' and pr['base']['ref'] == 'main'
               and pr['base']['repo']['full_name'] == g.REPO and pr['head']['sha'] == run['head_sha']
               and pr['head']['repo']['full_name'] == run['head_repository']['full_name']]
        if len(prs) != 1:
            raise g.Reject('current_pr_missing_or_ambiguous')
        self.pr_number = prs[0]['number']

    def prepare(self, event):
        trigger = event['workflow_run']
        run = self.github('actions/runs/'+str(trigger['id']))
        # Reject delayed events from superseded attempts; no old receipt reuse.
        if (run['head_sha'], run['run_attempt']) != (trigger['head_sha'], trigger['run_attempt']):
            raise g.Reject('superseded_run_attempt')
        self.cfg['project_key'] = project_for(run)
        self.context = {'sha': run['head_sha'], 'run_id': run['id'], 'project': self.cfg['project_key']}
        if run['event'] == 'pull_request':
            self.bind_pr(run)
        self.publish_status(run, 'pending', 'Validating exact-run coverage and Sonar analysis')
        return run

    def execute(self, event):
        run = self.prepare(event)
        try:
            return self.analyze(run)
        except Exception:
            try:
                self.publish_status(run, 'error', 'Sonar infrastructure/validation error; see workflow diagnostics')
            except Exception as status_error:
                g.diagnostic(self.root/'diagnostics', 'error_status', status_error, 'uncertain', self.context)
            raise

    def analyze(self, run):
        if not self.token:
            raise g.Reject('sonar_credential_missing')
        self.phase = 'ci_phases'
        for attempt in range(60):
            if self.phases(run):
                break
            if attempt < 59:
                g.time.sleep(3)
        else:
            raise g.Reject('ci_phases_invalid')
        artifact = self.artifact(run, run['head_sha'])
        with tempfile.TemporaryDirectory(prefix='scan-', dir=self.root) as directory:
            root = pathlib.Path(directory)
            source = self.candidate(run, root)
            blob = self.github('actions/artifacts/'+str(artifact['id'])+'/zip', binary=True)
            if artifact['digest'] != 'sha256:'+hashlib.sha256(blob).hexdigest():
                raise g.Reject('artifact_digest')
            lcov = g.coverage(blob, source, run['head_sha'], run['id'])
            receipt = self.scan({'head': {'sha': run['head_sha']}}, run, source, lcov, root)
            # Fetch exact task-derived server gate as well as unchanged whole-code policy.
            self.phase = 'quality_gate'
            status = self.sonar('qualitygates/project_status', {'analysisId': receipt['analysis_id']})['projectStatus']
            if status.get('status') not in ('OK', 'ERROR'):
                raise g.Reject('quality_gate_unknown')
            receipt['quality_gate'] = status
            if status['status'] != 'OK':
                receipt['failures'].append('server_quality_gate')
            if run['conclusion'] == 'failure':
                receipt['failures'].append('vitest_lines')
            # Latest-measure APIs are safe ONLY inside this workflow's serialized job.
            self.analysis(receipt['project'], receipt['analysis_id'], run['head_sha'])
            current = self.github('actions/runs/'+str(run['id']))
            if current['run_attempt'] != run['run_attempt'] or current['status'] != 'completed':
                raise g.Reject('superseded_run_attempt')
            if run['event'] == 'pull_request':
                self.bind_pr(run)
            receipt.update(artifact_id=artifact['id'], artifact_digest=artifact['digest'],
                           repository=g.REPO, event=run['event'])
            (self.root/'receipt.json').write_text(json.dumps(receipt, indent=2)+'\n')
            self.publish_status(run, 'failure' if receipt['failures'] else 'success',
                                'Whole-candidate policy failed' if receipt['failures'] else 'Whole-candidate policy passed')
            print(json.dumps(receipt, indent=2))
            return 1 if receipt['failures'] else 0


def main():
    root = pathlib.Path(os.environ['SCAN_EVIDENCE'])
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    worker = None
    try:
        worker = ActionsScan(root)
        event = json.loads(pathlib.Path(os.environ['GITHUB_EVENT_PATH']).read_text())
        if sys.argv[1:] == ['pending']:
            worker.prepare(event)
            return 0
        if sys.argv[1:]:
            raise g.Reject('unknown_command')
        return worker.execute(event)
    except Exception as exc:
        g.diagnostic(root/'diagnostics', worker.phase if worker else 'startup', exc, 'uncertain',
                     worker.context if worker else {})
        return 1


if __name__ == '__main__':
    sys.exit(main())
