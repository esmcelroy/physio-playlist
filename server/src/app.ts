import { and, asc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { bodyLimit } from 'hono/body-limit'
import { hashPassword } from 'better-auth/crypto'
import { z } from 'zod'
import { BODY_AREAS, bodyAreasOf, EQUIPMENT, equipmentOf, MAX_CATALOGUE_MEDIA_BYTES } from '../../src/lib/types.ts'
import { beginScopedWrite, type Db } from './db.ts'
import type { Auth, AuthOptions, publicOidcConfig } from './auth.ts'
import type { AuthMode } from './config.ts'
import type { MediaStore } from './media.ts'
import { MAX_API_JSON_BYTES, MAX_ROUTINES, MAX_STRETCHES, routineWorkError } from '../../src/lib/limits.ts'
import {
  authAccounts,
  authRateLimits,
  authSessions,
  authVerifications,
  careLinks,
  clinicMembers,
  clinics,
  libraryEntries,
  positionEnum,
  routineItems,
  routines,
  stretches,
  users,
} from './schema.ts'

type User = typeof users.$inferSelect
type Env = { Variables: { user: User } }

const count = (min: number, max: number) => z.number().int().min(min).max(max)

const stretchBody = z.object({
  name: z.string().trim().min(1).max(200),
  position: z.enum(positionEnum.enumValues),
  band: z.boolean().optional(),
  equipment: z.array(z.enum(EQUIPMENT.map((e) => e.value))).max(EQUIPMENT.length).optional(),
  /** Optional so clients from before body areas cannot erase them. */
  bodyAreas: z.array(z.enum(BODY_AREAS.map((a) => a.value))).max(BODY_AREAS.length).optional(),
  sided: z.boolean(),
  defaultReps: count(1, 1000),
  defaultHoldSec: count(1, 3600),
  notes: z.string().max(5000).default(''),
}).refine((s) => s.equipment !== undefined || s.band !== undefined, 'Equipment is required')

/** Old clients can change the band requirement, but cannot erase tags they do not know about. */
function equipmentWrite(data: z.output<typeof stretchBody>) {
  const equipment = equipmentOf(data)
  const band = equipment.includes('band')
  const bodyAreas = bodyAreasOf(data)
  return {
    insert: { ...data, equipment, band, bodyAreas },
    update: {
      ...data,
      band,
      ...(data.bodyAreas !== undefined ? { bodyAreas } : {}),
      equipment: data.equipment !== undefined ? equipment : sql`array_remove(coalesce(${stretches.equipment}, array[]::text[]), 'band') || ${band ? sql`array['band']::text[]` : sql`array[]::text[]`}`,
    },
  }
}

const withEquipment = (s: typeof stretches.$inferSelect) => ({ ...s, equipment: equipmentOf(s), band: equipmentOf(s).includes('band') })

const libraryBody = z.object({
  reps: count(1, 1000).nullable().default(null),
  holdSec: count(1, 3600).nullable().default(null),
})

const routineBody = z.object({
  name: z.string().trim().min(1).max(200),
  leadInSec: count(0, 3600),
  setRestSec: count(0, 3600),
  transitionSec: count(0, 3600),
  items: z
    .array(
      z.object({
        id: z.uuid(),
        stretchId: z.uuid(),
        sets: count(1, 100),
        reps: count(1, 1000),
        holdSec: count(1, 3600),
        restSec: count(0, 3600),
      }),
    )
    .max(200)
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, 'Item ids must be unique'),
})

async function readBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const json: unknown = await c.req.json().catch(() => {
    throw new HTTPException(400, { message: 'Body must be JSON' })
  })
  const parsed = schema.safeParse(json)
  if (!parsed.success) throw new HTTPException(400, { message: z.prettifyError(parsed.error) })
  return parsed.data
}

function idParam(c: Context, name = 'id'): string {
  const parsed = z.uuid().safeParse(c.req.param(name))
  if (!parsed.success) throw new HTTPException(404, { message: 'Not found' })
  return parsed.data
}

