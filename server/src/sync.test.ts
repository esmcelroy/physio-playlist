import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { syncOnce, SyncUnavailable, type Base, type Fetch, type Local } from '../../src/lib/sync.ts'
import type { Routine, Stretch } from '../../src/lib/types.ts'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { stretches as stretchTable } from './schema.ts'
import { eq } from 'drizzle-orm'

let close: () => Promise<void>
let db: Db
let app: ReturnType<typeof createApp>
let n = 0

beforeAll(async () => {
  const opened = await openDb({})
  close = opened.close
  db = opened.db
  app = createApp(opened.db, { authMode: 'trusted-proxy' })
})
afterAll(() => close())

/** A device signed in as `email`, recording the writes it makes. */
function device(email: string) {
  const writes: string[] = []
  const f: Fetch = async (path, init) => {
    if (init.method !== 'GET') writes.push(`${init.method} ${path.split('/')[2]}`)
    return app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), 'Remote-Email': email } })
  }
  let base: Base | null = null
  return {
    writes,
    async sync(local: Local, firstSync?: () => 'merge' | 'replace') {
      writes.length = 0
      const out = await syncOnce(local, base, f, firstSync)
      base = out.base
      return out
    },
  }
}

const stretch = (name: string, over: Partial<Stretch> = {}): Stretch => ({
  id: crypto.randomUUID(),
  name,
  position: 'sitting',
  equipment: [],
  bodyAreas: [],
  sided: false,
  defaultReps: 3,
  defaultHoldSec: 30,
  notes: '',
  ...over,
})
const routine = (name: string, stretches: Stretch[]): Routine => ({
  id: crypto.randomUUID(),
  name,
  leadInSec: 10,
  setRestSec: 30,
  transitionSec: 15,
  items: stretches.map((s) => ({ id: crypto.randomUUID(), stretchId: s.id, sets: 1, reps: 2, holdSec: 20, restSec: 5 })),
})
const names = (l: Local) => [...l.stretches.map((s) => s.name), ...l.routines.map((r) => r.name)].sort()
const user = () => `user${++n}@x`

