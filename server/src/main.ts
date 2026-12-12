import { serve } from '@hono/node-server'
import { createApp, pruneExpiredAuthState } from './app.ts'
import { createAuth, publicOidcConfig } from './auth.ts'
import { authConfig } from './config.ts'
import { openDb } from './db.ts'
import { openMediaStore } from './media.ts'

const url = process.env.DATABASE_URL
if (!url && process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is required in production')
if (process.env.MIGRATION_DATABASE_URL && !url) throw new Error('MIGRATION_DATABASE_URL requires DATABASE_URL')
const rawPort = process.env.PORT ?? '3000'
const port = Number(rawPort)
if (!/^\d+$/.test(rawPort) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be a whole number between 1 and 65535')
}
const config = authConfig(process.env)
const mediaDir = process.env.MEDIA_DIR ?? (process.env.NODE_ENV === 'production' ? undefined : '.data/media')
const media = mediaDir ? await openMediaStore(mediaDir) : undefined

const { db, close } = await openDb({ url, migrationUrl: process.env.MIGRATION_DATABASE_URL, dataDir: url ? undefined : (process.env.PGLITE_DIR ?? '.data/pglite') })
const app = createApp(db, {
  authMode: config.mode,
  auth: config.builtin ? createAuth(db, config.builtin) : undefined,
  registration: config.builtin?.registration,
  oidc: publicOidcConfig(config.builtin?.oidc),
  media,
  proxyEnrollmentOrigin: config.proxyEnrollmentOrigin,
  devUserEmail: config.devUserEmail,
  catalogueEditors: process.env.CATALOGUE_EDITORS?.split(','),
})
const server = serve({ fetch: app.fetch, port }, () => console.log(`API listening on :${port}`))

const prune = () => {
  void pruneExpiredAuthState(db).catch((err) => console.error('Failed to prune expired auth state', err))
}
prune()
const pruneTimer = setInterval(prune, 60 * 60 * 1000)
pruneTimer.unref()

let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(pruneTimer)
  const forceExit = setTimeout(() => {
    console.error('Forced shutdown after timeout waiting for open connections')
    process.exit(1)
  }, 15_000)
  forceExit.unref()
  server.close(async (err) => {
    let failed = Boolean(err)
    if (err) console.error('Error closing HTTP server', err)
    try {
      await close()
    } catch (closeErr) {
      failed = true
      console.error('Error closing database', closeErr)
    }
    clearTimeout(forceExit)
    process.exit(failed ? 1 : 0)
  })
  if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections()
  }
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, shutdown)
}