const isCommon = and(isNull(stretches.ownerId), isNull(stretches.clinicId))
/** Stretches a user may put in a routine: their own and the common library. */
const visibleTo = (userId: string) => or(eq(stretches.ownerId, userId), isCommon)
/** Defensive reads also check clinic/care scope, even if privileged SQL bypassed write-time integrity checks. */
const readableTo = (userId: string) => or(eq(stretches.ownerId, userId), and(isNull(stretches.ownerId), or(
  isNull(stretches.clinicId),
  sql`exists (select 1 from ${clinicMembers} m where m.clinic_id = ${stretches.clinicId} and m.user_id = ${userId})`,
  sql`exists (select 1 from ${careLinks} c join ${clinicMembers} m on m.clinic_id = c.clinic_id and m.user_id = c.physio_id and m.role = 'physio' where c.clinic_id = ${stretches.clinicId} and c.patient_id = ${userId} and c.ended_at is null)`,
)))

/** Remove expired auth sessions, verifications and stale rate-limit windows so long-running instances stay bounded. */
export async function pruneExpiredAuthState(db: Db, now = new Date()): Promise<void> {
  const staleRateLimitMs = now.getTime() - 24 * 60 * 60 * 1000
  await db.delete(authSessions).where(lt(authSessions.expiresAt, now))
  await db.delete(authVerifications).where(lt(authVerifications.expiresAt, now))
  await db.delete(authRateLimits).where(lt(authRateLimits.lastRequest, staleRateLimitMs))
}

export interface AppOptions {
  authMode: AuthMode
  auth?: Auth
  registration?: AuthOptions['registration']
  oidc?: ReturnType<typeof publicOidcConfig>
  media?: MediaStore
  /** Temporary, explicitly enabled trusted-proxy enrollment bridge. */
  proxyEnrollmentOrigin?: string
  /** Fixed identity in development mode. Never enabled in production. */
  devUserEmail?: string
  /** Emails of the people who may add, edit and delete common stretches. */
  catalogueEditors?: string[]
}

