"""Stable identity and trusted event handoff regressions."""
import importlib.util
import contextlib
import io
import json
import pathlib
import tempfile
import unittest
import test_gate as legacy

gate = legacy.g
assert gate is not None


class StableScanTests(unittest.TestCase):
    def test_new_canvas_review_is_exact_issue_evidence_not_a_future_scanner_exemption(self):
        record_path = pathlib.Path(gate.__file__).parents[2]/'docs/reviews/canvas-accessibility-review.json'
        self.assertTrue(record_path.exists(), 'explicit reviewer decision record missing')
        record = json.loads(record_path.read_text())
        self.assertEqual(record['reviewed_candidate'], 'd8ec442a0ab035d27c4224d778f9e2d1e10b2b5d')
        reviewed_hash = 'f9a073b62ef087924f93dc12a20a77588298fe217c79a09f512805e1809addd2'
        self.assertEqual(record['source_sha256'], reviewed_hash)
        self.assertEqual(record['project'], 'commonfield-review')
        self.assertEqual(record['source_path'], 'src/web/main.tsx')
        self.assertEqual(record['automation_scope'], 'none; one-shot exact-issue dispositions only')
        self.assertEqual({(row['key'], row['rule'], row['line']) for row in record['dispositions']}, {
            ('fd42f47f-c79b-4a23-bfd9-fb578aead485', 'typescript:S6847', 1436),
            ('63e41da8-40bd-48a9-8439-2341436b30ea', 'typescript:S6845', 1441),
        })
        self.assertEqual(len(record['dispositions']), 2)
        for issue in record['dispositions']:
            self.assertEqual(issue['component'], 'commonfield-review:src/web/main.tsx')
            self.assertEqual(issue['source_sha256'], reviewed_hash)
            self.assertEqual((issue['status'], issue['resolution']), ('RESOLVED', 'FALSE-POSITIVE'))
            self.assertIn('https://www.w3.org/TR/wai-aria-1.2/#application', issue['rationale'])
        # A manual reviewer decision must not silently become an automatic rule exception.
        self.assertNotEqual(gate.CANVAS_SHA256, reviewed_hash)
        self.assertNotIn('canvas-accessibility-review.json', pathlib.Path(gate.__file__).read_text())

    def test_legacy_polling_entrypoint_is_retired_before_credentials(self):
        from unittest.mock import patch
        with patch.object(gate.sys, 'argv', ['gate.py', '--config', '/does-not-exist', '--state-dir', '/does-not-exist']):
            with patch.object(gate, 'Worker', side_effect=AssertionError('legacy worker must not start')):
                self.assertEqual(gate.main(), 2)

    def test_scan_reuses_review_project_without_creating_projects(self):
        fixture = legacy.ClassificationTests()
        with tempfile.TemporaryDirectory() as directory:
            _, receipt, state = fixture.scan(pathlib.Path(directory))
            self.assertEqual(receipt['project'], 'commonfield-review')
            self.assertFalse(any(endpoint == 'projects/create' for endpoint, _ in state['writes']))

    def test_trusted_scan_has_no_candidate_project_version_baseline_reset(self):
        source = pathlib.Path(gate.__file__).read_text()
        self.assertNotIn("'sonar.projectVersion': sha", source)


