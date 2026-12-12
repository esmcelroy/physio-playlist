# Configuration and Authentication

Serve the web app and `/api` on the same origin, routing `/api/*` (including authentication callbacks) to the API service. Set production variables through your deployment's secret or environment configuration, never in committed files.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `AUTH_MODE` | `builtin` (default), `trusted-proxy`, or development-only `development`. |
| `APP_ORIGIN` | Public origin such as `https://physio.example.org`, without a path. Required for built-in production auth. HTTPS is required in production. |
| `AUTH_SECRET` | Persistent cryptographically random secret of at least 32 characters. Share across API replicas. Required in production for built-in auth. |
| `SMTP_URL` | SMTP connection URL for verification and recovery mail. Use `smtps://` or STARTTLS; TLS is required in production. URL-encode credentials. |
| `MAIL_FROM` | Sender address accepted by the SMTP server. Required for built-in production auth. |
| `ALLOW_REGISTRATION` | `true` (default) permits verified self-registration; `false` disables both password and OIDC signup while keeping login and recovery for existing accounts. |
| `AUTH_CLIENT_IP_HEADER` | Optional single client-IP header that your ingress **overwrites**. Configure only if the API cannot be reached around that ingress; otherwise auth requests share one rate-limit bucket and untrusted forwarding headers are ignored. |
| `CATALOGUE_EDITORS` | Optional comma-separated list of account emails allowed to add, edit, and delete shared common-library stretches and media. |
| `MEDIA_DIR` | Optional persistent directory writable by UID 1000 for shared catalogue media. Disabled in production when unset; defaults to `.data/media` in development. See [Media and Storage](media-and-storage.md). |
| `DATABASE_URL` | PostgreSQL connection URL. Required in production; development falls back to embedded PGlite in `.data/pglite`. |
| `MIGRATION_DATABASE_URL` | Optional schema-owner connection used only during startup migrations, integrity installation, and audit. The runtime pool uses `DATABASE_URL`. See [Database privileges](media-and-storage.md#database-privileges-and-upgrades). |
| `ALLOW_PROXY_ENROLLMENT` | Temporary migration flag, default `false`. Only allowed in `trusted-proxy` mode with an explicit `APP_ORIGIN`. Disable before enabling built-in login. |
| `PORT` | HTTP listen port for the API (default `3000`, integer `1`–`65535`). |

## Built-in accounts

New installations default to built-in email and password accounts powered by Better Auth:

- Users verify their email before signing in.
- Passwords require 12–128 characters. Password reset links are single-use and expire after 30 minutes.
- A successful password reset revokes all existing sessions without changing the user ID or library.
- Signup and password-recovery responses do not disclose whether an email address is registered.
- **Settings → Sign out** ends the server session, separately from **Lock library on this device**, which only locks the local browser view.

Auth endpoints enforce database-backed rate limits and a 16 KiB request-body limit. Do not log auth request bodies, cookies, or verification/recovery URLs (tokens can appear in paths and query strings) at your reverse proxy or mail server. The web image disables access logs by default.

Back up the database and retain `AUTH_SECRET` securely. Additive migrations run automatically at API startup and preserve existing user UUIDs and data; back up the database before upgrading.

## Add optional OIDC login

Keep `AUTH_MODE=builtin` to offer both password login and an external OIDC identity provider. OIDC is disabled unless configured. Set all three of `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`; optionally set `OIDC_NAME` for the login button label. Partial configuration fails startup. Production issuers must use HTTPS; loopback HTTP is allowed only outside production.

Configure a confidential authorization-code client at the provider supporting PKCE S256 and `client_secret_post` token authentication:

- Discovery must expose authorization, token, and JWKS endpoints.
- Request scopes `openid email profile` and include `sub`, `email`, and boolean `email_verified: true` in signed ID tokens. Providers that supply only userinfo, no ID token, or an unverified email are rejected.

After configuring the API, read `/api/auth-config`. It exposes only `oidc.id` and the display name, never credentials. Register the exact redirect URI at your provider:

```text
<APP_ORIGIN>/api/auth/callback/<oidc.id>
```

The provider ID is `oidc-` followed by the SHA-256 hex digest of the exact `OIDC_ISSUER` string (including any trailing slash). Changing the issuer creates a separate identity namespace; plan a migration before changing it on an existing installation. Stored OAuth access and refresh tokens are encrypted with `AUTH_SECRET`, and ID tokens are discarded after verification.

OIDC identity rules:

- Accounts bind to issuer plus subject (`sub`). Matching email addresses never merge accounts automatically.
- An already signed-in user can explicitly link an external login from **Settings** using the same verified email address. A normal external sign-in never links to an existing browser session.
- `ALLOW_REGISTRATION=false` blocks new OIDC users alongside password signup while allowing existing logins.
- Signing out ends the Physio Playlist session and leaves the provider session intact. External-only accounts recover at their identity provider; password recovery does not enroll them into a password login.

## Trusted-proxy authentication

### Keep an existing trusted-proxy login

**Set `AUTH_MODE=trusted-proxy` before upgrading an installation behind forward-auth.** This keeps proxy login and existing user IDs without requiring SMTP or `AUTH_SECRET`. Your ingress must overwrite `Remote-Email` and `Remote-Name` and block direct access to the API. Built-in mode ignores `Remote-*` headers, and there is no automatic fallback between modes.

Proxy-only users cannot gain a password login by registering the same email or requesting a reset, and enabling OIDC does not automatically migrate or link them. Use the enrollment bridge below before cutting over.

### Migrate existing trusted-proxy users to built-in accounts

1. Back up the current database, media directory, and deployment configuration. Keep the same database, origin, catalogue-editor list, and media directory throughout migration; do not export and import into newly registered accounts.
2. Keep `AUTH_MODE=trusted-proxy`. Set the exact public `APP_ORIGIN` and temporarily enable `ALLOW_PROXY_ENROLLMENT=true`. Keep the API reachable only through the ingress that overwrites identity headers. Enrollment uses the current proxy session as ownership proof and does not independently force fresh MFA; apply a reauthentication or two-factor policy at your identity proxy for the enrollment route if required.
3. Each user signs in through the identity proxy and opens **Settings → Add a password login**. The server identifies the account from the trusted header, requires a same-origin JSON request bound to that user ID, and attaches a Better Auth password to the existing UUID. The endpoint never accepts a target email or user ID, cannot replace an existing password, and rate-limits to five attempts per account per minute.
4. Check enrollment readiness with this read-only query (returns no hashes):

   ```sql
   SELECT u.id, u.email,
          EXISTS (SELECT 1 FROM auth_accounts a
                  WHERE a.user_id = u.id AND a.provider_id = 'credential') AS password_added
   FROM users u ORDER BY u.email;
   ```

5. During a maintenance window, stop the API before changing modes (do not run mixed proxy and built-in replicas against the same database). Remove `ALLOW_PROXY_ENROLLMENT` (or set `false`), set `AUTH_MODE=builtin`, configure persistent `AUTH_SECRET`, `SMTP_URL`, and `MAIL_FROM` with the same `APP_ORIGIN`, and start with `ALLOW_REGISTRATION=false`. Remove the proxy's forward-auth gate on the app's routes while keeping HTTPS and API network isolation.
6. Verify password login, existing libraries, offline reopening, sync, media, and password recovery before enabling registration or optional OIDC. Un-enrolled proxy accounts stay inaccessible to password login and recovery until enrolled.

**Rollback:** Stop the API, restore the previous trusted-proxy ingress and `AUTH_MODE=trusted-proxy`, unset any `OIDC_*` variables, and restart against the **current** database and media directory. Do not restore an older database merely to switch auth modes. Enrolled passwords stay stored but unused in proxy mode so cutover can be retried.

## Local development auth

`npm run dev:api` uses `AUTH_MODE=development` with fixed user `dev@localhost` (also a catalogue editor). Production rejects both `AUTH_MODE=development` and `DEV_USER_EMAIL`.

To exercise real signup, email verification, and password recovery locally, run a local SMTP catcher such as Mailpit on port `1025`, then run `npm run dev:auth` alongside `npm run dev`. Non-production defaults are `APP_ORIGIN=http://localhost:5173`, `SMTP_URL=smtp://127.0.0.1:1025`, and `MAIL_FROM="Physio Playlist <noreply@localhost>"`. Set `AUTH_SECRET` if you want sessions and verification links to survive API restarts; otherwise development generates an ephemeral secret. Emails are delivered to the SMTP catcher and recovery tokens are never printed to API logs.
