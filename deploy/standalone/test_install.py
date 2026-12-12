"""Public CLI/files and real Compose checks; no Docker daemon or mocked daemon."""

import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parent
HAS_COMPOSE = shutil.which('docker') and subprocess.run(
    ['docker', 'compose', 'version'], capture_output=True).returncode == 0


class InstallationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for name in ('install.py', 'compose.yaml', '.env.example', '.env.oidc.example', 'init-db.sh'):
            shutil.copy(SOURCE / name, self.root)
        self.environment = {'PATH': os.environ['PATH']}

    def cli(self, *args):
        return subprocess.run([sys.executable, str(self.root / 'install.py'), *args],
                              cwd=self.root, env=self.environment, capture_output=True, text=True)

    def configured(self):
        result = self.cli('setup')
        self.assertEqual(result.returncode, 0, result.stderr)
        path = self.root / '.env'
        text = path.read_text()
        for old, new in {'CHANGE_ME_DOMAIN': 'physio.example.org', 'CHANGE_ME_ACME_EMAIL': 'operator@example.org',
                         'CHANGE_ME_SMTP_URL': 'smtps://mail.example.org:465',
                         'CHANGE_ME_MAIL_FROM': 'Physio <noreply@example.org>'}.items():
            text = text.replace(old, new)
        path.write_text(text)
        return path

    def compose_config(self):
        result = subprocess.run(['docker', 'compose', '--env-file', '.env', '-f', 'compose.yaml',
                                 '-p', 'packaging-test', 'config', '--format', 'json'],
                                cwd=self.root, env=self.environment, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, 'Compose rejected the isolated fixture; output withheld.')
        return json.loads(result.stdout)

    def oidc(self, text):
        path = self.root / '.env.oidc'
        path.write_text(text)
        path.chmod(0o600)

    def snapshot(self, name='./revision.jpg', kind=tarfile.REGTYPE):
        backup = self.root / 'snapshot'
        backup.mkdir(exist_ok=True)
        (backup / 'db.dump').write_bytes(b'database fixture, not a real pg_dump')
        with tarfile.open(backup / 'media.tar', 'w') as archive:
            item = tarfile.TarInfo(name)
            item.type = kind
            item.size = 3 if kind == tarfile.REGTYPE else 0
            item.linkname = '/etc/passwd' if kind == tarfile.SYMTYPE else ''
            archive.addfile(item, io.BytesIO(b'jpg') if item.size else None)
        checksums = {name: hashlib.sha256((backup / name).read_bytes()).hexdigest()
                     for name in ('db.dump', 'media.tar')}
        (backup / 'manifest.json').write_text(json.dumps({'version': 1, 'sha256': checksums}))
        return backup

    def test_setup_creates_private_distinct_secrets_without_disclosing_or_overwriting(self):
        result = self.cli('setup')
        self.assertEqual(result.returncode, 0, result.stderr)
        path = self.root / '.env'
        original = path.read_bytes()
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        secrets = re.findall(r'^(?:AUTH_SECRET|POSTGRES_PASSWORD|POSTGRES_ADMIN_PASSWORD)=([a-f0-9]{64})$',
                             original.decode(), re.MULTILINE)
        self.assertEqual(len(set(secrets)), 3)
        self.assertNotIn('GENERATE_', original.decode())
        for secret in secrets:
            self.assertNotIn(secret, result.stdout + result.stderr)
        self.assertNotEqual(self.cli('setup').returncode, 0)
        self.assertEqual(path.read_bytes(), original)
        self.assertFalse((self.root / '.env.oidc').exists())

    def test_missing_installation_and_insecure_files_fail_clearly(self):
        result = self.cli('check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('setup first', result.stderr)
        self.configured().chmod(0o644)
        result = self.cli('check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('chmod 600 .env', result.stderr)

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_real_compose_has_separate_admin_and_app_credentials_and_no_default_oidc(self):
        self.configured()
        result = self.cli('check')
        self.assertEqual(result.returncode, 0, result.stderr)
        config = self.compose_config()
        services = config['services']
        api, db = services['api']['environment'], services['db']['environment']
        self.assertEqual(db['POSTGRES_USER'], 'postgres')
        self.assertEqual(db['POSTGRES_DB'], 'postgres')
        self.assertNotEqual(db['POSTGRES_PASSWORD'], db['PHYSIO_PASSWORD'])
        self.assertEqual(api['DATABASE_URL'], f"postgres://physio:{db['PHYSIO_PASSWORD']}@db:5432/physio")
        self.assertNotIn(db['POSTGRES_PASSWORD'], json.dumps(services['api']))
        self.assertNotIn('POSTGRES_PASSWORD', api)
        self.assertNotIn('POSTGRES_ADMIN_PASSWORD', api)
        self.assertEqual(api['AUTH_MODE'], 'builtin')
        self.assertEqual(api['ALLOW_PROXY_ENROLLMENT'], 'false')
        self.assertEqual(api['APP_ORIGIN'], 'https://physio.example.org')
        self.assertEqual(api['AUTH_CLIENT_IP_HEADER'], 'X-Physio-Client-IP')
        self.assertFalse(any(key.startswith('OIDC_') for key in api))
        self.assertEqual(set(config['volumes']), {'postgres', 'media', 'caddy_data', 'caddy_config'})
        self.assertEqual(len(services['proxy']['ports']), 2)
        self.assertFalse(any(services[name].get('ports') for name in ('api', 'db', 'web')))
        self.assertTrue(all('healthcheck' in services[name] for name in ('web', 'api', 'db')))
        for secret in (db['POSTGRES_PASSWORD'], db['PHYSIO_PASSWORD'], api['AUTH_SECRET']):
            self.assertNotIn(secret, result.stdout + result.stderr)

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_optional_private_oidc_complete_partial_empty_and_wrong_file(self):
        env = self.configured()
        self.oidc('OIDC_NAME=\n')
        result = self.cli('check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('OIDC requires', result.stderr)
        self.oidc('OIDC_ISSUER=https://identity.example.org\nOIDC_CLIENT_ID=physio\nOIDC_CLIENT_SECRET=fixture\n')
        result = self.cli('check')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.compose_config()['services']['api']['environment']['OIDC_CLIENT_ID'], 'physio')
        (self.root / '.env.oidc').chmod(0o644)
        self.assertIn('chmod 600 .env.oidc', self.cli('check').stderr)
        env.write_text(env.read_text() + '\nOIDC_ISSUER=https://identity.example.org\n')
        (self.root / '.env.oidc').unlink()
        self.assertIn('Move OIDC settings', self.cli('check').stderr)

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_admin_cannot_be_forwarded_via_oidc_and_passwords_must_differ(self):
        env = self.configured()
        text = env.read_text()
        app = re.search(r'^POSTGRES_PASSWORD=(.+)$', text, re.MULTILINE)[1]
        admin = re.search(r'^POSTGRES_ADMIN_PASSWORD=(.+)$', text, re.MULTILINE)[1]
        env.write_text(text.replace('POSTGRES_ADMIN_PASSWORD=' + admin, 'POSTGRES_ADMIN_PASSWORD=' + app))
        self.assertIn('admin credential must be separate', self.cli('check').stderr)
        env.write_text(text)
        self.oidc('POSTGRES_ADMIN_PASSWORD=not-allowed\n')
        self.assertIn('only OIDC settings', self.cli('check').stderr)
        self.oidc("OIDC_ISSUER=https://identity.example.org\nOIDC_CLIENT_ID=physio\nOIDC_CLIENT_SECRET=${POSTGRES_ADMIN_PASSWORD}\n")
        self.assertIn('admin credential must be separate', self.cli('check').stderr)

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_required_configuration_closed_registration_and_literal_smtp_credentials(self):
        env = self.configured()
        text = env.read_text()
        env.write_text(text.replace('APP_DOMAIN=physio.example.org', 'APP_DOMAIN='))
        self.assertNotEqual(self.cli('check').returncode, 0)
        env.write_text(text.replace('ALLOW_REGISTRATION=true', 'ALLOW_REGISTRATION=false')
                       .replace('smtps://mail.example.org:465', 'smtps://user:p%40ss$word@mail.example.org:465')
                       .replace('CATALOGUE_EDITORS=', 'CATALOGUE_EDITORS=editor@example.org'))
        result = self.cli('check')
        self.assertEqual(result.returncode, 0, result.stderr)
        api = self.compose_config()['services']['api']['environment']
        self.assertEqual(api['ALLOW_REGISTRATION'], 'false')
        self.assertEqual(api['CATALOGUE_EDITORS'], 'editor@example.org')
        self.assertIn('$word', api['SMTP_URL'])

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_published_images_must_be_set_together(self):
        env = self.configured()
        base = env.read_text()
        env.write_text(base + '\nWEB_IMAGE=ghcr.io/example/physio-playlist@sha256:0000\n')
        result = self.cli('check')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('WEB_IMAGE and API_IMAGE', result.stderr)
        env.write_text(base + '\nWEB_IMAGE=ghcr.io/example/physio-playlist@sha256:0000\n'
                       'API_IMAGE=ghcr.io/example/physio-playlist-api@sha256:1111\n')
        result = self.cli('check')
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_restore_refuses_without_opt_in_and_rejects_corruption_before_container_access(self):
        self.configured()
        snapshot = self.snapshot()
        result = self.cli('restore', str(snapshot))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--confirm-empty-restore', result.stderr)
        (snapshot / 'db.dump').write_bytes(b'changed')
        result = self.cli('restore', str(snapshot), '--confirm-empty-restore')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('checksum failed: db.dump', result.stderr)

    @unittest.skipUnless(HAS_COMPOSE, 'Docker Compose CLI not installed')
    def test_restore_refuses_unsafe_media_archives_before_container_access(self):
        self.configured()
        for name, kind in [('../escape', tarfile.REGTYPE), ('/absolute', tarfile.REGTYPE),
                           ('./nested/file', tarfile.REGTYPE), ('./link', tarfile.SYMTYPE)]:
            with self.subTest(name=name):
                snapshot = self.snapshot(name, kind)
                result = self.cli('restore', str(snapshot), '--confirm-empty-restore')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Unsafe media archive entry', result.stderr)
                self.assertFalse((self.root / 'escape').exists())


if __name__ == '__main__':
    unittest.main()
