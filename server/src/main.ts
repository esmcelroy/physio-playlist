import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { openDb } from './db.ts'

const url = process.env.DATABASE_URL
if (!url && process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is required in production')

const { db, close } = await openDb({ url, dataDir: url ? undefined : (process.env.PGLITE_DIR ?? '.data/pglite') })
const app = createApp(db, { devUserEmail: process.env.DEV_USER_EMAIL })
const port = Number(process.env.PORT ?? 3000)
const server = serve({ fetch: app.fetch, port }, () => console.log(`API listening on :${port}`))

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(() => void close().then(() => process.exit(0))))
}
