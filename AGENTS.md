# Agent Instructions

This project uses **bd** (beads) for issue tracking. Run `bd prime` for workflow context; `bd ready` lists available work.

This repository and its beads are public. Never put a specific deployment, private hostnames, emails, internal infrastructure or operator notes in beads, commits or docs; track that work in the deployment's own repository.

## Commands

```sh
npm run dev     # Vite dev server on :5173 (forwards /api to :3000)
npm run dev:api # API on :3000 with embedded PGlite in .data/, signed in as dev@localhost, a catalogue editor
npm run dev:auth # built-in login; needs a local SMTP catcher, see README
npm run check   # svelte-check + tsc
npm test        # vitest (timeline logic, API against in-memory PGlite)
npm run test:standalone # installation CLI/Compose packaging checks
npm run db:generate -- --name <change>  # new migration after editing server/src/schema.ts
npm run build   # static PWA in dist/
```

## Layout

- `src/lib/timeline.ts`: turns a routine into timed hold/rest steps with cues. Pure and unit tested; keep playback logic here.
- `src/lib/player.svelte.ts`: plays a timeline on the AudioContext clock.
- `src/lib/account.svelte.ts`: resolves identity before opening account-scoped localStorage/IndexedDB or syncing. Keep account-change cancellation intact. An explicit offline unlock opens only the last trusted device copy and never authorizes API requests.
- `src/lib/db.svelte.ts`: account library in localStorage; `src/lib/media.ts`: personal media and downloaded catalogue media in account-scoped IndexedDB. `src/lib/backup.ts` validates bounded imports before staging; invalid saved libraries stay preserved behind the recovery gate.
- `src/lib/sync.ts`: three-way merge of the local library with the API (pure, tested against the real API in `server/src/sync.test.ts`); `src/lib/sync.svelte.ts` runs it on load, after edits, on reconnect and on reopen. The device stays the source of truth, so the app and player work offline. Personal media is not synced; shared catalogue media is downloaded for offline use. Stretches with `common: true` are library entries for catalogue stretches (`src/views/CommonLibrary.svelte`): only reps and hold are the user's, and they sync through `/api/library`; the catalogue fields always come from the server.
- `server/src/schema.ts`: Postgres schema (Drizzle). Migrations in `server/migrations/` are generated, never hand-edited, and run at API startup. `server/src/db.ts` installs/audits deferred scope constraints. Call `beginScopedWrite(tx)` before explicit quota/advisory or row locks in scoped write transactions; see its lock-order contract.
- `server/src/app.ts`: Hono `/api` routes. Built-in Better Auth accounts are the default (`server/src/auth.ts`, configuration in `server/src/config.ts`). Optional OIDC never auto-links by email. Only explicit `AUTH_MODE=trusted-proxy` accepts ingress identity headers; that mode requires an ingress-only API and overwritten `Remote-*` headers. Development mode/`DEV_USER_EMAIL` are forbidden in production. `CATALOGUE_EDITORS` lists catalogue editors; `MEDIA_DIR` opts into persistent authenticated catalogue-media storage. See `docs/configuration.md` for enrollment and cutover, never switch live authentication implicitly.
- `src/views/`: screens. Styles follow the Google Stitch "Physio Playlist" design system (tokens in `src/app.css`).

## Deployment

CI (`.github/workflows/ci.yml`) checks, tests and builds every push and PR. On `main` it publishes multi-arch (`linux/amd64`, `linux/arm64`) `ghcr.io/esmcelroy/physio-playlist` (web) and `ghcr.io/esmcelroy/physio-playlist-api` as `:sha-<commit>`, and on `v*` version tags also publishes `:<tag>` and `:latest`.

`deploy/standalone/README.md` documents the standalone Docker Compose/Caddy/PostgreSQL installation bundle. Existing trusted-proxy deployments must explicitly retain `AUTH_MODE=trusted-proxy` unless a login cutover is approved. Media requires a persistent UID-1000-writable volume and paired database/media backups.
