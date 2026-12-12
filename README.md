# Physio Playlist

Assemble physio stretches into routines and play them hands-free: a beep (and optional spoken cue) tells you when to hold, release, switch sides, start the next set, or move to the next stretch, so you can run through it with a podcast playing.

- Stretches are tagged by position (sitting, standing, lying down), body area, equipment, and left + right; the filter narrows by any of them. Sided stretches alternate left/right within each set.
- Stretches > Common library lists the shared catalogue; adding one puts it in your library with your own default reps and hold, while its name, tags and notes stay in sync with the catalogue. People listed in the API's `CATALOGUE_EDITORS` (comma-separated emails) can add, edit and delete catalogue stretches there.
- Routines set sets, reps, hold, and rest per stretch, plus get-ready, between-set, and between-stretch times.
- Each stretch can have a photo or video, shown in the player with videos muted. Common-library media lives on the server and is cached per account for offline use. Personal uploads stay in IndexedDB and can override shared media on that device.
- Data is stored in the browser (localStorage + IndexedDB) and syncs to your account through the API when online; the app and player keep working offline. A JSON backup in Settings includes personal media; shared media requires the operator's server backup.
- Installable as a PWA and works offline.

## Standalone installation

Use the [standalone Docker Compose bundle](deploy/standalone/README.md) for a new
installation with its own PostgreSQL database, persistent media, HTTPS entry point
and built-in accounts. It does not depend on external reverse-proxy authentication
or pre-existing cluster infrastructure. The bundle includes secret generation,
configuration validation, upgrade and backup/restore commands. Existing
trusted-proxy installations should follow the migration process below instead of
starting a second database for existing users.

## Accounts and offline copies

New installations default to built-in email/password accounts, implemented with
Better Auth. Users verify their email before signing in. Passwords must contain
12–128 characters; password reset links last 30 minutes and work once. A successful
reset revokes all existing sessions without changing the user ID or library.
Signup and recovery responses do not disclose whether an email is registered.
Settings provides **Sign out**, which ends the server session, separately from
**Lock library on this device**, which only locks the local view.

### Configure authentication before starting the API

Serve the web app and `/api` on the same origin. Route `/api/*`, including auth
callbacks, to the API service. In production, set these variables through your
deployment's secret/environment configuration, never in committed files:

| Variable | Purpose |
| --- | --- |
| `AUTH_MODE` | `builtin` (default), `trusted-proxy`, or development-only `development`. |
| `APP_ORIGIN` | Public origin such as `https://physio.example.org`, without a path. Required for built-in production auth. HTTPS is required in production. |
| `AUTH_SECRET` | A persistent cryptographically random secret of at least 32 characters. Use the same secret across API replicas. Required in production. |
| `SMTP_URL` | SMTP connection URL for verification and recovery mail. Use `smtps://` or a server supporting STARTTLS; TLS is required in production. URL-encode credentials. |
| `MAIL_FROM` | Sender address accepted by the SMTP server. Required for built-in production auth. |
| `ALLOW_REGISTRATION` | `true` (default) permits verified self-registration; `false` disables signup while retaining login and recovery for existing built-in accounts. |
| `AUTH_CLIENT_IP_HEADER` | Optional single client-IP header that your ingress **overwrites**. Configure it only if the API cannot be reached around that ingress. Otherwise auth requests share a rate-limit bucket; untrusted forwarding headers are ignored. |
| `DATABASE_URL` | PostgreSQL connection URL, required in production as before. |
| `MIGRATION_DATABASE_URL` | Optional schema-owner connection used only during startup migrations, integrity installation and audit. The returned runtime pool uses `DATABASE_URL`. See database privileges below before enabling it. |
| `ALLOW_PROXY_ENROLLMENT` | Temporary migration flag, default `false`. Only allowed in `trusted-proxy` mode with an explicit `APP_ORIGIN`. Disable it after enrollment and before enabling built-in login. |

Auth endpoints have database-backed rate limits and a 16 KiB request-body limit.
Do not log auth request bodies, cookies, or recovery/verification URLs (tokens can
appear in paths as well as query strings) at the reverse proxy or mail server.
The web image disables access logs to avoid recording entry-page recovery tokens.
Back up the database and retain `AUTH_SECRET`
securely. The additive migration runs at API startup and preserves existing user
UUIDs and their data; back up the database before upgrading.

