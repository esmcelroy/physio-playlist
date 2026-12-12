# Physio Playlist

A hands-free physiotherapy stretch routine player built as an offline-first Progressive Web App. Build routines from your stretch library and press play: audio tones and optional spoken announcements tell you when to hold, release, switch sides, start the next set, or move to the next stretch, designed to mix cleanly alongside a podcast or music.

## Features

- **Hands-free audio player:** Schedules distinct Web Audio tones (hold, release/switch side, next set, next stretch, done) on the `AudioContext` clock with optional Web Speech announcements and Screen Wake Lock.
- **Filterable stretch library:** Tag stretches by position (sitting, standing, lying down), body area, required equipment, and left + right alternation, then filter routines by what you can do right now.
- **Shared common catalogue:** Browse a server-hosted catalogue and add stretches to your library with personal default reps and hold times while keeping descriptions, tags, and shared media synced. Operators grant curation access via `CATALOGUE_EDITORS`.
- **Photos and muted looping videos:** Attach reference media (JPEG, PNG, WebP, MP4, WebM up to 25 MiB). Shared catalogue media caches per account in IndexedDB for offline playback; personal uploads stay device-local and can override shared media.
- **Offline-first sync and backups:** Works offline as an installable PWA with account-isolated browser storage, three-way API sync on reconnect, and validated JSON backup export/import.
- **Portable authentication:** Built-in email/password accounts with email verification and password recovery (via Better Auth), optional OIDC login, and opt-in trusted-proxy header mode for forward-auth setups.

## Quick start (self-hosting)

The recommended way to deploy Physio Playlist is the standalone Docker Compose bundle in [`deploy/standalone/`](deploy/standalone/README.md), which runs the web app, API, PostgreSQL 17, persistent media storage, and Caddy with automatic HTTPS:

```sh
git clone https://github.com/esmcelroy/physio-playlist.git
cd physio-playlist/deploy/standalone
python3 install.py setup
# Edit .env with your domain, ACME email, and SMTP settings
python3 install.py check
docker compose -p physio-playlist build --pull
docker compose -p physio-playlist up -d --no-build --wait
python3 install.py check --database
```

Prebuilt multi-architecture container images (`linux/amd64`, `linux/arm64`) are also published to GitHub Container Registry:

- Web: `ghcr.io/esmcelroy/physio-playlist`
- API: `ghcr.io/esmcelroy/physio-playlist-api`

Release tags (`v*`) publish `:<tag>` and `:latest`; commits on `main` publish `:sha-<commit>`. See [`deploy/standalone/README.md`](deploy/standalone/README.md) for image pinning, upgrades, and consistent database + media backup/restore commands.

## Local development

Requires Node.js 24+ (and Python 3.11+ for standalone packaging tests). No external PostgreSQL server is needed: development and tests use embedded PGlite.

```sh
npm install
npm run dev:api   # API on :3000 with embedded PGlite in .data/ (signed in as dev@localhost, a catalogue editor)
npm run dev       # Vite dev server on :5173 (proxies /api to :3000)
```

To test built-in signup, email verification, and password recovery locally, start a local SMTP catcher such as Mailpit on port `1025` and run `npm run dev:auth` instead of `npm run dev:api`.

### Checks and tests

```sh
npm run check           # svelte-check + TypeScript (app, node, server)
npm test                # Vitest unit and API integration tests (in-memory PGlite)
npm run test:standalone # Standalone installer and Compose packaging checks
npm run build           # Production static PWA build in dist/
```

## Documentation

- [Standalone Installation Guide](deploy/standalone/README.md): Docker Compose setup, TLS, upgrades, and backup/restore
- [Configuration & Authentication](docs/configuration.md): Environment variables, built-in auth, optional OIDC, and trusted-proxy migration
- [Media, Offline Storage & Database Safeguards](docs/media-and-storage.md): Shared media storage, account-isolated offline copies, limits, and SQL privilege separation

## Tech stack

- **Frontend:** Svelte 5, TypeScript, Vite, `vite-plugin-pwa`, Web Audio API, IndexedDB + `localStorage`
- **Backend:** Hono on Node.js 24 (native TypeScript type stripping), Drizzle ORM, PostgreSQL 17 (embedded PGlite in dev/tests), Better Auth, Zod

## License

[MIT](LICENSE)
