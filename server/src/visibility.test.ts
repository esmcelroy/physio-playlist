import { afterAll, beforeAll, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { libraryEntries, routineItems, routines, stretches, users } from './schema.ts'

let db: Db
let close: () => Promise<void>
beforeAll(async () => { ({ db, close } = await openDb({})) })
afterAll(async () => { await close?.() })

it('does not disclose foreign private references if privileged SQL bypasses write-time constraints', async () => {
    const [owner, other] = await db.insert(users).values([{ email: 'reader@example.test' }, { email: 'private@example.test' }]).returning()
    const [secret] = await db.insert(stretches).values({ ownerId: other!.id, name: 'Private clinical notes', position: 'lying', defaultReps: 1, defaultHoldSec: 1 }).returning()
    const [routine] = await db.insert(routines).values({ id: crypto.randomUUID(), ownerId: owner!.id, name: 'Owned routine', leadInSec: 0, setRestSec: 0, transitionSec: 0 }).returning()
    // Simulate legacy/bypassed database corruption, not an accepted application write.
    await db.execute(sql`alter table ${libraryEntries} disable trigger user`)
    await db.execute(sql`alter table ${routineItems} disable trigger user`)
    await db.insert(libraryEntries).values({ userId: owner!.id, stretchId: secret!.id })
    await db.insert(routineItems).values({ routineId: routine!.id, id: crypto.randomUUID(), stretchId: secret!.id, sortOrder: 0, sets: 1, reps: 1, holdSec: 1, restSec: 0 })
    await db.execute(sql`alter table ${libraryEntries} enable trigger user`)
    await db.execute(sql`alter table ${routineItems} enable trigger user`)
    const app = createApp(db, { authMode: 'trusted-proxy' })
    const headers = { 'Remote-Email': owner!.email }
    expect(await (await app.request('/api/library', { headers })).json()).toEqual([])
    expect(await (await app.request(`/api/routines/${routine!.id}`, { headers })).json()).toMatchObject({ name: 'Owned routine', items: [] })
    expect((await app.request(`/api/routines/${routine!.id}`, { headers: { 'Remote-Email': other!.email } })).status).toBe(404)
})
