#!/usr/bin/env python3
"""Standalone setup and stopped-writer database + media snapshots. Python stdlib only."""

import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
SAFE_ROLE = """
SELECT CASE WHEN current_user = 'physio' AND r.rolcanlogin
 AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolinherit OR r.rolreplication OR r.rolbypassrls)
 AND pg_get_userbyid(d.datdba) = 'physio'
 AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid)
 AND NOT has_database_privilege('physio', 'postgres', 'CONNECT')
 AND NOT has_database_privilege('physio', 'template1', 'CONNECT')
 THEN 'safe' ELSE 'unsafe' END
FROM pg_roles r CROSS JOIN pg_database d
WHERE r.rolname = 'physio' AND d.datname = current_database()
"""
EMPTY_DATABASE = """
SELECT count(*) FROM (
 SELECT nspname FROM pg_namespace
 WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('information_schema', 'public')
 UNION ALL
 SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
 UNION ALL
 SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'
 UNION ALL
 SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
 UNION ALL
 SELECT oid::text FROM pg_largeobject_metadata
) objects
"""


class InstallError(Exception):
    pass


def setup():
    text = (ROOT / '.env.example').read_text()
    text = text.replace('GENERATE_AUTH_SECRET', secrets.token_hex(32))
    text = text.replace('GENERATE_POSTGRES_PASSWORD', secrets.token_hex(32))
    text = text.replace('GENERATE_POSTGRES_ADMIN_PASSWORD', secrets.token_hex(32))
    # Exclusive creation: never rotate the auth/encryption key or database password.
    fd = os.open(ROOT / '.env', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as stream:
        stream.write(text)
    print('Created private .env. Edit the CHANGE_ME fields, then run: python3 install.py check')


class Compose:
    def __init__(self, project):
        self.command = ['docker', 'compose', '--project-directory', str(ROOT),
                        '--env-file', str(ROOT / '.env'), '-f', str(ROOT / 'compose.yaml'),
                        '-p', project]

    def run(self, *args, stdin=None, stdout=None):
        # Capture diagnostics: configuration and container failures can contain secrets.
        result = subprocess.run(self.command + list(args), stdin=stdin,
                                stdout=stdout or subprocess.PIPE, stderr=subprocess.PIPE)
        if result.returncode:
            raise InstallError('Docker Compose command failed (diagnostics withheld to protect secrets). '
                               'Check Docker access, disk space and service health privately. For configuration, '
                               'set APP_DOMAIN, ACME_EMAIL, AUTH_SECRET, POSTGRES_PASSWORD, '
                               'POSTGRES_ADMIN_PASSWORD, SMTP_URL and MAIL_FROM in .env.')
        return result.stdout.decode() if result.stdout is not None else ''

    def media(self, command, **kwargs):
        return self.run('run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'api', '-ec', command, **kwargs)

    def db(self, *args, **kwargs):
        return self.run('exec', '-T', 'db', *args, **kwargs)


def validate(config):
    services = config['services']
    env = services['api']['environment']
    allowed = {'NODE_ENV', 'PORT', 'AUTH_MODE', 'ALLOW_PROXY_ENROLLMENT', 'APP_ORIGIN', 'AUTH_SECRET',
               'SMTP_URL', 'MAIL_FROM', 'ALLOW_REGISTRATION', 'CATALOGUE_EDITORS', 'DATABASE_URL',
               'MEDIA_DIR', 'AUTH_CLIENT_IP_HEADER', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME'}
    if set(env) - allowed:
        raise InstallError('Unexpected API environment keys: .env.oidc may contain only OIDC settings.')
    domain = services['proxy']['environment']['APP_DOMAIN']
    if not re.fullmatch(r'(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}', domain):
        raise InstallError('APP_DOMAIN must be a public DNS hostname, without scheme, path or port.')
    email = services['proxy']['environment']['ACME_EMAIL']
    if not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', email):
        raise InstallError('ACME_EMAIL must be a valid certificate contact email.')
    for key in ('AUTH_SECRET', 'SMTP_URL', 'MAIL_FROM'):
        if not env.get(key) or 'CHANGE_ME' in env[key] or 'GENERATE_' in env[key]:
            raise InstallError(f'Set {key} in .env before starting.')
    if len(env['AUTH_SECRET']) < 32:
        raise InstallError('AUTH_SECRET must contain at least 32 characters.')
    db_env = services['db']['environment']
    password, admin = db_env['PHYSIO_PASSWORD'], db_env['POSTGRES_PASSWORD']
    if not all(re.fullmatch(r'[a-f0-9]{64}', value) for value in (password, admin)):
        raise InstallError('POSTGRES_PASSWORD and POSTGRES_ADMIN_PASSWORD must be generated 64-character hex values.')
    if password == admin or admin in json.dumps(services['api']):
        raise InstallError('The database admin credential must be separate and must never reach the API.')
    if db_env['POSTGRES_USER'] != 'postgres' or db_env['POSTGRES_DB'] != 'postgres':
        raise InstallError('The database bootstrap administrator must be postgres, not the application role.')
    if env['DATABASE_URL'] != f'postgres://physio:{password}@db:5432/physio':
        raise InstallError('The API must use only the physio application role/database.')
    if env.get('ALLOW_REGISTRATION') not in ('true', 'false'):
        raise InstallError('ALLOW_REGISTRATION must be true or false.')
    try:
        smtp = urlsplit(env['SMTP_URL'])
        if smtp.scheme not in ('smtp', 'smtps') or not smtp.hostname:
            raise ValueError()
        oidc = [env.get(key, '').strip() for key in ('OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET')]
        if any(key in env for key in ('OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME')):
            if not all(oidc) or urlsplit(oidc[0]).scheme != 'https':
                raise InstallError('OIDC requires an HTTPS issuer, client ID and client secret together.')
            if 'OIDC_NAME' in env and not 1 <= len(env['OIDC_NAME'].strip()) <= 100:
                raise InstallError('OIDC_NAME must contain 1–100 characters, or be absent.')
    except ValueError:
        raise InstallError('SMTP_URL/OIDC_ISSUER is not a valid connection URL.') from None
    if env.get('DEV_USER_EMAIL') or env.get('PGLITE_DIR'):
        raise InstallError('Remove development-only variables from .env.')
    if env.get('AUTH_MODE') != 'builtin' or env.get('APP_ORIGIN') != f'https://{domain}':
        raise InstallError('Standalone requires built-in auth at the configured HTTPS domain.')
    if any(services[name].get('ports') for name in ('api', 'db', 'web')):
        raise InstallError('Only the proxy may publish host ports.')
    web_custom = services['web']['image'] != 'physio-playlist-web:standalone'
    api_custom = services['api']['image'] != 'physio-playlist-api:standalone'
    if web_custom != api_custom:
        raise InstallError('Set both WEB_IMAGE and API_IMAGE together to matching release digests, or leave both unset.')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def verify_role(compose):
    result = compose.db('psql', '-X', '-U', 'physio', '-d', 'physio', '-At', '-v', 'ON_ERROR_STOP=1', '-c', SAFE_ROLE)
    if result.strip() != 'safe':
        raise InstallError('Unsafe application database role/ownership. Use a fresh provisioned database; do not reuse the old superuser volume.')


def verify_snapshot(source):
    manifest = json.loads((source / 'manifest.json').read_text())
    if manifest.get('version') != 1 or set(manifest.get('sha256', {})) != {'db.dump', 'media.tar'}:
        raise InstallError('Unsupported or incomplete backup manifest.')
    for name, checksum in manifest['sha256'].items():
        if digest(source / name) != checksum:
            raise InstallError(f'Backup checksum failed: {name}')
    # The media store contains flat files, never links/devices or nested paths.
    with tarfile.open(source / 'media.tar') as archive:
        for item in archive:
            if item.name in ('.', './') and item.isdir():
                continue
            name = item.name.removeprefix('./')
            if not item.isfile() or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', name):
                raise InstallError('Unsafe media archive entry; restore refused.')


def backup(compose, destination, config):
    if destination.exists():
        raise InstallError('Backup destination already exists; choose a new directory.')
    verify_role(compose)
    running = compose.run('ps', '--status', 'running', '--services').split()
    resume = [name for name in ('api', 'proxy') if name in running]
    # Stop ingress and wait for the API to finish writes before either snapshot.
    backup_error = None
    try:
        compose.run('stop', '-t', '60', 'proxy', 'api')
        with tempfile.TemporaryDirectory(prefix='.physio-backup-', dir=destination.parent) as temp:
            target = Path(temp)
            with (target / 'db.dump').open('wb') as stream:
                compose.db('pg_dump', '-U', 'physio', '-d', 'physio', '-Fc', '--no-owner', '--no-acl', stdout=stream)
            with (target / 'media.tar').open('wb') as stream:
                compose.media('tar -C /data/media -cf - .', stdout=stream)
            manifest = {'version': 1, 'created': datetime.datetime.now(datetime.timezone.utc).isoformat(),
                        'images': {name: service['image'] for name, service in config['services'].items()},
                        'sha256': {name: digest(target / name) for name in ('db.dump', 'media.tar')}}
            (target / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
            verify_snapshot(target)
            target.rename(destination)
    except BaseException as exc:
        backup_error = exc
        raise
    finally:
        if resume:
            try:
                compose.run('start', *resume)
            except Exception:
                if backup_error is None:
                    raise
                print('Warning: could not restart services after backup error; check Docker service state.', file=sys.stderr)
    print('Consistent database + media backup created. Store it encrypted with a separate copy of .env.')


def restore(compose, source, confirmed):
    if not confirmed:
        raise InstallError('Restore requires --confirm-empty-restore and a fresh, empty target.')
    verify_snapshot(source)
    # After preflight succeeds, never restart services automatically, even on failure.
    compose.run('stop', '-t', '60', 'proxy', 'api')
    compose.run('up', '-d', '--wait', 'db')
    verify_role(compose)
    count = compose.db('psql', '-X', '-U', 'physio', '-d', 'physio', '-At', '-v', 'ON_ERROR_STOP=1', '-c', EMPTY_DATABASE).strip()
    if count != '0':
        raise InstallError('Database is not empty. Nothing restored; API and proxy remain stopped.')
    try:
        compose.media('entries=$(ls -A /data/media); test -z "$entries"')
    except InstallError:
        raise InstallError('Media is not empty or could not be inspected. Nothing restored; API and proxy remain stopped.') from None
    with (source / 'db.dump').open('rb') as stream:
        compose.db('pg_restore', '-U', 'physio', '-d', 'physio', '--exit-on-error', '--single-transaction',
                   '--no-owner', '--no-acl', stdin=stream)
    with (source / 'media.tar').open('rb') as stream:
        compose.media('umask 077; tar -C /data/media -xf -', stdin=stream)
    print('Database and media restored. API and proxy remain stopped. Verify the release and .env before starting.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', default='physio-playlist', help='Compose project/volume namespace')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('setup')
    commands.add_parser('check').add_argument('--database', action='store_true', help='also verify the live app role and ownership')
    commands.add_parser('backup').add_argument('directory', type=Path)
    restore_parser = commands.add_parser('restore')
    restore_parser.add_argument('directory', type=Path)
    restore_parser.add_argument('--confirm-empty-restore', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    if args.command == 'setup':
        setup()
        return
    if not (ROOT / '.env').exists():
        raise InstallError('Run python3 install.py setup first.')
    for name in ('.env', '.env.oidc'):
        path = ROOT / name
        if path.exists() and path.stat().st_mode & 0o077:
            raise InstallError(f'Protect credentials first: chmod 600 {name} (in deploy/standalone).')
    if re.search(r'(?m)^\s*(?:export\s+)?OIDC_[A-Z_]+\s*=', (ROOT / '.env').read_text()):
        raise InstallError('Move OIDC settings from .env to the separate private .env.oidc file.')
    compose = Compose(args.project)
    config = json.loads(compose.run('config', '--format', 'json'))
    validate(config)
    if args.command == 'check':
        if args.database:
            verify_role(compose)
            print('Live database role verified: physio owns its database without administrative privileges.')
        print('Compose and production configuration validated. Values withheld; Docker/SMTP/TLS not tested.')
        return
    # Prevent this helper from overlapping another backup/restore for these volumes.
    with (ROOT / '.maintenance.lock').open('w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise InstallError('Another standalone maintenance operation is running.') from None
        if args.command == 'backup':
            backup(compose, args.directory.resolve(), config)
        else:
            restore(compose, args.directory.resolve(), args.confirm_empty_restore)


if __name__ == '__main__':
    try:
        main()
    except (InstallError, OSError, ValueError, tarfile.TarError):
        # Never stringify arbitrary OS/tool/URL errors: some include credentials.
        error = sys.exc_info()[1]
        print(f'Error: {error}' if isinstance(error, InstallError) else
              'Error: operation failed; check file paths, permissions and backup format privately.', file=sys.stderr)
        sys.exit(1)