class HandoffTests(unittest.TestCase):
    def module(self):
        spec = importlib.util.spec_from_file_location('actions_scan', pathlib.Path(__file__).with_name('actions_scan.py'))
        assert spec is not None and spec.origin is not None and spec.loader is not None
        self.assertTrue(pathlib.Path(spec.origin).exists(), 'trusted Actions handoff missing')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def run_record(self, event='pull_request'):
        return {'event': event, 'path': gate.WORKFLOW, 'name': 'PR quality',
                'head_sha': 'a'*40, 'head_branch': 'main', 'id': 123, 'run_attempt': 1,
                'repository': {'full_name': gate.REPO},
                'head_repository': {'full_name': gate.REPO}, 'status': 'completed', 'conclusion': 'success'}

    def test_main_uses_historical_product_key_and_pr_uses_one_review_key(self):
        module = self.module()
        self.assertEqual(module.project_for(self.run_record('push')), 'miro-clone-mvp')
        self.assertEqual(module.project_for(self.run_record()), 'commonfield-review')

    def test_untrusted_or_incomplete_events_are_rejected(self):
        module = self.module()
        faults = [('event', 'workflow_dispatch'), ('head_branch', 'feature'),
                  ('repository', {'full_name': 'retired/repo'}), ('path', 'other.yml'),
                  ('status', 'queued'), ('head_sha', 'not-a-sha'), ('run_attempt', 0)]
        for field, value in faults:
            with self.subTest(field=field):
                run = self.run_record('push')
                run[field] = value
                with self.assertRaises(module.g.Reject):
                    module.project_for(run)

    def test_status_readback_retries_eventually_consistent_github_reads(self):
        from unittest.mock import patch
        module = self.module()
        worker = object.__new__(module.ActionsScan)
        payloads = []
        reads = []
        def github(endpoint, payload=None):
            if payload is not None:
                payloads.append(payload)
                return {}
            reads.append(endpoint)
            return [] if len(reads) == 1 else payloads
        worker.github = github
        with patch.dict(module.os.environ, {'SCAN_RUN_URL': 'https://example.invalid/run'}), patch.object(module.g.time, 'sleep'):
            worker.publish_status(self.run_record(), 'pending', 'Waiting')
        self.assertEqual(len(payloads), 1)
        self.assertEqual(len(reads), 2)

    def test_authenticated_ci_phases_retry_partial_api_reads_without_waiving_them(self):
        from unittest.mock import patch
        module = self.module()
        worker = object.__new__(module.ActionsScan)
        worker.token = 'synthetic-test-only'
        phases = iter([False, True])
        worker.phases = lambda run: next(phases)
        def artifact(*args):
            raise module.g.Reject('past_phases')
        worker.artifact = artifact
        with patch.object(module.g.time, 'sleep'), self.assertRaisesRegex(module.g.Reject, '^past_phases$'):
            worker.analyze(self.run_record())

    def test_status_error_does_not_hide_original_scan_diagnostic(self):
        module = self.module()
        worker = object.__new__(module.ActionsScan)
        worker.root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        worker.phase = 'test'
        worker.context = {}
        worker.prepare = lambda event: self.run_record()
        def analyze(run):
            raise module.g.Reject('original_scan_failure')
        def publish(*args):
            raise module.g.Reject('status_readback_failed')
        worker.analyze = analyze
        worker.publish_status = publish
        with self.assertRaisesRegex(module.g.Reject, '^original_scan_failure$'):
            worker.execute({})

    def test_pending_can_invalidate_an_old_status_before_scanner_or_tunnel_setup(self):
        from unittest.mock import patch
        module = self.module()
        run = self.run_record('push')
        with tempfile.TemporaryDirectory() as directory, patch.dict(module.os.environ, {}, clear=True):
            worker = module.ActionsScan(pathlib.Path(directory))
            worker.github = lambda endpoint: dict(run)
            posts = []
            worker.publish_status = lambda run, state, description: posts.append(state)
            worker.prepare({'workflow_run': dict(run)})
            self.assertEqual(posts, ['pending'])

    def test_real_consumer_scans_validated_lcov_and_preserves_server_failure(self):
        from unittest.mock import patch
        module = self.module()
        for server_status, expected in [('OK', 0), ('ERROR', 1)]:
            with self.subTest(server_status=server_status), tempfile.TemporaryDirectory() as directory:
                worker = object.__new__(module.ActionsScan)
                worker.token = 'synthetic-test-only'
                worker.root = pathlib.Path(directory)
                worker.cfg = {'sonar_url': 'http://127.0.0.1:19000', 'scanner_image': 'sha256:'+'a'*64,
                              'project_key': 'commonfield-review'}
                run = self.run_record()
                run['id'] = 12
                posts = []
                worker.publish_status = lambda run, state, description: posts.append(state)
                worker.bind_pr = lambda run: None
                worker.phases = lambda run: True
                text = 'TN:\nSF:src/web/main.tsx\nDA:1,1\nLF:1\nLH:1\nBRF:0\nBRH:0\nend_of_record\n'
                blob = legacy.GateTests().archive([('lcov.info', text), ('binding.json', json.dumps(
                    {'sha': 'a'*40, 'repository': gate.REPO, 'run_id': '12'}))])
                worker.artifact = lambda *args: {'id': 42, 'digest': 'sha256:'+gate.hashlib.sha256(blob).hexdigest()}
                worker.github = lambda endpoint, **kwargs: blob if kwargs.get('binary') else dict(run)
                scan_root = []
                def candidate(run, root):
                    scan_root.append(root)
                    api_worker, _, _, source, _ = legacy.ClassificationTests().fixture(root)
                    worker.sonar = lambda endpoint, params, post=False: (
                        {'projectStatus': {'status': server_status, 'conditions': []}}
                        if endpoint == 'qualitygates/project_status' else api_worker.sonar(endpoint, params, post))
                    return source
                worker.candidate = candidate
                def sandbox(args):
                    (scan_root[0]/'output/report-task.txt').write_text('ceTaskId=task\nprojectKey=commonfield-review\n')
                with patch.object(module.g, 'CANVAS_SHA256', legacy.ClassificationTests.approved_hash), \
                     patch.object(module.g, 'run_sandbox', sandbox), \
                     patch.object(module.g.os, 'getuid', return_value=1001), \
                     patch.object(module.g.os, 'getgid', return_value=1001), \
                     contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(worker.analyze(run), expected)
                receipt = json.loads((worker.root/'receipt.json').read_text())
                self.assertEqual(receipt['analysis_id'], 'analysis')
                self.assertEqual(receipt['task_id'], 'task')
                self.assertEqual(receipt['artifact_id'], 42)
                self.assertEqual(receipt['quality_gate']['status'], server_status)
                self.assertEqual(posts, ['success' if expected == 0 else 'failure'])

    def test_workflow_serializes_entire_credentialed_scan_and_uses_only_default_code(self):
        path = pathlib.Path(gate.__file__).parents[2]/'.github/workflows/sonarqube-scan.yml'
        self.assertTrue(path.exists(), 'Sonar workflow missing')
        text = path.read_text()
        self.assertNotIn('    env:\n      SCAN_EVIDENCE: ${{ runner.temp }}', text)
        self.assertIn('SCAN_EVIDENCE=$RUNNER_TEMP/sonar-evidence', text)
        self.assertIn('workflow_run:', text)
        self.assertIn('group: commonfield-sonar', text)
        self.assertIn('cancel-in-progress: false', text)
        self.assertIn('runs-on: ubuntu-24.04', text)
        self.assertIn('ref: ${{ github.sha }}', text)
        self.assertNotIn('pull_request_target:', text)
        self.assertNotIn('pnpm install', text)


if __name__ == '__main__':
    unittest.main()
