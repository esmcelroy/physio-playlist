import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { careLinks, clinics, stretches, users } from './schema.ts'

let db: Db
let close: () => Promise<void>
let app: ReturnType<typeof createApp>

beforeAll(async () => {
  ;({ db, close } = await openDb({}))
  app = createApp(db)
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
  it('rejects requests without an Authelia identity', async () => {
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
    await db.insert(careLinks).values({ patientId: patient.id, physioId: physio.id, clinicId: clinic.id })

    const me = await json(call('GET', '/me', 'patient@x'))
    expect(me.physio).toMatchObject({ email: 'physio@x', clinic: 'Riverside Physio' })

    const [second] = await db.insert(users).values({ email: 'physio2@x' }).returning()
    await expect(
      db.insert(careLinks).values({ patientId: patient.id, physioId: second.id, clinicId: clinic.id }),
    ).rejects.toThrow()
  })
})