/** Trusted-proxy mode requires an ingress that overwrites identity headers and blocks direct API access. */
export function createApp(db: Db, opts: AppOptions) {
  if (opts.authMode === 'builtin' && !opts.auth) throw new Error('Built-in authentication is not configured')
  if (opts.proxyEnrollmentOrigin && opts.authMode !== 'trusted-proxy') throw new Error('Proxy enrollment requires trusted-proxy mode')
  const app = new Hono<Env>().basePath('/api')
  const editors = new Set(opts.catalogueEditors?.map((e) => e.trim().toLowerCase()).filter(Boolean))
  const canEditCatalogue = (c: Context<Env>) => editors.has(c.get('user').email)
  const requireEditor = (c: Context<Env>) => {
    if (!canEditCatalogue(c)) throw new HTTPException(403, { message: 'Only catalogue editors can change the common library' })
  }
  const removeFile = async (key: string | null) => {
    if (key) await opts.media?.remove(key).catch(() => console.error('Could not remove unused catalogue media file'))
  }

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
    console.error(err)
    return c.json({ error: 'Internal error' }, 500)
  })

  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    await next()
    // Early size rejection leaves an unread body. The HTTP/1 adapter may close
    // it asynchronously, so clients must not reuse that socket in the meantime.
    if (c.res.status === 413) c.header('Connection', 'close')
  })
  app.get('/health', async (c) => {
    await db.execute(sql`select 1`)
    return c.json({ ok: true })
  })
  app.get('/auth-config', (c) => c.json({
    mode: opts.authMode,
    registration: opts.authMode === 'builtin' && opts.registration === true,
    ...(opts.authMode === 'builtin' && opts.oidc ? { oidc: opts.oidc } : {}),
  }))
  app.use('/auth/*', bodyLimit({ maxSize: 16 * 1024 }))
  app.all('/auth/*', (c) => opts.authMode === 'builtin' ? opts.auth!.handler(c.req.raw) : c.notFound())

  app.use('*', async (c, next) => {
    let user: User | undefined
    if (opts.authMode === 'builtin') {
      const session = await opts.auth!.api.getSession({ headers: c.req.raw.headers })
      if (session) [user] = await db.select().from(users).where(eq(users.id, session.user.id))
    } else {
      const email = (opts.authMode === 'development' ? opts.devUserEmail : c.req.header('Remote-Email'))?.trim().toLowerCase()
      if (!email) throw new HTTPException(401, { message: 'Not signed in' })
      ;[user] = await db.select().from(users).where(eq(users.email, email))
      if (!user) {
        await db.insert(users).values({ email, name: opts.authMode === 'trusted-proxy' ? c.req.header('Remote-Name') ?? '' : '' }).onConflictDoNothing()
        ;[user] = await db.select().from(users).where(eq(users.email, email))
      }
    }
    if (!user) throw new HTTPException(401, { message: 'Not signed in' })
    // Bind new clients' in-flight requests to the account they resolved. Older clients omit this header.
    const expectedUser = c.req.header('X-Physio-User')
    if (expectedUser && expectedUser !== user.id) throw new HTTPException(409, { message: 'Account changed; sign in again' })
    c.set('user', user)
    await next()
  })

  const jsonLimit = bodyLimit({ maxSize: MAX_API_JSON_BYTES })
  app.use('*', (c, next) => c.req.method === 'PUT' && /^\/api\/stretches\/common\/[^/]+\/media$/.test(c.req.path) ? next() : jsonLimit(c, next))

  /** Serialize collection growth per account; editing an existing item must still work at quota. */
  async function accountQuota(tx: Db, userId: string, kind: 'stretches' | 'routines' | 'library', id: string) {
    await beginScopedWrite(tx)
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
    const table = kind === 'stretches' ? stretches : kind === 'routines' ? routines : libraryEntries
    const identity = kind === 'stretches' ? eq(stretches.id, id) : kind === 'routines' ? eq(routines.id, id) : and(eq(libraryEntries.userId, userId), eq(libraryEntries.stretchId, id))
    if ((await tx.select({ one: sql`1` }).from(table).where(identity).limit(1)).length) return
    const usage = kind === 'routines'
      ? sql<number>`(select count(*)::int from ${routines} where ${routines.ownerId} = ${userId})`
      : sql<number>`(select count(*)::int from ${stretches} where ${stretches.ownerId} = ${userId}) + (select count(*)::int from ${libraryEntries} where ${libraryEntries.userId} = ${userId})`
    const [row] = await tx.select({ used: usage }).from(users).where(eq(users.id, userId))
    if (row && row.used >= (kind === 'routines' ? MAX_ROUTINES : MAX_STRETCHES)) throw new HTTPException(422, { message: kind === 'routines' ? `An account may store at most ${MAX_ROUTINES} routines.` : `An account library may contain at most ${MAX_STRETCHES} stretches.` })
  }

  /** Who is signed in, and whether they are under a physio's care or staff at a clinic. */
  app.get('/me', async (c) => {
    const user = c.get('user')
    const [physio] = await db
      .select({ id: users.id, name: users.name, email: users.email, clinic: clinics.name })
      .from(careLinks)
      .innerJoin(users, eq(users.id, careLinks.physioId))
      .innerJoin(clinics, eq(clinics.id, careLinks.clinicId))
      .innerJoin(clinicMembers, and(eq(clinicMembers.clinicId, careLinks.clinicId), eq(clinicMembers.userId, careLinks.physioId), eq(clinicMembers.role, 'physio')))
      .where(and(eq(careLinks.patientId, user.id), isNull(careLinks.endedAt)))
    const memberships = await db
      .select({ id: clinics.id, name: clinics.name, role: clinicMembers.role })
      .from(clinicMembers)
      .innerJoin(clinics, eq(clinics.id, clinicMembers.clinicId))
      .where(eq(clinicMembers.userId, user.id))
    const [credential] = opts.proxyEnrollmentOrigin
      ? await db.select({ id: authAccounts.id }).from(authAccounts).where(and(eq(authAccounts.userId, user.id), eq(authAccounts.providerId, 'credential'))).limit(1)
      : []
    return c.json({
      user: { id: user.id, email: user.email, name: user.name },
      physio: physio ?? null,
      clinics: memberships,
      canEditCatalogue: canEditCatalogue(c),
      mediaStorage: Boolean(opts.media),
      ...(opts.proxyEnrollmentOrigin ? { passwordEnrollment: { enrolled: Boolean(credential) } } : {}),
    })
  })

  app.post('/account/enroll-password', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    if (!opts.proxyEnrollmentOrigin) throw new HTTPException(404)
    const user = c.get('user')
    if (c.req.header('Origin') !== opts.proxyEnrollmentOrigin || c.req.header('X-Physio-User') !== user.id) {
      throw new HTTPException(403, { message: 'Open Settings on this installation to add a password' })
    }
    if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new HTTPException(415, { message: 'Body must be JSON' })
    if (!z.email().safeParse(user.email).success) throw new HTTPException(400, { message: 'This account needs a valid email before password enrollment. Contact the operator.' })
    const now = Date.now()
    const expired = sql`${authRateLimits.lastRequest} < ${now - 60_000}`
    const [limit] = await db.insert(authRateLimits).values({ key: `proxy-enrollment:${user.id}`, count: 1, lastRequest: now })
      .onConflictDoUpdate({ target: authRateLimits.key, set: {
        count: sql`case when ${expired} then 1 else ${authRateLimits.count} + 1 end`,
        lastRequest: sql`case when ${expired} then ${now} else ${authRateLimits.lastRequest} end`,
      } }).returning({ count: authRateLimits.count })
    if (limit!.count > 5) {
      c.header('Retry-After', '60')
      throw new HTTPException(429, { message: 'Too many attempts. Wait a minute and try again.' })
    }
    const { password } = await readBody(c, z.strictObject({ password: z.string().min(12).max(128) }))
    const hash = await hashPassword(password)
    await db.transaction(async (tx) => {
      const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update')
      if (!owner) throw new HTTPException(401, { message: 'Account no longer exists' })
      const [existing] = await tx.select({ id: authAccounts.id }).from(authAccounts).where(and(eq(authAccounts.userId, user.id), eq(authAccounts.providerId, 'credential')))
      if (existing) throw new HTTPException(400, { message: 'A password has already been added. This enrollment cannot replace it.' })
      await tx.insert(authAccounts).values({ userId: user.id, accountId: user.id, providerId: 'credential', password: hash })
      // The configured identity proxy already vouches for this user's email. No email supplied by the request is trusted.
      await tx.update(users).set({ emailVerified: true, updatedAt: sql`now()` }).where(eq(users.id, user.id))
    })
    return c.body(null, 204)
  })

  app.get('/stretches/common', async (c) => {
    const rows = await db.select().from(stretches).where(isCommon).orderBy(asc(stretches.name)).limit(MAX_STRETCHES + 1)
    if (rows.length > MAX_STRETCHES) throw new HTTPException(503, { message: 'Catalogue exceeds the supported size; contact the operator.' })
    return c.json(rows.map(withEquipment))
  })

  app.on(['GET', 'HEAD'], '/media/:key', async (c) => {
    if (!opts.media) throw new HTTPException(503, { message: 'Media storage is not configured' })
    const key = c.req.param('key')
    const [stretch] = await db.select({ id: stretches.id }).from(stretches).where(and(isCommon, eq(stretches.mediaKey, key)))
    if (!stretch) throw new HTTPException(404)
    return opts.media.response(key, c.req.method, c.req.header('Range'))
  })

  app.put('/stretches/common/:id/media', async (c, next) => {
    requireEditor(c)
    if (!opts.media) throw new HTTPException(503, { message: 'Media storage is not configured' })
    await next()
  }, bodyLimit({ maxSize: MAX_CATALOGUE_MEDIA_BYTES }), async (c) => {
    const id = idParam(c)
    const [exists] = await db.select({ id: stretches.id }).from(stretches).where(and(isCommon, eq(stretches.id, id))).limit(1)
    if (!exists) throw new HTTPException(404, { message: 'Common stretch not found' })
    const key = await opts.media!.put(Buffer.from(await c.req.arrayBuffer()))
    let previous: string | null
    try {
      previous = await db.transaction(async (tx) => {
        await beginScopedWrite(tx)
        const [stretch] = await tx.select().from(stretches).where(and(isCommon, eq(stretches.id, id))).for('update')
        if (!stretch) throw new HTTPException(404, { message: 'Common stretch not found' })
        await tx.update(stretches).set({ mediaKey: key, updatedAt: sql`now()` }).where(eq(stretches.id, id))
        return stretch.mediaKey
      })
    } catch (error) {
      // Only a known rejection proves no commit occurred. A lost commit acknowledgement must not delete live media.
      if (error instanceof HTTPException && error.status === 404) await removeFile(key)
      throw error
    }
    await removeFile(previous)
    return c.json({ mediaKey: key })
  })

  app.delete('/stretches/common/:id/media', async (c) => {
    requireEditor(c)
    if (!opts.media) throw new HTTPException(503, { message: 'Media storage is not configured' })
    const previous = await db.transaction(async (tx) => {
      await beginScopedWrite(tx)
      const [stretch] = await tx.select().from(stretches).where(and(isCommon, eq(stretches.id, idParam(c)))).for('update')
      if (!stretch) throw new HTTPException(404, { message: 'Common stretch not found' })
      await tx.update(stretches).set({ mediaKey: null, updatedAt: sql`now()` }).where(eq(stretches.id, stretch.id))
      return stretch.mediaKey
    })
    await removeFile(previous)
    return c.body(null, 204)
  })

  /** Creates or updates a common stretch. Users who added it see the change on their next sync. */
  app.put('/stretches/common/:id', async (c) => {
    requireEditor(c)
    const id = idParam(c)
    const data = await readBody(c, stretchBody)
    const write = equipmentWrite(data)
    const [row] = await db.transaction(async (tx) => {
      await beginScopedWrite(tx)
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('physio.catalogue.quota'), 0)`)
      const [existing] = await tx.select({ id: stretches.id }).from(stretches).where(eq(stretches.id, id)).limit(1)
      if (!existing) {
        const [count] = await tx.select({ used: sql<number>`count(*)::int` }).from(stretches).where(isCommon)
        if (count!.used >= MAX_STRETCHES) throw new HTTPException(422, { message: `The catalogue may contain at most ${MAX_STRETCHES} stretches.` })
      }
      return tx
      .insert(stretches)
      .values({ id, ...write.insert })
      .onConflictDoUpdate({ target: stretches.id, set: { ...write.update, updatedAt: sql`now()` }, setWhere: isCommon })
      .returning()
    })
    if (!row) throw new HTTPException(403, { message: 'Not a common stretch' })
    return c.json(withEquipment(row))
  })

  /** Deletes a common stretch, which also removes it from every library and routine that used it. */
  app.delete('/stretches/common/:id', async (c) => {
    requireEditor(c)
    const deleted = await db
      .delete(stretches)
      .where(and(eq(stretches.id, idParam(c)), isCommon))
      .returning({ id: stretches.id, mediaKey: stretches.mediaKey })
    if (!deleted.length) throw new HTTPException(404, { message: 'Not found' })
    await removeFile(deleted[0]!.mediaKey)
    return c.body(null, 204)
  })

  /** The user's own stretches plus the common ones they added, with their default overrides applied. */
  app.get('/library', async (c) => {
    const userId = c.get('user').id
    const own = await db.select().from(stretches).where(eq(stretches.ownerId, userId)).limit(MAX_STRETCHES + 1)
    const added = await db
      .select({ stretch: stretches, entry: libraryEntries })
      .from(libraryEntries)
      .innerJoin(stretches, eq(stretches.id, libraryEntries.stretchId))
      .where(and(eq(libraryEntries.userId, userId), isCommon))
      .limit(MAX_STRETCHES + 1)
    if (own.length + added.length > MAX_STRETCHES) throw new HTTPException(503, { message: 'Library exceeds the supported size; contact the operator.' })
    return c.json(
      [
        ...own.map((s) => ({ ...withEquipment(s), source: 'own' as const })),
        ...added.map(({ stretch, entry }) => ({
          ...withEquipment(stretch),
          defaultReps: entry.reps ?? stretch.defaultReps,
          defaultHoldSec: entry.holdSec ?? stretch.defaultHoldSec,
          source: 'common' as const,
        })),
      ].sort((a, b) => a.name.localeCompare(b.name)),
    )
  })

  /** Creates or updates one of the user's own stretches; the client chooses the id so offline edits sync. */
  app.put('/stretches/:id', async (c) => {
    const id = idParam(c)
    const userId = c.get('user').id
    const data = await readBody(c, stretchBody)
    const write = equipmentWrite(data)
    const [row] = await db.transaction(async (tx) => {
      await accountQuota(tx, userId, 'stretches', id)
      return tx
      .insert(stretches)
      .values({ id, ownerId: userId, ...write.insert })
      .onConflictDoUpdate({
        target: stretches.id,
        set: { ...write.update, updatedAt: sql`now()` },
        setWhere: eq(stretches.ownerId, userId),
      })
      .returning()
    })
    if (!row) throw new HTTPException(403, { message: 'Not your stretch' })
    return c.json(withEquipment(row))
  })

  app.delete('/stretches/:id', async (c) => {
    const deleted = await db
      .delete(stretches)
      .where(and(eq(stretches.id, idParam(c)), eq(stretches.ownerId, c.get('user').id)))
      .returning({ id: stretches.id })
    if (!deleted.length) throw new HTTPException(404, { message: 'Not found' })
    return c.body(null, 204)
  })

  /** Adds a common stretch to the user's library, or changes their defaults for it. */
  app.put('/library/:stretchId', async (c) => {
    const stretchId = idParam(c, 'stretchId')
    const userId = c.get('user').id
    const data = await readBody(c, libraryBody)
    const [common] = await db
      .select({ id: stretches.id })
      .from(stretches)
      .where(and(eq(stretches.id, stretchId), isCommon))
    if (!common) throw new HTTPException(404, { message: 'No such common stretch' })
    const [entry] = await db.transaction(async (tx) => {
      await accountQuota(tx, userId, 'library', stretchId)
      return tx
      .insert(libraryEntries)
      .values({ userId, stretchId, ...data })
      .onConflictDoUpdate({ target: [libraryEntries.userId, libraryEntries.stretchId], set: data })
      .returning()
    })
    return c.json(entry)
  })

  app.delete('/library/:stretchId', async (c) => {
    await db
      .delete(libraryEntries)
      .where(and(eq(libraryEntries.userId, c.get('user').id), eq(libraryEntries.stretchId, idParam(c, 'stretchId'))))
    return c.body(null, 204)
  })

  async function loadRoutines(userId: string, where?: SQL) {
    const rows = await db.select().from(routines).where(and(eq(routines.ownerId, userId), where)).orderBy(asc(routines.name)).limit(MAX_ROUTINES + 1)
    if (rows.length > MAX_ROUTINES) throw new HTTPException(503, { message: 'Routine collection exceeds the supported size; contact the operator.' })
    const items = rows.length
      ? await db
          .select({ id: routineItems.id, routineId: routineItems.routineId, stretchId: routineItems.stretchId, sets: routineItems.sets, reps: routineItems.reps, holdSec: routineItems.holdSec, restSec: routineItems.restSec })
          .from(routineItems)
          .innerJoin(stretches, eq(stretches.id, routineItems.stretchId))
          .where(
            and(readableTo(userId), inArray(
              routineItems.routineId,
              rows.map((r) => r.id),
            )),
          )
          .orderBy(asc(routineItems.sortOrder))
      : []
    return rows.map(({ ownerId: _, createdAt: __, ...r }) => ({
      ...r,
      items: items
        .filter((i) => i.routineId === r.id)
        .map(({ id, stretchId, sets, reps, holdSec, restSec }) => ({ id, stretchId, sets, reps, holdSec, restSec })),
    }))
  }

  app.get('/routines', async (c) => c.json(await loadRoutines(c.get('user').id)))

  app.get('/routines/:id', async (c) => {
    const [routine] = await loadRoutines(c.get('user').id, eq(routines.id, idParam(c)))
    if (!routine) throw new HTTPException(404, { message: 'Not found' })
    return c.json(routine)
  })

  /** Creates or replaces a routine and its items in order. */
  app.put('/routines/:id', async (c) => {
    const id = idParam(c)
    const userId = c.get('user').id
    const { items, ...data } = await readBody(c, routineBody)
    await db.transaction(async (tx) => {
      await accountQuota(tx, userId, 'routines', id)
      const stretchIds = [...new Set(items.map((i) => i.stretchId))]
      let referenced: { id: string; sided: boolean }[] = []
      if (stretchIds.length) {
        const visible = await tx
          .select({ id: stretches.id, sided: stretches.sided })
          .from(stretches)
          .where(and(inArray(stretches.id, stretchIds), visibleTo(userId)))
        if (visible.length !== stretchIds.length) throw new HTTPException(400, { message: 'Unknown stretch in items' })
        referenced = visible
      }
      const workError = routineWorkError({ ...data, items }, referenced)
      if (workError) throw new HTTPException(400, { message: workError })
      const [routine] = await tx
        .insert(routines)
        .values({ id, ownerId: userId, ...data })
        .onConflictDoUpdate({
          target: routines.id,
          set: { ...data, updatedAt: sql`now()` },
          setWhere: eq(routines.ownerId, userId),
        })
        .returning({ id: routines.id })
      if (!routine) throw new HTTPException(403, { message: 'Not your routine' })
      await tx.delete(routineItems).where(eq(routineItems.routineId, id))
      if (items.length) {
        await tx.insert(routineItems).values(items.map((item, sortOrder) => ({ ...item, routineId: id, sortOrder })))
      }
    })
    const [routine] = await loadRoutines(userId, eq(routines.id, id))
    return c.json(routine)
  })

  app.delete('/routines/:id', async (c) => {
    const deleted = await db
      .delete(routines)
      .where(and(eq(routines.id, idParam(c)), eq(routines.ownerId, c.get('user').id)))
      .returning({ id: routines.id })
    if (!deleted.length) throw new HTTPException(404, { message: 'Not found' })
    return c.body(null, 204)
  })

  return app
}
