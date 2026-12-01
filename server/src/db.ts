import { fileURLToPath } from 'node:url'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import * as schema from './schema.ts'

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>

const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url))

/**
 * Connects to Postgres at `url` and brings its schema up to date. Without a
 * URL it uses an embedded PGlite instead (in memory, or in `dataDir`), so
 * local development and tests need no database server.
 */
export async function openDb(opts: { url?: string; dataDir?: string }): Promise<{ db: Db; close: () => Promise<void> }> {
  if (opts.url) {
    const { Pool } = await import('pg')
    const { drizzle } = await import('drizzle-orm/node-postgres')
    const { migrate } = await import('drizzle-orm/node-postgres/migrator')
    const pool = new Pool({ connectionString: opts.url })
    const db = drizzle(pool, { schema })
    await migrate(db, { migrationsFolder })
    return { db, close: () => pool.end() }
  }
  // PGlite is a dev dependency; the production image never loads it.
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const { migrate } = await import('drizzle-orm/pglite/migrator')
  const client = new PGlite(opts.dataDir)
  const db = drizzle(client, { schema })
  await migrate(db, { migrationsFolder })
  return { db, close: () => client.close() }
}
