import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import * as schema from './schema.ts'

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>

const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url))

/**
 * Call inside the write transaction, before any explicit quota/advisory or row
 * lock. Canonical order: integrity guard -> catalogue quota advisory (if used)
 * -> user quota row -> scoped rows (e.g. media's stretch FOR UPDATE). The trigger
 * reacquires the same transaction-owned guard safely when executing DML later.
 * This narrow SECURITY DEFINER entry point is executable by DML-only roles; it
 * can only acquire/increment the guard, never validate data or disable checks.
 */
export async function beginScopedWrite(tx: Db): Promise<void> {
  await tx.execute(sql`select public.physio_begin_scoped_write()`)
}

/**
 * Connects to Postgres at `url` and brings its schema up to date. Without a
 * URL it uses an embedded PGlite instead (in memory, or in `dataDir`), so
 * local development and tests need no database server.
 */
export async function openDb(opts: { url?: string; migrationUrl?: string; dataDir?: string }): Promise<{ db: Db; close: () => Promise<void> }> {
  if (opts.url) {
    const { Pool } = await import('pg')
    const { drizzle } = await import('drizzle-orm/node-postgres')
    const { migrate } = await import('drizzle-orm/node-postgres/migrator')
    const pool = new Pool({ connectionString: opts.url })
    const db = drizzle(pool, { schema })
    // Optional owner connection for DDL; the returned runtime pool never uses it.
    // Existing single-role deployments retain their current startup behavior.
    const ownerPool = opts.migrationUrl ? new Pool({ connectionString: opts.migrationUrl }) : pool
    try {
      const ownerDb = ownerPool === pool ? db : drizzle(ownerPool, { schema })
      await migrate(ownerDb, { migrationsFolder })
      await installIntegrity(ownerDb)
      await backfillEquipment(ownerDb)
      return { db, close: () => pool.end() }
    } catch (error) {
      await pool.end()
      throw error
    } finally {
      if (ownerPool !== pool) await ownerPool.end()
    }
  }
  // PGlite is a dev dependency; the production image never loads it.
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  const client = new PGlite(opts.dataDir)
  const db = drizzle(client, { schema })
  try {
    await migrate(db, { migrationsFolder })
    await installIntegrity(db)
    await backfillEquipment(db)
    return { db, close: () => client.close() }
  } catch (error) {
    await client.close()
    throw error
  }
}

/** Data upgrade after the generated schema migration. Null is the one-time migration marker. */
async function backfillEquipment(db: Db) {
  await db.execute(sql`update stretches set equipment = case when band then array['band']::text[] else array[]::text[] end where equipment is null`)
}

/**
 * Cross-table invariants cannot be CHECKs, and an FK to current staff would erase
 * or prevent retaining ended care history. Keep this reviewed, constant SQL here,
 * not in hand-written migrations. Install and audit atomically under table locks;
 * invalid preexisting state aborts startup without deleting or rewriting it.
 *
 * Scope changes and access revocation are RESTRICT-like: explicitly remove or
 * replace inaccessible references in the same transaction. Deferred checks allow
 * that transaction, ending care before removing staff, and ordinary FK cascades.
 * History may outlive staff membership, but new/re-targeted care requires physio
 * staff (admin alone is not a treating clinician). Active links always require it.
 *
 * The guard UPDATE serializes competing writes and causes serialization failure
 * rather than write skew at repeatable-read/serializable isolation. An advisory
 * lock alone would not protect a transaction using an older snapshot. This is a
 * deliberately conservative global lock, not a row-level authorization system.
 * Deferred checks re-read only affected keys/scopes, using FK-side indexes. The
 * only full audit is at startup. Content/timing edits cannot change visibility
 * and do not acquire the global guard or inspect other accounts. There is no
 * audit cache: final-state checks also work after SET CONSTRAINTS and savepoints.
 */
