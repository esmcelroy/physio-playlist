# Agent Instructions

This project uses **bd** (beads) for issue tracking. Run `bd prime` for workflow context; `bd ready` lists available work.

## Commands

```sh
npm run dev     # Vite dev server on :5173
npm run dev:api # API on :3000 with embedded PGlite in .data/, signed in as dev@localhost
npm run check   # svelte-check + tsc
npm test        # vitest (timeline logic, API against in-memory PGlite)
npm run db:generate -- --name <change>  # new migration after editing server/src/schema.ts
npm run build   # static PWA in dist/
```

## Layout

- `src/lib/timeline.ts`: turns a routine into timed hold/rest steps with cues. Pure and unit tested; keep playback logic here.
- `src/lib/player.svelte.ts`: plays a timeline on the AudioContext clock.
- `src/lib/db.svelte.ts`: library in localStorage; `src/lib/media.ts`: photos/videos in IndexedDB.
- `server/src/schema.ts`: Postgres schema (Drizzle). Migrations in `server/migrations/` are generated, never hand-edited, and run at API startup.
- `server/src/app.ts`: Hono `/api` routes. The user is identified by the `Remote-Email` header Traefik sets from Authelia, so the API must only be reachable through that ingress. `DEV_USER_EMAIL` is for local development only.
- `src/views/`: screens. Styles follow the Google Stitch "Physio Playlist" design system (tokens in `src/app.css`).

## Deployment

CI (`.github/workflows/ci.yml`) checks, tests and builds every push and PR. On `main` it publishes `ghcr.io/esmcelroy/physio-playlist:latest` and `:sha-<commit>`.

Production runs on pazuzu from the `esmcelroy/homelab` repo (`manifests/apps/physio-playlist/`), behind Authelia forward-auth at https://physio.esmcelroy.ca. Production pins an image by digest; bump it there to release.
