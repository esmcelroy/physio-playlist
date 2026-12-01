import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { Db } from './db.ts'
import {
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
  band: z.boolean(),
  sided: z.boolean(),
  defaultReps: count(1, 1000),
  defaultHoldSec: count(1, 3600),
  notes: z.string().max(5000).default(''),
})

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

export interface AppOptions {
  /** Signs every request in as this user when no Remote-Email header is present. Local development only. */
  devUserEmail?: string
}

/**
 * The /api routes. Identity comes from the Remote-Email header that Traefik
 * sets from Authelia's forward-auth response (it replaces any value the
 * client sent), so the API must only be reachable through that ingress.
 */
export function createApp(db: Db, opts: AppOptions = {}) {
  const app = new Hono<Env>().basePath('/api')

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
    console.error(err)
    return c.json({ error: 'Internal error' }, 500)
  })

  app.get('/health', async (c) => {
    await db.execute(sql`select 1`)
    return c.json({ ok: true })
  })

  app.use('*', async (c, next) => {
    const email = (c.req.header('Remote-Email') ?? opts.devUserEmail)?.trim().toLowerCase()
    if (!email) throw new HTTPException(401, { message: 'Not signed in' })
    await db
      .insert(users)
      .values({ email, name: c.req.header('Remote-Name') ?? '' })
      .onConflictDoNothing()
    const [user] = await db.select().from(users).where(eq(users.email, email))
    c.set('user', user)
    await next()
  })

  /** Who is signed in, and whether they are under a physio's care or staff at a clinic. */
  app.get('/me', async (c) => {
    const user = c.get('user')
    const [physio] = await db
      .select({ id: users.id, name: users.name, email: users.email, clinic: clinics.name })
      .from(careLinks)
      .innerJoin(users, eq(users.id, careLinks.physioId))
      .innerJoin(clinics, eq(clinics.id, careLinks.clinicId))
      .where(and(eq(careLinks.patientId, user.id), isNull(careLinks.endedAt)))
    const memberships = await db
      .select({ id: clinics.id, name: clinics.name, role: clinicMembers.role })
      .from(clinicMembers)
      .innerJoin(clinics, eq(clinics.id, clinicMembers.clinicId))
      .where(eq(clinicMembers.userId, user.id))
    return c.json({
      user: { id: user.id, email: user.email, name: user.name },
      physio: physio ?? null,
      clinics: memberships,
    })
  })

  app.get('/stretches/common', async (c) => {
    return c.json(await db.select().from(stretches).where(isCommon).orderBy(asc(stretches.name)))
  })

  /** The user's own stretches plus the common ones they added, with their default overrides applied. */
  app.get('/library', async (c) => {
    const userId = c.get('user').id
    const own = await db.select().from(stretches).where(eq(stretches.ownerId, userId))
    const added = await db
      .select({ stretch: stretches, entry: libraryEntries })
      .from(libraryEntries)
      .innerJoin(stretches, eq(stretches.id, libraryEntries.stretchId))
      .where(eq(libraryEntries.userId, userId))
    return c.json(
      [
        ...own.map((s) => ({ ...s, source: 'own' as const })),
        ...added.map(({ stretch, entry }) => ({
          ...stretch,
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
    const [row] = await db
      .insert(stretches)
      .values({ id, ownerId: userId, ...data })
      .onConflictDoUpdate({
        target: stretches.id,
        set: { ...data, updatedAt: sql`now()` },
        setWhere: eq(stretches.ownerId, userId),
      })
      .returning()
    if (!row) throw new HTTPException(403, { message: 'Not your stretch' })
    return c.json(row)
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
    const [entry] = await db
      .insert(libraryEntries)
      .values({ userId, stretchId, ...data })
      .onConflictDoUpdate({ target: [libraryEntries.userId, libraryEntries.stretchId], set: data })
      .returning()
    return c.json(entry)
  })

  app.delete('/library/:stretchId', async (c) => {
    await db
      .delete(libraryEntries)
      .where(and(eq(libraryEntries.userId, c.get('user').id), eq(libraryEntries.stretchId, idParam(c, 'stretchId'))))
    return c.body(null, 204)
  })

  async function loadRoutines(where: SQL | undefined) {
    const rows = await db.select().from(routines).where(where).orderBy(asc(routines.name))
    const items = rows.length
      ? await db
          .select()
          .from(routineItems)
          .where(
            inArray(
              routineItems.routineId,
              rows.map((r) => r.id),
            ),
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

  app.get('/routines', async (c) => c.json(await loadRoutines(eq(routines.ownerId, c.get('user').id))))

  app.get('/routines/:id', async (c) => {
    const [routine] = await loadRoutines(and(eq(routines.id, idParam(c)), eq(routines.ownerId, c.get('user').id)))
    if (!routine) throw new HTTPException(404, { message: 'Not found' })
    return c.json(routine)
  })

  /** Creates or replaces a routine and its items in order. */
  app.put('/routines/:id', async (c) => {
    const id = idParam(c)
    const userId = c.get('user').id
    const { items, ...data } = await readBody(c, routineBody)
    await db.transaction(async (tx) => {
      const stretchIds = [...new Set(items.map((i) => i.stretchId))]
      if (stretchIds.length) {
        const visible = await tx
          .select({ id: stretches.id })
          .from(stretches)
          .where(and(inArray(stretches.id, stretchIds), visibleTo(userId)))
        if (visible.length !== stretchIds.length) throw new HTTPException(400, { message: 'Unknown stretch in items' })
      }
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
    const [routine] = await loadRoutines(eq(routines.id, id))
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