async function installIntegrity(db: Db) {
  await db.transaction(async (tx) => {
    // One prepared statement per entry also works with PGlite's extended protocol.
    for (const statement of [
      `
      LOCK TABLE public.users, public.clinics, public.clinic_members,
        public.care_links, public.stretches, public.library_entries,
        public.routines, public.routine_items IN SHARE ROW EXCLUSIVE MODE`,
      `
      INSERT INTO public.db_integrity_guard (singleton, revision) VALUES (true, 0)
        ON CONFLICT (singleton) DO NOTHING`,
      `
      CREATE OR REPLACE FUNCTION public.physio_stretch_visible(viewer uuid, stretch uuid)
      RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
        SELECT EXISTS (
          SELECT 1 FROM public.stretches s WHERE s.id = stretch AND (
            s.owner_id = viewer OR (s.owner_id IS NULL AND s.clinic_id IS NULL)
            OR (s.owner_id IS NULL AND s.clinic_id IS NOT NULL AND (
              EXISTS (SELECT 1 FROM public.clinic_members m WHERE m.clinic_id = s.clinic_id AND m.user_id = viewer)
              OR EXISTS (SELECT 1 FROM public.care_links c JOIN public.clinic_members m
                ON m.clinic_id = c.clinic_id AND m.user_id = c.physio_id AND m.role = 'physio'
                WHERE c.clinic_id = s.clinic_id AND c.patient_id = viewer AND c.ended_at IS NULL)
            ))
          )
        )
      $fn$`,
      `
      CREATE OR REPLACE FUNCTION public.physio_assert_integrity()
      RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM public.care_links c WHERE c.ended_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM public.clinic_members m WHERE m.clinic_id = c.clinic_id
              AND m.user_id = c.physio_id AND m.role = 'physio'
          )
        ) THEN
          RAISE EXCEPTION 'active care requires physio staff at the linked clinic'
            USING ERRCODE = '23514', CONSTRAINT = 'care_links_active_staff';
        END IF;
        IF EXISTS (
          SELECT 1 FROM public.library_entries e
          WHERE NOT public.physio_stretch_visible(e.user_id, e.stretch_id)
        ) THEN
          RAISE EXCEPTION 'library reference is outside the user scope'
            USING ERRCODE = '23514', CONSTRAINT = 'library_entries_visible';
        END IF;
        IF EXISTS (
          SELECT 1 FROM public.routine_items i JOIN public.routines r ON r.id = i.routine_id
          WHERE NOT public.physio_stretch_visible(r.owner_id, i.stretch_id)
        ) THEN
          RAISE EXCEPTION 'routine reference is outside the owner scope'
            USING ERRCODE = '23514', CONSTRAINT = 'routine_items_visible';
        END IF;
      END
      $fn$`,
      `
      CREATE OR REPLACE FUNCTION public.physio_assert_clinic_access(viewer uuid, clinic uuid)
      RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
      BEGIN
        -- Revocation affects only this user's references to this clinic. An
        -- alternative current grant makes even that account-local scan unnecessary.
        IF EXISTS (SELECT 1 FROM public.clinic_members m WHERE m.clinic_id = clinic AND m.user_id = viewer)
          OR EXISTS (SELECT 1 FROM public.care_links c JOIN public.clinic_members m
            ON m.clinic_id = c.clinic_id AND m.user_id = c.physio_id AND m.role = 'physio'
            WHERE c.patient_id = viewer AND c.clinic_id = clinic AND c.ended_at IS NULL)
        THEN RETURN; END IF;
        IF EXISTS (
          SELECT 1 FROM public.library_entries e JOIN public.stretches s ON s.id = e.stretch_id
          WHERE e.user_id = viewer AND s.clinic_id = clinic
            AND NOT public.physio_stretch_visible(viewer, s.id)
        ) THEN
          RAISE EXCEPTION 'library reference is outside the user scope'
            USING ERRCODE = '23514', CONSTRAINT = 'library_entries_visible';
        END IF;
        IF EXISTS (
          SELECT 1 FROM public.routines r JOIN public.routine_items i ON i.routine_id = r.id
            JOIN public.stretches s ON s.id = i.stretch_id
          WHERE r.owner_id = viewer AND s.clinic_id = clinic
            AND NOT public.physio_stretch_visible(viewer, s.id)
        ) THEN
          RAISE EXCEPTION 'routine reference is outside the owner scope'
            USING ERRCODE = '23514', CONSTRAINT = 'routine_items_visible';
        END IF;
      END
      $fn$`,
      `
      CREATE OR REPLACE FUNCTION public.physio_begin_scoped_write()
      RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
      BEGIN
        UPDATE public.db_integrity_guard SET revision = revision + 1 WHERE singleton;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'database integrity guard is missing' USING ERRCODE = '23514';
        END IF;
      END
      $fn$`,
      `
      CREATE OR REPLACE FUNCTION public.physio_lock_integrity()
      RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
      BEGIN
        IF TG_OP = 'TRUNCATE' THEN
          RAISE EXCEPTION 'TRUNCATE bypasses scope lifecycle; use DELETE'
            USING ERRCODE = '23514';
        END IF;
        PERFORM public.physio_begin_scoped_write();
        RETURN NULL;
      END
      $fn$`,
      `
      CREATE OR REPLACE FUNCTION public.physio_check_integrity()
      RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
      BEGIN
        -- Ignore events that cannot invalidate scope. In particular note/default
        -- edits must not turn a public catalogue edit into an all-tenant audit.
        CASE TG_TABLE_NAME
          WHEN 'stretches' THEN
            IF TG_OP <> 'UPDATE' THEN RETURN NULL; END IF;
            IF (OLD.id, OLD.owner_id, OLD.clinic_id) IS NOT DISTINCT FROM
               (NEW.id, NEW.owner_id, NEW.clinic_id) THEN RETURN NULL; END IF;
          WHEN 'routines' THEN
            IF TG_OP <> 'UPDATE' THEN RETURN NULL; END IF;
            IF (OLD.id, OLD.owner_id) IS NOT DISTINCT FROM (NEW.id, NEW.owner_id) THEN RETURN NULL; END IF;
          WHEN 'library_entries' THEN
            IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
            IF TG_OP = 'UPDATE' THEN
              IF (OLD.user_id, OLD.stretch_id) IS NOT DISTINCT FROM (NEW.user_id, NEW.stretch_id) THEN RETURN NULL; END IF;
            END IF;
          WHEN 'routine_items' THEN
            IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
            IF TG_OP = 'UPDATE' THEN
              IF (OLD.routine_id, OLD.id, OLD.stretch_id) IS NOT DISTINCT FROM
                 (NEW.routine_id, NEW.id, NEW.stretch_id) THEN RETURN NULL; END IF;
            END IF;
          WHEN 'care_links' THEN
            IF TG_OP = 'UPDATE' THEN
              IF (OLD.id, OLD.patient_id, OLD.physio_id, OLD.clinic_id, OLD.ended_at) IS NOT DISTINCT FROM
                 (NEW.id, NEW.patient_id, NEW.physio_id, NEW.clinic_id, NEW.ended_at) THEN RETURN NULL; END IF;
            END IF;
          WHEN 'clinic_members' THEN
            IF TG_OP = 'INSERT' THEN RETURN NULL; END IF;
            IF TG_OP = 'UPDATE' THEN
              IF (OLD.clinic_id, OLD.user_id, OLD.role) IS NOT DISTINCT FROM
                 (NEW.clinic_id, NEW.user_id, NEW.role) THEN RETURN NULL; END IF;
            END IF;
          ELSE RAISE EXCEPTION 'unexpected integrity trigger table';
        END CASE;

        -- The BEFORE STATEMENT trigger holds this row's write lock until commit.
        PERFORM 1 FROM public.db_integrity_guard WHERE singleton;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'database integrity guard is missing' USING ERRCODE = '23514';
        END IF;

        CASE TG_TABLE_NAME
          WHEN 'library_entries' THEN
            -- Re-read the current PK, not stale NEW values from an earlier event.
            IF EXISTS (SELECT 1 FROM public.library_entries e
              WHERE e.user_id = NEW.user_id AND e.stretch_id = NEW.stretch_id
                AND NOT public.physio_stretch_visible(e.user_id, e.stretch_id)) THEN
              RAISE EXCEPTION 'library reference is outside the user scope'
                USING ERRCODE = '23514', CONSTRAINT = 'library_entries_visible';
            END IF;
          WHEN 'routine_items' THEN
            IF EXISTS (SELECT 1 FROM public.routine_items i JOIN public.routines r ON r.id = i.routine_id
              WHERE i.routine_id = NEW.routine_id AND i.id = NEW.id
                AND NOT public.physio_stretch_visible(r.owner_id, i.stretch_id)) THEN
              RAISE EXCEPTION 'routine reference is outside the owner scope'
                USING ERRCODE = '23514', CONSTRAINT = 'routine_items_visible';
            END IF;
          WHEN 'stretches' THEN
            IF EXISTS (SELECT 1 FROM public.library_entries e WHERE e.stretch_id = NEW.id
              AND NOT public.physio_stretch_visible(e.user_id, e.stretch_id)) THEN
              RAISE EXCEPTION 'library reference is outside the user scope'
                USING ERRCODE = '23514', CONSTRAINT = 'library_entries_visible';
            END IF;
            IF EXISTS (SELECT 1 FROM public.routine_items i JOIN public.routines r ON r.id = i.routine_id
              WHERE i.stretch_id = NEW.id AND NOT public.physio_stretch_visible(r.owner_id, i.stretch_id)) THEN
              RAISE EXCEPTION 'routine reference is outside the owner scope'
                USING ERRCODE = '23514', CONSTRAINT = 'routine_items_visible';
            END IF;
          WHEN 'routines' THEN
            IF EXISTS (SELECT 1 FROM public.routines r JOIN public.routine_items i ON i.routine_id = r.id
              WHERE r.id = NEW.id AND NOT public.physio_stretch_visible(r.owner_id, i.stretch_id)) THEN
              RAISE EXCEPTION 'routine reference is outside the owner scope'
                USING ERRCODE = '23514', CONSTRAINT = 'routine_items_visible';
            END IF;
          WHEN 'care_links' THEN
            IF TG_OP <> 'DELETE' THEN
              IF EXISTS (SELECT 1 FROM public.care_links c WHERE c.id = NEW.id AND c.ended_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.clinic_members m
                  WHERE m.clinic_id = c.clinic_id AND m.user_id = c.physio_id AND m.role = 'physio')) THEN
                RAISE EXCEPTION 'active care requires physio staff at the linked clinic'
                  USING ERRCODE = '23514', CONSTRAINT = 'care_links_active_staff';
              END IF;
            END IF;
            IF TG_OP <> 'INSERT' THEN
              PERFORM public.physio_assert_clinic_access(OLD.patient_id, OLD.clinic_id);
            END IF;
          WHEN 'clinic_members' THEN
            IF EXISTS (SELECT 1 FROM public.care_links c
              WHERE c.clinic_id = OLD.clinic_id AND c.physio_id = OLD.user_id AND c.ended_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.clinic_members m
                  WHERE m.clinic_id = c.clinic_id AND m.user_id = c.physio_id AND m.role = 'physio')) THEN
              RAISE EXCEPTION 'active care requires physio staff at the linked clinic'
                USING ERRCODE = '23514', CONSTRAINT = 'care_links_active_staff';
            END IF;
            PERFORM public.physio_assert_clinic_access(OLD.user_id, OLD.clinic_id);
        END CASE;
        RETURN NULL;
      END
      $fn$`,
      `
      CREATE OR REPLACE FUNCTION public.physio_check_new_care()
      RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
      BEGIN
        IF TG_OP = 'UPDATE' THEN
          IF (NEW.patient_id, NEW.physio_id, NEW.clinic_id) IS NOT DISTINCT FROM
             (OLD.patient_id, OLD.physio_id, OLD.clinic_id) THEN
            RETURN NEW;
          END IF;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM public.clinic_members m WHERE m.clinic_id = NEW.clinic_id
            AND m.user_id = NEW.physio_id AND m.role = 'physio'
        ) THEN
          RAISE EXCEPTION 'new care requires physio staff at the linked clinic'
            USING ERRCODE = '23514', CONSTRAINT = 'care_links_new_staff';
        END IF;
        RETURN NEW;
      END
      $fn$`,
      `
      REVOKE ALL ON FUNCTION public.physio_lock_integrity(), public.physio_check_integrity(),
        public.physio_check_new_care(), public.physio_assert_integrity(),
        public.physio_assert_clinic_access(uuid, uuid),
        public.physio_stretch_visible(uuid, uuid) FROM PUBLIC`,
      `GRANT EXECUTE ON FUNCTION public.physio_begin_scoped_write() TO PUBLIC`,
      `
      DO $install$
      DECLARE target text; scope_columns text;
      BEGIN
        FOREACH target IN ARRAY ARRAY['users', 'clinics', 'clinic_members', 'care_links',
          'stretches', 'library_entries', 'routines', 'routine_items']
        LOOP
          EXECUTE format('DROP TRIGGER IF EXISTS physio_integrity_lock ON public.%I', target);
          EXECUTE format('DROP TRIGGER IF EXISTS physio_integrity_check ON public.%I', target);
          -- User/clinic inserts and profile edits cannot change visibility. Their
          -- FK cascades invoke the affected child-table triggers on deletion.
          -- In particular, do not lock the guard before an auth user upsert: API
          -- quota transactions lock that user's row before writing scoped data.
          IF target IN ('users', 'clinics') THEN CONTINUE; END IF;
          scope_columns := CASE target
            WHEN 'stretches' THEN 'id, owner_id, clinic_id'
            WHEN 'routines' THEN 'id, owner_id'
            WHEN 'library_entries' THEN 'user_id, stretch_id'
            WHEN 'routine_items' THEN 'routine_id, id, stretch_id'
            WHEN 'care_links' THEN 'id, patient_id, physio_id, clinic_id, ended_at'
            WHEN 'clinic_members' THEN 'clinic_id, user_id, role'
          END;
          -- scope_columns comes only from the fixed lists above, never input.
          EXECUTE format('CREATE TRIGGER physio_integrity_lock BEFORE INSERT OR UPDATE OF %s OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.physio_lock_integrity()', scope_columns, target);
          EXECUTE format('CREATE CONSTRAINT TRIGGER physio_integrity_check AFTER INSERT OR UPDATE OR DELETE ON public.%I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.physio_check_integrity()', target);
        END LOOP;
      END
      $install$`,
      `DROP TRIGGER IF EXISTS physio_new_care ON public.care_links`,
      `CREATE TRIGGER physio_new_care BEFORE INSERT OR UPDATE ON public.care_links
        FOR EACH ROW EXECUTE FUNCTION public.physio_check_new_care()`,
      // Only startup does a full audit. Normal writes inspect affected scopes.
      `SELECT public.physio_assert_integrity()`,
    ]) await tx.execute(sql.raw(statement))
  })
}
