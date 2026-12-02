"""Stable identity and trusted event handoff regressions."""
import importlib.util
import json
import pathlib
import tempfile
import unittest
import test_gate as legacy

gate = legacy.g
assert gate is not None


class StableScanTests(unittest.TestCase):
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

    def test_workflow_serializes_entire_credentialed_scan_and_uses_only_default_code(self):
        path = pathlib.Path(gate.__file__).parents[2]/'.github/workflows/sonarqube-scan.yml'
        self.assertTrue(path.exists(), 'Sonar workflow missing')
        text = path.read_text()
        self.assertIn('workflow_run:', text)
        self.assertIn('group: commonfield-sonar', text)
        self.assertIn('cancel-in-progress: false', text)
        self.assertIn('runs-on: ubuntu-24.04', text)
        self.assertIn('ref: ${{ github.sha }}', text)
        self.assertNotIn('pull_request_target:', text)
        self.assertNotIn('pnpm install', text)


if __name__ == '__main__':
    unittest.main()
