import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, copyFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { careLinks, clinicMembers, clinics, stretches, users } from './schema.ts'

let db: Db
let close: () => Promise<void>
let app: ReturnType<typeof createApp>

beforeAll(async () => {
  ;({ db, close } = await openDb({}))
  app = createApp(db, { authMode: 'trusted-proxy', catalogueEditors: [' Editor@x'] })
})
afterAll(() => close())

const call = (method: string, path: string, as?: string, body?: unknown) =>
  app.request(`/api${path}`, {
    method,
    headers: { ...(as ? { 'Remote-Email': as } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (res: Response | Promise<Response>): Promise<any> => (await res).json()

const stretch = (over: Record<string, unknown> = {}) => ({
  name: 'Calf stretch',
  position: 'standing',
  band: false,
  sided: true,
  defaultReps: 3,
  defaultHoldSec: 30,
  ...over,
})
const uuid = () => crypto.randomUUID()

describe('api', () => {
  it('upgrades an existing database once, preserving both band and non-band stretches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'physio-equipment-'))
    try {
      const migrationsFolder = join(dir, 'old-migrations')
      await mkdir(join(migrationsFolder, 'meta'), { recursive: true })
      const journal = JSON.parse(await readFile(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'))
      journal.entries = journal.entries.slice(0, 1)
      await writeFile(join(migrationsFolder, 'meta/_journal.json'), JSON.stringify(journal))
      await copyFile(new URL('../migrations/0000_init.sql', import.meta.url), join(migrationsFolder, '0000_init.sql'))
      const dataDir = join(dir, 'db')
      const old = new PGlite(dataDir)
      await migrate(drizzle(old), { migrationsFolder })
      await old.exec(`insert into stretches (name, position, band, default_reps, default_hold_sec) values ('Band row', 'sitting', true, 3, 30), ('No equipment', 'standing', false, 2, 20)`)
      const oldId = crypto.randomUUID()
      await old.query('insert into users (id, email, name) values ($1, $2, $3)', [oldId, 'existing@example.test', 'Existing User'])
      await old.close()
      const upgraded = await openDb({ dataDir })
      const existing = (await upgraded.db.select().from(users)).find((user) => user.id === oldId)
      expect(existing).toMatchObject({ id: oldId, email: 'existing@example.test', name: 'Existing User', emailVerified: false })
      const stored = await upgraded.db.select().from(stretches)
      expect(stored.find((s) => s.name === 'Band row')?.equipment).toEqual(['band'])
      expect(stored.find((s) => s.name === 'No equipment')?.equipment).toEqual([])
      const upgradedApp = createApp(upgraded.db, { authMode: 'development', devUserEmail: 'migration@x', catalogueEditors: ['migration@x'] })
      const rows = await json(upgradedApp.request('/api/stretches/common'))
      expect(rows.map((s: { equipment: string[] }) => s.equipment)).toEqual([['band'], []])
      const bandRow = rows[0]
      expect((await upgradedApp.request(`/api/stretches/common/${bandRow.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(stretch({ equipment: [] })) })).status).toBe(200)
      await upgraded.close()
      const reopened = await openDb({ dataDir })
      try {
        const rows = await reopened.db.select().from(stretches)
        expect(rows.every((s) => s.equipment?.length === 0)).toBe(true)
      } finally {
        await reopened.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it('rejects requests without a trusted-proxy identity', async () => {
    expect((await call('GET', '/me')).status).toBe(401)
  })

  it('creates the user on first request and treats email case-insensitively', async () => {
    const a = await json(call('GET', '/me', 'Ann@Example.com'))
    const b = await json(call('GET', '/me', 'ann@example.com'))
    expect(a.user.id).toBe(b.user.id)
    expect(a.user.email).toBe('ann@example.com')
    expect(a.physio).toBeNull()
  })

  it("does not let one user overwrite or delete another user's stretch", async () => {
    const id = uuid()
    expect((await call('PUT', `/stretches/${id}`, 'owner@x', stretch())).status).toBe(200)
    expect((await call('PUT', `/stretches/${id}`, 'intruder@x', stretch({ name: 'Hijacked' }))).status).toBe(403)
    expect((await call('DELETE', `/stretches/${id}`, 'intruder@x')).status).toBe(404)
    const lib = await json(call('GET', '/library', 'owner@x'))
    expect(lib.map((s: { name: string }) => s.name)).toEqual(['Calf stretch'])
  })

  it('validates bodies', async () => {
    const res = await call('PUT', `/stretches/${uuid()}`, 'v@x', stretch({ defaultReps: 0 }))
    expect(res.status).toBe(400)
    for (const equipment of [['unknown'], 'band', null, [false]]) {
      expect((await call('PUT', `/stretches/${uuid()}`, 'v@x', stretch({ equipment }))).status).toBe(400)
    }
    const { band: _, ...missing } = stretch()
    expect((await call('PUT', `/stretches/${uuid()}`, 'v@x', missing)).status).toBe(400)
    expect((await call('PUT', `/stretches/${uuid()}`, 'v@x', stretch({ bodyAreas: ['elbow'] }))).status).toBe(400)
  })

  it('stores body areas as a set, and clients that omit them keep the stored ones', async () => {
    for (const path of ['/stretches', '/stretches/common']) {
      const target = `${path}/${uuid()}`
      expect((await json(call('PUT', target, 'editor@x', stretch()))).bodyAreas).toEqual([])
      let saved = await json(call('PUT', target, 'editor@x', stretch({ bodyAreas: ['knee', 'neck', 'knee'] })))
      expect(saved.bodyAreas).toEqual(['neck', 'knee'])
      saved = await json(call('PUT', target, 'editor@x', stretch({ name: 'Edited by an older app' })))
      expect(saved).toMatchObject({ name: 'Edited by an older app', bodyAreas: ['neck', 'knee'] })
      saved = await json(call('PUT', target, 'editor@x', stretch({ bodyAreas: [] })))
      expect(saved.bodyAreas).toEqual([])
    }
  })

  it('stores equipment sets and preserves unknown-to-legacy-client tags on both write routes', async () => {
    for (const path of ['/stretches', '/stretches/common']) {
      const id = uuid()
      const target = `${path}/${id}`
      const { band: _, ...body } = stretch()
      // Explicit equipment wins over a stale legacy band flag and is a canonical set.
      let saved = await json(call('PUT', target, 'editor@x', { ...body, band: false, equipment: ['wall', 'band', 'wall', 'towel'] }))
      expect(saved.equipment).toEqual(['band', 'towel', 'wall'])
      expect(saved.band).toBe(true)
      saved = await json(call('PUT', target, 'editor@x', stretch({ name: 'Legacy edit', band: false })))
      expect(saved.equipment).toEqual(['towel', 'wall'])
      expect(saved.band).toBe(false)
      saved = await json(call('PUT', target, 'editor@x', stretch({ band: true })))
      expect(saved.equipment).toEqual(['band', 'towel', 'wall'])
      saved = await json(call('PUT', target, 'editor@x', { ...body, equipment: [] }))
      expect(saved.equipment).toEqual([])
      expect(saved.band).toBe(false)
    }
    const id = uuid()
    expect(await json(call('PUT', `/stretches/${id}`, 'legacy@x', stretch({ band: true })))).toMatchObject({ equipment: ['band'], band: true })
    expect(await json(call('GET', '/library', 'legacy@x'))).toEqual([expect.objectContaining({ id, equipment: ['band'], band: true })])
  })

  it('adds a common stretch to a library with personal defaults', async () => {
    const [common] = await db
      .insert(stretches)
      .values({ name: 'Neck side bend', position: 'sitting', sided: true, defaultReps: 3, defaultHoldSec: 20 })
      .returning()
    expect((await call('PUT', `/library/${common.id}`, 'lib@x', { holdSec: 45 })).status).toBe(200)
    const [entry] = await json(call('GET', '/library', 'lib@x'))
    expect(entry).toMatchObject({ id: common.id, source: 'common', defaultReps: 3, defaultHoldSec: 45 })

    // A user's own stretch is not a common one and cannot be "added".
    const own = uuid()
    await call('PUT', `/stretches/${own}`, 'other@x', stretch())
    expect((await call('PUT', `/library/${own}`, 'lib@x', {})).status).toBe(404)
  })

  it('lets only catalogue editors change the common library', async () => {
    expect((await json(call('GET', '/me', 'EDITOR@x'))).canEditCatalogue).toBe(true)
    expect((await json(call('GET', '/me', 'user@x'))).canEditCatalogue).toBe(false)

    const id = uuid()
    expect((await call('PUT', `/stretches/common/${id}`, 'user@x', stretch())).status).toBe(403)
    expect((await call('PUT', `/stretches/common/${id}`, 'editor@x', stretch({ name: 'Wall calf' }))).status).toBe(200)
    expect((await call('PUT', `/stretches/common/${id}`, 'editor@x', stretch({ name: 'Wall calf stretch' }))).status).toBe(200)
    const common = await json(call('GET', '/stretches/common', 'user@x'))
    expect(common.find((s: { id: string }) => s.id === id)).toMatchObject({ name: 'Wall calf stretch', ownerId: null })

    // Neither route can take over the other's stretches.
    expect((await call('PUT', `/stretches/${id}`, 'user@x', stretch({ name: 'Mine now' }))).status).toBe(403)
    const own = uuid()
    await call('PUT', `/stretches/${own}`, 'user@x', stretch())
    expect((await call('PUT', `/stretches/common/${own}`, 'editor@x', stretch({ name: 'Ours now' }))).status).toBe(403)
    expect((await call('DELETE', `/stretches/common/${own}`, 'editor@x')).status).toBe(404)

    // Deleting a common stretch takes it out of libraries and routines that used it.
    await call('PUT', `/library/${id}`, 'user@x', {})
    const routine = uuid()
    const items = [own, id].map((stretchId) => ({ id: uuid(), stretchId, sets: 1, reps: 1, holdSec: 1, restSec: 0 }))
    await call('PUT', `/routines/${routine}`, 'user@x', { name: 'R', leadInSec: 0, setRestSec: 0, transitionSec: 0, items })
    expect((await call('DELETE', `/stretches/common/${id}`, 'user@x')).status).toBe(403)
    expect((await call('DELETE', `/stretches/common/${id}`, 'editor@x')).status).toBe(204)
    const lib = await json(call('GET', '/library', 'user@x'))
    expect(lib.map((s: { id: string }) => s.id)).toEqual([own])
    const r = await json(call('GET', `/routines/${routine}`, 'user@x'))
    expect(r.items.map((i: { stretchId: string }) => i.stretchId)).toEqual([own])
  })

  it('stores routine items in order and replaces them on update', async () => {
    const s1 = uuid()
    const s2 = uuid()
    await call('PUT', `/stretches/${s1}`, 'r@x', stretch({ name: 'A' }))
    await call('PUT', `/stretches/${s2}`, 'r@x', stretch({ name: 'B' }))
    const item = (stretchId: string) => ({ id: uuid(), stretchId, sets: 1, reps: 2, holdSec: 10, restSec: 5 })
    const id = uuid()
    const base = { name: 'Morning', leadInSec: 10, setRestSec: 30, transitionSec: 15 }

    const first = [item(s2), item(s1), item(s2)]
    let r = await json(call('PUT', `/routines/${id}`, 'r@x', { ...base, items: first }))
    expect(r.items.map((i: { id: string }) => i.id)).toEqual(first.map((i) => i.id))

    const second = [first[2], first[0]]
    r = await json(call('PUT', `/routines/${id}`, 'r@x', { ...base, items: second }))
    expect(r.items.map((i: { id: string }) => i.id)).toEqual(second.map((i) => i.id))

    expect((await call('GET', `/routines/${id}`, 'someone-else@x')).status).toBe(404)
  })

  it("rejects routines that use another user's stretch", async () => {
    const theirs = uuid()
    await call('PUT', `/stretches/${theirs}`, 'them@x', stretch())
    const res = await call('PUT', `/routines/${uuid()}`, 'me@x', {
      name: 'Sneaky',
      leadInSec: 0,
      setRestSec: 0,
      transitionSec: 0,
      items: [{ id: uuid(), stretchId: theirs, sets: 1, reps: 1, holdSec: 1, restSec: 0 }],
    })
    expect(res.status).toBe(400)
  })

  it('reports the physio for a patient, and allows only one active physio', async () => {
    const patient = (await json(call('GET', '/me', 'patient@x'))).user
    const physio = (await json(call('GET', '/me', 'physio@x'))).user
    const [clinic] = await db.insert(clinics).values({ name: 'Riverside Physio' }).returning()
    await db.insert(clinicMembers).values({ clinicId: clinic.id, userId: physio.id, role: 'physio' })
    await db.insert(careLinks).values({ patientId: patient.id, physioId: physio.id, clinicId: clinic.id })

    const me = await json(call('GET', '/me', 'patient@x'))
    expect(me.physio).toMatchObject({ email: 'physio@x', clinic: 'Riverside Physio' })

    const [second] = await db.insert(users).values({ email: 'physio2@x' }).returning()
    await db.insert(clinicMembers).values({ clinicId: clinic.id, userId: second.id, role: 'physio' })
    await expect(
      db.insert(careLinks).values({ patientId: patient.id, physioId: second.id, clinicId: clinic.id }),
    ).rejects.toThrow()
  })
})