### Keep an existing trusted-proxy login

**Set `AUTH_MODE=trusted-proxy` before upgrading an installation behind
forward-auth.** This keeps proxy login and existing user IDs;
it does not require SMTP or `AUTH_SECRET`. The ingress must overwrite `Remote-Email`
and `Remote-Name` and prevent direct access to the API. Built-in mode ignores these
identity headers. There is no automatic fallback between authentication modes.

Proxy-only users cannot gain a password login by registering the same email or
requesting a reset. Enabling OIDC does not automatically migrate or link them
either. Use the explicitly authenticated enrollment bridge before cutover.

### Migrate existing trusted-proxy users without replacing their accounts

1. Back up the current database, media directory and deployment configuration.
   Keep the same database, origin, catalogue-editor list and media directory
   throughout migration; do not export/import into newly registered users.
2. Keep `AUTH_MODE=trusted-proxy`. Set the exact public `APP_ORIGIN` and temporarily
   enable `ALLOW_PROXY_ENROLLMENT=true`. Keep the API reachable only through the
   existing ingress that overwrites identity headers. This uses the current
   proxy session as ownership proof; it does not independently force fresh MFA.
   Apply a reauthentication/two-factor policy at the identity proxy for the
   enrollment route if your deployment requires fresh proof for this action.
3. Each user signs in through the identity proxy and opens **Settings → Add a
   password login**. The server selects the account from the trusted identity,
   requires a same-origin JSON request bound to that account, and adds a Better Auth
   password to its existing UUID. The form never accepts a target email or user ID.
   It cannot replace an existing password. Requests are limited to five attempts
   per account per minute. Clinic relationships, roles, routines and offline
   storage namespaces stay attached to the same user.
4. Confirm that every account which needs password access has enrolled. An
   operator can check readiness with this read-only query; it returns no hashes:

   ```sql
   SELECT u.id, u.email,
          EXISTS (SELECT 1 FROM auth_accounts a
                  WHERE a.user_id = u.id AND a.provider_id = 'credential') AS password_added
   FROM users u ORDER BY u.email;
   ```

5. During a maintenance window, stop the API before changing modes; do not run
   mixed proxy and built-in replicas against the database during cutover. Set
   `ALLOW_PROXY_ENROLLMENT=false` (or remove it), set `AUTH_MODE=builtin`, and
   configure persistent `AUTH_SECRET`, SMTP and `MAIL_FROM` with the same
   `APP_ORIGIN`. Start with `ALLOW_REGISTRATION=false`. Remove the proxy's
   forward-auth requirement for this app's web/API routes so users can reach the
   built-in login; keep HTTPS and API network isolation. The enrollment endpoint
   is disabled in built-in mode, which ignores `Remote-*` identity headers.
6. Verify password login, the same library and roles, offline reopening, sync,
   media and password recovery before opening registration. Add optional OIDC
   only after cutover, then let authenticated users explicitly link it in
   Settings. An un-enrolled proxy account stays inaccessible to password login
   and recovery until it completes enrollment.

To roll back authentication, stop the API, restore the previous trusted-proxy
ingress and `AUTH_MODE=trusted-proxy`, unset any `OIDC_*` configuration, and restart
against the **current** database and media. Do not restore an older database just
to switch auth modes; that would lose subsequent edits. Enrolled passwords remain
stored but unused in proxy mode, so cutover can be retried. Enable the enrollment
flag again only if more users must enroll. Native-only accounts created after
cutover will temporarily lack their login method during a proxy rollback; keep
registration closed until the migration is accepted.

### Add optional OIDC login

Keep `AUTH_MODE=builtin` to offer both password login and an external identity
provider. OIDC is disabled unless configured. Set all of `OIDC_ISSUER`,
`OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`; optionally set `OIDC_NAME` for the login
button's label. Partial configuration fails startup. Production issuers must use
HTTPS; loopback HTTP is allowed only outside production.

Configure a confidential authorization-code client at the provider, supporting
PKCE S256 and `client_secret_post` token authentication. Discovery must expose
authorization, token and JWKS endpoints. Request `openid email profile` and include
`sub`, `email`, and boolean `email_verified: true` in signed ID tokens. Providers
that supply only userinfo, no ID token, or an unverified email are rejected.

