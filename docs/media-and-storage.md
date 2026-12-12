# Media, Offline Storage, and Database Safeguards

## Server-side catalogue media

Set `MEDIA_DIR` to a persistent directory writable by the API user (UID 1000 in the container image), such as `/data/media`, and mount a persistent volume there. Production uploads remain disabled when `MEDIA_DIR` is unset. Development defaults to `.data/media`. An explicitly configured but unusable directory fails startup. Keep `MEDIA_DIR` outside any web server document root so files are served only through the authenticated API.

Catalogue editors (`CATALOGUE_EDITORS`) upload, replace, and remove shared media from **Stretches → Common library → Edit**. Save a new stretch before uploading; media changes apply immediately, separately from the stretch metadata's Save/Cancel controls.

- **Allowed formats and size:** JPEG, PNG, WebP, MP4, and WebM up to 25 MiB per file. Format is validated from binary magic bytes, never the filename or `Content-Type` header; SVG and HTML uploads are rejected.
- **Access and streaming:** Reads require a signed-in account and support HTTP byte ranges (`Range` / `HEAD`) for video seeking. Writes require a catalogue editor.
- **Revisions and caching:** Each upload receives an immutable revision key. Replacement, removal, and stretch deletion clean up the previous server file. After syncing metadata, clients download referenced common media into account-scoped IndexedDB for offline playback. Personal device uploads stay local and take precedence over shared media on that device.
- **Backups and replicas:** Back up PostgreSQL **and** `MEDIA_DIR` together with catalogue writes stopped, and restore both before restarting the API. Multiple API replicas sharing one database must mount the same shared media directory; otherwise run one replica. Uncertain database commit acknowledgements retain uploaded files to avoid deleting live media; during stopped maintenance, unreferenced files can be identified by comparing filenames in `MEDIA_DIR` against `stretches.media_key`. S3-compatible object storage is not implemented in this version.

## Offline copies and account isolation

The app verifies `/api/me` before opening a private library or syncing. Each account's library, settings, sync history, and IndexedDB media live in separate storage namespaces keyed by user UUID. Requests send `X-Physio-User`, and the API rejects requests whose authenticated user no longer matches that ID.

- **Explicit offline unlock:** When the server cannot be reached, opening the last account's cached library requires an explicit offline unlock. This is a convenience for trusted devices, not encryption or authentication: anyone with access to the browser profile can read its saved data.
- **Locking vs. signing out:** **Settings → Lock library on this device** locks the local view without deleting unsynced changes. An expired or rejected session locks the library rather than silently falling back to offline mode. Reconnecting re-verifies identity before resuming sync.
- **Pre-account local data:** Libraries saved by older single-user versions have no recorded owner and are never attached to an account automatically. Already-synced data returns from the server; to recover unsynced edits or local media, use **Settings → Backup → Download previous device backup** and import it only into the account it belongs to.

## Storage, backup, and request limits

| Resource | Limit |
| --- | --- |
| Stretches per account (personal + added common) | 1,000 |
| Shared catalogue stretches | 1,000 |
| Routines per account | 200 |
| Items per routine | 200 |
| Expanded playback timeline | 10,000 steps / 24 hours |
| General API JSON body | 256 KiB |
| Auth endpoint request body | 16 KiB |
| Shared or personal media file | 25 MiB |
| JSON backup import | 160 MiB UTF-8 JSON, 1,000 media files, 100 MiB decoded media total |

Quotas serialize concurrent growth while still permitting edits to existing items at quota. Configure reverse-proxy upload limits consistently with the 25 MiB media limit and 256 KiB JSON limit.

Backup imports validate the full schema, identifiers, references, work limits, and binary media signatures locally (never fetching supplied URLs) before replacing anything. Imported files stage under fresh IDs so a storage-quota error or account switch leaves the existing library and media intact.

If a saved device copy fails validation, the app preserves it untouched, pauses sync, and presents a recovery screen to download the raw copy (with referenced local media), import a validated backup, or discard the invalid copy and reload from the server (resetting the merge baseline so deletions never propagate).

## Database privileges and upgrades

Generated Drizzle migrations add numeric bounds and reference-side indexes. At startup, the API also installs deferred cross-table integrity constraints and audits existing references and active care relationships:

- A treating clinician must be `physio` staff in that clinic (`admin` alone does not qualify), while ended care history can outlive staff departure.
- Invalid preexisting data aborts startup rather than silently deleting or rewriting rows. Rehearse upgrades against a restored copy before production and retain a matched database/media rollback pair.

The standalone bundle provisions a non-superuser `physio` application role that owns only the `physio` database and its `public` schema, separate from the `postgres` bootstrap administrator.

For stricter SQL-level privilege separation, provision a DML-only runtime role for `DATABASE_URL` and a schema-owner role for `MIGRATION_DATABASE_URL`:

- Grant the runtime role only schema `USAGE` and `SELECT`/`INSERT`/`UPDATE`/`DELETE` on application tables; exclude `db_integrity_guard`, migration metadata, and owner-only helper functions.
- Do not grant `CREATE`, `TRUNCATE`, role membership, or trigger ownership. The narrow `physio_begin_scoped_write()` function remains callable by runtime writers to acquire the integrity lock.
- The owner pool closes before serving HTTP requests, though its URL remains in the API process environment; moving migrations into a dedicated job is a further operator choice. PostgreSQL TLS and row-level security are not configured by the app itself and should be reviewed at the infrastructure layer.

The static web image serves a same-origin CSP permitting local image/video blobs, denies framing and active objects, and sets `Referrer-Policy: no-referrer`. The standalone Caddy proxy adds HSTS; verify equivalent headers and token-safe logging when using a different ingress.
