#!/bin/sh
# Runs only against a fresh PostgreSQL data volume, as the bootstrap administrator.
set -eu

case "${PHYSIO_PASSWORD:-}" in
  ''|*[!0-9a-f]*) echo 'PHYSIO_PASSWORD must be a generated 64-character hex password' >&2; exit 1 ;;
esac
if [ "${#PHYSIO_PASSWORD}" -ne 64 ]; then
  echo 'PHYSIO_PASSWORD must be a generated 64-character hex password' >&2
  exit 1
fi

psql -X --username "$POSTGRES_USER" --dbname postgres --set ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE physio LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE DATABASE physio OWNER physio;
REVOKE ALL ON DATABASE physio FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
\connect physio
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO physio;
SQL

# psql's \password hashes client-side, avoiding a plaintext password in SQL or
# command-line arguments. Without a TTY, its two prompts read from this pipe.
printf '%s\n%s\n' "$PHYSIO_PASSWORD" "$PHYSIO_PASSWORD" |
  psql -X --username "$POSTGRES_USER" --dbname postgres --set ON_ERROR_STOP=1 --command '\password physio'