After configuring the API, read `/api/auth-config`. It exposes only a provider
`oidc.id` and display name, never credentials. Register the exact redirect URI
`APP_ORIGIN/api/auth/callback/<oidc.id>` at the provider. The ID is `oidc-` followed
by the SHA-256 hex digest of the exact `OIDC_ISSUER`, including any trailing slash.
Changing the issuer deliberately creates a different identity namespace; plan a
migration before changing it on an existing installation. Stored OAuth access
and refresh tokens are encrypted with `AUTH_SECRET`; ID tokens are discarded
after verification. Retain the secret securely alongside backups.

OIDC accounts use issuer plus subject as their identity. A matching email never
merges accounts. An already-signed-in user can explicitly link an external login
from Settings using the same verified email address. A normal external sign-in
does not link to an existing browser session. `ALLOW_REGISTRATION=false` blocks
new OIDC users as well as password signup, while existing logins still work.
App sign-out ends the app session and leaves the provider session intact. Recover
an external-only account at its provider; password recovery does not enroll it
into a new password login.

## Server-side catalogue media

Set `MEDIA_DIR` to a persistent directory writable by the API user (UID 1000 in
the image), such as `/data/media`, and mount a persistent volume there. Production
uploads stay disabled when `MEDIA_DIR` is unset, preserving deployments without a
media volume. Development defaults to `.data/media`. An explicitly configured but
unusable directory fails startup. Keep this directory outside the web server's
document root; files must pass through the authenticated API.

Catalogue editors can upload, replace and remove media from **Stretches → Common
library → Edit**. Save a new stretch before uploading. Media changes apply
immediately, separately from the stretch metadata's Save/Cancel controls.
Supported signatures are JPEG, PNG, WebP, MP4 and WebM, at most 25 MiB per file.
The API rejects active SVG/HTML uploads and chooses Content-Type from the bytes,
not the filename. Reads require a signed-in account; writes require a catalogue
editor. Video reads support byte ranges. Configure the ingress upload limit to
allow the same size, and use volume capacity/quotas to limit aggregate disk usage.

Each upload gets an immutable revision key. Replacement/removal cleans up the
old server file, and deleting the common stretch removes its media. A completed
metadata sync downloads referenced common media into that account's IndexedDB
cache for later playback. Media is available offline only after download; browser
quota or storage eviction can prevent retaining a copy. Personal media stays
device-local and takes precedence over shared media.

Back up the database **and** `MEDIA_DIR` together with catalogue writes stopped;
restore both before restarting the API. A database-only restore cannot recover
the files. If multiple API replicas serve one database, all must share the same
media directory; otherwise use one replica. A crash or uncertain database result
can leave an unreachable file; uncertain commits retain files to avoid deleting
media that may already be live. During stopped maintenance,
unreferenced files can be identified by comparing filenames with
`stretches.media_key`; do not prune during uploads. S3-compatible storage is not
implemented in this filesystem-backed version.

## Storage and request safety

An account can store 1,000 combined personal/common-library stretches and 200
routines, with at most 200 items in each routine. The shared catalogue also has a
1,000-stretch limit. Quotas serialize concurrent growth; existing entries remain
editable at quota. General API JSON requests are limited to 256 KiB before parsing;
authentication requests retain their smaller 16 KiB limit. Media uploads have the
separate 25 MiB limit above. Configure ingress limits consistently.

Playback rejects routines exceeding 10,000 expanded steps or 24 hours before
allocating a timeline. The editor explains the limit and disables playback until
the routine fits. These limits also apply to API writes and backup imports.

Backup imports validate the entire library, identifiers, references, settings and
work limits before replacing anything. A backup may contain at most 160 MiB of
UTF-8 JSON, 1,000 embedded media files, 25 MiB per file and 100 MiB of decoded media
in total. Only supported, signature-checked image/video data URLs are accepted;
imports never fetch supplied URLs. Files stage under fresh IDs, and a storage
quota failure or account change leaves the previous library and files intact.
Browser storage capacity can be lower than these application limits.

