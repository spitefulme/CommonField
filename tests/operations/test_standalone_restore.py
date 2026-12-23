"""Run with python3 -B -S tests/operations/test_standalone_restore.py -v."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[2]


class StandaloneEntrypointTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='commonfield-restore-test-')
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name).resolve()
        (root / 'backup').mkdir(mode=0o700)
        (root / 'docker').write_text('#!/bin/sh\nprintf called > "$DOCKER_TRIPWIRE"\nexit 93\n')
        (root / 'docker').chmod(0o700)
        self.marker = root / 'docker-called'
        self.env = {**os.environ, 'PATH': f'{root}:{os.environ["PATH"]}',
                    'DOCKER_TRIPWIRE': str(self.marker), 'COMPOSE_FILE': str(SOURCE / 'compose.yaml'),
                    'COMPOSE_PROJECT_NAME': 'syntheticrestoreunit', 'COMPOSE_PATH_SEPARATOR': ':',
                    'COMMONFIELD_VERIFIED_IMAGE_ID': 'sha256:' + 'a' * 64,
                    'BACKUP': str(root / 'backup'), 'MAINTENANCE_RUN': str(root / 'attempt')}
        for k in ('COMMONFIELD_STANDALONE_SYNTHETIC_RESTORE', 'COMMONFIELD_STANDALONE_MANIFEST_SHA256'):
            self.env.pop(k, None)

    def refuse(self, expected, **settings):
        result = subprocess.run(['./scripts/maintenance.sh', 'restore-load-standalone-v1'],
                                cwd=SOURCE, env={**self.env, **settings},
                                text=True, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 1, result)
        self.assertIn(expected, result.stderr)
        self.assertFalse(self.marker.exists())

    def test_requires_synthetic_acknowledgement_before_docker(self):
        self.refuse('synthetic-only acknowledgement required')

    def test_requires_literal_trusted_sha256_before_docker(self):
        self.refuse('invalid trusted backup manifest pin', COMMONFIELD_STANDALONE_SYNTHETIC_RESTORE='1',
                    COMMONFIELD_STANDALONE_MANIFEST_SHA256='A' * 64)

    def test_rejects_unbound_backup_pin_even_with_valid_shape(self):
        import json
        attempt = Path(self.env['MAINTENANCE_RUN'] + '.restore-preflight')
        attempt.mkdir(mode=0o700)
        receipt = attempt / 'installation'
        receipt.write_text(json.dumps({'manifest': 'b'*64}))
        receipt.chmod(0o600)
        self.refuse('backup differs from independently recorded manifest',
                    COMMONFIELD_STANDALONE_SYNTHETIC_RESTORE='1', COMMONFIELD_STANDALONE_MANIFEST_SHA256='a'*64)


if __name__ == '__main__':
    unittest.main()