describe('syncOnce', () => {
  it('uploads a first device, then a no-op sync writes nothing', async () => {
    const a = device(user())
    const calf = stretch('Calf')
    const local = { stretches: [calf], routines: [routine('Morning', [calf])] }
    const first = await a.sync(local)
    expect(a.writes).toEqual(['PUT stretches', 'PUT routines'])
    expect(first.local).toEqual(local)
    await a.sync(first.local)
    expect(a.writes).toEqual([])
  })

  it('syncs equipment as a set and upgrades old base keys without overwriting server changes', async () => {
    const email = user()
    const a = device(email)
    const row = stretch('Row', { equipment: ['band'] })
    await a.sync({ stretches: [row], routines: [] })
    const { id, equipment: _, ...fields } = row
    const oldBase: Base = { stretches: { [id]: JSON.stringify({ ...fields, band: true }) }, routines: {} }
    // Another device added requirements while this pre-upgrade device was offline.
    const b = device(email)
    const remote = (await b.sync({ stretches: [], routines: [] })).local
    remote.stretches[0].equipment = ['wall', 'band', 'band']
    await b.sync(remote)
    const writes: string[] = []
    const upgraded = await syncOnce({ stretches: [row], routines: [] }, oldBase, async (path, init) => {
      if (init.method !== 'GET') writes.push(path)
      return app.request(path, { ...init, headers: { 'Remote-Email': email, 'Content-Type': 'application/json' } })
    })
    expect(upgraded.local.stretches[0].equipment).toEqual(['band', 'wall'])
    expect(writes).toEqual([])
    const c = device(email)
    const first = await c.sync(upgraded.local)
    first.local.stretches[0].equipment.reverse()
    await c.sync(first.local)
    expect(c.writes).toEqual([])
  })

  it("replaces an untouched second device's library, or merges it when asked", async () => {
    const email = user()
    const calf = stretch('Calf')
    await device(email).sync({ stretches: [calf], routines: [] })

    const seed = { stretches: [stretch('Seed stretch')], routines: [] }
    const replaced = await device(email).sync(seed, () => 'replace')
    expect(names(replaced.local)).toEqual(['Calf'])

    const merged = await device(email).sync(seed, () => 'merge')
    expect(names(merged.local)).toEqual(['Calf', 'Seed stretch'])
  })

  it('carries edits and deletes between devices without losing either side', async () => {
    const email = user()
    const a = device(email)
    const b = device(email)
    const neck = stretch('Neck')
    const calf = stretch('Calf', { mediaId: 'photo-on-a' })
    let la = (await a.sync({ stretches: [neck, calf], routines: [] })).local
    let lb = (await b.sync({ stretches: [], routines: [] })).local
    expect(names(lb)).toEqual(['Calf', 'Neck'])

    // A renames Neck and deletes nothing; B deletes Calf while offline.
    la = { ...la, stretches: la.stretches.map((s) => (s.id === neck.id ? { ...s, name: 'Neck side bend' } : s)) }
    lb = { ...lb, stretches: lb.stretches.filter((s) => s.id !== calf.id) }
    la = (await a.sync(la)).local
    lb = (await b.sync(lb)).local
    expect(b.writes).toEqual(['DELETE stretches'])
    expect(names(lb)).toEqual(['Neck side bend'])

    la = (await a.sync(la)).local
    expect(names(la)).toEqual(['Neck side bend'])
  })

  it("keeps this device's photo when taking the server's edit", async () => {
    const email = user()
    const a = device(email)
    const b = device(email)
    const calf = stretch('Calf', { mediaId: 'photo-on-a' })
    const la = (await a.sync({ stretches: [calf], routines: [] })).local
    const lb = (await b.sync({ stretches: [], routines: [] })).local
    await b.sync({ ...lb, stretches: [{ ...lb.stretches[0], defaultHoldSec: 45 }] })
    const after = (await a.sync(la)).local
    expect(after.stretches[0]).toMatchObject({ defaultHoldSec: 45, mediaId: 'photo-on-a' })
  })

  it("lets this device win when both changed the same item", async () => {
    const email = user()
    const a = device(email)
    const b = device(email)
    const calf = stretch('Calf')
    const la = (await a.sync({ stretches: [calf], routines: [] })).local
    const lb = (await b.sync({ stretches: [], routines: [] })).local
    await b.sync({ ...lb, stretches: [{ ...lb.stretches[0], defaultReps: 5 }] })
    const after = await a.sync({ ...la, stretches: [{ ...la.stretches[0], defaultReps: 8 }] })
    expect(after.local.stretches[0].defaultReps).toBe(8)
    expect(a.writes).toEqual(['PUT stretches'])
  })

  it('keeps an item the server refuses and retries it, while the rest syncs', async () => {
    const a = device(user())
    const blank = stretch('   ')
    const ok = stretch('Calf')
    const first = await a.sync({ stretches: [blank, ok], routines: [] })
    expect(first.rejected).toEqual(['   '])
    expect(names(first.local)).toEqual(['   ', 'Calf'])
    const fixed = await a.sync({ stretches: [{ ...blank, name: 'Hamstring' }, ok], routines: [] })
    expect(fixed.rejected).toEqual([])
    expect(a.writes).toEqual(['PUT stretches'])
  })

  it('reports why the server is unreachable', async () => {
    const local = { stretches: [], routines: [] }
    const reason = (f: Fetch) => syncOnce(local, null, f).catch((e: SyncUnavailable) => e.reason)
    expect(await reason(() => Promise.reject(new TypeError('Failed to fetch')))).toBe('offline')
    expect(await reason(async () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }))).toBe('unavailable')
    expect(await reason(async () => new Response(null, { status: 302, headers: { location: 'https://auth.example.test/' } }))).toBe('signed-out')
  })

  it('syncs common stretches added to the library, with personal defaults and catalogue updates', async () => {
    const [common] = await db
      .insert(stretchTable)
      .values({ name: 'Thread the needle', position: 'lying', sided: true, defaultReps: 3, defaultHoldSec: 20 })
      .returning()
    const email = user()
    const a = device(email)
    const b = device(email)
    const own = stretch('Calf')
    const added: Stretch = { ...stretch(common.name, { position: 'lying', sided: true, defaultHoldSec: 45 }), id: common.id, common: true }
    const r = routine('Floor', [added, own])

    let la = (await a.sync({ stretches: [own, added], routines: [r] })).local
    expect(a.writes).toEqual(['PUT stretches', 'PUT library', 'PUT routines'])

    let lb = (await b.sync({ stretches: [], routines: [] })).local
    expect(lb.stretches.find((s) => s.id === common.id)).toMatchObject({ common: true, defaultHoldSec: 45 })
    expect(lb.routines[0].items.map((i) => i.stretchId)).toEqual([common.id, own.id])

    // B changes its hold; the catalogue renames the stretch. A gets both and keeps its order.
    lb = { ...lb, stretches: lb.stretches.map((s) => (s.id === common.id ? { ...s, defaultHoldSec: 60 } : s)) }
    lb = (await b.sync(lb)).local
    expect(b.writes).toEqual(['PUT library'])
    await db.update(stretchTable).set({ name: 'Thread the needle (supine)', equipment: ['pillow', 'bed-chair'], bodyAreas: ['upper-back', 'shoulder'] }).where(eq(stretchTable.id, common.id))
    la = (await a.sync(la)).local
    expect(la.stretches.map((s) => s.name)).toEqual(['Calf', 'Thread the needle (supine)'])
    expect(la.stretches[1]).toMatchObject({ common: true, defaultHoldSec: 60, equipment: ['pillow', 'bed-chair'], bodyAreas: ['shoulder', 'upper-back'] })
    expect(a.writes).toEqual([])

    // Removing it from A's library leaves the catalogue stretch in place.
    la = (await a.sync({ ...la, stretches: la.stretches.filter((s) => !s.common) })).local
    expect(a.writes).toEqual(['DELETE library'])
    lb = (await b.sync(lb)).local
    expect(lb.stretches.map((s) => s.name)).toEqual(['Calf'])
    expect(await db.select().from(stretchTable).where(eq(stretchTable.id, common.id))).toHaveLength(1)
  })

  it('recovers when a saved sync base has malformed or non-JSON stretch keys', async () => {
    const email = user()
    const a = device(email)
    const s = stretch('Shoulder opener')
    await a.sync({ stretches: [s], routines: [] })

    const f: Fetch = async (path, init) =>
      app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), 'Remote-Email': email } })
    const corrupted = { stretches: { [s.id]: '{broken-json' }, routines: {} }
    const out = await syncOnce({ stretches: [s], routines: [] }, corrupted, f, () => 'merge')
    expect(out.local.stretches.map((x) => x.id)).toEqual([s.id])
    expect(out.base.stretches[s.id]).toContain('Shoulder opener')
  })
})