If an older device copy fails validation, the app preserves it and pauses sync.
The recovery screen can download that copy with its referenced local media, import
a validated backup, or explicitly discard the device copy and reload the account
library. Discarding resets the merge baseline so the empty device cannot propagate
deletions to the server. An invalid recovery download may need repair before import.

### Database privileges and upgrades

Generated migrations add numeric bounds and reference-side indexes. Startup also
installs deferred cross-table constraints and audits existing references and active
care relationships. A treating clinician must be physio staff in that clinic;
an administrator role alone does not qualify. Ended care history can survive staff
departure. Resolve inaccessible library/routine references in the same transaction
as a scope transfer or access revocation. Invalid existing data stops startup;
the application never silently deletes or repairs it. Rehearse upgrades against a
restored copy before production and retain a matched database/media rollback pair.

The standalone bundle uses a non-superuser application/database owner, separate
from the PostgreSQL administrator. It still owns its schema and can perform DDL.
For stronger SQL-level separation, an operator can provision a DML-only runtime
role for `DATABASE_URL` and a schema-owner role for `MIGRATION_DATABASE_URL`. Grant
the runtime role only schema usage and SELECT/INSERT/UPDATE/DELETE on application
tables; exclude `db_integrity_guard`, migration metadata and owner-only helpers.
Do not grant CREATE, TRUNCATE, role membership, trigger ownership or broad future
table privileges. The narrow `physio_begin_scoped_write()` function only acquires
the integrity lock and remains callable by runtime writers. Test authentication,
sync, quota growth and media writes using the actual restricted connection.

The owner pool closes before serving requests, but its URL remains an environment
credential in the API process. This option limits runtime SQL privileges; it is
not isolation from process compromise. Moving migrations into a separate deployment
job is a further operator decision. Existing installations retain single-role
startup unless explicitly configured otherwise. Neither this option nor the new
constraints enables PostgreSQL TLS or row-level security. Review those separately.

The web image sends a same-origin script/connection policy, permits local image
and video blobs, denies framing and active objects, and disables referrer leakage.
The standalone HTTPS proxy adds HSTS. Review equivalent headers and token-safe
logging at any other ingress; these defaults do not prove a deployment's live
identity-header boundary, network isolation, TLS or backup recoverability.

## Development

`npm run dev:api` explicitly uses a fixed local development identity, as before.
Production rejects both development mode and `DEV_USER_EMAIL`.

For real signup, verification and recovery in development, run a local SMTP catcher
such as Mailpit on port 1025, then use `npm run dev:auth` alongside `npm run dev`.
The defaults are `APP_ORIGIN=http://localhost:5173`, SMTP on `127.0.0.1:1025`, and
sender `noreply@localhost`; these are never production defaults. Set `AUTH_SECRET`
to retain sessions and verification links across API restarts; otherwise development
creates an ephemeral secret. Local email is delivered to the catcher, never printed
as recovery tokens in the API logs. If email does not arrive, check SMTP configuration
and the API's generic delivery-failure log, then resend verification or request a
new reset link. If recovery mail is unavailable, contact the installation operator.

## Offline copies

The app verifies `/api/me` before opening a private library or syncing. Each
account's library, settings, sync history and IndexedDB media have separate storage
namespaces keyed by the application's user ID. Requests include `X-Physio-User`;
the API rejects requests whose authenticated user no longer matches that ID.
Older clients may omit the header for compatibility. This exception can be removed
once existing installations have upgraded their cached clients.

Offline copies remain on the device. When identity cannot be checked, opening the
last account's copy requires an explicit offline unlock. This is a convenience for
trusted devices, not encryption or a login check: anyone with access to the browser
profile can access its saved data. Settings can lock the current library without
deleting unsynced changes. A rejected or expired login locks the library; it does
not automatically fall back to offline access. Reconnecting verifies identity
again before enabling sync.

Libraries saved by older versions have no recorded owner and are never attached
to an account automatically. Already-synced data comes back from the server.
For unsynced edits and media, use **Settings → Backup → Download previous device
backup**, then import it only into the account it belongs to. The original local
library and media are preserved.

```sh
npm install
npm run dev      # http://localhost:5173
npm test         # timeline and API tests
npm run build    # static site in dist/
```

Issues are tracked with [beads](https://github.com/steveyegge/beads): `bd ready`.
